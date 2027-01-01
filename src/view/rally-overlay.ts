/**
 * AoE2:DE Building Rally-Point visual connector lines, destination target
 * highlights (ground move vs resource gather vs garrison carrier), and
 * Town Bell active state / Back-to-Work vs Ungarrison tooltip helpers.
 */
import * as THREE from 'three/webgpu';
import { sameSide, visibilityFor } from '../sim/army-teams';
import { isAnimal, isBuilding, isUnit } from '../sim/data';
import { isCarcass } from '../sim/game';
import { buildingRulesForEntity, unitRulesForEntity } from '../sim/rules';
import type { BuildingKind, DeepReadonly, Entity, GameState, PlayerId, Point, ReadonlyGameState } from '../sim/types';
import type { ContentAssets } from './assets';
import { parseHelpMarkup, type CommandHelp } from './command-help';
import type { RamUngarrisonChoice } from './command-grid';
import type { CommandButton } from './hud';
import { SEAT_DOT_COLORS } from './minimap';
import { contourLayerOrder } from './render-order';
import { rallyFlagPosition } from './selection';
import { playerColorHex } from './sprites';
import { createSelectionRing, elevatedWorldToIso, updateSelectionRing } from './world';

export type RallyDestinationKind = 'ground' | 'gather' | 'garrison';

export const RALLY_PRODUCER_KINDS: ReadonlySet<BuildingKind> = new Set<BuildingKind>([
  'town-center',
  'barracks',
  'archery-range',
  'stable',
  'siege-workshop',
  'castle',
  'dock',
  'monastery',
]);

export const RALLY_GATHER_HIGHLIGHT_HEX = 0xffcf56;
export const RALLY_GARRISON_HIGHLIGHT_HEX = 0x7fe3ff;
export const RALLY_DASH_LENGTH_TILES = 0.62;
export const RALLY_GAP_LENGTH_TILES = 0.38;
export const RALLY_RIBBON_HALF_WIDTH_PX = 1.35;

export interface RallyDashSample {
  fromWorld: Point;
  toWorld: Point;
  fromIso: Point;
  toIso: Point;
  midDepth: number;
}

export interface RallyOverlayDescriptor {
  buildingId: number;
  buildingKind: Entity['kind'];
  owner: PlayerId;
  destinationKind: RallyDestinationKind;
  selfGarrison: boolean;
  fromWorld: Point;
  toWorld: Point;
  fromIso: Point;
  flagIso: Point;
  showFlag: boolean;
  playerColorCss: string;
  connectorColor: number;
  ringColor: number;
  ringRadiusTiles: number;
  dashes: RallyDashSample[];
}

export function parseCssHexColor(hex: string | undefined, fallback = 0x4da6ff): number {
  if (!hex) return fallback;
  const clean = hex.trim().replace(/^#/, '');
  if (clean.length === 3) {
    const expanded = clean.split('').map(ch => ch + ch).join('');
    const parsed = Number.parseInt(expanded, 16);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  if (clean.length >= 6) {
    const parsed = Number.parseInt(clean.slice(0, 6), 16);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function isTileCurrentlyVisible(state: ReadonlyGameState, viewer: PlayerId, at: Point): boolean {
  const visibility = visibilityFor(state, viewer);
  const x = Math.floor(at.x);
  const y = Math.floor(at.y);
  return x >= 0 && y >= 0 && x < state.width && y < state.height
    && visibility.visible[y * state.width + x] === 1;
}

function isGarrisonCarrier(state: ReadonlyGameState, viewer: PlayerId, target: DeepReadonly<Entity>): boolean {
  if (target.dead || target.owner !== viewer) return false;
  if (isBuilding(target.kind)) {
    if (target.buildProgress !== undefined) return false;
    return (buildingRulesForEntity(state as GameState, target as Entity).garrison?.capacity ?? 0) > 0;
  }
  if (isUnit(target.kind)) {
    const rules = unitRulesForEntity(state as GameState, target as Entity);
    return (rules.transportCapacity ?? 0) > 0 || (rules.infantryCapacity ?? 0) > 0;
  }
  return false;
}

function isGatherTarget(buildingKind: Entity['kind'], viewer: PlayerId, target: DeepReadonly<Entity>): boolean {
  if (target.kind === 'resource') return (target.amount ?? 0) > 0;
  if (target.kind === 'farm') {
    return !target.dead && target.owner === viewer && ((target.amount ?? 0) > 0 || target.buildProgress !== undefined);
  }
  if (isCarcass(target as Entity)) return (target.amount ?? 0) > 0;
  if (isAnimal(target.kind)) return !target.dead && (target.amount === undefined || target.amount > 0);
  if (buildingKind === 'monastery' && target.kind === 'relic') return !target.dead;
  return false;
}

/**
 * Classify a selected owned building's rally target strictly within the
 * viewer's fog-of-war knowledge boundary (never leaking unseen enemy/Gaia state).
 */
export function classifyRallyDestination(
  state: ReadonlyGameState,
  viewer: PlayerId,
  building: DeepReadonly<Entity>,
  reveal = false,
): { kind: RallyDestinationKind; ringRadiusTiles: number; selfGarrison: boolean } {
  const targetId = building.rally?.targetId;
  if (targetId === undefined) {
    return { kind: 'ground', ringRadiusTiles: 0.42, selfGarrison: false };
  }
  if (targetId === building.id) {
    return {
      kind: 'garrison',
      ringRadiusTiles: Math.max(0.75, building.radius + 0.18),
      selfGarrison: true,
    };
  }
  const live = state.entities.find(e => e.id === targetId && (!e.dead || isCarcass(e as Entity)));
  if (live) {
    const canSee = reveal || sameSide(state, viewer, live.owner) || isTileCurrentlyVisible(state, viewer, live.position);
    if (canSee) {
      if (isGarrisonCarrier(state, viewer, live)) {
        return {
          kind: 'garrison',
          ringRadiusTiles: Math.max(0.68, live.radius + 0.2),
          selfGarrison: false,
        };
      }
      if (isGatherTarget(building.kind, viewer, live)) {
        return {
          kind: 'gather',
          ringRadiusTiles: Math.max(0.55, live.radius + 0.18),
          selfGarrison: false,
        };
      }
      return { kind: 'ground', ringRadiusTiles: 0.42, selfGarrison: false };
    }
  }
  const remembered = reveal ? undefined : visibilityFor(state, viewer).memory[targetId];
  if (remembered && !isTileCurrentlyVisible(state, viewer, remembered)) {
    if (remembered.kind === 'resource' && (remembered.amount ?? 0) > 0) {
      return { kind: 'gather', ringRadiusTiles: 0.68, selfGarrison: false };
    }
  }
  return { kind: 'ground', ringRadiusTiles: 0.42, selfGarrison: false };
}

/**
 * Sample terrain-draped dashed connector segments from `fromWorld` to `toWorld`.
 * Evaluates `elevatedWorldToIso` at both endpoints of every dash so connectors
 * follow sloped terrain and ridges smoothly without clipping through hills.
 */
export function sampleElevatedRallyDashes(
  state: ReadonlyGameState,
  fromWorld: Point,
  toWorld: Point,
  dashTiles = RALLY_DASH_LENGTH_TILES,
  gapTiles = RALLY_GAP_LENGTH_TILES,
): RallyDashSample[] {
  const dx = toWorld.x - fromWorld.x;
  const dy = toWorld.y - fromWorld.y;
  const totalDist = Math.hypot(dx, dy);
  if (!Number.isFinite(totalDist) || totalDist < 0.15) return [];

  const stride = Math.max(0.25, dashTiles + gapTiles);
  const maxDashes = 64;
  const effectiveStride = totalDist / stride > maxDashes ? totalDist / maxDashes : stride;
  const effectiveDash = effectiveStride * (dashTiles / stride);

  const dashes: RallyDashSample[] = [];
  for (let cursor = 0; cursor < totalDist - 1e-6 && dashes.length < maxDashes; cursor += effectiveStride) {
    const endDist = Math.min(totalDist, cursor + effectiveDash);
    if (endDist - cursor < 0.05) break;
    const t0 = cursor / totalDist;
    const t1 = endDist / totalDist;
    const p0: Point = { x: fromWorld.x + dx * t0, y: fromWorld.y + dy * t0 };
    const p1: Point = { x: fromWorld.x + dx * t1, y: fromWorld.y + dy * t1 };
    const iso0 = elevatedWorldToIso(state, p0.x, p0.y);
    const iso1 = elevatedWorldToIso(state, p1.x, p1.y);
    const midDepth = ((p0.x + p0.y) + (p1.x + p1.y)) * 0.5;
    dashes.push({
      fromWorld: p0,
      toWorld: p1,
      fromIso: iso0,
      toIso: iso1,
      midDepth,
    });
  }
  return dashes;
}

export interface CollectRallyOverlaysOptions {
  assets?: ContentAssets;
  reveal?: boolean;
  livePosition?: (entity: DeepReadonly<Entity>) => Point;
  playerColor?: (owner: PlayerId) => string | undefined;
}

/**
 * Collect terrain-elevated rally connectors and destination ring/flag samples
 * for all currently selected, completed production buildings owned by `viewer`.
 * Strictly excludes enemy, allied, dead, foundation, or unselected buildings.
 */
export function collectRallyOverlays(
  state: ReadonlyGameState,
  viewer: PlayerId,
  selectedIds: readonly number[],
  options: CollectRallyOverlaysOptions = {},
): RallyOverlayDescriptor[] {
  if (!selectedIds.length) return [];
  const selected = new Set(selectedIds);
  const reveal = Boolean(options.reveal);
  const livePos = options.livePosition ?? (entity => entity.position);
  const descriptors: RallyOverlayDescriptor[] = [];

  for (const entity of state.entities) {
    if (entity.dead || entity.owner !== viewer || !entity.rally) continue;
    if (!selected.has(entity.id)) continue;
    if (!isBuilding(entity.kind) || entity.buildProgress !== undefined) continue;
    if (!RALLY_PRODUCER_KINDS.has(entity.kind as BuildingKind) && !entity.rally) continue;

    const toWorld = rallyFlagPosition(state, viewer, entity, reveal, livePos);
    if (!toWorld) continue;

    const classification = classifyRallyDestination(state, viewer, entity, reveal);
    const fromWorld: Point = { x: entity.position.x, y: entity.position.y };
    const fromIso = elevatedWorldToIso(state, fromWorld.x, fromWorld.y);
    const flagIso = elevatedWorldToIso(state, toWorld.x, toWorld.y);
    const cssColor = options.playerColor?.(viewer)
      ?? playerColorHex(options.assets, viewer)
      ?? SEAT_DOT_COLORS[viewer]
      ?? '#4da6ff';
    const playerHex = parseCssHexColor(cssColor);
    const ringColor = classification.kind === 'gather'
      ? RALLY_GATHER_HIGHLIGHT_HEX
      : classification.kind === 'garrison'
        ? RALLY_GARRISON_HIGHLIGHT_HEX
        : playerHex;
    const dashes = classification.selfGarrison
      ? []
      : sampleElevatedRallyDashes(state, fromWorld, toWorld);

    descriptors.push({
      buildingId: entity.id,
      buildingKind: entity.kind,
      owner: viewer,
      destinationKind: classification.kind,
      selfGarrison: classification.selfGarrison,
      fromWorld,
      toWorld,
      fromIso,
      flagIso,
      showFlag: !classification.selfGarrison,
      playerColorCss: cssColor,
      connectorColor: playerHex,
      ringColor,
      ringRadiusTiles: classification.ringRadiusTiles,
      dashes,
    });
  }
  return descriptors;
}

/** Pooled Three.js battlefield renderer for rally dashed connectors & target rings. */
export class RallyOverlay {
  readonly group = new THREE.Group();
  private readonly dashPool: THREE.Mesh[] = [];
  private readonly ringPool: THREE.Mesh[] = [];

  constructor() {
    this.group.renderOrder = 0;
  }

  update(
    state: ReadonlyGameState,
    viewer: PlayerId,
    selectedIds: readonly number[],
    options: CollectRallyOverlaysOptions = {},
  ): RallyOverlayDescriptor[] {
    const overlays = collectRallyOverlays(state, viewer, selectedIds, options);
    let dashIdx = 0;
    let ringIdx = 0;

    for (const item of overlays) {
      // 1. Destination highlight ring (ground reticle, golden gather ring, or cyan garrison ring).
      let ring = this.ringPool[ringIdx];
      if (!ring) {
        ring = createSelectionRing(item.ringColor);
        this.ringPool.push(ring);
        this.group.add(ring);
      }
      ringIdx++;
      ring.visible = true;
      updateSelectionRing(ring, item.ringRadiusTiles);
      const ringMat = ring.material as THREE.MeshBasicMaterial;
      ringMat.color.setHex(item.ringColor);
      ringMat.opacity = item.destinationKind === 'ground' ? 0.72 : 0.88;
      ring.position.set(item.flagIso.x, item.flagIso.y, 0);
      ring.renderOrder = contourLayerOrder(item.toWorld.x + item.toWorld.y);

      // 2. Terrain-elevated dashed connector quads.
      for (const dash of item.dashes) {
        const dx = dash.toIso.x - dash.fromIso.x;
        const dy = dash.toIso.y - dash.fromIso.y;
        const len = Math.hypot(dx, dy);
        if (len < 0.5) continue;
        let mesh = this.dashPool[dashIdx];
        if (!mesh) {
          const geom = new THREE.BufferGeometry();
          geom.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6 * 3), 3));
          const mat = new THREE.MeshBasicMaterial({
            color: item.connectorColor,
            transparent: true,
            opacity: 0.78,
            depthTest: false,
            depthWrite: false,
            side: THREE.DoubleSide,
          });
          mesh = new THREE.Mesh(geom, mat);
          this.dashPool.push(mesh);
          this.group.add(mesh);
        }
        dashIdx++;
        mesh.visible = true;
        const mat = mesh.material as THREE.MeshBasicMaterial;
        mat.color.setHex(item.connectorColor);
        mat.opacity = 0.78;
        const nx = (-dy / len) * RALLY_RIBBON_HALF_WIDTH_PX;
        const ny = (dx / len) * RALLY_RIBBON_HALF_WIDTH_PX;
        const ax = dash.fromIso.x + nx, ay = dash.fromIso.y + ny;
        const bx = dash.fromIso.x - nx, by = dash.fromIso.y - ny;
        const cx = dash.toIso.x + nx, cy = dash.toIso.y + ny;
        const ex = dash.toIso.x - nx, ey = dash.toIso.y - ny;
        const pos = mesh.geometry.getAttribute('position') as THREE.BufferAttribute;
        pos.setXYZ(0, ax, ay, 0);
        pos.setXYZ(1, bx, by, 0);
        pos.setXYZ(2, cx, cy, 0);
        pos.setXYZ(3, bx, by, 0);
        pos.setXYZ(4, ex, ey, 0);
        pos.setXYZ(5, cx, cy, 0);
        pos.needsUpdate = true;
        mesh.renderOrder = contourLayerOrder(dash.midDepth);
      }
    }

    for (let i = ringIdx; i < this.ringPool.length; i++) this.ringPool[i].visible = false;
    for (let i = dashIdx; i < this.dashPool.length; i++) this.dashPool[i].visible = false;
    return overlays;
  }

  clear(): void {
    for (const ring of this.ringPool) ring.visible = false;
    for (const dash of this.dashPool) dash.visible = false;
  }

  dispose(): void {
    for (const mesh of [...this.ringPool, ...this.dashPool]) {
      mesh.geometry.dispose();
      (mesh.material as THREE.Material).dispose();
    }
    this.ringPool.length = 0;
    this.dashPool.length = 0;
    this.group.clear();
  }
}

export function townBellIcon(ringing: boolean): string {
  const bellFill = ringing ? '#ffd966' : '#d8c38a';
  const ringWaves = ringing
    ? "<path d='M6 10c-2 3-2 7 0 10M26 10c2 3 2 7 0 10' fill='none' stroke='#ffe680' stroke-width='2' stroke-linecap='round'/>"
    : '';
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32' width='32' height='32'>"
    + `<rect x='2' y='2' width='28' height='28' rx='4' fill='${ringing ? '#3d2f14' : '#2a2115'}' stroke='${bellFill}' stroke-width='2'/>`
    + ringWaves
    + `<path d='M16 7c-4 0-6 3-6 7v4l-2 2h16l-2-2v-4c0-4-2-7-6-7z' fill='${bellFill}'/>`
    + `<circle cx='16' cy='23' r='2.2' fill='${bellFill}'/>`
    + '</svg>';
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export interface TownBellButtonOptions {
  slot?: number;
  icon?: string;
  messages?: Record<string, string>;
}

/**
 * Build the Town Center's Town Bell / Back to Work command button with crisp
 * active state (`active` + `bellActive` badge) and an explicit tooltip
 * contrasting Back to Work (resumes interrupted villager jobs) vs Ungarrison All.
 */
export function buildTownBellButton(
  bellCenters: readonly Pick<Entity, 'townBell' | 'garrison'>[],
  options: TownBellButtonOptions = {},
): CommandButton {
  const messages = options.messages ?? {};
  const anyRinging = bellCenters.some(tc => Boolean(tc.townBell));
  const allRinging = bellCenters.length > 0 && bellCenters.every(tc => Boolean(tc.townBell));
  const shelteredCount = bellCenters.reduce((sum, tc) => sum + (tc.garrison?.length ?? 0), 0);

  const title = allRinging
    ? (messages.backToWork ?? 'Back to Work')
    : (messages.townBell ?? 'Town Bell');
  const rawHelp = allRinging ? messages.backToWorkHelp : messages.townBellHelp;
  const parsed = parseHelpMarkup(rawHelp, title);

  const defaultBody = allRinging
    ? [
      'Silence the Town Bell and return bell-sheltered villagers to their previous tasks.',
      'Unlike Ungarrison All, manually garrisoned units stay inside and workers resume their jobs instead of standing idle.',
    ]
    : [
      'Ring the alarm so nearby villagers shelter inside the Town Center.',
      'Click again (Back to Work) once safe to return them to their interrupted jobs.',
    ];

  const statusLines = allRinging
    ? [`Town Bell active${shelteredCount > 0 ? ` (${shelteredCount} garrisoned)` : ''} — click to resume work`]
    : anyRinging
      ? ['Town Bell active on part of selection — click to ring remaining Town Centers']
      : undefined;

  const tooltip: CommandHelp = {
    title,
    ...(anyRinging ? { statusTone: 'active', statusLines } : {}),
    body: parsed.body.length ? [...parsed.body, defaultBody[1]] : defaultBody,
  };

  return {
    id: 'town-bell',
    slot: options.slot ?? 15,
    enabled: true,
    active: anyRinging,
    bellActive: anyRinging,
    label: title,
    help: rawHelp ?? defaultBody.join(' '),
    tooltip,
    icon: options.icon ?? townBellIcon(anyRinging),
  };
}

/**
 * Structured tooltip for Ungarrison All / Unload / Drop Relic, explicitly
 * contrasting Ungarrison All (ejects everyone idle) against Back to Work
 * when a Town Center has the Town Bell active.
 */
export function buildUngarrisonTooltip(
  choice: RamUngarrisonChoice,
  options: { transport?: boolean; monk?: boolean; ram?: boolean; townBellActive?: boolean } = {},
): CommandHelp {
  if (options.transport) {
    return {
      title: choice.label,
      body: ['Click a shoreline tile to unload embarked passengers.'],
    };
  }
  if (options.monk) {
    return {
      title: choice.label,
      body: ['Set the carried Relic down onto open ground.'],
    };
  }
  if (options.ram || !choice.building) {
    return {
      title: choice.label,
      body: ['Eject all embarked units onto open ground around this carrier.'],
    };
  }
  const body = ['Eject all garrisoned units idle onto open ground around this building.'];
  if (options.townBellActive) {
    body.push('Clears Town Bell job memory — use Back to Work instead to return villagers to their prior tasks.');
  }
  return {
    title: choice.label,
    ...(options.townBellActive
      ? { statusTone: 'active', statusLines: ['Town Bell is active — use Back to Work to resume tasks'] }
      : {}),
    body,
  };
}
