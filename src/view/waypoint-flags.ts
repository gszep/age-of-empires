/**
 * Presentation-only Shift-queued waypoint flags and connecting path lines
 * for selected owned units with a non-empty `orderQueue`. Zero simulation or
 * replay impact; all positions lift onto elevated terrain via `elevatedWorldToIso`.
 */
import * as THREE from 'three/webgpu';
import { isUnit } from '../sim/data';
import type { Entity, GameState, PlayerId, Point, ReadonlyGameState } from '../sim/types';
import { isTileVisible } from '../sim/visibility';
import { elevatedWorldToIso } from './world';
import { SEAT_DOT_COLORS } from './minimap';

export interface WaypointMarker {
  point: Point;
  /** 0 for the active order target; 1..N for queued waypoints. */
  index: number;
  build: boolean;
}

export interface WaypointSegment {
  from: Point;
  to: Point;
}

export interface WaypointPlan {
  markers: WaypointMarker[];
  segments: WaypointSegment[];
}

function resolveEntityTarget(
  state: ReadonlyGameState,
  owner: PlayerId,
  targetId: number | undefined,
  fallback: Point | undefined,
  positionOf: (entity: Entity) => Point,
  revealMap: boolean,
): Point | undefined {
  if (targetId !== undefined) {
    const target = state.entities.find(e => e.id === targetId && !e.dead);
    if (target) {
      const visible = revealMap
        || target.owner === owner
        || target.owner === 0
        || isTileVisible(state as GameState, owner, target.position.x, target.position.y);
      if (visible) return positionOf(target as Entity);
    }
  }
  return fallback;
}

function activeOrderTarget(
  state: ReadonlyGameState,
  owner: PlayerId,
  entity: Entity,
  positionOf: (entity: Entity) => Point,
  revealMap: boolean,
): Point | undefined {
  const order = entity.order;
  if (order.kind === 'idle') return undefined;
  const targetId = 'targetId' in order ? order.targetId : undefined;
  const fallback = 'target' in order ? order.target : undefined;
  return resolveEntityTarget(state, owner, targetId, fallback, positionOf, revealMap);
}

/**
 * Same-index waypoints of a multi-selected group are deduplicated when they
 * land within this radius. One group order no longer shares an identical
 * target per unit: #333's v19 formation slots place adjacent members
 * `r_a + r_b + FORMATION_GAP` tiles apart (0.52 for villagers, at most ~1.1
 * for the widest land units), so the radius must cover the whole slot spread
 * for one logical group waypoint to render as one flag.
 */
const WAYPOINT_DEDUP_TILES = 1.25;

/**
 * Extract presentation-only waypoint markers and connecting path legs for all
 * selected owned units that have a non-empty `orderQueue`. Shared waypoint
 * flags across a multi-selected group are deduplicated within
 * `WAYPOINT_DEDUP_TILES` tiles.
 */
export function collectQueuedWaypoints(
  state: ReadonlyGameState,
  owner: PlayerId,
  selectedIds: readonly number[],
  positionOf: (entity: Entity) => Point = e => e.position,
  revealMap = false,
): WaypointPlan {
  if (!selectedIds.length) return { markers: [], segments: [] };
  const selected = new Set(selectedIds);
  const markers: WaypointMarker[] = [];
  const segments: WaypointSegment[] = [];

  const addMarker = (point: Point, index: number, build: boolean) => {
    const dup = markers.some(m =>
      m.index === index && m.build === build
      && Math.hypot(m.point.x - point.x, m.point.y - point.y) <= WAYPOINT_DEDUP_TILES);
    if (!dup) markers.push({ point, index, build });
  };

  for (const entity of state.entities) {
    if (entity.dead || entity.owner !== owner || !isUnit(entity.kind)) continue;
    if (!selected.has(entity.id) || !entity.orderQueue?.length) continue;

    let cursor = positionOf(entity as Entity);
    const active = activeOrderTarget(state, owner, entity as Entity, positionOf, revealMap);
    if (active) {
      segments.push({ from: cursor, to: active });
      addMarker(active, 0, entity.order.kind === 'build');
      cursor = active;
    }

    for (let i = 0; i < entity.orderQueue.length; i++) {
      const entry = entity.orderQueue[i];
      const next = resolveEntityTarget(state, owner, entry.targetId, entry.target, positionOf, revealMap);
      if (!next) continue;
      segments.push({ from: cursor, to: next });
      addMarker(next, i + 1, Boolean(entry.build));
      cursor = next;
    }
  }

  return { markers, segments };
}

function createFlagMesh(colorHex: string): THREE.Group {
  const group = new THREE.Group();
  const poleGeo = new THREE.PlaneGeometry(2, 16);
  const poleMat = new THREE.MeshBasicMaterial({
    color: 0xf5f0dc,
    transparent: true,
    opacity: 0.9,
    depthTest: false,
    depthWrite: false,
  });
  const pole = new THREE.Mesh(poleGeo, poleMat);
  pole.position.set(0, 8, 0);
  pole.renderOrder = 5500;

  const pennantShape = new THREE.Shape();
  pennantShape.moveTo(1, 16);
  pennantShape.lineTo(13, 12.5);
  pennantShape.lineTo(1, 9);
  pennantShape.closePath();
  const pennantGeo = new THREE.ShapeGeometry(pennantShape);
  const pennantMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(colorHex),
    transparent: true,
    opacity: 0.92,
    depthTest: false,
    depthWrite: false,
  });
  const pennant = new THREE.Mesh(pennantGeo, pennantMat);
  pennant.renderOrder = 5501;

  group.add(pole, pennant);
  group.visible = false;
  return group;
}

/** Pooled Three.js overlay for Shift-queued waypoint flags and connecting legs. */
export class WaypointOverlay {
  readonly group = new THREE.Group();
  private flagPool: THREE.Group[] = [];
  private lineGeometry = new THREE.BufferGeometry();
  private lineMaterial = new THREE.LineBasicMaterial({
    color: 0xf5f0dc,
    transparent: true,
    opacity: 0.45,
    depthTest: false,
    depthWrite: false,
  });
  private lines: THREE.LineSegments;

  constructor() {
    this.lines = new THREE.LineSegments(this.lineGeometry, this.lineMaterial);
    this.lines.renderOrder = 5495;
    this.lines.visible = false;
    this.group.add(this.lines);
  }

  update(
    state: ReadonlyGameState,
    owner: PlayerId,
    selectedIds: readonly number[],
    positionOf: (entity: Entity) => Point,
    revealMap = false,
  ): void {
    const plan = collectQueuedWaypoints(state, owner, selectedIds, positionOf, revealMap);
    const baseColor = SEAT_DOT_COLORS[owner] ?? '#f5f0dc';
    const buildColor = '#e8c04a';

    for (let i = 0; i < plan.markers.length; i++) {
      const marker = plan.markers[i];
      let flag = this.flagPool[i];
      if (!flag) {
        flag = createFlagMesh(baseColor);
        this.flagPool.push(flag);
        this.group.add(flag);
      }
      const iso = elevatedWorldToIso(state, marker.point.x, marker.point.y);
      flag.position.set(iso.x, iso.y, 0);
      const scale = marker.index === 0 ? 0.8 : 1;
      flag.scale.set(scale, scale, 1);
      const pennant = flag.children[1] as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
      pennant.material.color.set(marker.build ? buildColor : baseColor);
      flag.visible = true;
    }
    for (let i = plan.markers.length; i < this.flagPool.length; i++) {
      this.flagPool[i].visible = false;
    }

    if (plan.segments.length === 0) {
      this.lines.visible = false;
      return;
    }
    const vertices = new Float32Array(plan.segments.length * 6);
    for (let i = 0; i < plan.segments.length; i++) {
      const from = elevatedWorldToIso(state, plan.segments[i].from.x, plan.segments[i].from.y);
      const to = elevatedWorldToIso(state, plan.segments[i].to.x, plan.segments[i].to.y);
      const o = i * 6;
      vertices[o] = from.x;
      vertices[o + 1] = from.y;
      vertices[o + 2] = 0;
      vertices[o + 3] = to.x;
      vertices[o + 4] = to.y;
      vertices[o + 5] = 0;
    }
    this.lineGeometry.setAttribute('position', new THREE.BufferAttribute(vertices, 3));
    this.lineGeometry.computeBoundingSphere();
    this.lines.visible = true;
  }

  clear(): void {
    for (const flag of this.flagPool) flag.visible = false;
    this.lines.visible = false;
  }

  dispose(): void {
    for (const flag of this.flagPool) {
      for (const child of flag.children) {
        const mesh = child as THREE.Mesh<THREE.BufferGeometry, THREE.MeshBasicMaterial>;
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
    }
    this.flagPool = [];
    this.lineGeometry.dispose();
    this.lineMaterial.dispose();
    this.group.clear();
  }
}
