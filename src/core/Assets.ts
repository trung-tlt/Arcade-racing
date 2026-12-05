import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';

const BASE = '/assets/';

/**
 * One texture per distinct embedded image (and sampler): many GLBs carry byte-identical copies of the same image (Map 9's
 * twelve grandstands each embed the same crowd, banner and name-board atlases: ~250 MB of GPU memory as copies).
 * `users` counts the loaded models that use it, so releasing one map's models never frees a texture another still uses.
 */
type SharedTextures = Map<string, { tex: THREE.Texture; users: number }>;

/** A cheap, stable fingerprint of an image's bytes: its length, the first and last 4 KB, and every 61st byte. */
function fingerprint(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let h = 0x811c9dc5 ^ b.length;
  const mix = (v: number): void => {
    h = Math.imul(h ^ v, 0x01000193);
  };
  const edge = Math.min(4096, b.length);
  for (let i = 0; i < edge; i++) mix(b[i]);
  for (let i = edge; i < b.length - edge; i += 61) mix(b[i]);
  for (let i = Math.max(edge, b.length - edge); i < b.length; i++) mix(b[i]);
  return `${b.length}:${(h >>> 0).toString(16)}`;
}

/** Points every material of `gltf` at the shared copy of each embedded image; returns the shared textures it uses. */
async function shareTextures(gltf: GLTF, shared: SharedTextures): Promise<Set<THREE.Texture>> {
  const used = new Set<THREE.Texture>();
  const json = gltf.parser.json as {
    textures?: { source?: number }[];
    images?: { bufferView?: number }[];
  };
  const keyOf = new Map<THREE.Texture, string | null>();
  const key = async (t: THREE.Texture): Promise<string | null> => {
    if (keyOf.has(t)) return keyOf.get(t) ?? null;
    const ref = gltf.parser.associations.get(t);
    const src = ref?.textures !== undefined ? json.textures?.[ref.textures]?.source : undefined;
    const view = src !== undefined ? json.images?.[src]?.bufferView : undefined;
    let k: string | null = null;
    if (view !== undefined) {
      const bytes = (await gltf.parser.getDependency('bufferView', view)) as ArrayBuffer;
      k = `${fingerprint(bytes)}|${t.wrapS}|${t.wrapT}|${t.flipY}|${t.colorSpace}|${t.channel}`;
    }
    keyOf.set(t, k);
    return k;
  };
  const mats = new Set<THREE.Material>();
  gltf.scene.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    if (m) for (const x of Array.isArray(m) ? m : [m]) mats.add(x);
  });
  for (const mat of mats) {
    const rec = mat as unknown as Record<string, unknown>;
    for (const [prop, v] of Object.entries(rec)) {
      if (!(v instanceof THREE.Texture)) continue;
      const k = await key(v);
      if (!k) continue;
      let entry = shared.get(k);
      if (!entry) shared.set(k, (entry = { tex: v, users: 0 }));
      if (entry.tex !== v) {
        rec[prop] = entry.tex;
        mat.needsUpdate = true;
        if (![...mats].some((m2) => Object.values(m2).includes(v))) freeTexture(v);
      }
      if (!used.has(entry.tex)) {
        used.add(entry.tex);
        entry.users++;
      }
    }
  }
  return used;
}

export class Assets {
  /** The boot download: never released. */
  private readonly base: Set<string>;

  private constructor(
    private readonly models: Map<string, THREE.Group>,
    private readonly textures: Map<string, THREE.Texture>,
    private readonly shared: SharedTextures,
    /** The shared textures each loaded model uses. */
    private readonly modelTextures: Map<string, Set<THREE.Texture>>,
  ) {
    this.base = new Set([...models.keys(), ...textures.keys()]);
  }

  static async load(
    paths: { models: string[]; textures: string[] },
    onProgress: (fraction: number) => void,
  ): Promise<Assets> {
    const total = paths.models.length + paths.textures.length;
    let done = 0;
    const tick = (): void => onProgress(total === 0 ? 1 : ++done / total);
    const gltf = new GLTFLoader();
    const texLoader = new THREE.TextureLoader();
    const models = new Map<string, THREE.Group>();
    const textures = new Map<string, THREE.Texture>();
    const shared: SharedTextures = new Map();
    const modelTextures = new Map<string, Set<THREE.Texture>>();

    await Promise.all([
      ...paths.models.map(async (p) => {
        const g = await gltf.loadAsync(BASE + p);
        modelTextures.set(p, await shareTextures(g, shared));
        models.set(p, g.scene);
        tick();
      }),
      ...paths.textures.map(async (p) => {
        const t = await texLoader.loadAsync(BASE + p);
        t.colorSpace = THREE.SRGBColorSpace;
        textures.set(p, t);
        tick();
      }),
    ]);
    return new Assets(models, textures, shared, modelTextures);
  }

  /** Loads more files into this store (a map's own props, fetched when that map is chosen). Already-loaded paths are skipped. */
  async extend(
    paths: { models: string[]; textures: string[] },
    onProgress: (fraction: number) => void = () => undefined,
  ): Promise<void> {
    const models = paths.models.filter((p) => !this.models.has(p));
    const textures = paths.textures.filter((p) => !this.textures.has(p));
    const total = models.length + textures.length;
    let done = 0;
    const tick = (): void => onProgress(total === 0 ? 1 : ++done / total);
    const gltf = new GLTFLoader();
    const texLoader = new THREE.TextureLoader();
    await Promise.all([
      ...models.map(async (p) => {
        const g = await gltf.loadAsync(BASE + p);
        this.modelTextures.set(p, await shareTextures(g, this.shared));
        this.models.set(p, g.scene);
        tick();
      }),
      ...textures.map(async (p) => {
        const t = await texLoader.loadAsync(BASE + p);
        t.colorSpace = THREE.SRGBColorSpace;
        this.textures.set(p, t);
        tick();
      }),
    ]);
  }

  /**
   * Frees every file loaded by {@link extend} that `keep` does not list (the previous map's props), so switching maps
   * does not stack each map's models and decoded images in memory (an iPhone tab is killed at ~1.5 GB). Call it only
   * between races, when no scene uses them.
   */
  release(keep: { models: readonly string[]; textures: readonly string[] }): void {
    const kept = new Set([...keep.models, ...keep.textures]);
    for (const [p, t] of this.textures) {
      if (this.base.has(p) || kept.has(p)) continue;
      freeTexture(t);
      this.textures.delete(p);
    }
    const sharedTex = new Set([...this.shared.values()].map((e) => e.tex));
    for (const [p, m] of this.models) {
      if (this.base.has(p) || kept.has(p)) continue;
      m.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.geometry.dispose();
        for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          // Shared textures are freed below, once no loaded model uses them.
          for (const v of Object.values(mat)) if (v instanceof THREE.Texture && !sharedTex.has(v)) freeTexture(v);
          mat.dispose();
        }
      });
      for (const t of this.modelTextures.get(p) ?? []) {
        for (const [k, e] of this.shared) {
          if (e.tex !== t || --e.users > 0) continue;
          freeTexture(t);
          this.shared.delete(k);
        }
      }
      this.modelTextures.delete(p);
      this.models.delete(p);
    }
  }

  hasModel(path: string): boolean {
    return this.models.has(path);
  }

  /** Deep clone; geometry is shared, materials are cloned per call. */
  cloneModel(path: string): THREE.Group {
    const src = this.models.get(path);
    if (!src) throw new Error(`Model not loaded: ${path}`);
    const copy = src.clone(true) as THREE.Group;
    copy.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.material = Array.isArray(m.material) ? m.material.map((x) => x.clone()) : m.material.clone();
    });
    return copy;
  }

  texture(path: string): THREE.Texture {
    const t = this.textures.get(path);
    if (!t) throw new Error(`Texture not loaded: ${path}`);
    return t;
  }

  dispose(): void {
    for (const t of this.textures.values()) t.dispose();
    for (const e of this.shared.values()) e.tex.dispose();
    this.shared.clear();
    this.modelTextures.clear();
    for (const m of this.models.values()) {
      m.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.geometry.dispose();
        for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) mat.dispose();
      });
    }
    this.models.clear();
    this.textures.clear();
  }
}

/** Disposes the GPU copy and closes a decoded ImageBitmap at once (otherwise it lives until GC). */
function freeTexture(t: THREE.Texture): void {
  t.dispose();
  const img = t.image as { close?: () => void } | null;
  if (typeof ImageBitmap !== 'undefined' && img instanceof ImageBitmap) img.close();
}
