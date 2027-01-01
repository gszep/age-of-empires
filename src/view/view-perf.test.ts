import { afterEach, describe, expect, it, vi } from 'vitest';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES, isBuilding, NODE_OF_RESOURCE, type NodeKind } from '../sim/data';
import { rulesForPlayer } from '../sim/civilizations';
import { createGame, stepGame } from '../sim/game';
import { visibilityFor } from '../sim/army-teams';
import { updateVisibility } from '../sim/visibility';
import type { Entity, GameState, PlayerId, ReadonlyGameState, ResourceKind, UnitKind } from '../sim/types';
import type { ContentAssets, ImportedTerrain } from './assets';
import { isoDepth } from './iso';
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
  createEntityView,
  dimFogSnapshot,
  playerColorHex,
  refreshEntityTextures,
  updateEntityView,
  updateOcclusion,
  type EntityView,
} from './sprites';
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
): { pixels: Uint8ClampedArray; rects: { color: string; rect: [number, number, number, number] }[] } {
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

  const rects: { color: string; rect: [number, number, number, number] }[] = [];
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
  const drawDot = (x: number, y: number, color: string, size: number) => {
    const p = toCanvas(x, y);
    rects.push({ color, rect: [p.x - size / 2, p.y - size / 2, size, size] });
  };
  const drawBuilding = (kind: Entity['kind'], owner: PlayerId | 0, x: number, y: number, color: string) => {
    if (!isBuilding(kind)) return false;
    if (rulesForPlayer(state, owner).buildings[kind].minimapMode !== 0) {
      const p = toCanvas(x, y);
      rects.push({ color, rect: [Math.round(p.x - 1), Math.round(p.y - 1), 2, 2] });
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
    drawDot(entity.position.x, entity.position.y, color, entity.kind === 'resource' ? resourceDotSize : 2.5);
  }
  for (const remembered of reveal ? [] : Object.values(visibility.memory)) {
    if (!minimapShowsEntity(remembered, state, player, filter)) continue;
    const index = Math.floor(remembered.y) * state.width + Math.floor(remembered.x);
    if (visibility.visible[index] === 1) continue;
    const color = remembered.kind === 'resource'
      ? resColor(remembered.resource, remembered.node, remembered.resource === 'wood' ? woodShade(remembered.x, remembered.y) : undefined)
      : (remembered.owner === 0 && gaiaColor(remembered.kind)) || ownerColor(remembered.owner);
    if (drawBuilding(remembered.kind, remembered.owner, remembered.x, remembered.y, color)) continue;
    drawDot(remembered.x, remembered.y, color, remembered.kind === 'resource' ? resourceDotSize : 3);
  }
  return { pixels, rects };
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
      expect(actual.rects).toEqual(expected.rects);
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
