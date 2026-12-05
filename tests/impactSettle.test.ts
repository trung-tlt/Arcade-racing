import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, describe, expect, it } from 'vitest';
import { HANDLING, getCarDef } from '../src/core/Data';
import { CarPhysics, IDLE_CONTROLS } from '../src/vehicle/CarPhysics';

beforeAll(async () => {
  await RAPIER.init();
});

/** Rotora at 250 km/h on flat ground; `kick` runs between preStep and world.step (a collision's result). */
function setup(): { car: CarPhysics; step: (kick?: () => void) => void } {
  const world = new RAPIER.World({ x: 0, y: HANDLING.world.gravity, z: 0 });
  world.timestep = 1 / 60;
  world.createCollider(RAPIER.ColliderDesc.cuboid(5000, 0.5, 5000).setTranslation(0, -0.5, 0));
  const car = new CarPhysics(RAPIER, world, getCarDef('rotora_gtp'), HANDLING, { x: 0, y: 0.4, z: -4000, yaw: 0 });
  const step = (kick?: () => void): void => {
    car.preStep(1 / 60, { ...IDLE_CONTROLS, throttle: 1 });
    kick?.();
    world.step();
    car.postStep();
  };
  for (let i = 0; i < 60; i++) step();
  car.body.setLinvel({ x: 0, y: 0, z: 250 / 3.6 }, true);
  step();
  return { car, step };
}

/** Roll rate about the body's forward axis. */
const rollRate = (car: CarPhysics): number => {
  const q = car.body.rotation();
  const w = car.body.angvel();
  return (
    w.x * 2 * (q.x * q.z + q.w * q.y) + w.y * 2 * (q.y * q.z - q.w * q.x) + w.z * (1 - 2 * (q.x * q.x + q.y * q.y))
  );
};
const tip = (car: CarPhysics, vy: number) => (): void => {
  car.body.setAngvel({ x: 0, y: 0, z: 6 }, true);
  const v = car.body.linvel();
  car.body.setLinvel({ x: v.x, y: vy, z: v.z }, true);
};

describe('settling after a hard hit', () => {
  it('caps roll rate and upward speed on the hit and for the next steps, then lets go', () => {
    const { car, step } = setup();
    const max = HANDLING.body.maxTiltRateAfterImpactRadS;
    // The hit: 10 m/s of speed lost and a roll kick.
    step(() => {
      const v = car.body.linvel();
      car.body.setLinvel({ x: v.x, y: 4, z: v.z - 10 }, true);
      car.body.setAngvel({ x: 0, y: 0, z: 6 }, true);
    });
    expect(Math.abs(rollRate(car))).toBeLessThanOrEqual(max + 1e-6);
    expect(car.body.linvel().y).toBeLessThanOrEqual(HANDLING.body.maxUpWhileSettlingMps + 1e-6);
    // A few steps later (the bounce that used to tip the car), still capped.
    for (let i = 0; i < 5; i++) step();
    step(tip(car, 4));
    expect(Math.abs(rollRate(car))).toBeLessThanOrEqual(max + 1e-6);
    expect(car.body.linvel().y).toBeLessThanOrEqual(HANDLING.body.maxUpWhileSettlingMps + 1e-6);
    // After the window, nothing is capped (crests and jumps are untouched).
    for (let i = 0; i < HANDLING.body.impactSettleSec * 60; i++) step();
    step(tip(car, 4));
    expect(Math.abs(rollRate(car))).toBeGreaterThan(max * 2);
  });

  it('does nothing without a hit', () => {
    const { car, step } = setup();
    step(tip(car, 4));
    expect(Math.abs(rollRate(car))).toBeGreaterThan(HANDLING.body.maxTiltRateAfterImpactRadS * 2);
  });
});
