import { describe, expect, it, vi } from 'vitest';
import { drawTacticalBoard } from './tactical-board';
import { createGame } from '../../sim/game';
import { checksumState } from '../../sim/checksum';
import { FALLBACK_RULES } from '../../sim/data';
import type { Entity, GameState } from '../../sim/types';

type Matrix = [number, number, number, number, number, number];
type Point = [number, number];
type Paint = { color: string; alpha: number; shape: string; points: Point[]; radius?: number };

// Recording canvas, not a DOM shim: retain the actual geometry, paint and
// composed transform at each draw. Chromium pixel acceptance is coordinator-owned.
function recordingCanvas(dpr = 1) {
  const paints: Paint[] = [];
  const strokes: { color: string; width: number; dash: number[] }[] = [];
  const images: { source: HTMLCanvasElement; matrix: Matrix; smoothing: boolean }[] = [];
  const buffers: { width: number; height: number; data: Uint8ClampedArray }[] = [];
  let matrix: Matrix = [dpr, 0, 0, dpr, 0, 0];
  let path: Point[] = [], shape = '', radius: number | undefined;
  let dash = [3];
  const stack: { matrix: Matrix; color: string; alpha: number; smoothing: boolean; composite: string }[] = [];
  const point = (x: number, y: number): Point => [
    matrix[0] * x + matrix[2] * y + matrix[4],
    matrix[1] * x + matrix[3] * y + matrix[5],
  ];
  const createElement = vi.fn(() => ({
    width: 0, height: 0,
    getContext: () => ({
      createImageData: (width: number, height: number) => ({
        width, height, data: new Uint8ClampedArray(width * height * 4),
      }),
      putImageData: (image: typeof buffers[number]) => buffers.push(image),
    }),
  }));
  const raw = {
    canvas: { ownerDocument: { createElement } },
    fillStyle: '#unused', strokeStyle: '', lineWidth: 1, lineJoin: '',
    globalAlpha: 0.4, globalCompositeOperation: 'multiply', imageSmoothingEnabled: true,
    save() {
      stack.push({ matrix: [...matrix], color: this.fillStyle, alpha: this.globalAlpha,
        smoothing: this.imageSmoothingEnabled, composite: this.globalCompositeOperation });
    },
    restore() {
      const saved = stack.pop()!;
      matrix = saved.matrix;
      this.fillStyle = saved.color;
      this.globalAlpha = saved.alpha;
      this.imageSmoothingEnabled = saved.smoothing;
      this.globalCompositeOperation = saved.composite;
    },
    transform(a: number, b: number, c: number, d: number, e: number, f: number) {
      const [A, B, C, D, E, F] = matrix;
      matrix = [A*a+C*b, B*a+D*b, A*c+C*d, B*c+D*d, A*e+C*f+E, B*e+D*f+F];
    },
    drawImage(source: HTMLCanvasElement) { images.push({ source, matrix: [...matrix], smoothing: this.imageSmoothingEnabled }); },
    fillRect(x: number, y: number, w: number, h: number) {
      paints.push({ color: this.fillStyle, alpha: this.globalAlpha, shape: 'rect',
        points: [point(x, y), point(x+w, y+h)] });
    },
    beginPath() { path = []; shape = ''; radius = undefined; },
    rect(x: number, y: number, w: number, h: number) { shape = 'rect'; path = [point(x, y), point(x+w, y+h)]; },
    arc(x: number, y: number, r: number) { shape = 'circle'; path = [point(x, y)]; radius = r * matrix[0]; },
    moveTo(x: number, y: number) { shape = 'polygon'; path.push(point(x, y)); },
    lineTo(x: number, y: number) { path.push(point(x, y)); },
    closePath() {},
    fill() { paints.push({ color: this.fillStyle, alpha: this.globalAlpha, shape, points: [...path], radius }); },
    stroke() { strokes.push({ color: this.strokeStyle, width: this.lineWidth, dash: [...dash] }); },
    setLineDash(value: number[]) { dash = value; },
  };
  return { ctx: raw as unknown as CanvasRenderingContext2D, raw, paints, strokes, images, buffers,
    createElement, matrix: () => matrix, depth: () => stack.length };
}

const base = createGame(42, FALLBACK_RULES);
function board(width = 8, height = 8): GameState {
  return { ...base, width, height, terrain: Array(width * height).fill(0), entities: [] };
}
function entity(kind: Entity['kind'], owner: Entity['owner'], x = 4, y = 4): Entity {
  return { id: 100, kind, owner, position: { x, y }, hp: 50, maxHp: 50,
    radius: 0.5, activity: 'idle', order: { kind: 'idle' } };
}
const markers = (canvas: ReturnType<typeof recordingCanvas>) => canvas.paints.slice(1);
function center(paint: Paint): Point {
  return paint.shape === 'circle' ? paint.points[0]
    : [paint.points.reduce((sum, p) => sum + p[0], 0) / paint.points.length,
      paint.points.reduce((sum, p) => sum + p[1], 0) / paint.points.length];
}

describe('revealed tactical board', () => {
  it.each([[800, 600, 8, 8], [200, 2000, 12, 4], [2000, 200, 4, 12],
    [320, 180, 120, 120], [24, 24, 120, 120]])(
    'fits centered 2:1 bounds at %dx%d for %dx%d terrain',
    (width, height, mapW, mapH) => {
      const canvas = recordingCanvas();
      drawTacticalBoard(canvas.ctx, board(mapW, mapH), width, height);
      const [a,b,c,d,e,f] = canvas.images[0].matrix;
      const corners = [[0,0], [mapW,0], [0,mapH], [mapW,mapH]]
        .map(([x,y]) => [a*x+c*y+e, b*x+d*y+f]);
      const xs = corners.map(p => p[0]), ys = corners.map(p => p[1]);
      const left = Math.min(...xs), right = Math.max(...xs);
      const top = Math.min(...ys), bottom = Math.max(...ys);
      expect(left).toBeGreaterThanOrEqual(9.999);
      expect(right).toBeLessThanOrEqual(width - 9.999);
      expect(top).toBeGreaterThanOrEqual(9.999);
      expect(bottom).toBeLessThanOrEqual(height - 9.999);
      expect((right-left) / (bottom-top)).toBeCloseTo(2);
      expect(left+right).toBeCloseTo(width);
      expect(top+bottom).toBeCloseTo(height);
      expect(Math.min(left, top)).toBeCloseTo(10);
      expect(a).toBeLessThan(0); expect(b).toBeGreaterThan(0);
      expect(c).toBeGreaterThan(0); expect(d).toBeGreaterThan(0);
    },
  );

  it('projects actual entity positions and tile centers with the same handedness', () => {
    const state = board(12, 4), canvas = recordingCanvas();
    state.entities = [entity('villager', 1, 0, 0), entity('villager', 1, 1, 0),
      entity('villager', 2, 0, 1), entity('villager', 2, 0.5, 0.5)];
    drawTacticalBoard(canvas.ctx, state, 340, 180);
    expect(markers(canvas).map(center)).toEqual([[250,10], [230,20], [270,20], [250,20]]);
    expect(canvas.images[0].matrix).toEqual([-20,10,20,10,250,10]);
  });

  it('writes contiguous opaque terrain pixels with distinct terrain categories, ignoring fog', () => {
    const state = board(4, 2), canvas = recordingCanvas();
    state.terrain = [0,10,1,24,2,23,22,999];
    drawTacticalBoard(canvas.ctx, state, 400, 200);
    expect(canvas.buffers[0].data).toEqual(new Uint8ClampedArray([
      82,100,82,255, 48,72,59,255, 49,93,112,255, 153,135,106,255,
      154,148,116,255, 49,93,112,255, 49,93,112,255, 82,100,82,255,
    ]));
    expect(canvas.images).toHaveLength(1);
    expect(canvas.images[0].smoothing).toBe(false);
    expect(canvas.paints).toHaveLength(1); // no tile paths or fog overlay
    expect(canvas.paints[0]).toMatchObject({ color: '#0e191c', alpha: 1 });
  });

  it('recognizes alternate Arabia forest terrain underneath tree markers', () => {
    const state = board(5, 1), canvas = recordingCanvas();
    state.terrain = [10, 48, 110, 113, 19];
    drawTacticalBoard(canvas.ctx, state, 400, 200);
    expect([...canvas.buffers[0].data]).toEqual(Array(5).fill([48,72,59,255]).flat());
  });

  it('caches terrain across frames and resize but invalidates snapshots and dimensions', () => {
    const state = board(), canvas = recordingCanvas();
    drawTacticalBoard(canvas.ctx, state, 400, 200);
    state.tick++;
    drawTacticalBoard(canvas.ctx, state, 320, 180);
    expect(canvas.createElement).toHaveBeenCalledTimes(1);
    expect(canvas.images[1].source).toBe(canvas.images[0].source);
    state.terrain = state.terrain.map(() => 1);
    drawTacticalBoard(canvas.ctx, state, 320, 180);
    expect(canvas.createElement).toHaveBeenCalledTimes(2);
    expect([...canvas.buffers[1].data.slice(0,4)]).toEqual([49,93,112,255]);
    state.width = 4; state.height = 16;
    drawTacticalBoard(canvas.ctx, state, 320, 180);
    expect(canvas.createElement).toHaveBeenCalledTimes(3);
  });

  it('keeps DPR composed and restores caller state, without scaling glyph sizes with the map', () => {
    const state = board();
    state.entities = [entity('villager', 1)];
    for (const dpr of [1,2,3]) {
      const canvas = recordingCanvas(dpr);
      drawTacticalBoard(canvas.ctx, state, 340, 180);
      expect(center(markers(canvas)[0])).toEqual([170*dpr,90*dpr]);
      expect(markers(canvas)[0].radius).toBe(2.5*dpr);
      expect(canvas.images[0].matrix).toEqual([-20*dpr,10*dpr,20*dpr,10*dpr,170*dpr,10*dpr]);
      expect(canvas.matrix()).toEqual([dpr,0,0,dpr,0,0]);
      expect(canvas.depth()).toBe(0);
      expect(canvas.raw).toMatchObject({ globalAlpha: 0.4, globalCompositeOperation: 'multiply',
        fillStyle: '#unused', imageSmoothingEnabled: true });
    }
  });

  it('uses solid exact team colors, outlined squares, worker circles and military diamonds', () => {
    const state = board(), canvas = recordingCanvas();
    state.entities = [entity('town-center',1), entity('barracks',2), entity('villager',1), entity('militia',2)];
    drawTacticalBoard(canvas.ctx, state, 340, 180);
    const [town, building, worker, military] = markers(canvas);
    expect(markers(canvas).map(p => [p.color,p.alpha,p.shape])).toEqual([
      ['#4b7fe2',1,'rect'], ['#e2534b',1,'rect'], ['#4b7fe2',1,'circle'], ['#e2534b',1,'polygon'],
    ]);
    expect(town.points).toEqual([[165.5,85.5],[174.5,94.5]]);
    expect(building.points).toEqual([[166.5,86.5],[173.5,93.5]]);
    expect(worker.radius).toBe(2.5);
    expect(military.points).toEqual([[170,86],[174,90],[170,94],[166,90]]);
    expect(canvas.strokes).toEqual(Array(4).fill({ color: '#0e191c', width: 1.5, dash: [] }));
  });

  it('draws resources and animals before all players regardless of entity order; dead are absent', () => {
    const state = board(), canvas = recordingCanvas();
    state.entities = [entity('militia',2), entity('town-center',1), entity('sheep',0),
      ...(['wood','food','gold','stone'] as const).map(resourceKind => ({ ...entity('resource',0), resourceKind })),
      { ...entity('villager',1), dead: true }, { ...entity('resource',0), dead: true },
      { ...entity('villager',1), position: undefined as never }];
    drawTacticalBoard(canvas.ctx, state, 340, 180);
    expect(markers(canvas).map(p => p.color)).toEqual([
      '#ad9c80','#659759','#bb8293','#d4b868','#abb4b6','#4b7fe2','#e2534b',
    ]);
    expect(canvas.strokes).toHaveLength(2);
  });

  it('reads live markers on cached terrain: movement, conversion and removal are not cached', () => {
    const state = board(), canvas = recordingCanvas();
    const unit = entity('villager',1,1,0);
    state.entities = [unit];
    drawTacticalBoard(canvas.ctx, state, 340, 180);
    expect(center(markers(canvas)[0])).toEqual([150,20]);
    canvas.paints.length = 0;
    unit.position = { x:0,y:1 }; unit.owner = 2;
    drawTacticalBoard(canvas.ctx, state, 340, 180);
    expect(center(markers(canvas)[0])).toEqual([190,20]);
    expect(markers(canvas)[0].color).toBe('#e2534b');
    canvas.paints.length = 0;
    unit.dead = true;
    drawTacticalBoard(canvas.ctx, state, 340, 180);
    expect(markers(canvas)).toEqual([]);
    expect(canvas.createElement).toHaveBeenCalledTimes(1);
  });

  it('keeps town markers inside even narrow canvas bounds, without exposing garrisons', () => {
    const state = board(12,4), canvas = recordingCanvas();
    state.entities = [[0,0],[12,0],[0,4],[12,4]].map(([x,y]) => ({
      ...entity('town-center',1,x,y), garrison: [entity('villager',2,x,y)],
    }));
    drawTacticalBoard(canvas.ctx, state, 120, 800);
    expect(markers(canvas)).toHaveLength(4);
    for (const marker of markers(canvas)) {
      expect(marker.color).toBe('#4b7fe2');
      for (const [x,y] of marker.points) {
        expect(x - 0.75).toBeGreaterThan(0); expect(x + 0.75).toBeLessThan(120);
        expect(y - 0.75).toBeGreaterThan(0); expect(y + 0.75).toBeLessThan(800);
      }
    }
  });

  it('does not reread 14,400 terrain tiles or sort 8,000 entities on the next frame', () => {
    const state = board(120,120), canvas = recordingCanvas();
    state.entities = Array.from({ length: 8000 }, (_, i) => ({
      ...entity('resource',0,i % 120,Math.floor(i / 120)), id: i, resourceKind: 'wood' as const,
    }));
    const read = vi.fn();
    state.terrain = new Proxy(state.terrain, { get(target, key, receiver) {
      if (typeof key === 'string' && /^\d+$/.test(key)) read();
      return Reflect.get(target, key, receiver);
    } });
    drawTacticalBoard(canvas.ctx, state, 800, 400);
    expect(read).toHaveBeenCalledTimes(14400);
    read.mockClear();
    const sort = vi.spyOn(Array.prototype, 'sort');
    try {
      drawTacticalBoard(canvas.ctx, state, 800, 400);
      expect(sort).not.toHaveBeenCalled();
    } finally {
      sort.mockRestore();
    }
    expect(read).not.toHaveBeenCalled();
    expect(canvas.createElement).toHaveBeenCalledTimes(1);
    expect(canvas.images).toHaveLength(2);
    expect(canvas.strokes).toEqual([]);
    expect(canvas.paints).toHaveLength(2 * 8001);
  });

  it('restores the caller transform even when the raster draw fails', () => {
    const canvas = recordingCanvas(2);
    canvas.raw.drawImage = () => { throw new Error('raster unavailable'); };
    expect(() => drawTacticalBoard(canvas.ctx, board(), 340, 180)).toThrow('raster unavailable');
    expect(canvas.matrix()).toEqual([2,0,0,2,0,0]);
    expect(canvas.depth()).toBe(0);
    expect(canvas.raw.globalAlpha).toBe(0.4);
  });

  it.each([[0,0,400,200], [8,8,0,200], [8,8,10,10]])(
    'handles empty/undersized bounds %dx%d in %dx%d without invalid geometry',
    (mapW,mapH,width,height) => {
      const canvas = recordingCanvas();
      drawTacticalBoard(canvas.ctx, board(mapW,mapH), width,height);
      expect(canvas.images).toEqual([]);
      expect(canvas.strokes).toEqual([]);
      expect(canvas.depth()).toBe(0);
    },
  );

  it('preserves complete game checksum and entity order and renders deterministically', () => {
    const state = structuredClone(base), canvas = recordingCanvas(), second = recordingCanvas();
    const before = checksumState(state);
    const ids = state.entities.map(e => e.id);
    drawTacticalBoard(canvas.ctx, state, 800, 400);
    drawTacticalBoard(second.ctx, state, 800, 400);
    expect(checksumState(state)).toBe(before);
    expect(state.entities.map(e => e.id)).toEqual(ids);
    expect(canvas.paints).toEqual(second.paints);
    expect(canvas.images[0].matrix).toEqual(second.images[0].matrix);
  });

  it('switches between P1, P2 and Reveal All perspectives without leaking hidden enemy entities (#352)', () => {
    const state = board(4, 1);
    state.terrain = [0, 0, 0, 0];
    state.visibility = {
      ...state.visibility,
      1: {
        visible: [1, 0, 0, 0],
        explored: [1, 1, 0, 0],
        memory: {
          900: { id: 900, kind: 'resource', owner: 0, x: 1.5, y: 0.5, hp: 100, maxHp: 100, resource: 'gold', lastSeenAt: 1 },
        },
      },
      2: {
        visible: [0, 0, 0, 1],
        explored: [0, 0, 1, 1],
        memory: {},
      },
    };
    state.entities = [
      { ...entity('villager', 1, 0.5, 0.5), id: 1 },
      { ...entity('scout-cavalry', 2, 3.5, 0.5), id: 2 },
      { ...entity('resource', 0, 1.5, 0.5), id: 900, resourceKind: 'gold' },
    ];

    const p1Canvas = recordingCanvas();
    drawTacticalBoard(p1Canvas.ctx, state, 400, 200, 1);
    // Tile 0: visible grass [82,100,82]; Tile 1: explored dimmed [43,52,43]; Tiles 2,3: unexplored shroud [18,28,31].
    expect([...p1Canvas.buffers[0].data]).toEqual([
      82, 100, 82, 255,
      43, 52, 43, 255,
      18, 28, 31, 255,
      18, 28, 31, 255,
    ]);
    // P1 sees its own blue villager + dimmed remembered gold in explored fog, never P2's hidden red scout.
    const p1Markers = markers(p1Canvas);
    expect(p1Markers.map(m => ({ color: m.color, alpha: m.alpha }))).toEqual([
      { color: '#d4b868', alpha: 0.55 },
      { color: '#4b7fe2', alpha: 1 },
    ]);

    const p2Canvas = recordingCanvas();
    drawTacticalBoard(p2Canvas.ctx, state, 400, 200, 2);
    // P2 sees only its own red scout on tile 3, never P1's hidden blue villager or unseen gold.
    const p2Markers = markers(p2Canvas);
    expect(p2Markers.map(m => ({ color: m.color, alpha: m.alpha }))).toEqual([
      { color: '#e2534b', alpha: 1 },
    ]);

    const revealedCanvas = recordingCanvas();
    drawTacticalBoard(revealedCanvas.ctx, state, 400, 200, 'all');
    const allMarkers = markers(revealedCanvas);
    expect(allMarkers.map(m => ({ color: m.color, alpha: m.alpha }))).toEqual([
      { color: '#d4b868', alpha: 1 },
      { color: '#4b7fe2', alpha: 1 },
      { color: '#e2534b', alpha: 1 },
    ]);
  });
});
