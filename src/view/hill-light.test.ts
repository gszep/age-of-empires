import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { checksumState } from '../sim/checksum';
import { createGame } from '../sim/game';
import { worldToIso } from './iso';
import { ELEVATION_PIXELS, createGround } from './world';
import { HILL_LIGHT, directionalSlope, hillShade } from './hill-light';
import type { ContentAssets } from './assets';

/**
 * #417: directional hill light, quantified. The owner read Ysgramor's hills
 * as visually missing: the old slope term was ±0.07 per level-tile of facing
 * (measured 0.9482/0.8082 on the cone below, separation 0.14), too weak to
 * read against the base. #417 keeps the old flat/altitude base response
 * exactly -- `0.82 + level/maxElevation * 0.16`, 0.98 on a uniformly flat
 * board, 0.82 for flat lowland and the ground under open water on mixed
 * boards, the values #401's farm contrast and the water tile path were
 * calibrated against -- and strengthens only the signed term, to ±0.12 per
 * level-tile, with lit headroom to 1.15. The cone's face separation is 0.24.
 */

/** The symmetric cone #160's probe and world.test.ts both measure: one
 * level per tile up to the corner-centred summit at (8, 8); the highest tile
 * is 5.5, so that is the board's maxElevation. */
const coneState = () => {
  const state = createGame(160);
  state.width = state.height = 16;
  state.entities = [];
  state.terrain = new Array(256).fill(0);
  state.elevation = state.terrain.map((_, i) => Math.max(0,
    6 - Math.max(Math.abs(i % 16 + 0.5 - 8), Math.abs(Math.floor(i / 16) + 0.5 - 8))));
  return state;
};

/** A flat board of one terrain at a uniform level. */
const flatState = (size: number, level: number) => {
  const state = createGame(417);
  state.width = state.height = size;
  state.entities = [];
  state.terrain = new Array(size * size).fill(0);
  state.elevation = state.terrain.map(() => level);
  return state;
};

/** A board whose tile level is a function of its tile column. */
const rampState = (size: number, levelOf: (x: number) => number) => {
  const state = createGame(417);
  state.width = state.height = size;
  state.entities = [];
  state.terrain = new Array(size * size).fill(0);
  state.elevation = state.terrain.map((_, i) => levelOf(i % size));
  return state;
};

/**
 * The corner at tile position (x, y), as tile (x, y)'s own bucket group
 * presents it: every terrain-class bucket holds six vertices per tile in
 * row-major order, beginning with the tile's north corner, so the first
 * vertex of the tile's group is that corner. (A position search cannot
 * identify a corner on lifted ground: in this projection, corners one tile
 * up-screen at a lower level project to the same point.) The corner's drawn
 * level is read back off the geometry -- its lifted y minus the unlifted iso
 * y -- so the expected shades below are checked against the level the mesh
 * actually draws, not an assumed one.
 */
const cornerOf = (
  state: { width: number; height: number; terrain: number[] },
  mesh: THREE.Mesh, x: number, y: number,
): { shade: number; level: number } => {
  const id = state.terrain[y * state.width + x];
  let ordinal = 0;
  for (let ty = 0; ty <= y; ty++) {
    for (let tx = 0; tx < (ty === y ? x : state.width); tx++) {
      if (state.terrain[ty * state.width + tx] === id) ordinal++;
    }
  }
  const position = mesh.geometry.getAttribute('position');
  const color = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
  const index = ordinal * 6;
  // Pin the indexing: the group's first vertex is the north corner (x, y).
  const iso = worldToIso(x, y);
  expect(position.getX(index)).toBe(iso.x);
  const level = (position.getY(index) - iso.y) / ELEVATION_PIXELS;
  return { shade: color.getX(index), level };
};

const groundMesh = (ground: THREE.Group, name = 'terrain-ground') => {
  const mesh = ground.getObjectByName(name) as THREE.Mesh;
  expect(mesh, name).toBeDefined();
  return mesh;
};

describe('hillShade', () => {
  it('keeps the old neutral base at sea level and on uniformly flat boards', () => {
    // Mixed board, flat tile at level 0: the old sea-level base.
    expect(hillShade(0, 0)).toBe(HILL_LIGHT.base);
    expect(HILL_LIGHT.base).toBe(0.82);
    // Uniformly flat board at any level: the old full-altitude factor.
    expect(hillShade(0.16, 0)).toBeCloseTo(0.98, 12);
  });

  it('adds the signed relief symmetrically about that base', () => {
    expect(hillShade(0, 1)).toBeGreaterThan(HILL_LIGHT.base);
    expect(hillShade(0, -1)).toBeLessThan(HILL_LIGHT.base);
    expect(hillShade(0, 1) - hillShade(0, -1)).toBeCloseTo(2 * HILL_LIGHT.strength, 12);
    expect(HILL_LIGHT.strength).toBe(0.12);
  });

  it('clamps shadows at the retained floor and lit faces at the headroom ceiling', () => {
    expect(hillShade(0.16, -100)).toBe(HILL_LIGHT.floor);
    expect(hillShade(0.16, 100)).toBe(HILL_LIGHT.ceiling);
    // The previous model's floor, kept so no shadow is newly crushed.
    expect(HILL_LIGHT.floor).toBe(0.68);
  });
});

describe('directionalSlope', () => {
  it('measures the +dx - dy climb: +x and -y light, +y shades', () => {
    // +x is down-left and -y up-left: both project toward screen-left, so a
    // surface climbing along either faces screen-right and is lit. +y is the
    // mirror direction (down-right) and must shade.
    expect(directionalSlope((x, y) => x, 5, 5)).toBe(1);
    expect(directionalSlope((x, y) => -y, 5, 5)).toBe(1);
    expect(directionalSlope((x, y) => y, 5, 5)).toBe(-1);
  });

  it('leaves screen-up/down diagonal slopes and flat ground unlit', () => {
    // Climbing along (+1, +1) projects to pure screen-down: no facing.
    expect(directionalSlope((x, y) => x + y, 5, 5)).toBe(0);
    expect(directionalSlope(() => 3, 5, 5)).toBe(0);
  });
});

describe('createGround hill light', () => {
  it('lights both screen-right cone faces and shades both left ones, separation 0.24', () => {
    const state = coneState();
    const before = checksumState(state);
    const mesh = groundMesh(createGround(state));
    const corner = (x: number, y: number) => cornerOf(state, mesh, x, y);
    const lit = [corner(4, 8), corner(8, 12)];
    const shaded = [corner(8, 4), corner(12, 8)];
    // Old base at level 2 of the cone's 5.5 max, plus/minus the new term:
    // 0.82 + (2/5.5)*0.16 ± 0.12. The old ±0.07 term measured 0.9482/0.8082
    // here (separation 0.14), which fails the raised 0.18 probe criterion.
    for (const face of [...lit, ...shaded]) expect(face.level).toBeCloseTo(2, 6);
    for (const face of lit) expect(face.shade).toBeCloseTo(0.82 + (2 / 5.5) * 0.16 + 0.12, 6);
    for (const face of shaded) expect(face.shade).toBeCloseTo(0.82 + (2 / 5.5) * 0.16 - 0.12, 6);
    expect(lit[0].shade).toBeCloseTo(lit[1].shade, 6);
    expect(shaded[0].shade).toBeCloseTo(shaded[1].shade, 6);
    expect(lit[0].shade - shaded[0].shade).toBeGreaterThan(0.18);
    expect(lit[0].shade - shaded[0].shade).toBeCloseTo(2 * HILL_LIGHT.strength, 6);
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
    expect(checksumState(state)).toBe(before);
  });

  it('keeps the old flat-board factor and the old altitude response on plateaus', () => {
    // A uniformly flat board renders at 0.98 whatever its level.
    for (const level of [0, 3, 6]) {
      const mesh = groundMesh(createGround(flatState(8, level)));
      const colors = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
      expect(colors.count).toBeGreaterThan(0);
      for (let i = 0; i < colors.count; i++) expect(colors.getX(i)).toBeCloseTo(0.98, 6);
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    // On the mixed cone the old altitude response is preserved: the
    // sea-level rim stays at 0.82, the 5.5-level summit at 0.98, so the
    // full altitude range still spans exactly 0.16 (float32 attribute).
    const state = coneState();
    const cone = groundMesh(createGround(state));
    const rim = cornerOf(state, cone, 0, 0);
    const summit = cornerOf(state, cone, 8, 8);
    expect(rim.level).toBeCloseTo(0, 6);
    expect(rim.shade).toBeCloseTo(0.82, 6);
    expect(summit.level).toBeCloseTo(5.5, 6);
    expect(summit.shade).toBeCloseTo(0.98, 6);
    expect(summit.shade - rim.shade).toBeCloseTo(0.16, 6);
    cone.geometry.dispose();
    (cone.material as THREE.Material).dispose();
  });

  it('keeps flat regions at low, intermediate and max height at the old base, lighting only the ramps', () => {
    // Columns 0-3 at level 0, 4-7 at 2, 8-11 at 5: flat interiors keep the
    // old neutral base at each height; only the ramp corners move off it.
    const ascending = rampState(12, x => x < 4 ? 0 : x < 8 ? 2 : 5);
    const up = groundMesh(createGround(ascending));
    const low = cornerOf(ascending, up, 2, 6);
    const mid = cornerOf(ascending, up, 6, 6);
    const top = cornerOf(ascending, up, 10, 6);
    expect(low.level).toBeCloseTo(0, 6);
    expect(low.shade).toBeCloseTo(0.82, 6);
    expect(mid.level).toBeCloseTo(2, 6);
    expect(mid.shade).toBeCloseTo(0.82 + (2 / 5) * 0.16, 6);
    expect(top.level).toBeCloseTo(5, 6);
    expect(top.shade).toBeCloseTo(0.82 + (5 / 5) * 0.16, 6);
    // One level-tile of facing on the first ramp, one and a half on the
    // second: base plus signed relief, no clamp.
    const upFirstRamp = cornerOf(ascending, up, 4, 6);
    const upSecondRamp = cornerOf(ascending, up, 8, 6);
    expect(upFirstRamp.level).toBeCloseTo(1, 6);
    expect(upFirstRamp.shade).toBeCloseTo(0.82 + (1 / 5) * 0.16 + 0.12, 6);
    expect(upSecondRamp.level).toBeCloseTo(3.5, 6);
    expect(upSecondRamp.shade).toBeCloseTo(0.82 + (3.5 / 5) * 0.16 + 1.5 * 0.12, 6);
    up.geometry.dispose();
    (up.material as THREE.Material).dispose();
    // The same steps descending shade mirror-symmetrically: equal-level ramp
    // corners differ only by the signed term, exactly 2 * strength per unit
    // of facing, in both directions.
    const descending = rampState(12, x => x < 4 ? 5 : x < 8 ? 2 : 0);
    const down = groundMesh(createGround(descending));
    const downMid = cornerOf(descending, down, 6, 6);
    expect(downMid.shade).toBeCloseTo(0.82 + (2 / 5) * 0.16, 6);
    const downSecondRamp = cornerOf(descending, down, 4, 6);
    const downFirstRamp = cornerOf(descending, down, 8, 6);
    expect(downSecondRamp.level).toBeCloseTo(3.5, 6);
    expect(downSecondRamp.shade).toBeCloseTo(0.82 + (3.5 / 5) * 0.16 - 1.5 * 0.12, 6);
    expect(downFirstRamp.level).toBeCloseTo(1, 6);
    expect(downFirstRamp.shade).toBeCloseTo(0.82 + (1 / 5) * 0.16 - 0.12, 6);
    expect(upSecondRamp.shade - downSecondRamp.shade).toBeCloseTo(2 * 1.5 * HILL_LIGHT.strength, 6);
    expect(upFirstRamp.shade - downFirstRamp.shade).toBeCloseTo(2 * HILL_LIGHT.strength, 6);
    down.geometry.dispose();
    (down.material as THREE.Material).dispose();
  });

  it('keeps the ground under open water at the old sea-level base on a mixed board', () => {
    // Water columns at level 0, flat land, then a four-level hill: the
    // open-water tile's ground is what the water material's tile path
    // (water.ts multiplies the tile texture by this attribute) modulates,
    // and it must keep the old flat sea-level shade.
    const state = rampState(12, x => x >= 8 ? 4 : 0);
    state.terrain = state.terrain.map((_, i) => (i % 12) < 4 ? 1 : 0);
    const ground = createGround(state);
    const water = groundMesh(ground, 'terrain-water');
    const land = groundMesh(ground, 'terrain-ground');
    const openWater = cornerOf(state, water, 1, 6);
    expect(openWater.level).toBeCloseTo(0, 6);
    expect(openWater.shade).toBeCloseTo(0.82, 6);
    const lowland = cornerOf(state, land, 6, 6);
    expect(lowland.level).toBeCloseTo(0, 6);
    expect(lowland.shade).toBeCloseTo(0.82, 6);
    // The hill's lit ramp corner: base at its level plus two level-tiles of
    // facing, still inside the headroom ceiling.
    const ramp = cornerOf(state, land, 8, 6);
    expect(ramp.level).toBeCloseTo(2, 6);
    expect(ramp.shade).toBeCloseTo(0.82 + (2 / 4) * 0.16 + 2 * 0.12, 6);
    for (const mesh of [water, land]) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
  });

  it('keeps extreme cliffs inside the floor and lit headroom, and a two-tile gap neutral', () => {
    // Five levels down over a two-tile gap and back up: rendered corner
    // gradients reach ±2.5 levels/tile at the gap's shoulders.
    const state = rampState(8, x => x < 3 ? 5 : x > 4 ? 5 : 0);
    const mesh = groundMesh(createGround(state));
    const downShoulder = cornerOf(state, mesh, 3, 4);
    const upShoulder = cornerOf(state, mesh, 5, 4);
    const gapCentre = cornerOf(state, mesh, 4, 4);
    expect(downShoulder.level).toBeCloseTo(2.5, 6);
    expect(downShoulder.shade).toBeCloseTo(HILL_LIGHT.floor, 6);
    expect(upShoulder.level).toBeCloseTo(2.5, 6);
    expect(upShoulder.shade).toBeCloseTo(HILL_LIGHT.ceiling, 6);
    // The centre of the gap sees both shoulders at equal height.
    expect(gapCentre.level).toBeCloseTo(0, 6);
    expect(gapCentre.shade).toBeCloseTo(0.82, 6);
    const colors = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
    for (let i = 0; i < colors.count; i++) {
      expect(colors.getX(i)).toBeGreaterThanOrEqual(HILL_LIGHT.floor);
      expect(colors.getX(i)).toBeLessThanOrEqual(HILL_LIGHT.ceiling);
    }
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('keeps every cone shade inside the clamps, rim flat at the old sea-level base', () => {
    const state = coneState();
    const mesh = groundMesh(createGround(state));
    const colors = mesh.geometry.getAttribute('color') as THREE.BufferAttribute;
    for (let i = 0; i < colors.count; i++) {
      expect(colors.getX(i)).toBeGreaterThanOrEqual(HILL_LIGHT.floor);
      expect(colors.getX(i)).toBeLessThanOrEqual(HILL_LIGHT.ceiling);
    }
    for (const [x, y] of [[0, 0], [15, 0], [0, 15], [15, 15]] as const) {
      const rim = cornerOf(state, mesh, x, y);
      expect(rim.level).toBeCloseTo(0, 6);
      expect(rim.shade).toBeCloseTo(0.82, 6);
    }
    mesh.geometry.dispose();
    (mesh.material as THREE.Material).dispose();
  });

  it('plugs the shade into real base materials through vertex colors, textured or not', () => {
    const texture = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4);
    texture.needsUpdate = true;
    const slot = {
      name: 'Grass', terrainId: 0, texture: 'Grass', image: 'hill-light.png',
      dimensions: [6, 6] as [number, number], blendPriority: 111, blendType: 0,
      minimapColor: [160, 159, 158] as [number, number, number],
    };
    const assets = {
      entities: {}, terrain: { ground: slot },
      textures: new Map([['hill-light.png', texture]]), playerRamps: new Map(),
    } as unknown as ContentAssets;
    const texturedState = coneState();
    const texturedMesh = groundMesh(createGround(texturedState, assets));
    const texturedMaterial = texturedMesh.material as THREE.MeshBasicMaterial;
    expect(texturedMaterial.vertexColors).toBe(true);
    expect(texturedMaterial.map).toBe(texture);
    const texturedFace = cornerOf(texturedState, texturedMesh, 4, 8);
    expect(texturedFace.shade).toBeCloseTo(0.82 + (2 / 5.5) * 0.16 + 0.12, 6);
    texturedMesh.geometry.dispose();
    texturedMaterial.dispose();
    // The fallback base multiplies the same attribute into its flat colour.
    const fallbackState = coneState();
    const fallbackMesh = groundMesh(createGround(fallbackState));
    expect((fallbackMesh.material as THREE.MeshBasicMaterial).vertexColors).toBe(true);
    expect(cornerOf(fallbackState, fallbackMesh, 4, 8).shade).toBeCloseTo(0.82 + (2 / 5.5) * 0.16 + 0.12, 6);
    fallbackMesh.geometry.dispose();
    (fallbackMesh.material as THREE.Material).dispose();
    texture.dispose();
  });
});
