/**
 * Bounded pool of reusable projectile `EntityView`s and ground-shadow
 * retirement filtering (#455).
 *
 * Creating and disposing a Three.js `Group` + `Mesh` per arrow forces WebGPU
 * main-thread `RenderObject` / `UniformBuffer` / `BindGroup` compilation on
 * every volley. Pooled views remain mounted directly on `scene` with
 * `group.visible = false` while idle (capped at `maxPooled`), so acquiring the
 * next arrow reuses its existing geometry, material, bound atlas texture, and
 * WebGPU pipeline/bind-group with zero scene-graph or GPU churn.
 */
import * as THREE from 'three/webgpu';
import { GROUND_SHADOW_LAYER } from './building-shadows';
import { createProjectileView, type EntityView } from './sprites';
import {
  VIEWPORT_CULL_HYSTERESIS,
  VIEWPORT_CULL_MARGIN_BOTTOM,
  VIEWPORT_CULL_MARGIN_TOP,
  VIEWPORT_CULL_MARGIN_X,
  type ViewportCullMargins,
} from './unit-motion';

export const DEFAULT_PROJECTILE_POOL_CAP = 256;

/** Generous projectile viewport cull margins: extra bottom padding accommodates
 * high-arcing trebuchet stones and tower arrows whose ground footprint sits
 * below the viewport while their lofted arc crosses the bottom edge. */
export const PROJECTILE_CULL_MARGINS: Readonly<Required<ViewportCullMargins>> = {
  x: VIEWPORT_CULL_MARGIN_X + VIEWPORT_CULL_HYSTERESIS,
  top: VIEWPORT_CULL_MARGIN_TOP + VIEWPORT_CULL_HYSTERESIS,
  bottom: VIEWPORT_CULL_MARGIN_BOTTOM + 288,
};

export interface ProjectilePoolStats {
  readonly active: number;
  readonly idle: number;
  readonly created: number;
  readonly reused: number;
  readonly disposed: number;
}

export interface ProjectileViewPoolOptions {
  readonly maxPooled?: number;
  readonly create?: () => EntityView;
  readonly dispose?: (view: EntityView) => void;
}

export function disposeViewGroup(group: THREE.Object3D): void {
  group.traverse(child => {
    if (!(child instanceof THREE.Mesh)) return;
    child.geometry.dispose();
    const material = child.material;
    if (Array.isArray(material)) material.forEach(entry => entry.dispose());
    else material.dispose();
  });
}

/**
 * Returns true only when retiring `entityView` actually removes visible
 * geometry from `buildingShadowPass` (`GROUND_SHADOW_LAYER`). Projectiles,
 * placement ghosts, already-hidden corpses, and shadowless views return false
 * so they never spuriously invalidate the dirty-gated ground-shadow pass (#455).
 */
export function viewAffectsGroundShadows(entityView: EntityView): boolean {
  if (entityView.hasShadow === false || entityView.isProjectile) return false;
  if (entityView.syncedGroupVisible === false) return false;
  const groundMask = 1 << GROUND_SHADOW_LAYER;
  if (entityView.patch && entityView.patch.visible && entityView.patch.layers.mask === groundMask) return true;
  if (entityView.shadow.mesh.visible && entityView.shadow.mesh.layers.mask === groundMask) return true;
  const annexShadows = entityView.annexShadows;
  if (annexShadows) {
    for (let i = 0; i < annexShadows.length; i++) {
      const m = annexShadows[i].mesh;
      if (m.visible && m.layers.mask === groundMask) return true;
    }
  }
  const layerShadows = entityView.layerShadows;
  if (layerShadows) {
    for (let i = 0; i < layerShadows.length; i++) {
      const m = layerShadows[i].mesh;
      if (m.visible && m.layers.mask === groundMask) return true;
    }
  }
  return false;
}

function resetProjectileViewState(view: EntityView): void {
  view.group.visible = false;
  view.body.mesh.visible = false;
  view.body.pendingTexture = undefined;
  view.body.textureImage = undefined;
  for (let i = 0; i < view.annexes.length; i++) {
    const piece = view.annexes[i];
    piece.mesh.visible = false;
    piece.pendingTexture = undefined;
    piece.textureImage = undefined;
  }
  view.launch = undefined;
  view.shotContext = undefined;
  view.animationState = undefined;
  view.frameIndex = undefined;
  view.hasPendingTextures = undefined;
  view.textureRefreshAssets = undefined;
  view.textureRefreshResidency = undefined;
  view.textureRefreshEvictions = undefined;
  view.textureRefreshAt = undefined;
  view.textureRefreshCount = undefined;
}

export class ProjectileViewPool {
  private readonly maxPooled: number;
  private readonly createView: () => EntityView;
  private readonly disposeView: (view: EntityView) => void;
  private readonly idle: EntityView[] = [];
  private readonly active = new Set<EntityView>();
  private createdCount = 0;
  private reusedCount = 0;
  private disposedCount = 0;

  constructor(private readonly scene: THREE.Scene, options: ProjectileViewPoolOptions = {}) {
    this.maxPooled = Math.max(0, Math.floor(options.maxPooled ?? DEFAULT_PROJECTILE_POOL_CAP));
    this.createView = options.create ?? createProjectileView;
    this.disposeView = options.dispose ?? (view => {
      this.scene.remove(view.group);
      disposeViewGroup(view.group);
    });
  }

  acquire(): EntityView {
    let view = this.idle.pop();
    if (view) {
      this.reusedCount++;
      view.group.visible = true;
    } else {
      view = this.createView();
      view.isProjectile = true;
      view.hasShadow = false;
      this.scene.add(view.group);
      this.createdCount++;
    }
    this.active.add(view);
    return view;
  }

  release(view: EntityView): void {
    if (!this.active.delete(view)) return;
    resetProjectileViewState(view);
    if (this.idle.length < this.maxPooled) {
      this.idle.push(view);
    } else {
      this.disposeView(view);
      this.disposedCount++;
    }
  }

  /** Return all currently active projectile views to the idle pool (e.g. replay/match switch). */
  releaseAll(): void {
    for (const view of [...this.active]) {
      this.release(view);
    }
  }

  /** Remove and dispose every active and idle pooled projectile view (e.g. HMR `rebuildPresentation`). */
  disposeAll(): void {
    for (const view of this.active) {
      resetProjectileViewState(view);
      this.disposeView(view);
      this.disposedCount++;
    }
    this.active.clear();
    while (this.idle.length > 0) {
      const view = this.idle.pop()!;
      this.disposeView(view);
      this.disposedCount++;
    }
  }

  get stats(): ProjectilePoolStats {
    return {
      active: this.active.size,
      idle: this.idle.length,
      created: this.createdCount,
      reused: this.reusedCount,
      disposed: this.disposedCount,
    };
  }
}
