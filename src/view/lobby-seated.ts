/**
 * DOM/HUD wiring for the opt-in seated isometric lobby view (#380). Used only
 * when `lobby-live.html` is opened with `?view=iso`; the default tactical
 * marker board in `lobby-live.ts` is left as before.
 */
import type { LiveLaunchInfo, LiveView } from '../shared/lobby-live-protocol';
import type { Point } from '../sim/types';
import { scoreTeamTotals } from './diplomacy';
import {
  ownResources, panCamera, projectTile, reconcileSelection,
  seatedScoreRows, seatedSelectionInfo, tileAtScreen, type SeatedCamera, type TerrainObservation,
} from './seated-model';
import { SeatedScene, type SeatedFlare } from './seated-scene';

export interface SeatedState {
  launch?: LiveLaunchInfo;
  view: LiveView;
  observation: TerrainObservation;
  seat: number;
  selected?: number;
  flares?: readonly SeatedFlare[];
}

export interface SeatedOptions {
  canvas: HTMLCanvasElement;
  resources: HTMLElement;
  scores: HTMLElement;
  selection: HTMLElement;
  colorOf: (seatId: number) => string;
  isActive: () => boolean;
  isFlareArmed?: () => boolean;
  onFlare?: (spot: Point) => void;
  onSelect: (id: number | undefined) => void;
  onOrder: (target: { x: number; y: number }, targetId?: number) => void;
  onFallback: () => void;
}

export interface SeatedController {
  render(state: SeatedState): void;
  reset(): void;
  project(x: number, y: number): { x: number; y: number };
  readonly zoom: number;
  readonly ready: boolean;
  dispose(): void;
}

function el(tag: string, className = '', text = ''): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function renderResources(root: HTMLElement, resources: NonNullable<ReturnType<typeof ownResources>>): void {
  root.replaceChildren(el('strong', '', 'Your resources'));
  const items: [string, string][] = [
    ['Food', String(Math.floor(resources.food))],
    ['Wood', String(Math.floor(resources.wood))],
    ['Gold', String(Math.floor(resources.gold))],
    ['Stone', String(Math.floor(resources.stone))],
    ['Pop', `${resources.population}/${resources.populationCap}`],
  ];
  const row = el('div', 'seated-values');
  for (const [label, value] of items) row.append(el('span', '', `${label} ${value}`));
  root.append(row);
}

function renderScores(root: HTMLElement, rows: ReturnType<typeof seatedScoreRows>): void {
  root.replaceChildren(el('strong', '', 'Scoreboard (public)'));
  if (!rows.length) {
    root.append(el('div', '', 'Waiting for the launch roster…'));
    return;
  }
  for (const { team, total } of scoreTeamTotals(rows)) {
    const group = el('div', 'seated-team');
    const members = rows.filter(candidate => candidate.team === team);
    const sum = members.every(row => row.score !== undefined) ? ` — ${total}` : '';
    group.append(el('div', 'seated-team-name', `Team ${team}${sum}`));
    for (const row of members) {
      const line = el('div', `score-row${row.own ? ' own' : ''}${row.defeated ? ' defeated' : ''}`);
      const badge = el('span', 'score-badge', String(row.number));
      badge.style.backgroundColor = row.color;
      line.append(badge, el('span', 'score-name', `${row.name}${row.own ? ' (you)' : ''}`));
      line.append(el('span', 'score-team', `Team ${team}`));
      // Absent score is unknown, not zero; omit it rather than invent one.
      if (row.score !== undefined) line.append(el('span', 'score-value', String(row.score)));
      group.append(line);
    }
    root.append(group);
  }
}

function renderSelection(root: HTMLElement, info: ReturnType<typeof seatedSelectionInfo>): void {
  root.replaceChildren(el('strong', '', 'Selection'));
  if (!info) {
    root.append(el('div', '', 'No own unit selected. Left-click one of your units; right-click the ground to move it.'));
    return;
  }
  root.append(el('div', '', info.name));
  for (const detail of info.details) root.append(el('div', 'seated-detail', detail));
}

export function createSeatedView(options: SeatedOptions): SeatedController {
  const { canvas } = options;
  const scene = new SeatedScene(canvas, options.colorOf);
  let camera: SeatedCamera = { x: 0, y: 0 };
  let zoom = 1;
  let centred = false;
  let state: SeatedState | undefined;
  let frame: number | undefined;
  let paintedCamera = camera, paintedZoom = zoom;
  let resourceKey = '', selectionKey = '', scoreKey = '';

  const scale = () => ({ zoom: paintedZoom, width: canvas.width, height: canvas.height });
  const tileAt = (clientX: number, clientY: number) => {
    const rect = canvas.getBoundingClientRect();
    const x = (clientX - rect.left) * canvas.width / (rect.width || 1);
    const y = (clientY - rect.top) * canvas.height / (rect.height || 1);
    return tileAtScreen({ x, y }, paintedCamera, scale());
  };

  function paint(): void {
    frame = undefined;
    if (!state) return;
    const { view, seat, selected, launch, observation, flares } = state;
    scene.render(observation, view.entities, selected, camera, zoom, flares);
    paintedCamera = camera;
    paintedZoom = zoom;
    const resources = ownResources(view)!;
    const stock = [resources.food, resources.wood, resources.gold, resources.stone,
      resources.population, resources.populationCap].map(Math.floor).join(',');
    if (stock !== resourceKey) {
      renderResources(options.resources, resources);
      resourceKey = stock;
    }
    const info = seatedSelectionInfo(view.entities.find(entity => entity.id === selected), seat);
    const details = JSON.stringify(info ?? null);
    if (details !== selectionKey) {
      renderSelection(options.selection, info);
      selectionKey = details;
    }
    const rows = seatedScoreRows(launch, view, seat, options.colorOf);
    const scores = JSON.stringify(rows);
    if (scores !== scoreKey) {
      renderScores(options.scores, rows);
      scoreKey = scores;
    }
  }

  // One pending frame at most, even if the tab was hidden. Terrain deltas
  // have already been folded at receipt; pick with the last drawn transform
  // and admit ids only from the newest view (not a stale frame or memory).
  function redraw(): void {
    frame ??= requestAnimationFrame(paint);
  }

  function reset(): void {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = state = undefined;
    centred = false;
    paintedCamera = camera = { x: 0, y: 0 };
    paintedZoom = zoom = 1;
    resourceKey = selectionKey = scoreKey = '';
    options.resources.replaceChildren();
    options.scores.replaceChildren();
    options.selection.replaceChildren();
    scene.clear();
  }

  const onPointerDown = (event: MouseEvent) => {
    if (event.button !== 0 || !state || !options.isActive()) return;
    const { view, seat } = state;
    const at = tileAt(event.clientX, event.clientY);
    if (options.isFlareArmed?.()) {
      const spot = {
        x: Math.max(0.5, Math.min(view.mapWidth - 0.5, at.x)),
        y: Math.max(0.5, Math.min(view.mapHeight - 0.5, at.y)),
      };
      options.onFlare?.(spot);
      return;
    }
    options.onSelect(scene.pick(at, id => reconcileSelection(id, view, seat) !== undefined, 0.9));
  };
  const onContextMenu = (event: MouseEvent) => {
    event.preventDefault();
    if (!state || !options.isActive()) return;
    const { view, seat, selected } = state;
    if (reconcileSelection(selected, view, seat) === undefined) return;
    const at = tileAt(event.clientX, event.clientY);
    const target = {
      x: Math.min(view.mapWidth - 0.5, Math.max(0.5, at.x)),
      y: Math.min(view.mapHeight - 0.5, Math.max(0.5, at.y)),
    };
    const other = scene.pick(at, id => view.entities.some(entity => entity.id === id && entity.owner !== seat), 0.7);
    options.onOrder(target, other);
  };
  const onWheel = (event: WheelEvent) => {
    if (!state || !options.isActive()) return;
    event.preventDefault();
    zoom = Math.min(2.5, Math.max(0.35, zoom * (event.deltaY < 0 ? 1.15 : 1 / 1.15)));
    redraw();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!options.isActive() || !state) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')) return;
    const next = panCamera(camera, event.key, zoom);
    if (!next) return;
    camera = next;
    event.preventDefault();
    redraw();
  };

  canvas.addEventListener('mousedown', onPointerDown);
  canvas.addEventListener('contextmenu', onContextMenu);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('webglcontextlost', options.onFallback);
  window.addEventListener('keydown', onKeyDown);

  return {
    render(next: SeatedState) {
      if (state && next.seat !== state.seat) reset();
      state = next;
      if (!centred) {
        const home = next.view.entities.find(entity => entity.owner === next.seat && entity.kind === 'town-center')
          ?? next.view.entities.find(entity => entity.owner === next.seat);
        if (home) { camera = { x: home.x, y: home.y }; centred = true; }
      }
      redraw();
    },
    reset,
    project(x: number, y: number) {
      return projectTile({ x, y }, paintedCamera, scale());
    },
    get zoom() { return paintedZoom; },
    get ready() { return resourceKey !== ''; },
    dispose() {
      canvas.removeEventListener('mousedown', onPointerDown);
      canvas.removeEventListener('contextmenu', onContextMenu);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('webglcontextlost', options.onFallback);
      window.removeEventListener('keydown', onKeyDown);
      reset();
      scene.dispose();
    },
  };
}
