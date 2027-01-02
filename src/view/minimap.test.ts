import { afterEach, describe, expect, it, vi } from 'vitest';
import { Minimap, minimapReliefShade, minimapResourceDotSize, minimapTerrainColor, minimapShowsEntity, type MinimapColorMode, type MinimapFilter } from './minimap';
import type { Entity, EntityKind, PlayerId } from '../sim/types';
import { createGame } from '../sim/game';
import { playerColorHex } from './sprites';
import { visibilityFor } from '../sim/army-teams';

describe('minimap resource density', () => {
  it('keeps classic-board resource dots at their established size', () => {
    expect(minimapResourceDotSize(120, 120)).toBe(3);
  });

  it('shrinks Windsor tree dots to one pixel instead of covering ten tiles each', () => {
    expect(minimapResourceDotSize(392, 392)).toBe(1);
  });
});

describe('minimap relief', () => {
  const field = (heightAt: (x: number, y: number) => number) => ({
    width: 7, height: 5,
    elevation: Array.from({ length: 35 }, (_, i) => heightAt(i % 7, Math.floor(i / 7))),
  });

  it('keeps elevated plateaus flat, including map boundaries', () => {
    for (const level of [0, 4, 19.25]) {
      const state = field(() => level);
      for (let y = 0; y < state.height; y++) for (let x = 0; x < state.width; x++) {
        expect(minimapReliefShade(state, x, y)).toBe(1);
      }
    }
  });

  it.each([
    ['x', (x: number, _y: number) => x, 0],
    ['y', (_x: number, y: number) => y, 2],
    ['screen-horizontal', (x: number, y: number) => x - y, 0],
  ] as const)('gives opposite %s slopes opposite shades without depending on altitude', (_name, heightAt, shade) => {
    const descending = field((x, y) => 30 - heightAt(x, y));
    const ascending = field((x, y) => heightAt(x, y));
    const raised = field((x, y) => 100 + heightAt(x, y));
    expect(minimapReliefShade(descending, 3.5, 2.5)).toBe(2 - shade);
    expect(minimapReliefShade(ascending, 3.5, 2.5)).toBe(shade);
    expect(minimapReliefShade(raised, 3.5, 2.5)).toBe(shade);
  });

  it('leaves a slope perpendicular to the shading axis neutral', () => {
    expect(minimapReliefShade(field((x, y) => 10 + x + y), 3, 2)).toBe(1);
  });

  it('lights the screen-right faces of a four-sided hill, not both front faces', () => {
    const state = field((x, y) => Math.max(0, 3 - Math.abs(x - 3) - Math.abs(y - 2)));
    // Relative to the peak: -x projects upper-right; +y projects lower-right.
    expect(minimapReliefShade(state, 2, 2)).toBe(0);
    expect(minimapReliefShade(state, 3, 3)).toBe(0);
    // +x projects lower-left; -y projects upper-left.
    expect(minimapReliefShade(state, 4, 2)).toBe(2);
    expect(minimapReliefShade(state, 3, 1)).toBe(2);
    expect(minimapReliefShade(state, 3, 2)).toBe(1);
  });

  it('handles old flat snapshots without elevation and ignores numerical noise', () => {
    expect(minimapReliefShade({ width: 7, height: 5, elevation: [] }, 3, 2)).toBe(1);
    expect(minimapReliefShade(field((x, y) => 4 + (x + y) * 1e-9), 3, 2)).toBe(1);
  });
});

describe('minimap terrain color modes', () => {
  it('returns color unchanged in color mode', () => {
    const rgb = [100, 150, 200] as const;
    expect(minimapTerrainColor(rgb, 'color')).toEqual(rgb);
  });

  it('converts to grayscale using standard luminance formula', () => {
    const rgb = [255, 128, 64] as const;
    const grey = minimapTerrainColor(rgb, 'grayscale');
    const expected = Math.round(255 * 0.299 + 128 * 0.587 + 64 * 0.114);
    expect(grey).toEqual([expected, expected, expected]);
  });

  it('returns undefined for noterrain mode (terrain rendering is skipped elsewhere)', () => {
    const rgb = [100, 150, 200] as const;
    expect(minimapTerrainColor(rgb, 'noterrain')).toBeUndefined();
  });

  it('handles undefined input in all modes', () => {
    expect(minimapTerrainColor(undefined, 'color')).toBeUndefined();
    expect(minimapTerrainColor(undefined, 'grayscale')).toBeUndefined();
    expect(minimapTerrainColor(undefined, 'noterrain')).toBeUndefined();
  });
});

describe('minimap entity filtering', () => {
  // Exercise actual player/civilisation lookup, not the owner=0 bypass which
  // concealed the incomplete fixture in the first attempt.
  const state = createGame(138);
  const shows = (kind: EntityKind, filter: MinimapFilter, owner: PlayerId | 0 = 1) =>
    minimapShowsEntity({ kind, owner, order: { kind: 'idle' } }, state, 1, filter);

  it('shows all entities in all filter mode', () => {
    for (const kind of ['villager', 'militia', 'resource', 'relic', 'market'] as const)
      expect(shows(kind, 'all')).toBe(true);
  });

  it('shows combat/support units, not armed villagers, animals or buildings (41051)', () => {
    for (const kind of ['militia', 'archer', 'monk', 'galley'] as const)
      expect(shows(kind, 'military', 2), kind).toBe(true);
    for (const kind of ['villager', 'resource', 'relic', 'boar', 'sheep', 'fishing-ship',
      'trade-cart', 'barracks', 'castle', 'watch-tower'] as const)
      expect(shows(kind, 'military'), kind).toBe(false);
  });

  it('shows idle own workers, own traders and any trade building (41053)', () => {
    for (const kind of ['villager', 'trade-cart', 'trade-cog', 'market', 'dock'] as const)
      expect(shows(kind, 'economy'), kind).toBe(true);
    for (const kind of ['militia', 'archer', 'resource', 'house', 'town-center', 'mill'] as const)
      expect(shows(kind, 'economy'), kind).toBe(false);
    expect(shows('market', 'economy', 2)).toBe(true);
    expect(shows('dock', 'economy', 2)).toBe(true);
    expect(shows('villager', 'economy', 2)).toBe(false);
    expect(shows('trade-cart', 'economy', 2)).toBe(false);
    expect(minimapShowsEntity({ kind: 'villager', owner: 1, order: { kind: 'gather', targetId: 1 } }, state, 1, 'economy')).toBe(false);
    expect(minimapShowsEntity({ kind: 'villager', owner: 1 }, state, 1, 'economy')).toBe(false);
  });

  it('uses capabilities and class for new data-driven units, including converted stats', () => {
    const unit = { ...state.rules.units.militia, datClass: 4 };
    expect(minimapShowsEntity({ kind: 'militia', owner: 1, convertedRules: unit }, state, 1, 'military')).toBe(false);
    expect(minimapShowsEntity({ kind: 'villager', owner: 1, convertedRules: state.rules.units.militia }, state, 1, 'military')).toBe(true);
  });
});

describe('minimap draw mode integration', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('rewrites land and water on switching, preserves fog, filters live and remembered dots without mutating state', () => {
    const state = createGame(138);
    state.width = 2; state.height = 2;
    state.terrain = [0, 1, 0, 1]; state.elevation = [0, 0, 0, 0];
    visibilityFor(state, 1).visible = [1, 1, 0, 0];
    visibilityFor(state, 1).explored = [1, 1, 1, 0];
    visibilityFor(state, 1).memory = { 999: { id: 999, kind: 'market', owner: 2, x: 0, y: 1,
      hp: 100, maxHp: 100, lastSeenAt: 0 } };
    state.entities = state.entities.filter(e => e.owner === 1 && e.kind === 'villager').slice(0, 1);
    state.entities[0].position = { x: 0, y: 0 };
    state.entities[0].order = { kind: 'idle' };
    const before = JSON.stringify(state);
    let pixels = new Uint8ClampedArray();
    const fillRect = vi.fn();
    const context = { fillRect, save() {}, restore() {}, setTransform() {}, clearRect() {}, drawImage() {},
      beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {},
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (image: ImageData) => { pixels = new Uint8ClampedArray(image.data); } };
    const canvas = { width: 240, height: 130, getContext: () => context } as unknown as HTMLCanvasElement;
    vi.stubGlobal('document', { createElement: () => canvas });
    const map = new Minimap(canvas);
    const draw = () => { fillRect.mockClear(); map.draw(state, { x: 1, y: 1 }, { w: 1, h: 1 }); return [...pixels]; };
    const color = draw();
    expect(fillRect).toHaveBeenCalledTimes(2);
    expect(color.slice(12, 16)).toEqual([0, 0, 0, 255]);
    expect(color[8]).toBeLessThan(color[0]); // remembered terrain still shaded
    map.colorMode = 'grayscale'; const gray = draw();
    expect(gray[0]).toBe(gray[1]); expect(gray[4]).toBe(gray[5]);
    expect(gray).not.toEqual(color);
    map.colorMode = 'noterrain';
    expect(draw()).toEqual([0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255]);
    map.colorMode = 'color'; expect(draw()).toEqual(color);
    map.filter = 'military'; draw(); expect(fillRect).not.toHaveBeenCalled();
    map.filter = 'economy'; draw(); expect(fillRect).toHaveBeenCalledTimes(2);
    map.filter = 'all'; draw(); expect(fillRect).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(state)).toBe(before);
  });
});

describe('minimap privacy across every filter and terrain mode', () => {
  afterEach(() => vi.unstubAllGlobals());
  const modes = (['all', 'military', 'economy'] as const).flatMap(filter =>
    (['color', 'grayscale', 'noterrain'] as const).map(colorMode => ({ filter, colorMode })));

  function fixture(filter: MinimapFilter, colorMode: MinimapColorMode) {
    const state = createGame(138);
    state.width = 2; state.height = 2;
    state.terrain = [0, 1, 10, 24]; state.elevation = [0, 0, 0, 0];
    state.entities = [];
    const visibility = visibilityFor(state, 1);
    visibility.visible = [0, 0, 0, 0];
    visibility.explored = [0, 0, 0, 0];
    visibility.memory = {};
    let pixels: number[] = [];
    const dots: { color: string; rect: number[] }[] = [];
    const context = { fillStyle: '',
      fillRect: (x: number, y: number, w: number, h: number) => {
        dots.push({ color: context.fillStyle, rect: [x, y, w, h] });
      },
      save() {}, restore() {}, setTransform() {}, clearRect() {}, drawImage: vi.fn(),
      beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {},
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: (image: ImageData) => { pixels = Array.from(image.data); } };
    const canvas = { width: 240, height: 130, getContext: () => context } as unknown as HTMLCanvasElement;
    // Distinct tile buffer: changing its dimensions must not resize the display canvas.
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
    const map = new Minimap(canvas, 1);
    map.filter = filter; map.colorMode = colorMode;
    const enemy = (kind: 'militia' | 'market'): Entity => ({ id: 999, kind, owner: 2,
      position: { x: 0.5, y: 1.5 }, hp: 100, maxHp: 100, radius: 0.2,
      activity: 'idle', order: { kind: 'idle' } });
    const draw = () => {
      dots.length = 0; context.drawImage.mockClear();
      map.draw(state, { x: 1, y: 1 }, { w: 1, h: 1 }); // normal player view, never debug reveal
      expect(context.drawImage).toHaveBeenCalledTimes(1);
      return { pixels: [...pixels], dots: [...dots] };
    };
    return { state, visibility, enemy, draw };
  }

  describe.each(modes)('$filter / $colorMode', ({ filter, colorMode }) => {
    it('does not draw a live enemy soldier outside current sight, even on explored ground', () => {
      const { state, visibility, enemy, draw } = fixture(filter, colorMode);
      state.entities = [enemy('militia')];
      for (const explored of [0, 1]) {
        visibility.explored[2] = explored;
        expect(draw().dots).toEqual([]);
      }
      // Positive control: absence above is visibility, not a broken draw recorder.
      visibility.visible[2] = 1;
      expect(draw().dots).toHaveLength(filter === 'economy' ? 0 : 1);
      visibility.visible[2] = 0;
      expect(draw().dots).toEqual([]);
    });

    it('does not draw a never-seen enemy market or create a memory of it', () => {
      const { state, visibility, enemy, draw } = fixture(filter, colorMode);
      const empty = draw();
      state.entities = [enemy('market')];
      expect(draw()).toEqual(empty);
      expect(visibility.memory).toEqual({});
      visibility.explored[2] = 1; // explored terrain does not mean this building was seen
      expect(draw().dots).toEqual([]);
      expect(visibility.memory).toEqual({});
      visibility.visible[2] = 1;
      expect(draw().dots).toHaveLength(filter === 'military' ? 0 : 1);
    });

    it('retains only the last-seen market marker through an unseen death/removal', () => {
      const { state, visibility, enemy, draw } = fixture(filter, colorMode);
      const market = enemy('market');
      state.entities = [market];
      visibility.visible[2] = visibility.explored[2] = 1;
      visibility.memory[market.id] = { id: market.id, kind: 'market', owner: 2,
        x: market.position.x, y: market.position.y, hp: 100, maxHp: 100, lastSeenAt: state.tick };
      const expectedDots = filter === 'military' ? [] : [{ color: playerColorHex(undefined, 2), rect: [179, 64, 2, 2] }];
      expect(draw().dots).toEqual(expectedDots); // live marker; visible memory must not duplicate it
      visibility.visible[2] = 0;
      const remembered = draw();
      expect(remembered.dots).toEqual(expectedDots);
      const memoryBefore = JSON.stringify(visibility.memory);
      market.hp = 0; market.dead = true;
      expect(draw()).toEqual(remembered); // unseen death cannot clear or alter the marker
      state.entities = [];
      expect(draw()).toEqual(remembered); // no live entity needed: this is the memory path
      expect(JSON.stringify(visibility.memory)).toBe(memoryBefore);
      visibility.visible[2] = 1;
      expect(draw().dots).toEqual([]); // seeing the now-empty location suppresses stale memory
    });

    it('keeps unexplored land and water opaque black, including Simple and No Terrain', () => {
      const { state, visibility, draw } = fixture(filter, colorMode);
      const black = Array.from({ length: 4 }, () => [0, 0, 0, 255]).flat();
      expect(draw().pixels).toEqual(black);
      state.terrain = [1, 24, 0, 10]; // hidden terrain identity cannot affect output
      expect(draw().pixels).toEqual(black);
      visibility.visible[0] = visibility.explored[0] = 1;
      const revealed = draw().pixels;
      expect(revealed.slice(4)).toEqual(black.slice(4));
      if (colorMode === 'noterrain') expect(revealed).toEqual(black);
      else expect(revealed.slice(0, 3).some(channel => channel > 0)).toBe(true);
    });
  });
});

describe('minimap offscreen terrain & static-resource caching (#438)', () => {
  afterEach(() => vi.unstubAllGlobals());

  function makeLayeredFixture(width = 64, height = 64) {
    let putImageDataCalls = 0;
    let displayDrawImageCalls = 0;
    let offscreenResourceFillRects = 0;
    let displayFillRects = 0;
    const offscreenDots: { color: string; rect: number[] }[] = [];
    const displayDots: { color: string; rect: number[] }[] = [];
    let latestPixels = new Uint8ClampedArray();

    const makeDisplayCtx = () => {
      const ctx = {
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        globalAlpha: 1,
        clearRect() {},
        save() {},
        restore() {},
        setTransform() {},
        drawImage() { displayDrawImageCalls++; },
        fillRect(x: number, y: number, w: number, h: number) {
          displayFillRects++;
          displayDots.push({ color: ctx.fillStyle, rect: [x, y, w, h] });
        },
        beginPath() {},
        moveTo() {},
        lineTo() {},
        closePath() {},
        stroke() {},
        arc() {},
      };
      return ctx;
    };

    const makeOffscreenCtx = () => {
      const ctx = {
        fillStyle: '',
        clearRect() {},
        createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
        putImageData(image: ImageData) {
          putImageDataCalls++;
          latestPixels = new Uint8ClampedArray(image.data);
        },
        fillRect(x: number, y: number, w: number, h: number) {
          offscreenResourceFillRects++;
          offscreenDots.push({ color: ctx.fillStyle, rect: [x, y, w, h] });
        },
      };
      return ctx;
    };

    vi.stubGlobal('document', {
      createElement: () => {
        const ctx = makeOffscreenCtx();
        return { width: 0, height: 0, getContext: () => ctx };
      },
    });
    const displayCtx = makeDisplayCtx();
    const canvas = { width: 240, height: 130, getContext: () => displayCtx } as unknown as HTMLCanvasElement;
    const state = createGame(438);
    state.width = width;
    state.height = height;
    state.terrain = new Array(width * height).fill(0);
    state.elevation = new Array(width * height).fill(0);
    const vis = visibilityFor(state, 1);
    vis.explored = new Array(width * height).fill(0);
    vis.visible = new Array(width * height).fill(0);
    vis.memory = {};
    const resetCounters = () => {
      putImageDataCalls = 0;
      displayDrawImageCalls = 0;
      offscreenResourceFillRects = 0;
      displayFillRects = 0;
      offscreenDots.length = 0;
      displayDots.length = 0;
    };
    return {
      canvas,
      state,
      vis,
      resetCounters,
      counts: () => ({
        putImageDataCalls,
        displayDrawImageCalls,
        offscreenResourceFillRects,
        displayFillRects,
        offscreenDots: [...offscreenDots],
        displayDots: [...displayDots],
        latestPixels,
      }),
    };
  }

  it('caches static terrain and resource dots offscreen, draws dynamic units on top, and invalidates on tree chop or fog change', () => {
    const { canvas, state, vis, resetCounters, counts } = makeLayeredFixture(32, 32);
    const vil: Entity = {
      id: 1, kind: 'villager', owner: 1, position: { x: 4.5, y: 4.5 },
      hp: 25, maxHp: 25, radius: 0.2, activity: 'idle', order: { kind: 'idle' },
    };
    const trees: Entity[] = Array.from({ length: 20 }, (_, i) => ({
      id: 100 + i, kind: 'resource', owner: 0, resourceKind: 'wood', node: 'tree', amount: 100,
      position: { x: 2 + (i % 5), y: 2 + Math.floor(i / 5) },
      hp: 1, maxHp: 1, radius: 0.4, activity: 'idle', order: { kind: 'idle' },
    }));
    // Place an unseen tree outside sight to verify fog privacy of the cached layer.
    const hiddenTree: Entity = {
      id: 200, kind: 'resource', owner: 0, resourceKind: 'gold', node: 'gold', amount: 800,
      position: { x: 28.5, y: 28.5 },
      hp: 1, maxHp: 1, radius: 0.4, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities = [vil, ...trees, hiddenTree];
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      vis.explored[y * 32 + x] = 1;
      vis.visible[y * 32 + x] = 1;
    }

    const map = new Minimap(canvas, 1);

    // 1) Initial draw: cold cache builds terrain (putImageData=1) + 20 visible trees offscreen + 1 villager on display.
    resetCounters();
    map.draw(state, { x: 4, y: 4 }, { w: 10, h: 10 });
    let c = counts();
    expect(c.putImageDataCalls).toBe(1);
    expect(c.offscreenResourceFillRects).toBe(20); // hiddenTree excluded
    expect(c.displayFillRects).toBe(1); // dynamic villager drawn on top of cached layers
    expect(c.displayDrawImageCalls).toBe(2); // terrain + cached static resources

    // 2) Steady redraw (camera panned, villager moved inside sight): zero putImageData, zero resource fillRects!
    vil.position = { x: 5.5, y: 5.5 };
    resetCounters();
    map.draw(state, { x: 8, y: 8 }, { w: 10, h: 10 });
    c = counts();
    expect(c.putImageDataCalls).toBe(0);
    expect(c.offscreenResourceFillRects).toBe(0);
    expect(c.displayFillRects).toBe(1);
    expect(c.displayDrawImageCalls).toBe(2);

    // 3) Chopping a visible tree invalidates ONLY the static resource layer (terrain unchanged!).
    trees[0].dead = true;
    resetCounters();
    map.draw(state, { x: 8, y: 8 }, { w: 10, h: 10 });
    c = counts();
    expect(c.putImageDataCalls).toBe(0);
    expect(c.offscreenResourceFillRects).toBe(19);
    expect(c.displayFillRects).toBe(1);

    // 4) Exploring and seeing the hidden gold tile invalidates both terrain and static resources.
    vis.explored[28 * 32 + 28] = 1;
    vis.visible[28 * 32 + 28] = 1;
    resetCounters();
    map.draw(state, { x: 8, y: 8 }, { w: 10, h: 10 });
    c = counts();
    expect(c.putImageDataCalls).toBe(1);
    expect(c.offscreenResourceFillRects).toBe(20); // 19 trees + 1 newly seen gold

    // 5) Switching to military filter hides the cached resource layer without rebuilding it, and switching back reuses it!
    map.filter = 'military';
    resetCounters();
    map.draw(state, { x: 8, y: 8 }, { w: 10, h: 10 });
    c = counts();
    expect(c.offscreenResourceFillRects).toBe(0);
    expect(c.displayDrawImageCalls).toBe(1); // terrain only
    map.filter = 'all';
    resetCounters();
    map.draw(state, { x: 8, y: 8 }, { w: 10, h: 10 });
    c = counts();
    expect(c.offscreenResourceFillRects).toBe(0); // cache still warm!
    expect(c.displayDrawImageCalls).toBe(2);
  });

  it('keeps steady-state redraw fast with 5,500+ trees and 150 dynamic units/buildings on a giant board', () => {
    const { canvas, state, vis, resetCounters, counts } = makeLayeredFixture(200, 200);
    const entities: Entity[] = [];
    let id = 1;
    for (let i = 0; i < 150; i++) {
      entities.push({
        id: id++, kind: i < 20 ? 'house' : 'villager', owner: (i % 2 === 0 ? 1 : 2) as PlayerId,
        position: { x: 20 + (i % 30), y: 20 + Math.floor(i / 30) },
        hp: 40, maxHp: 40, radius: 0.25, activity: 'idle', order: { kind: 'idle' },
      });
    }
    for (let i = 0; i < 5500; i++) {
      entities.push({
        id: id++, kind: 'resource', owner: 0, resourceKind: 'wood', node: 'tree', amount: 100,
        position: { x: (i * 7) % 198 + 1, y: Math.floor((i * 7) / 198) % 198 + 1 },
        hp: 1, maxHp: 1, radius: 0.4, activity: 'idle', order: { kind: 'idle' },
      });
    }
    state.entities = entities;
    for (let y = 10; y < 70; y++) for (let x = 10; x < 70; x++) {
      vis.explored[y * 200 + x] = 1;
      vis.visible[y * 200 + x] = 1;
    }
    const map = new Minimap(canvas, 1);
    // Warm up caches
    map.draw(state, { x: 50, y: 50 }, { w: 24, h: 16 }, undefined, true);
    resetCounters();
    map.draw(state, { x: 52, y: 51 }, { w: 24, h: 16 }, undefined, true);
    const c = counts();
    expect(c.putImageDataCalls).toBe(0);
    expect(c.offscreenResourceFillRects).toBe(0);
    expect(c.displayFillRects).toBe(150);
    expect(c.displayDrawImageCalls).toBe(2);
  });

  it('uses tight dirty rects on incremental putImageData and skips resource-layer rebuilds on non-resource fog or visible<->remembered tree transitions', () => {
    const putRects: { w: number; h: number }[] = [];
    let offscreenFillRects = 0;
    const makeCtx = (isDisplay: boolean) => ({
      fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1,
      clearRect() {}, save() {}, restore() {}, setTransform() {}, drawImage() {},
      beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {}, arc() {},
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData(img: ImageData, _dx: number, _dy: number, _dirtyX?: number, _dirtyY?: number, dirtyW?: number, dirtyH?: number) {
        putRects.push({ w: dirtyW ?? img.width, h: dirtyH ?? img.height });
      },
      fillRect() { if (!isDisplay) offscreenFillRects++; },
    });
    vi.stubGlobal('document', { createElement: () => ({ width: 0, height: 0, getContext: () => makeCtx(false) }) });
    const canvas = { width: 240, height: 130, getContext: () => makeCtx(true) } as unknown as HTMLCanvasElement;

    const state = createGame(439);
    state.width = 64;
    state.height = 64;
    state.terrain = new Array(64 * 64).fill(0);
    state.elevation = new Array(64 * 64).fill(0);
    const vis = visibilityFor(state, 1);
    vis.explored = new Array(64 * 64).fill(0);
    vis.visible = new Array(64 * 64).fill(0);
    vis.memory = {};

    const tree: Entity = {
      id: 100, kind: 'resource', owner: 0, resourceKind: 'wood', node: 'tree', amount: 100,
      position: { x: 10.5, y: 10.5 }, hp: 1, maxHp: 1, radius: 0.4, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities = [tree];
    vis.explored[10 * 64 + 10] = 1;
    vis.visible[10 * 64 + 10] = 1;
    state.tick = 10;

    const map = new Minimap(canvas, 1);
    map.draw(state, { x: 32, y: 32 }, { w: 20, h: 15 });
    expect(putRects).toEqual([{ w: 64, h: 64 }]);
    expect(offscreenFillRects).toBe(1);

    // 1) Open grass tile enters sight at next tick: tight 1x1 dirty rect, ZERO resource layer rebuild!
    putRects.length = 0;
    offscreenFillRects = 0;
    state.tick = 16;
    vis.explored[40 * 64 + 42] = 1;
    vis.visible[40 * 64 + 42] = 1;
    map.draw(state, { x: 32, y: 32 }, { w: 20, h: 15 });
    expect(putRects).toEqual([{ w: 1, h: 1 }]);
    expect(offscreenFillRects).toBe(0);

    // 2) Tree transitions from visible -> remembered (same dot): tight 1x1 terrain rect, ZERO resource rebuild!
    putRects.length = 0;
    offscreenFillRects = 0;
    state.tick = 22;
    vis.visible[10 * 64 + 10] = 0;
    vis.memory[tree.id] = {
      id: tree.id, kind: 'resource', owner: 0, x: tree.position.x, y: tree.position.y,
      hp: 1, maxHp: 1, resource: 'wood', node: 'tree', amount: 100, lastSeenAt: 16,
    };
    map.draw(state, { x: 32, y: 32 }, { w: 20, h: 15 });
    expect(putRects).toEqual([{ w: 1, h: 1 }]);
    expect(offscreenFillRects).toBe(0);

    // 3) Paused same-tick redraw: zero putImageData and zero resource rebuilds!
    putRects.length = 0;
    offscreenFillRects = 0;
    map.draw(state, { x: 34, y: 32 }, { w: 20, h: 15 });
    expect(putRects).toEqual([]);
    expect(offscreenFillRects).toBe(0);
  });
});
