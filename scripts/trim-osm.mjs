#!/usr/bin/env node
// Trims a map pack's OpenStreetMap extract to what the game draws, so phones download and parse less.
//   node scripts/trim-osm.mjs <pack osm.json> <track.json> <out.json> [nearM]
// Keeps: towers taller than 45 m anywhere (the skyline), other buildings within `nearM` of the lap, roads within
// 1.6 km of the lap, parks and sports grounds, and the water union. Drops paths, bridges, POIs, rail and the tree
// list (the placements file already plants the trees). Coordinates are rounded to 0.1 m. © OpenStreetMap contributors, ODbL.
import { readFileSync, writeFileSync } from 'node:fs';

const [src, trackFile, out, nearArg] = process.argv.slice(2);
if (!src || !trackFile || !out) {
  console.error('usage: trim-osm.mjs <osm.json> <track.json> <out.json> [nearM]');
  process.exit(1);
}
const nearM = Number(nearArg ?? 900);
const osm = JSON.parse(readFileSync(src, 'utf8'));
const track = JSON.parse(readFileSync(trackFile, 'utf8'));
// Spline points are world [x, y, z] with z = -north; OSM points are [x, north].
const lap = track.spline.points.map((p) => [p[0], -p[2]]);
const CELL = 100;
const cells = new Map();
for (const [x, n] of lap) {
  const k = `${Math.floor(x / CELL)},${Math.floor(n / CELL)}`;
  (cells.get(k) ?? cells.set(k, []).get(k)).push([x, n]);
}
const distToLap = (x, n, cap) => {
  const r = Math.ceil(cap / CELL);
  const i = Math.floor(x / CELL);
  const j = Math.floor(n / CELL);
  let best = Infinity;
  for (let a = -r; a <= r; a++)
    for (let b = -r; b <= r; b++) for (const [px, pn] of cells.get(`${i + a},${j + b}`) ?? []) best = Math.min(best, Math.hypot(px - x, pn - n));
  return best;
};
const centroid = (p) => [p.reduce((a, q) => a + q[0], 0) / p.length, p.reduce((a, q) => a + q[1], 0) / p.length];
const r1 = (v) => Math.round(v * 10) / 10;
const pts = (p) => p.map(([x, n]) => [r1(x), r1(n)]);
const tall = (b) => (b.h ?? (b.lv ? b.lv * 3.6 : 0)) > 45;

const buildings = osm.buildings
  .filter((b) => {
    if (tall(b)) return true;
    const [x, n] = centroid(b.p);
    return distToLap(x, n, nearM) < nearM;
  })
  .map((b) => ({ type: b.type, h: b.h, lv: b.lv, minh: b.minh, ...(b.part ? { part: true } : {}), p: pts(b.p) }));
const near = (p, d) => p.some(([x, n]) => distToLap(x, n, d) < d);
const roads = osm.roads
  .filter((r) => !r.tunnel && near(r.p, 1600))
  .map((r) => ({ type: r.type, w: r.w, p: pts(r.p), bridge: r.bridge, tunnel: false }));
const poly = (list) =>
  list
    .filter((g) => g.p.length >= 3 && near(g.p, 1800))
    .map((g) => ({ type: g.type, ...(g.sport ? { sport: g.sport } : {}), p: pts(g.p), holes: (g.holes ?? []).map(pts) }));
const result = {
  note: `${osm.note ?? ''} Trimmed for the game by scripts/trim-osm.mjs.`.trim(),
  buildings,
  roads,
  parks: poly(osm.parks ?? []),
  pitches: poly(osm.pitches ?? []),
  waterUnion: osm.waterUnion.map((w) => ({ outer: pts(w.outer) })),
};
writeFileSync(out, JSON.stringify(result));
console.log(
  `buildings ${osm.buildings.length} -> ${buildings.length}, roads ${osm.roads.length} -> ${roads.length}, ` +
    `parks ${result.parks.length}, pitches ${result.pitches.length}, ${(JSON.stringify(result).length / 1e6).toFixed(2)} MB`,
);
