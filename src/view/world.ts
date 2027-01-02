import * as THREE from 'three/webgpu';
import { attribute, floor, fract, mix, smoothstep as smoothstepNode, texture as textureNode, uv, vec2 } from 'three/tsl';
import { TILE_W, TILE_H, worldToIso, isoToWorld } from './iso';
import { isOpenWater, TERRAIN_BEACH, TERRAIN_SHALLOWS } from '../sim/mapgen';
import { isShallows, isUnit } from '../sim/data';
import { maskU, nativeMaskLayout, nativeWindowAtlas, type BlendMasks, type ContentAssets, type ImportedEntity, type ImportedTerrain } from './assets';
import { directionalSlope, hillShade } from './hill-light';
import { createFoam } from './foam';
import { GROUND_FOG_ORDER } from './render-order';
import { createWaterMaterial, surfaceOpacity, waterPresetFor } from './water';
import { cornerElevation, ELEVATION_PIXELS, interpolatedElevationAt } from './terrain-elevation';
import type { Entity, GameState, ReadonlyGameState, PlayerId } from '../sim/types';
import { visibilityFor } from '../sim/army-teams';

export { elevationAt } from '../sim/elevation';
export { ELEVATION_PIXELS, interpolatedElevationAt } from './terrain-elevation';

/**
 * Ground plane in the dimetric projection. With imported content the DAT's
 * terrain texture is sampled in world-tile space, so one repeat spans the
 * authored `dimensions` tiles (10x10 for Grass) and the surface stays
 * continuous across tile edges. Without it, a two-tone diamond grid stands in.
 */
export function elevatedWorldToIso(state: ReadonlyGameState, x: number, y: number) {
  const iso = worldToIso(x, y);
  return { x: iso.x, y: iso.y + interpolatedElevationAt(state, x, y) * ELEVATION_PIXELS };
}

/** Exact inverse of the rendered N–S triangles. Along a screen ray x and y
 * increase together, parallel to that diagonal, so height is linear between
 * integer tile-edge crossings. Solve those segments, front to back, rather
 * than leaving the residual (or oscillation) of a fixed number of iterations.
 * Prefer actual ground to the clamped extension outside the board. */
export function elevatedIsoToWorld(state: ReadonlyGameState, sx: number, sy: number) {
  const base = isoToWorld(sx, sy);
  const point = (t: number) => ({ x: base.x + t, y: base.y + t });
  const lift = (t: number) => interpolatedElevationAt(state, base.x + t, base.y + t) * ELEVATION_PIXELS / TILE_H;
  const crossings = new Set<number>();
  for (let x = 0; x <= state.width; x++) crossings.add(x - base.x);
  for (let y = 0; y <= state.height; y++) crossings.add(y - base.y);
  const edges = [...crossings].sort((a, b) => b - a);
  let outside: number | undefined;
  const accept = (t: number) => {
    const p = point(t), epsilon = 1e-9;
    if (p.x >= -epsilon && p.y >= -epsilon && p.x <= state.width + epsilon && p.y <= state.height + epsilon) return p;
    outside ??= t;
    return undefined;
  };
  // Beyond either end both coordinates are clamped: height is constant.
  const front = lift(edges[0]);
  if (front >= edges[0]) {
    const hit = accept(front); if (hit) return hit;
  }
  let hi = edges[0], fhi = hi - lift(hi);
  for (const lo of edges.slice(1)) {
    const flo = lo - lift(lo);
    if (Math.abs(fhi) < 1e-12 || fhi * flo <= 0) {
      const t = Math.abs(fhi) < 1e-12 ? hi : lo - flo * (hi - lo) / (fhi - flo);
      const hit = accept(t); if (hit) return hit;
    }
    hi = lo; fhi = flo;
  }
  const back = lift(hi);
  if (back <= hi) {
    const hit = accept(back); if (hit) return hit;
  }
  return point(outside ?? back);
}

/** One mesh per terrain class, hence four draw calls regardless of board size.
 * Each consumes the owned DAT texture for its surveyed OS class. */
/**
 * Ground colours for a board with no imported art, and for any terrain the
 * import does not carry. The open fallback has no textures at all, so these
 * four are what it draws; a biome terrain nobody imported falls back to its
 * family's colour rather than vanishing.
 */
const FALLBACK_GROUND: Record<number, number> = {
  0: 0x6f8f4a, 10: 0x315f35, 1: 0x4f91bd, 4: 0x68a8c4, 24: 0xb18a58,
};
const FALLBACK_DEFAULT = 0x6f8f4a;
/** Mesh names for the four the open fallback draws, so a board without any
 * imported art still names its meshes what everything else calls them. */
const FALLBACK_KEYS: Record<number, string> = {
  0: 'ground', 10: 'forest', 1: 'water', 4: 'shallows', 24: 'road',
};

/**
 * Bilinear shoreline water coverage transition band (#431): maps the continuous
 * tile-grid wet coverage (`1` open water, `0.5` shallows, `0` dry land) into
 * water opacity over the sandy seabed. Cuts across protruding 0.25 diagonal
 * shore corners and fills 0.75 recessed notches while leaving open-water
 * interior (`1.0`) completely unchanged.
 */
export const SHORE_EDGE_INNER = 0.18;
export const SHORE_EDGE_OUTER = 0.72;
export const SHALLOWS_WETNESS = 0.5;

/** Mirrors the shoreline water material's `smoothstep` node for unit testing. */
export function shoreWaterAlpha(wet: number): number {
  return smoothstep(SHORE_EDGE_INNER, SHORE_EDGE_OUTER, wet);
}

/**
 * Complementary two-way land crossing weight (#431): when terrain `there`
 * draws over `here` at a shared tile edge (`shape = 1`), `there` takes
 * `landCrossingWeight(M_here, M_there)` while the reverse pass takes
 * `landCrossingWeight(M_there, M_here)`. Because the two sum identically to
 * `1` at every pixel, constant masks such as `beach_soft.png` (149/255) never
 * produce a straight tile-edge discontinuity against `grass.png` or `leaves.png`.
 */
export function landCrossingWeight(hereMask: number, thereMask: number): number {
  return Math.max(0, Math.min(1, 0.5 + 0.5 * (thereMask - hereMask)));
}

export function createGround(state: ReadonlyGameState, assets?: ContentAssets): THREE.Group {
  // One mesh per terrain the board actually carries, rather than per hardcoded
  // class. A biome dresses the ground in its own base, four blend terrains and
  // three forest variations, so the four-class list drew every one of them as
  // plain grass.
  const byId = new Map<number, { key: string; slot: ImportedTerrain }>();
  for (const [key, slot] of Object.entries(assets?.terrain ?? {})) byId.set(slot.terrainId, { key, slot });
  // When imported content does not ship a dedicated `Shallows` (id 4) slot,
  // synthesize a shallow-water visual from the shallow water tile so navigable
  // river fords render as translucent sandy water rather than flat fallback green.
  const waterEntry = byId.get(1);
  if (waterEntry && !byId.has(TERRAIN_SHALLOWS)) {
    byId.set(TERRAIN_SHALLOWS, {
      key: 'shallows',
      slot: {
        ...waterEntry.slot,
        terrainId: TERRAIN_SHALLOWS,
        name: 'Shallows',
        blendPriority: 155,
        blendType: 4,
        waterClass: 'walkable',
        overlayMask: null,
      },
    });
  }
  const present: number[] = [];
  const seen = new Set<number>();
  for (const id of state.terrain) {
    if (seen.has(id)) continue;
    seen.add(id);
    present.push(id);
  }
  // Deterministic order, so two runs build the same scene graph.
  present.sort((a, b) => a - b);
  const classes = present.map(id => ({
    id,
    key: byId.get(id)?.key ?? FALLBACK_KEYS[id] ?? String(id),
    fallback: FALLBACK_GROUND[id] ?? FALLBACK_DEFAULT,
  }));
  const index = new Map(classes.map((entry, i) => [entry.id, i]));
  const buckets = classes.map(() => ({
    positions: [] as number[], uvs: [] as number[], colors: [] as number[],
  }));
  const maxElevation = state.elevation?.reduce((highest, level) => Math.max(highest, level), 0) ?? 0;
  const shadeAt = (x: number, y: number): number => {
    const sample = (px: number, py: number) => cornerElevation(
      state, Math.max(0, Math.min(state.width, px)), Math.max(0, Math.min(state.height, py)),
    );
    // #417 strengthens only the directional term: the flat/altitude base is
    // exactly the old one, so flat lowland, farm crossings and the ground
    // under open water keep the brightness #401 and the water tile path were
    // calibrated against -- only a slope's facing moves a tile's shade. The
    // editor reference lights screen-right-facing slopes (#160), as does
    // minimapReliefShade: with +x down-left / +y down-right, use +dx - dy.
    // Strength remains an approximation, not DE's lightmap.
    const altitude = maxElevation ? sample(x, y) / maxElevation * 0.16 : 0.16;
    return hillShade(altitude, directionalSlope(sample, x, y));
  };
  // The water surface is added over each water tile at the preset's weight
  // for the tile's class (shallow along the rim, normal in the open sea),
  // averaged at a corner over the water tiles meeting there so the step
  // between two classes is a ramp across one tile.
  const isWaterOrShallows = (id: number): boolean => isOpenWater(id) || isShallows(id);
  const waterPreset = assets && waterPresetFor(state, assets);
  const weightOf = new Map<number, number>();
  if (waterPreset) {
    for (const { id } of classes) {
      if (isWaterOrShallows(id)) weightOf.set(id, surfaceOpacity(waterPreset, byId.get(id)?.slot.waterClass));
    }
  }
  const weightAt = (px: number, py: number): number => {
    let sum = 0;
    let wet = 0;
    for (const [tx, ty] of [[px - 1, py - 1], [px, py - 1], [px - 1, py], [px, py]]) {
      if (tx < 0 || ty < 0 || tx >= state.width || ty >= state.height) continue;
      const weight = weightOf.get(state.terrain[ty * state.width + tx]);
      if (weight === undefined) continue;
      sum += weight;
      wet++;
    }
    return wet ? sum / wet : 0;
  };
  // Fractional corner water weight for shore overlays: averages over ALL
  // in-bounds neighbour tiles so dry shore corners smoothly approach 0 while
  // open-water interior corners retain 100% of their class weight (#431).
  const shoreWeightAt = (px: number, py: number): number => {
    let sum = 0;
    let count = 0;
    for (const [tx, ty] of [[px - 1, py - 1], [px, py - 1], [px - 1, py], [px, py]]) {
      if (tx < 0 || ty < 0 || tx >= state.width || ty >= state.height) continue;
      count++;
      const tid = state.terrain[ty * state.width + tx];
      const weight = weightOf.get(tid);
      if (weight !== undefined) sum += isShallows(tid) ? weight * SHALLOWS_WETNESS : weight;
    }
    return count ? sum / count : 0;
  };
  // Continuous tile-grid wet-coverage field (`1` open water, `0.5` shallows,
  // `0` dry land) sampled bilinearly on both shoreline water tiles and shore
  // overlays so diagonal coastlines curve smoothly into sandy beaches without
  // sawtooth corners (#431).
  const beachSlot = byId.get(TERRAIN_BEACH)?.slot;
  const beachTexture = beachSlot && assets?.textures.get(beachSlot.image);
  const smoothShore = !!(waterPreset && beachSlot && beachTexture && present.some(isWaterOrShallows));
  let wetTexture: THREE.DataTexture | undefined;
  if (smoothShore) {
    const wetBytes = new Uint8Array(state.width * state.height * 2);
    for (let i = 0; i < state.terrain.length; i++) {
      const id = state.terrain[i];
      const value = isOpenWater(id) ? 255 : isShallows(id) ? Math.round(SHALLOWS_WETNESS * 255) : 0;
      wetBytes[i * 2] = value;
      wetBytes[i * 2 + 1] = value;
    }
    wetTexture = new THREE.DataTexture(wetBytes, state.width, state.height, THREE.RGFormat);
    wetTexture.colorSpace = THREE.NoColorSpace;
    wetTexture.wrapS = THREE.ClampToEdgeWrapping;
    wetTexture.wrapT = THREE.ClampToEdgeWrapping;
    wetTexture.magFilter = THREE.LinearFilter;
    wetTexture.minFilter = THREE.LinearFilter;
    wetTexture.generateMipmaps = false;
    wetTexture.unpackAlignment = 1;
    wetTexture.needsUpdate = true;
  }
  const weights = classes.map(() => [] as number[]);
  for (let y = 0; y < state.height; y++) {
    for (let x = 0; x < state.width; x++) {
      const terrain = state.terrain[y * state.width + x] ?? 0;
      const category = index.get(terrain) ?? 0;
      const slot = byId.get(classes[category].id)?.slot;
      const [spanX, spanY] = slot?.dimensions ?? [1, 1];
      const point = (px: number, py: number) => {
        const iso = worldToIso(px, py);
        iso.y += cornerElevation(state, px, py) * ELEVATION_PIXELS;
        return { iso, u: px / spanX, v: py / spanY, shade: shadeAt(px, py), weight: weightAt(px, py) };
      };
      const [north, west, south, east] = [
        point(x, y), point(x + 1, y), point(x + 1, y + 1), point(x, y + 1),
      ];
      const bucket = buckets[category];
      for (const [a, b, c] of [[north, west, south], [north, south, east]] as const) {
        for (const corner of [a, b, c]) {
          bucket.positions.push(corner.iso.x, corner.iso.y, 0);
          bucket.uvs.push(corner.u, corner.v);
          bucket.colors.push(corner.shade, corner.shade, corner.shade);
          weights[category].push(corner.weight);
        }
      }
    }
  }
  // Terrain-to-terrain edges, the reference's own way (see `blendInfluences`
  // and `blendMasksFor`): every tile looks at its eight neighbours, and each
  // higher-priority terrain among them is drawn over the tile through the one
  // mask that fits the whole configuration -- an edge, a corner, two edges,
  // three, or all four -- rather than one mask per edge composited. Higher
  // priorities are drawn last, so the dominant terrain advances over the
  // rest, and the mode (the family of mask shapes) is looked up from the two
  // terrains' blend types, so water on sand and grass on dirt each get their
  // own edge.
  const blends = assets?.blends;
  const priority = (id: number): number => byId.get(id)?.slot.blendPriority ?? 0;
  /** Whether a land-to-land crossing uses complementary two-way overlay masks:
   * both sides are dry land and both carry an overlay mask so their shared-edge
   * weights sum identically to 1 with zero straight tile seams (#431). */
  const masked = (here: number, there: number): boolean =>
    !isWaterOrShallows(here) && !isWaterOrShallows(there)
    && !!byId.get(here)?.slot.overlayMask && !!byId.get(there)?.slot.overlayMask;
  const blendType = (id: number): number => byId.get(id)?.slot.blendType ?? 0;
  /** Blend quads per (overlying terrain id, mode), drawn in priority order. */
  const overlays = new Map<string, {
    id: number; mode: number; back: boolean; gated: boolean; native: boolean;
    waterToWater: boolean; shoreWater: boolean; partnerId?: number;
    positions: number[]; uvs: number[]; uv1s: number[]; colors: number[]; weights: number[];
  }>();
  if (blends) {
    const at = (x: number, y: number): number | undefined =>
      x < 0 || y < 0 || x >= state.width || y >= state.height
        ? undefined : state.terrain[y * state.width + x] ?? 0;
    for (let y = 0; y < state.height; y++) {
      for (let x = 0; x < state.width; x++) {
        const here = at(x, y)!;
        const neighbour = (dx: number, dy: number) => at(x + dx, y + dy);
        // The higher terrain advances over this tile through the edge's
        // shape; between two masked land terrains both sides use complementary
        // overlay weights summing to 1 at the shared edge (#116, #431).
        const forward = [...blendInfluences(here, priority, neighbour)];
        // Under smooth shoreline blending, `wetTexture` already blends water
        // and shallows continuously across each tile, so keep at most one
        // wet-shore overlay per dry tile and skip redundant water-over-shallows.
        let highestWetShore = -1;
        if (smoothShore && !isWaterOrShallows(here)) {
          for (const [there] of forward) {
            if (isWaterOrShallows(there)) highestWetShore = there;
          }
        }
        const influences = [
          ...forward
            .filter(([there]) => {
              if (!smoothShore) return true;
              if (isShallows(here) && isWaterOrShallows(there)) return false;
              if (!isWaterOrShallows(here) && isWaterOrShallows(there)) return there === highestWetShore;
              return true;
            })
            .map(([there, bits]) => [there, bits, false] as const),
          ...[...blendInfluences(here, id => -priority(id), neighbour)]
            .filter(([there]) => masked(here, there))
            .map(([there, bits]) => [there, bits, true] as const),
        ];
        for (const [there, bits, back] of influences) {
          const slot = byId.get(there)?.slot;
          const texture = slot && assets?.textures.get(slot.image);
          if (!texture) continue;
          const mode = blendModeFor(blendType(here), blendType(there));
          const layout = nativeMaskLayout(blends, mode);
          const native = !!layout;
          const maskSheet = layout ?? blends;
          const gated = masked(here, there);
          const waterToWater = isOpenWater(here) && isOpenWater(there);
          const shoreWater = smoothShore && !isWaterOrShallows(here) && isWaterOrShallows(there);
          const partnerId = gated ? here : undefined;
          const partnerKey = partnerId !== undefined ? `:${byId.get(partnerId)?.slot.overlayMask ?? ''}:${byId.get(partnerId)?.slot.dimensions.join('x') ?? ''}` : '';
          const key = `${there}:${mode}:${native ? 'native' : 'classic'}:${back ? 'back' : gated ? 'masked' : shoreWater ? 'shore' : waterToWater ? 'w2w' : 'over'}${partnerKey}`;
          let bucket = overlays.get(key);
          if (!bucket) {
            bucket = {
              id: there, mode, back, gated, native, waterToWater, shoreWater, partnerId,
              positions: [], uvs: [], uv1s: [], colors: [], weights: [],
            };
            overlays.set(key, bucket);
          }
          const [spanX, spanY] = slot.dimensions;
          for (const column of nativeColumns(blends!, mode, bits, x, y)) {
            // One mask column, either a classic diamond or a DE tile-axis
            // square. The corners below select the corresponding UV frame.
            const mu = (t: number): number => maskU(maskSheet, column, t);
            const point = (px: number, py: number, u1: number, v1: number) => {
              const iso = worldToIso(px, py);
              iso.y += cornerElevation(state, px, py) * ELEVATION_PIXELS;
              const shade = shadeAt(px, py);
              bucket!.positions.push(iso.x, iso.y, 0);
              bucket!.uvs.push(px / spanX, py / spanY);
              bucket!.uv1s.push(mu(u1), v1);
              bucket!.colors.push(shade, shade, shade);
              // Shore water overlays taper their surface weight smoothly to 0
              // at dry corners; interior water-to-water blends keep full weight.
              bucket!.weights.push(
                waterToWater ? weightAt(px, py)
                  : isWaterOrShallows(there) ? shoreWeightAt(px, py)
                  : 0,
              );
            };
            // North, west, south, east of the tile (+x runs down-left)
            // against the mask's own top, left, bottom and right points. The
            // texture is flipped on load, so v runs up from the bottom and
            // the north corner takes v = 1.
            const corners: [number, number, number, number][] = native ? [
              // Square DE windows follow tile axes: +x down-left, +y down-right.
              // PNG rows go down; texture v goes up. They are not iso diamonds.
              [x, y, 0, 1], [x + 1, y, 1, 1], [x + 1, y + 1, 1, 0], [x, y + 1, 0, 0],
            ] : [
              [x, y, 0.5, 1], [x + 1, y, 0, 0.5], [x + 1, y + 1, 0.5, 0], [x, y + 1, 1, 0.5],
            ];
            for (const [a, b, c] of [[0, 1, 2], [0, 2, 3]] as const) {
              for (const index of [a, b, c]) {
                const [px, py, u1, v1] = corners[index];
                point(px, py, u1, v1);
              }
            }
          }
        }
      }
    }
  }

  const group = new THREE.Group();
  const foam = createFoam(state, assets);
  if (foam) group.add(foam);
  const shoreAlphaFor = (spanX: number, spanY: number) => {
    const boardUv = vec2(uv().x.mul(spanX / state.width), uv().y.mul(spanY / state.height));
    return smoothstepNode(SHORE_EDGE_INNER, SHORE_EDGE_OUTER, textureNode(wetTexture!, boardUv).r);
  };
  classes.forEach((entry, i) => {
    if (!buckets[i].positions.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(buckets[i].positions, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(buckets[i].uvs, 2));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(buckets[i].colors, 3));
    geometry.setAttribute('surfaceWeight', new THREE.Float32BufferAttribute(weights[i], 1));
    const slot = byId.get(entry.id)?.slot;
    const texture = slot && assets?.textures.get(slot.image);
    // Water is its tile with the preset's surface over it, where the owned
    // presets are in. Along shorelines, smoothly mix water over the sandy
    // seabed via `wetTexture` so protruding corners curve cleanly into beach
    // while open-water interiors stay 100% opaque water (#431).
    let material: THREE.Material;
    if (weightOf.has(entry.id) && waterPreset && slot && texture) {
      const waterMat = createWaterMaterial(assets!, waterPreset, {
        span: slot.dimensions[0], board: [state.width, state.height], tile: texture,
      });
      if (smoothShore && wetTexture && beachSlot && beachTexture) {
        const shoreAlpha = shoreAlphaFor(slot.dimensions[0], slot.dimensions[1]);
        const beachUv = vec2(
          uv().x.mul(slot.dimensions[0] / beachSlot.dimensions[0]),
          uv().y.mul(slot.dimensions[1] / beachSlot.dimensions[1]),
        );
        const seabed = textureNode(beachTexture, beachUv).rgb.mul(attribute('color', 'vec3'));
        waterMat.colorNode = mix(seabed, waterMat.colorNode!, shoreAlpha);
      }
      material = waterMat;
    } else {
      material = new THREE.MeshBasicMaterial({
        ...(texture ? { map: texture } : { color: entry.fallback }),
        vertexColors: true, side: THREE.DoubleSide,
      });
    }
    const mesh = new THREE.Mesh(geometry, material);
    mesh.renderOrder = 0;
    mesh.name = `terrain-${entry.key}`;
    group.add(mesh);
  });

  // Lowest priority first, so where two terrains both out-rank a tile the
  // higher of the two is painted over the other's edge, as the reference
  // draws them.
  const ordered = [...overlays.values()]
    .sort((a, b) => Number(b.back) - Number(a.back) || priority(a.id) - priority(b.id) || a.id - b.id || a.mode - b.mode);
  ordered.forEach((bucket, order) => {
    if (!bucket.positions.length) return;
    const slot = byId.get(bucket.id)!.slot;
    const texture = assets!.textures.get(slot.image)!;
    const mask = bucket.native ? blends!.native!.modes[bucket.mode]!
      : blends!.modes[bucket.mode] ?? blends!.modes[0];
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(bucket.positions, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(bucket.uvs, 2));
    geometry.setAttribute('uv1', new THREE.Float32BufferAttribute(bucket.uv1s, 2));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(bucket.colors, 3));
    geometry.setAttribute('surfaceWeight', new THREE.Float32BufferAttribute(bucket.weights, 1));
    // The edge's shape is the blend mask in `uv1`; for two-way land crossings
    // both terrains' overlay masks combine complementarily so the shared tile
    // edge has zero step discontinuity (#116, #431).
    const overlay = bucket.gated && slot.overlayMask ? assets!.textures.get(slot.overlayMask) : undefined;
    const partnerSlot = bucket.partnerId !== undefined ? byId.get(bucket.partnerId)?.slot : undefined;
    const partnerOverlay = bucket.gated && partnerSlot?.overlayMask ? assets!.textures.get(partnerSlot.overlayMask) : undefined;
    const partnerUvScale: [number, number] | undefined = partnerSlot
      ? [slot.dimensions[0] / partnerSlot.dimensions[0], slot.dimensions[1] / partnerSlot.dimensions[1]]
      : undefined;
    let material: THREE.Material;
    if (weightOf.has(bucket.id) && waterPreset) {
      const waterMat = createWaterMaterial(assets!, waterPreset, {
        span: slot.dimensions[0], board: [state.width, state.height], tile: texture, masked: mask, overlay,
      });
      if (bucket.shoreWater && wetTexture) {
        waterMat.opacityNode = shoreAlphaFor(slot.dimensions[0], slot.dimensions[1]);
      }
      material = waterMat;
    } else {
      material = createBlendMaterial(texture, mask, overlay, partnerOverlay, partnerUvScale);
    }
    const mesh = new THREE.Mesh(geometry, material);
    // Above every base terrain, below anything standing on the ground, and
    // in priority order among themselves.
    mesh.renderOrder = 1 + 100 * order / Math.max(1, ordered.length);
    mesh.name = `blend-${byId.get(bucket.id)!.key}`;
    group.add(mesh);
  });
  return group;
}

/**
 * A land terrain drawn over a neighbour's tile: its texture in the ground's
 * shade, faded through the blend mask in `uv1`, and for two-way masked land
 * crossings gated by the complementary weight `clamp(0.5 + 0.5*(M_there - M_here), 0, 1)`
 * so both sides agree identically along the shared tile edge (#116, #431).
 */
function createBlendMaterial(
  texture: THREE.Texture, mask: THREE.Texture, overlay: THREE.Texture | undefined,
  partnerOverlay?: THREE.Texture, partnerUvScale?: [number, number],
): THREE.MeshBasicNodeMaterial {
  const material = new THREE.MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  material.colorNode = textureNode(texture, uv()).rgb.mul(attribute('color', 'vec3'));
  const shape = textureNode(mask, uv(1)).r;
  if (overlay && partnerOverlay) {
    const partnerUv = partnerUvScale && (partnerUvScale[0] !== 1 || partnerUvScale[1] !== 1)
      ? vec2(uv().x.mul(partnerUvScale[0]), uv().y.mul(partnerUvScale[1]))
      : uv();
    const crossing = textureNode(overlay, uv()).r.sub(textureNode(partnerOverlay, partnerUv).r).mul(0.5).add(0.5).clamp(0, 1);
    material.opacityNode = shape.mul(crossing);
  } else {
    material.opacityNode = overlay ? shape.mul(textureNode(overlay, uv()).r) : shape;
  }
  return material;
}

/**
 * The eight neighbours as the reference numbers them, clockwise from the
 * tile's north tip on screen: 0 north tip, 1 north-east edge, 2 east tip,
 * 3 south-east edge, 4 south tip, 5 south-west edge, 6 west tip, 7
 * north-west edge -- as world offsets (dx, dy). Even numbers are corners,
 * odd numbers edges.
 */
const NEIGHBOURS: [number, number][] = [
  [-1, -1], [-1, 0], [-1, 1], [0, 1], [1, 1], [1, 0], [1, -1], [0, -1],
];

/**
 * Which higher-priority terrains draw over a tile, and from which of its
 * eight neighbours, as a bit per neighbour. A corner neighbour is ignored
 * when either edge beside it already influences the tile -- the edge's mask
 * covers the corner. The map is in ascending priority order.
 *
 * This is the engine's algorithm as the openage project documents it
 * (doc/media/blendomatic.md), reimplemented.
 */
export function blendInfluences(
  here: number, priority: (id: number) => number,
  neighbour: (dx: number, dy: number) => number | undefined,
): Map<number, number> {
  const ids = NEIGHBOURS.map(([dx, dy]) => neighbour(dx, dy));
  const mine = priority(here);
  const influences = new Map<number, number>();
  const edgeInfluences = (i: number): boolean => {
    const id = ids[i];
    return id !== undefined && id !== here && priority(id) > mine;
  };
  for (let i = 0; i < 8; i++) {
    if (!edgeInfluences(i)) continue;
    if (i % 2 === 0 && (edgeInfluences((i + 7) % 8) || edgeInfluences((i + 1) % 8))) continue;
    const id = ids[i]!;
    influences.set(id, (influences.get(id) ?? 0) | (1 << i));
  }
  return new Map([...influences].sort((a, b) => priority(a[0]) - priority(b[0]) || a[0] - b[0]));
}

/**
 * The reference's mask for each edge configuration, keyed by the edge bits
 * (neighbours 1, 3, 5, 7): one mask covers any combination of edges. Ids
 * 0-15 are four variants for a single edge, chosen per tile so a long
 * boundary does not repeat one silhouette.
 */
const EDGE_MASKS: Record<number, number | [number, number, number, number]> = {
  0b00001000: [0, 1, 2, 3],       // south-east edge, +y
  0b00000010: [4, 5, 6, 7],       // north-east edge, -x
  0b00100000: [8, 9, 10, 11],     // south-west edge, +x
  0b10000000: [12, 13, 14, 15],   // north-west edge, -y
  0b00100010: 20, 0b10001000: 21,
  0b10100000: 22, 0b10000010: 23, 0b00101000: 24, 0b00001010: 25,
  0b00101010: 26, 0b10101000: 27, 0b10100010: 28, 0b10001010: 29,
  0b10101010: 30,
};
/** The reference's mask for a corner neighbour (0 north, 2 east, 4 south, 6 west). */
const CORNER_MASKS: Record<number, number> = { 2: 16, 4: 17, 0: 18, 6: 19 };

/** The mask columns that draw one terrain's influence bits over tile (x, y). */
export function blendMasksFor(bits: number, x: number, y: number): number[] {
  const columns: number[] = [];
  const edges = EDGE_MASKS[bits & 0b10101010];
  if (Array.isArray(edges)) {
    // The reference varies a single edge by the tile's own coordinates.
    columns.push(edges[(x + y * 3) & 3]);
  } else if (edges !== undefined) {
    columns.push(edges);
  }
  for (const corner of [0, 2, 4, 6]) {
    if (bits & (1 << corner)) columns.push(CORNER_MASKS[corner]);
  }
  return columns;
}

/**
 * The native window columns that draw `bits` over a tile: one composed
 * window per configuration when the import carried the family's fade ramp
 * (#320), else the classic per-column selection for old imports, which may
 * draw an edge window and corner windows side by side.
 */
function nativeColumns(blends: BlendMasks, mode: number, bits: number, x: number, y: number): number[] {
  const atlas = nativeWindowAtlas(blends, mode);
  if (atlas) {
    const column = atlas.columnOf(bits & 0xff);
    return column >= 0 ? [column] : [];
  }
  return blendMasksFor(bits, x, y);
}

/**
 * Which family of mask shapes two meeting terrains blend with: the tile's
 * own blend type picks the row, the neighbour's the column. The DAT's blend
 * types are 0 grass, 1 farm, 2 beach, 3 water, 4 shallows, 5 road, 6 ice, 7
 * snow; the table is the engine's, as openage documents it.
 */
const BLEND_MODE: number[][] = [
  [2, 3, 2, 1, 1, 6, 5, 4],
  [3, 3, 3, 1, 1, 6, 5, 4],
  [2, 3, 2, 1, 1, 6, 1, 4],
  [1, 1, 1, 0, 7, 6, 5, 4],
  [1, 1, 1, 7, 7, 6, 5, 4],
  [6, 6, 6, 6, 6, 6, 5, 4],
  [5, 5, 1, 5, 5, 5, 5, 4],
  [4, 3, 4, 4, 4, 4, 4, 4],
];
export function blendModeFor(here: number, there: number): number {
  return BLEND_MODE[Math.min(7, Math.max(0, here))][Math.min(7, Math.max(0, there))];
}

/**
 * How many tiles one span of a farm texture covers.
 *
 * `terrain_dimensions` is 6x6 for the grown farm (`g_fm1`) and 3x3 for the one
 * being built (`g_fc1`), and both sheets carry the same forty furrows across
 * their span. Reading that field as tiles-per-span therefore halved a farm's
 * furrow pitch the moment it finished building — the same ground re-ploughed
 * finer as the crop came up. It says how the sheet is cut into frames, not how
 * much ground a frame covers, and which frame a tile draws is engine behaviour
 * the DAT never states (issue #22).
 *
 * The reference settles the scale: a farm there shows about twelve furrows
 * across its three tiles, reported by the owner of the game. Twelve over three
 * tiles against forty to the span is ten tiles to the span, and applying it to
 * both sheets keeps the pitch steady through construction. Recorded as the
 * owner's observation in `docs/ledger.md`, because the owned files do not
 * answer it.
 */
export const FARM_TILES_PER_SPAN = 10;
const FARM_SLOTS = new Set(['farm', 'farm-dead', 'farm-construction', 'farm-construction-2', 'farm-construction-3']);

/**
 * Farms are terrain in AoE2DE, not sprites: the DAT points at terrain slots
 * (`Farm1`, `Farm Cnst1`) and there is no farm SLD to import. Draw one as its
 * own patch of the isometric grid so it sits flat on the ground like the real
 * game.
 *
 * `at` is the patch's north corner in world tiles, so the texture is sampled by
 * absolute position exactly as the ground beneath it is. Sampling in
 * patch-local coordinates instead gave every farm on the map the identical
 * corner of the sheet, which is what brought all thirty-six authored frames
 * down to one arrangement.
 */
export function createTerrainPatch(
  assets: ContentAssets | undefined, slot: string, half: number,
  at: { x: number; y: number } = { x: 0, y: 0 },
  state?: ReadonlyGameState,
): THREE.Mesh | undefined {
  const terrain = assets?.terrain?.[slot];
  const texture = terrain && assets?.textures.get(terrain.image);
  if (!terrain || !texture) return undefined;
  const farm = FARM_SLOTS.has(slot);
  const [spanX, spanY] = farm ? [FARM_TILES_PER_SPAN, FARM_TILES_PER_SPAN] : terrain.dimensions;
  const positions: number[] = [];
  const uvs: number[] = [];
  const uv1s: number[] = [];
  const materials: THREE.MeshBasicMaterial[] = [];
  const materialIds = new Map<number, number>();
  const groups: { start: number; count: number; materialIndex: number }[] = [];
  const tiles = Math.max(1, Math.round(half * 2));
  // A farm out-ranks the ground it sits in (the DAT gives it 186 against
  // grass's 111), so in the reference it bleeds outward through the same
  // masks a terrain edge uses rather than stopping at its own footprint. The
  // patch therefore draws one tile wider than the farm, with the ring masked
  // toward the farm and the farm's own tiles left solid -- one mesh and one
  // material, which is what the solid column in the mask atlas is for.
  const blends = assets?.blends;
  const ring = blends ? 1 : 0;
  // The solid column is the mode's own atlas's: the composed runtime
  // atlases lay their columns out per family, the classic solid index is
  // shared by every classic mode.
  const solidFor = (mode: number): number =>
    blends ? nativeWindowAtlas(blends, mode)?.solid ?? blends.solid : 0;
  const byId = new Map(Object.values(assets?.terrain ?? {}).map(t => [t.terrainId, t]));
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < tiles && y < tiles;
  for (let y = -ring; y < tiles + ring; y++) {
    for (let x = -ring; x < tiles + ring; x++) {
      const outside = !inside(x, y);
      const tx = Math.floor(at.x + x), ty = Math.floor(at.y + y);
      if (state && (tx < 0 || ty < 0 || tx >= state.width || ty >= state.height)) continue;
      const receiver = state ? byId.get(state.terrain[ty * state.width + tx]) : undefined;
      // DAT blendType is a terrain category, not a mask family. In particular
      // farm(1) on grass(0) uses family3, never watershore(1).
      const mode = blendModeFor(receiver?.blendType ?? assets?.terrain.ground?.blendType ?? 0, terrain.blendType);
      const layout = blends && nativeMaskLayout(blends, mode);
      const native = !!layout;
      const sheet = layout ?? blends;
      const mu = (column: number, t: number): number => sheet ? maskU(sheet, column, t) : t;
      // Native windows also cover the four diagonal corner neighbours. Old
      // imports retain their historical side-only ring and diamond UVs.
      let column = solidFor(mode);
      if (outside) {
        if (native) {
          const bits = blendInfluences(0, id => id, (dx, dy) => inside(x + dx, y + dy) ? 1 : 0).get(1) ?? 0;
          column = nativeColumns(blends!, mode, bits, tx, ty)[0];
          if (column === undefined) continue;
        } else {
          const towards = x < 0 ? '+x' : x >= tiles ? '-x' : y < 0 ? '+y' : '-y';
          const offAxis = (x < 0 || x >= tiles) && (y < 0 || y >= tiles);
          const variants = blends?.edges[towards];
          if (offAxis || !variants?.length) continue;
          const hash = (Math.imul(x + 97, 73_856_093) ^ Math.imul(y + 131, 19_349_663)) >>> 0;
          column = variants[hash % variants.length];
        }
      }
      let materialIndex = materialIds.get(mode);
      if (materialIndex === undefined) {
        materialIndex = materials.length;
        materialIds.set(mode, materialIndex);
        const maskTexture = native ? blends!.native!.modes[mode]
          : blends && (blends.modes[mode] ?? blends.modes[0]);
        materials.push(new THREE.MeshBasicMaterial({
          ...(maskTexture ? { alphaMap: maskTexture } : {}), map: texture,
          transparent: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
        }));
      }
      const previous = groups.at(-1);
      if (previous?.materialIndex === materialIndex) previous.count += 6;
      else groups.push({ start: positions.length / 3, count: 6, materialIndex });
      // Position is patch-local (the mesh is placed at its north corner);
      // the texture coordinate is absolute, so neighbouring farms show
      // neighbouring ground rather than the same corner twice.
      // Each vertex carries the absolute terrain corner's own height, so the
      // patch bends across slopes and shares exact edges and diagonal with
      // the ground underneath instead of floating on one centre lift.
      // Farm sheets are laid the way the reference lays them: ten tiles to the
      // span. Under the mirrored projection they had to be turned a quarter
      // turn to plough the way the reference ploughs; with the handedness
      // AoE2's own the sheet lies as authored.
      const uv = (px: number, py: number) => ({ u: (at.x + px) / spanX, v: (at.y + py) / spanY });
      // The mask's four points are the tile's four corners -- north, west,
      // south, east, since +x runs down-left; the texture is flipped on
      // load, so the north corner takes v = 1.
      const mask: [number, number][] = native
        ? [[0, 1], [1, 1], [1, 0], [0, 0]]
        : [[0.5, 1], [0, 0.5], [0.5, 0], [1, 0.5]];
      const corner = (px: number, py: number) => {
        const iso = worldToIso(px, py);
        let lift = 0;
        if (farm && state) {
          const ax = at.x + px, ay = at.y + py;
          // Exact absolute cornerElevation, matching createGround's vertex.
          // Fractional placement previews follow the same interpolated surface.
          lift = (Number.isInteger(ax) && Number.isInteger(ay)
            ? cornerElevation(state, ax, ay)
            : interpolatedElevationAt(state, ax, ay)) * ELEVATION_PIXELS;
        }
        return { p: { x: iso.x, y: iso.y + lift }, ...uv(px, py) };
      };
      const corners = [
        corner(x, y),
        corner(x + 1, y),
        corner(x + 1, y + 1),
        corner(x, y + 1),
      ];
      for (const [a, b, c] of [[0, 1, 2], [0, 2, 3]] as const) {
        for (const index of [a, b, c]) {
          positions.push(corners[index].p.x, corners[index].p.y, 0);
          uvs.push(corners[index].u, corners[index].v);
          uv1s.push(mu(column, mask[index][0]), mask[index][1]);
        }
      }
    }
  }
  if (!materials.length) return undefined;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setAttribute('uv1', new THREE.Float32BufferAttribute(uv1s, 2));
  // A patch can cross several terrain families. One mesh still owns its
  // geometry/material lifetime; draw groups choose the receiver's family.
  if (materials.length > 1) for (const group of groups) geometry.addGroup(group.start, group.count, group.materialIndex);
  const mesh = new THREE.Mesh(geometry, materials.length === 1 ? materials[0] : materials);
  return mesh;
}

/**
 * Footprint outline for a building being placed, as the tile square it will
 * actually occupy. In the dimetric projection that square reads as a diamond,
 * so an axis-aligned quad would sit at the wrong angle to the grid and
 * misreport which tiles are covered.
 */
export function createFootprint(half: number | { x: number; y: number }): THREE.Mesh {
  const { x, y } = typeof half === 'number' ? { x: half, y: half } : half;
  const corners = [
    worldToIso(-x, -y),
    worldToIso(x, -y),
    worldToIso(x, y),
    worldToIso(-x, y),
  ];
  const positions: number[] = [];
  for (const [a, b, c] of [[0, 1, 2], [0, 2, 3]] as const) {
    for (const index of [a, b, c]) positions.push(corners[index].x, corners[index].y, 0);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
    transparent: true, opacity: 0.35, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
  }));
  mesh.renderOrder = 5900;
  return mesh;
}

interface FootprintTerrainCache {
  state: ReadonlyGameState;
  elevation: ReadonlyGameState['elevation'];
  width: number;
  height: number;
  x: number;
  y: number;
  samples: { x: number; y: number; height: number }[];
}

/**
 * Reshape a placement footprint quad, optionally draping its tile grid onto
 * sloped terrain (`buildMode === 'farm'`) so the legality diamond hugs the
 * same N-W-S / N-S-E ground triangles as `createTerrainPatch` instead of
 * floating off downhill corners.
 */
export function updateFootprint(
  mesh: THREE.Mesh,
  half: number | { x: number; y: number },
  terrain?: { state: ReadonlyGameState; position: { x: number; y: number } },
): void {
  const extent = typeof half === 'number' ? { x: half, y: half } : half;
  const shape = `${extent.x},${extent.y}`;
  const cached = mesh.userData.footprintTerrain as FootprintTerrainCache | undefined;
  const positions: number[] = [];

  if (terrain) {
    const { state, position } = terrain;
    const origin = worldToIso(position.x, position.y);
    mesh.position.set(origin.x, origin.y, 0);
    if (mesh.userData.footprintShape === shape && cached?.state === state
      && cached.elevation === state.elevation && cached.width === state.width && cached.height === state.height
      && cached.x === position.x && cached.y === position.y
      && cached.samples.every(p => interpolatedElevationAt(state, p.x, p.y) === p.height)) return;

    const axisCuts = (lo: number, hi: number): number[] => {
      if (hi <= lo) return [lo];
      const cuts = [lo];
      for (let k = Math.floor(lo) + 1; k < hi - 1e-6; k++) {
        if (k - cuts[cuts.length - 1] > 1e-6) cuts.push(k);
      }
      cuts.push(hi);
      return cuts;
    };
    const xs = axisCuts(position.x - extent.x, position.x + extent.x);
    const ys = axisCuts(position.y - extent.y, position.y + extent.y);
    const sampleMap = new Map<string, { x: number; y: number; height: number }>();
    const project = (wx: number, wy: number) => {
      const key = `${wx},${wy}`;
      let entry = sampleMap.get(key);
      if (!entry) {
        entry = { x: wx, y: wy, height: interpolatedElevationAt(state, wx, wy) };
        sampleMap.set(key, entry);
      }
      const iso = worldToIso(wx - position.x, wy - position.y);
      return { x: iso.x, y: iso.y + entry.height * ELEVATION_PIXELS };
    };
    for (let yi = 0; yi + 1 < ys.length; yi++) {
      for (let xi = 0; xi + 1 < xs.length; xi++) {
        const c0 = project(xs[xi], ys[yi]);
        const c1 = project(xs[xi + 1], ys[yi]);
        const c2 = project(xs[xi + 1], ys[yi + 1]);
        const c3 = project(xs[xi], ys[yi + 1]);
        for (const p of [c0, c1, c2, c0, c2, c3]) positions.push(p.x, p.y, 0);
      }
    }
    if (!positions.length) {
      const p = project(position.x, position.y);
      for (let i = 0; i < 6; i++) positions.push(p.x, p.y, 0);
    }
    mesh.userData.footprintTerrain = {
      state, elevation: state.elevation, width: state.width, height: state.height,
      x: position.x, y: position.y, samples: [...sampleMap.values()],
    } satisfies FootprintTerrainCache;
  } else {
    if (mesh.userData.footprintShape === shape && !cached) return;
    delete mesh.userData.footprintTerrain;
    const corners = [
      worldToIso(-extent.x, -extent.y),
      worldToIso(extent.x, -extent.y),
      worldToIso(extent.x, extent.y),
      worldToIso(-extent.x, extent.y),
    ];
    for (const [a, b, c] of [[0, 1, 2], [0, 2, 3]] as const) {
      for (const index of [a, b, c]) positions.push(corners[index].x, corners[index].y, 0);
    }
  }

  mesh.userData.footprintShape = shape;
  let attr = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  if (attr.count * 3 !== positions.length) {
    mesh.geometry.dispose();
    attr = new THREE.Float32BufferAttribute(positions, 3);
    mesh.geometry.setAttribute('position', attr);
  } else {
    (attr.array as Float32Array).set(positions);
    attr.needsUpdate = true;
  }
  mesh.geometry.computeBoundingSphere();
}

/**
 * AoE2 marks a selected entity on the ground by its DAT obstruction shape:
 * a round ring under a unit, or an outline box under a building, resource or
 * carcass (`outline_size`, often a shade larger than the collision box). Both
 * shapes draw a constant-width iso band so small units stay crisp at low zoom.
 */
export const SELECTION_OUTLINE_WIDTH = 2.5;
export const SELECTION_RING_SCALE = 0.75;
const SELECTION_RING_SEGMENTS = 32;
const SELECTION_RING_MIN_RADIUS = 0.05;

export interface SelectionMarker {
  shape: 'round' | 'square';
  half: { x: number; y: number };
}

/**
 * Resolve the ground selection marker shape and half-extents (in tiles) from
 * the imported DAT `selection` entry, falling back to the entity's footprint
 * or collision radius in open-content mode. Both round and square markers read
 * `outline`; dead carcasses take their corpse unit's `dead` entry when present.
 */
export function resolveSelectionMarker(
  entity: Pick<Entity, 'kind' | 'dead' | 'radius' | 'footprint'>,
  selection?: ImportedEntity['selection'],
): SelectionMarker {
  const imported = entity.dead ? selection?.dead ?? selection : selection;
  const shape = imported?.shape ?? (isUnit(entity.kind) ? 'round' : 'square');
  const half = imported
    ? { x: imported.outline[0], y: imported.outline[1] }
    : entity.footprint ?? { x: entity.radius, y: entity.radius };
  return { shape, half };
}

/**
 * Inset a convex polygon around the origin by `width`: each edge is pushed
 * toward the centre and neighbouring edges re-intersected, so the band between
 * the two rings has constant screen width even on the squashed iso diamond.
 */
export function insetConvex(
  points: { x: number; y: number }[], width: number,
): { x: number; y: number }[] {
  const count = points.length;
  const edges = points.map((from, index) => {
    const to = points[(index + 1) % count];
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const length = Math.hypot(dx, dy) || 1;
    let nx = dy / length;
    let ny = -dx / length;
    const midX = (from.x + to.x) / 2;
    const midY = (from.y + to.y) / 2;
    if (nx * midX + ny * midY > 0) { nx = -nx; ny = -ny; }
    return { px: from.x + nx * width, py: from.y + ny * width, dx, dy };
  });
  return points.map((_, index) => {
    const into = edges[(index + count - 1) % count];
    const out = edges[index];
    const det = into.dx * out.dy - into.dy * out.dx;
    if (Math.abs(det) < 1e-6) return { x: out.px, y: out.py };
    const t = ((out.px - into.px) * out.dy - (out.py - into.py) * out.dx) / det;
    return { x: into.px + t * into.dx, y: into.py + t * into.dy };
  });
}

export function createSelectionOutline(color: number): THREE.Mesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(8 * 3 * 3), 3));
  return new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
    color, transparent: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
  }));
}

interface OutlineTerrainCache {
  state: ReadonlyGameState;
  elevation: ReadonlyGameState['elevation'];
  width: number;
  height: number;
  x: number;
  y: number;
  samples: { x: number; y: number; height: number }[];
}

/** Split the perimeter at ground triangle boundaries (tile edges and N–S diagonals). */
function outlineGroundSamples(
  state: ReadonlyGameState, position: { x: number; y: number }, half: { x: number; y: number },
): OutlineTerrainCache['samples'] {
  const corners = [
    { x: position.x - half.x, y: position.y - half.y },
    { x: position.x + half.x, y: position.y - half.y },
    { x: position.x + half.x, y: position.y + half.y },
    { x: position.x - half.x, y: position.y + half.y },
  ];
  const cutEpsilon = 1e-6;
  const samples: OutlineTerrainCache['samples'] = [];
  for (let i = 0; i < corners.length; i++) {
    const a = corners[i], b = corners[(i + 1) % corners.length];
    const horizontal = a.y === b.y;
    const start = horizontal ? a.x : a.y, end = horizontal ? b.x : b.y;
    if (Math.abs(end - start) <= cutEpsilon) continue;
    const fixed = horizontal ? a.y : a.x;
    const lo = Math.min(start, end), hi = Math.max(start, end);
    const rawCuts = [start];
    // On grid-aligned farms the diagonal intersections coincide with tile edges;
    // ignore cuts within cutEpsilon of endpoints or each other so near-integer
    // interpolated positions never emit sub-epsilon sliver edges.
    for (const offset of [0, fixed - Math.floor(fixed)]) {
      for (let k = Math.floor(lo - offset) + 1; k + offset < hi - cutEpsilon; k++) {
        const candidate = k + offset;
        if (candidate > lo + cutEpsilon) rawCuts.push(candidate);
      }
    }
    rawCuts.sort((u, v) => start < end ? u - v : v - u);
    const deduped: number[] = [];
    for (const value of rawCuts) {
      if (!deduped.length || Math.abs(value - deduped[deduped.length - 1]) > cutEpsilon) {
        deduped.push(value);
      }
    }
    for (const value of deduped) {
      const x = horizontal ? value : fixed, y = horizontal ? fixed : value;
      samples.push({ x, y, height: interpolatedElevationAt(state, x, y) });
    }
  }
  // A zero-area outline must remain finite, like the ordinary outline.
  if (!samples.length) samples.push({ ...position, height: interpolatedElevationAt(state, position.x, position.y) });
  return samples;
}

/** A draped perimeter can be concave: choose inward normals by winding, not by origin. */
function insetGroundOutline(points: { x: number; y: number }[], width: number) {
  const area = points.reduce((sum, a, i) => {
    const b = points[(i + 1) % points.length];
    return sum + a.x * b.y - b.x * a.y;
  }, 0);
  const sign = area < 0 ? -1 : 1;
  const edges = points.map((a, i) => {
    const b = points[(i + 1) % points.length];
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = Math.hypot(dx, dy);
    const ux = len > 1e-9 ? dx / len : 0;
    const uy = len > 1e-9 ? dy / len : 0;
    return { x: a.x - uy * sign * width, y: a.y + ux * sign * width, ux, uy };
  });
  return edges.map((out, i) => {
    const into = edges[(i + edges.length - 1) % edges.length];
    // Unit-vector cross product sin(theta): scale-invariant across short tile-corner cuts.
    const det = into.ux * out.uy - into.uy * out.ux;
    // Collinear tile-edge breaks (or a collapsed corner) need no intersection.
    if (Math.abs(det) < 1e-4) return { x: out.x, y: out.y };
    const s = ((out.x - into.x) * out.uy - (out.y - into.y) * out.ux) / det;
    return { x: into.x + s * into.ux, y: into.y + s * into.uy };
  });
}

/**
 * Reshape a pooled outline. Terrain mode owns both its ground projection and
 * unlifted origin; ordinary callers retain the legacy flat geometry/anchor.
 * Cache the perimeter, not just its size: pools can switch farms/maps each frame.
 */
export function updateSelectionOutline(
  mesh: THREE.Mesh, half: { x: number; y: number },
  terrain?: { state: ReadonlyGameState; position: { x: number; y: number } },
): void {
  const shape = `${half.x},${half.y}`;
  const cached = mesh.userData.outlineTerrain as OutlineTerrainCache | undefined;
  let outer: { x: number; y: number }[];
  if (terrain) {
    const { state, position } = terrain;
    const origin = worldToIso(position.x, position.y);
    mesh.position.set(origin.x, origin.y, 0);
    if (mesh.userData.outlineShape === shape && cached?.state === state
      && cached.elevation === state.elevation && cached.width === state.width && cached.height === state.height
      && cached.x === position.x && cached.y === position.y
      && cached.samples.every(p => interpolatedElevationAt(state, p.x, p.y) === p.height)) return;
    const samples = outlineGroundSamples(state, position, half);
    mesh.userData.outlineTerrain = {
      state, elevation: state.elevation, width: state.width, height: state.height,
      x: position.x, y: position.y, samples,
    } satisfies OutlineTerrainCache;
    outer = samples.map(p => {
      const iso = worldToIso(p.x - position.x, p.y - position.y);
      return { x: iso.x, y: iso.y + p.height * ELEVATION_PIXELS };
    });
  } else {
    if (mesh.userData.outlineShape === shape && !cached) return;
    delete mesh.userData.outlineTerrain;
    outer = [
      worldToIso(-half.x, -half.y), worldToIso(half.x, -half.y),
      worldToIso(half.x, half.y), worldToIso(-half.x, half.y),
    ];
  }
  mesh.userData.outlineShape = shape;
  const inner = terrain ? insetGroundOutline(outer, SELECTION_OUTLINE_WIDTH) : insetConvex(outer, SELECTION_OUTLINE_WIDTH);
  let positions = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  if (positions.count !== outer.length * 6) {
    // Release the old GPU buffer when changing topology, never on a cache hit.
    mesh.geometry.dispose();
    positions = new THREE.BufferAttribute(new Float32Array(outer.length * 6 * 3), 3);
    mesh.geometry.setAttribute('position', positions);
  }
  let vertex = 0;
  const put = (point: { x: number; y: number }) => positions.setXYZ(vertex++, point.x, point.y, 0);
  for (let corner = 0; corner < outer.length; corner++) {
    const next = (corner + 1) % outer.length;
    put(outer[corner]); put(outer[next]); put(inner[next]);
    put(outer[corner]); put(inner[next]); put(inner[corner]);
  }
  positions.needsUpdate = true;
  mesh.geometry.computeBoundingSphere();
}

export function createSelectionRing(color: number): THREE.Mesh {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(
    new Float32Array(SELECTION_RING_SEGMENTS * 2 * 3 * 3), 3,
  ));
  return new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
    color, transparent: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide,
  }));
}

/** Distinct red-tinted ground ring colours for Attack-Move and Patrol click cues. */
export const ATTACK_MOVE_RING_COLOR = 0xee3b2b;
export const PATROL_RING_COLOR = 0xff5a36;
export const GROUND_RING_PULSE_DURATION = 0.65;

/**
 * Pure pulsing ring envelope for Attack-Move / Patrol ground click feedback:
 * expands from 0.32 -> 0.95 tiles over `GROUND_RING_PULSE_DURATION` with a
 * double-pulse fadeout.
 */
export function groundRingPulseSample(elapsedSeconds: number): {
  radiusTiles: number;
  opacity: number;
  done: boolean;
} {
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) {
    return { radiusTiles: 0.32, opacity: 0, done: false };
  }
  if (elapsedSeconds >= GROUND_RING_PULSE_DURATION) {
    return { radiusTiles: 0.95, opacity: 0, done: true };
  }
  const t = elapsedSeconds / GROUND_RING_PULSE_DURATION;
  const radiusTiles = 0.32 + (0.95 - 0.32) * (1 - (1 - t) * (1 - t));
  const pulse = 0.72 + 0.28 * Math.sin(t * Math.PI * 3);
  const opacity = Math.max(0, Math.min(1, (1 - t) * pulse));
  return { radiusTiles, opacity, done: false };
}

/**
 * Reshape a pooled round selection ring to `radiusTiles` (half-radius in
 * tiles, projected onto the 2:1 iso ground plane at `TILE_W * 0.75`); a no-op
 * while the clamped radius holds.
 */
export function updateSelectionRing(mesh: THREE.Mesh, radiusTiles: number): void {
  const radius = Math.max(SELECTION_RING_MIN_RADIUS, Number.isFinite(radiusTiles) ? radiusTiles : 0);
  if (mesh.userData.ringRadius === radius) return;
  mesh.userData.ringRadius = radius;
  const rx = radius * TILE_W * SELECTION_RING_SCALE;
  const ry = rx * (TILE_H / TILE_W);
  const outer = Array.from({ length: SELECTION_RING_SEGMENTS }, (_, index) => {
    const angle = (index / SELECTION_RING_SEGMENTS) * Math.PI * 2;
    return { x: rx * Math.cos(angle), y: ry * Math.sin(angle) };
  });
  // An ellipse's minimum radius of curvature at (±rx, 0) is ry² / rx;
  // clamping below that keeps the inset polygon convex and cusp-free on tiny radii.
  const width = Math.min(SELECTION_OUTLINE_WIDTH, (ry * ry / rx) * 0.8);
  const inner = insetConvex(outer, width);
  const positions = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
  let vertex = 0;
  const put = (point: { x: number; y: number }) => positions.setXYZ(vertex++, point.x, point.y, 0);
  for (let segment = 0; segment < SELECTION_RING_SEGMENTS; segment++) {
    const next = (segment + 1) % SELECTION_RING_SEGMENTS;
    put(outer[segment]); put(outer[next]); put(inner[next]);
    put(outer[segment]); put(inner[next]); put(inner[segment]);
  }
  positions.needsUpdate = true;
  mesh.geometry.computeBoundingSphere();
}

export interface FogLayer {
  mesh: THREE.Mesh;
  /** One texel per tile, red seen now and green ever seen, 0 or 255. */
  texture: THREE.DataTexture;
  update(state: ReadonlyGameState, force?: boolean): void;
  dispose(): void;
}

export interface FogOptions {
  /** Minimum wall-clock interval (ms) between live-tick GPU fog texture uploads.
   * Defaults to 100 ms (~10 Hz) so 40-60 Hz live simulation ticks coalesce into
   * smooth uploads without stalling WebGPU `writeTexture` / WebGL2 `texSubImage2D`. */
  minUploadIntervalMs?: number;
  now?: () => number;
  schedule?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelSchedule?: (id: ReturnType<typeof setTimeout>) => void;
}

export const DEFAULT_FOG_UPLOAD_INTERVAL_MS = 100;

/**
 * How dark explored-but-unseen ground and never-seen ground are, as the
 * opacity of a black overlay. Explored land is the DAT-side
 * `colorcorrection.json` Default profile's `fog_seen_land_mult` of 0.5: the
 * ground at half brightness. Never-seen ground is black outright -- with the
 * reference's "Animate Fog" option off nothing of the ground shows through,
 * and 0.97 let the sand's texture read faintly through the dark (issue #41).
 *
 * Exported so the fog tests can state the edge in terms of the two levels
 * rather than repeating the numbers.
 */
export const FOG_EXPLORED = 0.5;
export const FOG_UNSEEN = 1;
/** Shared pure-black colour of unexplored fog shroud and out-of-map void (#403). */
export const SHROUD_COLOR = 0x000000;
export const SHROUD_COLOR_HEX = '#000000';

export function createBattlefieldScene(): THREE.Scene {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(SHROUD_COLOR);
  // The root scene stays at identity; disabling matrixAutoUpdate prevents
  // updateMatrixWorld() from propagating `force = true` across 20,000+ frozen
  // scatter and sprite meshes on both shadow and main render passes.
  scene.updateMatrix();
  scene.matrixWorld.copy(scene.matrix);
  scene.matrixAutoUpdate = false;
  scene.matrixWorldNeedsUpdate = false;
  return scene;
}
/**
 * Where across a tile the fog edge falls and how soft it is, as fractions of
 * the ramp between one tile's centre and the next. The renderer filters the
 * visibility texture, which is a ramp about a tile wide; snapping it at its
 * midpoint puts the edge on the tile boundary along a straight run and cuts
 * across the corner tiles of a staircase, so a circle of seen tiles reads as a
 * circle rather than as the diamonds it is made of (issue #41). The width
 * either side of the midpoint is the only thing here that is not geometry:
 * AoE2DE shapes its own `g_VisibilityTexture` ramp with `g_fogFadeAmount`,
 * which is the one fog constant `colorcorrection.json` does not set, so 0.075
 * of a tile is an approximation -- it was 0.15 and read as a gradient on a
 * real screen -- see docs/ledger.md.
 */
export const FOG_EDGE_INNER = 0.425;
export const FOG_EDGE_OUTER = 0.575;

/** `smoothstep`, as the shader has it, so the test can follow the same curve. */
const smoothstep = (edge0: number, edge1: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
};

/**
 * The fog's darkness at a point whose bilinear visibility reads `sight` (how
 * much of the surrounding ground is seen right now) and `explored` (how much
 * has ever been seen). Mirrors the material's opacity node exactly -- keep
 * the two together -- so the shape of the edge can be tested without a GPU.
 */
export function fogAlpha(sight: number, explored: number): number {
  const seen = smoothstep(FOG_EDGE_INNER, FOG_EDGE_OUTER, sight);
  const known = smoothstep(FOG_EDGE_INNER, FOG_EDGE_OUTER, explored);
  return FOG_UNSEEN * (1 - known) + FOG_EXPLORED * known * (1 - seen);
}

/**
 * Cubic B-spline sampling of a texture whose size is known, as four bilinear
 * taps (the trick from GPU Gems 2 ch. 20, which is what three's own
 * `textureBicubic` does under a mip chain this texture does not have). Bilinear
 * alone joins the tile centres with straight ramps, so the snapped edge is a
 * polygon with a facet a tile long; the spline bends the ramp through the
 * corners and the edge comes out as a curve.
 */
function bicubic(map: ReturnType<typeof textureNode>, width: number, height: number) {
  const scaled = uv().mul(vec2(width, height)).add(0.5);
  const cell = floor(scaled);
  const t = fract(scaled);
  // The B-spline's four weights, paired into two bilinear taps per axis.
  const w0 = t.oneMinus().pow(3).div(6);
  const w1 = t.pow(3).mul(3).sub(t.pow(2).mul(6)).add(4).div(6);
  const w2 = t.pow(3).mul(-3).add(t.pow(2).mul(3)).add(t.mul(3)).add(1).div(6);
  const w3 = t.pow(3).div(6);
  const g0 = w0.add(w1);
  const g1 = w2.add(w3);
  const h0 = w1.div(g0).sub(1);
  const h1 = w3.div(g1).add(1);
  const texel = vec2(1 / width, 1 / height);
  const at = (dx: typeof h0.x, dy: typeof h0.y) =>
    map.sample(vec2(cell.x.add(dx), cell.y.add(dy)).sub(0.5).mul(texel));
  return g0.y.mul(g0.x.mul(at(h0.x, h0.y)).add(g1.x.mul(at(h1.x, h0.y))))
    .add(g1.y.mul(g0.x.mul(at(h0.x, h1.y)).add(g1.x.mul(at(h1.x, h1.y)))));
}

const FOG_PACK_BYTES = new Uint8Array(4);
const FOG_PACK_I32 = new Int32Array(FOG_PACK_BYTES.buffer);
function packFogPair(r0: number, g0: number, r1: number, g1: number): number {
  FOG_PACK_BYTES[0] = r0;
  FOG_PACK_BYTES[1] = g0;
  FOG_PACK_BYTES[2] = r1;
  FOG_PACK_BYTES[3] = g1;
  return FOG_PACK_I32[0];
}
const FOG_R0 = packFogPair(255, 0, 0, 0);
const FOG_G0 = packFogPair(0, 255, 0, 0);
const FOG_R1 = packFogPair(0, 0, 255, 0);
const FOG_G1 = packFogPair(0, 0, 0, 255);
const FOG_BOTH_EXPLORED = FOG_G0 | FOG_G1;
const FOG_BOTH_VISIBLE = FOG_R0 | FOG_G0 | FOG_R1 | FOG_G1;

/**
 * Fog overlay: a black quad-grid over the ground whose opacity comes from a
 * visibility texture, one texel per tile, filtered across the tiles and
 * snapped at the edge. That is the reference's own mechanism -- AoE2DE's
 * terrain shader reads `g_VisibilityTexture` through a bilinear sampler and
 * shapes the result -- and it is what makes the seen area a rounded shape
 * rather than a staircase of diamonds or a tile-wide gradient. The mesh
 * follows the ground's elevation like the ground itself does, so the fog sits
 * on a hill rather than under it.
 */
export function createFog(state: ReadonlyGameState, player: PlayerId = 1, options?: FogOptions): FogLayer {
  const { width, height } = state;
  const size = width * height;
  const positions = new Float32Array(size * 6 * 3);
  const uvs = new Float32Array(size * 6 * 2);
  let offset = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const raised = (px: number, py: number) => {
        const iso = worldToIso(px, py);
        iso.y += cornerElevation(state, px, py) * ELEVATION_PIXELS;
        // The texel for tile (x, y) is centred at ((x + 0.5) / width, ...), so
        // a corner's UV lands exactly between the up-to-four tiles that meet
        // there and the sampler averages them; clamping at the map's border
        // averages only the tiles that exist rather than a dark rim beyond.
        return { x: iso.x, y: iso.y, u: px / width, v: py / height };
      };
      const north = raised(x, y);
      const west = raised(x + 1, y);
      const south = raised(x + 1, y + 1);
      const east = raised(x, y + 1);
      for (const p of [north, west, south, north, south, east]) {
        positions[offset * 3] = p.x;
        positions[offset * 3 + 1] = p.y;
        positions[offset * 3 + 2] = 0;
        uvs[offset * 2] = p.u;
        uvs[offset * 2 + 1] = p.v;
        offset++;
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));

  // Two bytes a tile: red is seen now, green is ever seen. Both are filtered,
  // so the explored/unseen edge is shaped exactly like the seen/explored one.
  const flags = new Uint8Array(size * 2);
  const flags32 = new Int32Array(flags.buffer, flags.byteOffset, size >>> 1);
  const visibilityTexture = new THREE.DataTexture(flags, width, height, THREE.RGFormat);
  visibilityTexture.magFilter = THREE.LinearFilter;
  visibilityTexture.minFilter = THREE.LinearFilter;
  visibilityTexture.generateMipmaps = false;
  // A row is two bytes a tile, so an odd width is not a multiple of four.
  visibilityTexture.unpackAlignment = 1;

  const material = new THREE.MeshBasicNodeMaterial({
    color: SHROUD_COLOR, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide,
  });
  const sample = bicubic(textureNode(visibilityTexture), width, height);
  // The same curve as `fogAlpha` above; change both or neither.
  const seen = smoothstepNode(FOG_EDGE_INNER, FOG_EDGE_OUTER, sample.r);
  const known = smoothstepNode(FOG_EDGE_INNER, FOG_EDGE_OUTER, sample.g);
  material.opacityNode = known.oneMinus().mul(FOG_UNSEEN)
    .add(known.mul(seen.oneMinus()).mul(FOG_EXPLORED));

  const mesh = new THREE.Mesh(geometry, material);
  // This is ground fog. Bodies are shown as whole sprites according to their
  // anchor's authoritative visibility; a ground contour must not slice a crown.
  mesh.renderOrder = GROUND_FOG_ORDER;
  // Fog geometry is static over the board; freeze local/world matrices.
  mesh.updateMatrix();
  mesh.matrixWorld.copy(mesh.matrix);
  mesh.matrixAutoUpdate = false;
  mesh.matrixWorldAutoUpdate = false;

  const minUploadIntervalMs = options?.minUploadIntervalMs ?? DEFAULT_FOG_UPLOAD_INTERVAL_MS;
  const getNow = options?.now ?? (() => performance.now());
  const scheduleTimer = options?.schedule ?? ((cb: () => void, ms: number) => {
    const id = setTimeout(cb, ms);
    if (typeof (id as { unref?: () => void }).unref === 'function') {
      (id as { unref: () => void }).unref();
    }
    return id;
  });
  const cancelTimer = options?.cancelSchedule ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id));

  let initialized = false;
  let disposed = false;
  let lastState: ReadonlyGameState | undefined;
  let lastVisibleRef: readonly number[] | undefined;
  let lastExploredRef: readonly number[] | undefined;
  let lastTick = -1;
  let lastUploadAt = -Infinity;
  let pendingState: ReadonlyGameState | undefined;
  let trailingTimer: ReturnType<typeof setTimeout> | undefined;

  const pairs = size >>> 1;
  const pairs4 = pairs & ~3;

  const applyUpdate = (current: ReadonlyGameState, now: number) => {
    const { visible, explored } = visibilityFor(current, player);
    let changed = false;
    let p = 0;
    let i = 0;
    // Scan 8 tiles (4 packed 32-bit RG pairs) per iteration with fast paths for
    // uniform unexplored, explored-unseen, and fully-visible spans. Only bumps
    // `needsUpdate` when at least one texel actually flipped.
    for (; p < pairs4; p += 4, i += 8) {
      const v0 = visible[i], v1 = visible[i + 1], v2 = visible[i + 2], v3 = visible[i + 3];
      const v4 = visible[i + 4], v5 = visible[i + 5], v6 = visible[i + 6], v7 = visible[i + 7];
      const e0 = explored[i], e1 = explored[i + 1], e2 = explored[i + 2], e3 = explored[i + 3];
      const e4 = explored[i + 4], e5 = explored[i + 5], e6 = explored[i + 6], e7 = explored[i + 7];
      if ((v0 | v1 | v2 | v3 | v4 | v5 | v6 | v7) === 0) {
        if ((e0 | e1 | e2 | e3 | e4 | e5 | e6 | e7) === 0) {
          if ((flags32[p] | flags32[p + 1] | flags32[p + 2] | flags32[p + 3]) !== 0) {
            flags32[p] = 0;
            flags32[p + 1] = 0;
            flags32[p + 2] = 0;
            flags32[p + 3] = 0;
            changed = true;
          }
          continue;
        }
        if ((e0 & e1 & e2 & e3 & e4 & e5 & e6 & e7) === 1) {
          if (((flags32[p] ^ FOG_BOTH_EXPLORED) | (flags32[p + 1] ^ FOG_BOTH_EXPLORED)
            | (flags32[p + 2] ^ FOG_BOTH_EXPLORED) | (flags32[p + 3] ^ FOG_BOTH_EXPLORED)) !== 0) {
            flags32[p] = FOG_BOTH_EXPLORED;
            flags32[p + 1] = FOG_BOTH_EXPLORED;
            flags32[p + 2] = FOG_BOTH_EXPLORED;
            flags32[p + 3] = FOG_BOTH_EXPLORED;
            changed = true;
          }
          continue;
        }
      } else if ((v0 & v1 & v2 & v3 & v4 & v5 & v6 & v7 & e0 & e1 & e2 & e3 & e4 & e5 & e6 & e7) === 1) {
        if (((flags32[p] ^ FOG_BOTH_VISIBLE) | (flags32[p + 1] ^ FOG_BOTH_VISIBLE)
          | (flags32[p + 2] ^ FOG_BOTH_VISIBLE) | (flags32[p + 3] ^ FOG_BOTH_VISIBLE)) !== 0) {
          flags32[p] = FOG_BOTH_VISIBLE;
          flags32[p + 1] = FOG_BOTH_VISIBLE;
          flags32[p + 2] = FOG_BOTH_VISIBLE;
          flags32[p + 3] = FOG_BOTH_VISIBLE;
          changed = true;
        }
        continue;
      }
      const w0 = (v0 ? FOG_R0 : 0) | (e0 ? FOG_G0 : 0) | (v1 ? FOG_R1 : 0) | (e1 ? FOG_G1 : 0);
      const w1 = (v2 ? FOG_R0 : 0) | (e2 ? FOG_G0 : 0) | (v3 ? FOG_R1 : 0) | (e3 ? FOG_G1 : 0);
      const w2 = (v4 ? FOG_R0 : 0) | (e4 ? FOG_G0 : 0) | (v5 ? FOG_R1 : 0) | (e5 ? FOG_G1 : 0);
      const w3 = (v6 ? FOG_R0 : 0) | (e6 ? FOG_G0 : 0) | (v7 ? FOG_R1 : 0) | (e7 ? FOG_G1 : 0);
      if (((flags32[p] ^ w0) | (flags32[p + 1] ^ w1) | (flags32[p + 2] ^ w2) | (flags32[p + 3] ^ w3)) !== 0) {
        flags32[p] = w0;
        flags32[p + 1] = w1;
        flags32[p + 2] = w2;
        flags32[p + 3] = w3;
        changed = true;
      }
    }
    for (; p < pairs; p++, i += 2) {
      const w = (visible[i] ? FOG_R0 : 0) | (explored[i] ? FOG_G0 : 0)
        | (visible[i + 1] ? FOG_R1 : 0) | (explored[i + 1] ? FOG_G1 : 0);
      if (flags32[p] !== w) {
        flags32[p] = w;
        changed = true;
      }
    }
    if ((size & 1) !== 0) {
      const out = (size - 1) * 2;
      const r = visible[size - 1] ? 255 : 0;
      const g = explored[size - 1] ? 255 : 0;
      if (flags[out] !== r || flags[out + 1] !== g) {
        flags[out] = r;
        flags[out + 1] = g;
        changed = true;
      }
    }
    lastState = current;
    lastVisibleRef = visible;
    lastExploredRef = explored;
    lastTick = current.tick;
    lastUploadAt = now;
    if (changed || !initialized) {
      visibilityTexture.needsUpdate = true;
      initialized = true;
    }
  };

  const update = (current: ReadonlyGameState, force = false) => {
    if (disposed) return;
    const { visible, explored } = visibilityFor(current, player);
    const now = getNow();
    // Always sync immediately on first draw, explicit force, state/array swaps,
    // same-or-earlier tick (unit tests, paused inspection, replay seeks), or
    // once the coalescing window has elapsed (single-step / low-rate ticks).
    const immediate = force
      || !initialized
      || minUploadIntervalMs <= 0
      || current !== lastState
      || visible !== lastVisibleRef
      || explored !== lastExploredRef
      || current.tick <= lastTick
      || (now - lastUploadAt) >= minUploadIntervalMs;

    if (!immediate) {
      pendingState = current;
      if (trailingTimer === undefined) {
        const remaining = Math.max(1, Math.ceil(minUploadIntervalMs - (now - lastUploadAt)));
        trailingTimer = scheduleTimer(() => {
          trailingTimer = undefined;
          const next = pendingState;
          pendingState = undefined;
          if (next && !disposed) applyUpdate(next, getNow());
        }, remaining);
      }
      return;
    }

    if (trailingTimer !== undefined) {
      cancelTimer(trailingTimer);
      trailingTimer = undefined;
    }
    pendingState = undefined;
    applyUpdate(current, now);
  };

  const dispose = () => {
    disposed = true;
    pendingState = undefined;
    if (trailingTimer !== undefined) {
      cancelTimer(trailingTimer);
      trailingTimer = undefined;
    }
    visibilityTexture.dispose();
  };

  update(state, true);
  return { mesh, texture: visibilityTexture, update, dispose };
}
