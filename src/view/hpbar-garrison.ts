/**
 * Presentation-only battlefield health bars, foundation build-progress bars,
 * and garrisoned-building/ram indicator pips. Zero simulation or replay impact.
 */
import * as THREE from 'three/webgpu';
import { isBuilding } from '../sim/data';
import { hasGarrisonFlag } from '../sim/garrison';
import type { Entity, GameState, PlayerId, Point, ReadonlyGameState } from '../sim/types';
import { isTileVisible } from '../sim/visibility';
import { scannerSpatialIndex } from './cues';
import { elevatedWorldToIso } from './world';

export const HP_COLOR_HIGH = 0x2ecc40;
export const HP_COLOR_MID = 0xf1c40f;
export const HP_COLOR_LOW = 0xe74c3c;
export const BUILD_PROGRESS_COLOR = 0xf5d76e;
export const GARRISON_PIP_COLOR = 0xfff4d2;

/** Minimum vertical HP-bar clearance (iso px above ground hotspot) for tall
 * completed structures whose ground radius vastly understates their sprite top
 * (Britons + Inca towers, outposts, and castles, #466). */
export const TALL_ENTITY_MIN_OFFSET_Y: Partial<Record<Entity['kind'], number>> = {
  'watch-tower': 212,
  'guard-tower': 218,
  keep: 238,
  'bombard-tower': 238,
  outpost: 130,
  castle: 318,
};
export const UNPACKED_TREBUCHET_MIN_OFFSET_Y = 124;
const SPRITE_TOP_PADDING = 8;

export interface StatusBarSpec {
  width: number;
  hpFraction: number;
  hpColor: number;
  buildProgress?: number;
  garrisonCount: number;
  showBar: boolean;
  showGarrisonPip: boolean;
  offsetY: number;
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function hpBarColor(fraction: number): number {
  if (fraction > 0.5) return HP_COLOR_HIGH;
  if (fraction > 0.25) return HP_COLOR_MID;
  return HP_COLOR_LOW;
}

/**
 * Compute deterministic bar geometry, color, visibility, and garrison pip count
 * for one entity. Strictly guards against NaN, negative, or >1 overflow values.
 */
export function computeStatusBar(
  entity: Entity,
  selected: boolean,
  hovered = false,
  showAllBars = false,
  spriteTopY?: number,
): StatusBarSpec | undefined {
  if (entity.dead || entity.kind === 'resource') return undefined;
  const maxHp = Number.isFinite(entity.maxHp) ? entity.maxHp : 0;
  if (maxHp <= 0) return undefined;

  const hp = Number.isFinite(entity.hp) ? entity.hp : 0;
  const hpFraction = clamp01(hp / maxHp);
  const damaged = hp < maxHp - 1e-6;
  const incomplete = entity.buildProgress !== undefined;
  const buildProgress = incomplete ? clamp01(entity.buildProgress!) : undefined;
  const occupied = hasGarrisonFlag(entity);
  const garrisonCount = occupied
    ? Math.max(1, (entity.garrison?.length ?? 0) + (entity.relics?.length ?? 0))
    : 0;

  const showBar = selected || hovered || damaged || incomplete || showAllBars;
  const showGarrisonPip = occupied && !incomplete;
  if (!showBar && !showGarrisonPip) return undefined;

  const radius = Number.isFinite(entity.radius) && entity.radius > 0 ? entity.radius : 0.4;
  const building = isBuilding(entity.kind);
  const width = Math.round(building
    ? Math.max(36, Math.min(76, radius * 26))
    : Math.max(24, Math.min(38, radius * 44)));
  const baseOffsetY = building
    ? Math.round(Math.max(44, Math.min(110, radius * 34)))
    : 34;
  const tallClearance = !incomplete
    ? (entity.kind === 'trebuchet' && entity.unpacked
      ? UNPACKED_TREBUCHET_MIN_OFFSET_Y
      : (TALL_ENTITY_MIN_OFFSET_Y[entity.kind] ?? 0))
    : 0;
  const measuredTop = spriteTopY !== undefined && Number.isFinite(spriteTopY) && spriteTopY > 0
    ? Math.round(spriteTopY + SPRITE_TOP_PADDING)
    : 0;
  const offsetY = Math.max(baseOffsetY, tallClearance, measuredTop);

  return {
    width,
    hpFraction,
    hpColor: hpBarColor(hpFraction),
    buildProgress,
    garrisonCount,
    showBar,
    showGarrisonPip,
    offsetY,
  };
}

interface BarSlot {
  group: THREE.Group;
  bg: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  fill: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  buildBg: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  buildFill: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  pipOuter: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
  pipInner: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>;
}

const unitQuad = new THREE.PlaneGeometry(1, 1);

function createBarSlot(): BarSlot {
  const group = new THREE.Group();
  const make = (color: number, order: number, opacity = 0.92) => {
    const mat = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity,
      depthTest: false,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(unitQuad, mat);
    mesh.renderOrder = order;
    return mesh;
  };
  const bg = make(0x111111, 5600, 0.85);
  const fill = make(HP_COLOR_HIGH, 5601, 0.95);
  const buildBg = make(0x111111, 5600, 0.85);
  const buildFill = make(BUILD_PROGRESS_COLOR, 5601, 0.95);
  const pipOuter = make(0x221a0a, 5602, 0.9);
  const pipInner = make(GARRISON_PIP_COLOR, 5603, 0.98);
  group.add(bg, fill, buildBg, buildFill, pipOuter, pipInner);
  group.visible = false;
  return { group, bg, fill, buildBg, buildFill, pipOuter, pipInner };
}

/** Pooled Three.js overlay for overhead HP bars, build progress and garrison pips. */
export class StatusBarOverlay {
  readonly group = new THREE.Group();
  private pool: BarSlot[] = [];

  update(
    state: ReadonlyGameState,
    viewer: PlayerId,
    selectedIds: readonly number[],
    positionOf: (entity: Entity) => Point,
    revealMap = false,
    hoveredId?: number,
    showAllBars = false,
    spriteTopOf?: (entity: Entity) => number | undefined,
  ): void {
    const selected = new Set(selectedIds);
    let used = 0;

    // #438: resource nodes never draw bars, and the cached spatial index's
    // non-resource list skips the ~22,000 trees of a large board. Resource
    // stragglers the index cannot exclude (owned or out-of-bounds nodes) still
    // hit the guard below, so behaviour is unchanged.
    for (const entity of scannerSpatialIndex(state).nonResRefs) {
      if (entity.dead || entity.kind === 'resource') continue;
      if (!revealMap && entity.owner !== viewer
        && !isTileVisible(state as GameState, viewer, entity.position.x, entity.position.y)) {
        continue;
      }
      const spec = computeStatusBar(
        entity,
        selected.has(entity.id),
        hoveredId === entity.id,
        showAllBars,
        spriteTopOf?.(entity),
      );
      if (!spec) continue;

      let slot = this.pool[used];
      if (!slot) {
        slot = createBarSlot();
        this.pool.push(slot);
        this.group.add(slot.group);
      }
      used++;

      const at = positionOf(entity);
      const iso = elevatedWorldToIso(state, at.x, at.y);
      slot.group.position.set(iso.x, iso.y + spec.offsetY, 0);
      slot.group.visible = true;

      const barH = 4;
      const innerW = Math.max(0, (spec.width - 2) * spec.hpFraction);
      slot.bg.visible = spec.showBar;
      slot.fill.visible = spec.showBar && innerW > 0;
      if (spec.showBar) {
        slot.bg.scale.set(spec.width, barH + 2, 1);
        slot.bg.position.set(0, 0, 0);
        slot.fill.scale.set(innerW, barH, 1);
        slot.fill.position.set(-(spec.width - 2) / 2 + innerW / 2, 0, 0);
        slot.fill.material.color.setHex(spec.hpColor);
      }

      const showBuild = spec.showBar && spec.buildProgress !== undefined;
      const buildW = showBuild ? Math.max(0, (spec.width - 2) * spec.buildProgress!) : 0;
      slot.buildBg.visible = showBuild;
      slot.buildFill.visible = showBuild && buildW > 0;
      if (showBuild) {
        slot.buildBg.scale.set(spec.width, 4, 1);
        slot.buildBg.position.set(0, -6, 0);
        slot.buildFill.scale.set(buildW, 2, 1);
        slot.buildFill.position.set(-(spec.width - 2) / 2 + buildW / 2, -6, 0);
      }

      slot.pipOuter.visible = spec.showGarrisonPip;
      slot.pipInner.visible = spec.showGarrisonPip;
      if (spec.showGarrisonPip) {
        const pipX = spec.showBar ? spec.width / 2 + 7 : 0;
        slot.pipOuter.scale.set(9, 9, 1);
        slot.pipOuter.position.set(pipX, 0, 0);
        slot.pipInner.scale.set(5, 5, 1);
        slot.pipInner.position.set(pipX, 0, 0);
      }
    }

    for (let i = used; i < this.pool.length; i++) {
      this.pool[i].group.visible = false;
    }
  }

  activeCount(): number {
    return this.pool.filter(slot => slot.group.visible).length;
  }

  clear(): void {
    for (const slot of this.pool) slot.group.visible = false;
  }

  dispose(): void {
    for (const slot of this.pool) {
      for (const mesh of [slot.bg, slot.fill, slot.buildBg, slot.buildFill, slot.pipOuter, slot.pipInner]) {
        mesh.material.dispose();
      }
    }
    this.pool = [];
    this.group.clear();
  }
}
