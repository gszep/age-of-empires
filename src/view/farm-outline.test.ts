import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import type { GameState, Point } from '../sim/types';
import { worldToIso } from './iso';
import {
  ELEVATION_PIXELS, SELECTION_OUTLINE_WIDTH, createFootprint, createSelectionOutline,
  elevatedWorldToIso, resolveSelectionMarker, updateFootprint, updateSelectionOutline,
} from './world';

// Same six elevation blocks as the reported Ysgramor plots, without owned data.
const plots = [
  [21.5, 63.5, '000000000'], [18.5, 63.5, '100100100'],
  [18.5, 60.5, '000000100'], [15.5, 63.5, '012112111'],
  [15.5, 60.5, '000100111'], [24.5, 63.5, '000000000'],
] as const;
const half = { x: 1.5, y: 1.5 };

function terrain(): GameState {
  const state = createGame(350);
  state.width = 32;
  state.height = 68;
  state.terrain = Array(state.width * state.height).fill(0);
  state.elevation = Array(state.width * state.height).fill(0);
  for (const [x, y, heights] of plots) {
    for (let i = 0; i < 9; i++) {
      state.elevation[(y - 1.5 + Math.floor(i / 3)) * state.width + x - 1.5 + i % 3] = Number(heights[i]);
    }
  }
  return state;
}

// Independent corner heights, not the outline's projection/cache implementation.
function groundCorner(state: GameState, point: Point): Point {
  let height = 0, count = 0;
  for (const y of [point.y - 1, point.y]) for (const x of [point.x - 1, point.x]) {
    if (x < 0 || y < 0 || x >= state.width || y >= state.height) continue;
    height += state.elevation[y * state.width + x] ?? 0;
    count++;
  }
  const iso = worldToIso(point.x, point.y);
  return { x: iso.x, y: iso.y + (count ? height / count : 0) * ELEVATION_PIXELS };
}

function perimeter(position: Point): Point[] {
  const { x, y } = position;
  return [
    ...[0, 1, 2].map(i => ({ x: x - 1.5 + i, y: y - 1.5 })),
    ...[0, 1, 2].map(i => ({ x: x + 1.5, y: y - 1.5 + i })),
    ...[0, 1, 2].map(i => ({ x: x + 1.5 - i, y: y + 1.5 })),
    ...[0, 1, 2].map(i => ({ x: x - 1.5, y: y + 1.5 - i })),
  ];
}

function vertices(mesh: THREE.Mesh): THREE.Vector3[] {
  mesh.updateWorldMatrix(true, false);
  const attribute = mesh.geometry.getAttribute('position');
  return Array.from({ length: attribute.count }, (_, i) =>
    new THREE.Vector3().fromBufferAttribute(attribute, i).applyMatrix4(mesh.matrixWorld));
}

function expectBand(mesh: THREE.Mesh, expected: Point[]): void {
  const points = vertices(mesh);
  expect(points.length).toBe(expected.length * 6);
  const expectPoint = (actual: Point, want: Point) => {
    expect(Math.hypot(actual.x - want.x, actual.y - want.y)).toBeLessThan(0.001);
  };
  for (let edge = 0; edge < expected.length; edge++) {
    const a = expected[edge], b = expected[(edge + 1) % expected.length];
    const [outerA, outerB, innerB, repeatA, repeatB, innerA] = points.slice(edge * 6, edge * 6 + 6);
    expectPoint(outerA, a);
    expectPoint(outerB, b);
    expectPoint(repeatA, a);
    expectPoint(repeatB, innerB);
    // Signed inward distance checks width AND the winding side at both ends.
    const distance = (p: Point) =>
      ((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) / Math.hypot(b.x - a.x, b.y - a.y);
    expect(distance(innerA)).toBeCloseTo(SELECTION_OUTLINE_WIDTH, 3);
    expect(distance(innerB)).toBeCloseTo(SELECTION_OUTLINE_WIDTH, 3);
    for (const t of [0.25, 0.5, 0.75]) {
      const p = { x: innerA.x * (1 - t) + innerB.x * t, y: innerA.y * (1 - t) + innerB.y * t };
      expect(distance(p)).toBeCloseTo(SELECTION_OUTLINE_WIDTH, 3);
    }
    for (const p of points.slice(edge * 6, edge * 6 + 6)) {
      expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
      expect(p.z).toBe(0);
    }
    for (const [a, b, c] of [[outerA, outerB, innerB], [repeatA, repeatB, innerA]]) {
      expect((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)).toBeGreaterThan(0);
    }
  }
}

describe('farm selection outline on draped ground (#404)', () => {
  it.each(plots)('draws a constant-width band at every perimeter break of farm (%s, %s)', (x, y) => {
    const state = terrain();
    const before = [...state.elevation];
    const mesh = createSelectionOutline(0xf5f0dc);
    mesh.renderOrder = 950; // Production drawMarker's selection/flash layer.
    const marker = resolveSelectionMarker({ kind: 'farm', radius: 1.5 }, { shape: 'square', outline: [1.5, 1.5] });
    expect(marker).toEqual({ shape: 'square', half });
    const position = { x, y };
    updateSelectionOutline(mesh, marker.half, { state, position });
    expectBand(mesh, perimeter(position).map(p => groundCorner(state, p)));
    const geometry = mesh.geometry;
    const attribute = geometry.getAttribute('position') as THREE.BufferAttribute;
    const version = attribute.version;
    for (let frame = 0; frame < 4; frame++) {
      updateSelectionOutline(mesh, { ...half }, { state, position: { ...position } });
    }
    expect(mesh.geometry).toBe(geometry);
    expect(geometry.getAttribute('position')).toBe(attribute);
    expect(attribute.version).toBe(version);
    expect(mesh.renderOrder).toBe(950);
    const material = mesh.material as THREE.MeshBasicMaterial;
    expect(material.depthTest).toBe(false);
    expect(material.depthWrite).toBe(false);
    expect(material.side).toBe(THREE.DoubleSide);
    expect(material.color.getHex()).toBe(0xf5f0dc);
    expect(state.elevation).toEqual(before);
  });

  it('invalidates equal-half pooled outlines across flat/sloped positions, terrain edits and maps, then restores ordinary geometry', () => {
    const mesh = createSelectionOutline(0xffffff);
    const state = terrain();
    for (const index of [0, 1, 3, 4, 5, 3]) {
      const [x, y] = plots[index], position = { x, y };
      updateSelectionOutline(mesh, half, { state, position });
      expectBand(mesh, perimeter(position).map(p => groundCorner(state, p)));
    }
    const position = { x: 15.5, y: 63.5 };
    state.elevation[62 * state.width + 14] = 2;
    updateSelectionOutline(mesh, half, { state, position });
    expectBand(mesh, perimeter(position).map(p => groundCorner(state, p)));
    state.elevation = Array(state.width * state.height).fill(1);
    updateSelectionOutline(mesh, half, { state, position });
    expectBand(mesh, perimeter(position).map(p => groundCorner(state, p)));
    const other = terrain();
    other.width = 34; // Same origin and half, different map/stride/elevation.
    other.elevation = Array(other.width * other.height).fill(2);
    updateSelectionOutline(mesh, half, { state: other, position });
    expectBand(mesh, perimeter(position).map(p => groundCorner(other, p)));
    other.width = 32;
    other.height = 66; // Keep the whole plot within the resized map.
    updateSelectionOutline(mesh, half, { state: other, position });
    expectBand(mesh, perimeter(position).map(p => groundCorner(other, p)));
    updateSelectionOutline(mesh, half);
    const ordinary = createSelectionOutline(0xffffff);
    updateSelectionOutline(ordinary, half);
    expect(Array.from(mesh.geometry.getAttribute('position').array))
      .toEqual(Array.from(ordinary.geometry.getAttribute('position').array));
    // Non-farm caller still owns its elevated anchor.
    const iso = elevatedWorldToIso(state, position.x, position.y);
    mesh.position.set(iso.x, iso.y, 0);
    ordinary.position.copy(mesh.position);
    expect(vertices(mesh)).toEqual(vertices(ordinary));
    const attribute = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    const version = attribute.version;
    updateSelectionOutline(mesh, half);
    expect(attribute.version).toBe(version);
    updateSelectionOutline(mesh, half, { state, position });
    expectBand(mesh, perimeter(position).map(p => groundCorner(state, p)));
  });

  it('keeps flat elevated farms aligned with the legacy outline including its inner band', () => {
    const state = terrain();
    state.elevation.fill(4); // Local origin lies outside the elevated polygon.
    const position = { x: 18.5, y: 60.5 };
    const mesh = createSelectionOutline(0xffffff);
    updateSelectionOutline(mesh, half, { state, position });
    expectBand(mesh, perimeter(position).map(p => groundCorner(state, p)));
    const old = createSelectionOutline(0xffffff);
    updateSelectionOutline(old, half);
    const iso = elevatedWorldToIso(state, position.x, position.y);
    old.position.set(iso.x, iso.y, 0);
    const previous = vertices(old), current = vertices(mesh);
    for (let corner = 0; corner < 4; corner++) {
      for (const offset of [0, 5]) {
        expect(current[corner * 18 + offset].distanceTo(previous[corner * 6 + offset])).toBeLessThan(0.001);
      }
    }
  });

  it('follows tile-edge and diagonal breaks for fractional half-extents/positions', () => {
    const state = terrain(), mesh = createSelectionOutline(0xffffff);
    const position = { x: 15.25, y: 60.25 };
    updateSelectionOutline(mesh, half, { state, position });
    const expectedWorld = [
      ...[13.75, 14, 14.75, 15, 15.75, 16].map(x => ({ x, y: 58.75 })),
      ...[58.75, 59, 59.75, 60, 60.75, 61].map(y => ({ x: 16.75, y })),
      ...[16.75, 16, 15.75, 15, 14.75, 14].map(x => ({ x, y: 61.75 })),
      ...[61.75, 61, 60.75, 60, 59.75, 59].map(y => ({ x: 13.75, y })),
    ];
    expectBand(mesh, expectedWorld.map(p => elevatedWorldToIso(state, p.x, p.y)));
    const actual = vertices(mesh);
    for (let edge = 0; edge < expectedWorld.length; edge++) {
      const a = expectedWorld[edge], b = expectedWorld[(edge + 1) % expectedWorld.length];
      for (const t of [0.25, 0.5, 0.75]) {
        const ground = elevatedWorldToIso(state, a.x * (1 - t) + b.x * t, a.y * (1 - t) + b.y * t);
        const band = actual[edge * 6].clone().lerp(actual[edge * 6 + 1], t);
        expect(Math.hypot(band.x - ground.x, band.y - ground.y)).toBeLessThan(0.001);
      }
    }
  });

  it('refreshes bounds after pooling and keeps collinear/degenerate corners finite', () => {
    const state = terrain(), mesh = createSelectionOutline(0xffffff);
    const position = { x: 15.5, y: 60.5 };
    for (const extent of [half, { x: 0, y: 1.5 }, { x: 0, y: 0 }, { x: 2, y: 0.5 }, half]) {
      updateSelectionOutline(mesh, extent, { state, position });
      const attribute = mesh.geometry.getAttribute('position');
      const sphere = mesh.geometry.boundingSphere;
      expect(sphere).toBeTruthy();
      for (let i = 0; i < attribute.count; i++) {
        const p = new THREE.Vector3().fromBufferAttribute(attribute, i);
        expect(Number.isFinite(p.length())).toBe(true);
        expect(p.distanceTo(sphere!.center)).toBeLessThanOrEqual(sphere!.radius + 0.001);
      }
    }
    expectBand(mesh, perimeter(position).map(p => groundCorner(state, p)));
  });

  it('deduplicates sub-epsilon near-integer cuts so interpolated positions keep clean miters without sliver edges', () => {
    const state = terrain(), mesh = createSelectionOutline(0xffffff);
    for (const delta of [1e-9, -1e-9, 5e-7, -5e-7]) {
      const position = { x: 15.5 + delta, y: 63.5 - delta };
      updateSelectionOutline(mesh, half, { state, position });
      expectBand(mesh, perimeter(position).map(p => elevatedWorldToIso(state, p.x, p.y)));
    }
  });

  it('drapes placement footprints onto sloped farm ground and resets cleanly for flat buildings', () => {
    const state = terrain();
    const footprint = createFootprint(half);
    const position = { x: 15.5, y: 63.5 };
    updateFootprint(footprint, half, { state, position });
    const pts = vertices(footprint);
    expect(pts).toHaveLength(9 * 6);
    // Every triangle corner of the 3x3 draped footprint lands on the exact sloped terrain surface.
    const tileCorners = new Set<string>();
    for (let ty = 62; ty <= 65; ty++) {
      for (let tx = 14; tx <= 17; tx++) {
        const g = groundCorner(state, { x: tx, y: ty });
        tileCorners.add(`${g.x.toFixed(3)},${g.y.toFixed(3)}`);
      }
    }
    for (const p of pts) {
      expect(p.z).toBe(0);
      expect(tileCorners.has(`${p.x.toFixed(3)},${p.y.toFixed(3)}`)).toBe(true);
    }

    // Cache hit reuses exact buffer version on unchanged sloped state.
    const attr = footprint.geometry.getAttribute('position') as THREE.BufferAttribute;
    const ver = attr.version;
    updateFootprint(footprint, half, { state, position: { ...position } });
    expect((footprint.geometry.getAttribute('position') as THREE.BufferAttribute).version).toBe(ver);

    // Switching back to a non-farm building restores the 2-triangle flat footprint quad.
    updateFootprint(footprint, { x: 1, y: 1 });
    expect(footprint.geometry.getAttribute('position').count).toBe(6);
  });
});
