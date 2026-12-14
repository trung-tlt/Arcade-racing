import { beforeAll, describe, expect, it } from 'vitest';
import { CARS } from '../src/core/Data';
import { NetPilot } from '../src/net/NetPilot';
import { RaceSim, initSim } from '../src/sim/RaceSim';
import { snapOfEntry } from '../src/sim/snapshot';

beforeAll(async () => {
  await initSim();
});

// Rapier's hard CCD cut steps short against the road (the car kept its velocity but barely moved), which stuttered
// every car and made online prediction snap about once a second.
describe('road contact at speed', () => {
  it.each([
    'ardennes',
    'cat_lai',
    'monte_carlo',
    'suzuka_hills',
    'marina_bay',
    'albert_park',
    'shanghai_jiading',
    'silverstone_airfield',
  ])(
    'every car travels as far as its velocity says on %s',
    (trackId) => {
      for (const car of CARS) {
        const sim = new RaceSim({
          trackId,
          laps: 1,
          combat: false,
          slots: [{ id: 'p1', carId: car.id, kind: 'human', gridSlot: 5 }],
        });
        const body = sim.entries[0].car.physics.body;
        const pilot = new NetPilot(trackId, 'p1', car.id);
        let want = 0;
        let got = 0;
        for (let i = 0; i < 60 * 30; i++) {
          const view = [snapOfEntry(sim.entries[0], 1, 0, false)];
          sim.setInput('p1', pilot.read(view, sim.entries[0].race.controlsLocked));
          const a = { ...body.translation() };
          sim.step();
          const b = body.translation();
          const v = body.linvel();
          const moved = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
          const expected = Math.hypot(v.x, v.y, v.z) / 60;
          if (expected < 0.5 || moved > 5) continue; // slow, or a respawn
          want += expected;
          got += moved;
        }
        sim.dispose();
        expect(got / want, car.id).toBeGreaterThan(0.97);
      }
    },
    60_000,
  );
});
