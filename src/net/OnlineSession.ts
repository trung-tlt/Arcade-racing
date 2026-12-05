import { FLAG_WRECKED, type NetEvent, type ServerMsg, type SnapCar, type SnapRocket } from '../shared/protocol';
import { ClockSync } from './ClockSync';
import { Interpolator, PoseSmoother, type RemotePose } from './Interpolator';
import { Reconciler, type ReconcileBody, type ReconcileResult } from './Reconciler';

const ZERO3: [number, number, number] = [0, 0, 0];

type Snap = Extract<ServerMsg, { t: 'snap' }>;

/** First guess for how many ticks the local sim runs ahead of the server; the margin controller corrects it. */
export const INITIAL_LEAD_TICKS = 8;
/** The margin (ticks between our newest input frame and the server's tick) the controller aims to stay within. */
const MARGIN_WINDOW = 30;
/** Snapshots round the bar count to 0.01; anything under this is rounding, not a pickup. */
const NITRO_TOLERANCE_BARS = 0.05;
const NITRO_HISTORY_TICKS = 180;
const TARGET_MIN_MARGIN = 6;
const TARGET_MAX_MARGIN = 18;
/** Most the controller will ask for in one review: catching up a stalled tab, or holding back after a burst. */
const MAX_CATCHUP_TICKS = 600;
const MAX_HOLD_TICKS = 120;
/**
 * The server only takes input frames up to 90 ticks ahead of its own tick, and stops acking beyond that. A client that
 * ran further ahead then reads "no acks" as "I am behind", catches up more and never comes back (a runaway). So the lead
 * over the newest snapshot is measured directly: above `MAX_SANE_LEAD_TICKS` the client holds back toward
 * `TARGET_LEAD_TICKS`, whatever the margins say, and no catch-up may take it past `SAFE_CATCHUP_LEAD_TICKS`.
 */
const MAX_SANE_LEAD_TICKS = 70;
const TARGET_LEAD_TICKS = 30;
const SAFE_CATCHUP_LEAD_TICKS = 60;
/** When the server has acked nothing yet (we have been too far behind to send), assume this one-way delay (ticks). */
const FALLBACK_LATENCY_TICKS = 6;
/** Seconds the drawn remote cars lag behind the newest snapshot. */
export const INTERP_DELAY_SEC = 0.1;
/** The drawn delay grows with the jitter actually seen (p95 of the gaps between snapshots) up to this, and never below the base. */
const MAX_INTERP_DELAY_SEC = 0.3;
const GAP_WINDOW = 100;
/** Seconds added on top of the p95 gap. */
const GAP_HEADROOM_SEC = 0.04;
/** Per snapshot: the delay rises fast (a stutter is visible at once) and falls slowly (no wobble). */
const DELAY_RISE_PER_SNAP = 0.004;
const DELAY_FALL_PER_SNAP = 0.0004;

export interface ReconcileLogEntry extends ReconcileResult {
  nearOther: boolean;
  tick: number;
  /** Diagnostics: ticks the local sim was ahead, the server car's speed (m/s) and flags, our own flags at that tick
   * (-1 unknown), and ticks since the previous hard snap (-1 none yet). */
  lead?: number;
  spd?: number;
  /** The server car's rotation, to split the error into forward / lateral / vertical. */
  sq?: [number, number, number, number];
  sfl?: number;
  lfl?: number;
  sinceSnap?: number;
}

/**
 * Everything a client does with the server's snapshots, independent of how it renders: tick-aligned prediction for the
 * own car (`Reconciler`), interpolation of everyone else, the clock, and the controller that keeps the client a few ticks
 * ahead of the server. `SimClient` (headless, tested) and `Game` (browser) both drive this same class.
 */
/** What the session needs from the own car's nitro tank. */
export interface NitroBars {
  bars: number;
  add(bars: number): number;
}

export class OnlineSession {
  readonly clock = new ClockSync();
  readonly reconciler = new Reconciler();
  readonly log: ReconcileLogEntry[] = [];
  /** Client-authority mode: the own car is never corrected (the server follows it); the reconciler only measures. */
  clientAuthority = false;
  snap: Snap | null = null;
  /** Ticks the sim should add (+) or skip (-), steered from the server's margin reports. */
  private advance = 0;
  private readonly margins: number[] = [];
  private lastLate = 0;
  private lastArrivalSec = Number.NaN;
  private readonly gaps: number[] = [];
  /** The delay remote cars are drawn behind the newest snapshot (adapts to the link's jitter). */
  private delaySec: number;
  private ownRs = -1;
  /** The server's reset count for the own car as last adopted (sent with pose frames so a teleport in flight wins). */
  get adoptedResets(): number {
    return Math.max(0, this.ownRs);
  }
  private readonly remotes = new Map<string, { ip: Interpolator; sm: PoseSmoother; pose: RemotePose }>();
  private body: ReconcileBody | null = null;
  /** Ticks still to add (+) or hold (-): diagnostics. */
  get pendingAdvance(): number {
    return this.advance;
  }

  /** Called with the events that arrived in a snapshot, in order (combat feedback, wrecks, pickups). */
  onEvents: ((events: NetEvent[], snap: Snap) => void) | null = null;
  /** Called when the server teleports our own car (wreck respawn, reset), before its state is adopted. */
  onOwnTeleport: ((c: SnapCar) => void) | null = null;
  /** Rockets in flight as of the newest snapshot, the local time it arrived, and the pickups currently taken. */
  rockets: SnapRocket[] = [];
  rocketsAtSec = 0;
  takenPickups: number[] = [];

  /** Lowest margin seen in the last review window (diagnostics). */
  minMargin = Infinity;
  /** The newest margin report: ticks our newest input frame was ahead of the server's tick (diagnostics). */
  lastMargin = 0;
  localTick = 0;
  private nitro: NitroBars | null = null;
  /** The own tank per local tick, with the total adopted from the server by then (so a snapshot compares like with like). */
  private readonly nitroHist = new Map<number, { bars: number; adj: number }>();
  private nitroAdj = 0;
  /** The own car's snapshot-style flags (`FLAG_*`) right now, for the correction log; and those flags per local tick. */
  ownFlags: (() => number) | null = null;
  private readonly flagHist = new Map<number, number>();
  private lastSnapTick = -1;

  constructor(
    readonly selfId: string,
    private readonly interpDelaySec = INTERP_DELAY_SEC,
  ) {
    this.delaySec = interpDelaySec;
  }

  /** Seconds the remote cars are drawn behind the server clock right now (diagnostics). */
  get interpDelay(): number {
    return this.delaySec;
  }

  /** The reconciler's access to the own car's physics body. Set once the car exists. */
  /** The own car's nitro tank: the server alone knows about bars from pickups, hits and takedowns, so its count is adopted. */
  setNitro(tank: NitroBars): void {
    this.nitro = tank;
    this.nitroHist.clear();
    this.nitroAdj = 0;
  }

  setBody(body: ReconcileBody): void {
    this.body = body;
  }

  /** How many local ticks to run before going live, given the first snapshot (we run `INITIAL_LEAD_TICKS` ahead). */
  startTicks(first: Snap): number {
    return first.tick + INITIAL_LEAD_TICKS;
  }

  /** Feed a snapshot. `nowSec`: the local clock (any monotonic seconds) when it arrived. */
  onSnapshot(m: Snap, nowSec: number): void {
    this.snap = m;
    this.clock.onSnapshot(m.time, nowSec);
    this.adaptDelay(nowSec);
    for (const c of m.cars) {
      if (c.id === this.selfId) this.onOwn(m, c);
      else this.onRemote(m, c);
    }
    this.rockets = m.rk;
    this.rocketsAtSec = nowSec;
    this.takenPickups = m.pk;
    if (m.ev.length > 0) this.onEvents?.(m.ev, m);
    this.steerLead(m);
  }

  /**
   * A fixed 100 ms buffer holds one lost 20 Hz snapshot. On a jittery link (mobile, a far server) gaps run longer, the
   * buffer runs dry and the other cars freeze and jump; so the buffer follows the p95 of the gaps actually seen.
   */
  private adaptDelay(nowSec: number): void {
    if (!Number.isNaN(this.lastArrivalSec)) {
      this.gaps.push(nowSec - this.lastArrivalSec);
      if (this.gaps.length > GAP_WINDOW) this.gaps.shift();
    }
    this.lastArrivalSec = nowSec;
    if (this.gaps.length < 20) return;
    const sorted = [...this.gaps].sort((a, b) => a - b);
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
    const target = Math.min(MAX_INTERP_DELAY_SEC, Math.max(this.interpDelaySec, p95 + GAP_HEADROOM_SEC));
    if (target > this.delaySec) this.delaySec = Math.min(target, this.delaySec + DELAY_RISE_PER_SNAP);
    else this.delaySec = Math.max(target, this.delaySec - DELAY_FALL_PER_SNAP);
  }

  private onOwn(m: Snap, c: SnapCar): void {
    const body = this.body;
    if (!body) return;
    if (this.ownRs >= 0 && c.rs !== this.ownRs) {
      // The server teleported us (wreck respawn / reset): adopt its state; the old history is meaningless.
      this.onOwnTeleport?.(c);
      body.set(this.reconciler.advanced(c, Math.max(0, this.localTick - m.tick)));
      this.reconciler.reset();
      this.nitroHist.clear();
      if (this.nitro) this.nitro.bars = c.nb;
      this.log.push({ kind: 'snap', errM: 0, errRad: 0, nearOther: false, tick: m.tick });
      this.lastSnapTick = -1;
    } else {
      // A wreck is frozen (body disabled) but its snapshot keeps the last velocity: dead-reckoning that ahead by the
      // lead moved the wreck ~17 m (at 180 km/h) at every snapshot. Frozen means still.
      const srv = (c.fl & FLAG_WRECKED) !== 0 ? { ...c, v: ZERO3, w: ZERO3 } : c;
      const res = this.reconciler.onSnapshot(m.tick, srv, body, this.localTick, this.clientAuthority);
      this.reconcileNitro(m.tick, c.nb);
      const near = m.cars.some((o) => o.id !== c.id && Math.hypot(o.p[0] - c.p[0], o.p[2] - c.p[2]) < 9);
      this.log.push({
        ...res,
        nearOther: near,
        tick: m.tick,
        lead: this.localTick - m.tick,
        spd: Math.hypot(c.v[0], c.v[1], c.v[2]),
        sq: c.q,
        sfl: c.fl,
        lfl: this.flagHist.get(m.tick) ?? -1,
        sinceSnap: this.lastSnapTick >= 0 ? m.tick - this.lastSnapTick : -1,
      });
      if (res.kind === 'snap') this.lastSnapTick = m.tick;
    }
    this.ownRs = c.rs;
  }

  private onRemote(m: Snap, c: SnapCar): void {
    let r = this.remotes.get(c.id);
    if (!r) {
      r = {
        ip: new Interpolator(),
        sm: new PoseSmoother(),
        pose: { p: [0, 0, 0], q: [0, 0, 0, 1], v: [0, 0, 0], st: 0, fl: 0, hp: 0, rs: 0, extrapolating: false },
      };
      this.remotes.set(c.id, r);
    }
    r.ip.push(m.time, c);
  }

  /**
   * Keep our input frames arriving a couple of ticks before the server needs them: too close (or late) and the client
   * runs extra ticks to get further ahead; too far ahead and it holds a tick or two. Reviewed every 10 snapshots, and
   * only once the previous correction has been fully played out (reviewing earlier would stack corrections on top of
   * ones that have not taken effect yet and wind the sim up).
   */
  private steerLead(m: Snap): void {
    // The server's view (how far ahead of its tick our newest frame arrived); until it has seen a frame from us, our own
    // lead over its tick less an assumed trip time stands in, so a client that starts far behind still finds its way.
    this.lastMargin = m.ack >= 0 ? m.ack - m.tick : this.localTick - m.tick - FALLBACK_LATENCY_TICKS;
    this.margins.push(this.lastMargin);
    const newLate = m.late > this.lastLate;
    this.lastLate = m.late;
    const lead = this.localTick - m.tick;
    if (lead > MAX_SANE_LEAD_TICKS) {
      this.advance = -Math.min(MAX_HOLD_TICKS, lead - TARGET_LEAD_TICKS);
      this.margins.length = 0;
      return;
    }
    if (Math.abs(this.advance) >= 1) {
      this.margins.length = 0; // still correcting: these margins describe the old situation
      return;
    }
    if (this.margins.length < MARGIN_WINDOW) return;
    // A low percentile rather than the minimum: one stalled frame should not wind the whole lead up.
    const sortedMargins = [...this.margins].sort((a, b) => a - b);
    const min = sortedMargins[Math.floor(sortedMargins.length * 0.1)];
    this.minMargin = min;
    this.margins.length = 0;
    if (min < TARGET_MIN_MARGIN || newLate) {
      // A small shortfall is trimmed gently; a big one (a throttled tab, a long stall) is caught up in one go.
      const wanted = Math.min(MAX_CATCHUP_TICKS, Math.max(1, TARGET_MIN_MARGIN - min));
      // Never catch up past the point where the server would stop accepting the frames.
      this.advance = Math.min(wanted, SAFE_CATCHUP_LEAD_TICKS - lead);
    } else if (min > TARGET_MAX_MARGIN) {
      this.advance = -Math.min(MAX_HOLD_TICKS, min - TARGET_MAX_MARGIN + 2);
    }
  }

  /** How many sim steps to run this frame: 0 holds a tick, 1 is normal, more catches up. */
  planSteps(): number {
    const n = this.plan();
    this.stepStats.frames++;
    if (n === 0) this.stepStats.holds++;
    else if (n > 1) this.stepStats.catchUps++;
    return n;
  }

  /** Frames the lead controller held (0 steps) or caught up (extra steps) since the counters were last read: visible hitches. */
  readonly stepStats = { frames: 0, holds: 0, catchUps: 0 };

  private plan(): number {
    if (this.advance >= 1) {
      // Small gaps close at +3 steps a frame; a large one (> 30 ticks) catches up in chunks of 16.
      const per = this.advance > 30 ? 16 : 3;
      const extra = Math.min(per, Math.floor(this.advance));
      this.advance -= extra;
      return 1 + extra;
    }
    if (this.advance <= -1) {
      this.advance += 1;
      return 0;
    }
    return 1;
  }

  /** Before each local step: blend a slice of any pending correction into the own car. */
  beforeStep(): void {
    if (this.body) this.reconciler.apply(this.body);
  }

  /** After each local step: remember the own car's state for this tick. */
  afterStep(localTick: number): void {
    this.localTick = localTick;
    if (this.body) this.reconciler.record(localTick, this.body);
    if (this.ownFlags) {
      this.flagHist.set(localTick, this.ownFlags());
      this.flagHist.delete(localTick - NITRO_HISTORY_TICKS);
    }
    if (this.nitro) {
      this.nitroHist.set(localTick, { bars: this.nitro.bars, adj: this.nitroAdj });
      this.nitroHist.delete(localTick - NITRO_HISTORY_TICKS);
    }
  }

  /** The server's bar count for the own car at `tick` against what we predicted: adopt the difference (earned elsewhere). */
  private reconcileNitro(tick: number, serverBars: number): void {
    const tank = this.nitro;
    const h = this.nitroHist.get(tick);
    if (!tank || !h) return;
    const predicted = h.bars + (this.nitroAdj - h.adj);
    const delta = serverBars - predicted;
    if (Math.abs(delta) < NITRO_TOLERANCE_BARS) return;
    const before = tank.bars;
    tank.add(delta);
    this.nitroAdj += tank.bars - before;
  }

  get ready(): boolean {
    return this.snap !== null && this.clock.ready;
  }

  /** Server sim time (s) the remote cars should be drawn at. */
  renderTime(nowSec: number): number {
    return this.clock.serverTime(nowSec) - this.delaySec;
  }

  /** The server time, in ticks, that the remote cars are being drawn at (sent with each input for lag compensation). */
  viewTick(nowSec: number): number | undefined {
    return this.clock.ready ? Math.max(0, this.renderTime(nowSec) * 60) : undefined;
  }

  /** The interpolated, smoothed pose of a remote car at `nowSec`, or null before its first snapshot. */
  remotePose(id: string, nowSec: number, dtSec: number): { pose: RemotePose; shown: [number, number, number] } | null {
    const r = this.remotes.get(id);
    if (!r) return null;
    const pose = r.ip.sample(this.renderTime(nowSec), r.pose);
    if (!pose) return null;
    return { pose, shown: r.sm.follow(pose, dtSec) };
  }

  remoteIds(): string[] {
    return [...this.remotes.keys()];
  }

  remoteSamples(id: string): number {
    return this.remotes.get(id)?.ip.size ?? 0;
  }
}
