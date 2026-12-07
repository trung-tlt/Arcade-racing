import { describe, expect, it } from 'vitest';
import { ALL_TRACKS, MARINA, RACE, getTrack, nightLighting, roadWidthAt } from '../src/core/Data';
import { relaxTightBends } from '../src/world/relaxBends';
import { planPlacements, type SuzukaPlacements } from '../src/world/suzukaLayout';
import { TrackPath } from '../src/world/TrackPath';
import {
  aviationPoints,
  clearOfRoad,
  floodBounds,
  marinaWindowFor,
  planTowers,
  pointInPolygon,
  type OsmBuilding,
} from '../src/world/marinaLayout';
import { waterSpans } from '../src/audio/MarinaAudio';
import osm from '../public/assets/tracks/marina_bay_osm.json';
import placements from '../public/assets/tracks/marina_bay_placements.json';

describe('Marina Bay Night Circuit track data (Map 8)', () => {
  it('is the 8th map: a floodlit night street circuit, 2 laps, 4.9 km, with bridges', () => {
    expect(ALL_TRACKS.indexOf(MARINA)).toBe(7);
    expect(getTrack('marina_bay')).toBe(MARINA);
    expect(MARINA.timeOfDay).toBe('night');
    expect(MARINA.laps).toBe(2);
    expect(MARINA.lapLengthM).toBe(4932);
    expect(MARINA.hasElevation).toBe(true);
    expect((MARINA.raw.startLine as { t: number }).t).toBe(0); // rotated to the lap line
    expect(typeof MARINA.raw.startShiftT).toBe('number');
  });

  it('has its own night lighting and a stepped width between 11.5 and 15 m', () => {
    const night = nightLighting(MARINA);
    expect(night?.bloom.threshold).toBe(0.92);
    expect(night?.exposure).toBe(0.9);
    const widths = Array.from({ length: 200 }, (_, i) => roadWidthAt(MARINA, i / 200));
    expect(Math.min(...widths)).toBeGreaterThanOrEqual(11.4);
    expect(Math.max(...widths)).toBeLessThanOrEqual(15.1);
  });

  it('lists a street-circuit wall (no night jersey barriers) and checkpoints in order', () => {
    expect((MARINA.raw.barriers as { armco: { lateralM: number } }).armco.lateralM).toBeGreaterThan(7.5);
    const ts = MARINA.checkpoints.map((c) => c.t);
    expect(ts).toEqual([...ts].sort((a, b) => a - b));
    expect(ts.length).toBe(8);
  });

  it('has water spans for the bridges and the bay straight', () => {
    expect(waterSpans(MARINA).length).toBe(3);
  });
});

describe('Marina Bay skyline plan', () => {
  const buildings = (osm as unknown as { buildings: OsmBuilding[] }).buildings;
  const exclusions = (MARINA.raw.buildings as { exclusion: { x: number; z: number; r: number }[] }).exclusion;

  it('extrudes most footprints, skips outlines with parts, landmarks and tiny sheds', () => {
    const towers = planTowers(buildings, exclusions);
    expect(towers.length).toBeGreaterThan(2500);
    expect(towers.length).toBeLessThan(buildings.length);
    expect(Math.max(...towers.map((t) => t.top))).toBeGreaterThan(250);
    for (const t of towers) {
      expect(t.top).toBeGreaterThan(t.base);
      expect(t.poly.length).toBeGreaterThanOrEqual(3);
    }
  });

  it('is deterministic and puts red lights on the tall towers only', () => {
    const a = planTowers(buildings, exclusions);
    const b = planTowers(buildings, exclusions);
    expect(a.map((t) => [t.facade, t.crown, t.top])).toEqual(b.map((t) => [t.facade, t.crown, t.top]));
    for (const t of a) if (t.aviation) expect(t.top).toBeGreaterThan(120);
    const tall = a.find((t) => t.aviation);
    expect(tall && aviationPoints(tall).length).toBeGreaterThan(0);
  });

  it('leaves out footprints under a landmark model', () => {
    const ex = [{ x: 0, z: 0, r: 50 }];
    const b: OsmBuilding = {
      h: 40,
      p: [
        [-10, -10],
        [10, -10],
        [10, 10],
        [-10, 10],
      ],
    };
    expect(planTowers([b], ex)).toHaveLength(0);
    expect(planTowers([b], [])).toHaveLength(1);
  });

  it('point-in-polygon works', () => {
    const sq: [number, number][] = [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ];
    expect(pointInPolygon(2, 2, sq)).toBe(true);
    expect(pointInPolygon(5, 2, sq)).toBe(false);
  });
});

describe('Marina Bay placements', () => {
  it('lists 6,161 instances whose models all have a drawing window', () => {
    const groups = (placements as unknown as { groups: Record<string, { model: string }[]> }).groups;
    const rows = Object.values(groups).flat();
    expect(rows.length).toBe(6161);
    for (const model of new Set(rows.map((r) => r.model))) {
      const w = marinaWindowFor(model);
      expect(w.radiusM).toBeGreaterThan(0);
      expect(w.cap).toBeGreaterThan(0);
    }
  });

  it('leaves no wall, fence or mast standing on the road, and keeps nearly all of them', () => {
    const path = new TrackPath(
      relaxTightBends(MARINA.spline.points, RACE.track.minTurnRadiusM),
      RACE.track.sampleSpacingM,
      RACE.track.projectWindowSamples,
    );
    const halfAt = (t: number): number => roadWidthAt(MARINA, t) / 2;
    const byModel = planPlacements(
      placements as unknown as SuzukaPlacements,
      () => 4,
      () => 4,
    );
    let before = 0;
    let after = 0;
    for (const [model, items] of byModel) {
      if (!/concrete_wall|catch_fence|tecpro|floodlight/.test(model)) continue;
      const kept = clearOfRoad(model, items, path, halfAt);
      before += items.length;
      after += kept.length;
      for (const it of kept) {
        const t = path.project(it.x, it.z);
        const p = path.pointAt(t);
        expect(Math.hypot(it.x - p.x, it.z - p.z)).toBeGreaterThan(halfAt(t) - 0.1);
      }
    }
    expect(before - after).toBeGreaterThan(20);
    expect(after).toBeGreaterThan(before * 0.97);
  });

  it('floodBounds covers the whole spline with a margin', () => {
    const b = floodBounds(MARINA.spline.points, 260);
    for (const p of MARINA.spline.points) {
      expect(p[0]).toBeGreaterThan(b.x0);
      expect(p[0]).toBeLessThan(b.x0 + b.size);
      expect(p[2]).toBeGreaterThan(b.z0);
      expect(p[2]).toBeLessThan(b.z0 + b.size);
    }
  });
});
