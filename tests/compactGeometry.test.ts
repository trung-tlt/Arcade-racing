import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { compactGeometry } from '../src/vehicle/MergeMaterials';

/** One shared 6-vertex buffer; this part uses vertices 3..5 only (like one material of a glTF car body). */
function part(): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute(
    'position',
    new THREE.BufferAttribute(new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0, 5, 0, 0, 6, 0, 0, 5, 1, 0]), 3),
  );
  g.setAttribute(
    'uv',
    new THREE.BufferAttribute(new Uint16Array([0, 0, 1, 1, 2, 2, 300, 301, 400, 401, 500, 501]), 2, true),
  );
  g.setIndex([3, 4, 5, 5, 4, 3]);
  return g;
}

describe('compactGeometry', () => {
  it('keeps only the vertices the index uses, in order, with raw (normalised) values intact', () => {
    const out = compactGeometry(part());
    expect(out.getAttribute('position').count).toBe(3);
    expect(Array.from(out.getAttribute('position').array)).toEqual([5, 0, 0, 6, 0, 0, 5, 1, 0]);
    expect(Array.from(out.getAttribute('uv').array)).toEqual([300, 301, 400, 401, 500, 501]);
    expect(out.getAttribute('uv').normalized).toBe(true);
    expect(Array.from(out.index!.array)).toEqual([0, 1, 2, 2, 1, 0]);
  });

  it('draws the same triangles', () => {
    const src = part();
    const out = compactGeometry(src);
    const tri = (g: THREE.BufferGeometry, i: number): number[] => {
      const p = g.getAttribute('position');
      return [p.getX(g.index!.getX(i)), p.getY(g.index!.getX(i))];
    };
    for (let i = 0; i < 6; i++) expect(tri(out, i)).toEqual(tri(src, i));
  });

  it('copies a geometry that already uses every vertex', () => {
    const g = new THREE.BoxGeometry();
    const out = compactGeometry(g);
    expect(out).not.toBe(g);
    expect(out.getAttribute('position').count).toBe(g.getAttribute('position').count);
  });
});
