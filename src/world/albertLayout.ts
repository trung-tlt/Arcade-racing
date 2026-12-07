/**
 * Map 9 (Albert Park Lake Circuit) layout maths, free of three.js and the DOM so node tests can cover it: the drawing
 * window of each placed model, the daytime facade of each OSM building, which side of the lap gets a gravel trap, and
 * the air-show flight path. OSM points are `[x, n]` (n = north); the world's z is `-n`.
 */
import { hash2 } from './ardennesLayout';
import type { Tower } from './marinaLayout';
import type { WindowCfg } from './suzukaLayout';

export const GROUND_Y = 5;
export const WATER_Y = 3.8;
/** Towers above this height (m) are the skyline across the lake: always drawn. */
export const SKYLINE_M = 45;

/** Daytime facades: 0 / 1 glass towers (two tints), 2 cream render, 3 brick. */
export type DayFacade = 0 | 1 | 2 | 3;

export function dayFacade(t: Tower, index: number): DayFacade {
  const r = hash2(index, Math.round(t.poly[0][0]), 11);
  if (t.top > SKYLINE_M) return r < 0.6 ? 0 : 1;
  return r < 0.6 ? 2 : 3;
}

/** How each placed model is drawn around the camera (radius, cap, view wedge, thinning). */
const WINDOWS: [RegExp, WindowCfg][] = [
  [/concrete_wall/, { radiusM: 230, cap: 460, wedge: true, keepNear: 1, keepFar: 1 }],
  [/catch_fence/, { radiusM: 200, cap: 420, wedge: true, keepNear: 1, keepFar: 1 }],
  [/tyre_wall|tecpro/, { radiusM: 150, cap: 120, wedge: true, keepNear: 1, keepFar: 1 }],
  [/marshal/, { radiusM: 240, cap: 24, wedge: false, keepNear: 1, keepFar: 1 }],
  [/river_red_gum|elm|canary_palm/, { radiusM: 360, cap: 150, wedge: true, keepNear: 0.6, keepFar: 0.12 }],
  [/spectators_/, { radiusM: 220, cap: 60, wedge: true, keepNear: 1, keepFar: 1 }],
  [
    /food_truck|marquee|paddock_tent|toilets|first_aid|info_booth/,
    { radiusM: 450, cap: 40, wedge: true, keepNear: 1, keepFar: 1 },
  ],
  [
    /stand_|pit_building|pit_wall|transporter|hospitality|main_stage|start_gantry/,
    { radiusM: 900, cap: 30, wedge: false, keepNear: 1, keepFar: 1 },
  ],
  [
    /corner_sign|distance_board|big_screen|tv_tower|entry_gate|overpass/,
    { radiusM: 800, cap: 20, wedge: false, keepNear: 1, keepFar: 1 },
  ],
  [/boatshed|dinghy|black_swan/, { radiusM: 900, cap: 40, wedge: true, keepNear: 1, keepFar: 0.6 }],
  [/tram/, { radiusM: 1400, cap: 8, wedge: false, keepNear: 1, keepFar: 1 }],
  [/ferris_wheel/, { radiusM: 3000, cap: 2, wedge: false, keepNear: 1, keepFar: 1 }],
];
const FALLBACK: WindowCfg = { radiusM: 600, cap: 40, wedge: false, keepNear: 1, keepFar: 1 };

export function albertWindowFor(model: string): WindowCfg {
  return WINDOWS.find(([re]) => re.test(model))?.[1] ?? FALLBACK;
}

/** Turn of the lap per sample (degrees, + = right) over ±`spanM` metres, from the path's tangents. */
export function turnRates(tx: ArrayLike<number>, tz: ArrayLike<number>, lengthM: number, spanM = 6): Float32Array {
  const n = tx.length;
  const k = Math.max(1, Math.round((spanM / lengthM) * n));
  // Compass heading (0 = north, clockwise); world z = -north.
  const hdg = (i: number): number => Math.atan2(tx[(i + n) % n], -tz[(i + n) % n]);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let d = hdg(i + k) - hdg(i - k);
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    out[i] = (d * 180) / Math.PI;
  }
  return out;
}

export type Side = 'left' | 'right';

/**
 * The run-off beside sample `i` on one side (the pack's rule): on the outside of a bend (turn rate 25 m ahead above
 * 2.5 deg) 4 m of asphalt then gravel to 14 m (26 m within 120 m before / 30 m after a big corner); elsewhere a 6.4 m grass
 * verge. Widths are metres beyond the carriageway edge.
 */
export function runoffAt(
  i: number,
  side: Side,
  rates: Float32Array,
  lengthM: number,
  bigCornersT: readonly number[],
  gravel: { gravelM: number; bigGravelM: number } = { gravelM: 14, bigGravelM: 26 },
): { outside: boolean; gravelToM: number } {
  const n = rates.length;
  const ahead = rates[(i + Math.round((25 / lengthM) * n)) % n];
  const d = side === 'right' ? 1 : -1;
  const outside = ahead * d < -2.5;
  if (!outside) return { outside, gravelToM: 0 };
  const t = i / n;
  const big = bigCornersT.some((c) => {
    const ds = ((((t - c) % 1) + 1.5) % 1) - 0.5; // signed lap fraction from the corner
    const m = ds * lengthM;
    return m > -120 && m < 30;
  });
  return { outside, gravelToM: big ? gravel.bigGravelM : gravel.gravelM };
}

/** Whether lap fraction `t` is beside the pit lane (pit entry to pit exit, wrapping through the start line). */
export function inPitZone(t: number, entryT: number, exitT: number, lengthM: number): boolean {
  const pad = 10 / lengthM;
  return entryT > exitT ? t > entryT - pad || t < exitT + pad : t > entryT - pad && t < exitT + pad;
}

/**
 * The air-show circuit: a stadium-shaped loop (two straights joined by half circles) whose first straight passes over
 * `start` along `heading` (radians, world yaw: forward = (sin, cos)). Returns the position and yaw at `s` metres.
 */
export function flightAt(
  s: number,
  start: { x: number; y: number; z: number },
  heading: number,
  straightM = 1600,
  radiusM = 450,
): { x: number; y: number; z: number; yaw: number } {
  const loop = 2 * straightM + 2 * Math.PI * radiusM;
  let u = ((s % loop) + loop) % loop;
  const fx = Math.sin(heading);
  const fz = Math.cos(heading);
  // Right of travel (turning right keeps the loop over the park, away from the city).
  const rx = -fz;
  const rz = fx;
  // Local frame: a along the first straight (from -straight/2 over the start), b to the right.
  let a: number;
  let b: number;
  let dir: number;
  const half = straightM / 2;
  const arc = Math.PI * radiusM;
  if (u < straightM) {
    a = -half + u;
    b = 0;
    dir = 0;
  } else if ((u -= straightM) < arc) {
    const th = u / radiusM;
    a = half + Math.sin(th) * radiusM;
    b = radiusM - Math.cos(th) * radiusM;
    dir = th;
  } else if ((u -= arc) < straightM) {
    a = half - u;
    b = 2 * radiusM;
    dir = Math.PI;
  } else {
    const th = (u - straightM) / radiusM;
    a = -half - Math.sin(th) * radiusM;
    b = radiusM + Math.cos(th) * radiusM;
    dir = Math.PI + th;
  }
  // Direction of travel: `dir` turns from the first straight towards the right.
  const wx = fx * Math.cos(dir) + rx * Math.sin(dir);
  const wz = fz * Math.cos(dir) + rz * Math.sin(dir);
  return { x: start.x + fx * a + rx * b, y: start.y, z: start.z + fz * a + rz * b, yaw: Math.atan2(wx, wz) };
}

/**
 * The pack's placement generator turned the pedestrian overpasses a quarter turn too far (their span, local X, ran along
 * the lap and the deck stood across the road like a wall): turn them back so they bridge the track.
 */
export function placedYaw(model: string, rotY: number): number {
  return /overpass_/.test(model) ? rotY - Math.PI / 2 : rotY;
}
