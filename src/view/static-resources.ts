/**
 * Phase 2A GPU-instanced static Gaia resources (trees, gold, stone, berries).
 *
 * Standing static resources make up >95% of all entities on large maps
 * (22,727 trees on 5-player Black Forest, 5,534 on Windsor). Mounting one
 * Three.js `EntityView` per tree causes draw-call bloat and panning allocation
 * churn. This module uploads all standing static resources once into GPU
 * `InstancedMesh` batches using TSL `MeshBasicNodeMaterial`:
 *
 * - Body batches are grouped by `(atlasPage, integerIsoDepth)` sharing ONE
 *   `MeshBasicNodeMaterial` per atlas page, giving exact back-to-front
 *   painter's interleaving (`spriteLayerOrder(depth)`) with dynamic units and
 *   buildings while cutting viewport draw calls by >95%.
 * - Shadow batches are grouped by `(shadowPage, coarseDepthChunk)` sharing ONE
 *   `MeshBasicNodeMaterial` per shadow page (`userData.shadow = true`) and
 *   routed into `buildingShadowPass` (`GROUND_SHADOW_LAYER = 1`) with BC4
 *   `.r` / PNG `.a` coverage parity.
 * - Both live-visible (`aShade = 1`) and fog-remembered (`aShade = 1 - FOG_EXPLORED`
 *   on body, `1` on shadow) standing resources render directly from GPU
 *   batches with zero per-tree `EntityView` allocations. Felled/dying trees,
 *   depleted nodes, and animated fish (`frameSeconds > 0`) stay on `EntityView`.
 */
import * as THREE from 'three/webgpu';
import {
  attribute, materialColor, materialOpacity, mix, positionLocal, step, texture as textureNode, uniform, uv, vec2,
} from 'three/tsl';
import { isFishKind } from '../sim/data';
import { visibilityFor } from '../sim/army-teams';
import { type RememberedEntity } from '../sim/visibility';
import type { Entity, PlayerId, ReadonlyGameState } from '../sim/types';
import { atlasPage, spriteTexture, type Atlas, type ContentAssets } from './assets';
import { scannerSpatialIndex } from './cues';
import { isoDepth, worldToIso } from './iso';
import { groundLayerOrder, spriteLayerOrder } from './render-order';
import { textureOpaqueAt, type SpriteHitBox } from './selection';
import { artKey, entityKey, sceneryVariantIndex, treeIsFelled, type StaticOccluderVisitor } from './sprites';
import type { ViewportIsoBounds } from './unit-motion';
import { ELEVATION_PIXELS, FOG_EXPLORED, interpolatedElevationAt } from './world';

/** Default minimum count used by `main.ts` so tiny synthetic smoke fixtures
 * (e.g. single-tree shadow calibration) keep individual `EntityView`s while
 * every real map runs 100% GPU-instanced. */
export const STATIC_RESOURCE_MIN_COUNT = 4;
/** Coarse depth chunk width (in iso-depth tiles) for commutative ground shadows. */
export const SHADOW_DEPTH_CHUNK = 16;
/** 2-row edge body batching: merges integer depth rows `(2k, 2k+1)` rendered at
 * `2k + 0.5` (or exact `depth` when all entries share one depth). Since trees/mines
 * have collision radius >= 0.4 and units >= 0.2, no unit can stand in `(2k+0.4, 2k+0.6)`
 * in front of row `2k` or behind row `2k+1`, preserving exact isometric y-sort
 * while cutting edge static-resource draw calls in half (#455). */
export const EDGE_BODY_DEPTH_STEP = 2;
/** Depth chunk width for deep-forest interior trees (5x5 tree-surrounded),
 * where every overlapping clearing/edge sprite is >= 4 depth tiles away. */
export const INTERIOR_BODY_DEPTH_CHUNK = 6;

export interface StaticResourceOptions {
  /** Minimum eligible standing static resources required to activate GPU batching (default: 1). */
  minCount?: number;
}

/** Per-batch metadata exposed on each `InstancedMesh`'s `userData.staticResourceBatch` for inspection/tests. */
export interface StaticResourceBatchData {
  readonly page: string;
  readonly shadow: boolean;
  readonly depth: number;
  readonly count: number;
  readonly entityIds: Int32Array;
  readonly tiles: Int32Array;
  readonly uvRectAttr: THREE.InstancedBufferAttribute;
  readonly shadeAttr: THREE.InstancedBufferAttribute;
  readonly mapNode: { value: THREE.Texture };
  readonly redChannelUniform?: { value: number };
}

export interface StaticResourceDebugView {
  body: { mesh: { visible: boolean }; textureImage: string };
  shadow: { mesh: { visible: boolean }; textureImage?: string };
  color: Record<string, never>;
  animationState: string;
  frameIndex: number;
  facing: number;
  fallback: false;
}

export interface StaticResourceStats {
  managedCount: number;
  bodyBatchCount: number;
  shadowBatchCount: number;
  bodyMaterialCount: number;
  shadowMaterialCount: number;
  activeBodyDrawCalls: number;
  activeShadowDrawCalls: number;
  activeBodyInstances: number;
  activeShadowInstances: number;
}

interface PageMaterialState {
  readonly page: string;
  readonly material: THREE.MeshBasicNodeMaterial;
  readonly mapNode: { value: THREE.Texture };
  readonly placeholder: THREE.DataTexture;
  readonly redChannelUniform?: { value: number };
  lastShadowStrength?: number;
  lastShadowR?: number;
  lastShadowG?: number;
  lastShadowB?: number;
}

interface InternalBatch {
  readonly page: string;
  readonly shadow: boolean;
  readonly depth: number;
  readonly maxDepth: number;
  readonly count: number;
  readonly hasWood: boolean;
  readonly minIsoX: number;
  readonly maxIsoX: number;
  readonly minIsoY: number;
  readonly maxIsoY: number;
  readonly entityIds: Int32Array;
  readonly tiles: Int32Array;
  readonly isWood: Uint8Array;
  readonly depths: Float32Array;
  readonly lefts: Float32Array;
  readonly rights: Float32Array;
  readonly bottoms: Float32Array;
  readonly tops: Float32Array;
  readonly shades: Float32Array;
  readonly entities: (Entity | undefined)[];
  readonly uvRectAttr: THREE.InstancedBufferAttribute;
  readonly shadeAttr: THREE.InstancedBufferAttribute;
  readonly pageState: PageMaterialState;
  readonly mesh: THREE.InstancedMesh;
  inViewport: boolean;
  anyVisible: boolean;
  lastVisibleIndex: number;
}

interface StaticResourceRecord {
  readonly id: number;
  readonly tile: number;
  readonly depth: number;
  readonly isWood: boolean;
  readonly artKey: string;
  readonly frameIndex: number;
  readonly bodyPage: string;
  readonly shadowPage?: string;
  readonly px: number;
  readonly py: number;
  readonly w: number;
  readonly h: number;
  readonly uvLeft: number;
  readonly uvRight: number;
  readonly uvTop: number;
  readonly uvBottom: number;
  bodyBatch?: InternalBatch;
  bodyIdx: number;
  shadowBatch?: InternalBatch;
  shadowIdx: number;
}

interface StagedEntry {
  record: StaticResourceRecord;
  px: number;
  py: number;
  w: number;
  h: number;
  left: number;
  bottom: number;
  widthU: number;
  heightV: number;
  entity: Entity;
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
  material.customProgramCacheKey = () => `${baseKey()}:static-res-page:${current()?.uuid ?? 'none'}`;
}

/** BC4/RGTC1 (and single-channel Red) shadow masks store coverage in `.r` instead of `.a`. */
function isSingleChannelMask(texture: THREE.Texture): boolean {
  return texture.format === THREE.RED_RGTC1_Format || texture.format === THREE.RedFormat;
}

/** Whether a live entity is eligible to render via GPU-instanced static resource batches. */
export function isStandingStaticResource(
  state: ReadonlyGameState,
  entity: Entity,
  assets: ContentAssets | undefined,
): boolean {
  if (!assets || entity.kind !== 'resource' || entity.owner !== 0) return false;
  if (entity.dead || (entity.amount ?? 1) <= 0 || isFishKind(entity.node)) return false;
  if (treeIsFelled(state, entity)) return false;
  const key = artKey(assets, entity, entityKey(entity), state.matchSeed ?? 0);
  const imported = assets.entities[key];
  if (!imported) return false;
  const anim = imported.animations.idle;
  const bodyAtlas = imported.atlases.idle;
  if (!anim || anim.frameSeconds !== 0 || (anim.alpha ?? 1) !== 1) return false;
  if (!bodyAtlas || bodyAtlas.frames.length === 0) return false;
  if (imported.animationLayers || imported.annexes?.length || imported.atlases.leap) return false;
  return true;
}

/** Whether a fog-remembered entity snapshot represents a standing static resource. */
export function isRememberedStandingStatic(
  state: ReadonlyGameState,
  remembered: RememberedEntity,
): boolean {
  if (remembered.kind !== 'resource' || remembered.owner !== 0) return false;
  if (isFishKind(remembered.node)) return false;
  if (remembered.amount !== undefined && remembered.amount <= 0) return false;
  if (remembered.resource === 'wood'
    && (remembered.amount ?? 0) < state.rules.nodes.tree.amount) return false;
  return true;
}

function createPageMaterial(
  page: string,
  shadow: boolean,
  initialTexture: THREE.Texture | undefined,
): PageMaterialState {
  const placeholder = placeholderTexture();
  const uvRect = attribute('aUvRect', 'vec4');
  const shade = attribute('aShade', 'float');
  const visibleMask = step(0.001, shade);
  const sampleUv = vec2(
    uvRect.x.add(uv().x.mul(uvRect.z)),
    uvRect.y.add(uv().y.mul(uvRect.w)),
  );
  const sheet = textureNode(initialTexture ?? placeholder, sampleUv);
  // Explicit uvNode disables TextureNode.updateMatrix by default in r180;
  // re-enable it so BC1/BC4 compressed textures' repeat.y = -1 / offset.y = 1
  // UV flip applies automatically.
  (sheet as unknown as { setUpdateMatrix(value: boolean): void }).setUpdateMatrix(true);
  const material = new THREE.MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: false,
  });
  // Collapse hidden/depleted/unexplored instances in vertex stage so the GPU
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
  return {
    page,
    material,
    mapNode: sheet,
    placeholder,
    ...(redChannelUniform ? { redChannelUniform } : {}),
  };
}

function buildInstancedBatch(
  pageState: PageMaterialState,
  shadow: boolean,
  renderDepth: number,
  entries: StagedEntry[],
): InternalBatch {
  entries.sort((a, b) =>
    a.record.depth - b.record.depth
    || a.px - b.px
    || a.record.id - b.record.id);

  const count = entries.length;
  const geometry = new THREE.PlaneGeometry(1, 1);
  const uvRects = new Float32Array(count * 4);
  const shades = new Float32Array(count); // 0 = hidden until sync applies visibility
  const entityIds = new Int32Array(count);
  const tiles = new Int32Array(count);
  const isWood = new Uint8Array(count);
  const depths = new Float32Array(count);
  const lefts = new Float32Array(count);
  const rights = new Float32Array(count);
  const bottoms = new Float32Array(count);
  const tops = new Float32Array(count);
  const entities: (Entity | undefined)[] = new Array(count);

  const uvRectAttr = new THREE.InstancedBufferAttribute(uvRects, 4);
  const shadeAttr = new THREE.InstancedBufferAttribute(shades, 1);
  shadeAttr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('aUvRect', uvRectAttr);
  geometry.setAttribute('aShade', shadeAttr);

  const mesh = new THREE.InstancedMesh(geometry, pageState.material, count);
  const mats = mesh.instanceMatrix.array as Float32Array;

  let minIsoX = Infinity;
  let maxIsoX = -Infinity;
  let minIsoY = Infinity;
  let maxIsoY = -Infinity;
  let maxDepth = -Infinity;
  let hasWood = false;

  for (let i = 0; i < count; i++) {
    const entry = entries[i];
    const rec = entry.record;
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

    const halfW = entry.w * 0.5;
    const halfH = entry.h * 0.5;
    const l = entry.px - halfW;
    const r = entry.px + halfW;
    const b = entry.py - halfH;
    const t = entry.py + halfH;
    if (l < minIsoX) minIsoX = l;
    if (r > maxIsoX) maxIsoX = r;
    if (b < minIsoY) minIsoY = b;
    if (t > maxIsoY) maxIsoY = t;
    if (rec.depth > maxDepth) maxDepth = rec.depth;
    if (rec.isWood) hasWood = true;

    entityIds[i] = rec.id;
    tiles[i] = rec.tile;
    isWood[i] = rec.isWood ? 1 : 0;
    depths[i] = rec.depth;
    lefts[i] = l;
    rights[i] = r;
    bottoms[i] = b;
    tops[i] = t;
    entities[i] = entry.entity;
  }

  mesh.instanceMatrix.needsUpdate = true;
  mesh.computeBoundingBox();
  mesh.computeBoundingSphere();
  mesh.count = 0;
  mesh.visible = false;
  mesh.frustumCulled = false;
  mesh.renderOrder = shadow
    ? groundLayerOrder(500, renderDepth)
    : spriteLayerOrder(renderDepth);
  mesh.name = `static-res-${shadow ? 'shadow' : 'body'}-${renderDepth}-${pageState.page}`;
  mesh.userData.page = pageState.page;
  mesh.userData.shadow = shadow;
  mesh.userData.staticResourceBatch = {
    page: pageState.page,
    shadow,
    depth: renderDepth,
    count,
    entityIds,
    tiles,
    uvRectAttr,
    shadeAttr,
    mapNode: pageState.mapNode,
    ...(pageState.redChannelUniform ? { redChannelUniform: pageState.redChannelUniform } : {}),
  } satisfies StaticResourceBatchData;

  mesh.updateMatrix();
  mesh.matrixWorld.copy(mesh.matrix);
  mesh.matrixAutoUpdate = false;
  mesh.matrixWorldAutoUpdate = false;

  const batch: InternalBatch = {
    page: pageState.page,
    shadow,
    depth: renderDepth,
    maxDepth,
    count,
    hasWood,
    minIsoX,
    maxIsoX,
    minIsoY,
    maxIsoY,
    entityIds,
    tiles,
    isWood,
    depths,
    lefts,
    rights,
    bottoms,
    tops,
    shades,
    entities,
    uvRectAttr,
    shadeAttr,
    pageState,
    mesh,
    inViewport: false,
    anyVisible: false,
    lastVisibleIndex: -1,
  };

  for (let i = 0; i < count; i++) {
    const rec = entries[i].record;
    if (shadow) {
      rec.shadowBatch = batch;
      rec.shadowIdx = i;
    } else {
      rec.bodyBatch = batch;
      rec.bodyIdx = i;
    }
  }
  return batch;
}

export class StaticResourceLayer {
  readonly group = new THREE.Group();
  private readonly records = new Map<number, StaticResourceRecord>();
  private readonly bodyBatches: InternalBatch[] = [];
  private readonly shadowBatches: InternalBatch[] = [];
  private readonly bodyPages = new Map<string, PageMaterialState>();
  private readonly shadowPages = new Map<string, PageMaterialState>();
  private readonly liveById = new Map<number, Entity>();
  private readonly unmanagedResources: Entity[] = [];
  readonly viewportFallbackLive: Entity[] = [];
  private readonly pendingPages = new Set<string>();
  private lastLiveGame: ReadonlyGameState | undefined;
  private lastResLen = -1;
  private lastResFirst: Entity | undefined;
  private lastResLast: Entity | undefined;
  private pendingTextures = false;
  private _shadowVersion = 0;
  private readonly resolvedTextures = new Map<string, THREE.Texture | undefined>();

  constructor(
    state: ReadonlyGameState,
    assets: ContentAssets | undefined,
    options: StaticResourceOptions = {},
  ) {
    this.group.name = 'static-resources';
    this.group.updateMatrix();
    this.group.matrixWorld.copy(this.group.matrix);
    this.group.matrixAutoUpdate = false;
    this.group.matrixWorldAutoUpdate = false;

    if (!assets) return;
    const minCount = options.minCount ?? 1;
    const salt = state.matchSeed ?? 0;
    const mapW = state.width;
    const mapH = state.height;
    const resRefs = scannerSpatialIndex(state).resRefs;

    interface Candidate {
      entity: Entity;
      artKey: string;
      frameIndex: number;
      bodyAtlas: Atlas;
      shadowAtlas?: Atlas;
    }
    const candidates: Candidate[] = [];
    const woodGrid = new Uint8Array(mapW * mapH);
    for (let i = 0, len = resRefs.length; i < len; i++) {
      const entity = resRefs[i];
      if (!isStandingStaticResource(state, entity, assets)) continue;
      const key = artKey(assets, entity, entityKey(entity), salt);
      const imported = assets.entities[key]!;
      const bodyAtlas = imported.atlases.idle;
      const frameIndex = sceneryVariantIndex(entity.id, entity.position.x, entity.position.y, salt, bodyAtlas.framesInFile);
      const bodyFrame = bodyAtlas.frames[Math.min(frameIndex, bodyAtlas.frames.length - 1)];
      if (!bodyFrame || bodyFrame.w === 0 || bodyFrame.h === 0) continue;
      if (entity.resourceKind === 'wood') {
        const tx = Math.floor(entity.position.x);
        const ty = Math.floor(entity.position.y);
        if (tx >= 0 && ty >= 0 && tx < mapW && ty < mapH) woodGrid[ty * mapW + tx] = 1;
      }
      candidates.push({
        entity,
        artKey: key,
        frameIndex,
        bodyAtlas,
        shadowAtlas: imported.atlases['idle-shadow'],
      });
    }

    if (candidates.length < minCount) return;

    const isDeepForestInterior = (tx: number, ty: number): boolean => {
      if (tx < 2 || ty < 2 || tx >= mapW - 2 || ty >= mapH - 2) return false;
      for (let dy = -2; dy <= 2; dy++) {
        const row = (ty + dy) * mapW;
        for (let dx = -2; dx <= 2; dx++) {
          if (woodGrid[row + tx + dx] === 0) return false;
        }
      }
      return true;
    };

    const bodyBuckets = new Map<string, { page: string; minDepth: number; maxDepth: number; interior: boolean; entries: StagedEntry[] }>();
    const shadowBuckets = new Map<string, { page: string; chunk: number; minDepth: number; entries: StagedEntry[] }>();

    for (let i = 0, len = candidates.length; i < len; i++) {
      const { entity, artKey: resolvedKey, frameIndex, bodyAtlas, shadowAtlas } = candidates[i];
      const { x, y } = entity.position;
      const iso = worldToIso(x, y);
      const raise = interpolatedElevationAt(state, x, y) * ELEVATION_PIXELS;
      const tx = Math.floor(x);
      const ty = Math.floor(y);
      const tile = ty * mapW + tx;
      const depth = isoDepth(x, y);
      const isWood = entity.resourceKind === 'wood';

      const bodyFrame = bodyAtlas.frames[Math.min(frameIndex, bodyAtlas.frames.length - 1)];
      const bodyPage = atlasPage(bodyAtlas, bodyFrame);
      const [bw, bh] = bodyPage.size;
      const bInsetX = 0.5 / bw;
      const bInsetY = 0.5 / bh;
      const bLeft = bodyFrame.x / bw + bInsetX;
      const bRight = (bodyFrame.x + bodyFrame.w) / bw - bInsetX;
      const bTop = 1 - bodyFrame.y / bh - bInsetY;
      const bBottom = 1 - (bodyFrame.y + bodyFrame.h) / bh + bInsetY;
      const bScale = bodyAtlas.scale ?? 1;
      const w = bodyFrame.w / bScale;
      const h = bodyFrame.h / bScale;
      const px = iso.x + w / 2 - bodyFrame.cx / bScale;
      const py = iso.y + raise - h / 2 + bodyFrame.cy / bScale;

      let shadowPageName: string | undefined;
      let shadowStaged: Omit<StagedEntry, 'record'> | undefined;
      if (shadowAtlas && shadowAtlas.frames.length > 0) {
        const sFrame = shadowAtlas.frames[Math.min(frameIndex, shadowAtlas.frames.length - 1)];
        if (sFrame && sFrame.w > 0 && sFrame.h > 0) {
          const sPage = atlasPage(shadowAtlas, sFrame);
          shadowPageName = sPage.image;
          const [swAtlas, shAtlas] = sPage.size;
          const sInsetX = 0.5 / swAtlas;
          const sInsetY = 0.5 / shAtlas;
          const sLeft = sFrame.x / swAtlas + sInsetX;
          const sRight = (sFrame.x + sFrame.w) / swAtlas - sInsetX;
          const sTop = 1 - sFrame.y / shAtlas - sInsetY;
          const sBottom = 1 - (sFrame.y + sFrame.h) / shAtlas + sInsetY;
          const sScale = shadowAtlas.scale ?? 1;
          const sw = sFrame.w / sScale;
          const sh = sFrame.h / sScale;
          const spx = iso.x + sw / 2 - sFrame.cx / sScale;
          const spy = iso.y + raise - sh / 2 + sFrame.cy / sScale;
          shadowStaged = {
            px: spx, py: spy, w: sw, h: sh,
            left: sLeft, bottom: sBottom, widthU: sRight - sLeft, heightV: sTop - sBottom,
            entity,
          };
        }
      }

      const record: StaticResourceRecord = {
        id: entity.id,
        tile,
        depth,
        isWood,
        artKey: resolvedKey,
        frameIndex,
        bodyPage: bodyPage.image,
        shadowPage: shadowPageName,
        px, py, w, h,
        uvLeft: bLeft, uvRight: bRight, uvTop: bTop, uvBottom: bBottom,
        bodyIdx: -1,
        shadowIdx: -1,
      };
      this.records.set(entity.id, record);
      this.liveById.set(entity.id, entity);

      let bodyKey: string;
      let interior = false;
      const roundedDepth = Math.round(depth);
      if (isWood && isDeepForestInterior(tx, ty)) {
        const chunk = Math.floor(roundedDepth / INTERIOR_BODY_DEPTH_CHUNK);
        bodyKey = `I:${chunk}:${bodyPage.image}`;
        interior = true;
      } else {
        const band = Math.floor(roundedDepth / EDGE_BODY_DEPTH_STEP);
        bodyKey = `E:${band}:${bodyPage.image}`;
      }
      let bodyBucket = bodyBuckets.get(bodyKey);
      if (!bodyBucket) {
        bodyBucket = { page: bodyPage.image, minDepth: roundedDepth, maxDepth: roundedDepth, interior, entries: [] };
        bodyBuckets.set(bodyKey, bodyBucket);
      } else {
        if (roundedDepth < bodyBucket.minDepth) bodyBucket.minDepth = roundedDepth;
        if (roundedDepth > bodyBucket.maxDepth) bodyBucket.maxDepth = roundedDepth;
      }
      bodyBucket.entries.push({
        record, px, py, w, h,
        left: bLeft, bottom: bBottom, widthU: bRight - bLeft, heightV: bTop - bBottom,
        entity,
      });

      if (shadowPageName && shadowStaged) {
        const chunk = Math.floor(depth / SHADOW_DEPTH_CHUNK);
        const shadowKey = `${chunk}:${shadowPageName}`;
        let shadowBucket = shadowBuckets.get(shadowKey);
        if (!shadowBucket) {
          shadowBucket = { page: shadowPageName, chunk, minDepth: depth, entries: [] };
          shadowBuckets.set(shadowKey, shadowBucket);
        }
        if (depth < shadowBucket.minDepth) shadowBucket.minDepth = depth;
        shadowBucket.entries.push({ record, ...shadowStaged });
      }
    }

    const orderedShadows = [...shadowBuckets.values()].sort((a, b) =>
      a.chunk - b.chunk || (a.page < b.page ? -1 : a.page > b.page ? 1 : 0));
    for (const { page, minDepth, entries } of orderedShadows) {
      let pageState = this.shadowPages.get(page);
      if (!pageState) {
        pageState = createPageMaterial(page, true, assets.textures.get(page));
        this.shadowPages.set(page, pageState);
      }
      const batch = buildInstancedBatch(pageState, true, minDepth, entries);
      this.shadowBatches.push(batch);
      this.group.add(batch.mesh);
    }

    const orderedBodies = [...bodyBuckets.values()]
      .map(bucket => ({
        ...bucket,
        renderDepth: (bucket.minDepth + bucket.maxDepth) * 0.5,
      }))
      .sort((a, b) =>
        a.renderDepth - b.renderDepth || (a.page < b.page ? -1 : a.page > b.page ? 1 : 0));
    for (const { page, renderDepth, entries } of orderedBodies) {
      let pageState = this.bodyPages.get(page);
      if (!pageState) {
        pageState = createPageMaterial(page, false, assets.textures.get(page));
        this.bodyPages.set(page, pageState);
      }
      const batch = buildInstancedBatch(pageState, false, renderDepth, entries);
      this.bodyBatches.push(batch);
      this.group.add(batch.mesh);
    }

    for (let i = 0, rLen = resRefs.length; i < rLen; i++) {
      const entity = resRefs[i];
      if (!this.records.has(entity.id)) this.unmanagedResources.push(entity);
    }
    this.recordLiveSignature(state, resRefs);
  }

  get size(): number {
    return this.records.size;
  }

  has(entityId: number): boolean {
    return this.records.has(entityId);
  }

  /** Whether this layer owns rendering for the given live entity right now. */
  handlesLive(state: ReadonlyGameState, entity: Entity): boolean {
    if (this.records.size === 0 || entity.kind !== 'resource' || entity.owner !== 0) return false;
    if (!this.records.has(entity.id)) return false;
    return !entity.dead && (entity.amount ?? 1) > 0 && !treeIsFelled(state, entity);
  }

  /** Whether this layer owns rendering for the given fog-remembered entity right now. */
  handlesRemembered(state: ReadonlyGameState, remembered: RememberedEntity): boolean {
    if (this.records.size === 0 || remembered.kind !== 'resource' || remembered.owner !== 0) return false;
    if (!this.records.has(remembered.id)) return false;
    return isRememberedStandingStatic(state, remembered);
  }

  get shadowVersion(): number {
    return this._shadowVersion;
  }

  invalidate(): void {
    this.lastLiveGame = undefined;
    this.lastResLen = -1;
    this.lastResFirst = undefined;
    this.lastResLast = undefined;
    this.pendingTextures = true;
    this._shadowVersion++;
  }

  private recordLiveSignature(state: ReadonlyGameState, resRefs: readonly Entity[]): void {
    const rLen = resRefs.length;
    this.lastLiveGame = state;
    this.lastResLen = rLen;
    this.lastResFirst = resRefs[0];
    this.lastResLast = resRefs[rLen - 1];
  }

  /**
   * Refresh live entity pointers only when the resource roster itself changes
   * (never on `state.nextId` or unit/projectile spawns, #455).
   */
  private syncLivePointers(state: ReadonlyGameState): void {
    const resRefs = scannerSpatialIndex(state).resRefs;
    const rLen = resRefs.length;
    if (this.lastLiveGame === state && this.lastResLen === rLen
      && this.lastResFirst === resRefs[0] && this.lastResLast === resRefs[rLen - 1]) {
      return;
    }
    this.recordLiveSignature(state, resRefs);
    this.liveById.clear();
    this.unmanagedResources.length = 0;
    for (let i = 0; i < rLen; i++) {
      const entity = resRefs[i];
      if (this.records.has(entity.id)) this.liveById.set(entity.id, entity);
      else this.unmanagedResources.push(entity);
    }
    for (let b = 0, bLen = this.bodyBatches.length; b < bLen; b++) {
      const batch = this.bodyBatches[b];
      const ids = batch.entityIds;
      const refs = batch.entities;
      for (let j = 0; j < batch.count; j++) refs[j] = this.liveById.get(ids[j]);
    }
    for (let b = 0, bLen = this.shadowBatches.length; b < bLen; b++) {
      const batch = this.shadowBatches[b];
      const ids = batch.entityIds;
      const refs = batch.entities;
      for (let j = 0; j < batch.count; j++) refs[j] = this.liveById.get(ids[j]);
    }
  }

  /** Resources in `state` not managed by GPU batches (e.g. animated fish). */
  getUnmanagedResources(state: ReadonlyGameState): readonly Entity[] {
    this.syncLivePointers(state);
    return this.unmanagedResources;
  }

  /** O(pendingPages) readiness check so main.ts re-syncs promptly once a cold
   * static-resource texture finishes loading without spinning every frame. */
  hasPendingTextureReady(assets: ContentAssets | undefined): boolean {
    if (!assets || !this.pendingTextures) return false;
    if (this.pendingPages.size === 0) return true;
    for (const page of this.pendingPages) {
      if (assets.textures.has(page)) return true;
    }
    return false;
  }

  /**
   * Synchronize GPU instance shade buffers, lazy page bindings, and viewport
   * batch visibility. Returns `true` while any visible page awaits texture load.
   */
  sync(
    state: ReadonlyGameState,
    assets: ContentAssets | undefined,
    player: PlayerId = 1,
    reveal = false,
    viewportBounds?: ViewportIsoBounds,
  ): boolean {
    this.viewportFallbackLive.length = 0;
    if (this.records.size === 0 || !assets) return false;
    this.syncLivePointers(state);

    const visibility = visibilityFor(state, player);
    const explored = visibility.explored;
    const visible = visibility.visible;
    const memory = visibility.memory;
    const dimShade = 1 - FOG_EXPLORED;
    const treeFullAmount = state.rules.nodes.tree.amount;
    const shadowStrength = assets.shadows?.strength ?? 1;
    const shadowColor = assets.shadows?.color ?? [0, 0, 0];
    const shadowR = shadowColor[0], shadowG = shadowColor[1], shadowB = shadowColor[2];
    const hasVp = viewportBounds !== undefined;
    const vpMinX = hasVp ? viewportBounds.minX : -Infinity;
    const vpMaxX = hasVp ? viewportBounds.maxX : Infinity;
    const vpMinY = hasVp ? viewportBounds.minY : -Infinity;
    const vpMaxY = hasVp ? viewportBounds.maxY : Infinity;

    const resolvedTextures = this.resolvedTextures;
    resolvedTextures.clear();
    const resolvePageTexture = (page: string): THREE.Texture | undefined => {
      if (resolvedTextures.has(page)) return resolvedTextures.get(page);
      const tex = spriteTexture(assets, page);
      resolvedTextures.set(page, tex);
      return tex;
    };

    let pending = false;
    this.pendingPages.clear();
    let shadowChanged = false;
    const fallbackLive = this.viewportFallbackLive;

    const updateBatches = (batches: readonly InternalBatch[], shadow: boolean): void => {
      for (let b = 0, bLen = batches.length; b < bLen; b++) {
        const batch = batches[b];
        const mesh = batch.mesh;
        const prevVisible = mesh.visible;
        const prevCount = mesh.count;
        const inVp = !hasVp || (
          batch.maxIsoX >= vpMinX && batch.minIsoX <= vpMaxX
          && batch.maxIsoY >= vpMinY && batch.minIsoY <= vpMaxY
        );
        batch.inViewport = inVp;
        if (!inVp) {
          if (shadow && (prevVisible || prevCount !== 0)) shadowChanged = true;
          mesh.visible = false;
          mesh.count = 0;
          continue;
        }

        const { count, entityIds, tiles, isWood, lefts, rights, bottoms, tops, shades, entities, shadeAttr, pageState } = batch;
        let anyVisible = false;
        let lastVisible = -1;
        let dirty = false;

        for (let j = 0; j < count; j++) {
          let nextShade = 0;
          if (!hasVp || (rights[j] >= vpMinX && lefts[j] <= vpMaxX && tops[j] >= vpMinY && bottoms[j] <= vpMaxY)) {
            const tile = tiles[j];
            if (reveal || visible[tile] === 1) {
              const live = entities[j];
              if (live && !live.dead && (live.amount ?? 1) > 0
                && (isWood[j] === 0 || (live.amount ?? 0) >= treeFullAmount)) {
                nextShade = 1;
              } else if (!shadow && live && (!live.dead || (live.decayTicks ?? 0) > 0 || (live.amount ?? 0) > 0)) {
                fallbackLive.push(live);
              }
            } else if (explored[tile] === 1) {
              const mem = memory[entityIds[j]];
              if (mem && mem.kind === 'resource' && mem.owner === 0
                && (mem.amount === undefined || mem.amount > 0)
                && (isWood[j] === 0 || (mem.amount ?? 0) >= treeFullAmount)) {
                nextShade = shadow ? 1 : dimShade;
              }
            }
          }
          if (nextShade > 0) {
            anyVisible = true;
            lastVisible = j;
          }
          if (shades[j] !== nextShade) {
            shades[j] = nextShade;
            dirty = true;
          }
        }

        batch.anyVisible = anyVisible;
        batch.lastVisibleIndex = lastVisible;
        if (dirty) {
          shadeAttr.needsUpdate = true;
          if (shadow && anyVisible) shadowChanged = true;
        }

        if (!anyVisible) {
          if (shadow && (prevVisible || prevCount !== 0)) shadowChanged = true;
          mesh.visible = false;
          mesh.count = 0;
          continue;
        }

        const texture = resolvePageTexture(batch.page);
        if (!texture) {
          if (shadow && (prevVisible || prevCount !== 0)) shadowChanged = true;
          mesh.visible = false;
          mesh.count = 0;
          pending = true;
          this.pendingPages.add(batch.page);
          continue;
        }

        if (pageState.mapNode.value !== texture) {
          const prevTex = pageState.mapNode.value;
          pageState.mapNode.value = texture;
          if (pageState.redChannelUniform) {
            pageState.redChannelUniform.value = isSingleChannelMask(texture) ? 1 : 0;
          }
          if (samplerDiffers(prevTex, texture)) pageState.material.needsUpdate = true;
          if (shadow) shadowChanged = true;
        }
        if (shadow) {
          if (pageState.lastShadowStrength !== shadowStrength
            || pageState.lastShadowR !== shadowR
            || pageState.lastShadowG !== shadowG
            || pageState.lastShadowB !== shadowB) {
            pageState.material.opacity = shadowStrength;
            pageState.material.color.setRGB(shadowR, shadowG, shadowB);
            pageState.lastShadowStrength = shadowStrength;
            pageState.lastShadowR = shadowR;
            pageState.lastShadowG = shadowG;
            pageState.lastShadowB = shadowB;
            shadowChanged = true;
          }
        }

        const nextCount = lastVisible + 1;
        if (shadow && (!prevVisible || prevCount !== nextCount)) shadowChanged = true;
        mesh.count = nextCount;
        mesh.visible = true;
      }
    };

    updateBatches(this.shadowBatches, true);
    if (shadowChanged) this._shadowVersion++;
    updateBatches(this.bodyBatches, false);
    this.pendingTextures = pending;
    return pending;
  }

  get hasPendingTextures(): boolean {
    return this.pendingTextures;
  }

  /**
   * Pixel-accurate sprite hit box for click picking (`pickEntity`), preserving
   * exact BC1/PNG alpha testing over standing live and remembered resources.
   */
  hitBoxesFor(
    entityId: number,
    assets: ContentAssets | undefined,
    remembered = false,
  ): readonly SpriteHitBox[] | undefined {
    const rec = this.records.get(entityId);
    if (!rec?.bodyBatch) return undefined;
    const batch = rec.bodyBatch;
    if (!batch.inViewport) return undefined;
    const shade = batch.shades[rec.bodyIdx];
    const matches = remembered ? (shade > 0 && shade < 0.999) : shade >= 0.999;
    if (!matches) return undefined;
    const texture = assets?.textures.get(rec.bodyPage);
    return [{
      x: rec.px,
      y: rec.py,
      width: rec.w,
      height: rec.h,
      ...(texture ? {
        opaqueAt: (isoX: number, isoY: number) => textureOpaqueAt(
          texture, rec.uvLeft, rec.uvRight, rec.uvTop, rec.uvBottom,
          rec.px, rec.py, rec.w, rec.h, isoX, isoY,
        ),
      } : {}),
    }];
  }

  /**
   * Zero-allocation wood-tree occluder visitor passed to `updateOcclusion` so
   * units walking behind GPU-instanced trees retain exact contour silhouettes.
   */
  readonly visitWoodOccluders: StaticOccluderVisitor = (minX, maxX, minY, maxY, minDepth, visit) => {
    const batches = this.bodyBatches;
    for (let b = 0, bLen = batches.length; b < bLen; b++) {
      const batch = batches[b];
      if (!batch.hasWood || !batch.mesh.visible || batch.maxDepth <= minDepth) continue;
      if (batch.maxIsoX <= minX || batch.minIsoX >= maxX
        || batch.maxIsoY <= minY || batch.minIsoY >= maxY) continue;
      const limit = batch.mesh.count;
      const isWood = batch.isWood;
      const shades = batch.shades;
      const depths = batch.depths;
      const lefts = batch.lefts;
      const rights = batch.rights;
      const bottoms = batch.bottoms;
      const tops = batch.tops;
      for (let j = 0; j < limit; j++) {
        if (isWood[j] !== 1 || shades[j] < 0.999) continue;
        const depth = depths[j];
        if (depth <= minDepth) continue;
        visit(depth, lefts[j], rights[j], bottoms[j], tops[j]);
      }
    }
  };

  /** Read-only debug view descriptor for `/__debug` `entities` queries. */
  debugView(key: string): StaticResourceDebugView | undefined {
    if (this.records.size === 0 || key.length < 2) return undefined;
    const prefix = key[0];
    if (prefix !== 'e' && prefix !== 'm') return undefined;
    const id = Number(key.slice(1));
    if (!Number.isInteger(id)) return undefined;
    const rec = this.records.get(id);
    if (!rec?.bodyBatch) return undefined;
    const batch = rec.bodyBatch;
    if (!batch.inViewport) return undefined;
    const shade = batch.shades[rec.bodyIdx];
    const remembered = prefix === 'm';
    const active = remembered ? (shade > 0 && shade < 0.999) : shade >= 0.999;
    if (!active) return undefined;
    const bodyVisible = batch.mesh.visible && rec.bodyIdx < batch.mesh.count;
    const shadowBatch = rec.shadowBatch;
    const shadowVisible = shadowBatch !== undefined
      && shadowBatch.mesh.visible
      && rec.shadowIdx < shadowBatch.mesh.count
      && shadowBatch.shades[rec.shadowIdx] > 0;
    return {
      body: { mesh: { visible: bodyVisible }, textureImage: rec.bodyPage },
      shadow: { mesh: { visible: shadowVisible }, ...(rec.shadowPage ? { textureImage: rec.shadowPage } : {}) },
      color: {},
      animationState: `${rec.artKey}/idle`,
      frameIndex: rec.frameIndex,
      facing: 0,
      fallback: false,
    };
  }

  /** Summary metrics for tests and diagnostics. */
  stats(): StaticResourceStats {
    let activeBodyDrawCalls = 0;
    let activeBodyInstances = 0;
    for (let i = 0; i < this.bodyBatches.length; i++) {
      const b = this.bodyBatches[i];
      if (b.mesh.visible && b.mesh.count > 0) {
        activeBodyDrawCalls++;
        for (let j = 0; j < b.mesh.count; j++) if (b.shades[j] > 0) activeBodyInstances++;
      }
    }
    let activeShadowDrawCalls = 0;
    let activeShadowInstances = 0;
    for (let i = 0; i < this.shadowBatches.length; i++) {
      const b = this.shadowBatches[i];
      if (b.mesh.visible && b.mesh.count > 0) {
        activeShadowDrawCalls++;
        for (let j = 0; j < b.mesh.count; j++) if (b.shades[j] > 0) activeShadowInstances++;
      }
    }
    return {
      managedCount: this.records.size,
      bodyBatchCount: this.bodyBatches.length,
      shadowBatchCount: this.shadowBatches.length,
      bodyMaterialCount: this.bodyPages.size,
      shadowMaterialCount: this.shadowPages.size,
      activeBodyDrawCalls,
      activeShadowDrawCalls,
      activeBodyInstances,
      activeShadowInstances,
    };
  }

  /** Release geometries, materials, and placeholder textures owned by this layer (never touches `assets.textures`). */
  dispose(): void {
    for (const batch of this.bodyBatches) batch.mesh.geometry.dispose();
    for (const batch of this.shadowBatches) batch.mesh.geometry.dispose();
    for (const state of this.bodyPages.values()) {
      state.material.dispose();
      state.placeholder.dispose();
    }
    for (const state of this.shadowPages.values()) {
      state.material.dispose();
      state.placeholder.dispose();
    }
    this.group.clear();
    this.bodyBatches.length = 0;
    this.shadowBatches.length = 0;
    this.bodyPages.clear();
    this.shadowPages.clear();
    this.records.clear();
    this.liveById.clear();
    this.resolvedTextures.clear();
    this._shadowVersion++;
  }
}

export function createStaticResources(
  state: ReadonlyGameState,
  assets: ContentAssets | undefined,
  options?: StaticResourceOptions,
): StaticResourceLayer {
  return new StaticResourceLayer(state, assets, options);
}
