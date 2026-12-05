import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { RACE, roadWidthAt, type TrackDef } from '../core/Data';
import { PAINT, racingLineOffset } from './ardennesLayout';
import { frameAt } from './monteCarloLayout';
import type { TrackPath } from './TrackPath';

/**
 * Pieces shared by the street / park circuits built from OpenStreetMap (Maps 8 and 9): merging static geometry per
 * cell, a tiling water normal map, ribbons along the lap, the road paint and the kerbs from the track JSON.
 */

/** Merges geometry per (cell, key) so each chunk can be frustum-culled and costs one draw per material. */
export class CellBins {
  constructor(private readonly cellM: number) {}
  private readonly bins = new Map<string, { key: number; geos: THREE.BufferGeometry[] }>();
  add(x: number, z: number, key: number, g: THREE.BufferGeometry): void {
    const id = `${Math.floor(x / this.cellM)},${Math.floor(z / this.cellM)},${key}`;
    const bin = this.bins.get(id);
    if (bin) bin.geos.push(g);
    else this.bins.set(id, { key, geos: [g] });
  }
  merged(): { key: number; geo: THREE.BufferGeometry }[] {
    const out: { key: number; geo: THREE.BufferGeometry }[] = [];
    for (const b of this.bins.values()) {
      const geo = b.geos.length === 1 ? b.geos[0] : mergeGeometries(b.geos, false);
      if (geo) out.push({ key: b.key, geo });
      if (b.geos.length > 1) for (const g of b.geos) g.dispose();
    }
    this.bins.clear();
    return out;
  }
}

export function polyArea(p: readonly (readonly [number, number])[]): number {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const q = p[(i + 1) % p.length];
    a += p[i][0] * q[1] - q[0] * p[i][1];
  }
  return Math.abs(a) / 2;
}

/** A tiling ripple normal map (summed sines: no texture file needed). */
export function waterNormals(): THREE.Texture {
  const size = 256;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const x = c.getContext('2d');
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  if (!x) return t;
  const id = x.createImageData(size, size);
  const waves: [number, number, number][] = [
    [3, 1, 0.3],
    [5, 0.6, 1.1],
    [9, 0.35, 2.3],
    [17, 0.18, 4.1],
    [29, 0.09, 0.7],
  ];
  const height = (i: number, j: number): number => {
    let v = 0;
    for (const [f, a, p] of waves) {
      v +=
        a *
        Math.sin(((i * f + j * (f * 0.7)) / size) * Math.PI * 2 + p) *
        Math.cos(((j * f * 0.9 - i * 0.4 * f) / size) * Math.PI * 2 + p * 1.7);
    }
    return v;
  };
  const n = new THREE.Vector3();
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      n.set(-(height(i + 1, j) - height(i - 1, j)), -(height(i, j + 1) - height(i, j - 1)), 2).normalize();
      const k = (j * size + i) * 4;
      id.data[k] = (n.x * 0.5 + 0.5) * 255;
      id.data[k + 1] = (n.y * 0.5 + 0.5) * 255;
      id.data[k + 2] = (n.z * 0.5 + 0.5) * 255;
      id.data[k + 3] = 255;
    }
  }
  x.putImageData(id, 0, 0);
  t.needsUpdate = true;
  return t;
}

/**
 * A flat ribbon along the lap: `range(i, t)` gives the lateral span `[a, b]` (+ = the car's left) at path sample `i`, or
 * null to leave a gap. `vPerM` > 0 adds UVs (u across 0..1, v = metres along x vPerM).
 */
export function ribbon(
  path: TrackPath,
  range: (i: number, t: number) => [number, number] | null,
  lift: number,
  vPerM = 0,
): THREE.BufferGeometry {
  const n = path.count;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  let prev = -1;
  let v = 0;
  for (let r = 0; r <= n; r++) {
    const i = r % n;
    const lat = range(i, i / n);
    if (!lat) {
      prev = -1;
      continue;
    }
    const lx = path.tz[i];
    const lz = -path.tx[i];
    const y = path.py[i] + RACE.track.roadY + lift;
    const k = pos.length / 6;
    if (prev >= 0) v += path.lengthM / n;
    pos.push(
      path.px[i] + lx * lat[0],
      y,
      path.pz[i] + lz * lat[0],
      path.px[i] + lx * lat[1],
      y,
      path.pz[i] + lz * lat[1],
    );
    if (vPerM > 0) uv.push(0, v * vPerM, 1, v * vPerM);
    // Counter-clockwise seen from above, so the ribbon faces up (front faces are the only ones drawn).
    if (prev >= 0) idx.push(prev * 2, k * 2, prev * 2 + 1, prev * 2 + 1, k * 2, k * 2 + 1);
    prev = k;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  if (vPerM > 0) geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/** Meshes plus what to dispose with them. */
export interface Built {
  meshes: THREE.Mesh[];
  disposables: { dispose(): void }[];
}

/** White edge lines, the rubbered racing line, the chequered band and the grid boxes (`spa_markings` atlas). */
export function circuitPaint(def: TrackDef, path: TrackPath, atlas: THREE.Texture, startT: number): Built {
  const { edgeLine } = PAINT;
  const half = (t: number): number => roadWidthAt(def, t) / 2;
  const right = ribbon(
    path,
    (_i, t) => [half(t) - edgeLine.insetM - edgeLine.widthM, half(t) - edgeLine.insetM],
    0.012,
  );
  const left = ribbon(
    path,
    (_i, t) => [-(half(t) - edgeLine.insetM), -(half(t) - edgeLine.insetM - edgeLine.widthM)],
    0.012,
  );
  const line = ribbon(
    path,
    (_i, t) => {
      const mid = racingLineOffset(path, t * path.lengthM);
      return [mid - 1.1, mid + 1.1];
    },
    0.008,
  );
  const white = new THREE.MeshStandardMaterial({
    color: '#EDEDE6',
    roughness: 0.55,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const rubber = new THREE.MeshBasicMaterial({
    color: '#000000',
    transparent: true,
    opacity: 0.22,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
    fog: true,
  });
  const meshes: THREE.Mesh[] = [];
  const disposables: { dispose(): void }[] = [white, rubber];
  for (const [geo, mat, name] of [
    [right, white, 'edge_right'],
    [left, white, 'edge_left'],
    [line, rubber, 'racing_line'],
  ] as const) {
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.renderOrder = 1;
    meshes.push(mesh);
    disposables.push(geo);
  }

  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const quad = (t: number, lat: number, w: number, l: number, u0: number, v0: number, u1: number, v1: number): void => {
    const f = frameAt(path, ((t % 1) + 1) % 1);
    const cx = f.x + f.lx * lat;
    const cz = f.z + f.lz * lat;
    const y = f.y + RACE.track.roadY + 0.02;
    const k = pos.length / 3;
    for (const [sl, sf, u, v] of [
      [-1, -1, u0, v0],
      [1, -1, u1, v0],
      [1, 1, u1, v1],
      [-1, 1, u0, v1],
    ] as const) {
      pos.push(cx + f.lx * sl * (w / 2) + f.tx * sf * (l / 2), y, cz + f.lz * sl * (w / 2) + f.tz * sf * (l / 2));
      uv.push(u, v);
    }
    idx.push(k, k + 2, k + 1, k, k + 3, k + 2);
  };
  const len = path.lengthM;
  quad(startT, 0, roadWidthAt(def, startT), PAINT.chequerM, 0.25, 0.25, 0.5, 0.75);
  for (const [lat, behind] of def.startLine.grid) {
    quad(startT + behind / len, lat, PAINT.gridBoxes.widthM, PAINT.gridBoxes.lengthM, 0.02, 0.25, 0.23, 0.75);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({
    map: atlas,
    transparent: true,
    roughness: 0.6,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    polygonOffsetUnits: -3,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'start_markings';
  mesh.renderOrder = 2;
  meshes.push(mesh);
  disposables.push(geo, mat);
  return { meshes, disposables };
}

/** The red-white kerbs from the track JSON (`road.kerbs.segments`: `t` of each 4 m piece, `side` +1 = right of travel). */
export function circuitKerbs(def: TrackDef, path: TrackPath, tex: THREE.Texture): Built | null {
  const kerbs = (def.raw.road as { kerbs?: { widthM: number; segments: { t: number; side: number }[] } } | undefined)
    ?.kerbs;
  if (!kerbs || kerbs.segments.length === 0) return null;
  const len = path.lengthM;
  const pos: number[] = [];
  const uv: number[] = [];
  const idx: number[] = [];
  const halfT = 2.1 / len;
  for (const seg of kerbs.segments) {
    const t0 = seg.t - halfT;
    const t1 = seg.t + halfT;
    const f0 = frameAt(path, ((t0 % 1) + 1) % 1);
    const f1 = frameAt(path, ((t1 % 1) + 1) % 1);
    const w0 = roadWidthAt(def, t0) / 2;
    const w1 = roadWidthAt(def, t1) / 2;
    const s = seg.side >= 0 ? -1 : 1;
    const k = pos.length / 3;
    const corner = (f: ReturnType<typeof frameAt>, lat: number): void => {
      pos.push(f.x + f.lx * lat * s, f.y + RACE.track.roadY + 0.04, f.z + f.lz * lat * s);
    };
    corner(f0, w0);
    corner(f0, w0 + kerbs.widthM);
    corner(f1, w1);
    corner(f1, w1 + kerbs.widthM);
    uv.push(0, 0, 1, 0, 0, 1, 1, 1);
    if (s < 0) idx.push(k, k + 1, k + 2, k + 1, k + 3, k + 2);
    else idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    roughness: 0.55,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'kerbs';
  mesh.renderOrder = 1;
  return { meshes: [mesh], disposables: [geo, mat] };
}

/** Whether (x, z) is within `d` metres of the lap (coarse 25 m cells). */
export function nearTrackTest(path: TrackPath): (x: number, z: number, d: number) => boolean {
  const cells = new Map<string, [number, number][]>();
  const key = (i: number, j: number): string => `${i},${j}`;
  for (let i = 0; i < path.count; i += 2) {
    const x = path.px[i];
    const z = path.pz[i];
    const k = key(Math.floor(x / 25), Math.floor(z / 25));
    const list = cells.get(k);
    if (list) list.push([x, z]);
    else cells.set(k, [[x, z]]);
  }
  return (x, z, d) => {
    const ci = Math.floor(x / 25);
    const cj = Math.floor(z / 25);
    const reach = Math.ceil(d / 25);
    for (let a = -reach; a <= reach; a++) {
      for (let b = -reach; b <= reach; b++) {
        for (const [px, pz] of cells.get(key(ci + a, cj + b)) ?? []) if (Math.hypot(px - x, pz - z) < d) return true;
      }
    }
    return false;
  };
}
