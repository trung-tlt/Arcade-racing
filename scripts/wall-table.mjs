#!/usr/bin/env node
// Writes `barriers.armco.wallByT` into a track JSON from its placements: per side, the distance (m) from the centre line
// to the road-side face of the innermost barrier (concrete wall, tyre wall, Tecpro, pit wall), as `[t, m]` points in the
// design's along-lap `t` (rotateToStartLine shifts them). The physics side walls then stand where the drawn barriers do,
// gravel traps and pit wall included.
//   node scripts/wall-table.mjs data/tracks/albert_park.json public/assets/tracks/albert_park_placements.json
import { readFileSync, writeFileSync } from 'node:fs';

const [trackFile, placementsFile] = process.argv.slice(2);
if (!trackFile || !placementsFile) {
  console.error('usage: wall-table.mjs <track.json> <placements.json>');
  process.exit(1);
}
const track = JSON.parse(readFileSync(trackFile, 'utf8'));
const placements = JSON.parse(readFileSync(placementsFile, 'utf8'));
// How far each barrier's road-side face is inside its placement line (the models' local +X faces the road), and how
// long a piece is along the lap.
const BARRIERS = [
  [/concrete_wall/, 0.31, 4],
  [/tyre_wall/, 0.76, 4],
  [/tecpro/, 0.91, 4],
  [/pit_wall/, 0.42, 40],
];
const L = track.lapLengthM;
const BIN_M = 4;
const bins = Math.round(L / BIN_M);
const face = { left: new Array(bins).fill(Infinity), right: new Array(bins).fill(Infinity) };
for (const rows of Object.values(placements.groups)) {
  for (const r of rows) {
    if (r.t === undefined || r.lat === undefined || r.lat === 0) continue;
    const b = BARRIERS.find(([re]) => re.test(r.model));
    if (!b) continue;
    const side = r.lat > 0 ? 'right' : 'left';
    const d = Math.abs(r.lat) - b[1];
    const span = Math.max(1, Math.round(b[2] / BIN_M));
    const c = Math.round((r.t * L) / BIN_M);
    for (let k = -Math.floor(span / 2); k < Math.ceil(span / 2); k++) {
      const i = (((c + k) % bins) + bins) % bins;
      face[side][i] = Math.min(face[side][i], d);
    }
  }
}
// Width steps (design t) for the pit-lane fallback.
const widthAt = (t) => {
  let w = track.width[0].widthM;
  for (const s of track.width) if (t >= s.fromT) w = s.widthM;
  return w;
};
const pit = track.startLine.pitLane;
const pitLaneOuter = pit ? Math.max(...pit.lateralM) : 0;
const pad = 10 / L;
const inPit = (t) => pit && (t > pit.entryT - pad || t < pit.exitT + pad);
const out = {};
for (const side of ['left', 'right']) {
  const f = face[side];
  // Gaps: the pit lane's outer edge on the pit side, otherwise the line between the neighbours.
  for (let i = 0; i < bins; i++) {
    if (Number.isFinite(f[i])) continue;
    const t = i / bins;
    if (side === 'right' && inPit(t)) {
      f[i] = widthAt(t) / 2 + pitLaneOuter;
      continue;
    }
    let a = i;
    let b = i;
    while (!Number.isFinite(f[(a + bins) % bins]) && i - a < bins) a--;
    while (!Number.isFinite(f[b % bins]) && b - i < bins) b++;
    const fa = f[(a + bins) % bins];
    const fb = f[b % bins];
    f[i] = fa + ((fb - fa) * (i - a)) / (b - a);
  }
  // Keep the first and last point of every run of equal values.
  const pts = [];
  for (let i = 0; i < bins; i++) {
    const v = Math.round(f[i] * 10) / 10;
    const prev = i > 0 ? Math.round(f[i - 1] * 10) / 10 : null;
    const next = i < bins - 1 ? Math.round(f[i + 1] * 10) / 10 : null;
    if (v !== prev || v !== next) pts.push([Math.round((i / bins) * 1e5) / 1e5, v]);
  }
  out[side] = pts;
}
track.barriers = { ...(track.barriers ?? {}) };
track.barriers.armco = { ...(track.barriers.armco ?? {}), wallByT: out };
writeFileSync(trackFile, JSON.stringify(track, null, 2) + '\n');
const stats = (s) => {
  const v = face[s].slice().sort((a, b) => a - b);
  return `${s}: ${out[s].length} points, face p5 ${v[Math.floor(v.length * 0.05)].toFixed(1)} median ${v[v.length >> 1].toFixed(1)} max ${v[v.length - 1].toFixed(1)} m`;
};
console.log(stats('left'));
console.log(stats('right'));
