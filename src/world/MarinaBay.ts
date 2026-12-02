import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { Water } from 'three/examples/jsm/objects/Water.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Assets } from '../core/Assets';
import { RACE, roadWidthAt, type TrackDef } from '../core/Data';
import { PAINT, racingLineOffset } from './ardennesLayout';
import { InstancePool } from './instancing';
import { StartGantry } from './MonteCarlo';
import { frameAt } from './monteCarloLayout';
import {
  CROWN_COLOURS,
  GROUND_Y,
  WATER_Y,
  aviationPoints,
  floodBounds,
  marinaWindowFor,
  planTowers,
  type Exclusion,
  type OsmBuilding,
  type Pt,
  type Tower,
} from './marinaLayout';
import {
  ItemGrid,
  planPlacements,
  selectWindow,
  type Item,
  type SuzukaPlacements,
  type View,
  type WindowCfg,
} from './suzukaLayout';
import type { TrackPath } from './TrackPath';

type Rapier = typeof RAPIER;
type Quality = 'low' | 'med' | 'high';

const GANTRY = 'models/props_monaco/start_gantry.glb';

interface OsmRoad {
  type: string;
  w: number;
  p: Pt[];
  bridge: boolean;
  tunnel: boolean;
}

/** The OpenStreetMap extract: roads, parks, water and ~4,700 building footprints (x, n in metres; world z = -n). */
export interface MarinaOsm {
  roads: OsmRoad[];
  buildings: OsmBuilding[];
  parks: { p: Pt[] }[];
  waterUnion: { outer: Pt[] }[];
}

export interface MarinaData {
  placements: SuzukaPlacements;
  osm: MarinaOsm;
}
let DATA: MarinaData | null = null;

/** The big data files are fetched the first time the map is raced (the OSM extract is 2.6 MB, the placements 0.7 MB). */
export async function loadMarinaData(base = '/assets/tracks/'): Promise<MarinaData> {
  if (DATA) return DATA;
  const get = async <T>(name: string): Promise<T> => {
    const res = await fetch(`${base}${name}`);
    if (!res.ok) throw new Error(`Marina Bay data not loaded: ${name} (${res.status})`);
    return (await res.json()) as T;
  };
  const [placements, osm] = await Promise.all([
    get<SuzukaPlacements>('marina_bay_placements.json'),
    get<MarinaOsm>('marina_bay_osm.json'),
  ]);
  DATA = { placements, osm };
  return DATA;
}

export function setMarinaData(d: MarinaData): void {
  DATA = d;
}

export function marinaPlacements(): SuzukaPlacements {
  if (!DATA) throw new Error('Marina Bay data not loaded: call loadMarinaData() first');
  return DATA.placements;
}

/** Every GLB the map draws (placements, the start gantry), relative to /assets/. */
export function marinaModels(data: MarinaData): string[] {
  const out = new Set<string>([GANTRY]);
  for (const rows of Object.values(data.placements.groups)) for (const r of rows) out.add(r.model);
  return [...out];
}

/** Standalone textures (everything else is embedded in the GLBs). */
export const MARINA_TEXTURES: string[] = [
  'textures/spa_road.png',
  'textures/spa_markings.png',
  'textures/spa_kerb.png',
  'textures/mb_pavers.png',
  'textures/mb_lawn.png',
  'textures/mb_quay.png',
  'textures/mb_win_office.png',
  'textures/mb_win_dark.png',
  'textures/mb_win_hotel.png',
  'textures/mb_win_residential.png',
  'textures/mb_skyline_far.png',
];

const FACADE_TEXTURES = [
  'textures/mb_win_office.png',
  'textures/mb_win_dark.png',
  'textures/mb_win_hotel.png',
  'textures/mb_win_residential.png',
] as const;
const FACADE_GLOW = [0.95, 0.9, 0.85, 0.8] as const;
/** Windows tile every 12 m; walls of one cell are merged so the frustum can cull them. */
const FACADE_TILE_M = 12;
const CELL_M = 450;
/** Ground, lawn and street meshes: bigger cells, fewer draw calls. */
const FLAT_CELL_M = 900;
/** Low-rise blocks are drawn within this distance (m); towers taller than `TALL_M` always. */
const LOW_RANGE_M = 1300;
const TALL_M = 70;
const SKY_RADIUS = 2600;
const FAR_M = 5200;
const MOVE_M = 12;
const TURN_RAD = (6 * Math.PI) / 180;
const SPOTS = { low: 0, med: 4, high: 8 } as const;
const FLOOD_PX = 2048;

const hex = (c: string, k = 1): THREE.Color => new THREE.Color(c).multiplyScalar(k);

/** Merges geometry per (cell, key) so each chunk can be frustum-culled and costs one draw per material. */
class CellBins {
  constructor(private readonly cellM = CELL_M) {}
  private readonly bins = new Map<string, { cx: number; cz: number; key: number; geos: THREE.BufferGeometry[] }>();
  add(x: number, z: number, key: number, g: THREE.BufferGeometry): void {
    const cx = Math.floor(x / this.cellM);
    const cz = Math.floor(z / this.cellM);
    const id = `${cx},${cz},${key}`;
    const bin = this.bins.get(id);
    if (bin) bin.geos.push(g);
    else this.bins.set(id, { cx, cz, key, geos: [g] });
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

interface Windowed {
  grid: ItemGrid;
  cfg: WindowCfg;
  pool: InstancePool;
}

interface Pole {
  x: number;
  y: number;
  z: number;
  aimX: number;
  aimZ: number;
}

/**
 * Marina Bay Night Circuit (Map 8): a floodlit night race through a lit skyline. The ground (flat at 4 m) with the bay
 * cut out of it, the reflective water, ~4,700 extruded OSM towers with lit windows, a night sky, a light map projected
 * from the 359 floodlight masts (the nearest few are real spotlights), and ~6,000 placed props drawn in a window around
 * the camera. Everything the cars touch (road, bridges, walls) is the generic track.
 */
export class MarinaBay {
  readonly group = new THREE.Group();
  readonly gantry: StartGantry;
  private readonly disposables: { dispose(): void }[] = [];
  private readonly windows: Windowed[] = [];
  private readonly sky: THREE.Mesh;
  private readonly skyline: THREE.Mesh;
  private readonly beams = new THREE.Group();
  private readonly lowRise: { mesh: THREE.Mesh; x: number; z: number; r: number }[] = [];
  private readonly spots: THREE.SpotLight[] = [];
  private readonly poles: Pole[] = [];
  private readonly flooded = new WeakSet<THREE.Material>();
  private readonly uniforms: Record<string, THREE.IUniform>;
  private readonly bounds: { x0: number; z0: number; size: number };
  private readonly shift: number;
  private lastView: { x: number; z: number; yaw: number } | null = null;
  private lastSpotAt = -1;
  private patched = false;
  private time = 0;
  private readonly scratch: number[] = [];
  private readonly dir = new THREE.Vector3();
  private readonly water: THREE.Mesh;

  constructor(
    private readonly scene: THREE.Scene,
    _R: Rapier,
    _world: RAPIER.World,
    private readonly assets: Assets,
    private readonly def: TrackDef,
    private readonly path: TrackPath,
    private readonly opts: {
      camera: THREE.Camera;
      quality: Quality;
      renderer?: THREE.WebGLRenderer;
      roadMaterials?: THREE.Material[];
    },
  ) {
    if (!DATA) throw new Error('Marina Bay data not loaded: call loadMarinaData() first');
    this.group.name = 'marina_bay';
    this.shift = (def.raw.startShiftT as number | undefined) ?? 0;
    // The skyline is seen from across the bay: the camera must reach it.
    const cam = opts.camera as THREE.PerspectiveCamera;
    if (cam.isPerspectiveCamera) {
      cam.near = 0.3;
      cam.far = FAR_M;
      cam.updateProjectionMatrix();
    }
    this.bounds = floodBounds(def.spline.points, 260);
    this.uniforms = {
      floodMap: { value: null },
      floodOrigin: { value: new THREE.Vector2(this.bounds.x0, this.bounds.z0) },
      floodSize: { value: this.bounds.size },
      floodGain: { value: 1 },
    };
    this.sky = this.buildSky();
    this.skyline = this.buildSkylineRing();
    this.buildEnvironment();
    this.collectPoles(DATA.placements);
    this.uniforms.floodMap.value = this.buildFloodMap(DATA);
    this.buildGround(DATA.osm);
    this.water = this.buildWater(DATA.osm);
    this.buildTowers(DATA);
    this.buildPaint();
    this.buildKerbs();
    this.buildBeams();
    this.buildPlaced(DATA.placements);
    this.buildSpots();
    this.gantry = new StartGantry(assets, path, this.group, def.startLine ? this.startT() : 0, GANTRY);
    scene.add(this.group);
  }

  private startT(): number {
    return (this.def.raw.startLine as { t?: number } | undefined)?.t ?? 0;
  }

  private tex(name: string, repeat = true): THREE.Texture {
    const t = this.assets.texture(name);
    if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = this.opts.quality === 'low' ? 2 : 8;
    t.needsUpdate = true;
    return t;
  }

  // ------------------------------------------------------------------------------------------------ sky

  private buildSky(): THREE.Mesh {
    const mat = new THREE.ShaderMaterial({
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      vertexShader:
        'varying vec3 vD; void main(){ vD = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }',
      fragmentShader: `varying vec3 vD; float h(vec3 p){ return fract(sin(dot(p, vec3(12.9898,78.233,45.164))) * 43758.5453); }
        void main(){ float y = max(vD.y, 0.0); vec3 top = vec3(0.012,0.02,0.055), mid = vec3(0.05,0.06,0.13), hor = vec3(0.30,0.18,0.20);
          vec3 c = mix(hor, mid, smoothstep(0.0, 0.12, y)); c = mix(c, top, smoothstep(0.12, 0.6, y));
          vec3 q = floor(vD * 900.0); float st = step(0.9975, h(q)) * smoothstep(0.08, 0.4, y) * (0.5 + 0.5 * h(q + 3.0)); c += vec3(st) * 0.8;
          gl_FragColor = vec4(c, 1.0); }`,
    });
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(SKY_RADIUS, 32, 16), mat);
    mesh.frustumCulled = false;
    mesh.renderOrder = -10;
    this.group.add(mesh);
    this.disposables.push(mesh.geometry, mat);
    return mesh;
  }

  /** The distant skyline band (a texture on a ring that follows the camera). */
  private buildSkylineRing(): THREE.Mesh {
    const t = this.tex('textures/mb_skyline_far.png');
    t.repeat.set(3, 1);
    const mat = new THREE.MeshBasicMaterial({
      map: t,
      transparent: true,
      side: THREE.BackSide,
      fog: false,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(
      new THREE.CylinderGeometry(SKY_RADIUS * 0.96, SKY_RADIUS * 0.96, 420, 96, 1, true),
      mat,
    );
    mesh.frustumCulled = false;
    mesh.renderOrder = -9;
    this.group.add(mesh);
    this.disposables.push(mesh.geometry, mat);
    return mesh;
  }

  /** A small lit scene as the reflection environment: dark sky, bright floodlight bars, a warm city band, a few towers. */
  private buildEnvironment(): void {
    const renderer = this.opts.renderer;
    if (!renderer) return;
    const es = new THREE.Scene();
    es.add(
      new THREE.Mesh(
        new THREE.SphereGeometry(100, 32, 16),
        new THREE.MeshBasicMaterial({ side: THREE.BackSide, color: '#0A0E1C' }),
      ),
    );
    const white = new THREE.MeshBasicMaterial({ color: hex('#FFFFFF', 6) });
    const warm = new THREE.MeshBasicMaterial({ color: hex('#FFB070', 1.4), side: THREE.BackSide });
    const cyan = new THREE.MeshBasicMaterial({ color: hex('#40C8FF', 1.2) });
    for (let k = 0; k < 14; k++) {
      const a = (k / 14) * Math.PI * 2;
      const b = new THREE.Mesh(new THREE.BoxGeometry(14, 1.2, 1.2), white);
      b.position.set(Math.cos(a) * 40, 30, Math.sin(a) * 40);
      b.lookAt(0, 30, 0);
      es.add(b);
    }
    const band = new THREE.Mesh(new THREE.CylinderGeometry(90, 90, 10, 32, 1, true), warm);
    band.position.y = 4;
    es.add(band);
    for (let k = 0; k < 10; k++) {
      const t = new THREE.Mesh(new THREE.BoxGeometry(5, 30 + k * 4, 5), k % 3 ? warm : cyan);
      t.position.set(Math.cos(k * 0.7) * 85, 15, Math.sin(k * 0.7) * 85);
      es.add(t);
    }
    const pmrem = new THREE.PMREMGenerator(renderer);
    const target = pmrem.fromScene(es, 0.02);
    this.scene.environment = target.texture;
    this.scene.environmentIntensity = 0.55;
    pmrem.dispose();
    this.disposables.push(target);
    es.traverse((o) => {
      if (o instanceof THREE.Mesh) {
        o.geometry.dispose();
      }
    });
    for (const m of [white, warm, cyan]) m.dispose();
  }

  // ------------------------------------------------------------------------------------------------ flood light

  /** World position of every floodlight mast and the spot on the track it lights. */
  private collectPoles(p: SuzukaPlacements): void {
    for (const r of p.groups.lights ?? []) {
      const lat = (r as { lat?: number }).lat ?? 0;
      const f = r.t !== undefined ? frameAt(this.path, (((r.t - this.shift) % 1) + 1) % 1) : null;
      const y = (f?.y ?? GROUND_Y) + 11.5;
      // The mast stands `lat` m right of the centre line; its heads aim 7 m nearer the track.
      const s = Math.sign(lat) || 1;
      const aimX = f ? r.x + f.lx * s * 7 : r.x;
      const aimZ = f ? r.z + f.lz * s * 7 : r.z;
      this.poles.push({ x: r.x, y, z: r.z, aimX, aimZ });
    }
  }

  /** A top-down light map (RGB = light colour): white pools under the floodlights, amber pools along the city's streets. */
  private buildFloodMap(data: MarinaData): THREE.Texture {
    const { x0, z0, size } = this.bounds;
    const c = document.createElement('canvas');
    c.width = c.height = FLOOD_PX;
    const g = c.getContext('2d');
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.NoColorSpace;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    if (!g) return tex;
    g.fillStyle = '#000';
    g.fillRect(0, 0, FLOOD_PX, FLOOD_PX);
    g.globalCompositeOperation = 'lighter';
    const mpp = FLOOD_PX / size;
    const blob = (wx: number, wz: number, r: number, col: string): void => {
      const px = (wx - x0) * mpp;
      const py = (wz - z0) * mpp;
      const rr = r * mpp;
      if (px < -rr || py < -rr || px > FLOOD_PX + rr || py > FLOOD_PX + rr) return;
      const gr = g.createRadialGradient(px, py, 0, px, py, rr);
      gr.addColorStop(0, col);
      gr.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gr;
      g.fillRect(px - rr, py - rr, rr * 2, rr * 2);
    };
    const lit = new Set(['primary', 'secondary', 'tertiary', 'trunk', 'residential', 'service']);
    for (const r of data.osm.roads) {
      if (!lit.has(r.type) || r.tunnel) continue;
      for (let i = 1; i < r.p.length; i++) {
        const [xa, na] = r.p[i - 1];
        const [xb, nb] = r.p[i];
        const l = Math.hypot(xb - xa, nb - na);
        for (let t = 0; t < l; t += 30)
          blob(xa + ((xb - xa) * t) / l, -(na + ((nb - na) * t) / l), 20, 'rgba(255,150,70,0.22)');
      }
    }
    for (const p of this.poles) {
      blob(p.aimX, p.aimZ, 21, 'rgba(235,242,255,0.62)');
      blob(p.aimX, p.aimZ, 9, 'rgba(255,255,255,0.35)');
    }
    tex.needsUpdate = true;
    this.disposables.push(tex);
    return tex;
  }

  /** Adds the projected light map to a lit material's emissive term (the cheap stand-in for ~400 floodlight projectors). */
  private floodify(m: THREE.Material | undefined, gain = 1): void {
    if (!m || this.flooded.has(m) || !(m instanceof THREE.MeshStandardMaterial)) return;
    this.flooded.add(m);
    const uniforms = this.uniforms;
    m.onBeforeCompile = (sh): void => {
      Object.assign(sh.uniforms, uniforms);
      sh.uniforms.floodLocal = { value: gain };
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vFW; varying float vFNy;')
        .replace(
          '#include <fog_vertex>',
          `#include <fog_vertex>
          vec4 fwp = vec4(transformed, 1.0); mat3 fnm = mat3(modelMatrix);
          #ifdef USE_INSTANCING
            fwp = instanceMatrix * fwp; fnm = fnm * mat3(instanceMatrix);
          #endif
          fwp = modelMatrix * fwp; vFW = fwp.xyz; vFNy = normalize(fnm * objectNormal).y;`,
        );
      sh.fragmentShader = sh.fragmentShader
        .replace(
          '#include <common>',
          '#include <common>\nvarying vec3 vFW; varying float vFNy; uniform sampler2D floodMap; uniform vec2 floodOrigin; uniform float floodSize; uniform float floodGain; uniform float floodLocal;',
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>
          { vec2 fuv = (vFW.xz - floodOrigin) / floodSize; vec3 fl = texture2D(floodMap, fuv).rgb;
            float edge = step(0.0, fuv.x) * step(fuv.x, 1.0) * step(0.0, fuv.y) * step(fuv.y, 1.0);
            float hgt = smoothstep(22.0, 6.0, vFW.y - ${GROUND_Y.toFixed(1)}); float ny = 0.45 + 0.55 * clamp(vFNy, 0.0, 1.0);
            totalEmissiveRadiance += diffuseColor.rgb * fl * floodGain * floodLocal * edge * hgt * ny; }`,
        );
    };
    m.customProgramCacheKey = (): string => `flood${gain}`;
    m.needsUpdate = true;
  }

  /** Real spotlights on the masts nearest the camera: a fixed number, so shaders never recompile as they move. */
  private buildSpots(): void {
    const n = SPOTS[this.opts.quality];
    for (let i = 0; i < n; i++) {
      const s = new THREE.SpotLight('#EEF3FF', 260, 60, 0.95, 0.7, 1.6);
      s.visible = false;
      this.group.add(s, s.target);
      this.spots.push(s);
    }
  }

  private updateSpots(x: number, z: number): void {
    if (this.spots.length === 0) return;
    const near = this.poles
      .map((p) => ({ p, d: (p.x - x) ** 2 + (p.z - z) ** 2 }))
      .sort((a, b) => a.d - b.d)
      .slice(0, this.spots.length);
    this.spots.forEach((s, i) => {
      const hit = near[i];
      s.visible = !!hit && hit.d < 120 * 120;
      if (!hit) return;
      s.position.set(hit.p.x, hit.p.y, hit.p.z);
      s.target.position.set(hit.p.aimX, hit.p.y - 11.5, hit.p.aimZ);
    });
  }

  // ------------------------------------------------------------------------------------------------ ground and water

  private buildGround(osm: MarinaOsm): void {
    const bay = osm.waterUnion.filter((w) => polyArea(w.outer) >= 400);
    const ext = 9000;
    const outer = new THREE.Shape([
      new THREE.Vector2(-ext, -ext),
      new THREE.Vector2(ext, -ext),
      new THREE.Vector2(ext, ext),
      new THREE.Vector2(-ext, ext),
    ]);
    for (const w of bay) outer.holes.push(new THREE.Path(w.outer.map(([x, n]) => new THREE.Vector2(x, n))));
    const g = new THREE.ShapeGeometry(outer);
    g.rotateX(-Math.PI / 2);
    const uv = g.attributes.uv;
    const pos = g.attributes.position;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, pos.getX(i) / 6, pos.getZ(i) / 6);
    const mat = new THREE.MeshStandardMaterial({
      map: this.tex('textures/mb_pavers.png'),
      color: '#6A6A6E',
      roughness: 0.85,
    });
    this.floodify(mat, 0.9);
    const ground = new THREE.Mesh(g, mat);
    ground.position.y = GROUND_Y - 0.05;
    ground.receiveShadow = true;
    ground.frustumCulled = false;
    this.group.add(ground);
    this.disposables.push(g, mat);

    // Granite quay walls along every water edge, from the water up to the ground.
    const qp: number[] = [];
    const qu: number[] = [];
    const qi: number[] = [];
    for (const w of bay) {
      const ring = w.outer;
      for (let i = 0; i < ring.length; i++) {
        const [xa, na] = ring[i];
        const [xb, nb] = ring[(i + 1) % ring.length];
        const l = Math.hypot(xb - xa, nb - na);
        if (l < 0.2) continue;
        const b = qp.length / 3;
        qp.push(xa, GROUND_Y - 0.05, -na, xb, GROUND_Y - 0.05, -nb, xa, WATER_Y - 0.6, -na, xb, WATER_Y - 0.6, -nb);
        qu.push(0, 1, l / 4, 1, 0, 0, l / 4, 0);
        qi.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
      }
    }
    const qg = new THREE.BufferGeometry();
    qg.setAttribute('position', new THREE.Float32BufferAttribute(qp, 3));
    qg.setAttribute('uv', new THREE.Float32BufferAttribute(qu, 2));
    qg.setIndex(qi);
    qg.computeVertexNormals();
    const qm = new THREE.MeshStandardMaterial({
      map: this.tex('textures/mb_quay.png'),
      roughness: 0.9,
      side: THREE.DoubleSide,
      color: '#8A8A88',
    });
    this.floodify(qm, 0.7);
    const quay = new THREE.Mesh(qg, qm);
    quay.frustumCulled = false;
    this.group.add(quay);
    this.disposables.push(qg, qm);

    // Lawns and the Padang.
    const lawn = new THREE.MeshStandardMaterial({
      map: this.tex('textures/mb_lawn.png'),
      roughness: 0.95,
      color: '#6E8068',
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    this.floodify(lawn, 0.55);
    const bins = new CellBins(FLAT_CELL_M);
    for (const park of osm.parks) {
      if (park.p.length < 3) continue;
      const pg = new THREE.ShapeGeometry(new THREE.Shape(park.p.map(([x, n]) => new THREE.Vector2(x, n))));
      pg.rotateX(-Math.PI / 2);
      const u = pg.attributes.uv;
      const pp = pg.attributes.position;
      for (let i = 0; i < u.count; i++) u.setXY(i, pp.getX(i) / 20, pp.getZ(i) / 20);
      pg.deleteAttribute('normal');
      pg.computeVertexNormals();
      bins.add(park.p[0][0], -park.p[0][1], 0, pg);
    }
    for (const { geo } of bins.merged()) {
      const m = new THREE.Mesh(geo, lawn);
      m.position.y = GROUND_Y - 0.02;
      m.receiveShadow = true;
      this.group.add(m);
      this.disposables.push(geo);
    }
    this.disposables.push(lawn);

    // The city's streets, draped on the ground (the circuit's own road is the generic track).
    const road = new THREE.MeshStandardMaterial({
      map: this.tex('textures/spa_road.png'),
      color: '#5A5A5E',
      roughness: 0.7,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      side: THREE.DoubleSide,
    });
    this.floodify(road, 1);
    const rb = new CellBins(FLAT_CELL_M);
    const nearTrack = this.nearTrack();
    for (const r of osm.roads) {
      if (r.tunnel || r.bridge) continue;
      const rp: number[] = [];
      const ru: number[] = [];
      const ri: number[] = [];
      for (let i = 1; i < r.p.length; i++) {
        const [xa, na] = r.p[i - 1];
        const [xb, nb] = r.p[i];
        if (nearTrack(xa, -na, 12) && nearTrack(xb, -nb, 12)) continue;
        const l = Math.hypot(xb - xa, nb - na) || 1;
        const rx = ((nb - na) / l) * (r.w / 2);
        const rn = (-(xb - xa) / l) * (r.w / 2);
        const b = rp.length / 3;
        const y = GROUND_Y - 0.01;
        rp.push(xa - rx, y, -(na - rn), xa + rx, y, -(na + rn), xb - rx, y, -(nb - rn), xb + rx, y, -(nb + rn));
        ru.push(0, 0, 1, 0, 0, l / 14, 1, l / 14);
        ri.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
      }
      if (ri.length === 0) continue;
      const rg = new THREE.BufferGeometry();
      rg.setAttribute('position', new THREE.Float32BufferAttribute(rp, 3));
      rg.setAttribute('uv', new THREE.Float32BufferAttribute(ru, 2));
      rg.setIndex(ri);
      rg.computeVertexNormals();
      rb.add(r.p[0][0], -r.p[0][1], 0, rg);
    }
    for (const { geo } of rb.merged()) {
      const m = new THREE.Mesh(geo, road);
      m.receiveShadow = true;
      this.group.add(m);
      this.disposables.push(geo);
    }
    this.disposables.push(road);
  }

  /** Whether (x, z) is within `d` metres of the lap (coarse 25 m cells). */
  private nearTrack(): (x: number, z: number, d: number) => boolean {
    const cells = new Map<string, [number, number][]>();
    const key = (i: number, j: number): string => `${i},${j}`;
    for (let i = 0; i < this.path.count; i += 2) {
      const x = this.path.px[i];
      const z = this.path.pz[i];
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

  private buildWater(osm: MarinaOsm): THREE.Mesh {
    void osm;
    const geo = new THREE.PlaneGeometry(9000, 9000);
    geo.rotateX(-Math.PI / 2);
    let mesh: THREE.Mesh;
    if (this.opts.quality === 'high') {
      const normals = waterNormals();
      const water = new Water(geo, {
        textureWidth: 512,
        textureHeight: 512,
        waterNormals: normals,
        sunDirection: new THREE.Vector3(-0.3, 0.6, 0.4).normalize(),
        sunColor: 0x3a3040,
        waterColor: 0x02070e,
        distortionScale: 0.9,
        fog: true,
        alpha: 1,
      });
      water.material.uniforms.size.value = 9;
      mesh = water;
      this.disposables.push(normals);
    } else {
      // Plain dark glass-like water: it takes the city's glow from the environment map.
      const mat = new THREE.MeshStandardMaterial({ color: '#02070E', roughness: 0.12, metalness: 0.65 });
      mesh = new THREE.Mesh(geo, mat);
      this.disposables.push(mat);
    }
    mesh.position.y = WATER_Y;
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.disposables.push(geo);
    return mesh;
  }

  // ------------------------------------------------------------------------------------------------ skyline

  /** The OSM footprints raised to their real heights, merged per 450 m cell and facade, plus aviation lights and LED crowns. */
  private buildTowers(data: MarinaData): void {
    const ex = (this.def.raw.buildings as { exclusion?: Exclusion[] } | undefined)?.exclusion ?? [];
    const towers = planTowers(data.osm.buildings, ex);
    const mats: THREE.MeshStandardMaterial[] = FACADE_TEXTURES.map((file, k) => {
      const t = this.tex(file);
      t.repeat.set(1 / FACADE_TILE_M, 1 / FACADE_TILE_M);
      const m = new THREE.MeshStandardMaterial({
        map: t,
        emissiveMap: t,
        emissive: '#FFFFFF',
        emissiveIntensity: FACADE_GLOW[k],
        color: '#58606C',
        roughness: 0.35,
        metalness: 0.4,
      });
      this.floodify(m, 0.6);
      return m;
    });
    const heritage = new THREE.MeshStandardMaterial({
      color: '#D8CDB4',
      roughness: 0.8,
      emissive: '#FFCB8A',
      emissiveIntensity: 0.06,
    });
    this.floodify(heritage, 1);
    const roof = new THREE.MeshStandardMaterial({ color: '#2A2E34', roughness: 0.8 });
    this.floodify(roof, 0.5);
    const bins = new CellBins();
    const aviation: [number, number, number][] = [];
    const crowns: { poly: Pt[]; top: number; colour: string }[] = [];
    for (const t of towers) {
      const g = this.extrude(t);
      if (!g) continue;
      const [cx, cn] = t.poly[0];
      bins.add(cx, -cn, t.facade + (t.top > TALL_M ? 10 : 0), g);
      if (t.aviation) for (const [x, n] of aviationPoints(t)) aviation.push([x, GROUND_Y + t.top + 1, -n]);
      if (t.crown > 0 && this.opts.quality !== 'low')
        crowns.push({ poly: t.poly, top: t.top, colour: CROWN_COLOURS[t.crown - 1] });
    }
    for (const { key, geo } of bins.merged()) {
      // Group 0 = walls (facade material), group 1 = roof caps.
      const facade = key % 10;
      const mesh = new THREE.Mesh(geo, [facade === 4 ? heritage : mats[facade], roof]);
      mesh.receiveShadow = false;
      this.group.add(mesh);
      this.disposables.push(geo);
      if (key < 10) {
        geo.computeBoundingSphere();
        const bs = geo.boundingSphere;
        if (bs) this.lowRise.push({ mesh, x: bs.center.x, z: bs.center.z, r: bs.radius });
      }
    }
    this.disposables.push(...mats, heritage, roof);

    if (aviation.length > 0) {
      const geo = new THREE.SphereGeometry(0.7, 6, 4);
      const mat = new THREE.MeshBasicMaterial({ color: hex('#FF1A2A', 4) });
      const im = new THREE.InstancedMesh(geo, mat, aviation.length);
      const m = new THREE.Matrix4();
      aviation.forEach(([x, y, z], i) => im.setMatrixAt(i, m.makeTranslation(x, y, z)));
      im.frustumCulled = false;
      this.group.add(im);
      this.disposables.push(geo, mat, im);
    }
    if (crowns.length > 0) this.buildCrowns(crowns);
  }

  /** One extruded tower: walls UV'd in metres (u along the wall, v up), roof caps in group 1. */
  private extrude(t: Tower): THREE.BufferGeometry | null {
    let g: THREE.BufferGeometry;
    try {
      g = new THREE.ExtrudeGeometry(new THREE.Shape(t.poly.map(([x, n]) => new THREE.Vector2(x, n))), {
        depth: t.top - t.base,
        bevelEnabled: false,
      });
    } catch {
      return null;
    }
    g.rotateX(-Math.PI / 2);
    g.translate(0, GROUND_Y + t.base, 0);
    g.computeVertexNormals();
    const p = g.attributes.position;
    const uv = g.attributes.uv;
    const nn = g.attributes.normal;
    const uo = (Math.abs(Math.round(t.poly[0][0])) % 12) * 6;
    for (let i = 0; i < p.count; i++) {
      if (Math.abs(nn.getY(i)) > 0.5) continue;
      const ax = Math.abs(nn.getX(i));
      const az = Math.abs(nn.getZ(i));
      uv.setXY(i, (ax > az ? p.getZ(i) : p.getX(i)) + uo, p.getY(i) - GROUND_Y);
    }
    // Split the triangles: walls first, then the roof caps (faces that look up).
    const idx = g.index ? Array.from(g.index.array) : Array.from({ length: p.count }, (_, i) => i);
    const walls: number[] = [];
    const caps: number[] = [];
    for (let k = 0; k < idx.length; k += 3)
      (Math.abs(nn.getY(idx[k])) > 0.5 ? caps : walls).push(idx[k], idx[k + 1], idx[k + 2]);
    g.setIndex([...walls, ...caps]);
    g.clearGroups();
    g.addGroup(0, walls.length, 0);
    g.addGroup(walls.length, caps.length, 1);
    return g;
  }

  private buildCrowns(crowns: { poly: Pt[]; top: number; colour: string }[]): void {
    const byColour = new Map<string, number[]>();
    for (const c of crowns) {
      const pos = byColour.get(c.colour) ?? [];
      const y0 = GROUND_Y + c.top - 1.2;
      const y1 = GROUND_Y + c.top + 0.3;
      for (let i = 0; i < c.poly.length - 1; i++) {
        const [xa, na] = c.poly[i];
        const [xb, nb] = c.poly[i + 1];
        pos.push(xa, y0, -na, xb, y0, -nb, xa, y1, -na, xb, y0, -nb, xb, y1, -nb, xa, y1, -na);
      }
      byColour.set(c.colour, pos);
    }
    for (const [colour, pos] of byColour) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      const mat = new THREE.MeshBasicMaterial({ color: hex(colour, 2.2), side: THREE.DoubleSide });
      const mesh = new THREE.Mesh(g, mat);
      mesh.frustumCulled = false;
      this.group.add(mesh);
      this.disposables.push(g, mat);
    }
  }

  /** Light-show beams from the sky deck of the three-tower hotel. */
  private buildBeams(): void {
    if (this.opts.quality === 'low') return;
    const mat = new THREE.MeshBasicMaterial({
      color: '#9FE8FF',
      transparent: true,
      opacity: 0.09,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const hotel = (this.def.raw.landmarks as { key: string; position: [number, number, number] }[] | undefined)?.find(
      (l) => l.key === 'hotel3',
    );
    const top = hotel ? new THREE.Vector3(hotel.position[0], GROUND_Y + 200, hotel.position[2]) : null;
    if (!top) return;
    for (let k = 0; k < 7; k++) {
      const g = new THREE.CylinderGeometry(0.4, 9, 1400, 12, 1, true);
      g.translate(0, 700, 0);
      const m = new THREE.Mesh(g, mat);
      m.position.copy(top);
      m.rotation.z = -0.6 + k * 0.2;
      m.rotation.x = 0.35 - k * 0.05;
      m.frustumCulled = false;
      this.beams.add(m);
      this.disposables.push(g);
    }
    this.group.add(this.beams);
    this.disposables.push(mat);
  }

  // ------------------------------------------------------------------------------------------------ paint and kerbs

  private strip(range: (i: number, t: number) => [number, number] | null, lift: number): THREE.BufferGeometry {
    const { path } = this;
    const n = path.count;
    const pos: number[] = [];
    const idx: number[] = [];
    let prev = -1;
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
      pos.push(
        path.px[i] + lx * lat[0],
        y,
        path.pz[i] + lz * lat[0],
        path.px[i] + lx * lat[1],
        y,
        path.pz[i] + lz * lat[1],
      );
      if (prev >= 0) idx.push(prev * 2, prev * 2 + 1, k * 2, prev * 2 + 1, k * 2 + 1, k * 2);
      prev = k;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return geo;
  }

  /** White edge lines, the rubbered racing line, the chequered band and the grid boxes. */
  private buildPaint(): void {
    const { edgeLine } = PAINT;
    const half = (t: number): number => roadWidthAt(this.def, t) / 2;
    const right = this.strip(
      (_i, t) => [half(t) - edgeLine.insetM - edgeLine.widthM, half(t) - edgeLine.insetM],
      0.012,
    );
    const left = this.strip(
      (_i, t) => [-(half(t) - edgeLine.insetM), -(half(t) - edgeLine.insetM - edgeLine.widthM)],
      0.012,
    );
    const line = this.strip((_i, t) => {
      const mid = racingLineOffset(this.path, t * this.path.lengthM);
      return [mid - 1.1, mid + 1.1];
    }, 0.008);
    const white = new THREE.MeshStandardMaterial({
      color: '#EDEDE6',
      roughness: 0.55,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.floodify(white, 3);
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
    for (const [geo, mat, name] of [
      [right, white, 'edge_right'],
      [left, white, 'edge_left'],
      [line, rubber, 'racing_line'],
    ] as const) {
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = name;
      mesh.renderOrder = 1;
      this.group.add(mesh);
      this.disposables.push(geo);
    }
    this.disposables.push(white, rubber);

    const atlas = this.tex('textures/spa_markings.png', false);
    const pos: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    const quad = (
      t: number,
      lat: number,
      w: number,
      l: number,
      u0: number,
      v0: number,
      u1: number,
      v1: number,
    ): void => {
      const f = frameAt(this.path, ((t % 1) + 1) % 1);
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
    const len = this.path.lengthM;
    const t0 = this.startT();
    quad(t0, 0, roadWidthAt(this.def, t0), PAINT.chequerM, 0.25, 0.25, 0.5, 0.75);
    for (const [lat, behind] of this.def.startLine.grid) {
      quad(t0 + behind / len, lat, PAINT.gridBoxes.widthM, PAINT.gridBoxes.lengthM, 0.02, 0.25, 0.23, 0.75);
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
    this.floodify(mat, 3);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'start_markings';
    mesh.renderOrder = 2;
    this.group.add(mesh);
    this.disposables.push(geo, mat);
  }

  /** The red-white kerbs from the track JSON (`road.kerbs.segments`: `t` of each 4 m piece, `side` +1 = right of travel). */
  private buildKerbs(): void {
    const kerbs = (this.def.raw.road as { kerbs?: { widthM: number; segments: { t: number; side: number }[] } }).kerbs;
    if (!kerbs || kerbs.segments.length === 0) return;
    const len = this.path.lengthM;
    const pos: number[] = [];
    const uv: number[] = [];
    const idx: number[] = [];
    const halfT = 2.1 / len;
    for (const seg of kerbs.segments) {
      const t0 = seg.t - halfT;
      const t1 = seg.t + halfT;
      const f0 = frameAt(this.path, ((t0 % 1) + 1) % 1);
      const f1 = frameAt(this.path, ((t1 % 1) + 1) % 1);
      const w0 = roadWidthAt(this.def, t0) / 2;
      const w1 = roadWidthAt(this.def, t1) / 2;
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
    const tex = this.tex('textures/spa_kerb.png');
    const mat = new THREE.MeshStandardMaterial({
      map: tex,
      roughness: 0.55,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.floodify(mat, 3);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'kerbs';
    mesh.renderOrder = 1;
    this.group.add(mesh);
    this.disposables.push(geo, mat);
  }

  // ------------------------------------------------------------------------------------------------ placed props

  private buildPlaced(placements: SuzukaPlacements): void {
    const byModel = planPlacements(
      placements,
      () => GROUND_Y,
      (t) => frameAt(this.path, (((t - this.shift) % 1) + 1) % 1).y,
    );
    byModel.delete(GANTRY);
    for (const [model, items] of byModel) {
      const base = marinaWindowFor(model);
      const cfg: WindowCfg = { ...base, cap: Math.min(items.length, base.cap) };
      const pool = new InstancePool(this.group, this.assets, model, cfg.cap, false);
      for (const m of pool.meshes) m.visible = false;
      this.windows.push({ grid: new ItemGrid(items), cfg, pool });
    }
  }

  /** Per-frame: sky and ring follow the camera, the drawn props are re-picked, the nearest masts get spotlights. */
  update(dt: number): void {
    const cam = this.opts.camera;
    this.time += dt;
    if (!this.patched) {
      // Cars, pickups and every prop exist by the first frame: give them the floodlight map too.
      this.patched = true;
      this.scene.traverse((o) => {
        if (!(o instanceof THREE.Mesh) || o.parent === this.beams) return;
        for (const m of Array.isArray(o.material) ? o.material : [o.material]) this.floodify(m, 0.8);
      });
      for (const m of this.opts.roadMaterials ?? []) {
        this.flooded.delete(m);
        this.floodify(m, 7);
      }
    }
    this.sky.position.copy(cam.position);
    this.skyline.position.set(cam.position.x, cam.position.y + 100, cam.position.z);
    cam.getWorldDirection(this.dir);
    const h = Math.hypot(this.dir.x, this.dir.z) || 1;
    const yaw = Math.atan2(this.dir.x, this.dir.z);
    if (this.time - this.lastSpotAt > 0.25) {
      this.lastSpotAt = this.time;
      this.updateSpots(cam.position.x + this.dir.x * 25, cam.position.z + this.dir.z * 25);
    }
    const last = this.lastView;
    if (last) {
      const moved = Math.hypot(cam.position.x - last.x, cam.position.z - last.z);
      const turned = Math.abs(Math.atan2(Math.sin(yaw - last.yaw), Math.cos(yaw - last.yaw)));
      if (moved < MOVE_M && turned < TURN_RAD) return;
    }
    this.lastView = { x: cam.position.x, z: cam.position.z, yaw };
    const view: View = { x: cam.position.x, z: cam.position.z, fx: this.dir.x / h, fz: this.dir.z / h };
    for (const b of this.lowRise)
      b.mesh.visible = Math.hypot(b.x - cam.position.x, b.z - cam.position.z) - b.r < LOW_RANGE_M;
    for (const w of this.windows) {
      const picked: Item[] = selectWindow(w.grid, view, w.cfg, this.scratch);
      w.pool.fill(picked);
      const show = picked.length > 0;
      for (const m of w.pool.meshes) m.visible = show;
    }
    // The bay water is a Water mesh on high: it animates itself.
    const t = this.water.material;
    if (t instanceof THREE.ShaderMaterial && t.uniforms.time) t.uniforms.time.value = this.time * 0.6;
  }

  dispose(): void {
    for (const w of this.windows) w.pool.dispose();
    this.windows.length = 0;
    this.scene.environment = null;
    this.scene.environmentIntensity = 1;
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.group.removeFromParent();
  }
}

function polyArea(p: readonly Pt[]): number {
  let a = 0;
  for (let i = 0; i < p.length; i++) {
    const q = p[(i + 1) % p.length];
    a += p[i][0] * q[1] - q[0] * p[i][1];
  }
  return Math.abs(a) / 2;
}

/** A tiling ripple normal map for the bay (summed sines: no texture file needed). */
function waterNormals(): THREE.Texture {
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
