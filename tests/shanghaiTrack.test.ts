import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALL_TRACKS, RACE, SHANGHAI, TRACKS, getTrack, roadWidthAt } from '../src/core/Data';
import { computeTrackShape } from '../src/sim/TrackColliders';
import { SHANGHAI_THEME } from '../src/world/parkThemes';
import { clearOfRoad } from '../src/world/marinaLayout';
import { relaxTightBends } from '../src/world/relaxBends';
import { keepShanghaiBuilding, planGround } from '../src/world/shanghaiLayout';
import { TrackPath } from '../src/world/TrackPath';

interface Row {
  model: string;
  x: number;
  z: number;
  rotY: number;
  t?: number;
}
const placements = JSON.parse(readFileSync('public/assets/tracks/shanghai_jiading_placements.json', 'utf8')) as {
  groups: Record<string, Row[]>;
};
const path = new TrackPath(
  relaxTightBends(SHANGHAI.spline.points, RACE.track.minTurnRadiusM),
  RACE.track.sampleSpacingM,
  RACE.track.projectWindowSamples,
);
/** Distance from a point to the edge of the nearest stretch of carriageway (negative: on the road). */
const clearOfEdge = (x: number, z: number): number => {
  let best = Infinity;
  for (let i = 0; i < path.count; i++)
    best = Math.min(best, Math.hypot(x - path.px[i], z - path.pz[i]) - roadWidthAt(SHANGHAI, i / path.count) / 2);
  return best;
};

describe('Shanghai Jiading Circuit (Map 10)', () => {
  it('is the 10th map: a hazy day circuit, 2 laps, 5.4 km, rotated to the start line, on the menus', () => {
    expect(ALL_TRACKS.indexOf(SHANGHAI)).toBe(9);
    expect(TRACKS).toContain(SHANGHAI);
    expect(getTrack('shanghai_jiading')).toBe(SHANGHAI);
    expect(SHANGHAI.timeOfDay).toBe('day');
    expect(SHANGHAI.laps).toBe(2);
    expect((SHANGHAI.raw.startLine as { t: number }).t).toBe(0);
    expect(path.lengthM).toBeGreaterThan(5300);
    expect(path.lengthM).toBeLessThan(5550);
    expect(SHANGHAI.noFireZones).toHaveLength(3);
  });

  it('keeps the physics walls outside the road, with the pit wall close on the pit straight', () => {
    const shape = computeTrackShape(SHANGHAI, path);
    for (let i = 0; i < path.count; i++) {
      expect(shape.wallL[i]).toBeGreaterThanOrEqual(shape.half[i] - 1e-3);
      expect(shape.wallR[i]).toBeGreaterThanOrEqual(shape.half[i] - 1e-3);
    }
    expect(shape.wallR[0]).toBeGreaterThan(8);
    expect(shape.wallR[0]).toBeLessThan(10);
  });

  it('stands no barrier on the carriageway, and the footbridges cross it', () => {
    // The pack runs a few barrier pieces across the road; the scene filters them out, keeping the rest.
    const halfAt = (t: number): number => roadWidthAt(SHANGHAI, t) / 2;
    let dropped = 0;
    for (const r of placements.groups.barrier) {
      const item = { x: r.x, y: 4, z: r.z, yaw: r.rotY, scale: 1 };
      if (clearOfRoad(r.model, [item], path, halfAt).length === 0) {
        dropped++;
        continue;
      }
      expect(clearOfEdge(r.x, r.z), r.model).toBeGreaterThan(-0.1);
    }
    expect(dropped).toBeGreaterThan(0);
    expect(dropped).toBeLessThan(40);
    const shift = SHANGHAI.raw.startShiftT as number;
    for (const r of placements.groups.overpasses) {
      const tg = path.tangentAt(((((r.t ?? 0) - shift) % 1) + 1) % 1);
      // The span is local X: it must lie across the road, not along it.
      const along = Math.abs(Math.cos(r.rotY) * tg.x - Math.sin(r.rotY) * tg.z) / Math.hypot(tg.x, tg.z);
      expect(along).toBeLessThan(0.1);
    }
  });

  it('ships every model, texture and data file it names', () => {
    for (const rows of Object.values(placements.groups))
      for (const r of rows) expect(existsSync(`public/assets/${r.model}`), r.model).toBe(true);
    for (const f of Object.values(SHANGHAI_THEME.tex)) expect(existsSync(`public/assets/${f}`), f).toBe(true);
    expect(existsSync('public/assets/ui/previews/shanghai_jiading.jpg')).toBe(true);
  });

  it('keeps the venue dry: land inside the canal ring is ground, with its ponds still cut out', () => {
    const osm = JSON.parse(readFileSync('public/assets/tracks/shanghai_jiading_osm.json', 'utf8')) as {
      waterUnion: Parameters<typeof planGround>[0][number][];
    };
    const plan = planGround(osm.waterUnion);
    expect(plan.islands.length).toBe(25);
    expect(plan.islands.reduce((a, i) => a + i.holes.length, 0) + plan.cuts.length).toBe(osm.waterUnion.length);
  });

  it('leaves out the OSM footprints the venue models replace', () => {
    const at = (x: number, n: number, extra = {}) => ({
      h: 12,
      ...extra,
      p: [
        [x - 5, n - 5],
        [x + 5, n - 5],
        [x, n + 5],
      ] as [number, number][],
    });
    expect(keepShanghaiBuilding(at(1500, 900))).toBe(true);
    expect(keepShanghaiBuilding(at(1500, 900, { type: 'grandstand' }))).toBe(false);
    expect(keepShanghaiBuilding(at(100, -200))).toBe(false);
    expect(keepShanghaiBuilding(at(1500, 900, { part: true, h: 23.5 }))).toBe(false);
  });
});
