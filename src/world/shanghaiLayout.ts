/**
 * Map 10 (Shanghai Jiading Circuit) layout maths, free of three.js and the DOM so node tests can cover it: the drawing
 * window of each placed model, which OSM footprints the venue models replace, and the ground around its canals.
 * OSM points are `[x, n]` (n = north); the world's z is `-n`.
 */
import { pointInPolygon, type OsmBuilding, type Pt } from './marinaLayout';
import type { WindowCfg } from './suzukaLayout';

/** How each placed model is drawn around the camera (radius, cap, view wedge, thinning). */
const WINDOWS: [RegExp, WindowCfg][] = [
  [/concrete_wall/, { radiusM: 240, cap: 460, wedge: true, keepNear: 1, keepFar: 1 }],
  [/catch_fence/, { radiusM: 200, cap: 420, wedge: true, keepNear: 1, keepFar: 1 }],
  [/tyre_wall|tecpro/, { radiusM: 150, cap: 120, wedge: true, keepNear: 1, keepFar: 1 }],
  [/marshal/, { radiusM: 240, cap: 24, wedge: false, keepNear: 1, keepFar: 1 }],
  [/plane_tree|camphor|willow/, { radiusM: 340, cap: 140, wedge: true, keepNear: 0.6, keepFar: 0.12 }],
  [/spectators_/, { radiusM: 220, cap: 60, wedge: true, keepNear: 1, keepFar: 1 }],
  [/residential_tower/, { radiusM: 2400, cap: 110, wedge: true, keepNear: 1, keepFar: 1 }],
  [/factory_shed/, { radiusM: 1200, cap: 30, wedge: true, keepNear: 1, keepFar: 1 }],
];
const FALLBACK: WindowCfg = { radiusM: 900, cap: 40, wedge: false, keepNear: 1, keepFar: 1 };

export function shanghaiWindowFor(model: string): WindowCfg {
  return WINDOWS.find(([re]) => re.test(model))?.[1] ?? FALLBACK;
}

/** Heights (m) of the OSM roof and mast parts that the grandstand models replace. */
const REPLACED_PART_M = [19, 23.5, 29, 33];
/** Footprints (x, n) the venue models stand on. */
const REPLACED_AT: Pt[] = [
  [109, -198],
  [112, -212],
  [110, -205],
  [278, -130],
  [-73, -212],
  [93, -129],
];
/** `[x0, x1, n0, n1]`: grandstand A, and the stands round the Turn 14 hairpin. */
const REPLACED_AREAS: [number, number, number, number][] = [
  [-130, 340, -265, -95],
  [480, 860, -420, -40],
];

/** Whether an OSM footprint is extruded: not one the venue's own models (stands, garages, roofs) stand in for. */
export function keepShanghaiBuilding(b: OsmBuilding): boolean {
  if (b.type === 'grandstand' || b.type === 'garages' || b.type === 'roof') return false;
  if (b.part && REPLACED_PART_M.includes(b.h ?? -1)) return false;
  const x = b.p.reduce((a, q) => a + q[0], 0) / b.p.length;
  const n = b.p.reduce((a, q) => a + q[1], 0) / b.p.length;
  if (REPLACED_AT.some(([px, pn]) => Math.hypot(x - px, n - pn) < 12)) return false;
  if (REPLACED_AREAS.some(([x0, x1, n0, n1]) => x > x0 && x < x1 && n > n0 && n < n1)) return false;
  // Single-storey sheds round the pit building.
  const low = b.h === 5.5 || (b.lv === 1 && !b.h);
  return !(low && !b.part && n > -150 && n < 120 && x > -150 && x < 420);
}

export interface WaterArea {
  outer: Pt[];
  holes?: Pt[][];
}

export interface GroundPlan {
  /** Water rings cut out of the surrounding ground plane. */
  cuts: Pt[][];
  /** Dry land enclosed by water (one canal rings the whole venue), each with the ponds inside it cut out. */
  islands: { ring: Pt[]; holes: Pt[][] }[];
}

/** A point is water only inside a `waterUnion` outer and outside that entry's holes: plan the ground the same way. */
export function planGround(water: readonly WaterArea[]): GroundPlan {
  const islands = water.flatMap((w) => w.holes ?? []).map((ring) => ({ ring, holes: [] as Pt[][] }));
  const cuts: Pt[][] = [];
  for (const w of water) {
    const [x, n] = w.outer[0];
    const island = islands.find((i) => !w.holes?.includes(i.ring) && pointInPolygon(x, n, i.ring));
    if (island) island.holes.push(w.outer);
    else cuts.push(w.outer);
  }
  return { cuts, islands };
}
