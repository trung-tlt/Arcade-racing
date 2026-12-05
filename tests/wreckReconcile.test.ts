import { describe, expect, it } from 'vitest';
import { OnlineSession } from '../src/net/OnlineSession';
import type { BodyState, ReconcileBody } from '../src/net/Reconciler';
import { FLAG_WRECKED, type ServerMsg } from '../src/shared/protocol';

type Snap = Extract<ServerMsg, { t: 'snap' }>;

/** Own car frozen (a wreck) where it was last put; the server's wreck 17.5 m behind it, still carrying 50 m/s. */
function setup(): { s: OnlineSession; sets: BodyState[] } {
  const sets: BodyState[] = [];
  let p: [number, number, number] = [0, 0, 0];
  const body: ReconcileBody = {
    read: (o) => {
      o.p = [...p];
      o.q = [0, 0, 0, 1];
      o.v = [0, 0, 0];
      o.w = [0, 0, 0];
    },
    nudge: () => undefined,
    set: (st) => {
      sets.push(st);
      p = [...st.p];
    },
  };
  const s = new OnlineSession('p1');
  s.setBody(body);
  for (let t = 1; t <= 60; t++) s.afterStep(t);
  return { s, sets };
}

const snap = (tick: number, fl: number, z = -17.5): Snap =>
  ({
    t: 'snap',
    tick,
    time: tick / 60,
    ack: tick + 21,
    late: 0,
    cars: [{ id: 'p1', p: [0, 0, z], q: [0, 0, 0, 1], v: [0, 0, 50], w: [0, 0, 0], hp: 0, nb: 0, rs: 0, fl }],
    ev: [],
    rk: [],
    pk: [],
  }) as unknown as Snap;

describe('own car while wrecked', () => {
  it('is put on the frozen server wreck once, not dead-reckoned along its stale velocity every snapshot', () => {
    const { s, sets } = setup();
    let tick = 60;
    for (const at of [30, 45, 60, 75]) {
      for (; tick < at + 21; tick++) s.afterStep(tick + 1); // the local sim keeps stepping (the car is frozen)
      s.onSnapshot(snap(at, FLAG_WRECKED), at / 60);
    }
    expect(sets).toHaveLength(1);
    expect(sets[0].p[2]).toBeCloseTo(-17.5, 6);
    expect(sets[0].v).toEqual([0, 0, 0]);
  });

  it('still reconciles a live car', () => {
    const { s, sets } = setup();
    // The same 17.5 m gap on a live car is a real error: one hard snap.
    s.onSnapshot(snap(30, 0), 0.5);
    expect(sets).toHaveLength(1);
  });
});
