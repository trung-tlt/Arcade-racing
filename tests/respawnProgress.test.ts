import { beforeAll, describe, expect, it } from 'vitest';
import { respawnPose } from '../src/race/Respawn';
import { RaceSim, initSim } from '../src/sim/RaceSim';

beforeAll(async () => {
  await initSim();
});

// A reset can move a car further than the windowed progress search reaches. Progress then stayed where the car had
// been, no later checkpoint counted and the lap could not be finished.
describe('track progress after a reset to the last checkpoint', () => {
  it.each([
    ['marina_bay', 3, 0.59],
    ['albert_park', 5, 0.798],
    ['ardennes', 2, 0.483],
  ])('follows the car on %s', (trackId, passed, fromT) => {
    const sim = new RaceSim({
      trackId,
      laps: 2,
      combat: false,
      slots: [{ id: 'p1', carId: 'kestrel_gt', kind: 'human', gridSlot: 0 }],
    });
    const e = sim.entries[0];
    for (let i = 0; i < 60 * 12; i++) sim.step();
    for (let i = 0; i < passed; i++) e.race.laps.passCheckpoint(i);
    e.car.respawn(respawnPose(sim.path, fromT, 0));
    e.t = fromT;
    sim.step();
    const back = e.race.respawnT;
    sim.requestReset('p1');
    for (let i = 0; i < 60; i++) sim.step();
    expect(Math.abs(e.t - back) * sim.path.lengthM).toBeLessThan(10);
    sim.dispose();
  });
});
