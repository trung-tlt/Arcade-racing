/**
 * Map 11 (Silverstone Airfield Circuit) layout maths, free of three.js and the DOM so node tests can cover it: how each
 * placed model is drawn round the camera (27,500 trees and 5,600 hedge pieces are thinned hard), the crop of each
 * farmland polygon, the heights of the village houses, which OSM footprints the venue's own models replace, and where
 * the low mist banks lie. OSM points are `[x, n]` (n = north); the world's z is `-n`.
 */
import { hash2 } from './ardennesLayout';
import type { OsmBuilding, Pt } from './marinaLayout';
import type { SuzukaPlacements, WindowCfg } from './suzukaLayout';

/** Trees are cards of 500 to 1,100 triangles: only the nearest few hundred are drawn, thinned with distance. */
const tree = (cap: number): WindowCfg => ({ radiusM: 520, cap, wedge: true, keepNear: 0.7, keepFar: 0.1 });

/** How each placed model is drawn around the camera (radius, cap, view wedge, thinning). */
const WINDOWS: [RegExp, WindowCfg][] = [
  [/concrete_wall/, { radiusM: 240, cap: 460, wedge: true, keepNear: 1, keepFar: 1 }],
  [/catch_fence/, { radiusM: 200, cap: 420, wedge: true, keepNear: 1, keepFar: 1 }],
  [/tyre_wall|tecpro/, { radiusM: 150, cap: 120, wedge: true, keepNear: 1, keepFar: 1 }],
  [/marshal/, { radiusM: 240, cap: 24, wedge: false, keepNear: 1, keepFar: 1 }],
  [/tree_oak_thin/, tree(20)],
  [/tree_(oak|beech)/, tree(22)],
  [/tree_(birch|maple)/, tree(16)],
  [/tree_bare_oak/, tree(9)],
  [/tree_spruce/, tree(12)],
  [/hedge_8m/, { radiusM: 200, cap: 130, wedge: true, keepNear: 1, keepFar: 0.5 }],
  [/field_gate/, { radiusM: 260, cap: 40, wedge: true, keepNear: 1, keepFar: 1 }],
  [/leaf_patch/, { radiusM: 170, cap: 220, wedge: true, keepNear: 1, keepFar: 0.6 }],
  [/sheep/, { radiusM: 170, cap: 18, wedge: true, keepNear: 1, keepFar: 1 }],
  [/cow_/, { radiusM: 170, cap: 12, wedge: true, keepNear: 1, keepFar: 1 }],
  [/bale/, { radiusM: 280, cap: 40, wedge: true, keepNear: 1, keepFar: 0.6 }],
  [/tent_|campervan_|flagpole/, { radiusM: 380, cap: 40, wedge: true, keepNear: 1, keepFar: 0.5 }],
  [/spectators_/, { radiusM: 220, cap: 60, wedge: true, keepNear: 1, keepFar: 1 }],
  [/food_truck/, { radiusM: 450, cap: 40, wedge: true, keepNear: 1, keepFar: 1 }],
];
const FALLBACK: WindowCfg = { radiusM: 700, cap: 40, wedge: false, keepNear: 1, keepFar: 1 };

export function silverstoneWindowFor(model: string): WindowCfg {
  return WINDOWS.find(([re]) => re.test(model))?.[1] ?? FALLBACK;
}

/** 0 ploughed, 1 stubble, 2 winter wheat: a stable hash of the field's first vertex (the pack's `cropOf`). */
export function cropOf(p: readonly Pt[]): 0 | 1 | 2 {
  const h = Math.abs(Math.round(p[0][0] * 7 + p[0][1] * 13)) % 7;
  return h < 3 ? 0 : h < 5 ? 1 : 2;
}

/** The venue models' footprints in their own space: `[x0, x1, z0, z1]` (from the GLBs' bounds). */
const FOOTPRINT: [RegExp, [number, number, number, number]][] = [
  [/wing_pit_building/, [-38, 14, -190.4, 190]],
  [/airfield_hangar/, [-18.3, 18.3, -30.4, 30.4]],
  [/watch_office/, [-8.1, 8, -6.5, 6.5]],
  [/stand_/, [-19, 1, -18, 18]],
];
/** Metres of clearance round each footprint where an OSM building would show through the model. */
const FOOTPRINT_PAD_M = 7;

export interface Rect {
  x: number;
  z: number;
  /** three.js `rotation.y`. */
  rot: number;
  box: [number, number, number, number];
}

/** The footprints of the venue's buildings and stands, from the placements. */
export function venueRects(p: SuzukaPlacements): Rect[] {
  const out: Rect[] = [];
  for (const g of ['venue', 'stands']) {
    for (const r of p.groups[g] ?? []) {
      const f = FOOTPRINT.find(([re]) => re.test(r.model));
      if (f) out.push({ x: r.x, z: r.z, rot: r.rotY, box: f[1] });
    }
  }
  return out;
}

/** Whether world point (x, z) lies inside a rectangle (grown by `pad` metres). */
export function inRect(x: number, z: number, r: Rect, pad = FOOTPRINT_PAD_M): boolean {
  const dx = x - r.x;
  const dz = z - r.z;
  // three.js rotation.y by `a` maps local (lx, lz) to world (cos a lx + sin a lz, -sin a lx + cos a lz).
  const c = Math.cos(r.rot);
  const s = Math.sin(r.rot);
  const lx = c * dx - s * dz;
  const lz = s * dx + c * dz;
  return lx > r.box[0] - pad && lx < r.box[1] + pad && lz > r.box[2] - pad && lz < r.box[3] + pad;
}

const centre = (p: readonly Pt[]): Pt => [
  p.reduce((a, q) => a + q[0], 0) / p.length,
  p.reduce((a, q) => a + q[1], 0) / p.length,
];

const area = (p: readonly Pt[]): number => {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const [x0, n0] = p[i];
    const [x1, n1] = p[(i + 1) % p.length];
    a += x0 * n1 - x1 * n0;
  }
  return Math.abs(a) / 2;
};

/** A roof height for a footprint the data gives none for: a house is two storeys, a garage one, a works taller. */
function heightFor(b: OsmBuilding, idx: number): number {
  if (b.h && b.h >= 2) return b.h;
  if (b.lv) return b.lv * 3.4;
  const a = area(b.p);
  const r = hash2(idx, Math.round(b.p[0][0]), 21);
  if (/garage|shed|roof|carport/.test(b.type ?? '')) return 3 + r;
  if (a > 900) return 8 + r * 4;
  return 6.2 + r * 2.4;
}

/**
 * The footprints to extrude: not the grandstand, garage and roof outlines the venue's models stand in for, nothing
 * inside a venue model's footprint, and every one with a roof height (village houses are two storeys).
 */
export function silverstoneBuildings(list: readonly OsmBuilding[], rects: readonly Rect[]): OsmBuilding[] {
  const out: OsmBuilding[] = [];
  list.forEach((b, i) => {
    if (b.p.length < 3 || b.type === 'grandstand' || b.type === 'garages' || b.type === 'roof') return;
    const [cx, cn] = centre(b.p);
    if (rects.some((r) => inRect(cx, -cn, r))) return;
    out.push({ ...b, h: heightFor(b, i), lv: null });
  });
  return out;
}

export interface MistBank {
  x: number;
  z: number;
  /** Width and height (m). */
  w: number;
  h: number;
  yaw: number;
}

/**
 * Low mist banks over the outer fields: 120 to 380 m wide, 8 to 18 m tall, in a ring round the middle of the lap and
 * deterministic (the same on every client). `clear` says whether a point is too near the road to put one on.
 */
export function planMist(
  centreX: number,
  centreZ: number,
  count: number,
  clear: (x: number, z: number) => boolean,
): MistBank[] {
  const out: MistBank[] = [];
  for (let i = 0; out.length < count && i < count * 8; i++) {
    const a = hash2(i, 3, 101) * Math.PI * 2;
    const d = 350 + hash2(i, 5, 102) * 1450;
    const x = centreX + Math.cos(a) * d;
    const z = centreZ + Math.sin(a) * d;
    if (!clear(x, z)) continue;
    out.push({
      x,
      z,
      w: 120 + hash2(i, 7, 103) * 260,
      h: 8 + hash2(i, 9, 104) * 10,
      yaw: hash2(i, 11, 105) * Math.PI,
    });
  }
  return out;
}
