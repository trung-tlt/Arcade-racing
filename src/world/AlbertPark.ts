import type RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { Water } from 'three/examples/jsm/objects/Water.js';
import type { Assets } from '../core/Assets';
import { roadWidthAt, type TrackDef } from '../core/Data';
import {
  GROUND_Y,
  SKYLINE_M,
  WATER_Y,
  albertWindowFor,
  dayFacade,
  flightAt,
  inPitZone,
  placedYaw,
  runoffAt,
  turnRates,
  type Side,
} from './albertLayout';
import {
  CellBins,
  circuitKerbs,
  circuitPaint,
  nearTrackTest,
  polyArea,
  ribbon,
  waterNormals,
  type Built,
} from './circuitKit';
import { InstancePool, StaticBake } from './instancing';
import { planTowers, type OsmBuilding, type Pt, type Tower } from './marinaLayout';
import { StartGantry } from './MonteCarlo';
import { skyMaterial } from './skyDome';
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
const PLANE = 'models/props_albert/display_plane.glb';

interface OsmPoly {
  type?: string;
  sport?: string;
  p: Pt[];
  holes?: Pt[][];
}

/** The trimmed OpenStreetMap extract (`scripts/trim-osm.mjs`): x, n in metres, world z = -n. */
export interface AlbertOsm {
  roads: { type: string; w: number; p: Pt[]; bridge: boolean; tunnel: boolean }[];
  buildings: OsmBuilding[];
  parks: OsmPoly[];
  pitches: OsmPoly[];
  waterUnion: { outer: Pt[] }[];
}

export interface AlbertData {
  placements: SuzukaPlacements;
  osm: AlbertOsm;
}
let DATA: AlbertData | null = null;

/** The big data files are fetched the first time the map is raced (OSM extract 1.8 MB, placements 1.1 MB). */
export async function loadAlbertData(base = '/assets/tracks/'): Promise<AlbertData> {
  if (DATA) return DATA;
  const get = async <T>(name: string): Promise<T> => {
    const res = await fetch(`${base}${name}`);
    if (!res.ok) throw new Error(`Albert Park data not loaded: ${name} (${res.status})`);
    return (await res.json()) as T;
  };
  const [placements, osm] = await Promise.all([
    get<SuzukaPlacements>('albert_park_placements.json'),
    get<AlbertOsm>('albert_park_osm.json'),
  ]);
  DATA = { placements, osm };
  return DATA;
}

export function setAlbertData(d: AlbertData): void {
  DATA = d;
}

export function albertPlacements(): SuzukaPlacements {
  if (!DATA) throw new Error('Albert Park data not loaded: call loadAlbertData() first');
  return DATA.placements;
}

/** Every GLB the map draws (placements, the start gantry), relative to /assets/. */
export function albertModels(data: AlbertData): string[] {
  const out = new Set<string>([GANTRY]);
  for (const rows of Object.values(data.placements.groups)) for (const r of rows) out.add(r.model);
  return [...out];
}

/** Standalone textures (everything else is embedded in the GLBs). */
export const ALBERT_TEXTURES: string[] = [
  'textures/spa_road.png',
  'textures/spa_markings.png',
  'textures/spa_kerb.png',
  'textures/spa_gravel.png',
  'textures/spa_clouds.png',
  'textures/ap_grass.png',
  'textures/ap_bluestone.png',
  'textures/ap_win_glass.png',
  'textures/ap_win_resi.png',
];

/** Windows tile every 12 m on the extruded buildings. */
const FACADE_TILE_M = 12;
/** Low-rise buildings merge per 700 m cell (culled beyond `LOW_RANGE_M`); the far skyline per 1.5 km cell. */
const CELL_M = 700;
const SKYLINE_CELL_M = 1500;
/** Lawns, sports grounds and streets: flat and cheap to shade, so big cells and few draws. */
const FLAT_CELL_M = 1800;
/** Low-rise blocks are drawn within this distance (m); the skyline always. */
const LOW_RANGE_M = 1300;
const SKY_RADIUS = 2600;
/** The city centre is 3 to 4.6 km north across the lake: the camera must reach it. */
const FAR_M = 5200;
const MOVE_M = 12;
const TURN_RAD = (6 * Math.PI) / 180;
/** Air show: cruise speed (m/s) and the smoke puffs each plane leaves (one every `PUFF_SEC`). */
const FLY_MPS = 62;
const PUFF_SEC = 0.12;
const PUFFS = 70;
/** Static venue models baked per material into chunks (everything else is instanced in a window round the camera). */
const BAKED =
  /stand_|pit_building|pit_wall|transporter|hospitality|main_stage|marquee|food_truck|paddock_tent|toilets|first_aid|info_booth|big_screen|tv_tower|corner_sign|distance_board|entry_gate|overpass|marshal_post|boatshed|ferris_wheel/;
const isBaked = (model: string): boolean => BAKED.test(model);
const BAKE_CELL_M = 600;
/** Venue chunks are drawn within this distance (m) of the camera (their centre). */
const VENUE_RANGE_M = 1000;
/** Venue groups kept at least this far (m) from the centre line. */
const OFF_ROAD_M = 11;
const OFF_ROAD_GROUPS = new Set([
  'gates',
  'amenities',
  'fanzone',
  'paddock',
  'hospitality',
  'trees',
  'crowd',
  'lake',
  'trams',
]);
/** Big corners get the long gravel traps (the pack's rule, by corner id). */
const BIG_CORNERS = /^T(1|3|6|9|11|13)\b/;

interface Windowed {
  grid: ItemGrid;
  cfg: WindowCfg;
  pool: InstancePool;
}

interface Plane {
  obj: THREE.Object3D;
  /** Offset in the formation: metres behind the leader and to its right, and up. */
  back: number;
  right: number;
  up: number;
}

/**
 * Albert Park Lake Circuit (Map 9): a bright parkland circuit round a lake. Flat grass at 5 m with the lake and the bay
 * cut out of it, bluestone edges, the park's lawns and sports grounds, OSM streets, ~7,000 extruded buildings (the city
 * skyline across the lake always drawn), grass verges and gravel traps beside the road, ~10,000 placed props drawn in a
 * window around the camera, and an air show over the pit straight. Everything the cars touch is the generic track.
 */
export class AlbertPark {
  readonly group = new THREE.Group();
  readonly gantry: StartGantry;
  private readonly disposables: { dispose(): void }[] = [];
  private readonly windows: Windowed[] = [];
  private readonly sky: THREE.Mesh;
  private readonly clouds: THREE.Mesh;
  private readonly lowRise: { mesh: THREE.Mesh; x: number; z: number; r: number }[] = [];
  private readonly venue: { group: THREE.Group; x: number; z: number }[] = [];
  private readonly bakes: StaticBake[] = [];
  private readonly planes: Plane[] = [];
  private readonly flight: { x: number; y: number; z: number; heading: number } | null;
  private readonly puffs: THREE.InstancedMesh | null = null;
  private readonly puffAge: Float32Array;
  private puffNext = 0;
  private puffClock = 0;
  private flown = 0;
  private readonly shift: number;
  private lastView: { x: number; z: number; yaw: number } | null = null;
  private time = 0;
  private readonly scratch: number[] = [];
  private readonly dir = new THREE.Vector3();
  private readonly m4 = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly v = new THREE.Vector3();
  private readonly s = new THREE.Vector3();
  private readonly water: THREE.Mesh;
  private envTarget: THREE.WebGLRenderTarget | null = null;
  /** World position of the air-show leader (audio plays the flypast as it passes). */
  readonly leader = new THREE.Vector3();

  constructor(
    private readonly scene: THREE.Scene,
    _R: Rapier,
    _world: RAPIER.World,
    private readonly assets: Assets,
    private readonly def: TrackDef,
    private readonly path: TrackPath,
    private readonly opts: { camera: THREE.Camera; quality: Quality; renderer?: THREE.WebGLRenderer },
  ) {
    if (!DATA) throw new Error('Albert Park data not loaded: call loadAlbertData() first');
    this.group.name = 'albert_park';
    this.shift = (def.raw.startShiftT as number | undefined) ?? 0;
    const cam = opts.camera as THREE.PerspectiveCamera;
    if (cam.isPerspectiveCamera) {
      cam.near = 0.3;
      cam.far = FAR_M;
      cam.updateProjectionMatrix();
    }
    this.sky = this.buildSky();
    this.clouds = this.buildClouds();
    this.buildGround(DATA.osm);
    this.water = this.buildWater();
    this.buildBuildings(DATA.osm);
    this.buildRunoff();
    this.buildPaint();
    this.buildPlaced(DATA.placements);
    this.flight = this.buildPlanes(DATA.placements);
    this.puffAge = new Float32Array(this.planes.length * PUFFS).fill(-1);
    if (this.planes.length > 0) this.puffs = this.buildPuffs();
    this.gantry = new StartGantry(assets, path, this.group, 0, GANTRY);
    scene.add(this.group);
  }

  private tex(name: string, repeat = true): THREE.Texture {
    const t = this.assets.texture(name);
    if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = this.opts.quality === 'low' ? 2 : 8;
    t.needsUpdate = true;
    return t;
  }

  private add(b: Built | null): void {
    if (!b) return;
    for (const m of b.meshes) this.group.add(m);
    this.disposables.push(...b.disposables);
  }

  // ------------------------------------------------------------------------------------------------ sky

  /** The gradient dome, an environment map baked from it, and the horizon colour behind everything. */
  private buildSky(): THREE.Mesh {
    const day = this.def.daylight;
    const grad = day?.skyGradient ?? { zenith: '#1A4DB8', mid: '#6F9BD6', horizon: '#E0EAF2' };
    const sun = day ? new THREE.Vector3(-day.sun.dir[0], -day.sun.dir[1], -day.sun.dir[2]).normalize() : this.v;
    const mat = skyMaterial(grad, sun);
    const dome = new THREE.Mesh(new THREE.SphereGeometry(SKY_RADIUS, 32, 16), mat);
    dome.name = 'sky';
    dome.renderOrder = -1000;
    dome.frustumCulled = false;
    this.group.add(dome);
    this.disposables.push(dome.geometry, mat);
    this.scene.background = new THREE.Color(grad.horizon);
    const renderer = this.opts.renderer;
    if (renderer) {
      const pm = new THREE.PMREMGenerator(renderer);
      const envScene = new THREE.Scene();
      const env = new THREE.Mesh(new THREE.SphereGeometry(100, 32, 16), skyMaterial(grad, sun));
      envScene.add(env);
      this.envTarget = pm.fromScene(envScene);
      pm.dispose();
      env.geometry.dispose();
      (env.material as THREE.Material).dispose();
      this.scene.environment = this.envTarget.texture;
      this.scene.environmentIntensity = 0.6;
    }
    return dome;
  }

  /** A thin cloud layer high over the park (follows the camera). */
  private buildClouds(): THREE.Mesh {
    const t = this.tex('textures/spa_clouds.png');
    t.repeat.set(4, 4);
    const mat = new THREE.MeshBasicMaterial({
      map: t,
      transparent: true,
      opacity: 0.24,
      depthWrite: false,
      fog: false,
      side: THREE.DoubleSide,
    });
    const g = new THREE.PlaneGeometry(SKY_RADIUS * 3, SKY_RADIUS * 3);
    g.rotateX(Math.PI / 2);
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'clouds';
    mesh.renderOrder = -999;
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.disposables.push(g, mat);
    return mesh;
  }

  // ------------------------------------------------------------------------------------------------ ground and water

  private flatPoly(poly: OsmPoly, uvM: number): THREE.BufferGeometry | null {
    let g: THREE.BufferGeometry;
    try {
      const shape = new THREE.Shape(poly.p.map(([x, n]) => new THREE.Vector2(x, n)));
      for (const h of poly.holes ?? []) shape.holes.push(new THREE.Path(h.map(([x, n]) => new THREE.Vector2(x, n))));
      g = new THREE.ShapeGeometry(shape);
    } catch {
      return null;
    }
    g.rotateX(-Math.PI / 2);
    const u = g.attributes.uv;
    const pp = g.attributes.position;
    for (let i = 0; i < u.count; i++) u.setXY(i, pp.getX(i) / uvM, pp.getZ(i) / uvM);
    g.deleteAttribute('normal');
    g.computeVertexNormals();
    return g;
  }

  private buildGround(osm: AlbertOsm): void {
    const water = osm.waterUnion.filter((w) => polyArea(w.outer) >= 400);
    const ext = 9000;
    const outer = new THREE.Shape([
      new THREE.Vector2(-ext, -ext),
      new THREE.Vector2(ext, -ext),
      new THREE.Vector2(ext, ext),
      new THREE.Vector2(-ext, ext),
    ]);
    for (const w of water) outer.holes.push(new THREE.Path(w.outer.map(([x, n]) => new THREE.Vector2(x, n))));
    const g = new THREE.ShapeGeometry(outer);
    g.rotateX(-Math.PI / 2);
    const uv = g.attributes.uv;
    const pos = g.attributes.position;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, pos.getX(i) / 12, pos.getZ(i) / 12);
    const grass = this.tex('textures/ap_grass.png');
    const mat = new THREE.MeshStandardMaterial({ map: grass, color: '#9AAA88', roughness: 0.95 });
    const ground = new THREE.Mesh(g, mat);
    ground.name = 'ground';
    ground.position.y = GROUND_Y - 0.3;
    ground.receiveShadow = true;
    ground.frustumCulled = false;
    this.group.add(ground);
    this.disposables.push(g, mat);

    // Bluestone edges from the grass down into the lake and the bay.
    const qp: number[] = [];
    const qu: number[] = [];
    const qi: number[] = [];
    for (const w of water) {
      const ring = w.outer;
      for (let i = 0; i < ring.length; i++) {
        const [xa, na] = ring[i];
        const [xb, nb] = ring[(i + 1) % ring.length];
        const l = Math.hypot(xb - xa, nb - na);
        if (l < 0.2) continue;
        const b = qp.length / 3;
        qp.push(xa, GROUND_Y - 0.3, -na, xb, GROUND_Y - 0.3, -nb, xa, WATER_Y - 0.5, -na, xb, WATER_Y - 0.5, -nb);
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
      map: this.tex('textures/ap_bluestone.png'),
      roughness: 0.9,
      side: THREE.DoubleSide,
    });
    const quay = new THREE.Mesh(qg, qm);
    quay.name = 'lake_edge';
    quay.frustumCulled = false;
    this.group.add(quay);
    this.disposables.push(qg, qm);

    // Lawns, then sports grounds (a lighter, finer mown grass), merged per 900 m cell.
    const lawn = new THREE.MeshStandardMaterial({
      map: grass,
      color: '#A8B894',
      roughness: 0.95,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });
    const pitch = new THREE.MeshStandardMaterial({
      map: grass,
      color: '#B8C89C',
      roughness: 0.9,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.disposables.push(lawn, pitch);
    for (const [list, mat, uvM, y, name] of [
      [osm.parks, lawn, 14, GROUND_Y - 0.24, 'parks'],
      [osm.pitches, pitch, 8, GROUND_Y - 0.2, 'pitches'],
    ] as const) {
      const bins = new CellBins(FLAT_CELL_M);
      for (const pk of list) {
        if (pk.p.length < 3) continue;
        const pg = this.flatPoly(pk, uvM);
        if (pg) bins.add(pk.p[0][0], -pk.p[0][1], 0, pg);
      }
      for (const { geo } of bins.merged()) {
        const m = new THREE.Mesh(geo, mat);
        m.name = name;
        m.position.y = y;
        m.receiveShadow = true;
        this.group.add(m);
        this.disposables.push(geo);
      }
    }

    // The city's streets, draped on the ground (the circuit's own road is the generic track).
    const road = new THREE.MeshStandardMaterial({
      map: this.tex('textures/spa_road.png'),
      color: '#9A9A9C',
      roughness: 0.85,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -3,
      side: THREE.DoubleSide,
    });
    const rb = new CellBins(FLAT_CELL_M);
    const nearTrack = nearTrackTest(this.path);
    for (const r of osm.roads) {
      if (r.tunnel || r.bridge) continue;
      const rp: number[] = [];
      const ru: number[] = [];
      const ri: number[] = [];
      for (let i = 1; i < r.p.length; i++) {
        const [xa, na] = r.p[i - 1];
        const [xb, nb] = r.p[i];
        // The circuit runs on park roads: skip their OSM copy under the track.
        if (nearTrack(xa, -na, 14) && nearTrack(xb, -nb, 14)) continue;
        const l = Math.hypot(xb - xa, nb - na) || 1;
        const rx = ((nb - na) / l) * (r.w / 2);
        const rn = (-(xb - xa) / l) * (r.w / 2);
        const b = rp.length / 3;
        const y = GROUND_Y - 0.16;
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
      m.name = 'streets';
      m.receiveShadow = true;
      this.group.add(m);
      this.disposables.push(geo);
    }
    this.disposables.push(road);
  }

  /** The lake and the bay: reflective water on High, a glossy plane elsewhere (the reflection re-renders the scene). */
  private buildWater(): THREE.Mesh {
    const geo = new THREE.PlaneGeometry(14000, 14000);
    geo.rotateX(-Math.PI / 2);
    let mesh: THREE.Mesh;
    const day = this.def.daylight;
    if (this.opts.quality === 'high') {
      const normals = waterNormals();
      const water = new Water(geo, {
        textureWidth: 512,
        textureHeight: 512,
        waterNormals: normals,
        sunDirection: day
          ? new THREE.Vector3(-day.sun.dir[0], -day.sun.dir[1], -day.sun.dir[2]).normalize()
          : new THREE.Vector3(0, 1, 0),
        sunColor: 0xffffff,
        waterColor: 0x1d4a5c,
        distortionScale: 1.6,
        fog: true,
        alpha: 1,
      });
      water.material.uniforms.size.value = 6;
      mesh = water;
      this.disposables.push(normals);
    } else {
      const mat = new THREE.MeshStandardMaterial({ color: '#2C5B6C', roughness: 0.12, metalness: 0.35 });
      mesh = new THREE.Mesh(geo, mat);
      this.disposables.push(mat);
    }
    mesh.name = 'water';
    mesh.position.y = WATER_Y;
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.disposables.push(geo);
    return mesh;
  }

  // ------------------------------------------------------------------------------------------------ buildings

  /** The OSM footprints raised to their real heights: glass towers in the city, render and brick round the park. */
  private buildBuildings(osm: AlbertOsm): void {
    const towers = planTowers(osm.buildings, []);
    const glass = this.tex('textures/ap_win_glass.png');
    glass.repeat.set(1 / FACADE_TILE_M, 1 / FACADE_TILE_M);
    const resi = this.tex('textures/ap_win_resi.png');
    resi.repeat.set(1 / FACADE_TILE_M, 1 / FACADE_TILE_M);
    const walls = [
      new THREE.MeshStandardMaterial({ map: glass, color: '#D8E2EC', roughness: 0.15, metalness: 0.6 }),
      new THREE.MeshStandardMaterial({ map: glass, color: '#A8B8C8', roughness: 0.2, metalness: 0.5 }),
      new THREE.MeshStandardMaterial({ map: resi, color: '#F2E8DA', roughness: 0.85 }),
      new THREE.MeshStandardMaterial({ map: resi, color: '#C8A890', roughness: 0.9 }),
    ];
    const roofs = [
      new THREE.MeshStandardMaterial({ color: '#8A9098', roughness: 0.7, metalness: 0.3 }),
      new THREE.MeshStandardMaterial({ color: '#A85A40', roughness: 0.8 }),
      new THREE.MeshStandardMaterial({ color: '#5A6068', roughness: 0.8 }),
    ];
    const roofFor = [0, 0, 1, 2];
    const low = new CellBins(CELL_M);
    const tall = new CellBins(SKYLINE_CELL_M);
    towers.forEach((t, i) => {
      const g = extrude(t);
      if (!g) return;
      const facade = dayFacade(t, i);
      const [cx, cn] = t.poly[0];
      if (t.top > SKYLINE_M) tall.add(cx, -cn, facade + 10, g);
      else low.add(cx, -cn, facade, g);
    });
    for (const { key, geo } of [...low.merged(), ...tall.merged()]) {
      const facade = key % 10;
      const mesh = new THREE.Mesh(geo, [walls[facade], roofs[roofFor[facade]]]);
      mesh.name = key >= 10 ? 'skyline' : 'buildings';
      mesh.receiveShadow = true;
      this.group.add(mesh);
      this.disposables.push(geo);
      if (key < 10) {
        geo.computeBoundingSphere();
        const bs = geo.boundingSphere;
        if (bs) this.lowRise.push({ mesh, x: bs.center.x, z: bs.center.z, r: bs.radius });
      }
    }
    this.disposables.push(...walls, ...roofs);
  }

  // ------------------------------------------------------------------------------------------------ run-off and paint

  /**
   * Beside the road: a 6.4 m grass verge, or on the outside of a bend 4 m of asphalt then gravel to 14 m (26 m at the
   * big corners), and the pit lane apron on the pit side of the pit straight.
   */
  private buildRunoff(): void {
    const { path, def } = this;
    const n = path.count;
    const L = path.lengthM;
    const rates = turnRates(path.tx, path.tz, L);
    const corners = (def.raw.corners as { id: string; t: number }[] | undefined) ?? [];
    const big = corners.filter((c) => BIG_CORNERS.test(c.id)).map((c) => c.t);
    const pit = (def.raw.startLine as { pitLane?: { entryT: number; exitT: number; lateralM: number[] } }).pitLane;
    const pitSide: Side = 'right';
    const pitOut = pit ? Math.max(...pit.lateralM) : 0;
    const half = (t: number): number => roadWidthAt(def, t) / 2;
    const pitAt = (t: number): boolean => !!pit && inPitZone(t, pit.entryT, pit.exitT, L);
    const plan: { outside: boolean; gravelToM: number }[][] = (['left', 'right'] as Side[]).map((side) =>
      Array.from({ length: n }, (_, i) => runoffAt(i, side, rates, L, big)),
    );
    // Game lateral is + = the car's left; the right side is the negative span.
    const span = (side: Side, a: number, b: number, t: number): [number, number] =>
      side === 'left' ? [half(t) + a, half(t) + b] : [-(half(t) + b), -(half(t) + a)];
    const grassT = this.tex('textures/ap_grass.png');
    const roadT = this.tex('textures/spa_road.png');
    const gravelT = this.tex('textures/spa_gravel.png');
    const verge = new THREE.MeshStandardMaterial({ map: grassT, color: '#A8B894', roughness: 0.95 });
    const runoff = new THREE.MeshStandardMaterial({ map: roadT, color: '#D4D2CC', roughness: 0.85 });
    const gravel = new THREE.MeshStandardMaterial({ map: gravelT, color: '#E8D8BC', roughness: 0.96 });
    const apron = new THREE.MeshStandardMaterial({ map: roadT, color: '#B8B6B0', roughness: 0.7 });
    this.disposables.push(verge, runoff, gravel, apron);
    const sides: Side[] = ['left', 'right'];
    sides.forEach((side, k) => {
      const p = plan[k];
      const isPit = (t: number): boolean => side === pitSide && pitAt(t);
      const parts: [THREE.Material, (i: number, t: number) => [number, number] | null, number, number][] = [
        [verge, (i, t) => (!p[i].outside && !isPit(t) ? span(side, 0, 6.4, t) : null), -0.035, 1 / 6],
        [runoff, (i, t) => (p[i].outside && !isPit(t) ? span(side, 0, 5.4, t) : null), -0.02, 1 / 15],
        [gravel, (i, t) => (p[i].outside && !isPit(t) ? span(side, 5.4, p[i].gravelToM, t) : null), -0.03, 1 / 6],
        [apron, (_i, t) => (isPit(t) ? span(side, 0, pitOut, t) : null), -0.01, 1 / 15],
      ];
      for (const [mat, range, lift, vPerM] of parts) {
        const geo = ribbon(path, range, lift, vPerM);
        // u runs across 0..1: scale it to metres-ish so the texture is not stretched over a 14 m gravel trap.
        const uv = geo.getAttribute('uv');
        if (uv) for (let j = 0; j < uv.count; j++) uv.setX(j, uv.getX(j) * 2);
        const mesh = new THREE.Mesh(geo, mat);
        mesh.name = `runoff_${side}`;
        mesh.receiveShadow = true;
        this.group.add(mesh);
        this.disposables.push(geo);
      }
    });
  }

  private buildPaint(): void {
    this.add(circuitPaint(this.def, this.path, this.tex('textures/spa_markings.png', false), 0));
    this.add(circuitKerbs(this.def, this.path, this.tex('textures/spa_kerb.png')));
  }

  // ------------------------------------------------------------------------------------------------ placed props

  private buildPlaced(placements: SuzukaPlacements): void {
    // Venue props were placed against one stretch of the lap; a few land beside another. Keep them off the road.
    const near = nearTrackTest(this.path);
    const fixed: SuzukaPlacements = {
      groups: Object.fromEntries(
        Object.entries(placements.groups).map(([k, rows]) => [
          k,
          rows
            .filter((r) => !OFF_ROAD_GROUPS.has(k) || !near(r.x, r.z, OFF_ROAD_M))
            .map((r) => ({ ...r, rotY: placedYaw(r.model, r.rotY) })),
        ]),
      ),
    };
    const byModel = planPlacements(
      fixed,
      () => GROUND_Y,
      (t) => this.path.pointAt((((t - this.shift) % 1) + 1) % 1).y,
    );
    byModel.delete(GANTRY);
    byModel.delete(PLANE);
    // The venue's buildings never move: bake them per material into 600 m chunks (one draw per material per chunk).
    const chunks = new Map<string, { bake: StaticBake; x: number; z: number; n: number }>();
    for (const [model, items] of byModel) {
      if (!isBaked(model)) continue;
      for (const it of items) {
        const k = `${Math.floor(it.x / BAKE_CELL_M)},${Math.floor(it.z / BAKE_CELL_M)}`;
        let c = chunks.get(k);
        if (!c) chunks.set(k, (c = { bake: new StaticBake(this.assets), x: 0, z: 0, n: 0 }));
        c.bake.addAt(model, it.x, it.y, it.z, it.yaw, it.scale);
        c.x += it.x;
        c.z += it.z;
        c.n++;
      }
      byModel.delete(model);
    }
    for (const [k, c] of chunks) {
      const g = new THREE.Group();
      g.name = `venue_${k}`;
      c.bake.build(g, 'venue');
      for (const o of g.children) if (o instanceof THREE.Mesh) this.disposables.push(o.geometry);
      this.group.add(g);
      this.bakes.push(c.bake);
      this.venue.push({ group: g, x: c.x / c.n, z: c.z / c.n });
    }
    for (const [model, items] of byModel) {
      const base = albertWindowFor(model);
      const cfg: WindowCfg = { ...base, cap: Math.min(items.length, base.cap) };
      const pool = new InstancePool(this.group, this.assets, model, cfg.cap, false);
      for (const m of pool.meshes) m.visible = false;
      this.windows.push({ grid: new ItemGrid(items), cfg, pool });
    }
  }

  // ------------------------------------------------------------------------------------------------ air show

  /** The three display planes, in the formation the placements give, flying a loop over the park. */
  private buildPlanes(p: SuzukaPlacements): { x: number; y: number; z: number; heading: number } | null {
    const rows = p.groups.air ?? [];
    if (rows.length === 0) return null;
    const lead = rows[0];
    const heading = lead.rotY;
    const fx = Math.sin(heading);
    const fz = Math.cos(heading);
    for (const r of rows) {
      const dx = r.x - lead.x;
      const dz = r.z - lead.z;
      const obj = this.assets.cloneModel(r.model);
      obj.name = 'display_plane';
      this.group.add(obj);
      this.planes.push({
        obj,
        back: -(dx * fx + dz * fz),
        // Right of travel is (-fz, fx).
        right: dx * -fz + dz * fx,
        up: (typeof r.y === 'number' ? r.y : GROUND_Y + 160) - (typeof lead.y === 'number' ? lead.y : GROUND_Y + 160),
      });
    }
    const y = typeof lead.y === 'number' ? lead.y : GROUND_Y + 160;
    return { x: lead.x, y, z: lead.z, heading };
  }

  /** Smoke: low-poly puffs left behind each plane, growing until they are reused. */
  private buildPuffs(): THREE.InstancedMesh {
    const g = new THREE.IcosahedronGeometry(1, 0);
    const mat = new THREE.MeshLambertMaterial({ color: '#FFFFFF', transparent: true, opacity: 0.6, depthWrite: false });
    const im = new THREE.InstancedMesh(g, mat, this.puffAge.length);
    im.name = 'smoke';
    im.frustumCulled = false;
    im.count = this.puffAge.length;
    this.m4.makeScale(0, 0, 0);
    for (let i = 0; i < im.count; i++) im.setMatrixAt(i, this.m4);
    this.group.add(im);
    this.disposables.push(g, mat, im);
    return im;
  }

  private updatePlanes(dt: number): void {
    const f = this.flight;
    if (!f || this.planes.length === 0) return;
    this.flown += FLY_MPS * dt;
    const lead = flightAt(this.flown, f, f.heading);
    this.leader.set(lead.x, lead.y, lead.z);
    const sx = Math.sin(lead.yaw);
    const sz = Math.cos(lead.yaw);
    for (const p of this.planes) {
      const x = lead.x - sx * p.back + -sz * p.right;
      const z = lead.z - sz * p.back + sx * p.right;
      p.obj.position.set(x, lead.y + p.up, z);
      p.obj.rotation.set(0, lead.yaw, 0);
    }
    const im = this.puffs;
    if (!im) return;
    this.puffClock += dt;
    const emit = this.puffClock >= PUFF_SEC;
    if (emit) this.puffClock = 0;
    for (let i = 0; i < this.puffAge.length; i++) if (this.puffAge[i] >= 0) this.puffAge[i] += dt;
    if (emit) {
      for (const p of this.planes) {
        const k = this.puffNext;
        this.puffNext = (this.puffNext + 1) % this.puffAge.length;
        this.puffAge[k] = 0;
        // Tail position: 6 m behind the plane.
        this.v.copy(p.obj.position).addScaledVector(this.s.set(Math.sin(lead.yaw), 0, Math.cos(lead.yaw)), -6);
        im.setMatrixAt(k, this.m4.makeTranslation(this.v.x, this.v.y, this.v.z));
      }
    }
    for (let i = 0; i < this.puffAge.length; i++) {
      const age = this.puffAge[i];
      if (age < 0) continue;
      im.getMatrixAt(i, this.m4);
      this.v.setFromMatrixPosition(this.m4);
      const r = 1.2 + age * 0.55;
      im.setMatrixAt(i, this.m4.compose(this.v, this.q.identity(), this.s.set(r, r, r)));
    }
    im.instanceMatrix.needsUpdate = true;
  }

  /** Per-frame: sky and clouds follow the camera, the planes fly, the drawn props are re-picked. */
  update(dt: number): void {
    const cam = this.opts.camera;
    this.time += dt;
    this.sky.position.copy(cam.position);
    this.clouds.position.set(cam.position.x, 2200, cam.position.z);
    this.updatePlanes(dt);
    const w = this.water.material;
    if (w instanceof THREE.ShaderMaterial && w.uniforms.time) w.uniforms.time.value = this.time * 0.6;
    cam.getWorldDirection(this.dir);
    const h = Math.hypot(this.dir.x, this.dir.z) || 1;
    const yaw = Math.atan2(this.dir.x, this.dir.z);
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
    for (const v of this.venue)
      v.group.visible = Math.hypot(v.x - cam.position.x, v.z - cam.position.z) < VENUE_RANGE_M;
    for (const win of this.windows) {
      const picked: Item[] = selectWindow(win.grid, view, win.cfg, this.scratch);
      win.pool.fill(picked);
      const show = picked.length > 0;
      for (const m of win.pool.meshes) m.visible = show;
    }
  }

  dispose(): void {
    for (const b of this.bakes) b.dispose();
    for (const w of this.windows) w.pool.dispose();
    this.windows.length = 0;
    this.scene.environment = null;
    this.scene.environmentIntensity = 1;
    this.envTarget?.dispose();
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.group.removeFromParent();
  }
}

/** One extruded building: walls UV'd in metres (u along the wall, v up), roof caps in group 1. */
function extrude(t: Tower): THREE.BufferGeometry | null {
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
