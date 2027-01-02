/**
 * The aesthetic scatter: the bushes, flowers, dead plants, cacti, stumps and
 * skeletons `Arabia.rms` strews over a board once everything that matters is
 * placed. In the reference they are gaia objects with no collision box and
 * no obstruction class (a cactus has a half-tile box and still no height),
 * so nothing walks round them and nothing gathers them -- they are picture.
 * Here they are picture only: placed by the view from the match seed and the
 * board, drawn as static sprites, and never in `state.entities`, so the
 * simulation, the observation and every checksum are untouched by them.
 *
 * The passes are the script's own `AESTHETIC_FLAT`, `AESTHETIC_GROUPED` and
 * `AESTHETIC_SCATTER` (`<OBJECTS_GENERATION>`, under `AESTHETICS`): pairs
 * three tiles across at twenty tiles' spacing on the biome's `BASE_BLEND_A`
 * ground, pairs at twenty-eight tiles' spacing anywhere, singles at
 * forty-two, all sixteen or twenty-four tiles from a player and four from a
 * wood. Which object each pass strews is the biome's, from `MAP_CONSTANTS`.
 */
import * as THREE from 'three/webgpu';
import {
  attribute, materialColor, materialOpacity, mix, positionLocal, step, texture as textureNode, uniform, uv, vec2,
} from 'three/tsl';
import { groundLayerOrder } from './render-order';
import { ARABIA_BIOMES_LEGACY, selectArabiaBiome, TERRAIN_BEACH, isOpenWater, type BiomeSpec } from '../sim/mapgen';
import { random01, seedFrom } from '../sim/random';
import { isBuilding } from '../sim/data';
import { rulesForPlayer } from '../sim/civilizations';
import type { Entity, ReadonlyGameState, PlayerId } from '../sim/types';
import { visibilityFor } from '../sim/army-teams';
import { getSpatialEntities } from '../sim/visibility';
import { atlasPage, spriteTexture, type Atlas, type ContentAssets, type ImportedTerrain } from './assets';
import { isoDepth, worldToIso } from './iso';
import { interpolatedElevationAt, ELEVATION_PIXELS, FOG_EXPLORED } from './world';

interface Pass {
  /** Which of the biome's three objects. */
  which: 'flat' | 'grouped' | 'scatter';
  /** Objects per group, and the loose radius they spread over. */
  count: number;
  radius: number;
  /** `temp_min_distance_group_placement`: tiles between groups of this pass. */
  spacing: number;
  /** `min_distance_to_players`. */
  fromPlayers: number;
  /** `layer_to_place_on`: only on the biome's BLEND_A ground. */
  onBlendA?: boolean;
}

const PASSES: Pass[] = [
  { which: 'flat', count: 2, radius: 3, spacing: 20, fromPlayers: 16, onBlendA: true },
  { which: 'grouped', count: 2, radius: 3, spacing: 28, fromPlayers: 16 },
  { which: 'scatter', count: 1, radius: 0, spacing: 42, fromPlayers: 24 },
];
/** `avoid_forest_zone 4`. */
const FROM_WOOD = 4;
/** `actor_area_radius` 6 / 4: the ground one group keeps the others off. */
const FROM_OTHERS = 5;

/** The biome a dealt board is dressed in, from its most common ground. */
export function biomeOf(state: ReadonlyGameState): BiomeSpec | undefined {
  // Several new biomes share base100: frequency cannot identify them. The
  // marker is Arabia-only, and matchSeed is the immutable pre-generation seed.
  if (state.mapgenVersion === 1 || state.mapgenVersion === 5) {
    return selectArabiaBiome({ seed: seedFrom(state.matchSeed ^ 0x5ee_d1) });
  }
  const counts = new Map<number, number>();
  for (const id of state.terrain) counts.set(id, (counts.get(id) ?? 0) + 1);
  const ranked = [...counts].sort((a, b) => b[1] - a[1]).map(([id]) => id);
  for (const id of ranked) {
    const biome = ARABIA_BIOMES_LEGACY.find(b => b.base === id);
    if (biome) return biome;
  }
  return undefined;
}

/**
 * The scatter's placements for a board: object key and world position, in a
 * fixed order from the match seed. Exposed for tests; `createScatter` draws
 * them.
 */
export function scatterPlacements(state: ReadonlyGameState): { key: string; x: number; y: number }[] {
  const biome = biomeOf(state);
  if (!biome?.aesthetics) return [];
  const { width, height } = state;
  const rng = { seed: seedFrom((state.matchSeed ?? state.seed) ^ 0xae57) };
  const at = (x: number, y: number) => y * width + x;
  const wood = new Uint8Array(width * height);
  for (const e of state.entities) {
    if (e.kind === 'resource' && e.resourceKind === 'wood') wood[at(Math.floor(e.position.x), Math.floor(e.position.y))] = 1;
  }
  const starts = state.entities.filter(e => e.kind === 'town-center').map(e => e.position);
  const nearWood = (x: number, y: number): boolean => {
    for (let dy = -FROM_WOOD; dy <= FROM_WOOD; dy++) {
      for (let dx = -FROM_WOOD; dx <= FROM_WOOD; dx++) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        if (wood[at(nx, ny)]) return true;
      }
    }
    return false;
  };
  const dry = (x: number, y: number): boolean => {
    if (x < 0 || y < 0 || x >= width || y >= height) return false;
    const id = state.terrain[at(x, y)];
    return !isOpenWater(id) && id !== TERRAIN_BEACH;
  };
  // Every tile once, in the stream's order: the script's own candidate scan.
  const order = Array.from({ length: width * height }, (_, i) => i);
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random01(rng) * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  const groups: { x: number; y: number; spacing: number }[] = [];
  const placed: { key: string; x: number; y: number }[] = [];
  for (const pass of PASSES) {
    const key = biome.aesthetics[pass.which];
    for (const tile of order) {
      const x = tile % width;
      const y = Math.floor(tile / width);
      if (!dry(x, y) || nearWood(x, y)) continue;
      if (pass.onBlendA && state.terrain[tile] !== biome.blendA) continue;
      if (x < 2 || y < 2 || x >= width - 2 || y >= height - 2) continue;
      if (starts.some(s => Math.hypot(x + 0.5 - s.x, y + 0.5 - s.y) < pass.fromPlayers)) continue;
      if (groups.some(g => Math.hypot(g.x - x, g.y - y) < Math.max(FROM_OTHERS, g.spacing === pass.spacing ? pass.spacing : 0))) continue;
      groups.push({ x, y, spacing: pass.spacing });
      let count = 0;
      for (let attempt = 0; attempt < 12 && count < pass.count; attempt++) {
        const ox = x + Math.round((random01(rng) * 2 - 1) * pass.radius);
        const oy = y + Math.round((random01(rng) * 2 - 1) * pass.radius);
        if (!dry(ox, oy) || nearWood(ox, oy)) continue;
        if (starts.some(s => Math.hypot(ox + 0.5 - s.x, oy + 0.5 - s.y) < pass.fromPlayers)) continue;
        if (placed.some(p => Math.floor(p.x) === ox && Math.floor(p.y) === oy)) continue;
        placed.push({ key, x: ox + 0.3 + random01(rng) * 0.4, y: oy + 0.3 + random01(rng) * 0.4 });
        count++;
      }
    }
  }
  return placed;
}

/** DAT terrain plants, independent of RMS aesthetic passes and simulation RNG.
 * Density/1000 and uncentered sub-tile jitter are inferred placement policy;
 * masked-density engine semantics remain recorded separately in the ledger. */
export function terrainPlantPlacements(state: ReadonlyGameState, terrain: Record<string, ImportedTerrain>): { key: string; x: number; y: number; terrainId: number }[] {
  const byId = new Map(Object.values(terrain).map(slot => [slot.terrainId, slot]));
  const placed: { key: string; x: number; y: number; terrainId: number }[] = [];
  for (let tile = 0; tile < state.terrain.length; tile++) {
    for (const row of byId.get(state.terrain[tile])?.scatter ?? []) {
      if (!row.key || row.density <= 0) continue;
      const rng = { seed: seedFrom((state.matchSeed ?? state.seed) ^ Math.imul(tile + 1, 73856093) ^ Math.imul(row.unitId, 19349663)) };
      if (random01(rng) >= Math.min(row.density / 1000, 1)) continue;
      placed.push({ key: row.key, terrainId: state.terrain[tile], x: tile % state.width + (row.centered ? 0.5 : random01(rng)),
        y: Math.floor(tile / state.width) + (row.centered ? 0.5 : random01(rng)) });
    }
  }
  return placed;
}

/** Per-batch instanced scatter metadata exposed on each `InstancedMesh`'s
 * `userData.scatterBatch` for `fillScatter` and test inspection. */
export interface ScatterBatchData {
  readonly page: string;
  readonly shadow: boolean;
  readonly count: number;
  readonly tiles: Int32Array;
  /** Terrain slot id for DAT terrain plants, or -1 for RMS aesthetic scatter. */
  readonly terrainIds: Int32Array;
  /** True when at least one instance in this batch is a DAT terrain plant (`terrainIds[j] >= 0`). */
  readonly hasTerrainPlants: boolean;
  readonly keys: readonly string[];
  readonly uvRectAttr: THREE.InstancedBufferAttribute;
  readonly shadeAttr: THREE.InstancedBufferAttribute;
  readonly mapNode: { value: THREE.Texture };
  readonly redChannelUniform?: { value: number };
}

export interface FillScatterOptions {
  /** Force an immediate rescan, bypassing live-tick coalescing. */
  force?: boolean;
  /** Minimum wall-clock interval (ms) between live-tick scatter rescans. Defaults to 100 ms. */
  minSyncIntervalMs?: number;
  now?: () => number;
  schedule?: (cb: () => void, ms: number) => ReturnType<typeof setTimeout>;
  cancelSchedule?: (id: ReturnType<typeof setTimeout>) => void;
}

export const DEFAULT_SCATTER_SYNC_INTERVAL_MS = 100;

interface ScatterEntry {
  key: string;
  tile: number;
  terrainId: number;
  depth: number;
  w: number;
  h: number;
  px: number;
  py: number;
  left: number;
  bottom: number;
  widthU: number;
  heightV: number;
}

/** 1x1 transparent stand-in until a lazy atlas page arrives. */
const placeholderTexture = (): THREE.DataTexture => {
  const texture = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
};

function samplerDiffers(a: THREE.Texture | null | undefined, b: THREE.Texture): boolean {
  if (!a) return true;
  return a.magFilter !== b.magFilter
    || a.minFilter !== b.minFilter
    || a.wrapS !== b.wrapS
    || a.wrapT !== b.wrapT
    || (a as { wrapR?: unknown }).wrapR !== (b as { wrapR?: unknown }).wrapR
    || a.mapping !== b.mapping
    || a.format !== b.format
    || a.type !== b.type
    || a.generateMipmaps !== b.generateMipmaps
    || a.colorSpace !== b.colorSpace
    || a.anisotropy !== b.anisotropy
    || a.flipY !== b.flipY;
}

/** Scope r180's cached sampler template to the bound page's lifetime (#172). */
function scopePageBindings(material: THREE.Material, current: () => THREE.Texture | null): void {
  const baseKey = material.customProgramCacheKey.bind(material);
  material.customProgramCacheKey = () => `${baseKey()}:scatter-page:${current()?.uuid ?? 'none'}`;
}

/** BC4/RGTC1 (and single-channel Red) shadow masks store coverage in `.r` instead of `.a`. */
function isSingleChannelMask(texture: THREE.Texture): boolean {
  return texture.format === THREE.RED_RGTC1_Format || texture.format === THREE.RedFormat;
}

/** GPU-instanced static scatter batches grouped by (shadow/body layer, atlas page). */
export function createScatter(state: ReadonlyGameState, assets: ContentAssets | undefined): THREE.Group {
  const group = new THREE.Group();
  if (!assets) return group;

  const batches = new Map<string, { page: string; shadow: boolean; entries: ScatterEntry[] }>();
  const placements: ({ key: string; x: number; y: number } | { key: string; x: number; y: number; terrainId: number })[] = [
    ...scatterPlacements(state),
    ...terrainPlantPlacements(state, assets.terrain),
  ];

  for (let p = 0, pLen = placements.length; p < pLen; p++) {
    const placement = placements[p];
    const { key, x, y } = placement;
    const atlases = assets.entities[key]?.atlases;
    if (!atlases?.idle) continue;
    // Use the same variant index for body and shadow, with each layer's own
    // frame box and hotspot. A missing/empty mask never invents a shadow.
    const hash = (Math.imul(Math.floor(x * 7), 73_856_093) ^ Math.imul(Math.floor(y * 7), 19_349_663)) >>> 0;
    const index = hash % atlases.idle.frames.length;
    const iso = worldToIso(x, y);
    iso.y += interpolatedElevationAt(state, x, y) * ELEVATION_PIXELS;
    const tile = Math.floor(y) * state.width + Math.floor(x);
    const depth = isoDepth(x, y);
    const terrainId = 'terrainId' in placement ? placement.terrainId : -1;

    for (let layerIdx = 0; layerIdx < 2; layerIdx++) {
      const shadow = layerIdx === 0;
      const atlas: Atlas | undefined = atlases[shadow ? 'idle-shadow' : 'idle'];
      if (!atlas) continue;
      const frame = atlas.frames[index];
      if (!frame || frame.w === 0 || frame.h === 0) continue;
      const page = atlasPage(atlas, frame);
      const [atlasWidth, atlasHeight] = page.size;
      const insetX = 0.5 / atlasWidth;
      const insetY = 0.5 / atlasHeight;
      const left = frame.x / atlasWidth + insetX;
      const right = (frame.x + frame.w) / atlasWidth - insetX;
      const top = 1 - frame.y / atlasHeight - insetY;
      const bottom = 1 - (frame.y + frame.h) / atlasHeight + insetY;
      const scale = atlas.scale ?? 1;
      const w = frame.w / scale;
      const h = frame.h / scale;
      const px = iso.x + w / 2 - frame.cx / scale;
      const py = iso.y - h / 2 + frame.cy / scale;

      const batchKey = `${shadow ? 'S' : 'B'}:${page.image}`;
      let bucket = batches.get(batchKey);
      if (!bucket) {
        bucket = { page: page.image, shadow, entries: [] };
        batches.set(batchKey, bucket);
      }
      bucket.entries.push({
        key, tile, terrainId, depth, w, h, px, py,
        left, bottom, widthU: right - left, heightV: top - bottom,
      });
    }
  }

  // Deterministic order: shadow batches before body batches, sorted by page.
  const ordered = [...batches.values()].sort((a, b) =>
    Number(b.shadow) - Number(a.shadow) || (a.page < b.page ? -1 : a.page > b.page ? 1 : 0));

  for (const { page, shadow, entries } of ordered) {
    // Back-to-front painter's order within each instanced batch.
    entries.sort((a, b) => a.depth - b.depth || a.tile - b.tile);
    const count = entries.length;
    const geometry = new THREE.PlaneGeometry(1, 1);
    const uvRects = new Float32Array(count * 4);
    const shades = new Float32Array(count); // 0 = hidden until fillScatter applies visibility
    const tiles = new Int32Array(count);
    const terrainIds = new Int32Array(count);
    const keys: string[] = new Array(count);

    const uvRectAttr = new THREE.InstancedBufferAttribute(uvRects, 4);
    const shadeAttr = new THREE.InstancedBufferAttribute(shades, 1);
    shadeAttr.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute('aUvRect', uvRectAttr);
    geometry.setAttribute('aShade', shadeAttr);

    const initialTexture = assets.textures.get(page);
    const uvRect = attribute('aUvRect', 'vec4');
    const shade = attribute('aShade', 'float');
    const visibleMask = step(0.001, shade);
    const sampleUv = vec2(
      uvRect.x.add(uv().x.mul(uvRect.z)),
      uvRect.y.add(uv().y.mul(uvRect.w)),
    );
    const sheet = textureNode(initialTexture ?? placeholderTexture(), sampleUv);
    // Explicit uvNode disables TextureNode.updateMatrix by default in r180;
    // re-enable it so BC1/BC4 compressed textures' repeat.y = -1 / offset.y = 1
    // UV flip applies automatically (setUpdateMatrix exists at runtime in r180
    // but is omitted from @types/three's TextureNode.d.ts).
    (sheet as unknown as { setUpdateMatrix(value: boolean): void }).setUpdateMatrix(true);
    const material = new THREE.MeshBasicNodeMaterial({
      transparent: true, depthWrite: false, depthTest: false,
    });
    // Collapse hidden instances (aShade === 0) in vertex stage so the GPU
    // rasterizer discards zero-area triangles before fragment shading.
    material.positionNode = positionLocal.mul(visibleMask);
    let redChannelUniform: { value: number } | undefined;
    if (shadow) {
      const useRed = uniform(initialTexture && isSingleChannelMask(initialTexture) ? 1 : 0);
      redChannelUniform = useRed;
      const coverage = mix(sheet.a, sheet.r, useRed);
      material.colorNode = materialColor;
      material.opacityNode = coverage.mul(materialOpacity).mul(shade);
    } else {
      material.colorNode = sheet.rgb.mul(materialColor).mul(shade);
      material.opacityNode = sheet.a.mul(materialOpacity).mul(visibleMask);
    }
    scopePageBindings(material, () => sheet.value);

    const mesh = new THREE.InstancedMesh(geometry, material, count);
    const mats = mesh.instanceMatrix.array as Float32Array;
    let firstTerrainId = -1;
    for (let i = 0; i < count; i++) {
      const entry = entries[i];
      const m = i * 16;
      mats[m] = entry.w;
      mats[m + 5] = entry.h;
      mats[m + 10] = 1;
      mats[m + 12] = entry.px;
      mats[m + 13] = entry.py;
      mats[m + 15] = 1;
      const u = i * 4;
      uvRects[u] = entry.left;
      uvRects[u + 1] = entry.bottom;
      uvRects[u + 2] = entry.widthU;
      uvRects[u + 3] = entry.heightV;
      tiles[i] = entry.tile;
      terrainIds[i] = entry.terrainId;
      keys[i] = entry.key;
      if (firstTerrainId < 0 && entry.terrainId >= 0) firstTerrainId = entry.terrainId;
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingBox();
    mesh.computeBoundingSphere();

    mesh.count = 0;
    mesh.visible = false; // fillScatter applies authoritative tile visibility
    mesh.frustumCulled = false;
    // Shadows sit in the ground shadow layer (< GROUND_FOG_ORDER = 900);
    // bodies draw above ground fog (900) and selection rings (950), cleanly
    // beneath dynamic entity bodies (1000..1001).
    mesh.renderOrder = shadow
      ? groundLayerOrder(500, entries[0].depth)
      : groundLayerOrder(990, entries[0].depth);
    mesh.name = `scatter-${shadow ? 'shadow' : 'body'}-${page}`;
    mesh.userData.page = page;
    mesh.userData.shadow = shadow;
    mesh.userData.tile = tiles[0];
    if (firstTerrainId >= 0) mesh.userData.terrainId = firstTerrainId;
    mesh.userData.scatterBatch = {
      page, shadow, count, tiles, terrainIds, hasTerrainPlants: firstTerrainId >= 0, keys, uvRectAttr, shadeAttr,
      mapNode: sheet,
      ...(redChannelUniform ? { redChannelUniform } : {}),
    } satisfies ScatterBatchData;

    // Scatter batches never move; freeze local and world matrices.
    mesh.updateMatrix();
    mesh.matrixWorld.copy(mesh.matrix);
    mesh.matrixAutoUpdate = false;
    mesh.matrixWorldAutoUpdate = false;
    group.add(mesh);
  }

  group.updateMatrix();
  group.matrixWorld.copy(group.matrix);
  group.matrixAutoUpdate = false;
  group.matrixWorldAutoUpdate = false;
  return group;
}

/** Monotonic tile stamp buffer for building/fallow-farm plant covering; avoids
 * per-call Set allocations and hash lookups across 11,000+ scatter instances. */
let coverMarks = new Uint32Array(0);
let coverStamp = 0;

function acquireCoverStamp(size: number): number {
  if (coverMarks.length < size) coverMarks = new Uint32Array(size);
  coverStamp++;
  if (coverStamp === 0 || coverStamp >= 0xffffffff) {
    coverMarks.fill(0);
    coverStamp = 1;
  }
  return coverStamp;
}

interface ScatterSyncState {
  assets: ContentAssets;
  state: ReadonlyGameState;
  player: PlayerId;
  reveal: boolean;
  visibleRef: readonly number[];
  exploredRef: readonly number[];
  terrainRef: readonly number[];
  extraCoveredLen: number;
  lastTick: number;
  lastSyncAt: number;
  lastPending: boolean;
  lastEvictions: number;
  pendingPages: string[];
  trailingTimer?: ReturnType<typeof setTimeout>;
  cancelSchedule?: (id: ReturnType<typeof setTimeout>) => void;
  pendingArgs?: {
    assets: ContentAssets;
    state: ReadonlyGameState;
    player: PlayerId;
    reveal: boolean;
    extraCovered?: readonly { x: number; y: number; radius: number }[];
    nonResourceEntities?: readonly { kind: Entity['kind']; dead?: boolean; owner: Entity['owner']; position: { x: number; y: number }; radius: number; footprint?: { x: number; y: number } }[];
    now: () => number;
  };
}

const scatterSyncCache = new WeakMap<THREE.Group, ScatterSyncState>();

function applyFillScatter(
  group: THREE.Group,
  assets: ContentAssets,
  state: ReadonlyGameState,
  player: PlayerId,
  reveal: boolean,
  extraCovered: readonly { x: number; y: number; radius: number }[] | undefined,
  nonResourceEntities: readonly { kind: Entity['kind']; dead?: boolean; owner: Entity['owner']; position: { x: number; y: number }; radius: number; footprint?: { x: number; y: number } }[] | undefined,
  now: number,
  syncState: ScatterSyncState | undefined,
): boolean {
  const visibility = visibilityFor(state, player);
  const width = state.width;
  const height = state.height;
  const children = group.children;
  const childCount = children.length;

  let anyTerrainPlants = false;
  for (let i = 0; i < childCount; i++) {
    const ud = children[i].userData;
    const batch = ud.scatterBatch as ScatterBatchData | undefined;
    if (batch ? batch.hasTerrainPlants : ud.terrainId !== undefined) {
      anyTerrainPlants = true;
      break;
    }
  }

  // Cover plants under known foundations/farms without leaking unseen enemy
  // construction or demolition through a change in remembered decoration.
  let stamp = 0;
  if (anyTerrainPlants) {
    const cover = (x: number, y: number, rx: number, ry: number) => {
      if (stamp === 0) stamp = acquireCoverStamp(width * height);
      const minY = Math.max(0, Math.floor(y - ry));
      const maxY = Math.min(height, Math.ceil(y + ry));
      const minX = Math.max(0, Math.floor(x - rx));
      const maxX = Math.min(width, Math.ceil(x + rx));
      for (let ty = minY; ty < maxY; ty++) {
        const row = ty * width;
        for (let tx = minX; tx < maxX; tx++) coverMarks[row + tx] = stamp;
      }
    };
    const nonRes = nonResourceEntities ?? getSpatialEntities(state).nonResRefs;
    const visTiles = visibility.visible;
    for (let i = 0, len = nonRes.length; i < len; i++) {
      const entity = nonRes[i];
      if (!isBuilding(entity.kind) || entity.dead) continue;
      const { x, y } = entity.position;
      if (!reveal && entity.owner !== player && !visTiles[Math.floor(y) * width + Math.floor(x)]) continue;
      cover(x, y, entity.footprint?.x ?? entity.radius, entity.footprint?.y ?? entity.radius);
    }
    if (!reveal) {
      const memory = visibility.memory;
      const rulesByOwner: (ReturnType<typeof rulesForPlayer> | undefined)[] = [];
      for (const key in memory) {
        const remembered = memory[key as unknown as number];
        if (!remembered || !isBuilding(remembered.kind) || visTiles[Math.floor(remembered.y) * width + Math.floor(remembered.x)]) continue;
        const owner = remembered.owner;
        let rules = rulesByOwner[owner];
        if (!rules) {
          rules = rulesForPlayer(state, owner);
          rulesByOwner[owner] = rules;
        }
        const radius = rules.buildings[remembered.kind].radius;
        cover(remembered.x, remembered.y, radius, radius);
      }
    }
    if (extraCovered) {
      for (let i = 0, len = extraCovered.length; i < len; i++) {
        const plot = extraCovered[i];
        cover(plot.x, plot.y, plot.radius, plot.radius);
      }
    }
  }

  let pendingTextures = false;
  const pendingPages: string[] = [];
  const shadowStrength = assets.shadows?.strength ?? 1;
  const shadowColor = assets.shadows?.color ?? [0, 0, 0];
  const shadowR = shadowColor[0], shadowG = shadowColor[1], shadowB = shadowColor[2];
  const explored = visibility.explored;
  const visible = visibility.visible;
  const terrain = state.terrain;
  const dimShade = 1 - FOG_EXPLORED;

  for (let i = 0; i < childCount; i++) {
    const child = children[i];
    const ud = child.userData;
    const batch = ud.scatterBatch as ScatterBatchData | undefined;
    if (batch) {
      const mesh = child as THREE.InstancedMesh;
      const { count, tiles, terrainIds, hasTerrainPlants, shadeAttr, shadow, page, mapNode, redChannelUniform } = batch;
      const shades = shadeAttr.array as Float32Array;
      let anyVisible = false;
      let lastVisible = -1;
      let firstVisibleTile = -1;
      let dirty = false;

      if (!hasTerrainPlants) {
        if (reveal) {
          if (count > 0) {
            anyVisible = true;
            firstVisibleTile = tiles[0];
            lastVisible = count - 1;
            for (let j = 0; j < count; j++) {
              if (shades[j] !== 1) {
                shades[j] = 1;
                dirty = true;
              }
            }
          }
        } else if (shadow) {
          for (let j = 0; j < count; j++) {
            const tile = tiles[j];
            const nextShade = explored[tile] ? 1 : 0;
            if (nextShade !== 0) {
              if (!anyVisible) {
                anyVisible = true;
                firstVisibleTile = tile;
              }
              lastVisible = j;
            }
            if (shades[j] !== nextShade) {
              shades[j] = nextShade;
              dirty = true;
            }
          }
        } else {
          for (let j = 0; j < count; j++) {
            const tile = tiles[j];
            let nextShade = 0;
            if (explored[tile]) {
              nextShade = visible[tile] ? 1 : dimShade;
              if (!anyVisible) {
                anyVisible = true;
                firstVisibleTile = tile;
              }
              lastVisible = j;
            }
            if (shades[j] !== nextShade) {
              shades[j] = nextShade;
              dirty = true;
            }
          }
        }
      } else if (shadow) {
        for (let j = 0; j < count; j++) {
          const tile = tiles[j];
          let nextShade = 0;
          if (reveal || explored[tile]) {
            const tId = terrainIds[j];
            if (tId < 0 || ((stamp === 0 || coverMarks[tile] !== stamp) && tId === terrain[tile])) {
              nextShade = 1;
              if (!anyVisible) {
                anyVisible = true;
                firstVisibleTile = tile;
              }
              lastVisible = j;
            }
          }
          if (shades[j] !== nextShade) {
            shades[j] = nextShade;
            dirty = true;
          }
        }
      } else {
        for (let j = 0; j < count; j++) {
          const tile = tiles[j];
          let nextShade = 0;
          if (reveal || explored[tile]) {
            const tId = terrainIds[j];
            if (tId < 0 || ((stamp === 0 || coverMarks[tile] !== stamp) && tId === terrain[tile])) {
              nextShade = reveal || visible[tile] ? 1 : dimShade;
              if (!anyVisible) {
                anyVisible = true;
                firstVisibleTile = tile;
              }
              lastVisible = j;
            }
          }
          if (shades[j] !== nextShade) {
            shades[j] = nextShade;
            dirty = true;
          }
        }
      }

      if (dirty) ud.shadeDirty = true;

      if (!anyVisible) {
        mesh.visible = false;
        mesh.count = 0;
        continue;
      }

      const texture = spriteTexture(assets, page);
      if (!texture) {
        mesh.visible = false;
        mesh.count = 0;
        pendingTextures = true;
        pendingPages.push(page);
        continue;
      }

      const material = mesh.material as THREE.MeshBasicNodeMaterial;
      if (mapNode.value !== texture) {
        const prev = mapNode.value;
        mapNode.value = texture;
        if (redChannelUniform) redChannelUniform.value = isSingleChannelMask(texture) ? 1 : 0;
        if (samplerDiffers(prev, texture)) material.needsUpdate = true;
      }
      if (shadow) {
        // Like entity shadows, these already receive ground fog. The owned mask
        // contains its soft coverage; do not attenuate or dim it a second time.
        if (ud.lastShadowStrength !== shadowStrength || ud.lastShadowR !== shadowR
          || ud.lastShadowG !== shadowG || ud.lastShadowB !== shadowB) {
          material.opacity = shadowStrength;
          material.color.setRGB(shadowR, shadowG, shadowB);
          ud.lastShadowStrength = shadowStrength;
          ud.lastShadowR = shadowR;
          ud.lastShadowG = shadowG;
          ud.lastShadowB = shadowB;
        }
      }
      if (ud.shadeDirty) {
        shadeAttr.needsUpdate = true;
        ud.shadeDirty = false;
      }
      ud.tile = firstVisibleTile;
      mesh.count = lastVisible + 1;
      mesh.visible = true;
      continue;
    }

    // Legacy single-mesh scatter child fallback (e.g. synthetic meshes in unit tests).
    const tile = ud.tile as number;
    if (!reveal && !explored[tile]) { child.visible = false; continue; }
    if (ud.terrainId !== undefined && ((stamp !== 0 && coverMarks[tile] === stamp)
      || ud.terrainId !== terrain[tile])) { child.visible = false; continue; }
    const texture = spriteTexture(assets, ud.page as string);
    if (!texture) { child.visible = false; pendingTextures = true; pendingPages.push(ud.page as string); continue; }
    const material = (child as THREE.Mesh).material as THREE.MeshBasicMaterial;
    if (material.map !== texture) {
      const prev = material.map;
      material.map = texture;
      if (samplerDiffers(prev, texture)) material.needsUpdate = true;
    }
    if (ud.shadow) {
      if (ud.lastShadowStrength !== shadowStrength || ud.lastShadowR !== shadowR
        || ud.lastShadowG !== shadowG || ud.lastShadowB !== shadowB) {
        material.opacity = shadowStrength;
        material.color.setRGB(shadowR, shadowG, shadowB);
        ud.lastShadowStrength = shadowStrength;
        ud.lastShadowR = shadowR;
        ud.lastShadowG = shadowG;
        ud.lastShadowB = shadowB;
      }
    } else {
      const lit = (reveal || visible[tile]) ? 1 : 2;
      if (ud.lastLit !== lit) {
        material.color.setScalar(lit === 1 ? 1 : dimShade);
        ud.lastLit = lit;
      }
    }
    child.visible = true;
  }

  const evictions = assets.spriteResidency?.evictionCount ?? 0;
  const nextSync: ScatterSyncState = syncState ?? {
    assets,
    state,
    player,
    reveal,
    visibleRef: visible,
    exploredRef: explored,
    terrainRef: terrain,
    extraCoveredLen: extraCovered?.length ?? 0,
    lastTick: state.tick,
    lastSyncAt: now,
    lastPending: pendingTextures,
    lastEvictions: evictions,
    pendingPages,
  };
  nextSync.assets = assets;
  nextSync.state = state;
  nextSync.player = player;
  nextSync.reveal = reveal;
  nextSync.visibleRef = visible;
  nextSync.exploredRef = explored;
  nextSync.terrainRef = terrain;
  nextSync.extraCoveredLen = extraCovered?.length ?? 0;
  nextSync.lastTick = state.tick;
  nextSync.lastSyncAt = now;
  nextSync.lastPending = pendingTextures;
  nextSync.lastEvictions = evictions;
  nextSync.pendingPages = pendingPages;
  scatterSyncCache.set(group, nextSync);
  return pendingTextures;
}

function anyPendingPageReady(syncState: ScatterSyncState, assets: ContentAssets): boolean {
  const pages = syncState.pendingPages;
  for (let i = 0, len = pages.length; i < len; i++) {
    if (assets.textures.has(pages[i])) return true;
  }
  return false;
}

/**
 * O(pendingPages) readiness probe for main.ts so paused or steady frames do
 * not re-run full scatter visibility/memory scans while a lazy texture is
 * still downloading (or permanently unavailable), yet bind immediately once a
 * pending page arrives or an eviction occurs (#455).
 */
export function hasScatterPendingReady(
  group: THREE.Group,
  assets: ContentAssets | undefined,
): boolean {
  if (!assets) return false;
  const syncState = scatterSyncCache.get(group);
  if (!syncState) return true;
  if ((assets.spriteResidency?.evictionCount ?? 0) !== syncState.lastEvictions) return true;
  if (!syncState.lastPending) return false;
  return anyPendingPageReady(syncState, assets);
}

/** Whole scenery sprites obey their anchor tile's visibility, just like
 * resource entities. Ground fog no longer doubles as a screen-space cutout.
 * Returns true while any explored scatter sprite still awaits a texture page. */
export function fillScatter(
  group: THREE.Group, assets: ContentAssets | undefined, state: ReadonlyGameState,
  player: PlayerId = 1, reveal = false,
  extraCovered?: readonly { x: number; y: number; radius: number }[],
  nonResourceEntities?: readonly { kind: Entity['kind']; dead?: boolean; owner: Entity['owner']; position: { x: number; y: number }; radius: number; footprint?: { x: number; y: number } }[],
  options?: FillScatterOptions | boolean,
): boolean {
  if (!assets) return false;
  const opts = typeof options === 'boolean' ? { force: options } : options;
  const force = opts?.force ?? false;
  const minSyncIntervalMs = opts?.minSyncIntervalMs ?? DEFAULT_SCATTER_SYNC_INTERVAL_MS;
  const getNow = opts?.now ?? (() => performance.now());
  const now = getNow();
  const visibility = visibilityFor(state, player);
  const syncState = scatterSyncCache.get(group);
  const extraLen = extraCovered?.length ?? 0;

  // Always sync immediately on first sync, forced call, pending lazy textures,
  // state/asset/player/reveal/array/fallow changes, same-or-earlier tick (unit
  // tests & paused inspection), or once the live-tick coalescing window elapses.
  const immediate = force
    || syncState === undefined
    || minSyncIntervalMs <= 0
    || (syncState.lastPending && anyPendingPageReady(syncState, assets))
    || syncState.lastEvictions !== (assets.spriteResidency?.evictionCount ?? 0)
    || syncState.assets !== assets
    || syncState.state !== state
    || syncState.player !== player
    || syncState.reveal !== reveal
    || syncState.visibleRef !== visibility.visible
    || syncState.exploredRef !== visibility.explored
    || syncState.terrainRef !== state.terrain
    || syncState.extraCoveredLen !== extraLen
    || state.tick <= syncState.lastTick
    || (now - syncState.lastSyncAt) >= minSyncIntervalMs;

  if (!immediate) {
    syncState.pendingArgs = { assets, state, player, reveal, extraCovered, nonResourceEntities, now: getNow };
    if (syncState.trailingTimer === undefined) {
      const remaining = Math.max(1, Math.ceil(minSyncIntervalMs - (now - syncState.lastSyncAt)));
      const schedule = opts?.schedule ?? ((cb: () => void, ms: number) => {
        const id = setTimeout(cb, ms);
        if (typeof (id as { unref?: () => void }).unref === 'function') {
          (id as { unref: () => void }).unref();
        }
        return id;
      });
      syncState.cancelSchedule = opts?.cancelSchedule ?? ((id: ReturnType<typeof setTimeout>) => clearTimeout(id));
      syncState.trailingTimer = schedule(() => {
        syncState.trailingTimer = undefined;
        const args = syncState.pendingArgs;
        syncState.pendingArgs = undefined;
        if (args) {
          applyFillScatter(
            group, args.assets, args.state, args.player, args.reveal,
            args.extraCovered, args.nonResourceEntities, args.now(), syncState,
          );
        }
      }, remaining);
    }
    return false;
  }

  if (syncState?.trailingTimer !== undefined) {
    (syncState.cancelSchedule ?? clearTimeout)(syncState.trailingTimer);
    syncState.trailingTimer = undefined;
  }
  if (syncState) syncState.pendingArgs = undefined;

  return applyFillScatter(group, assets, state, player, reveal, extraCovered, nonResourceEntities, now, syncState);
}
