import type { TrackDef } from '../core/Data';
import type { EventBus } from '../core/Events';
import type { AudioBus } from './AudioBus';
import { zoneLevel } from './ArdennesAudio';

/**
 * The sound bed of the park circuits (Maps 9, 10 and 11), driven by the track JSON's `audio` block: the ambient day loop
 * everywhere, the festival near the fan zones, the grandstand crowd near the stands, wind under the roof wings (Map 10),
 * the PA chime on the grid and as the final lap starts, the air-show flypast and tram bell (Map 9) and a passing metro
 * train on the north edge (Map 10). A map plays the ones its `audio` block lists.
 */
interface AudioBlock {
  ambience?: { sfx: string; where?: string; volume: number }[];
  events?: { sfx: string; when?: string; at?: [number, number, number] }[];
}

export const FESTIVAL_RADIUS_M = 140;
const WING_RADIUS_M = 45;
const WING_FULL_M = 18;
const METRO_EVERY_SEC = 90;
const METRO_GAIN = 0.8;
export const FESTIVAL_FULL_M = 40;
export const CROWD_RADIUS_M = 90;
export const CROWD_FULL_M = 30;
/** The flypast plays when the air-show leader comes within this distance (m, horizontally) of the listener. */
export const FLYPAST_M = 450;
const FLYPAST_GAP_SEC = 25;
/** A tram within this distance (m) rings its bell every `BELL_EVERY_SEC` (plus jitter). */
export const BELL_M = 320;
const BELL_EVERY_SEC = 18;
/** Map 11: the village bells ring once, this long (s) after the audio starts, and a light aircraft passes the pit straight. */
const CHURCH_AT_SEC = 25;
const CHURCH_GAIN = 1.4;
const CHURCH_REF_M = 600;
const VINTAGE_AT_SEC = 6;
const VINTAGE_GAIN = 0.9;
const CHIME_GAIN = 0.7;
const FLYPAST_GAIN = 0.9;
const BELL_GAIN = 0.6;

export interface Placements {
  groups: Record<string, { model?: string; x: number; z: number }[]>;
}

export interface AudioState {
  lap: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  /** Air-show leader, or null when there is none. */
  plane: { x: number; y: number; z: number } | null;
}

export function trackAudioFiles(def: TrackDef): string[] {
  const a = def.raw.audio as AudioBlock | undefined;
  if (!a) return [];
  return [...new Set([...(a.ambience ?? []).map((x) => x.sfx), ...(a.events ?? []).map((x) => x.sfx)])];
}

interface Loop {
  setLevel(level: number, rampSec?: number): void;
  stop(): void;
}

export class ParkAudio {
  private readonly stands: { x: number; z: number }[];
  private readonly fanzone: { x: number; z: number }[];
  private readonly trams: { x: number; z: number }[];
  private readonly wings: { x: number; z: number }[];
  /** Where the metro passes: level with the middle of the venue, beyond its northern edge (world -z). */
  private readonly metro: { x: number; z: number };
  private metroIn = METRO_EVERY_SEC / 3;
  private readonly loops: Record<'park' | 'festival' | 'crowd' | 'wing', Loop | null>;
  private readonly files = new Map<string, string>();
  private chimedGrid = false;
  private sinceFlypast = Infinity;
  private bellIn = BELL_EVERY_SEC / 2;
  private clock = 0;
  private churchRung = false;
  private vintagePassed = false;
  private readonly church: [number, number, number] | null;
  private readonly pitStraight: { x: number; z: number };
  private readonly offs: (() => void)[] = [];

  constructor(
    private readonly bus: AudioBus,
    private readonly def: TrackDef,
    events: EventBus,
    placements: Placements,
  ) {
    const a = (def.raw.audio ?? {}) as AudioBlock;
    const all = [...(a.ambience ?? []), ...(a.events ?? [])] as { sfx: string; volume?: number }[];
    const find = (re: RegExp): { sfx: string; volume: number } => {
      const f = all.find((e) => re.test(e.sfx));
      return { sfx: f?.sfx ?? '', volume: f?.volume ?? 1 };
    };
    const mk = (re: RegExp): Loop | null => {
      const f = find(re);
      return f.sfx ? this.bus.loop(f.sfx, f.volume) : null;
    };
    this.files.set('chime', find(/pa_chime/).sfx);
    this.files.set('flypast', find(/flypast/).sfx);
    this.files.set('bell', find(/tram_bell/).sfx);
    this.files.set('metro', find(/metro_pass/).sfx);
    this.files.set('church', find(/church_bells/).sfx);
    this.files.set('vintage', find(/vintage_flypast/).sfx);
    this.church = (a.events ?? []).find((e) => /church_bells/.test(e.sfx))?.at ?? null;
    this.pitStraight = { x: def.spline.points[0][0], z: def.spline.points[0][2] };
    this.loops = {
      park: mk(/park_day|spring_haze/),
      festival: mk(/festival/),
      crowd: mk(/grandstand/),
      wing: mk(/wing_canopy/),
    };
    const pts = (g: string): { x: number; z: number }[] =>
      (placements.groups?.[g] ?? []).map((s) => ({ x: s.x, z: s.z }));
    this.stands = pts('stands');
    this.fanzone = pts('fanzone');
    this.trams = pts('trams');
    this.wings = (placements.groups?.venue ?? []).filter((r) => /wing_bridge/.test(r.model ?? ''));
    const lap = def.spline.points;
    this.metro = {
      x: lap.reduce((s, q) => s + q[0], 0) / lap.length,
      z: Math.min(...lap.map((q) => q[2])) - 150,
    };
    this.offs.push(
      events.on('lapComplete', (e) => {
        if (e.carId === 'player' && e.lap + 1 === this.def.laps) this.playFlat('chime', CHIME_GAIN);
      }),
    );
  }

  private playAt(file: string | undefined, gain: number, x: number, y: number, z: number, ref = 30): void {
    const buf = file ? this.bus.buffer(file) : undefined;
    const ctx = this.bus.ctx;
    if (!buf || ctx.state !== 'running') return;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const g = ctx.createGain();
    g.gain.value = gain;
    const panner = ctx.createPanner();
    panner.panningModel = 'equalpower';
    panner.distanceModel = 'inverse';
    panner.refDistance = ref;
    panner.rolloffFactor = 1;
    panner.positionX.value = x;
    panner.positionY.value = y;
    panner.positionZ.value = z;
    src.connect(g).connect(panner).connect(this.bus.sfx);
    src.start();
    src.onended = () => panner.disconnect();
  }

  private playFlat(key: string, gain: number): void {
    const file = this.files.get(key);
    if (file) this.bus.play({ file, gain, fadeOut: 0.6 });
  }

  update(dt: number, s: AudioState): void {
    this.loops.park?.setLevel(1, 0.5);
    this.loops.festival?.setLevel(zoneLevel(this.fanzone, s.x, s.z, FESTIVAL_RADIUS_M, FESTIVAL_FULL_M), 0.4);
    this.loops.crowd?.setLevel(zoneLevel(this.stands, s.x, s.z, CROWD_RADIUS_M, CROWD_FULL_M), 0.3);
    this.loops.wing?.setLevel(zoneLevel(this.wings, s.x, s.z, WING_RADIUS_M, WING_FULL_M), 0.2);
    this.metroIn -= dt;
    if (this.metroIn <= 0) {
      this.metroIn = METRO_EVERY_SEC;
      this.playAt(this.files.get('metro'), METRO_GAIN, this.metro.x, s.y + 8, this.metro.z, 180);
    }
    if (!this.chimedGrid) {
      this.chimedGrid = true;
      this.playFlat('chime', CHIME_GAIN);
    }
    this.clock += dt;
    if (!this.churchRung && this.church && this.clock > CHURCH_AT_SEC) {
      this.churchRung = true;
      this.playAt(
        this.files.get('church'),
        CHURCH_GAIN,
        this.church[0],
        this.church[1] + 15,
        this.church[2],
        CHURCH_REF_M,
      );
    }
    if (!this.vintagePassed && this.clock > VINTAGE_AT_SEC) {
      this.vintagePassed = true;
      this.playAt(this.files.get('vintage'), VINTAGE_GAIN, this.pitStraight.x, s.y + 90, this.pitStraight.z, 120);
    }
    this.sinceFlypast += dt;
    const p = s.plane;
    if (p && this.sinceFlypast > FLYPAST_GAP_SEC && Math.hypot(p.x - s.x, p.z - s.z) < FLYPAST_M) {
      this.sinceFlypast = 0;
      this.playAt(this.files.get('flypast'), FLYPAST_GAIN, p.x, p.y, p.z, 160);
    }
    this.bellIn -= dt;
    if (this.bellIn <= 0) {
      this.bellIn = BELL_EVERY_SEC * (0.7 + ((Math.sin(s.x * 0.37 + s.z) + 1) / 2) * 0.6);
      let best: { x: number; z: number } | null = null;
      let bestD = BELL_M;
      for (const t of this.trams) {
        const d = Math.hypot(t.x - s.x, t.z - s.z);
        if (d < bestD) {
          bestD = d;
          best = t;
        }
      }
      if (best) this.playAt(this.files.get('bell'), BELL_GAIN, best.x, s.y + 2, best.z, 40);
    }
    const L = this.bus.ctx.listener;
    if (L.positionX) {
      L.positionX.value = s.x;
      L.positionY.value = s.y + 2;
      L.positionZ.value = s.z;
      L.forwardX.value = Math.sin(s.yaw);
      L.forwardY.value = 0;
      L.forwardZ.value = Math.cos(s.yaw);
      L.upX.value = 0;
      L.upY.value = 1;
      L.upZ.value = 0;
    }
  }

  dispose(): void {
    for (const off of this.offs) off();
    for (const l of Object.values(this.loops)) l?.stop();
  }
}
