/**
 * Dev-only text protocol into the live match, served over Vite's HMR
 * websocket. The dev server middleware (vite.config.ts) forwards HTTP
 * requests on /__debug here and returns whatever this module answers, so
 * an agent can interrogate real rendered state — simulation values, screen
 * positions, and actual canvas pixels — without a human playtest loop.
 *
 * Pixels cannot be copied out of a WebGPU canvas (drawImage/toDataURL return
 * blank), so captures re-render the scene into an offscreen RenderTarget and
 * read that back through the renderer. Row order and channel order of that
 * readback differ between the WebGPU and WebGL2 backends, so both are
 * calibrated once with a probe render instead of being assumed, and the target
 * is given the renderer's output colour space so the numbers are the ones on
 * screen rather than their linear counterparts.
 */

import * as THREE from 'three/webgpu';
import { gameTimeSeconds, queuedCount } from './sim/game';
import { checksumState } from './sim/checksum';
import { synchronizationHash } from './shared/checksum';
import type { CommandResult } from './sim/game';
import type { Command, Entity, GameState, Point, ReadonlyGameState } from './sim/types';
import { colorStats, type ColorStats, edgeWidth, lumaProfile, matchCount } from './dev-debug-stats';
import { TILE_W } from './view/iso';
import { WALL_JOINT, WALL_POST, WALL_RUN_X, WALL_RUN_Y, wallShape } from './view/sprites';
import { elevatedWorldToIso } from './view/world';
import type { ContentAssets } from './view/assets';
import type { PerfTelemetrySnapshot } from './view/perf-telemetry';

export interface DebugContext {
  game(): GameState;
  renderPosition?(entity: Entity): Point;
  resync?(): void;
  connection?(): { player: number; connected: boolean; paused: boolean };
  cameraCenter(): Point;
  zoom(): number;
  selectedIds(): number[];
  /** The entity whose marker is blinking as the last order's target, if any. */
  flashTarget(): number | undefined;
  /** Apply one public command, exactly as the UI and every strategy does. */
  apply(command: Command): CommandResult;
  select(ids: number[]): void;
  lookAt(point: Point): void;
  renderer: THREE.WebGPURenderer;
  adapterInfo?: WebGpuAdapterTelemetry;
  perf?(): PerfTelemetrySnapshot;
  scene: THREE.Scene;
  camera: THREE.Camera;
  views: Map<string, {
    body?: { mesh?: { visible?: boolean } };
    patch?: { visible?: boolean };
    patchSlot?: string;
    animationState?: string;
    frameIndex?: number;
    facing: number;
    playerColor?: string;
    color: { mesh?: { visible?: boolean; material?: unknown } };
    annexColors?: { mesh?: { visible?: boolean } }[];
    annexes?: { mesh?: { visible?: boolean } }[];
    garrisonFlags?: { mesh: { visible: boolean; position: Point; scale: Point } }[];
  }>;
  assets?: ContentAssets;
}

interface DebugQuery {
  type: 'sim' | 'perf' | 'snapshot' | 'resync' | 'entities' | 'pixels' | 'edge' | 'textures' | 'command' | 'select' | 'look';
  id?: number;
  owner?: number;
  kind?: string;
  entity?: number;
  rect?: [number, number, number, number];
  png?: boolean;
  /** With `pixels`: count the pixels within `tolerance` (default 8) of this colour. */
  match?: string;
  tolerance?: number;
  /** With `edge`: the line, in CSS pixels, to read a luminance profile along. */
  from?: [number, number];
  to?: [number, number];
  /** Include corpses, which are otherwise filtered out like the UI filters them. */
  dead?: boolean;
  command?: Command;
  ids?: number[];
}

export interface WebGpuAdapterTelemetry {
  adapterDesc?: string;
  isFallbackAdapter?: boolean;
}

export interface RendererPerfStats {
  backend: 'webgpu' | 'webgl2';
  drawCalls: number;
  triangles: number;
  viewsCount: number;
  adapterDesc?: string;
  isFallbackAdapter?: boolean;
}

/** Lightweight read-only renderer telemetry for `/__debug` `sim` and `perf`. */
export function rendererPerfStats(
  renderer: Pick<THREE.WebGPURenderer, 'backend' | 'info'> | undefined,
  viewsCount: number,
  adapterInfo?: WebGpuAdapterTelemetry,
): RendererPerfStats {
  const backendObj = renderer?.backend as { isWebGPUBackend?: boolean } | undefined;
  const render = renderer?.info?.render as { drawCalls?: number; calls?: number; triangles?: number } | undefined;
  return {
    backend: backendObj?.isWebGPUBackend === true ? 'webgpu' : 'webgl2',
    drawCalls: render?.drawCalls ?? render?.calls ?? 0,
    triangles: Math.round(render?.triangles ?? 0),
    viewsCount,
    ...(adapterInfo?.adapterDesc !== undefined ? { adapterDesc: adapterInfo.adapterDesc } : {}),
    ...(adapterInfo?.isFallbackAdapter !== undefined ? { isFallbackAdapter: adapterInfo.isFallbackAdapter } : {}),
  };
}

/** Structured `/__debug` `{"type":"perf"}` response combining live renderer stats and rolling telemetry (#459). */
export function buildDebugPerfPayload(
  renderer: Pick<THREE.WebGPURenderer, 'backend' | 'info'> | undefined,
  viewsCount: number,
  adapterInfo?: WebGpuAdapterTelemetry,
  telemetry?: PerfTelemetrySnapshot,
): RendererPerfStats & { geometries: number; textures: number } & Partial<PerfTelemetrySnapshot> {
  const memory = renderer?.info?.memory as { geometries?: number; textures?: number } | undefined;
  return {
    ...rendererPerfStats(renderer, viewsCount, adapterInfo),
    geometries: memory?.geometries ?? 0,
    textures: memory?.textures ?? 0,
    ...(telemetry ? {
      sampleCount: telemetry.sampleCount,
      windowSize: telemetry.windowSize,
      fps: telemetry.fps,
      frameMs: telemetry.frameMs,
      droppedFrames: telemetry.droppedFrames,
      jankFrames: telemetry.jankFrames,
      severeHitches: telemetry.severeHitches,
      totals: telemetry.totals,
      topPhase: telemetry.topPhase,
      phases: telemetry.phases,
      counters: telemetry.counters,
      worstSecond: telemetry.worstSecond,
      sessionPeak: telemetry.sessionPeak,
      history: telemetry.history,
    } : {}),
  };
}

/** Read-only sprite residency plus format counts for the content texture map.
 * The latter also includes terrain/water, so its total can exceed resident. */
export function spriteTextureStats(assets?: Pick<ContentAssets, 'spriteResidency' | 'textures'>): {
  resident: number; bytes: number; compressed: number; png: number;
} {
  const stats = assets?.spriteResidency?.stats;
  let compressed = 0, png = 0;
  for (const texture of assets?.textures.values() ?? []) {
    if ((texture as THREE.CompressedTexture).isCompressedTexture) compressed++;
    else png++;
  }
  return { resident: stats?.pages ?? 0, bytes: stats?.bytes ?? 0, compressed, png };
}

/**
 * Canvas-relative CSS-pixel position of a world point, including interpolated
 * terrain elevation so `entities[].screen` and `entityRect` match `lookAt`,
 * `isOnScreen`, `screenToWorld`, selection markers, and `applyFrame(..., raise)`.
 */
export function worldPointToScreen(
  state: Pick<ReadonlyGameState, 'width' | 'height'> & { readonly elevation?: ArrayLike<number> },
  x: number,
  y: number,
  center: Point,
  zoom: number,
  clientWidth: number,
  clientHeight: number,
): Point {
  const iso = elevatedWorldToIso(state as ReadonlyGameState, x, y);
  return {
    x: (iso.x - center.x) * zoom + clientWidth / 2,
    y: -(iso.y - center.y) * zoom + clientHeight / 2,
  };
}

export function installDebug(context: DebugContext): void {
  const hot = import.meta.hot!;
  // A page-local probe cannot accidentally measure another tab on the shared host.
  Object.assign(globalThis, { __empiresDebug: (query: DebugQuery) => handle(query) });

  hot.on('aoe:debug-request', async (message: { id: number; query: DebugQuery }) => {
    try {
      const result = await handle(message.query);
      hot.send('aoe:debug-response', { id: message.id, result });
    } catch (error) {
      const detail = error instanceof Error ? error.stack ?? error.message : String(error);
      hot.send('aoe:debug-response', { id: message.id, error: detail });
    }
  });

  /** Canvas-relative CSS-pixel position of a world point. */
  function toScreen(x: number, y: number): Point {
    const canvas = context.renderer.domElement;
    return worldPointToScreen(
      context.game(), x, y,
      context.cameraCenter(), context.zoom(),
      canvas.clientWidth, canvas.clientHeight,
    );
  }

  function describeEntity(entity: Entity): Record<string, unknown> {
    const position = context.renderPosition?.(entity) ?? entity.position;
    const screen = toScreen(position.x, position.y);
    const canvas = context.renderer.domElement;
    const view = context.views.get(`e${entity.id}`) ?? context.views.get(`fallow-${entity.id}`);
    const material = view?.color.mesh?.material as { color?: { getHexString(): string } } | undefined;
    // The player-colour pieces shade the owner's hue through the imported
    // palette ramp, so the hue is the view's, not a flat material colour. The
    // town center carries none on its body: its colour is all in the annexes.
    const colored = view?.color.mesh?.visible
      || view?.annexColors?.some(piece => piece.mesh?.visible);
    const colorTint = colored
      ? view!.playerColor ?? (material?.color ? `#${material.color.getHexString()}` : undefined)
      : undefined;
    return {
      id: entity.id,
      kind: entity.kind,
      owner: entity.owner,
      position: { x: round(entity.position.x), y: round(entity.position.y) },
      hp: entity.hp,
      maxHp: entity.maxHp,
      activity: entity.activity,
      // What is left on it: a node's remaining wood or gold, a farm's food, or
      // the food still on a carcass — the state a "is this worth going to"
      // question is actually asking about.
      amount: entity.amount,
      resourceKind: entity.resourceKind,
      node: entity.node,
      dead: entity.dead,
      buildProgress: entity.buildProgress,
      // What a production building is making and how many it has spoken
      // for -- the queue question the smoke test asks after a real click.
      training: entity.training?.kind,
      queued: queuedCount(entity),
      order: entity.order.kind,
      rally: entity.rally && {
        x: round(entity.rally.target.x),
        y: round(entity.rally.target.y),
        ...(entity.rally.targetId !== undefined ? { targetId: entity.rally.targetId } : {}),
      },
      selected: context.selectedIds().includes(entity.id),
      screen: { x: Math.round(screen.x), y: Math.round(screen.y) },
      onScreen: screen.x >= 0 && screen.x < canvas.clientWidth && screen.y >= 0 && screen.y < canvas.clientHeight,
      rendered: view !== undefined,
      bodyVisible: view?.body?.mesh?.visible ?? false,
      ...(view?.patchSlot ? { patchSlot: view.patchSlot, patchVisible: view.patch?.visible ?? false } : {}),
      layersVisible: Number(!!view?.body?.mesh?.visible) + (view?.annexes?.filter(p => p.mesh?.visible).length ?? 0),
      animation: view?.animationState,
      frame: view?.frameIndex,
      garrisonFlags: view?.garrisonFlags?.map(piece => {
        const zoom = context.zoom();
        const center = context.cameraCenter();
        const width = piece.mesh.scale.x * zoom;
        const height = piece.mesh.scale.y * zoom;
        return { visible: piece.mesh.visible, rect: [
          Math.round((piece.mesh.position.x - center.x) * zoom + canvas.clientWidth / 2 - width / 2),
          Math.round(-(piece.mesh.position.y - center.y) * zoom + canvas.clientHeight / 2 - height / 2),
          Math.max(1, Math.round(width)), Math.max(1, Math.round(height)),
        ] };
      }),
      facing: view ? round(view.facing) : undefined,
      // What a wall or gate believes it is joined to. The frame index alone
      // answers this only if you remember which delta is which; the tag says
      // it, so "is this gate lying the way I dragged it" is a field to read.
      shape: wallOrGateShape(entity),
      colorTint,
    };
  }

  /** `run-x`, `run-y`, `joint` or `post` for a palisade; the axis for a gate. */
  function wallOrGateShape(entity: Entity): string | undefined {
    if (entity.kind === 'palisade-gate') {
      // The axis it lies along in world terms, which is what a drag chose.
      return (entity.footprint?.y ?? 0) > (entity.footprint?.x ?? 0) ? 'gate-y' : 'gate-x';
    }
    if (entity.kind !== 'palisade-wall') return undefined;
    const shape = wallShape(context.game(), entity);
    if (shape === WALL_RUN_X) return 'run-x';
    if (shape === WALL_RUN_Y) return 'run-y';
    if (shape === WALL_JOINT) return 'joint';
    if (shape === WALL_POST) return 'post';
    return `frame ${shape}`;
  }

  /** Screen box an entity's art plausibly covers, biased upward for sprites. */
  function entityRect(entity: Entity): [number, number, number, number] {
    const screen = toScreen(entity.position.x, entity.position.y);
    const size = (entity.radius * 2 + 1) * TILE_W * context.zoom();
    return [screen.x - size / 2, screen.y - size * 0.7, size, size];
  }

  /**
   * One probe render answers how this backend's readback is oriented: a red
   * quad covers the top half, so a dark first row means rows come back
   * bottom-up, and red landing in byte 2 means channels come back as BGRA.
   */
  let orientation: Promise<{ flip: boolean; bgra: boolean }> | undefined;
  function calibrate(): Promise<{ flip: boolean; bgra: boolean }> {
    return (orientation ??= (async () => {
      const scene = new THREE.Scene();
      scene.background = new THREE.Color(0x000000);
      const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 10);
      camera.position.z = 5;
      const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 1), new THREE.MeshBasicMaterial({ color: 0xff0000 }));
      quad.position.y = 0.5;
      scene.add(quad);
      const raw = await renderAndRead(scene, camera, 4, 4, 0, 0, 4, 4);
      quad.geometry.dispose();
      quad.material.dispose();
      // Rows may come back packed (16 bytes) or padded to a 256-byte stride.
      const stride = raw.length === 4 * 4 * 4 ? 4 * 4 : 256;
      const flip = raw[0] + raw[2] <= 128; // dark first row = rows are bottom-up
      const lit = flip ? stride * 3 : 0;
      return { flip, bgra: raw[lit + 2] > raw[lit] };
    })());
  }

  async function renderAndRead(
    scene: THREE.Scene, camera: THREE.Camera,
    targetWidth: number, targetHeight: number,
    x: number, y: number, w: number, h: number,
  ): Promise<Uint8Array> {
    const renderer = context.renderer;
    const target = new THREE.RenderTarget(targetWidth, targetHeight);
    // A render target is linear by default, so the output transfer the canvas
    // applies would be skipped and every colour read back darker than the one
    // on screen. Ask for the renderer's own output space instead.
    target.texture.colorSpace = renderer.outputColorSpace;
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(target);
    renderer.render(scene, camera);
    renderer.setRenderTarget(previous);
    const raw = await renderer.readRenderTargetPixelsAsync(target, x, y, w, h) as Uint8Array;
    target.dispose();
    return raw;
  }

  /** Rendered RGBA pixels for a CSS-pixel rect, top-to-bottom rows. */
  async function capturePixels(rect: [number, number, number, number]): Promise<{ data: Uint8ClampedArray<ArrayBuffer>; w: number; h: number }> {
    const canvas = context.renderer.domElement;
    const ratio = canvas.width / canvas.clientWidth;
    const x = Math.max(0, Math.round(rect[0] * ratio));
    const y = Math.max(0, Math.round(rect[1] * ratio));
    const w = Math.min(canvas.width - x, Math.round(rect[2] * ratio));
    const h = Math.min(canvas.height - y, Math.round(rect[3] * ratio));
    if (w <= 0 || h <= 0) throw new Error('capture rect is outside the canvas');
    const { flip, bgra } = await calibrate();
    const raw = await renderAndRead(
      context.scene, context.camera, canvas.width, canvas.height,
      x, flip ? canvas.height - y - h : y, w, h,
    );
    // The WebGPU backend returns rows padded to a 256-byte stride; the WebGL2
    // backend returns them packed. Detect by length rather than by backend.
    const packed = w * 4;
    const stride = raw.length === packed * h ? packed : Math.ceil(packed / 256) * 256;
    // Explicit ArrayBuffer so the result satisfies ImageData's element type.
    const data = new Uint8ClampedArray(new ArrayBuffer(packed * h));
    for (let row = 0; row < h; row++) {
      data.set(raw.subarray(row * stride, row * stride + packed), (flip ? h - 1 - row : row) * packed);
    }
    if (bgra) {
      for (let i = 0; i < data.length; i += 4) {
        const swap = data[i];
        data[i] = data[i + 2];
        data[i + 2] = swap;
      }
    }
    return { data, w, h };
  }

  async function handle(query: DebugQuery): Promise<unknown> {
    if (query.type === 'resync') { context.resync?.(); return { ok: true }; }
    if (query.type === 'snapshot') return context.game();
    if (query.type === 'perf') {
      return buildDebugPerfPayload(
        context.renderer,
        context.views.size,
        context.adapterInfo,
        context.perf?.(),
      );
    }
    const game = context.game();
    if (query.type === 'sim') {
      const counts: Record<string, Record<string, number>> = {};
      for (const entity of game.entities) {
        if (entity.dead) continue;
        const byKind = (counts[`player${entity.owner}`] ??= {});
        byKind[entity.kind] = (byKind[entity.kind] ?? 0) + 1;
      }
      return {
        tick: game.tick,
        checksum: checksumState(game),
        synchronizationHash: synchronizationHash(game),
        connection: context.connection?.(),
        seconds: round(gameTimeSeconds(game)),
        winner: game.winner,
        mode: game.mode ?? 'random-map',
        draw: game.draw ?? false,
        players: Object.fromEntries(Object.entries(game.players).map(([id, player]) => [id, {
          food: player.food, wood: player.wood, gold: player.gold, stone: player.stone,
          population: player.population, populationCap: player.populationCap,
          age: player.age, researched: player.researched,
        }])),
        entities: counts,
        projectiles: game.projectiles.length,
        projectileViews: game.projectiles.slice(0, 200).map(p => ({
          id: p.id, shooterId: p.shooterId, art: p.art,
          rendered: [context.views.get(`p${p.id}`)?.body, ...context.views.get(`p${p.id}`)?.annexes ?? []]
            .some(piece => piece?.mesh?.visible),
          animation: context.views.get(`p${p.id}`)?.animationState,
          frame: context.views.get(`p${p.id}`)?.frameIndex,
        })),
        selected: context.selectedIds(),
        // Which entity's marker is blinking as the last order's target: the
        // rule is "somebody else's only", and this is how that is checked
        // without hunting for a two-tenths-of-a-second blink in pixels.
        flashTarget: context.flashTarget(),
        renderer: rendererPerfStats(context.renderer, context.views.size, context.adapterInfo),
      };
    }
    if (query.type === 'entities') {
      const matches = game.entities.filter(entity => (query.dead === true || !entity.dead)
        && (query.id === undefined || entity.id === query.id)
        && (query.owner === undefined || entity.owner === query.owner)
        && (query.kind === undefined || entity.kind === query.kind));
      return { count: matches.length, entities: matches.slice(0, 200).map(describeEntity) };
    }
    if (query.type === 'pixels') {
      let rect = query.rect;
      if (query.entity !== undefined) {
        const entity = game.entities.find(e => e.id === query.entity && !e.dead);
        if (!entity) throw new Error(`no living entity ${query.entity}`);
        rect = entityRect(entity);
      }
      const canvas = context.renderer.domElement;
      rect ??= [0, 0, canvas.clientWidth, canvas.clientHeight];
      const { data, w, h } = await capturePixels(rect);
      if (query.png) {
        const scratch = document.createElement('canvas');
        scratch.width = w;
        scratch.height = h;
        scratch.getContext('2d')!.putImageData(new ImageData(data, w, h), 0, 0);
        return { png: scratch.toDataURL('image/png').split(',')[1], width: w, height: h };
      }
      const stats: ColorStats = colorStats(data);
      // The space the numbers are in, printed beside them: a colour compared
      // in the wrong space cost a night of calibration once (docs/lessons.md).
      const colorSpace = String(context.renderer.outputColorSpace);
      const matched = query.match ? matchCount(data, query.match, query.tolerance) : {};
      return { rect: rect.map(Math.round), devicePixels: [w, h], colorSpace, ...stats, ...matched };
    }
    // How soft an edge is: the luminance profile along a line and the
    // distance between its 10% and 90% crossings -- the fog contour, the
    // beach rim and a blend seam are all this one number.
    if (query.type === 'edge') {
      if (!query.from || !query.to) throw new Error('edge query needs `from` and `to`');
      const x0 = Math.min(query.from[0], query.to[0]);
      const y0 = Math.min(query.from[1], query.to[1]);
      const rect: [number, number, number, number] = [
        x0, y0, Math.abs(query.to[0] - query.from[0]) + 1, Math.abs(query.to[1] - query.from[1]) + 1,
      ];
      const canvas = context.renderer.domElement;
      const ratio = canvas.width / canvas.clientWidth;
      const { data, w } = await capturePixels(rect);
      const local = (p: [number, number]): [number, number] => [Math.round((p[0] - x0) * ratio), Math.round((p[1] - y0) * ratio)];
      const profile = lumaProfile(data, w, local(query.from), local(query.to));
      const edge = edgeWidth(profile);
      return { from: query.from, to: query.to, colorSpace: String(context.renderer.outputColorSpace), samples: profile.length, ...edge, widthCss: Math.round(edge.width / ratio * 100) / 100, profile };
    }
    // Reading the match is not enough to verify how it renders: a corpse, a
    // rally flag, or a freshly trained unit only exists once someone plays.
    // These go through the same public entry points the UI uses, so nothing
    // here can reach a state a player could not.
    if (query.type === 'command') {
      if (!query.command) throw new Error('command query needs a `command`');
      return context.apply(query.command);
    }
    if (query.type === 'select') {
      const ids = query.ids ?? (query.entity !== undefined ? [query.entity] : []);
      context.select(ids);
      return { selected: context.selectedIds() };
    }
    if (query.type === 'look') {
      const entity = query.entity !== undefined
        ? game.entities.find(e => e.id === query.entity)
        : undefined;
      if (query.entity !== undefined && !entity) throw new Error(`no entity ${query.entity}`);
      const point = entity ? entity.position : { x: query.rect?.[0] ?? 0, y: query.rect?.[1] ?? 0 };
      context.lookAt(point);
      return { center: { x: round(point.x), y: round(point.y) } };
    }
    if (query.type === 'textures') {
      return spriteTextureStats(context.assets);
    }
    throw new Error(`unknown debug query type: ${(query as { type: string }).type}`);
  }
}

const round = (value: number): number => Math.round(value * 100) / 100;
