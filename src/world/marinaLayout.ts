/**
 * Map 8 (Marina Bay Night Circuit) layout maths, free of three.js and the DOM so node tests can cover it: which OSM
 * footprints become towers (and in which night facade), where the aviation lights go, the flood-light map pools and the
 * per-model drawing windows. OSM points are `[x, n]` (n = north); the world's z is `-n`.
 */
import { hash2 } from './ardennesLayout';
import type { Item, WindowCfg } from './suzukaLayout';

export const GROUND_Y = 4;
export const WATER_Y = 1.2;

export type Pt = readonly [number, number];

export interface OsmBuilding {
  type?: string;
  name?: string;
  h?: number | null;
  lv?: number | null;
  minh?: number | null;
  minlv?: number | null;
  part?: boolean;
  p: Pt[];
}

export interface Exclusion {
  x: number;
  z: number;
  r: number;
}

/** Window facades: 0 office, 1 dark glass, 2 hotel, 3 residential, 4 heritage (plain cream render, no windows). */
export type Facade = 0 | 1 | 2 | 3 | 4;

export interface Tower {
  poly: Pt[];
  /** Base height above the ground (m, from `minh`). */
  base: number;
  /** Total height above the ground (m). */
  top: number;
  facade: Facade;
  /** Red aircraft lights on the corners. */
  aviation: boolean;
  /** Coloured LED band round the roof (0 = none). */
  crown: number;
}

export function pointInPolygon(x: number, n: number, poly: readonly Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, ni] = poly[i];
    const [xj, nj] = poly[j];
    if (ni > n !== nj > n && x < ((xj - xi) * (n - ni)) / (nj - ni) + xi) inside = !inside;
  }
  return inside;
}

const centroid = (p: readonly Pt[]): Pt => [
  p.reduce((a, q) => a + q[0], 0) / p.length,
  p.reduce((a, q) => a + q[1], 0) / p.length,
];

const bbox = (p: readonly Pt[]): { x0: number; x1: number; n0: number; n1: number } => {
  let x0 = Infinity;
  let x1 = -Infinity;
  let n0 = Infinity;
  let n1 = -Infinity;
  for (const [x, n] of p) {
    x0 = Math.min(x0, x);
    x1 = Math.max(x1, x);
    n0 = Math.min(n0, n);
    n1 = Math.max(n1, n);
  }
  return { x0, x1, n0, n1 };
};

const HERITAGE_TYPES = new Set(['civic', 'government', 'public', 'church', 'museum']);
const HERITAGE_NAME = /Museum|Gallery|Theatre|Parliament|Court|Hall|Club/;

/**
 * The footprints to extrude. An outline that contains `building:part` parts is dropped (the parts carry the shape), as is
 * anything under a landmark model (`exclusions`, world x / z) or tiny. Heights follow the data (`h`, else levels x 3.6, else
 * a guess by area); everything is deterministic so the server and every client agree.
 */
export function planTowers(buildings: readonly OsmBuilding[], exclusions: readonly Exclusion[]): Tower[] {
  // Parts, binned in 40 m cells, to find the outlines that contain some.
  const bins = new Map<number, Pt[]>();
  const key = (i: number, j: number): number => (i + 512) * 1024 + (j + 512);
  for (const b of buildings) {
    if (!b.part) continue;
    const c = centroid(b.p);
    const k = key(Math.floor(c[0] / 40), Math.floor(c[1] / 40));
    const list = bins.get(k);
    if (list) list.push(c);
    else bins.set(k, [c]);
  }
  const hasParts = (b: OsmBuilding): boolean => {
    const r = bbox(b.p);
    for (let i = Math.floor(r.x0 / 40) - 1; i <= Math.floor(r.x1 / 40) + 1; i++) {
      for (let j = Math.floor(r.n0 / 40) - 1; j <= Math.floor(r.n1 / 40) + 1; j++) {
        for (const [cx, cn] of bins.get(key(i, j)) ?? []) if (pointInPolygon(cx, cn, b.p)) return true;
      }
    }
    return false;
  };
  const out: Tower[] = [];
  buildings.forEach((b, idx) => {
    if (b.p.length < 3) return;
    const [cx, cn] = centroid(b.p);
    // World z = -n.
    if (exclusions.some((e) => Math.hypot(cx - e.x, -cn - e.z) < e.r)) return;
    if (!b.part && hasParts(b)) return;
    const r = bbox(b.p);
    const area = (r.x1 - r.x0) * (r.n1 - r.n0);
    if (area < 30) return;
    const rnd = (salt: number): number => hash2(idx, Math.round(cx), salt);
    let top = b.h || (b.lv ? b.lv * 3.6 : 0);
    const base = b.minh || (b.minlv ? b.minlv * 3.6 : 0);
    if (!top || top < 2) top = area > 4000 ? 18 + rnd(1) * 30 : 8 + rnd(2) * 14;
    if (top - base < 1) return;
    const heritage = top < 22 && (HERITAGE_TYPES.has(b.type ?? '') || HERITAGE_NAME.test(b.name ?? ''));
    let facade: Facade;
    if (heritage) facade = 4;
    else if (top > 110) facade = rnd(3) < 0.55 ? 0 : 1;
    else if (b.type === 'hotel') facade = 2;
    else if (b.type === 'apartments' || b.type === 'residential') facade = 3;
    else if (top > 40) facade = rnd(4) < 0.5 ? 0 : 3;
    else facade = rnd(5) < 0.5 ? 3 : 2;
    const tall = (top > 120 && !b.part) || top > 150;
    out.push({
      poly: b.p as Pt[],
      base,
      top,
      facade,
      aviation: tall,
      crown: tall && rnd(6) < 0.35 ? 1 + Math.floor(rnd(7) * 4) : 0,
    });
  });
  return out;
}

/** Roof-light corners of a tower (up to 4, spread round the outline). */
export function aviationPoints(t: Tower): Pt[] {
  const step = Math.max(1, Math.floor(t.poly.length / 3));
  return t.poly.filter((_, i) => i % step === 0).slice(0, 4);
}

export const CROWN_COLOURS = ['#30E0FF', '#FFFFFF', '#FF4FD8', '#7AF0A0'] as const;

export interface LightPole {
  /** Pool centre on the track (world x / z). */
  x: number;
  z: number;
}

/** Axis-aligned bounds (world x / z) of the circuit with a margin: the flood map covers all of it. */
export function floodBounds(
  points: readonly (readonly number[])[],
  marginM: number,
): { x0: number; z0: number; size: number } {
  let x0 = Infinity;
  let x1 = -Infinity;
  let z0 = Infinity;
  let z1 = -Infinity;
  for (const p of points) {
    x0 = Math.min(x0, p[0]);
    x1 = Math.max(x1, p[0]);
    z0 = Math.min(z0, p[2]);
    z1 = Math.max(z1, p[2]);
  }
  return { x0: x0 - marginM, z0: z0 - marginM, size: Math.max(x1 - x0, z1 - z0) + marginM * 2 };
}

/** How each placed model is drawn around the camera (radius, cap, view wedge). */
const WINDOWS: [RegExp, WindowCfg][] = [
  [/concrete_wall/, { radiusM: 230, cap: 460, wedge: true, keepNear: 1, keepFar: 1 }],
  [/catch_fence/, { radiusM: 200, cap: 420, wedge: true, keepNear: 1, keepFar: 1 }],
  [/tecpro/, { radiusM: 140, cap: 90, wedge: true, keepNear: 1, keepFar: 1 }],
  [/floodlight/, { radiusM: 380, cap: 48, wedge: true, keepNear: 1, keepFar: 1 }],
  [/rain_tree|palm_a/, { radiusM: 300, cap: 90, wedge: true, keepNear: 0.8, keepFar: 0.3 }],
  [/marshal/, { radiusM: 240, cap: 24, wedge: false, keepNear: 1, keepFar: 1 }],
  [/night_stand|float_stand/, { radiusM: 700, cap: 30, wedge: false, keepNear: 1, keepFar: 1 }],
  [/pit_building|pit_wall|start_gantry/, { radiusM: 800, cap: 24, wedge: false, keepNear: 1, keepFar: 1 }],
  [/corner_sign|distance_board|big_screen|tv_tower/, { radiusM: 700, cap: 30, wedge: false, keepNear: 1, keepFar: 1 }],
  [/bay_arch_span|arch_truss_bridge/, { radiusM: 1500, cap: 12, wedge: false, keepNear: 1, keepFar: 1 }],
  [/bay_boat/, { radiusM: 900, cap: 16, wedge: false, keepNear: 1, keepFar: 1 }],
];

/** Landmarks (wheel, hotel, domes, super trees, civic buildings) are visible from across the bay: always drawn. */
const LANDMARK: WindowCfg = { radiusM: 4000, cap: 8, wedge: true, keepNear: 1, keepFar: 1 };

export function marinaWindowFor(model: string): WindowCfg {
  return WINDOWS.find(([re]) => re.test(model))?.[1] ?? LANDMARK;
}

/** Roadside kit and its half length (m) along its own Z axis. Gantries and bridges span the road on purpose. */
const ROADSIDE: [RegExp, number][] = [
  [/concrete_wall|catch_fence|tecpro|tyre_wall/, 2],
  [/floodlight/, 0],
];

/**
 * The placements run each straight's walls on past the apex of a tight corner, across the road the lap turns into.
 * Props have no colliders, so they looked like a blocked road: anything reaching onto the carriageway of any stretch
 * of the lap is left out.
 */
export function clearOfRoad(
  model: string,
  items: readonly Item[],
  road: { count: number; px: ArrayLike<number>; pz: ArrayLike<number> },
  halfWidthAt: (t: number) => number,
): Item[] {
  const half = ROADSIDE.find(([re]) => re.test(model))?.[1];
  if (half === undefined) return [...items];
  const onRoad = (x: number, z: number): boolean => {
    for (let i = 0; i < road.count; i++) {
      const dx = x - road.px[i];
      const dz = z - road.pz[i];
      const w = halfWidthAt(i / road.count);
      if (dx * dx + dz * dz < w * w) return true;
    }
    return false;
  };
  return items.filter((it) => {
    const ax = Math.sin(it.yaw) * half * it.scale;
    const az = Math.cos(it.yaw) * half * it.scale;
    return ![-1, 0, 1].some((k) => onRoad(it.x + ax * k, it.z + az * k));
  });
}
