import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ALL_TRACKS, RACE, SILVERSTONE, TRACKS, getTrack, roadWidthAt } from '../src/core/Data';
import { computeTrackShape } from '../src/sim/TrackColliders';
import { clearOfRoad, type OsmBuilding } from '../src/world/marinaLayout';
import { SILVERSTONE_THEME } from '../src/world/parkThemes';
import { relaxTightBends } from '../src/world/relaxBends';
import {
  cropOf,
  inRect,
  planMist,
  silverstoneBuildings,
  silverstoneWindowFor,
  venueRects,
} from '../src/world/silverstoneLayout';
import { TrackPath } from '../src/world/TrackPath';

interface Row {
  model: string;
  x: number;
  z: number;
  rotY: number;
  t?: number;
}
const placements = JSON.parse(readFileSync('public/assets/tracks/silverstone_airfield_placements.json', 'utf8')) as {
  groups: Record<string, Row[]>;
};
const path = new TrackPath(
  relaxTightBends(SILVERSTONE.spline.points, RACE.track.minTurnRadiusM),
  RACE.track.sampleSpacingM,
  RACE.track.projectWindowSamples,
);
/** Distance from a point to the edge of the nearest stretch of carriageway (negative: on the road). */
const clearOfEdge = (x: number, z: number): number => {
  let best = Infinity;
  for (let i = 0; i < path.count; i++)
    best = Math.min(best, Math.hypot(x - path.px[i], z - path.pz[i]) - roadWidthAt(SILVERSTONE, i / path.count) / 2);
  return best;
};
const tri = (x: number, n: number, extra: Partial<OsmBuilding> = {}): OsmBuilding => ({
  ...extra,
  p: [
    [x - 6, n - 6],
    [x + 6, n - 6],
    [x, n + 6],
  ],
});

describe('Silverstone Airfield Circuit (Map 11)', () => {
  it('is the 11th map: a late-autumn day circuit, 2 laps, 5.9 km, rotated to the start line, on the menus', () => {
    expect(ALL_TRACKS.indexOf(SILVERSTONE)).toBe(10);
    expect(TRACKS).toContain(SILVERSTONE);
    expect(getTrack('silverstone_airfield')).toBe(SILVERSTONE);
    expect(SILVERSTONE.timeOfDay).toBe('day');
    expect(SILVERSTONE.laps).toBe(2);
    expect((SILVERSTONE.raw.startLine as { t: number }).t).toBe(0);
    expect(path.lengthM).toBeGreaterThan(5750);
    expect(path.lengthM).toBeLessThan(5950);
    expect(SILVERSTONE.noFireZones).toHaveLength(3);
    // The low sun is a compass bearing (south-west), so the light runs towards the north-east: +x and -z.
    const dir = SILVERSTONE.daylight?.sun.dir ?? [0, 0, 0];
    expect(dir[0]).toBeGreaterThan(0);
    expect(dir[2]).toBeLessThan(0);
    expect(dir[1]).toBeLessThan(-0.15);
  });

  it('keeps the physics walls outside the road', () => {
    const shape = computeTrackShape(SILVERSTONE, path);
    for (let i = 0; i < path.count; i++) {
      expect(shape.wallL[i]).toBeGreaterThanOrEqual(shape.half[i] - 1e-3);
      expect(shape.wallR[i]).toBeGreaterThanOrEqual(shape.half[i] - 1e-3);
    }
  });

  it('stands no barrier on the carriageway', () => {
    const halfAt = (t: number): number => roadWidthAt(SILVERSTONE, t) / 2;
    for (const r of placements.groups.barrier) {
      const item = { x: r.x, y: 3, z: r.z, yaw: r.rotY, scale: 1 };
      if (clearOfRoad(r.model, [item], path, halfAt).length === 0) continue;
      expect(clearOfEdge(r.x, r.z), r.model).toBeGreaterThan(-0.1);
    }
  });

  it('ships every model, texture, sound and data file it names', () => {
    for (const rows of Object.values(placements.groups))
      for (const r of rows) expect(existsSync(`public/assets/${r.model}`), r.model).toBe(true);
    for (const f of Object.values(SILVERSTONE_THEME.tex)) expect(existsSync(`public/assets/${f}`), f).toBe(true);
    const audio = SILVERSTONE.raw.audio as { ambience: { sfx: string }[]; events: { sfx: string }[] };
    for (const e of [...audio.ambience, ...audio.events])
      expect(existsSync(`public/assets/${e.sfx}`), e.sfx).toBe(true);
    expect(existsSync('public/assets/ui/previews/silverstone_airfield.jpg')).toBe(true);
    expect(existsSync('data/colliders/silverstone_airfield.json')).toBe(true);
  });

  it('draws trees and hedges in a thin window: about 1,000 triangles of trees would be too many', () => {
    const trees = ['oak', 'oak_b', 'oak_thin', 'beech', 'birch', 'maple', 'bare_oak', 'bare_oak_b', 'spruce'];
    const total = trees.reduce((a, t) => a + silverstoneWindowFor(`models/props_silverstone/tree_${t}.glb`).cap, 0);
    expect(total).toBeLessThan(180);
    for (const t of trees) expect(silverstoneWindowFor(`tree_${t}.glb`).keepFar).toBeLessThan(0.2);
    expect(silverstoneWindowFor('models/props_silverstone/hedge_8m.glb').cap).toBeLessThanOrEqual(150);
    expect(silverstoneWindowFor('models/props_marina/concrete_wall_4m.glb').cap).toBeGreaterThan(400);
  });

  it('gives each field one stable crop', () => {
    const osm = JSON.parse(readFileSync('public/assets/tracks/silverstone_airfield_osm.json', 'utf8')) as {
      landuse: { type: string; p: [number, number][] }[];
    };
    const crops = osm.landuse.filter((l) => l.type === 'farmland').map((l) => cropOf(l.p));
    expect(new Set(crops).size).toBe(3);
    expect(cropOf(osm.landuse[0].p)).toBe(cropOf(osm.landuse[0].p));
  });

  it('leaves out the OSM footprints the venue models replace, and lifts houses to two storeys', () => {
    const rects = venueRects(placements);
    expect(rects.length).toBe(3 + placements.groups.stands.length);
    const pit = placements.groups.venue[0];
    expect(inRect(pit.x, pit.z, rects[0])).toBe(true);
    expect(inRect(pit.x + 900, pit.z + 900, rects[0])).toBe(false);
    const out = silverstoneBuildings(
      [
        tri(pit.x, -pit.z),
        tri(1500, 900),
        tri(1500, 1200, { type: 'grandstand' }),
        tri(1500, 1500, { type: 'house', h: null }),
        tri(1500, 1800, { type: 'garage' }),
      ],
      rects,
    );
    expect(out).toHaveLength(3);
    expect(out[1].h).toBeGreaterThan(6);
    expect(out[1].h).toBeLessThan(9);
    expect(out[2].h).toBeLessThan(5);
  });

  it('plans the mist banks the same way every time, away from the road', () => {
    const near = (x: number, z: number): boolean => clearOfEdge(x, z) < 160;
    const banks = planMist(0, 0, 40, (x, z) => !near(x, z));
    expect(banks).toEqual(planMist(0, 0, 40, (x, z) => !near(x, z)));
    expect(banks.length).toBeGreaterThan(10);
    for (const b of banks) {
      expect(b.w).toBeGreaterThanOrEqual(120);
      expect(b.w).toBeLessThanOrEqual(380);
      expect(b.h).toBeGreaterThanOrEqual(8);
      expect(b.h).toBeLessThanOrEqual(18);
      expect(near(b.x, b.z)).toBe(false);
    }
  });
});
