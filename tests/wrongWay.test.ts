import { describe, expect, it } from 'vitest';
import { RACE } from '../src/core/Data';
import { WrongWayWatch } from '../src/race/WrongWay';

const cfg = { againstDot: -0.35, clearDot: 0.2, holdSec: 1 };
const run = (w: WrongWayWatch, sec: number, dot: number, active = true): boolean => {
  let on = false;
  for (let i = 0; i < Math.round(sec * 60); i++) on = w.update(1 / 60, dot, active);
  return on;
};

describe('wrong-way warning', () => {
  it('has sane numbers in race.json', () => {
    expect(RACE.wrongWay.againstDot).toBeLessThan(0);
    expect(RACE.wrongWay.clearDot).toBeGreaterThan(RACE.wrongWay.againstDot);
    expect(RACE.wrongWay.holdSec).toBeGreaterThan(0);
  });

  it('warns only after the car has faced backwards for the hold time', () => {
    const w = new WrongWayWatch(cfg);
    expect(run(w, 0.9, -1)).toBe(false);
    expect(run(w, 0.2, -1)).toBe(true);
  });

  it('stays quiet driving forwards, side-on, or in a quick spin', () => {
    const w = new WrongWayWatch(cfg);
    expect(run(w, 3, 1)).toBe(false);
    expect(run(w, 3, 0)).toBe(false);
    run(w, 0.6, -1);
    run(w, 0.1, 0);
    expect(run(w, 0.6, -1)).toBe(false);
  });

  it('holds while side-on and clears once the car points forwards again', () => {
    const w = new WrongWayWatch(cfg);
    run(w, 1.5, -1);
    expect(run(w, 1, 0)).toBe(true);
    expect(run(w, 0.1, 0.5)).toBe(false);
  });

  it('resets when the race is not running or the car is wrecked', () => {
    const w = new WrongWayWatch(cfg);
    run(w, 1.5, -1);
    expect(run(w, 0.1, -1, false)).toBe(false);
    expect(run(w, 0.5, -1)).toBe(false);
  });
});
