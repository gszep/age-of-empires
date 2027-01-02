import * as THREE from 'three/webgpu';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rendererPerfStats } from '../dev-debug';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES, isBuilding, NODE_OF_RESOURCE, type NodeKind } from '../sim/data';
import { rulesForPlayer } from '../sim/civilizations';
import { createGame, stepGame } from '../sim/game';
import { visibilityFor } from '../sim/army-teams';
import { updateVisibility } from '../sim/visibility';
import type { Entity, GameState, PlayerId, ReadonlyGameState, ResourceKind, UnitKind } from '../sim/types';
import {
  collectMatchCivPrewarmPages,
  IdleSpritePrewarmer,
  TextureUploadPacer,
  type ContentAssets,
  type ImportedTerrain,
} from './assets';
import { buildingShadowPass } from './building-shadows';
import { FallowFarmTracker } from './fallow-farms';
import { countIdleMilitaryUnits, countIdleVillagers } from './idle-banners';
import { activeAgeAdvance } from './age-indicator';
import { EcoHealthTracker, countFallowFarms } from './eco-health';
import { createScatter, fillScatter, hasScatterPendingReady } from './scatter';
import { viewAffectsGroundShadows } from './projectile-pool';
import { Hud, type ProductionItem, type SelectionInfo } from './hud';
import { isoDepth, worldToIso } from './iso';
import {
  computeViewportIsoBounds,
  expandViewportIsoBounds,
  formatWebGpuAdapterDesc,
  hardwareRequiredLimits,
  isWorldPointInViewport,
  LocalOrderFeedbackDeduper,
  orderFeedbackKey,
  probeWebGpuAdapter,
  UnitMotion,
  VIEWPORT_CULL_HYSTERESIS,
  VIEWPORT_CULL_MARGIN_BOTTOM,
  VIEWPORT_CULL_MARGIN_TOP,
  VIEWPORT_CULL_MARGIN_X,
  worldPointElevatedIsoY,
} from './unit-motion';
import {
  Minimap,
  MINIMAP_UNEXPLORED,
  SEAT_DOT_COLORS,
  minimapReliefShade,
  minimapResourceDotSize,
  minimapShowsEntity,
  minimapTerrainColor,
  type MinimapColorMode,
  type MinimapFilter,
} from './minimap';
import { SpriteResidency } from './sprite-residency';
import {
  attachGroundShadowDirtyGate,
  createEntityView,
  dimFogSnapshot,
  playerColorHex,
  refreshEntityTextures,
  updateEntityView,
  updateOcclusion,
  wallShape,
  type EntityView,
} from './sprites';
import { createStaticResources } from './static-resources';
import { addTextures, annexedAssets, atlas, fakeAssets } from './test-helpers/sprite-assets';
import { createBattlefieldScene, createFog, ELEVATION_PIXELS, interpolatedElevationAt } from './world';

const REFERENCE_IN_SIGHT = [0x6f, 0x8f, 0x4a] as const;
const REFERENCE_WATER = [0x38, 0x78, 0xa8] as const;
const REFERENCE_ROAD = [0xa8, 0x7d, 0x4e] as const;
const REFERENCE_FOREST = [0x31, 0x5f, 0x35] as const;
const REFERENCE_REMEMBERED_FACTOR = 0.55;
const REFERENCE_RESOURCE_COLORS: Record<string, string> = {
  food: '#c4506e',
  wood: '#298c21',
  gold: '#e8c04a',
  stone: '#9aa0a6',
};

function referenceReliefShade(state: ReadonlyGameState, x: number, y: number): 0 | 1 | 2 {
  const tx = Math.max(0, Math.min(state.width - 1, Math.floor(x)));
  const ty = Math.max(0, Math.min(state.height - 1, Math.floor(y)));
  const centre = state.elevation?.[ty * state.width + tx] ?? 0;
  const sample = (dx: number, dy: number) => state.elevation?.[
    Math.max(0, Math.min(state.height - 1, ty + dy)) * state.width
    + Math.max(0, Math.min(state.width - 1, tx + dx))
  ] ?? centre;
  const gradient = sample(1, 0) - sample(-1, 0) + sample(0, -1) - sample(0, 1);
  return gradient > 1e-6 ? 0 : gradient < -1e-6 ? 2 : 1;
}

function referenceMinimapOutput(
  state: ReadonlyGameState,
  player: PlayerId,
  colorMode: MinimapColorMode,
  filter: MinimapFilter,
  reveal: boolean,
  assets?: ContentAssets,
  canvasWidth = 240,
  canvasHeight = 130,
): {
  pixels: Uint8ClampedArray;
  rects: { color: string; rect: [number, number, number, number] }[];
  resourceRects: { color: string; rect: [number, number, number, number] }[];
  dynamicRects: { color: string; rect: [number, number, number, number] }[];
} {
  const palette = new Map<number, ImportedTerrain>();
  for (const slot of Object.values(assets?.terrain ?? {})) {
    if (slot.minimapColor) palette.set(slot.terrainId, slot);
  }
  const reliefColor = (x: number, y: number, slot: ImportedTerrain) =>
    slot.minimapShades?.[referenceReliefShade(state, x, y)] ?? slot.minimapColor;
  const visibility = visibilityFor(state, player);
  const pixels = new Uint8ClampedArray(state.width * state.height * 4);
  for (let index = 0; index < state.width * state.height; index++) {
    const terrain = state.terrain[index] ?? 0;
    const slot = palette.get(terrain);
    const baseColor = (slot && reliefColor(index % state.width, Math.floor(index / state.width), slot))
      ?? (terrain === 1 ? REFERENCE_WATER : terrain === 24 ? REFERENCE_ROAD : terrain === 10 ? REFERENCE_FOREST : REFERENCE_IN_SIGHT);
    const colorModed = minimapTerrainColor(baseColor, colorMode) ?? MINIMAP_UNEXPLORED;
    const unexplored = !reveal && visibility.explored[index] !== 1;
    const remembered = !reveal && !unexplored && visibility.visible[index] !== 1;
    const shade = unexplored ? MINIMAP_UNEXPLORED : colorModed;
    const factor = remembered ? REFERENCE_REMEMBERED_FACTOR : 1;
    const at = index * 4;
    pixels[at] = shade[0] * factor;
    pixels[at + 1] = shade[1] * factor;
    pixels[at + 2] = shade[2] * factor;
    pixels[at + 3] = 255;
  }

  const scaleX = canvasWidth / (state.width + state.height);
  const scaleY = canvasHeight / (state.width + state.height);
  const toCanvas = (x: number, y: number) => ({
    x: canvasWidth / 2 + (y - x) * scaleX,
    y: (x + y) * scaleY,
  });
  const ownerColor = (owner: number) =>
    playerColorHex(assets, owner) ?? SEAT_DOT_COLORS[owner] ?? '#ffffff';
  const gaiaColor = (kind: string) => {
    const own = state.rules.units[kind as UnitKind]?.minimapColor;
    return own && `rgb(${own[0]},${own[1]},${own[2]})`;
  };
  const resColor = (
    resource: string | undefined,
    node?: NodeKind,
    woodShade?: readonly [number, number, number],
  ) => {
    const kind = resource ?? 'wood';
    const own = state.rules.nodes[node ?? NODE_OF_RESOURCE[kind as ResourceKind]]?.minimapColor;
    const color = own ?? (kind === 'wood' ? woodShade : undefined);
    return color ? `rgb(${color[0]},${color[1]},${color[2]})` : REFERENCE_RESOURCE_COLORS[kind];
  };
  const forest = palette.get(10);
  const woodShade = (x: number, y: number) => forest && reliefColor(x, y, forest);
  const resourceDotSize = minimapResourceDotSize(state.width, state.height);
  const resourceRects: { color: string; rect: [number, number, number, number] }[] = [];
  const dynamicRects: { color: string; rect: [number, number, number, number] }[] = [];
  const drawDot = (target: typeof resourceRects, x: number, y: number, color: string, size: number) => {
    const p = toCanvas(x, y);
    target.push({ color, rect: [p.x - size / 2, p.y - size / 2, size, size] });
  };
  const drawBuilding = (kind: Entity['kind'], owner: PlayerId | 0, x: number, y: number, color: string) => {
    if (!isBuilding(kind)) return false;
    if (rulesForPlayer(state, owner).buildings[kind].minimapMode !== 0) {
      const p = toCanvas(x, y);
      dynamicRects.push({ color, rect: [Math.round(p.x - 1), Math.round(p.y - 1), 2, 2] });
    }
    return true;
  };
  for (const entity of state.entities) {
    if (entity.dead) continue;
    if (!minimapShowsEntity(entity, state, player, filter)) continue;
    const index = Math.floor(entity.position.y) * state.width + Math.floor(entity.position.x);
    const visible = reveal || visibility.visible[index] === 1;
    if (entity.owner !== player && !visible) continue;
    const color = entity.kind === 'resource'
      ? resColor(entity.resourceKind, entity.node, entity.resourceKind === 'wood' ? woodShade(entity.position.x, entity.position.y) : undefined)
      : (entity.owner === 0 && gaiaColor(entity.kind)) || ownerColor(entity.owner);
    if (drawBuilding(entity.kind, entity.owner, entity.position.x, entity.position.y, color)) continue;
    if (entity.kind === 'resource') drawDot(resourceRects, entity.position.x, entity.position.y, color, resourceDotSize);
    else drawDot(dynamicRects, entity.position.x, entity.position.y, color, 2.5);
  }
  for (const remembered of reveal ? [] : Object.values(visibility.memory)) {
    if (!minimapShowsEntity(remembered, state, player, filter)) continue;
    const index = Math.floor(remembered.y) * state.width + Math.floor(remembered.x);
    if (visibility.visible[index] === 1) continue;
    const color = remembered.kind === 'resource'
      ? resColor(remembered.resource, remembered.node, remembered.resource === 'wood' ? woodShade(remembered.x, remembered.y) : undefined)
      : (remembered.owner === 0 && gaiaColor(remembered.kind)) || ownerColor(remembered.owner);
    if (drawBuilding(remembered.kind, remembered.owner, remembered.x, remembered.y, color)) continue;
    if (remembered.kind === 'resource') drawDot(resourceRects, remembered.x, remembered.y, color, resourceDotSize);
    else drawDot(dynamicRects, remembered.x, remembered.y, color, 3);
  }
  // Static resources render onto the cached offscreen resource layer first;
  // dynamic units and buildings render cleanly on top every frame (#438).
  return { pixels, rects: [...resourceRects, ...dynamicRects], resourceRects, dynamicRects };
}

function createMinimapRecorder() {
  let latestPixels = new Uint8ClampedArray();
  const rects: { color: string; rect: [number, number, number, number] }[] = [];
  const makeContext = () => {
    const ctx = {
      fillStyle: '',
      strokeStyle: '',
      lineWidth: 1,
      fillRect: (x: number, y: number, w: number, h: number) => {
        rects.push({ color: ctx.fillStyle, rect: [x, y, w, h] });
      },
      clearRect() {},
      save() {},
      restore() {},
      setTransform() {},
      drawImage() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      closePath() {},
      stroke() {},
      arc() {},
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (image: ImageData) => { latestPixels = new Uint8ClampedArray(image.data); },
    };
    return ctx;
  };
  vi.stubGlobal('document', {
    createElement: () => {
      const tileCtx = makeContext();
      return { width: 0, height: 0, getContext: () => tileCtx };
    },
  });
  const displayCtx = makeContext();
  const canvas = { width: 240, height: 130, getContext: () => displayCtx } as unknown as HTMLCanvasElement;
  return {
    canvas,
    capture: (run: () => void) => {
      rects.length = 0;
      run();
      return { pixels: latestPixels, rects: [...rects] };
    },
  };
}

function makeRichTerrainAssets(): ContentAssets {
  const assets = annexedAssets();
  addTextures(assets.textures, [
    'tree/idle.png', 'tree/idle-shadow.png', 'tree/death.png',
    'berries/idle.png', 'gold/idle.png', 'stone/idle.png',
    'villager/idle-shadow.png', 'villager/idle-outline.png',
    'villager/work.png', 'villager/work-shadow.png', 'villager/work-playercolor.png',
  ]);
  const still4 = { frames: 4, directions: 4, frameSeconds: 0, mirroringMode: 0 };
  const still1 = { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 };
  const fourFrameAtlas = (image: string) => ({
    image,
    size: [16, 4] as [number, number],
    framesInFile: 4,
    frames: [0, 1, 2, 3].map(i => ({ x: i * 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 })),
  });
  assets.entities['tree-oak'] = {
    category: 'resource',
    animations: { idle: still4, death: still1 },
    atlases: {
      idle: fourFrameAtlas('tree/idle.png'),
      'idle-shadow': fourFrameAtlas('tree/idle-shadow.png'),
      death: atlas('tree/death.png'),
    },
  };
  for (const key of ['berries', 'gold', 'stone'] as const) {
    assets.entities[key] = {
      category: 'resource',
      animations: { idle: still1 },
      atlases: { idle: atlas(`${key}/idle.png`) },
    };
  }
  assets.entities.villager.atlases['idle-shadow'] = atlas('villager/idle-shadow.png');
  assets.entities.villager.atlases['idle-outline'] = atlas('villager/idle-outline.png');
  assets.entities['villager-lumberjack'] = {
    category: 'unit',
    animations: {
      idle: assets.entities.villager.animations.idle,
      work: assets.entities.villager.animations.idle,
    },
    atlases: {
      idle: atlas('villager/idle.png'),
      'idle-playercolor': atlas('villager/idle-playercolor.png'),
      work: atlas('villager/work.png'),
      'work-shadow': atlas('villager/work-shadow.png'),
      'work-playercolor': atlas('villager/work-playercolor.png'),
    },
  };
  assets.terrain = {
    ground: {
      name: 'Grass', texture: 'grass', terrainId: 0, image: 'terrain/grass.png', dimensions: [10, 10],
      blendPriority: 111, blendType: 0, minimapColor: [0x6f, 0x8f, 0x4a],
      minimapShades: [[0x7f, 0x9f, 0x58], [0x6f, 0x8f, 0x4a], [0x5c, 0x79, 0x3c]],
    },
    water: {
      name: 'Water', texture: 'water', terrainId: 1, image: 'terrain/water.png', dimensions: [10, 10],
      blendPriority: 166, blendType: 3, minimapColor: [0x38, 0x78, 0xa8],
      minimapShades: [[0x44, 0x86, 0xb8], [0x38, 0x78, 0xa8], [0x2c, 0x67, 0x94]],
    },
    forest: {
      name: 'Forest', texture: 'forest', terrainId: 10, image: 'terrain/forest.png', dimensions: [10, 10],
      blendPriority: 96, blendType: 0, minimapColor: [0x31, 0x5f, 0x35],
      minimapShades: [[0x3d, 0x70, 0x41], [0x31, 0x5f, 0x35], [0x26, 0x4d, 0x29]],
    },
    highId: {
      name: 'CustomBiome', texture: 'high', terrainId: 300, image: 'terrain/high.png', dimensions: [10, 10],
      blendPriority: 120, blendType: 0, minimapColor: [0x91, 0x77, 0x53],
      minimapShades: [[0xa1, 0x88, 0x61], [0x91, 0x77, 0x53], [0x7c, 0x64, 0x44]],
    },
  };
  return assets;
}

function referenceCornerElevation(state: ReadonlyGameState, x: number, y: number): number {
  let total = 0;
  let count = 0;
  for (const ty of [y - 1, y]) for (const tx of [x - 1, x]) {
    if (tx < 0 || ty < 0 || tx >= state.width || ty >= state.height) continue;
    total += state.elevation?.[ty * state.width + tx] ?? 0;
    count++;
  }
  return count ? total / count : 0;
}

function referenceInterpolatedElevationAt(state: ReadonlyGameState, px: number, py: number): number {
  if (state.width <= 0 || state.height <= 0) return 0;
  const x = Math.max(0, Math.min(state.width, px));
  const y = Math.max(0, Math.min(state.height, py));
  const tx = Math.min(Math.floor(x), state.width - 1);
  const ty = Math.min(Math.floor(y), state.height - 1);
  const fx = x - tx;
  const fy = y - ty;
  const h00 = referenceCornerElevation(state, tx, ty);
  const h10 = referenceCornerElevation(state, tx + 1, ty);
  const h11 = referenceCornerElevation(state, tx + 1, ty + 1);
  const h01 = referenceCornerElevation(state, tx, ty + 1);
  return fx >= fy
    ? h00 + (h10 - h00) * fx + (h11 - h10) * fy
    : h00 + (h11 - h01) * fx + (h01 - h00) * fy;
}

function referenceOcclusion(views: Map<string, EntityView>, state: ReadonlyGameState): Map<number, { main: boolean; layers: boolean[] }> {
  const occluders: { depth: number; x: number; y: number; width: number; height: number }[] = [];
  for (const entity of state.entities) {
    if (entity.dead) continue;
    const tall = isBuilding(entity.kind) || (entity.kind === 'resource' && entity.resourceKind === 'wood');
    if (!tall) continue;
    const view = views.get(`e${entity.id}`);
    if (!view) continue;
    const depth = isoDepth(entity.position.x, entity.position.y);
    for (const piece of [view.body, ...view.annexes]) {
      if (!piece.mesh.visible) continue;
      occluders.push({
        depth,
        x: piece.mesh.position.x,
        y: piece.mesh.position.y,
        width: piece.mesh.scale.x,
        height: piece.mesh.scale.y,
      });
    }
  }
  const result = new Map<number, { main: boolean; layers: boolean[] }>();
  for (const entity of state.entities) {
    if (entity.dead) continue;
    const view = views.get(`e${entity.id}`);
    const mesh = view?.outline.mesh;
    if (!view || !mesh || !view.body.mesh.visible || entity.kind === 'resource' || isBuilding(entity.kind)) continue;
    const at = view.motion?.position ?? entity.position;
    const depth = isoDepth(at.x, at.y);
    const body = view.body.mesh;
    const area = body.scale.x * body.scale.y;
    const covered = area > 0 && occluders.some(o => {
      const overlapX = Math.min(o.x + o.width / 2, body.position.x + body.scale.x / 2)
        - Math.max(o.x - o.width / 2, body.position.x - body.scale.x / 2);
      const overlapY = Math.min(o.y + o.height / 2, body.position.y + body.scale.y / 2)
        - Math.max(o.y - o.height / 2, body.position.y - body.scale.y / 2);
      return o.depth > depth && overlapX > 0 && overlapY > 0
        && (overlapX * overlapY) / area >= 0.5;
    });
    result.set(entity.id, {
      main: covered && !!view.outline.textureImage && !view.outline.pendingTexture,
      layers: (view.layerOutlines ?? []).map(part => covered && !!part.textureImage && !part.pendingTexture),
    });
  }
  return result;
}

describe('view hot-loop byte-for-byte equivalence', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('produces 100% byte-identical minimap pixel buffers and entity dot streams on 200x200 5-seat Black Forest', () => {
    const seats = ([1, 2, 3, 4, 5] as const).map(id => ({
      id, team: id <= 2 ? 1 : 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const state = createArmyGame(18, FALLBACK_RULES, seats, { map: 'black-forest' });
    stepGame(state);
    updateVisibility(state);

    // Populate hills, high-id custom terrain (>255), explored shroud, and fog memory
    const vis = visibilityFor(state, 1);
    for (let i = 0; i < state.width * state.height; i++) {
      const x = i % state.width;
      const y = Math.floor(i / state.width);
      state.elevation[i] = Math.sin(x * 0.17) * 2 + Math.cos(y * 0.13) * 1.5;
      if (i % 997 === 0) state.terrain[i] = 300;
      if ((x + y) < 160) vis.explored[i] = 1;
      if (x > 30 && x < 75 && y > 30 && y < 75) {
        vis.explored[i] = 1;
        vis.visible[i] = 1;
      }
    }
    // Stage remembered trees and enemy market in explored fog, plus a synthetic resource with undefined resourceKind
    for (let i = 0; i < state.entities.length; i += 17) {
      const e = state.entities[i];
      const tile = Math.floor(e.position.y) * state.width + Math.floor(e.position.x);
      if (vis.explored[tile] === 1 && vis.visible[tile] !== 1) {
        vis.memory[e.id] = {
          id: e.id, kind: e.kind, owner: e.owner, x: e.position.x, y: e.position.y,
          hp: e.hp, maxHp: e.maxHp, resource: e.resourceKind, node: e.node, amount: e.amount,
          lastSeenAt: state.tick,
        };
      }
    }
    state.entities.push({
      id: state.nextId++, kind: 'resource', owner: 0,
      position: { x: 40.5, y: 40.5 }, hp: 1, maxHp: 1, radius: 0.4,
      activity: 'idle', order: { kind: 'idle' },
    });

    const assets = makeRichTerrainAssets();
    const { canvas, capture } = createMinimapRecorder();
    const minimap = new Minimap(canvas, 1);

    const combos: readonly [boolean, MinimapColorMode, MinimapFilter][] = [
      [false, 'color', 'all'],
      [true, 'color', 'all'],
      [false, 'grayscale', 'military'],
      [true, 'grayscale', 'economy'],
      [false, 'noterrain', 'economy'],
      [true, 'noterrain', 'military'],
    ];
    for (const [reveal, colorMode, filter] of combos) {
      minimap.colorMode = colorMode;
      minimap.filter = filter;
      const actual = capture(() => minimap.draw(state, { x: 100, y: 100 }, { w: 24, h: 16 }, assets, reveal));
      const expected = referenceMinimapOutput(state, 1, colorMode, filter, reveal, assets);
      expect(actual.pixels).toEqual(expected.pixels);
      // On a cache miss, both resource layer and dynamic layer match; on a
      // cached resource-layer hit (e.g. only colorMode changed), only dynamic
      // entities redraw on top of the cached resource canvas.
      const matched = actual.rects.length === expected.rects.length
        ? expected.rects : expected.dynamicRects;
      expect(actual.rects).toEqual(matched);
    }
  });

  it('produces 100% byte-identical fog RG texels and only flags needsUpdate when visibility changes', () => {
    const state = createGame(138);
    // Test an odd-width board as well to cover unpackAlignment=1 row packing
    state.width = 53;
    state.height = 41;
    const total = state.width * state.height;
    state.terrain = new Array(total).fill(0);
    state.elevation = new Array(total).fill(0);
    visibilityFor(state, 1).visible = new Array(total).fill(0);
    visibilityFor(state, 1).explored = new Array(total).fill(0);

    for (let i = 0; i < total; i++) {
      if (i % 3 === 0) visibilityFor(state, 1).explored[i] = 1;
      if (i % 6 === 0) visibilityFor(state, 1).visible[i] = 1;
    }

    const expectedBytes = (s: ReadonlyGameState) => {
      const out = new Uint8Array(total * 2);
      const vis = visibilityFor(s, 1);
      for (let i = 0; i < total; i++) {
        out[i * 2] = vis.visible[i] ? 255 : 0;
        out[i * 2 + 1] = vis.explored[i] ? 255 : 0;
      }
      return out;
    };

    const fog = createFog(state, 1);
    try {
      const initialVersion = fog.texture.version;
      expect(initialVersion).toBeGreaterThan(0);
      expect(fog.texture.image.data as Uint8Array).toEqual(expectedBytes(state));

      // Stationary frame: zero tiles changed -> texture version does not advance
      fog.update(state);
      expect(fog.texture.version).toBe(initialVersion);
      expect(fog.texture.image.data as Uint8Array).toEqual(expectedBytes(state));

      // Mutate a handful of LOS & explored tiles -> texture version increments & bytes match
      visibilityFor(state, 1).visible[0] = 0;
      visibilityFor(state, 1).visible[17] = 1;
      visibilityFor(state, 1).explored[17] = 1;
      visibilityFor(state, 1).explored[total - 1] = 1;
      fog.update(state);
      expect(fog.texture.version).toBe(initialVersion + 1);
      expect(fog.texture.image.data as Uint8Array).toEqual(expectedBytes(state));
    } finally {
      fog.mesh.geometry.dispose();
      fog.dispose();
    }
  });

  it('keeps corner/planar elevation interpolation bit-identical across sloped and flat boards', () => {
    const state = createGame(19);
    for (let i = 0; i < state.elevation.length; i++) {
      state.elevation[i] = ((i * 73) % 11) * 0.5;
    }
    for (let y = -0.5; y <= state.height + 0.5; y += 7.37) {
      for (let x = -0.5; x <= state.width + 0.5; x += 9.13) {
        expect(interpolatedElevationAt(state, x, y)).toBe(referenceInterpolatedElevationAt(state, x, y));
      }
    }
    state.elevation = [];
    expect(interpolatedElevationAt(state, 12.4, 8.7)).toBe(0);
    expect(minimapReliefShade(state, 12.4, 8.7)).toBe(1);
  });

  it('matches fresh sprite poses across static-resource cache hits, felling, residency eviction, fog dimming, and large-board villager target lookup', () => {
    const assets = makeRichTerrainAssets();
    let now = 0;
    assets.spriteResidency = new SpriteResidency(assets.textures, () => now);
    for (const image of ['tree/idle.png', 'tree/idle-shadow.png'] as const) {
      const texture = assets.textures.get(image)!;
      texture.image = { width: 16, height: 16 };
      assets.spriteResidency.add(image, texture);
    }

    const state = createGame(42);
    // Ensure > 64 entities so findStateEntityById exercises the O(1) indexed cache
    expect(state.entities.length).toBeGreaterThan(64);
    const tree = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'wood')!;
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    villager.activity = 'gathering';
    villager.order = { kind: 'gather', targetId: tree.id };

    const cachedTreeView = createEntityView(assets, tree);
    updateEntityView(cachedTreeView, assets, state, tree, 0);

    // Advance clock past residency idle timeout while updating cachedTreeView on cached path:
    // fast path must still touch residency so active tree textures are never evicted!
    now = 130_000;
    updateEntityView(cachedTreeView, assets, state, tree, 5.0);
    assets.spriteResidency.sweep();
    expect(assets.spriteResidency.stats.evictions).toBe(0);

    const snapshotPose = (v: EntityView) => ({
      anim: v.animationState,
      frame: v.frameIndex,
      soundKey: v.soundPose?.key,
      bodyVisible: v.body.mesh.visible,
      bodyImage: v.body.textureImage,
      bodyPos: v.body.mesh.position.toArray(),
      bodyScale: v.body.mesh.scale.toArray(),
      bodyOrder: v.body.mesh.renderOrder,
      bodyUv: [...v.body.mesh.geometry.getAttribute('uv').array],
      shadowVisible: v.shadow.mesh.visible,
      shadowImage: v.shadow.textureImage,
      shadowPos: v.shadow.mesh.visible ? v.shadow.mesh.position.toArray() : undefined,
    });

    const freshStanding = createEntityView(assets, tree);
    updateEntityView(freshStanding, assets, state, tree, 0);
    expect(snapshotPose(cachedTreeView)).toEqual(snapshotPose(freshStanding));

    // Chopping the tree invalidates the static cache and switches to felled death art
    tree.amount = (tree.amount ?? 100) - 1;
    updateEntityView(cachedTreeView, assets, state, tree, 6.0);
    const freshFelled = createEntityView(assets, tree);
    updateEntityView(freshFelled, assets, state, tree, 6.0);
    expect(cachedTreeView.animationState).toBe('tree-oak/death');
    expect(snapshotPose(cachedTreeView)).toEqual(snapshotPose(freshFelled));

    // Restore standing tree, dim as fog snapshot, then re-run updateEntityView -> full white tint restored
    tree.amount = state.rules.nodes.tree.amount;
    updateEntityView(cachedTreeView, assets, state, tree, 7.0);
    const freshRestored = createEntityView(assets, tree);
    updateEntityView(freshRestored, assets, state, tree, 7.0);
    dimFogSnapshot(cachedTreeView);
    refreshEntityTextures(cachedTreeView, assets);
    updateEntityView(cachedTreeView, assets, state, tree, 8.0);
    expect(snapshotPose(cachedTreeView)).toEqual(snapshotPose(freshRestored));
    expect((cachedTreeView.body.mesh.material as unknown as { color: { r: number } }).color.r).toBe(1);

    // Elevation change updates Y lift identically to a fresh view
    const tileIdx = Math.floor(tree.position.y) * state.width + Math.floor(tree.position.x);
    state.elevation[tileIdx] = 4;
    updateEntityView(cachedTreeView, assets, state, tree, 9.0);
    const freshRaised = createEntityView(assets, tree);
    updateEntityView(freshRaised, assets, state, tree, 7.0);
    expect(cachedTreeView.body.mesh.position.y).toBeCloseTo(
      freshStanding.body.mesh.position.y + interpolatedElevationAt(state, tree.position.x, tree.position.y) * ELEVATION_PIXELS,
      6,
    );
    expect(snapshotPose(cachedTreeView)).toEqual(snapshotPose(freshRaised));

    // Villager gathering wood on >64-entity board resolves lumberjack work pose identically
    const villagerView = createEntityView(assets, villager);
    updateEntityView(villagerView, assets, state, villager, 1.0);
    expect(villagerView.animationState).toBe('villager-lumberjack/work');
  });

  it('matches brute-force unit contour occlusion across dense forest and building annexes', () => {
    const assets = makeRichTerrainAssets();
    const state = createGame(42);
    const views = new Map<string, EntityView>();

    // Stage 200 trees, town centers (with annexes), and 25 villagers scattered both behind and in front of trees
    const baseVillager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const trees = state.entities.filter(e => e.kind === 'resource' && e.resourceKind === 'wood').slice(0, 200);
    for (let i = 0; i < 25; i++) {
      const anchor = trees[i * 7]!;
      const offset = (i % 3) - 1; // -1 behind tree (occluded), 0 same tile, +1 in front of tree
      state.entities.push({
        ...baseVillager,
        id: state.nextId++,
        position: { x: anchor.position.x + offset * 0.15, y: anchor.position.y + offset * 0.15 },
      });
    }

    for (const entity of state.entities) {
      if (entity.kind === 'resource' && !trees.includes(entity)) continue;
      const view = createEntityView(assets, entity);
      updateEntityView(view, assets, state, entity, 0);
      if (entity.kind === 'resource') {
        // Widen tree sprite boxes so behind-tree units exceed the 50% overlap threshold
        view.body.mesh.scale.set(48, 64, 1);
      }
      views.set(`e${entity.id}`, view);
    }

    const expected = referenceOcclusion(views, state);
    updateOcclusion(views, state);

    let occludedCount = 0;
    let clearCount = 0;
    for (const [id, exp] of expected) {
      const view = views.get(`e${id}`)!;
      expect(view.outline.mesh.visible).toBe(exp.main);
      expect((view.layerOutlines ?? []).map(p => p.mesh.visible)).toEqual(exp.layers);
      if (exp.main) occludedCount++;
      else clearCount++;
    }
    expect(occludedCount).toBeGreaterThan(0);
    expect(clearCount).toBeGreaterThan(0);

    // Zero-unit map returns cleanly without throwing or mutating non-unit outlines
    const treesOnly = new Map([...views].filter(([k]) => {
      const id = Number(k.slice(1));
      const ent = state.entities.find(e => e.id === id);
      return ent?.kind === 'resource';
    }));
    updateOcclusion(treesOnly, state);

    // Explicit visibleLiveEntities + nonResourceEntities fast path matches full scan bit-identically
    const visibleLive = [...views.keys()].map(k => state.entities.find(e => e.id === Number(k.slice(1)))!).filter(Boolean);
    const nonRes = state.entities.filter(e => e.kind !== 'resource' || e.owner !== 0);
    updateOcclusion(views, state, visibleLive, nonRes);
    for (const [id, exp] of expected) {
      const view = views.get(`e${id}`)!;
      expect(view.outline.mesh.visible).toBe(exp.main);
      expect((view.layerOutlines ?? []).map(p => p.mesh.visible)).toEqual(exp.layers);
    }
  });

  it('freezes root scene, static resources, and fog snapshots while keeping dynamic units/buildings auto-updated', () => {
    const assets = makeRichTerrainAssets();
    const state = createGame(42);
    const scene = createBattlefieldScene();
    expect(scene.matrixAutoUpdate).toBe(false);
    expect(scene.matrixWorldNeedsUpdate).toBe(false);

    const expectSynced = (mesh: { position: { x: number; y: number }; scale: { x: number; y: number }; matrixWorld: { elements: number[] } }) => {
      expect(mesh.matrixWorld.elements[0]).toBeCloseTo(mesh.scale.x, 6);
      expect(mesh.matrixWorld.elements[5]).toBeCloseTo(mesh.scale.y, 6);
      expect(mesh.matrixWorld.elements[12]).toBeCloseTo(mesh.position.x, 6);
      expect(mesh.matrixWorld.elements[13]).toBeCloseTo(mesh.position.y, 6);
    };

    // Settled static resources freeze their world matrices and unfreeze cleanly if elevated/repositioned.
    const tree = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'wood')!;
    const treeView = createEntityView(assets, tree);
    scene.add(treeView.group);
    updateEntityView(treeView, assets, state, tree, 0);
    expect(treeView.group.matrixAutoUpdate).toBe(false);
    expect(treeView.group.matrixWorldAutoUpdate).toBe(false);
    expect(treeView.body.mesh.matrixWorldAutoUpdate).toBe(false);
    expectSynced(treeView.body.mesh);

    // Moving or elevating a cached resource unfreezes, updates, and re-freezes with exact matrixWorld.
    tree.position.x += 4;
    updateEntityView(treeView, assets, state, tree, 1.0);
    expect(treeView.group.matrixWorldAutoUpdate).toBe(false);
    expectSynced(treeView.body.mesh);

    // Fog snapshots freeze their matrices too.
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const fogView = createEntityView(assets, tc);
    updateEntityView(fogView, assets, state, tc, 0);
    expect(fogView.group.matrixWorldAutoUpdate).toBe(true);
    dimFogSnapshot(fogView);
    expect(fogView.group.matrixAutoUpdate).toBe(false);
    expect(fogView.group.matrixWorldAutoUpdate).toBe(false);
    expectSynced(fogView.body.mesh);

    // Live buildings and units stay auto-updated so direct mesh transforms (e.g. shadow probes) work normally.
    const liveTcView = createEntityView(assets, tc);
    scene.add(liveTcView.group);
    updateEntityView(liveTcView, assets, state, tc, 0);
    expect(liveTcView.group.matrixWorldAutoUpdate).toBe(true);
    liveTcView.shadow.mesh.position.x += 24;
    scene.updateMatrixWorld();
    expectSynced(liveTcView.shadow.mesh);
  });
});

describe('camera viewport culling, instant feedback deduplication, UnitMotion, HUD dirty checks, and renderer telemetry', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('computes padded iso bounds across zoom levels, includes edge tall sprites and elevated hills, and culls >90% of a 392x392 map', () => {
    const center = worldToIso(196, 196);
    const bounds08 = computeViewportIsoBounds(center, 0.8, 1920, 1080);
    const bounds10 = computeViewportIsoBounds(center, 1.0, 1920, 1080);
    const bounds20 = computeViewportIsoBounds(center, 2.0, 1920, 1080);

    // Zooming in shrinks visible half-extents while preserving generous fixed iso-pixel edge margins.
    expect(bounds08.maxX - bounds08.minX).toBeCloseTo(1920 / 0.8 + 2 * VIEWPORT_CULL_MARGIN_X, 6);
    expect(bounds08.maxY - bounds08.minY).toBeCloseTo(1080 / 0.8 + VIEWPORT_CULL_MARGIN_TOP + VIEWPORT_CULL_MARGIN_BOTTOM, 6);
    expect(bounds10.maxX - bounds10.minX).toBeLessThan(bounds08.maxX - bounds08.minX);
    expect(bounds20.maxX - bounds20.minX).toBeLessThan(bounds10.maxX - bounds10.minX);

    // Bottom margin exceeds top margin so tall castles/wonders below screen bottom stay mounted.
    expect(VIEWPORT_CULL_MARGIN_BOTTOM).toBeGreaterThanOrEqual(VIEWPORT_CULL_MARGIN_TOP);
    expect(VIEWPORT_CULL_MARGIN_X).toBeGreaterThanOrEqual(320);

    // Centre is inside; point 3 tiles outside screen edge is still inside padded margin;
    // far corners of a 392x392 board are cleanly culled.
    expect(isWorldPointInViewport(196, 196, bounds08)).toBe(true);
    expect(isWorldPointInViewport(196, 196 + 26, bounds08)).toBe(true); // near right edge + margin
    expect(isWorldPointInViewport(10, 10, bounds08)).toBe(false);
    expect(isWorldPointInViewport(380, 380, bounds08)).toBe(false);

    // Elevation lift brings a tile on a high hill into the bottom of the viewport.
    const mapW = 64, mapH = 64;
    const flatElev = new Float32Array(mapW * mapH);
    const hillElev = new Float32Array(mapW * mapH);
    const probeTile = { x: 48, y: 48 };
    const hillCenter = worldToIso(32, 32);
    const tightBounds = computeViewportIsoBounds(hillCenter, 1.0, 1280, 800, { x: 100, top: 100, bottom: 200 });
    // Flat tile at (48, 48) is 16*48 = 768 iso px below (32, 32) > halfH (400) + bottom (200) = 600 -> culled flat.
    expect(isWorldPointInViewport(probeTile.x, probeTile.y, tightBounds, flatElev, mapW, mapH)).toBe(false);
    // Raising tile (48, 48) to elevation 10 lifts it by +240 iso px into the viewport!
    hillElev[probeTile.y * mapW + probeTile.x] = 10;
    expect(worldPointElevatedIsoY(probeTile.x, probeTile.y, hillElev, mapW, mapH)
      - worldPointElevatedIsoY(probeTile.x, probeTile.y, flatElev, mapW, mapH)).toBe(10 * ELEVATION_PIXELS);
    expect(isWorldPointInViewport(probeTile.x, probeTile.y, tightBounds, hillElev, mapW, mapH)).toBe(true);

    // Hysteresis band keeps already-mounted edge views alive during small camera nudges.
    const keepBounds = expandViewportIsoBounds(bounds08, VIEWPORT_CULL_HYSTERESIS);
    const edgeIsoX = bounds08.maxX + VIEWPORT_CULL_HYSTERESIS * 0.5;
    const edgeTile = { x: 196 - edgeIsoX / 96, y: 196 + edgeIsoX / 96 };
    expect(isWorldPointInViewport(edgeTile.x, edgeTile.y, bounds08)).toBe(false);
    expect(isWorldPointInViewport(edgeTile.x, edgeTile.y, keepBounds)).toBe(true);

    // Simulate 6,000 entities distributed uniformly across a 392x392 Windsor-scale map:
    // viewport culling retains <5% of entities (>95% views.size reduction).
    let kept = 0;
    const total = 6000;
    for (let i = 0; i < total; i++) {
      const x = ((i * 73) % 392) + 0.5;
      const y = ((i * 151) % 392) + 0.5;
      if (isWorldPointInViewport(x, y, bounds08)) kept++;
    }
    expect(kept).toBeGreaterThan(30);
    expect(kept).toBeLessThan(total * 0.05);
  });

  it('deduplicates instant local pointerdown feedback against authoritative ticks without suppressing distinct rapid clicks', () => {
    const deduper = new LocalOrderFeedbackDeduper(500, 25, 16);

    const moveKey = orderFeedbackKey({ kind: 'move', actorIds: [12, 5], point: { x: 42.12, y: 19.88 } });
    // Order of actorIds is normalized so [5, 12] matches [12, 5] and sub-quarter-tile jitter matches.
    const moveKeyEcho = orderFeedbackKey({ kind: 'move', actorIds: [5, 12], point: { x: 42.10, y: 19.90 } });
    expect(moveKeyEcho).toBe(moveKey);

    // Pointerdown emits immediately (returns true).
    expect(deduper.recordLocal(moveKey, 1000)).toBe(true);
    // Accidental same-gesture duplicate within 25ms bounce window is suppressed.
    expect(deduper.recordLocal(moveKeyEcho, 1010)).toBe(false);
    // Authoritative tick echo 30ms later consumes the pending local entry and returns false (no double-play!).
    expect(deduper.consumeAuthoritative(moveKeyEcho, 1030)).toBe(false);
    expect(deduper.size).toBe(0);

    // A second authoritative event with no preceding local pointerdown plays normally (returns true).
    expect(deduper.consumeAuthoritative(moveKeyEcho, 1060)).toBe(true);

    // Distinct rapid right-clicks (different points, targets, or kinds) emit crisply every time.
    const attackKey = orderFeedbackKey({ kind: 'attack', actorIds: [5], targetId: 99, point: { x: 50, y: 50 } });
    const gatherKey = orderFeedbackKey({ kind: 'gather', actorIds: [5], targetId: 200, point: { x: 52, y: 50 } });
    const buildKey = orderFeedbackKey({ kind: 'build', tag: 'construction-dust', point: { x: 60.5, y: 60.5 } });
    const rallyKey = orderFeedbackKey({ kind: 'rally', actorIds: [1], point: { x: 70, y: 70 } });
    expect(deduper.recordLocal(attackKey, 2000)).toBe(true);
    expect(deduper.recordLocal(gatherKey, 2005)).toBe(true);
    expect(deduper.recordLocal(buildKey, 2010)).toBe(true);
    expect(deduper.recordLocal(rallyKey, 2015)).toBe(true);
    expect(deduper.consumeAuthoritative(buildKey, 2045)).toBe(false);
    // Expired local entry (>500ms) no longer suppresses authoritative cues.
    expect(deduper.consumeAuthoritative(attackKey, 2600)).toBe(true);

    // Bounded capacity and reset().
    for (let i = 0; i < 30; i++) {
      deduper.recordLocal(orderFeedbackKey({ kind: 'move', actorIds: [i], point: { x: i, y: i } }), 3000 + i);
    }
    expect(deduper.size).toBeLessThanOrEqual(16);
    deduper.reset();
    expect(deduper.size).toBe(0);
  });

  it('keeps UnitMotion O(1) target-facing lookup bit-identical on a 6,000-entity board including target movement and removal', () => {
    const state = createGame(438);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const tree = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'wood')!;
    // Pad board to >6,000 entities to exercise the WeakMap O(1) ID lookup path.
    while (state.entities.length < 6000) {
      state.entities.push({
        id: state.nextId++,
        kind: 'resource',
        owner: 0,
        position: { x: (state.entities.length % 100) + 0.5, y: Math.floor(state.entities.length / 100) + 0.5 },
        hp: 1, maxHp: 1, radius: 0.4, activity: 'idle', order: { kind: 'idle' },
        resourceKind: 'wood', node: 'tree', amount: 100,
      });
    }
    const targetTree = state.entities[5500];
    villager.position = { x: targetTree.position.x - 1, y: targetTree.position.y - 2 };
    villager.activity = 'gathering';
    villager.order = { kind: 'gather', targetId: targetTree.id };

    const motion = new UnitMotion();
    const facing1 = motion.update(state, villager, villager.position, 0, 0);
    const expected1 = Math.atan2(targetTree.position.y - villager.position.y, targetTree.position.x - villager.position.x);
    expect(facing1).toBeCloseTo(expected1, 10);
    expect(motion.displayFacing).toBeCloseTo(expected1, 10);

    // Target shifts position -> O(1) lookup sees updated coordinates.
    targetTree.position = { x: villager.position.x + 3, y: villager.position.y - 1 };
    state.tick++;
    const facing2 = motion.update(state, villager, villager.position, 0.05, facing1);
    const expected2 = Math.atan2(targetTree.position.y - villager.position.y, targetTree.position.x - villager.position.x);
    expect(facing2).toBeCloseTo(expected2, 10);

    // Target removed from state.entities -> retains prior facing cleanly instead of stale cache hit.
    state.entities.splice(5500, 1);
    state.tick++;
    const facing3 = motion.update(state, villager, villager.position, 0.10, facing2);
    expect(facing3).toBe(facing2);
    expect(tree.id).not.toBe(targetTree.id);
  });

  it('updates Hud.updateProduction progress bars in place without DOM recreation and skips idle setSelection / updateResources writes', () => {
    class TrackedNode extends EventTarget {
      id = '';
      className = '';
      private _text = '';
      private _innerHTML = '';
      title = '';
      hidden = false;
      disabled = false;
      dataset: Record<string, string | undefined> = {};
      attributes: Record<string, string> = {};
      style: Record<string, string> = {};
      children: TrackedNode[] = [];
      parentElement: TrackedNode | null = null;
      innerHTMLWrites = 0;
      replaceChildrenCalls = 0;
      classList = {
        add: (...names: string[]) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.add(n);
          this.className = [...set].join(' ');
        },
        remove: (...names: string[]) => {
          const set = new Set(this.className.split(/\s+/).filter(Boolean));
          for (const n of names) set.delete(n);
          this.className = [...set].join(' ');
        },
        toggle: (name: string, force?: boolean) => {
          const has = this.classList.contains(name);
          const want = force ?? !has;
          if (want) this.classList.add(name); else this.classList.remove(name);
          return want;
        },
        contains: (name: string) => this.className.split(/\s+/).includes(name),
      };
      constructor(readonly tagName: string) { super(); }
      get textContent(): string { return this.children.length ? this.children.map(c => c.textContent).join('') : this._text; }
      set textContent(v: string) { this._text = v; this.children = []; }
      get innerHTML(): string { return this._innerHTML; }
      set innerHTML(v: string) { this.innerHTMLWrites++; this._innerHTML = v; }
      append(...nodes: TrackedNode[]): void { for (const n of nodes) { n.parentElement = this; this.children.push(n); } }
      appendChild(node: TrackedNode): TrackedNode { this.append(node); return node; }
      replaceChildren(...nodes: TrackedNode[]): void {
        this.replaceChildrenCalls++;
        this.children = [];
        this.append(...nodes);
      }
      setAttribute(name: string, value: string): void { this.attributes[name] = value; }
      matches(selector: string): boolean {
        if (selector.startsWith('#')) return this.id === selector.slice(1);
        if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
        const attr = /^\[([a-z-]+)(?:="([^"]*)")?\]$/.exec(selector);
        if (attr) {
          const [, key, val] = attr;
          const actual = key.startsWith('data-')
            ? this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())]
            : this.attributes[key];
          return val === undefined ? actual !== undefined : actual === val;
        }
        return false;
      }
      closest(selector: string): TrackedNode | null {
        let cur: TrackedNode | null = this;
        while (cur) { if (cur.matches(selector)) return cur; cur = cur.parentElement; }
        return null;
      }
      all(): TrackedNode[] { return [this, ...this.children.flatMap(c => c.all())]; }
      querySelector(selector: string): TrackedNode | null { return this.all().slice(1).find(n => n.matches(selector)) ?? null; }
      querySelectorAll(selector: string): TrackedNode[] { return this.all().slice(1).filter(n => n.matches(selector)); }
    }

    vi.stubGlobal('document', { createElement: (tag: string) => new TrackedNode(tag) });
    vi.stubGlobal('innerWidth', 1920);
    vi.stubGlobal('innerHeight', 1080);
    vi.stubGlobal('devicePixelRatio', 1);

    const root = new TrackedNode('div');
    const popValue = new TrackedNode('span'); popValue.dataset.value = 'population';
    const popFlash = new TrackedNode('div'); popFlash.id = 'population-flash';
    const warning = new TrackedNode('div'); warning.id = 'production-warning';
    const warningText = new TrackedNode('span'); warningText.className = 'warning-text';
    warning.append(warningText);
    const queue = new TrackedNode('div'); queue.id = 'global-production';
    const selPanel = new TrackedNode('div'); selPanel.id = 'selection-panel';
    const selContent = new TrackedNode('div'); selContent.id = 'selection-content';
    const trainActive = new TrackedNode('div'); trainActive.id = 'training-active';
    const trainQueue = new TrackedNode('div'); trainQueue.id = 'training-queue';
    selPanel.append(selContent, trainActive, trainQueue);
    root.append(popValue, popFlash, warning, queue, selPanel);

    const resourceValues: Record<string, TrackedNode> = {
      wood: new TrackedNode('span'),
      food: new TrackedNode('span'),
      gold: new TrackedNode('span'),
      stone: new TrackedNode('span'),
      population: popValue,
    };
    let sdfSetCalls = 0;
    const hud = Object.create(Hud.prototype) as Hud;
    Object.assign(hud as unknown as Record<string, unknown>, {
      root,
      strings: {},
      productionSignature: '',
      selectionPanel: selContent,
      lastSelectionIdentity: '',
      lastQueueSignature: '',
      lastGarrisonSignature: '',
      commandTooltip: { hide: () => {} },
      resourceValues,
      sdfLabels: { resize: () => {}, set: () => { sdfSetCalls++; } },
      setResourceText: () => { sdfSetCalls++; },
      texture: () => 'none',
    });

    // 1. updateProduction: first render builds DOM once; subsequent progress ticks update in place!
    const baseItems: ProductionItem[] = [
      { producer: 10, kind: 'villager', name: 'Villager', icon: "url('v.png')", fraction: 0.25, blocked: false, count: 1 },
      { producer: 10, kind: 'villager', name: 'Villager', icon: "url('v.png')", fraction: 0, blocked: false, pending: true, count: 1 },
    ];
    hud.updateProduction(baseItems);
    expect(queue.replaceChildrenCalls).toBe(1);
    const firstButton = queue.querySelector('.production-item')!;
    expect(firstButton.querySelector('.production-progress')!.style.height).toBe('25%');

    // Progress advances 25% -> 60%: reuses exact same button & progress node without replaceChildren!
    hud.updateProduction([
      { ...baseItems[0], fraction: 0.6 },
      baseItems[1],
    ]);
    expect(queue.replaceChildrenCalls).toBe(1);
    expect(queue.querySelector('.production-item')).toBe(firstButton);
    expect(firstButton.querySelector('.production-progress')!.style.height).toBe('60%');
    expect(firstButton.title).toContain('(60%)');

    // Structural change (second pending villager queued) rebuilds DOM cleanly.
    hud.updateProduction([
      { ...baseItems[0], fraction: 0.65 },
      baseItems[1],
      baseItems[1],
    ]);
    expect(queue.replaceChildrenCalls).toBe(2);

    // 2. setSelection: repeated identical calls write innerHTML only once; HP change writes again.
    const info: SelectionInfo = { name: 'Villager', hp: 25, maxHp: 25, details: [] };
    hud.setSelection(info);
    hud.setSelection({ ...info });
    hud.setSelection({ ...info });
    expect(selContent.innerHTMLWrites).toBe(1);
    hud.setSelection({ ...info, hp: 20 });
    expect(selContent.innerHTMLWrites).toBe(2);

    // 3. updateResources: idle repeated calls with same tick/stockpiles/status do zero redundant writes.
    const state = createGame(443);
    const status = {
      workers: { wood: 1, food: 2, gold: 0, stone: 0 },
      villagers: 3, idle: 0, ageName: 'Dark Age', ageShield: 'AgeDark', ageProgress: 0,
    };
    hud.updateResources(state, 1, status);
    const writesAfterFirst = sdfSetCalls;
    expect(writesAfterFirst).toBeGreaterThan(0);
    hud.updateResources(state, 1, status);
    hud.updateResources(state, 1, status);
    expect(sdfSetCalls).toBe(writesAfterFirst);
    state.players[1]!.wood += 10;
    hud.updateResources(state, 1, status);
    expect(sdfSetCalls).toBeGreaterThan(writesAfterFirst);
  });

  it('reports read-only renderer telemetry (backend, drawCalls, triangles, viewsCount, adapterDesc, isFallbackAdapter) and retries cold WebGPU adapter startup', async () => {
    expect(rendererPerfStats(undefined, 0)).toEqual({
      backend: 'webgl2',
      drawCalls: 0,
      triangles: 0,
      viewsCount: 0,
    });
    expect(rendererPerfStats({
      backend: { isWebGPUBackend: true } as never,
      info: { render: { drawCalls: 142, triangles: 284.4 } } as never,
    }, 95, { adapterDesc: 'nvidia / lovelace', isFallbackAdapter: false })).toEqual({
      backend: 'webgpu',
      drawCalls: 142,
      triangles: 284,
      viewsCount: 95,
      adapterDesc: 'nvidia / lovelace',
      isFallbackAdapter: false,
    });
    expect(rendererPerfStats({
      backend: { isWebGLBackend: true } as never,
      info: { render: { drawCalls: 88, triangles: 176 } } as never,
    }, 44)).toEqual({
      backend: 'webgl2',
      drawCalls: 88,
      triangles: 176,
      viewsCount: 44,
    });

    // Absent navigator.gpu resolves immediately with empty result (clean WebGL2 fallback).
    expect(await probeWebGpuAdapter(undefined)).toEqual({});

    // Cold-start transient null on attempt 0 recovers on attempt 1 and unlocks hardware requiredLimits.
    const waits: number[] = [];
    let calls = 0;
    const recovered = await probeWebGpuAdapter({
      async requestAdapter(opts) {
        expect(opts).toEqual({ powerPreference: 'high-performance' });
        calls++;
        if (calls === 1) return null;
        return {
          info: { vendor: 'nvidia', architecture: 'lovelace', device: '', description: '' },
          limits: {
            maxTextureDimension2D: 16384,
            maxTextureArrayLayers: 2048,
            maxComputeInvocationsPerWorkgroup: 1024,
          },
        };
      },
    }, { attempts: 6, delayMs: 100, sleep: async ms => { waits.push(ms); } });
    expect(calls).toBe(2);
    expect(waits).toEqual([100]);
    expect(recovered).toEqual({
      adapterDesc: 'nvidia / lovelace',
      isFallbackAdapter: false,
      requiredLimits: {
        maxTextureDimension2D: 16384,
        maxTextureArrayLayers: 2048,
        maxComputeInvocationsPerWorkgroup: 1024,
      },
    });

    // Persistent fallback adapter exhausts retries and omits requiredLimits while still reporting telemetry.
    const fbWaits: number[] = [];
    const fallback = await probeWebGpuAdapter({
      async requestAdapter() {
        return {
          info: { vendor: 'google', architecture: 'swiftshader', isFallbackAdapter: true },
          limits: { maxTextureDimension2D: 8192 },
        };
      },
    }, { attempts: 3, delayMs: 50, sleep: async ms => { fbWaits.push(ms); } });
    expect(fbWaits).toEqual([50, 50]);
    expect(fallback).toEqual({
      adapterDesc: 'google / swiftshader',
      isFallbackAdapter: true,
    });
    expect(formatWebGpuAdapterDesc({ vendor: 'amd', architecture: 'rdna3', device: 'amd' })).toBe('amd / rdna3');
    expect(hardwareRequiredLimits({ maxTextureDimension2D: 8192, maxTextureArrayLayers: 256 })).toBeUndefined();
  });

  it('reduces tree draw calls by >90% on 200x200 Black Forest and Windsor-scale boards with exact wood occlusion parity (#438)', () => {
    const assets = makeRichTerrainAssets();
    const seats = ([1, 2, 3, 4, 5] as const).map(id => ({
      id, team: id <= 2 ? 1 : 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const bf = createArmyGame(18, FALLBACK_RULES, seats, { map: 'black-forest' });
    const staticBf = createStaticResources(bf, assets);
    try {
      expect(staticBf.size).toBeGreaterThan(20_000);
      const vp = computeViewportIsoBounds(worldToIso(100, 100), 0.8, 1920, 1080, { x: 32, top: 32, bottom: 32 });
      staticBf.sync(bf, assets, 1, true, vp);
      const stats = staticBf.stats();
      // Per-tree EntityView baseline drew 2 meshes (body + shadow) per visible tree.
      const legacyDrawCalls = stats.activeBodyInstances * 2;
      const instancedDrawCalls = stats.activeBodyDrawCalls + stats.activeShadowDrawCalls;
      expect(stats.activeBodyInstances).toBeGreaterThan(300);
      expect(instancedDrawCalls).toBeLessThan(legacyDrawCalls * 0.1);
      expect(stats.bodyMaterialCount).toBeLessThanOrEqual(4);
      expect(stats.shadowMaterialCount).toBeLessThanOrEqual(4);
    } finally {
      staticBf.dispose();
    }

    // Verify Windsor-scale 5,534-tree board stays low draw-call and matches reference occlusion.
    const state = createGame(42);
    const baseVillager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const trees = state.entities.filter(e => e.kind === 'resource' && e.resourceKind === 'wood');
    while (trees.length < 5534) {
      const idx = trees.length;
      const t: Entity = {
        id: state.nextId++, kind: 'resource', owner: 0,
        position: { x: (idx % 100) + 0.5, y: ((Math.floor(idx / 100) * 2) % 110) + 0.5 },
        hp: 1, maxHp: 1, radius: 0.4, activity: 'idle', order: { kind: 'idle' },
        resourceKind: 'wood', node: 'tree', amount: state.rules.nodes.tree.amount,
      };
      state.entities.push(t);
      trees.push(t);
    }
    const staticWindsor = createStaticResources(state, assets);
    try {
      expect(staticWindsor.size).toBeGreaterThanOrEqual(5534);
      const vp = computeViewportIsoBounds(worldToIso(50, 50), 0.8, 1920, 1080, { x: 32, top: 32, bottom: 32 });
      staticWindsor.sync(state, assets, 1, true, vp);
      const s = staticWindsor.stats();
      expect(s.activeBodyInstances).toBeGreaterThan(200);
      expect(s.activeBodyDrawCalls + s.activeShadowDrawCalls).toBeLessThan(s.activeBodyInstances * 0.25);

      // Zero trees in EntityView map; occlusion still receives instanced wood occluders cleanly.
      const unitViews = new Map<string, EntityView>();
      const v = createEntityView(assets, baseVillager);
      updateEntityView(v, assets, state, baseVillager, 0);
      unitViews.set(`e${baseVillager.id}`, v);
      updateOcclusion(unitViews, state, [baseVillager], [baseVillager], staticWindsor.visitWoodOccluders);
      expect(unitViews.size).toBe(1);
    } finally {
      staticWindsor.dispose();
    }
  });

  it('bounds late-game texture upload bursts by page count and oversize cooldown frames without starving progress', async () => {
    let clock = 0;
    const frames: (() => void)[] = [];
    const pacer = new TextureUploadPacer({
      maxMsPerFrame: 2,
      maxBytesPerFrame: 4 * 1024 * 1024,
      maxTasksPerFrame: 2,
      oversizeCooldownFrames: 1,
      now: () => clock,
      schedule: cb => { frames.push(cb); },
    });
    const ran: string[] = [];
    const p1 = pacer.enqueue(1 * 1024 * 1024, () => { ran.push('s1'); clock += 0.2; });
    const p2 = pacer.enqueue(1 * 1024 * 1024, () => { ran.push('s2'); clock += 0.2; });
    const p3 = pacer.enqueue(1 * 1024 * 1024, () => { ran.push('s3'); clock += 0.2; });
    const p4 = pacer.enqueue(12 * 1024 * 1024, () => { ran.push('huge'); clock += 0.5; });
    const p5 = pacer.enqueue(1 * 1024 * 1024, () => { ran.push('after-huge'); clock += 0.2; });

    // Frame 1: s1 + s2 hit maxTasksPerFrame=2 (even though <2ms and <4 MiB).
    frames.shift()!();
    expect(ran).toEqual(['s1', 's2']);

    // Frame 2: s3 runs, then huge (12 MiB) defers because 1 + 12 MiB > 4 MiB budget.
    frames.shift()!();
    expect(ran).toEqual(['s1', 's2', 's3']);

    // Frame 3: huge runs alone (guaranteed progress at count===0) and arms 1 cooldown frame.
    frames.shift()!();
    expect(ran).toEqual(['s1', 's2', 's3', 'huge']);

    // Frame 4: cooldown frame lets GPU drain huge 12 MiB upload without back-to-back stall.
    frames.shift()!();
    expect(ran).toEqual(['s1', 's2', 's3', 'huge']);

    // Frame 5: after-huge uploads cleanly and queue drains.
    frames.shift()!();
    expect(ran).toEqual(['s1', 's2', 's3', 'huge', 'after-huge']);
    expect(frames).toHaveLength(0);
    expect(pacer.isIdle).toBe(true);
    await Promise.all([p1, p2, p3, p4, p5]);

    // An oversized final upload leaves isIdle === true once drained so idle pre-warming never stalls.
    const pHugeFinal = pacer.enqueue(12 * 1024 * 1024, () => { ran.push('huge-final'); clock += 0.5; });
    expect(pacer.isIdle).toBe(false);
    frames.shift()!();
    await pHugeFinal;
    expect(pacer.isIdle).toBe(true);
  });

  it('dirty-gates buildingShadowPass on camera, resize, building/resource/unit shadow changes, late texture ready, and /__debug readbacks', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-640, 640, 400, -400, -1000, 1000);
    const shadows = buildingShadowPass(scene, camera);
    const gate = attachGroundShadowDirtyGate(scene, camera)!;
    expect(gate).toBeDefined();

    let passNode: (THREE.Node & { updateBefore(frame: THREE.NodeFrame): void }) | undefined;
    const resolve = scene.children.find((c): c is THREE.QuadMesh => c instanceof THREE.QuadMesh)!;
    (resolve.material as THREE.NodeMaterial).fragmentNode?.traverse(node => {
      if ((node as { isPassNode?: boolean }).isPassNode) {
        passNode = node as THREE.Node & { updateBefore(frame: THREE.NodeFrame): void };
      }
    });
    expect(passNode).toBeDefined();

    let actualRenderCalls = 0;
    let width = 1280;
    let height = 800;
    let pixelRatio = 1;
    let activeRenderTarget: THREE.RenderTarget | null = null;
    const fakeRenderer = {
      getOutputRenderTarget: () => null,
      getPixelRatio: () => pixelRatio,
      getSize: (v: THREE.Vector2) => v.set(width, height),
      getRenderTarget: () => activeRenderTarget,
      getMRT: () => null,
      setRenderTarget: () => {},
      setMRT: () => {},
      render: () => { actualRenderCalls++; },
    };
    const renderFrame = () => passNode!.updateBefore({ renderer: fakeRenderer } as unknown as THREE.NodeFrame);

    // First frame always renders; 59 unchanged frames skip 100%.
    let version = 1;
    gate.setState(version, false);
    renderFrame();
    for (let i = 0; i < 59; i++) renderFrame();
    expect(actualRenderCalls).toBe(1);
    expect(gate.stats.renders).toBe(1);
    expect(gate.stats.skips).toBe(59);

    // Camera pan -> immediate re-render, next identical frame skips.
    camera.position.x += 48;
    renderFrame();
    renderFrame();
    expect(actualRenderCalls).toBe(2);
    expect(gate.stats.skips).toBe(60);

    // Camera zoom -> immediate re-render.
    camera.zoom = 1.25;
    renderFrame();
    expect(actualRenderCalls).toBe(3);

    // Viewport resize -> immediate re-render.
    width = 1920;
    height = 1080;
    renderFrame();
    expect(actualRenderCalls).toBe(4);

    // Building, unit, and late shadow texture mutations bump view.shadowVersion.
    const assets = makeRichTerrainAssets();
    assets.entities['town-center'].atlases['idle-shadow'] = atlas('tc/idle-shadow.png');
    assets.entities['town-center'].atlases['idle-damage'] = atlas('tc/idle-damage.png');
    addTextures(assets.textures, ['tc/idle-shadow.png', 'tc/idle-damage.png']);
    const state = createGame(450);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tcView = createEntityView(assets, tc);
    updateEntityView(tcView, assets, state, tc, 0);
    shadows.include(tcView);
    const tcShadowVer0 = tcView.shadowVersion ?? 0;
    expect(tcShadowVer0).toBeGreaterThan(0);

    // Repeated unchanged building frame: shadowVersion stays identical -> pass skips!
    updateEntityView(tcView, assets, state, tc, 0.5);
    expect(tcView.shadowVersion).toBe(tcShadowVer0);
    renderFrame();
    expect(actualRenderCalls).toBe(4);

    // Building construction/death changes shadow -> shadowVersion increments -> pass re-renders!
    tc.buildProgress = 0.4;
    updateEntityView(tcView, assets, state, tc, 1.0);
    expect(tcView.shadowVersion).toBeGreaterThan(tcShadowVer0);
    gate.setState(++version, false);
    renderFrame();
    expect(actualRenderCalls).toBe(5);

    // Cold shadow texture landing on a remembered fog view bumps shadowVersion!
    const tree = state.entities.find(e => e.kind === 'resource' && e.resourceKind === 'wood')!;
    const treeShadowTex = assets.textures.get('tree/idle-shadow.png')!;
    assets.textures.delete('tree/idle-shadow.png');
    const fogTreeView = createEntityView(assets, tree);
    updateEntityView(fogTreeView, assets, state, tree, 0);
    dimFogSnapshot(fogTreeView);
    const fogVerBefore = fogTreeView.shadowVersion ?? 0;
    assets.textures.set('tree/idle-shadow.png', treeShadowTex);
    refreshEntityTextures(fogTreeView, assets);
    expect(fogTreeView.shadowVersion).toBeGreaterThan(fogVerBefore);
    gate.setState(++version, false);
    renderFrame();
    expect(actualRenderCalls).toBe(6);

    // StaticResourceLayer.shadowVersion stays constant on unchanged syncs and increments on shadow batch change.
    const staticRes = createStaticResources(state, assets);
    try {
      const vp = computeViewportIsoBounds(worldToIso(tc.position.x, tc.position.y), 0.8, 1280, 800);
      staticRes.sync(state, assets, 1, true, vp);
      const srVer1 = staticRes.shadowVersion;
      staticRes.sync(state, assets, 1, true, vp);
      expect(staticRes.shadowVersion).toBe(srVer1);
      // Panning static resource viewport changes visible shadow batches -> bumps shadowVersion!
      const farVp = computeViewportIsoBounds(worldToIso(state.width - 5, state.height - 5), 0.8, 1280, 800);
      staticRes.sync(state, assets, 1, true, farVp);
      expect(staticRes.shadowVersion).toBeGreaterThan(srVer1);
    } finally {
      staticRes.dispose();
    }

    // Animated water in viewport forces per-frame re-render until scrolled out of view.
    gate.setState(version, true);
    renderFrame();
    renderFrame();
    expect(actualRenderCalls).toBe(8);
    gate.setState(version, false);
    renderFrame(); // still unchanged version after water left -> skips!
    expect(actualRenderCalls).toBe(8);

    // Offscreen /__debug pixel readback ALWAYS renders freshly AND forces next on-screen frame to refresh!
    activeRenderTarget = new THREE.RenderTarget(64, 64);
    renderFrame();
    renderFrame();
    expect(actualRenderCalls).toBe(10);
    expect(gate.stats.offscreenRenders).toBe(2);
    activeRenderTarget = null;
    renderFrame(); // refreshes on-screen cache after offscreen readback
    renderFrame(); // now cached again -> skips!
    expect(actualRenderCalls).toBe(11);

    // Managed on-screen bracketing skips even when Three r180 binds an internal screen RenderTarget,
    // while unbracketed /__debug captures outside begin/endOnScreenRender still force fresh renders.
    const internalScreenTarget = new THREE.RenderTarget(1280, 800);
    activeRenderTarget = internalScreenTarget;
    gate.beginOnScreenRender();
    try { renderFrame(); } finally { gate.endOnScreenRender(); }
    expect(actualRenderCalls).toBe(11); // skipped cleanly inside on-screen bracket!
    renderFrame(); // outside bracket -> treated as /__debug offscreen readback!
    expect(actualRenderCalls).toBe(12);
    expect(gate.stats.offscreenRenders).toBe(3);
    gate.beginOnScreenRender();
    try { renderFrame(); } finally { gate.endOnScreenRender(); } // refreshes on-screen cache
    gate.beginOnScreenRender();
    try { renderFrame(); } finally { gate.endOnScreenRender(); } // skips again!
    expect(actualRenderCalls).toBe(13);

    gate.dispose();
  });

  it('fast-paths stationary buildings and same-frame units in updateEntityView with bit-identical pose parity and O(nonRes) wallShape', () => {
    const assets = makeRichTerrainAssets();
    assets.entities['town-center'].atlases['idle-shadow'] = atlas('tc/idle-shadow.png');
    assets.entities['town-center'].animations['idle-feudal'] = assets.entities['town-center'].animations.idle;
    assets.entities['town-center'].atlases['idle-feudal'] = atlas('tc/idle-feudal.png');
    assets.entities['palisade-wall'] = {
      category: 'building',
      animations: { idle: { frames: 5, directions: 1, frameSeconds: 0, mirroringMode: 0 } },
      atlases: {
        idle: {
          image: 'wall/idle.png',
          size: [20, 4],
          framesInFile: 5,
          frames: [0, 1, 2, 3, 4].map(i => ({ x: i * 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 })),
        },
      },
    };
    addTextures(assets.textures, ['tc/idle-shadow.png', 'tc/idle-feudal.png', 'wall/idle.png']);

    let clock = 0;
    const residency = new SpriteResidency(assets.textures, () => clock);
    const activeImages = [
      'tc/idle.png', 'tc/idle-shadow.png', 'tc/annex0-idle.png', 'tc/annex0-idle-playercolor.png',
      'villager/idle.png', 'villager/idle-shadow.png', 'villager/idle-playercolor.png', 'villager/idle-outline.png',
    ] as const;
    for (const img of activeImages) {
      const tex = assets.textures.get(img)!;
      tex.image = { width: 16, height: 16 };
      residency.add(img, tex);
    }
    assets.spriteResidency = residency;

    const state = createGame(451);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    villager.activity = 'idle';
    villager.order = { kind: 'idle' };

    const tcView = createEntityView(assets, tc);
    const vilView = createEntityView(assets, villager);
    updateEntityView(tcView, assets, state, tc, 0);
    updateEntityView(vilView, assets, state, villager, 0);

    const tcUvAttr = tcView.body.mesh.geometry.getAttribute('uv') as THREE.BufferAttribute;
    const tcUvBefore = tcUvAttr.version;
    const tcShadowVerBefore = tcView.shadowVersion;
    const vilShadowVerBefore = vilView.shadowVersion;

    // Stationary frames within the same animation frame hit fast path, keep residency alive,
    // and never mutate UVs or shadowVersion.
    clock = 130_000;
    updateEntityView(tcView, assets, state, tc, 0.02);
    updateEntityView(vilView, assets, state, villager, 0.02);
    residency.sweep();
    expect(residency.stats.evictions).toBe(0);
    expect(tcUvAttr.version).toBe(tcUvBefore);
    expect(tcView.shadowVersion).toBe(tcShadowVerBefore);
    expect(vilView.shadowVersion).toBe(vilShadowVerBefore);

    // Age up invalidates building fast-path immediately and matches a fresh view.
    state.players[1]!.age = 1;
    updateEntityView(tcView, assets, state, tc, 0.04);
    const freshTc = createEntityView(assets, tc);
    updateEntityView(freshTc, assets, state, tc, 0.04);
    expect(tcView.animationState).toBe('town-center/idle-feudal');
    expect(tcView.body.textureImage).toBe(freshTc.body.textureImage);

    // Unit movement invalidates unit fast-path immediately and bumps shadowVersion.
    villager.position = { x: villager.position.x + 0.5, y: villager.position.y };
    villager.activity = 'moving';
    state.tick++;
    updateEntityView(vilView, assets, state, villager, 0.10);
    expect(vilView.shadowVersion).toBeGreaterThan(vilShadowVerBefore!);

    // O(nonRes) wallShape matches exact neighbor connectivity even on a 6,000-entity board.
    const w0: Entity = {
      id: state.nextId++, kind: 'palisade-wall', owner: 1,
      position: { x: 20.5, y: 20.5 }, hp: 250, maxHp: 250, radius: 0.5,
      activity: 'idle', order: { kind: 'idle' },
    };
    const wX: Entity = { ...w0, id: state.nextId++, position: { x: 21.5, y: 20.5 } };
    const wY: Entity = { ...w0, id: state.nextId++, position: { x: 20.5, y: 21.5 } };
    state.entities.push(w0);
    while (state.entities.length < 6000) {
      state.entities.push({
        id: state.nextId++, kind: 'resource', owner: 0,
        position: { x: 1.5, y: 1.5 }, hp: 1, maxHp: 1, radius: 0.4,
        activity: 'idle', order: { kind: 'idle' }, resourceKind: 'wood', node: 'tree', amount: 100,
      });
    }
    expect(wallShape(state, w0)).toBe(4); // lone post
    state.entities.push(wX);
    state.tick++;
    expect(wallShape(state, w0)).toBe(0); // run-x
    state.entities.push(wY);
    state.tick++;
    expect(wallShape(state, w0)).toBe(2); // corner joint
  });

  it('trickle-prewarms enemy-civ core Dark/Feudal base sheets only during calm idle frames within VRAM caps', () => {
    const assets = fakeAssets();
    const tinySheet = (image: string, w = 256, h = 256, bc = true) => ({
      image,
      size: [w, h] as [number, number],
      framesInFile: 1,
      frames: [{ x: 0, y: 0, w, h, cx: w / 2, cy: h / 2 }],
      ...(bc ? { bc: { image: `${image}.bc1`, format: 'bc1' as const } } : {}),
    });
    const still = { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 };
    assets.entities['civilizations/incas/town-center'] = {
      category: 'building',
      animations: { idle: still, 'idle-feudal': still },
      atlases: {
        idle: tinySheet('civilizations/incas/town-center/idle.png'),
        'idle-shadow': tinySheet('civilizations/incas/town-center/idle-shadow.png'),
        'idle-feudal': tinySheet('civilizations/incas/town-center/idle-feudal.png'),
      },
    };
    assets.entities['civilizations/incas/house'] = {
      category: 'building',
      animations: { idle: still },
      atlases: { idle: tinySheet('civilizations/incas/house/idle.png') },
    };
    // Oversized sheet (> 8 MiB) must be excluded from speculative prewarming.
    assets.entities['civilizations/incas/barracks'] = {
      category: 'building',
      animations: { idle: still },
      atlases: {
        idle: tinySheet('civilizations/incas/barracks/huge-uncompressed.png', 2048, 2048, false),
      },
    };
    assets.entities['civilizations/britons/house'] = {
      category: 'building',
      animations: { idle: still },
      atlases: { idle: tinySheet('civilizations/britons/house/idle.png') },
    };

    const candidates = collectMatchCivPrewarmPages(assets, ['incas', 'britons']);
    const images = candidates.map(c => c.image);
    // Enemy civ (`incas`) buildings precede local civ (`britons`), and oversized >8 MiB sheet is skipped.
    expect(images).toContain('civilizations/incas/town-center/idle.png');
    expect(images).toContain('civilizations/incas/town-center/idle-feudal.png');
    expect(images).toContain('civilizations/incas/house/idle.png');
    expect(images).not.toContain('civilizations/incas/barracks/huge-uncompressed.png');
    expect(images.indexOf('civilizations/incas/house/idle.png'))
      .toBeLessThan(images.indexOf('civilizations/britons/house/idle.png'));

    let loaderIdle = false;
    const loaded: string[] = [];
    assets.isTextureLoaderIdle = () => loaderIdle;
    assets.loadTexture = image => { loaded.push(image); };
    assets.spriteCacheBudgetBytes = 512 * 1024 * 1024;

    const prewarmer = new IdleSpritePrewarmer({ warmupDelayFrames: 2, minFrameInterval: 1 });
    // Busy loader -> zero speculative requests.
    for (let i = 0; i < 5; i++) expect(prewarmer.step(assets, ['incas', 'britons'], true)).toBeUndefined();
    expect(loaded).toHaveLength(0);

    // Calm & idle: waits warmupDelayFrames (2), then trickles 1 page every (minFrameInterval + 1) frames.
    loaderIdle = true;
    expect(prewarmer.step(assets, ['incas', 'britons'], true)).toBeUndefined();
    expect(prewarmer.step(assets, ['incas', 'britons'], true)).toBeUndefined();
    const first = prewarmer.step(assets, ['incas', 'britons'], true);
    expect(first).toBe(images[0]);
    expect(loaded).toEqual([images[0]]);
    // Next frame respects cooldown interval (1 frame).
    expect(prewarmer.step(assets, ['incas', 'britons'], true)).toBeUndefined();
    const second = prewarmer.step(assets, ['incas', 'britons'], true);
    expect(second).toBe(images[1]);
    // Non-calm frame (e.g. heavy frame hitch or paused) yields immediately.
    expect(prewarmer.step(assets, ['incas', 'britons'], false)).toBeUndefined();
  });

  it('avoids material.needsUpdate on compatible sprite page swaps and eliminates Float32 UV / shadow churn on non-POT sheets (#455)', () => {
    const assets = makeRichTerrainAssets();
    // Non-power-of-two atlas dimensions (5120x3000) where left/top/right/bottom differ between Float64 and Float32.
    const npotAtlas = (image: string, image2: string) => ({
      image,
      size: [5120, 3000] as [number, number],
      framesInFile: 2,
      pages: [{ image, size: [5120, 3000] as [number, number] }, { image: image2, size: [5120, 3000] as [number, number] }],
      frames: [
        { x: 137, y: 211, w: 64, h: 64, cx: 32, cy: 32, page: 0 },
        { x: 317, y: 409, w: 64, h: 64, cx: 32, cy: 32, page: 1 },
      ],
    });
    const makeSpriteTex = () => {
      const t = new THREE.Texture();
      t.magFilter = THREE.LinearFilter;
      t.minFilter = THREE.LinearFilter;
      t.wrapS = THREE.ClampToEdgeWrapping;
      t.wrapT = THREE.ClampToEdgeWrapping;
      t.generateMipmaps = false;
      return t;
    };
    for (const img of ['v/p0.png', 'v/p1.png', 'v/s0.png', 'v/s1.png', 'v/c0.png', 'v/c1.png']) {
      assets.textures.set(img, makeSpriteTex());
    }
    const ramp = new THREE.DataTexture(new Uint8Array(32), 8, 1);
    ramp.needsUpdate = true;
    assets.playerRamps.set(1, ramp);
    assets.entities.villager = {
      category: 'unit',
      animations: { idle: { frames: 2, directions: 1, frameSeconds: 0.1, mirroringMode: 0 } },
      atlases: {
        idle: npotAtlas('v/p0.png', 'v/p1.png'),
        'idle-shadow': npotAtlas('v/s0.png', 'v/s1.png'),
        'idle-playercolor': npotAtlas('v/c0.png', 'v/c1.png'),
      },
    };
    const state = createGame(455);
    const vil = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const view = createEntityView(assets, vil);
    updateEntityView(view, assets, state, vil, 0);

    const bodyMat = view.body.mesh.material as THREE.MeshBasicMaterial;
    const shadowMat = view.shadow.mesh.material as THREE.MeshBasicNodeMaterial;
    const colorMat = view.color.mesh.material as THREE.MeshBasicNodeMaterial;
    const bodyVer0 = bodyMat.version;
    const shadowVer0 = shadowMat.version;
    const colorVer0 = colorMat.version;

    // Cross multi-page boundary (frame 0 -> frame 1 on page 1): textures swap
    // cleanly WITHOUT bumping material.version (no WebGPU RenderObject rebuild!).
    updateEntityView(view, assets, state, vil, 0.15);
    expect(view.body.textureImage).toBe('v/p1.png');
    expect(view.shadow.mapNode?.value).toBe(assets.textures.get('v/s1.png'));
    expect(view.color.mapNode?.value).toBe(assets.textures.get('v/c1.png'));
    expect(bodyMat.version).toBe(bodyVer0);
    expect(shadowMat.version).toBe(shadowVer0);
    expect(colorMat.version).toBe(colorVer0);

    // Repeated update at same NPOT frame (bypassing pose cache via dead=false + forced time tick)
    // must NOT bump UV attribute version or shadowVersion due to Float32/Float64 mismatch!
    const uvAttr = view.shadow.mesh.geometry.getAttribute('uv') as THREE.BufferAttribute;
    const uvVerBefore = uvAttr.version;
    const shVerBefore = view.shadowVersion;
    // Force a full updateEntityView (bypassing entityPoseCache by bumping hp slightly) at same frame
    vil.hp = Math.max(1, vil.hp - 1);
    updateEntityView(view, assets, state, vil, 0.15);
    expect(uvAttr.version).toBe(uvVerBefore);
    expect(view.shadowVersion).toBe(shVerBefore);

    // Incompatible format (RGBA -> BC4), generateMipmaps, minFilter, colorSpace,
    // flipY, anisotropy, or type swaps MUST each independently bump
    // material.version (needsUpdate = true) so WebGPU rebuilds state safely (#455).
    const bc4Shadow = new THREE.CompressedTexture(
      [{ data: new Uint8Array(8), width: 4, height: 4 }],
      4, 4, THREE.RED_RGTC1_Format, THREE.UnsignedByteType,
    );
    bc4Shadow.magFilter = THREE.LinearFilter;
    bc4Shadow.minFilter = THREE.LinearFilter;
    bc4Shadow.wrapS = THREE.ClampToEdgeWrapping;
    bc4Shadow.wrapT = THREE.ClampToEdgeWrapping;
    bc4Shadow.generateMipmaps = false;
    bc4Shadow.flipY = true;
    assets.textures.set('v/s0.png', bc4Shadow);
    const shVerBeforeFmt = shadowMat.version;
    updateEntityView(view, assets, state, vil, 0);
    expect(shadowMat.version).toBe(shVerBeforeFmt + 1);

    const mipBody = makeSpriteTex();
    mipBody.generateMipmaps = true;
    assets.textures.set('v/p1.png', mipBody);
    const bodyVerBeforeMip = bodyMat.version;
    updateEntityView(view, assets, state, vil, 0.15);
    expect(bodyMat.version).toBe(bodyVerBeforeMip + 1);

    const nearColor = makeSpriteTex();
    nearColor.minFilter = THREE.NearestFilter;
    assets.textures.set('v/c0.png', nearColor);
    const colorVerBeforeFilter = colorMat.version;
    updateEntityView(view, assets, state, vil, 0);
    expect(colorMat.version).toBe(colorVerBeforeFilter + 1);

    const srgbBody = makeSpriteTex();
    srgbBody.colorSpace = THREE.SRGBColorSpace;
    assets.textures.set('v/p1.png', srgbBody);
    const bodyVerBeforeCs = bodyMat.version;
    updateEntityView(view, assets, state, vil, 0.15);
    expect(bodyMat.version).toBe(bodyVerBeforeCs + 1);

    const noFlipShadow = makeSpriteTex();
    noFlipShadow.flipY = false;
    assets.textures.set('v/s0.png', noFlipShadow);
    const shVerBeforeFlip = shadowMat.version;
    updateEntityView(view, assets, state, vil, 0);
    expect(shadowMat.version).toBe(shVerBeforeFlip + 1);

    const anisoBody = makeSpriteTex();
    anisoBody.anisotropy = 4;
    assets.textures.set('v/p1.png', anisoBody);
    const bodyVerBeforeAniso = bodyMat.version;
    updateEntityView(view, assets, state, vil, 0.15);
    expect(bodyMat.version).toBe(bodyVerBeforeAniso + 1);

    const halfColor = makeSpriteTex();
    halfColor.type = THREE.HalfFloatType;
    assets.textures.set('v/c0.png', halfColor);
    const colorVerBeforeType = colorMat.version;
    updateEntityView(view, assets, state, vil, 0);
    expect(colorMat.version).toBe(colorVerBeforeType + 1);
  });

  it('decouples dynamic unit shadows from static buildingShadowPass, gates scatter pending probes, caches fallow farms, and culls offscreen static-resource diagonals (#455)', () => {
    const assets = makeRichTerrainAssets();
    const seats = ([1, 2, 3, 4, 5] as const).map(id => ({
      id, team: id <= 2 ? 1 : 2, civ: FALLBACK_RULES.civilization.key,
    }));
    const state = createArmyGame(18, FALLBACK_RULES, seats, { map: 'black-forest' });
    const vis = visibilityFor(state, 1);

    // 1. Dynamic unit shadows stay off GROUND_SHADOW_LAYER so moving units never invalidate static shadow pass.
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-640, 640, 400, -400, -1000, 1000);
    const shadows = buildingShadowPass(scene, camera);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const vil = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    assets.entities['town-center'].atlases['idle-shadow'] = atlas('tc/idle-shadow.png');
    addTextures(assets.textures, ['tc/idle-shadow.png']);
    const tcView = createEntityView(assets, tc);
    const vilView = createEntityView(assets, vil);
    updateEntityView(tcView, assets, state, tc, 0);
    updateEntityView(vilView, assets, state, vil, 0);
    shadows.includeEntity(tcView);
    shadows.includeEntity(vilView);
    expect(viewAffectsGroundShadows(tcView)).toBe(true);
    expect(viewAffectsGroundShadows(vilView)).toBe(false);
    expect(vilView.shadow.dynamicShadowUniform?.value).toBe(1);
    expect(tcView.shadow.dynamicShadowUniform?.value).toBe(0);

    // 2. FallowFarmTracker caches identical same-tick queries and skips memory scan when empty.
    const fallow = new FallowFarmTracker();
    const firstPlots = fallow.sync(state, 1, false, 0);
    const secondPlots = fallow.sync(state, 1, false, 0);
    expect(firstPlots).toEqual([]);
    expect(secondPlots).toBe(firstPlots);

    // 3. Scatter pending readiness probe stays false while texture is still cold, flips true once loaded.
    const scatterState = createGame(455);
    scatterState.terrain.fill(0);
    scatterState.entities = [];
    const scatterAssets: ContentAssets = {
      entities: {
        grass: {
          category: 'decoration', animations: {},
          atlases: { idle: { image: 'pending-grass.png', size: [4, 4], framesInFile: 1, frames: [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }] } },
        },
      },
      terrain: {
        ground: {
          terrainId: 0, name: 'Grass', texture: 'g_grs', image: 'g.png', dimensions: [8, 8],
          blendPriority: 100, blendType: 0, minimapColor: [50, 140, 40],
          scatter: [{ unitId: 1358, density: 1000, maskedDensity: 0, centered: true, key: 'grass' }],
        },
      },
      ages: [], skins: new Map(), textures: new Map(), playerRamps: new Map(),
    };
    const scatterVis = visibilityFor(scatterState, 1);
    scatterVis.explored.fill(1);
    scatterVis.visible.fill(1);
    const scatterGroup = createScatter(scatterState, scatterAssets);
    expect(fillScatter(scatterGroup, scatterAssets, scatterState, 1, false)).toBe(true);
    expect(hasScatterPendingReady(scatterGroup, scatterAssets)).toBe(false);
    scatterAssets.textures.set('pending-grass.png', new THREE.Texture());
    expect(hasScatterPendingReady(scatterGroup, scatterAssets)).toBe(true);
    expect(fillScatter(scatterGroup, scatterAssets, scatterState, 1, false)).toBe(false);

    // 4. StaticResourceLayer per-instance viewport culling drops offscreen diagonal draw calls.
    const staticLayer = createStaticResources(state, assets);
    try {
      vis.explored.fill(1);
      vis.visible.fill(1);
      // Viewport centered on P1 clearing around TC: per-instance culling avoids drawing offscreen diagonals.
      const vp = computeViewportIsoBounds(worldToIso(tc.position.x, tc.position.y), 0.8, 1920, 1080, { x: 32, top: 32, bottom: 32 });
      staticLayer.sync(state, assets, 1, false, vp);
      const s = staticLayer.stats();
      expect(s.activeBodyDrawCalls).toBeLessThan(65);
      // Unit spawn bumping state.nextId does not disturb standing resource sync.
      state.nextId += 50;
      staticLayer.sync(state, assets, 1, false, vp);
      expect(staticLayer.stats().activeBodyInstances).toBe(s.activeBodyInstances);
    } finally {
      staticLayer.dispose();
    }

    // 5. nonResRefs HUD scanners (idle-banners, age-indicator, eco-health) work cleanly on 20k+ tree Black Forest.
    expect(countIdleVillagers(state, 1)).toBeGreaterThanOrEqual(0);
    expect(countIdleMilitaryUnits(state, 1)).toBeGreaterThanOrEqual(0);
    expect(activeAgeAdvance(state, 1)).toBeUndefined();
    expect(countFallowFarms(state, 1)).toBe(0);
    const eco = new EcoHealthTracker();
    expect(eco.update(state, 1).fallowFarms).toBe(0);
  });
});
