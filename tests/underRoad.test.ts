import { beforeAll, describe, expect, it } from 'vitest';
import { RACE } from '../src/core/Data';
import { RaceSim, initSim } from '../src/sim/RaceSim';

beforeAll(async () => {
  await initSim();
});

// Seen online on Shanghai: a car under the road at 400 km/h drove on there for 6 s, rescued only once it slowed.
describe('a car under the road', () => {
  it.each([1.3, 2.7])('is put back at once however fast it is going (%f m down)', (downM) => {
    const sim = new RaceSim({
      trackId: 'shanghai_jiading',
      laps: 1,
      combat: false,
      slots: [{ id: 'p1', carId: 'kestrel_gt', kind: 'human', gridSlot: 0 }],
    });
    for (let i = 0; i < 60 * 6; i++) sim.step();
    expect(sim.recoverLog).toHaveLength(0);
    const e = sim.entries[0];
    const body = e.car.physics.body;
    const p = body.translation();
    const yaw = e.car.physics.yaw;
    body.setTranslation({ x: p.x, y: p.y - downM, z: p.z }, true);
    body.setLinvel({ x: Math.sin(yaw) * 80, y: 0, z: Math.cos(yaw) * 80 }, true);
    for (let i = 0; i < Math.ceil(RACE.fall.underRoadHoldSec * 60) + 3; i++) sim.step();
    expect(sim.recoverLog.map((r) => r.why)).toEqual(['under_road']);
    expect(body.translation().y).toBeGreaterThan(sim.path.pointAt(e.t).y);
    sim.dispose();
  });
});
