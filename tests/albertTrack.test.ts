import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALBERT, ALL_TRACKS, RACE, TRACKS, getTrack, roadWidthAt } from '../src/core/Data';
import { albertWindowFor, flightAt, inPitZone, placedYaw, runoffAt, turnRates } from '../src/world/albertLayout';
import { computeTrackShape } from '../src/sim/TrackColliders';
import { relaxTightBends } from '../src/world/relaxBends';
import { TrackPath } from '../src/world/TrackPath';

const placements = JSON.parse(readFileSync('public/assets/tracks/albert_park_placements.json', 'utf8')) as {
  groups: Record<string, { model: string; x: number; z: number; t?: number; lat?: number }[]>;
};
const path = new TrackPath(
  relaxTightBends(ALBERT.spline.points, RACE.track.minTurnRadiusM),
  RACE.track.sampleSpacingM,
  RACE.track.projectWindowSamples,
);

describe('Albert Park Lake Circuit (Map 9)', () => {
  it('is the 9th map: a bright day parkland circuit, 2 laps, 5.3 km, rotated to the start line, on the menus', () => {
    expect(ALL_TRACKS.indexOf(ALBERT)).toBe(8);
    expect(TRACKS).toContain(ALBERT);
    expect(getTrack('albert_park')).toBe(ALBERT);
    expect(ALBERT.timeOfDay).toBe('day');
    expect(ALBERT.laps).toBe(2);
    expect(ALBERT.lapLengthM).toBe(5284);
    expect((ALBERT.raw.startLine as { t: number }).t).toBe(0);
    expect(typeof ALBERT.raw.startShiftT).toBe('number');
    // The pit straight is 15 m wide, the narrowest stretch 13 m.
    expect(roadWidthAt(ALBERT, 0)).toBe(15);
    const widths = Array.from({ length: 400 }, (_, i) => roadWidthAt(ALBERT, i / 400));
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(13);
    expect(path.lengthM).toBeGreaterThan(5100);
    expect(path.lengthM).toBeLessThan(5450);
  });

  it('has its sun to the north (southern hemisphere): the light travels south (+z) and down', () => {
    const sun = ALBERT.daylight?.sun.dir;
    expect(sun).toBeDefined();
    expect(sun?.[2]).toBeGreaterThan(0.4);
    expect(sun?.[1]).toBeLessThan(-0.6);
    expect(ALBERT.daylight?.skyGradient?.zenith).toBe('#1A4DB8');
    expect(ALBERT.daylight?.toneMappingExposure).toBe(0.55);
  });

  it('puts the physics walls on the drawn barriers: the pit wall, the verges and the gravel traps', () => {
    const shape = computeTrackShape(ALBERT, path);
    const n = path.count;
    for (let i = 0; i < n; i++) {
      // Never inside the carriageway.
      expect(shape.wallL[i]).toBeGreaterThanOrEqual(shape.half[i] - 1e-3);
      expect(shape.wallR[i]).toBeGreaterThanOrEqual(shape.half[i] - 1e-3);
    }
    // Along the pit straight the right-hand wall is the pit wall, about 1 m outside the 15 m road.
    const startI = Math.round((80 / path.lengthM) * n);
    expect(shape.wallR[startI]).toBeGreaterThan(7.5);
    expect(shape.wallR[startI]).toBeLessThan(9);
    // Most of the lap: a wall behind a ~6 m verge; at the big corners it stands 25 m or more out.
    const left = Array.from(shape.wallL).sort((a, b) => a - b);
    expect(left[left.length >> 1]).toBeGreaterThan(12);
    expect(left[left.length >> 1]).toBeLessThan(14);
    expect(left[left.length - 1]).toBeGreaterThan(25);
  });

  it('marks the outside of bends for gravel, and the pit zone across the start line', () => {
    const rates = turnRates(path.tx, path.tz, path.lengthM);
    const outside = (side: 'left' | 'right'): number =>
      Array.from(rates).filter((_, i) => runoffAt(i, side, rates, path.lengthM, []).outside).length;
    // A clockwise lap turns right more than left, so the outside (left) of bends gets more gravel.
    expect(outside('left')).toBeGreaterThan(outside('right'));
    const pit = (ALBERT.raw.startLine as { pitLane: { entryT: number; exitT: number } }).pitLane;
    expect(inPitZone(0, pit.entryT, pit.exitT, path.lengthM)).toBe(true);
    expect(inPitZone(0.5, pit.entryT, pit.exitT, path.lengthM)).toBe(false);
  });

  it('flies the air show on a closed loop at constant height', () => {
    const start = { x: 10, y: 165, z: -20 };
    const a = flightAt(0, start, 0.8);
    const loop = 2 * 1600 + 2 * Math.PI * 450;
    const b = flightAt(loop, start, 0.8);
    expect(b.x).toBeCloseTo(a.x, 6);
    expect(b.z).toBeCloseTo(a.z, 6);
    // Halfway round it flies back the other way, 900 m to the side.
    const h = flightAt(1600 + Math.PI * 450 + 800, start, 0.8);
    expect(Math.abs(Math.cos(h.yaw - 0.8) + 1)).toBeLessThan(1e-6);
    expect(Math.hypot(h.x - start.x, h.z - start.z)).toBeCloseTo(900, 3);
    for (let s = 0; s < loop; s += 97) expect(flightAt(s, start, 0.8).y).toBe(165);
  });

  it('turns the overpasses so their span (local X) crosses the track', () => {
    const shift = ALBERT.raw.startShiftT as number;
    for (const r of placements.groups.overpasses) {
      const t = ((((r.t ?? 0) - shift) % 1) + 1) % 1;
      const tg = path.tangentAt(t);
      const yaw = placedYaw(r.model, (r as unknown as { rotY: number }).rotY);
      const along = Math.abs(Math.cos(yaw) * tg.x - Math.sin(yaw) * tg.z) / Math.hypot(tg.x, tg.z);
      expect(along).toBeLessThan(0.1);
    }
  });

  it('draws every placed model in some window and keeps the props off the carriageway', () => {
    const models = new Set(Object.values(placements.groups).flatMap((g) => g.map((r) => r.model)));
    for (const m of models) expect(albertWindowFor(m).radiusM).toBeGreaterThan(0);
    // Barriers stand beside the road, never on it.
    for (const r of placements.groups.barrier) expect(Math.abs(r.lat ?? 99)).toBeGreaterThan(7.5);
    const counts = Object.fromEntries(Object.entries(placements.groups).map(([k, v]) => [k, v.length]));
    expect(counts.stands).toBe(28);
    expect(counts.air).toBe(3);
    expect(counts.trees).toBeGreaterThan(4000);
  });
});
