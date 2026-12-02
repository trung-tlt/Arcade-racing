import type { TrackDef } from '../core/Data';
import type { EventBus } from '../core/Events';
import type { AudioBus } from './AudioBus';
import { crossed, zoneLevel } from './ArdennesAudio';

/**
 * Map 8's sound bed, driven by the track JSON's `audio` block: the city-night loop everywhere, the night crowd within
 * 90 m of a stand, the water lapping on both bridges and the bay straight, the thump of each axle-pair crossing a bridge
 * joint, fireworks over the bay at the start and the flag, and the PA chime on the grid and as the final lap starts.
 */
interface AudioBlock {
  ambience?: { sfx: string; where?: string; volume: number }[];
  events?: { sfx: string; when?: string }[];
}

export const CROWD_RADIUS_M = 90;
export const CROWD_FULL_M = 30;
/** Water is heard within this distance (m, along the lap) of a bridge or the bay straight, full inside the bridge itself. */
export const WATER_FADE_T = 0.004;
const JOINT_MIN_KMH = 40;
const JOINT_GAIN = 0.7;
const CHIME_GAIN = 0.7;
const FIREWORK_GAIN = 0.8;
/** Fireworks are far away over the bay (world x / z of the centre of the bay). */
const FIREWORK_AT = { x: -60, y: 120, z: 800 };

export interface Placements {
  groups: Record<string, { model?: string; x: number; z: number }[]>;
}

export interface AudioState {
  t: number;
  lap: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  cars: { id: string; t: number; x: number; y: number; z: number; speedKmh: number }[];
}

export function trackAudioFiles(def: TrackDef): string[] {
  const a = def.raw.audio as AudioBlock | undefined;
  if (!a) return [];
  return [...new Set([...(a.ambience ?? []).map((x) => x.sfx), ...(a.events ?? []).map((x) => x.sfx)])];
}

/** Bridge and bay-straight spans as along-lap `[from, to]` pairs after the start-line rotation. */
export function waterSpans(def: TrackDef): [number, number][] {
  const shift = (def.raw.startShiftT as number | undefined) ?? 0;
  const wrap = (t: number): number => ((t % 1) + 1) % 1;
  const bridges = (def.raw.elevation as { bridges?: { fromT: number; toT: number }[] } | undefined)?.bridges ?? [];
  const corners = (def.raw.corners as { id: string; t: number }[] | undefined) ?? [];
  const spans: [number, number][] = bridges.map((b) => [wrap(b.fromT - shift), wrap(b.toT - shift)]);
  // The bay straight runs from the Esplanade bridge to the Float esses.
  const last = bridges[bridges.length - 1];
  const esses = corners.find((c) => /float|esses/i.test(`${c.id} ${(c as { name?: string }).name ?? ''}`));
  if (last && esses) spans.push([wrap(last.toT - shift), wrap(esses.t - shift)]);
  return spans;
}

interface Loop {
  setLevel(level: number, rampSec?: number): void;
  stop(): void;
}

export class MarinaAudio {
  private readonly stands: { x: number; z: number }[];
  private readonly loops: Record<'city' | 'crowd' | 'water', Loop | null>;
  private readonly files = new Map<string, string>();
  private readonly lastT = new Map<string, number>();
  private readonly joints: number[];
  private readonly water: [number, number][];
  private chimedGrid = false;
  private firedStart = false;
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
    this.files.set('joint', find(/bridge_joint/).sfx);
    this.files.set('chime', find(/pa_chime/).sfx);
    this.files.set('firework', find(/firework/).sfx);
    this.loops = { city: mk(/city_night/), crowd: mk(/night_crowd/), water: mk(/bay_lap/) };
    this.stands = (placements.groups?.stands ?? []).map((s) => ({ x: s.x, z: s.z }));
    this.water = waterSpans(def);
    const shift = (def.raw.startShiftT as number | undefined) ?? 0;
    const wrap = (t: number): number => ((t % 1) + 1) % 1;
    const bridges = (def.raw.elevation as { bridges?: { fromT: number; toT: number }[] } | undefined)?.bridges ?? [];
    this.joints = bridges.flatMap((b) => [wrap(b.fromT - shift), wrap(b.toT - shift)]);
    this.offs.push(
      events.on('lapComplete', (e) => {
        if (e.carId === 'player' && e.lap + 1 === this.def.laps) this.playFlat('chime', CHIME_GAIN);
      }),
      events.on('raceFinished', (e) => {
        if (e.carId === 'player')
          this.playAt(this.files.get('firework'), FIREWORK_GAIN, FIREWORK_AT.x, FIREWORK_AT.y, FIREWORK_AT.z);
      }),
    );
  }

  private playAt(file: string | undefined, gain: number, x: number, y: number, z: number): void {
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
    panner.refDistance = 30;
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

  /** 1 inside a water span, fading to 0 within `WATER_FADE_T` of it. */
  private waterLevel(t: number): number {
    const wrap = (x: number): number => ((x % 1) + 1) % 1;
    let best = 0;
    for (const [from, to] of this.water) {
      const inside = wrap(t - from) <= wrap(to - from);
      const dist = Math.min(wrap(from - t), wrap(t - to));
      best = Math.max(best, inside ? 1 : Math.max(0, 1 - dist / WATER_FADE_T));
    }
    return best;
  }

  update(_dt: number, s: AudioState): void {
    this.loops.city?.setLevel(1, 0.5);
    this.loops.crowd?.setLevel(zoneLevel(this.stands, s.x, s.z, CROWD_RADIUS_M, CROWD_FULL_M), 0.3);
    this.loops.water?.setLevel(this.waterLevel(s.t), 0.4);
    if (!this.chimedGrid) {
      this.chimedGrid = true;
      this.playFlat('chime', CHIME_GAIN);
    }
    if (!this.firedStart && s.lap >= 1) {
      this.firedStart = true;
      this.playAt(this.files.get('firework'), FIREWORK_GAIN, FIREWORK_AT.x, FIREWORK_AT.y, FIREWORK_AT.z);
    }
    for (const c of s.cars) {
      const prev = this.lastT.get(c.id);
      this.lastT.set(c.id, c.t);
      if (prev === undefined || c.speedKmh < JOINT_MIN_KMH) continue;
      if (this.joints.some((j) => crossed(prev, c.t, j)))
        this.playAt(this.files.get('joint'), JOINT_GAIN, c.x, c.y, c.z);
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
