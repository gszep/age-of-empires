import * as THREE from 'three/webgpu';
import { materialColor, materialOpacity, mix, texture as textureNode, uniform, vec2 } from 'three/tsl';
import { skinnedKey } from './skins';
import { atlasPage, spriteTexture, type ContentAssets, type Atlas, type AnimationInfo, type ImportedEntity } from './assets';
import type { SpriteResidency } from './sprite-residency';
import { isAnimal, isBuilding, isUnit, isFishKind, TICK_SECONDS, TICKS_PER_SECOND } from '../sim/data';
import type { SoundPose } from './world-sounds';
import { isLocomotion, UnitMotion } from './unit-motion';
import { isGateKind, isWallKind, isWallLineKind } from '../sim/buildings';
import { rulesForPlayer } from '../sim/civilizations';
import { unitRulesForEntity } from '../sim/rules';
import { hasGarrisonFlag } from '../sim/garrison';
import { corpseAgeSeconds, gameTimeSeconds, swingSeconds } from '../sim/game';
import { meshOpaqueAt } from './selection';
import { getSpatialEntities } from '../sim/visibility';
import { scannerSpatialIndex } from './cues';
import { createTerrainPatch, interpolatedElevationAt, ELEVATION_PIXELS, elevatedWorldToIso, FOG_EXPLORED } from './world';
import { isDepletedFarm } from './fallow-farms';
import {
  buildingDamageTier,
  constructionFrameIndex,
  constructionStage,
  fallbackBuildingDamageTint,
} from './damage-fx';
import { contourLayerOrder, groundLayerOrder, projectileLayerOrder, rallyLayerOrder, spriteLayerOrder } from './render-order';
import { worldToIso, isoDepth, TILE_H, TILE_W } from './iso';
import type { Entity, GameState, Point, Projectile, ReadonlyGameState, DeepReadonly } from '../sim/types';

const HALF_TILE_W = TILE_W * 0.5;
const HALF_TILE_H = TILE_H * 0.5;
const SHADOW_TINT_DEFERRED = -1;

export interface GroundShadowGateStats {
  renders: number;
  skips: number;
  offscreenRenders: number;
}

export interface GroundShadowGate {
  /** Force the next on-screen frame to re-render the ground-shadow pass. */
  markDirty(): void;
  /** Update the current scene shadow state version and animated-ground flag. */
  setState(version: number, hasAnimatedGround?: boolean): void;
  /** Bracket the main on-screen `renderer.render(scene, camera)` call so
   * offscreen `/__debug` captures outside this bracket always render freshly
   * regardless of Three.js's internal screen render target. */
  beginOnScreenRender(): void;
  endOnScreenRender(): void;
  /** Read-only pass execution counters for tests and diagnostics. */
  readonly stats: Readonly<GroundShadowGateStats>;
  /** Restore the original PassNode.updateBefore hook. */
  dispose(): void;
}

/**
 * Dirty-gate the `buildingShadowPass` `PassNode` attached to `scene` so static
 * ground + shadow render-target work is skipped on frames where camera,
 * viewport, renderer, ground/water, scatter, static resources, and shadow
 * views are unchanged. Offscreen readbacks (`renderer.getRenderTarget() !== null`,
 * e.g. `/__debug` `pixels`/`edge`/`screenshot`) always execute freshly and arm
 * a refresh for the next on-screen frame.
 */
export function attachGroundShadowDirtyGate(
  scene: THREE.Scene,
  camera: THREE.OrthographicCamera,
): GroundShadowGate | undefined {
  type PassNodeLike = THREE.Node & {
    isPassNode?: boolean;
    renderTarget: THREE.RenderTarget;
    updateBefore(frame: THREE.NodeFrame): void;
  };
  let passNode: PassNodeLike | undefined;
  for (let i = 0; i < scene.children.length && !passNode; i++) {
    const child = scene.children[i];
    if (!(child instanceof THREE.QuadMesh)) continue;
    const mat = child.material as THREE.NodeMaterial | undefined;
    mat?.fragmentNode?.traverse(node => {
      if ((node as { isPassNode?: boolean }).isPassNode) {
        passNode = node as PassNodeLike;
      }
    });
  }
  if (!passNode) return undefined;

  const targetPass = passNode;
  const originalUpdateBefore = targetPass.updateBefore.bind(targetPass);
  const sizeScratch = new THREE.Vector2();
  const stats: GroundShadowGateStats = { renders: 0, skips: 0, offscreenRenders: 0 };

  let hasRendered = false;
  let forceDirty = true;
  let managedOnScreen = false;
  let onScreenDepth = 0;
  let sceneVersion = 0;
  let lastRenderedVersion = -1;
  let animatedGround = false;
  let lastRenderer: unknown;
  let lastWidth = -1;
  let lastHeight = -1;
  let lastPixelRatio = -1;
  let lastCamX = NaN;
  let lastCamY = NaN;
  let lastCamZ = NaN;
  let lastCamZoom = NaN;
  let lastCamLeft = NaN;
  let lastCamRight = NaN;
  let lastCamTop = NaN;
  let lastCamBottom = NaN;

  targetPass.updateBefore = (frame: THREE.NodeFrame) => {
    const renderer = frame.renderer as unknown as {
      getRenderTarget(): THREE.RenderTarget | null;
      getOutputRenderTarget(): (THREE.RenderTarget & { isXRRenderTarget?: boolean }) | null;
      getPixelRatio(): number;
      getSize(target: THREE.Vector2): THREE.Vector2;
    };
    const outputTarget = renderer.getOutputRenderTarget();
    const activeTarget = renderer.getRenderTarget();
    const isOffscreen = managedOnScreen
      ? onScreenDepth === 0
      : (activeTarget !== null && activeTarget !== outputTarget);
    if (isOffscreen) {
      originalUpdateBefore(frame);
      forceDirty = true;
      stats.renders++;
      stats.offscreenRenders++;
      return;
    }

    let width: number;
    let height: number;
    let pixelRatio: number;
    if (outputTarget && outputTarget.isXRRenderTarget === true) {
      pixelRatio = 1;
      width = outputTarget.width;
      height = outputTarget.height;
    } else {
      pixelRatio = renderer.getPixelRatio();
      renderer.getSize(sizeScratch);
      width = sizeScratch.width;
      height = sizeScratch.height;
    }

    const camPos = camera.position;
    const dirty = !hasRendered
      || forceDirty
      || animatedGround
      || sceneVersion !== lastRenderedVersion
      || renderer !== lastRenderer
      || width !== lastWidth
      || height !== lastHeight
      || pixelRatio !== lastPixelRatio
      || camPos.x !== lastCamX
      || camPos.y !== lastCamY
      || camPos.z !== lastCamZ
      || camera.zoom !== lastCamZoom
      || camera.left !== lastCamLeft
      || camera.right !== lastCamRight
      || camera.top !== lastCamTop
      || camera.bottom !== lastCamBottom;

    if (!dirty) {
      stats.skips++;
      return;
    }

    originalUpdateBefore(frame);
    hasRendered = true;
    forceDirty = false;
    lastRenderedVersion = sceneVersion;
    lastRenderer = renderer;
    lastWidth = width;
    lastHeight = height;
    lastPixelRatio = pixelRatio;
    lastCamX = camPos.x;
    lastCamY = camPos.y;
    lastCamZ = camPos.z;
    lastCamZoom = camera.zoom;
    lastCamLeft = camera.left;
    lastCamRight = camera.right;
    lastCamTop = camera.top;
    lastCamBottom = camera.bottom;
    stats.renders++;
  };

  return {
    markDirty() {
      forceDirty = true;
    },
    setState(version: number, hasAnimatedGround = false) {
      sceneVersion = version;
      animatedGround = hasAnimatedGround;
    },
    beginOnScreenRender() {
      managedOnScreen = true;
      onScreenDepth++;
    },
    endOnScreenRender() {
      if (onScreenDepth > 0) onScreenDepth--;
    },
    stats,
    dispose() {
      targetPass.updateBefore = originalUpdateBefore;
    },
  };
}

/** Open-content player colours, used until the game palette is imported. */
export const PLAYER_COLORS: Record<number, number> = { 0: 0xffffff, 1: 0x1a6cff, 2: 0xe02b2b };

/**
 * What the game draws an obscured unit's contour in. The DAT names it directly
 * (`player_colours[i].unit_outline_color`), so nothing here is picked by eye.
 */
function outlineColorOf(assets: ContentAssets | undefined, owner: number): number | undefined {
  const color = assets?.playerColors?.players[String(owner)]?.outlineColor;
  return color ? (color[0] << 16) | (color[1] << 8) | color[2] : undefined;
}

/** The owner's colour as `#rrggbb`: the DAT's own minimap colour when imported. */
export function playerColorHex(assets: ContentAssets | undefined, owner: number): string | undefined {
  if (owner === 0) return undefined;
  const minimap = assets?.playerColors?.players[String(owner)]?.minimapColor;
  const color = minimap ? (minimap[0] << 16) | (minimap[1] << 8) | minimap[2] : PLAYER_COLORS[owner];
  return color === undefined ? undefined : `#${color.toString(16).padStart(6, '0')}`;
}

interface Piece {
  mesh: THREE.Mesh;
  /** A valid frozen frame whose page has not arrived yet. */
  pendingTexture?: string;
  /** Current nonempty frame's page; also retained by frozen fog views. */
  textureImage?: string;
  /**
   * Set on a piece drawn through a node material (player-colour ramp or BC4/PNG
   * shadow/damage mask): the sheet is bound to the shader as a node rather than
   * as `material.map`, so swapping animation atlases means swapping this node's texture.
   */
  mapNode?: { value: THREE.Texture };
  /** For mask pieces (`makeMaskPiece`): 1 when bound to a BC4 `RED_RGTC1_Format`
   * texture (coverage in `.r`), 0 for an RGBA PNG/DataTexture mask (coverage in `.a`). */
  useRedUniform?: { value: number };
  /** For dynamic main-pass unit shadows (`makeMaskPiece`): 1 applies AoE2's
   * sRGB-equivalent shadow attenuation curve directly on main layer 0; 0 uses
   * raw mask coverage (static `GROUND_SHADOW_LAYER` pass or building damage). */
  dynamicShadowUniform?: { value: number };
  /** Cached hex tint last applied to `material.color` to skip redundant writes. */
  lastTint?: number;
  /** True when this individual shadow piece renders dynamically on main layer 0
   * (e.g. an animated gate flag shadow on an otherwise static building) while
   * static structural shadows stay on `GROUND_SHADOW_LAYER` (#466). */
  dynamicShadow?: boolean;
}

export interface EntityView {
  group: THREE.Group;
  /** Who owned the entity when the view was built; a herdable changes hands. */
  owner: number;
  /** Player-colour mask drawn over the body. */
  color: Piece;
  /** The owner's colour for reporting; the ramp shades it per pixel. */
  playerColor?: string;
  /** Farms draw as a terrain patch instead of a sprite. */
  patch?: THREE.Mesh;
  patchSlot?: string;
  patchOrigin?: string;
  patchOriginX?: number;
  patchOriginY?: number;
  patchTerrainSignature?: string;
  patchTerrainHash?: number;
  patchTerrainWidth?: number;
  patchTerrainHeight?: number;
  patchTerrainBlends?: boolean;
  patchTint?: number;
  shadow: Piece;
  body: Piece;
  /** Contour drawn in the owner's colour while a building hides the unit. */
  outline: Piece;
  outlineColor?: number;
  /** Soot over a building, from the SLD damage layer, by hit points lost. */
  damage?: Piece;
  /** A fish's leap, drawn over its underwater school on the same clock: the
   * standing graphic is empty but for the frames the fish is in the air. */
  leap?: Piece;
  /** The fires a damaged building burns with, one piece per flame. */
  flames: Piece[];
  /** Which damage stage the flames are lit for, and since when: they fade in. */
  flameStage?: number;
  flameStageSince?: number;
  annexes: Piece[];
  /** Player-colour mask over each annex, in the same order. */
  annexColors: Piece[];
  /** Shadow under each annex, in the same order. */
  annexShadows?: Piece[];
  layerShadows?: Piece[];
  layerOutlines?: Piece[];
  layerDamage?: Piece[];
  garrisonFlags?: Piece[];
  garrisonColors?: Piece[];
  /** Secondary pose piece for smooth packed<->unpacked cross-fade when `animations.pack` is absent (#442). */
  packGhost?: { body: Piece; color: Piece };
  /** Active trebuchet pack/unpack stage (`0..2`), or undefined when not transitioning (#442). */
  packStage?: number;
  fallback: boolean;
  animationState?: string;
  animationStartedAt?: number;
  soundStateKey?: string;
  soundStartedAt?: number;
  soundPose?: SoundPose;
  /** The frame of that animation actually drawn this tick. Reported through
   * the debug protocol, so which variant a sprite chose — a wall's joint, a
   * carcass's stage of rot — is a field to read rather than a picture to
   * squint at. */
  frameIndex?: number;
  /** Legacy fallback for staged entities without the simulation's corpse clock. */
  diedAt?: number;
  /** Instantaneous world heading (radians); motion.displayFacing is the sprite turn. */
  facing: number;
  motion?: UnitMotion;
  /** Fixed launch correction for a shot viewed at release, never a live tether. */
  launch?: { shot: Projectile; dx: number; dy: number; point: Point };
  /** Authoritative shot trajectory passed from `renderShotPosition` to
   * `updateProjectileView` so attack-ground / dead-target / tree shots preserve
   * their true parabolic arc and heading (#463). */
  shotContext?: { id: number; origin: Point; aim: Point; sample: Point; isImpact: boolean };
  /** Last complete pose, distinct from an animation whose pages are pending. */
  poseAnimation?: string;
  /** Imported art key of the last complete committed pose (#463). */
  poseArtKey?: string;
  /** Post-release follow-through broken by locomotion/non-attack; never resume at a new tile. */
  swingBroken?: boolean;
  /** Last observed authoritative attackCooldown, so 1-tick releases reset swingBroken. */
  lastAttackCooldown?: number;
  /** Fast-path flag: true while any piece on this view awaits a cold texture page. */
  hasPendingTextures?: boolean;
  /** Residency/cache tracking so `refreshEntityTextures` returns in O(1) when settled. */
  textureRefreshAssets?: ContentAssets;
  textureRefreshResidency?: SpriteResidency;
  textureRefreshEvictions?: number;
  textureRefreshAt?: number;
  textureRefreshCount?: number;
  /** Monotonic version incremented whenever any GROUND_SHADOW_LAYER piece
   * (`shadow`, `annexShadows`, `layerShadows`, `patch`) changes visual state. */
  shadowVersion?: number;
  /** Last `shadowVersion` observed by the scene's ground-shadow dirty gate. */
  syncedShadowVersion?: number;
  /** Hysteresis latch for occlusion contour visibility so frame-to-frame
   * animation bbox jitter near HIDDEN_FRACTION does not strobe contours (#445). */
  occluded?: boolean;
  /** Highest non-flame sprite piece offset (+0.25 margin) drawn on this view at
   * its depth, recorded directly from `updateEntityView`'s actual piece orders
   * so `updateOcclusion` stays in lockstep with both `annexes` and
   * `animationLayers` buildings (#463). */
  occluderTopPiece?: number;
  /** Last `group.visible` observed by the scene's ground-shadow dirty gate. */
  syncedGroupVisible?: boolean;
  /** True for pooled projectile views (`createProjectileView`). */
  isProjectile?: boolean;
  /** False when this view casts no ground shadow (e.g. projectiles). */
  hasShadow?: boolean;
  /** True for mobile unit views whose shadows render dynamically on main layer 0
   * above the cached static ground-shadow resolve quad so moving/animating units
   * never invalidate `GROUND_SHADOW_LAYER` (#455). */
  dynamicShadow?: boolean;
}

/**
 * Screen pixels per tile of height. Calibrated against the DAT's own launch
 * offsets: the archer's 1.5 puts its shot at 36px, exactly its sprite hotspot
 * height, and the watch tower's 5 lands two thirds up its 184px tower.
 */
const HEIGHT_PIXELS = TILE_H / 2;

/** Three r180's cached sampler template retains its first texture; disposing
 * that page clears the template even after materials have moved to another
 * page. A new render object can then clone a null sampler (#172). Scope the
 * builder cache to the actual page lifetime, including reload generations.
 * Compiled shader code can still be shared; pixel/shader math is unchanged. */
function scopePageBindings(material: THREE.Material, current: () => THREE.Texture | null): void {
  const baseKey = material.customProgramCacheKey.bind(material);
  material.customProgramCacheKey = () => `${baseKey()}:sprite-page:${current()?.uuid ?? 'none'}`;
}

const material = () => {
  const result = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, depthTest: false });
  scopePageBindings(result, () => result.map);
  return result;
};

function syncMeshMatrix(object: THREE.Object3D): void {
  object.updateMatrix();
  object.matrixWorld.copy(object.matrix);
}

function setViewMatricesFrozen(view: EntityView, frozen: boolean): void {
  const auto = !frozen;
  if (frozen) syncMeshMatrix(view.group);
  view.group.matrixAutoUpdate = auto;
  view.group.matrixWorldAutoUpdate = auto;
  const children = view.group.children;
  for (let i = 0, len = children.length; i < len; i++) {
    const child = children[i];
    if (frozen) syncMeshMatrix(child);
    child.matrixAutoUpdate = auto;
    child.matrixWorldAutoUpdate = auto;
  }
}

export function makePiece(): Piece {
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material());
  mesh.visible = false;
  return { mesh };
}

/**
 * A 1x1 stand-in so the shader has a bound texture before the first frame is
 * applied. Nothing is drawn until `applyFrame` swaps in a real atlas.
 */
const placeholderTexture = (): THREE.DataTexture => {
  const texture = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1);
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
};

function samplerDiffers(a: THREE.Texture | null | undefined, b: THREE.Texture): boolean {
  if (!a) return true;
  return a.magFilter !== b.magFilter
    || a.minFilter !== b.minFilter
    || a.wrapS !== b.wrapS
    || a.wrapT !== b.wrapT
    || (a as { wrapR?: unknown }).wrapR !== (b as { wrapR?: unknown }).wrapR
    || a.mapping !== b.mapping
    || a.format !== b.format
    || a.type !== b.type
    || a.generateMipmaps !== b.generateMipmaps
    || a.colorSpace !== b.colorSpace
    || a.anisotropy !== b.anisotropy
    || a.flipY !== b.flipY;
}

/**
 * The player-colour piece, drawn through the owner's imported palette ramp.
 *
 * AoE2 does not tint the cloth a flat colour: the main graphics layer paints it
 * in greys and the game palette turns each grey into one of the player's eight
 * shades. The importer packs that grey into the sheet's RGB and the mask's
 * coverage into its alpha, so one texture read gives both the ramp index and
 * how much of the pixel it covers.
 *
 * `material.color` still multiplies the result, which is what keeps the
 * placement preview's legality tint working on this piece like on every other.
 */
function makeRampPiece(ramp: THREE.Texture): Piece {
  const sheet = textureNode(placeholderTexture());
  // The ramp holds one texel per grey the sheet can carry, so the shade is the
  // lookup; the scale lands byte 0 and byte 255 on their own texel centres.
  const steps = ramp.image.width as number;
  const u = sheet.r.mul((steps - 1) / steps).add(0.5 / steps);
  const nodeMaterial = new THREE.MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: false,
  });
  nodeMaterial.colorNode = textureNode(ramp).sample(vec2(u, 0.5)).rgb.mul(materialColor);
  nodeMaterial.opacityNode = sheet.a.mul(materialOpacity);
  scopePageBindings(nodeMaterial, () => sheet.value);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), nodeMaterial);
  mesh.visible = false;
  return { mesh, mapNode: sheet };
}

/**
 * Shadow and building-damage mask piece. Reads coverage from `.r` when bound to
 * a GPU-compressed BC4 (`RED_RGTC1_Format`) texture and from `.a` when bound to
 * a PNG/DataTexture RGBA mask, while keeping one stable `MeshBasicNodeMaterial`
 * so `buildingShadowPass` CustomBlending configuration is never lost on reload.
 */
function makeMaskPiece(): Piece {
  const sheet = textureNode(placeholderTexture());
  const useRed = uniform(0);
  const dynamicShadow = uniform(0);
  const nodeMaterial = new THREE.MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: false,
  });
  const coverage = mix(sheet.a, sheet.r, useRed).mul(materialOpacity);
  // Matches `buildingShadowPass`'s `CombineTerrainSpriteSMP_ps` ceiling
  // (`clamp(c, 0, 0.375) * 2` applied in sRGB space -> `1 - (1 - a)^2.2` in
  // linear framebuffer space) when drawn dynamically on main layer 0 (#455).
  const attenuation = coverage.clamp(0, 0.375).mul(2);
  const dynamicAlpha = attenuation.oneMinus().pow(2.2).oneMinus();
  nodeMaterial.colorNode = materialColor;
  nodeMaterial.opacityNode = mix(coverage, dynamicAlpha, dynamicShadow);
  scopePageBindings(nodeMaterial, () => sheet.value);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), nodeMaterial);
  mesh.visible = false;
  return { mesh, mapNode: sheet, useRedUniform: useRed, dynamicShadowUniform: dynamicShadow };
}

export function createEntityView(assets: ContentAssets | undefined, entity: Entity): EntityView {
  const group = new THREE.Group();
  // Added first so it draws under the body; renderOrder keeps it under every
  // other entity's body too, so a unit never stands inside its neighbour's
  // shadow.
  const shadow = makeMaskPiece();
  group.add(shadow.mesh);
  const body = makePiece();
  group.add(body.mesh);
  const ramp = assets?.playerRamps.get(entity.owner);
  const color = ramp ? makeRampPiece(ramp) : makePiece();
  group.add(color.mesh);
  const outline = makePiece();
  group.add(outline.mesh);
  const annexes: Piece[] = [];
  const annexColors: Piece[] = [];
  const baseKey = isGateKind(entity.kind) ? gateArtKey(entity) : entityKey(entity);
  const imported = assets?.entities[profileArtKey(assets, entity.owner, baseKey)]
    ?? assets?.entities[profileArtKey(assets, entity.owner, entityKey(entity))];
  let leap: Piece | undefined;
  if (imported?.atlases['leap']) {
    leap = makePiece();
    group.add(leap.mesh);
  }
  const annexShadows: Piece[] = [];
  if (imported?.annexes || imported?.animationLayers) {
    const count = (imported.annexes?.length ?? 0) + Math.max(0,
      ...Object.values(imported.animationLayers ?? {}).map(layers => layers.length - 1));
    for (let i = 0; i < count; i++) {
      const piece = makePiece();
      annexes.push(piece);
      group.add(piece.mesh);
      // The town center's own art carries no player-colour layer at all: its
      // colour lives entirely in the annex pieces, so each needs the same
      // treatment as a body.
      const annexColor = ramp ? makeRampPiece(ramp) : makePiece();
      annexColors.push(annexColor);
      group.add(annexColor.mesh);
      // Each annex may have its own shadow layer.
      const annexShadow = makeMaskPiece();
      annexShadows.push(annexShadow);
      group.add(annexShadow.mesh);
    }
  }
  let hasAnimatedIdleShadow = false;
  if (imported) {
    for (const [animName, anim] of Object.entries(imported.animations)) {
      const isBaseIdle = animName === 'idle' || /^idle-(feudal|castle|imperial)$/.test(animName);
      if (isBaseIdle && anim.frames > 1 && anim.frameSeconds > 0
        && imported.atlases[`${animName}-shadow`]) {
        hasAnimatedIdleShadow = true;
        break;
      }
    }
  }
  const view: EntityView = {
    group, owner: entity.owner, shadow, body, color, outline, annexes, annexColors,
    annexShadows: annexShadows.length > 0 ? annexShadows : undefined, leap, fallback: !imported,
    flames: [],
    facing: entity.owner === 2 ? Math.PI : 0,
    playerColor: playerColorHex(assets, entity.owner),
    outlineColor: outlineColorOf(assets, entity.owner),
    dynamicShadow: isUnit(entity.kind) || hasAnimatedIdleShadow,
  };
  if (imported && isBuilding(entity.kind)) {
    view.damage = makeMaskPiece();
    group.add(view.damage.mesh);
  }
  if (entity.kind === 'farm') {
    view.fallback = false;
    return view;
  }
  if (!imported) buildFallback(view, entity);
  return view;
}

function buildFallback(view: EntityView, entity: Entity): void {
  const mesh = view.body.mesh;
  mesh.visible = true;
  const color = entity.kind === 'resource'
    ? entity.resourceKind === 'wood' ? 0x2c6b36 : entity.resourceKind === 'gold' ? 0xd9b23f : 0xc4506e
    : PLAYER_COLORS[entity.owner];
  (mesh.material as THREE.MeshBasicMaterial).color.set(color);
  const size = entity.radius * 2 * 48;
  mesh.scale.set(Math.max(18, size), Math.max(18, size * (entity.kind === 'resource' ? 0.5 : 1)), 1);
}

/**
 * The imported entity this one draws and speaks with: its own key, or the
 * skin's counterpart when the entity's roll says so (issue #50 -- half the
 * villagers are female). The odds are stated on the base kind; `key` may be
 * a task variant of it.
 */
export function artKey(
  assets: ContentAssets | undefined, entity: Entity, key: string, salt = 0,
): string {
  const civ = assets?.civilizationForOwner?.(entity.owner);
  const families = civ && assets?.civilizationSkins?.[civ];
  const skin = skinnedKey(families || assets?.skins, entity, entityKey(entity), key, salt);
  return profileArtKey(assets, entity.owner, skin);
}

export function profileArtKey(assets: ContentAssets | undefined, owner: number, key: string): string {
  const civ = assets?.civilizationForOwner?.(owner);
  const qualified = `civilizations/${civ}/${key}`;
  return civ && assets?.entities[qualified] ? qualified : key;
}

export function entityKey(entity: { readonly kind: Entity['kind']; readonly resourceKind?: Entity['resourceKind']; readonly node?: Entity['node'] }): string {
  if (entity.kind === 'resource') {
    if (isFishKind(entity.node)) return entity.node;
    if (entity.resourceKind === 'food') return 'berries';
    if (entity.resourceKind === 'gold') return 'gold';
    if (entity.resourceKind === 'stone') return 'stone';
    return 'tree-oak';
  }
  return entity.kind;
}

/**
 * The portrait index for an entity's current task and skin (issue #407).
 *
 * A female villager wears her own face in the selection panel and group grid
 * (`villager-female` 16, and her task counterparts `villager-female-builder`
 * 329, `-forager`/`-farmer`/`-fisher`/`-hunter`/`-shepherd` 331, `-goldminer`
 * 333, `-stonemason` 335, `-lumberjack` 338), matching the sprite and voice
 * `artKey` already chooses for her. Falls back to the skinned base unit when a
 * task variant has no icon of its own.
 */
export function portraitIconId(
  assets: ContentAssets | undefined, state: ReadonlyGameState, entity: Entity,
): number | undefined {
  if (!assets || entity.kind === 'resource') return undefined;
  const salt = state.matchSeed ?? 0;
  const variant = artKey(assets, entity, chooseAnimation(state, entity).key, salt);
  return assets.entities[variant]?.iconId
    ?? assets.entities[artKey(assets, entity, entityKey(entity), salt)]?.iconId;
}

/**
 * How far through its rot a carcass should look, from the food left on it.
 *
 * The DAT's decay graphic is thirty frames at a second each — a half-minute
 * dissolve, measured from a whole body at frame 0 down to 7% of its pixels at
 * frame 29. AoE2 spends that half minute because its carcasses rot on a clock
 * and lose the food with it. Ours keep every last unit of food until somebody
 * eats it, so running the art on its own clock reached the last frame while a
 * boar still held three hundred food, and a carcass nobody had touched looked
 * like a stain a player would never think to click.
 *
 * Spending the thirty stages across the food instead keeps both true: the
 * corpse lasts exactly as long as it is worth something, and how eaten it looks
 * is how eaten it is. Returns undefined for anything the food does not drive —
 * a soldier's corpse still rots on the clock.
 */
export function decayFraction(state: ReadonlyGameState, entity: Entity): number | undefined {
  if (!entity.dead || !isAnimal(entity.kind, rulesForPlayer(state, entity.owner))) return undefined;
  const total = rulesForPlayer(state, entity.owner).units[entity.kind].foodAmount ?? 0;
  if (total <= 0) return undefined;
  const left = Math.max(0, Math.min(total, entity.amount ?? 0));
  return 1 - left / total;
}

/**
 * Whether a tree has been cut into. The DAT models a tree as the standing
 * trunk plus a `dying` graphic that is the felled trunk lying on the ground,
 * not a corpse: AoE2 shows it from the first chop and leaves it there while the
 * wood lasts, so the state is read from what the node has left.
 */
export function treeIsFelled(state: ReadonlyGameState, entity: Entity): boolean {
  return entity.kind === 'resource' && entity.resourceKind === 'wood'
    && (entity.amount ?? 0) < state.rules.nodes.tree.amount;
}

/**
 * Which frame of the palisade's base graphic a segment draws.
 *
 * The DAT gives the palisade one base graphic with five deltas and AoE2 picks
 * between them by what the segment is joined to. The deltas carry no labels,
 * so which is which is a measurement: each candidate is composited into the
 * arrangement it would have to serve, and the one that joins without a seam is
 * that arrangement's frame (see docs/lessons.md).
 *
 * Frame 0 tiles seamlessly along +x and frame 1 along +y (measured under the
 * mirrored projection as the reverse, and swapped with it); frame 4 is the
 * lone stake bundle. Frame 2 -- a boxed post with a horizontal brace -- is what
 * fills a corner, a T and a cross: dropped into a right-angle or a four-way it
 * closes every arm, where frame 3 leaves the outer angle open and reads as a
 * low straight section, which is what made corners look like runs (issue #15).
 * What frame 3 is for has not been identified; nothing draws it.
 */
export const WALL_RUN_X = 0;
export const WALL_RUN_Y = 1;
export const WALL_JOINT = 2;
export const WALL_POST = 4;

export function wallShape(state: ReadonlyGameState, entity: Entity): number {
  const candidates = typeof state.width === 'number' && typeof state.height === 'number'
    ? getSpatialEntities(state).nonResRefs
    : state.entities;
  const ex = entity.position.x;
  const ey = entity.position.y;
  const owner = entity.owner;
  const id = entity.id;
  if (entity.kind === 'stone-wall' || entity.kind === 'fortified-wall') {
    // Owned frames: x, y, post, screen-horizontal/vertical diagonal. Unlike
    // palisades, 4 is not a post (tools/probes/building_wall_art.py).
    let mask = 0;
    let firstFrame = WALL_JOINT;
    let count = 0;
    for (let i = 0, len = candidates.length; i < len; i++) {
      const other = candidates[i];
      if (other.dead || other.id === id || other.owner !== owner || !isWallLineKind(other.kind)) continue;
      const rx = other.footprint?.x ?? other.radius;
      const ry = other.footprint?.y ?? other.radius;
      const ox = other.position.x;
      const oy = other.position.y;
      if ((mask & 1) === 0 && (
        (Math.abs(ox - (ex + 1)) < rx && Math.abs(oy - ey) < ry)
        || (Math.abs(ox - (ex - 1)) < rx && Math.abs(oy - ey) < ry)
      )) { mask |= 1; firstFrame = 0; count++; if (count > 1) return WALL_JOINT; }
      if ((mask & 2) === 0 && (
        (Math.abs(ox - ex) < rx && Math.abs(oy - (ey + 1)) < ry)
        || (Math.abs(ox - ex) < rx && Math.abs(oy - (ey - 1)) < ry)
      )) { mask |= 2; firstFrame = 1; count++; if (count > 1) return WALL_JOINT; }
      if ((mask & 4) === 0 && (
        (Math.abs(ox - (ex + 1)) < rx && Math.abs(oy - (ey - 1)) < ry)
        || (Math.abs(ox - (ex - 1)) < rx && Math.abs(oy - (ey + 1)) < ry)
      )) { mask |= 4; firstFrame = 3; count++; if (count > 1) return WALL_JOINT; }
      if ((mask & 8) === 0 && (
        (Math.abs(ox - (ex + 1)) < rx && Math.abs(oy - (ey + 1)) < ry)
        || (Math.abs(ox - (ex - 1)) < rx && Math.abs(oy - (ey - 1)) < ry)
      )) { mask |= 8; firstFrame = 4; count++; if (count > 1) return WALL_JOINT; }
    }
    return count === 1 ? firstFrame : WALL_JOINT;
  }
  let alongX = false;
  let alongY = false;
  for (let i = 0, len = candidates.length; i < len; i++) {
    const other = candidates[i];
    if (other.dead || other.owner !== owner || !isWallLineKind(other.kind)) continue;
    const rx = other.footprint?.x ?? other.radius;
    const ry = other.footprint?.y ?? other.radius;
    const ox = other.position.x;
    const oy = other.position.y;
    if (!alongX && (
      (Math.abs(ox - (ex + 1)) < rx && Math.abs(oy - ey) < ry)
      || (Math.abs(ox - (ex - 1)) < rx && Math.abs(oy - ey) < ry)
    )) alongX = true;
    if (!alongY && (
      (Math.abs(ox - ex) < rx && Math.abs(oy - (ey + 1)) < ry)
      || (Math.abs(ox - ex) < rx && Math.abs(oy - (ey - 1)) < ry)
    )) alongY = true;
    if (alongX && alongY) return WALL_JOINT;
  }
  if (alongX) return WALL_RUN_X;
  if (alongY) return WALL_RUN_Y;
  return WALL_POST;
}

/**
 * A gate is two DAT units, one turned: unit 789 obstructs 2x1 along x and
 * draws `..._ne_closed`, whose stakes run down-left on screen, which is
 * where +x runs; unit 793 is the reverse. While the projection was the
 * mirror of AoE2's (until 2026-09-19) the box and the picture had to come
 * from different units, and conflating them left every gate lying across
 * the wall it was built into (issue #15). With the handedness AoE2's own,
 * one unit answers both questions.
 */

/** The unit whose obstruction box matches this gate: for the selection marker. */
export const gateBoxKey = (entity: Entity): string =>
  (entity.footprint?.y ?? 0) > (entity.footprint?.x ?? 0) ? `${entity.kind}-y` : entity.kind;

/** The unit whose art lies along this gate's run on screen: the same one. */
export const gateArtKey = gateBoxKey;

/**
 * Ages in the order the DAT's own upgrade technologies grant them, so index 1
 * is the Feudal Age. Ageing up in AoE2 replaces the building with the next
 * age's unit -- the barracks becomes "Barracks Age2", the town center grows
 * its Feudal roof -- so what a building draws is a question about its owner's
 * age (issue #13).
 */
const AGE_NAMES = ['dark', 'feudal', 'castle', 'imperial'] as const;

/**
 * The animation name for the age this building's owner has reached: `idle`
 * in the Dark Age, `idle-feudal` after. The same rule names the collapse and
 * the rubble, because the variant unit an age upgrades a building into has
 * its own `dying_graphic` and its own rubble unit (issue #61).
 */
export function ageIdle(state: ReadonlyGameState, entity: Entity, base = 'idle'): string {
  const age = entity.owner === 0 ? 0 : state.players[entity.owner]?.age ?? 0;
  const index = Math.max(0, Math.min(age, AGE_NAMES.length - 1));
  return index === 0 ? base : `${base}-${AGE_NAMES[index]}`;
}

/**
 * The names to try for an age-varying animation, newest first, ending at the
 * plain base. Not every building changes in every age -- a market first
 * exists in the Feudal Age and is restyled only in the Castle -- so a Feudal
 * market has to fall back to its base art rather than to nothing, and a
 * Castle-age one that had a Feudal variant must not skip past it to the base.
 */
export function ageChain(state: ReadonlyGameState, entity: Entity, base = 'idle'): string[] {
  const age = entity.owner === 0 ? 0 : state.players[entity.owner]?.age ?? 0;
  const names: string[] = [];
  for (let index = Math.min(age, AGE_NAMES.length - 1); index > 0; index--) {
    names.push(`${base}-${AGE_NAMES[index]}`);
  }
  names.push(base);
  return names;
}

/** The suffix an age-varying name carries, so a miss can walk the chain. */
const AGED_NAME = /^(.+)-(feudal|castle|imperial)$/;

/**
 * Whether a graphic's frames are alternative versions of one object rather
 * than a sequence. The DAT answers it rather than a name does: a graphic given
 * no frame duration never advances, so more than one frame can only mean
 * alternatives. A house is the only building with them -- three in each age --
 * and keying this on the literal name `idle` was issue #20: a Feudal house
 * draws `idle-feudal`, missed the rule, and went down the animation path,
 * where a zero frame time falls back to the 0.1s default and cycled all three
 * house models three times a second. A building never faces anywhere, so the
 * frame is the building's own and it keeps it for life.
 */
function isVariantArt(entity: Entity, animation: AnimationInfo): boolean {
  return isBuilding(entity.kind) && animation.frameSeconds === 0 && animation.frames > 1;
}

/**
 * Normalized progress `p in [0..1]` for an unpack or repack transition (#442).
 * Uses the simulation's own `unpacked.seconds * TICKS_PER_SECOND` duration so
 * unpacking progresses `0 -> 1` while `!entity.unpacked` and repacking
 * progresses `0 -> 1` while `entity.unpacked`.
 */
export function packingProgress(
  state: ReadonlyGameState,
  entity: Pick<Entity, 'kind' | 'owner' | 'dead' | 'unpacked' | 'packingTicks' | 'convertedRules'>,
): { progress: number; unpacking: boolean } | undefined {
  if (entity.dead || entity.packingTicks === undefined || entity.packingTicks <= 0 || !isUnit(entity.kind)) {
    return undefined;
  }
  const setupSeconds = unitRulesForEntity(state, entity as Entity).unpacked?.seconds;
  const safeSeconds = Number.isFinite(setupSeconds) && setupSeconds! > 0 ? setupSeconds! : TICK_SECONDS;
  const totalTicks = Math.max(1, Math.round(safeSeconds * TICKS_PER_SECOND));
  const remaining = Math.max(0, entity.packingTicks);
  const progress = Math.max(0, Math.min(1, 1 - remaining / totalTicks));
  return { progress, unpacking: !entity.unpacked };
}

/**
 * Maps packing progress `p in [0..1]` onto the `u_sie_construction_trebuchet`
 * stage frames (#442): unpacking steps `0 -> 1 -> 2` across `p = 0..1`, and
 * repacking steps `2 -> 1 -> 0` across `p = 0..1`.
 */
export function packingFrameInDirection(progress: number, unpacking: boolean, framesPerDirection: number): number {
  const count = Math.max(1, Math.floor(framesPerDirection));
  const clamped = Number.isFinite(progress) ? Math.max(0, Math.min(1, progress)) : 0;
  const stage = Math.min(count - 1, Math.floor(clamped * count));
  return unpacking ? stage : (count - 1) - stage;
}

/** Choose the imported sprite source (entity variant) and animation name. */
export function chooseAnimation(state: ReadonlyGameState, entity: Entity, traveling = false): { key: string; name: string } {
  if (entity.dead && entity.deathReplacement) return { key: entity.deathReplacement.art, name: 'death' };
  const kind = entity.kind;
  if (kind === 'monk' && entity.relics?.length && !entity.dead) {
    return { key: 'monk-relic', name: traveling || entity.activity === 'moving' ? 'walk' : 'idle' };
  }
  if (kind === 'resource') {
    const felled = entity.dead || treeIsFelled(state, entity);
    return { key: entityKey(entity), name: felled ? 'death' : 'idle' };
  }
  if (isBuilding(kind)) {
    // A gate is two units in the DAT, one per axis, each with a closed leaf and
    // an open one; which of the four to draw is the footprint and who is near.
    const key = isGateKind(kind) ? gateArtKey(entity) : kind;
    if (entity.dead) return { key, name: ageIdle(state, entity, 'death') };
    if (entity.buildProgress !== undefined) return { key, name: 'construction' };
    if (isGateKind(kind) && entity.gateState === 'open') return { key, name: 'open' };
    return { key, name: ageIdle(state, entity) };
  }
  if (kind !== 'villager') {
    // A siege engine that is set up is its own DAT unit and its own art: the
    // trebuchet packed is 331 and unpacked is 42 (issue #28). While packing or
    // unpacking, both share the 3-stage construction graphic (`pack`, #442).
    if (!entity.dead && entity.packingTicks !== undefined && entity.packingTicks > 0) {
      return { key: entity.unpacked ? `${kind}-unpacked` : kind, name: 'pack' };
    }
    if (entity.unpacked) {
      const key = `${kind}-unpacked`;
      if (entity.dead) return { key, name: 'death' };
      if (entity.activity === 'attacking') return { key, name: 'attack' };
      return { key, name: 'idle' };
    }
    if (entity.dead) return { key: kind, name: 'death' };
    if (traveling) return { key: kind, name: entity.carrying && kind === 'trade-cart' ? 'carry' : 'walk' };
    if (entity.activity === 'attacking') return { key: kind, name: entity.attackWeapon === 'alternate' ? 'attack-special'
      : entity.attackAnimation === 1 && unitRulesForEntity(state, entity).secondAttackReleaseSeconds !== undefined ? 'attack-2' : 'attack' };
    if (kind === 'monk' && (entity.activity === 'healing' || entity.activity === 'converting')) {
      return { key: kind, name: 'attack' };
    }
    // A fishing ship at work casts its net (the gather task's own graphic);
    // laden, it is the same boat, as the DAT gives it no carrying art.
    if (kind === 'fishing-ship' && (entity.activity === 'gathering' || entity.activity === 'building')) return { key: kind, name: 'work' };
    // A laden trade cart has its own art: the DAT gives the trade task a
    // carrying graphic, which is the full cart on the road.
    if (entity.carrying && kind === 'trade-cart') return { key: kind, name: 'carry' };
    if (entity.activity === 'moving' || entity.activity === 'carrying') return { key: kind, name: 'walk' };
    return { key: kind, name: 'idle' };
  }
  // Villager task variants follow the DAT task units.
  let variant = 'villager';
  // The repairer is the DAT's own task unit (156) and draws the builder's art.
  if (entity.order.kind === 'build' || entity.order.kind === 'repair') variant = 'villager-builder';
  else if (huntingTarget(state, entity)) variant = 'villager-hunter';
  else if (entity.order.kind === 'gather' || (entity.carrying && entity.order.kind !== 'attack')) {
    // Working an animal is not foraging, and the DAT splits it in two: the
    // shepherd's crook (unit 592, task class 58) is for a herdable standing
    // still, the hunter's bow (122) for game that has to be brought down.
    const target = gatherTarget(state, entity);
    if (entity.carrying && entity.carrying.amount > 0 && entity.activity === 'carrying' && entity.carrying.task) {
      variant = `villager-${entity.carrying.task}`;
    } else {
      variant = animalVariant(state, target) ?? variant;
    }
    if (variant === 'villager') {
      // A farm is its own task unit too (259, task unit 50): the farmer's
      // scythe rather than the forager's basket (issue #71).
      const resource = entity.carrying?.kind ?? target?.resourceKind;
      // The fisherman (56) is the task unit for a fish worked from the bank.
      const node = entity.carrying?.node ?? target?.node;
      if (target?.kind === 'farm') variant = 'villager-farmer';
      else if (isFishKind(node)) variant = 'villager-fisher';
      // The load keeps the task that gathered it (`carrying.task`, set on
      // every gather tick). When the order no longer names a node -- a
      // corpse, a force-drop, a redirected walk -- that memory is the only
      // thing left saying which task unit the load belongs to: food from a
      // farm is not the forager's basket.
      else if (!target && entity.carrying?.task) variant = `villager-${entity.carrying.task}`;
      else if (resource === 'food') variant = 'villager-forager';
      else if (resource === 'wood') variant = 'villager-lumberjack';
      else if (resource === 'gold') variant = 'villager-goldminer';
      else if (resource === 'stone') variant = 'villager-stonemason';
    }
  }
  if (entity.dead) return { key: variant, name: 'death' };
  // In-field travel is explicitly 'moving' even with a partial harvest.
  // Keep a loaded walk consistent on frames between ticks, too.
  if (traveling || (state.attackMotionVersion && entity.activity === 'moving')) {
    const laden = entity.carrying && entity.order.kind !== 'attack'
      && !(variant === 'villager-farmer' && entity.activity === 'moving');
    return { key: variant, name: laden || entity.activity === 'carrying' ? 'carry' : 'walk' };
  }
  switch (entity.activity) {
    case 'gathering': return { key: variant, name: 'work' };
    // The build task carries two graphics: `proceeding` is the hammer, and
    // `working` is the farmer's seed-sowing, which is what a farm going up
    // gets (issue #71).
    case 'building': return { key: variant, name: buildTarget(state, entity)?.kind === 'farm' ? 'work-farm' : 'work' };
    case 'repairing': return { key: variant, name: 'work' };
    case 'carrying': return { key: variant, name: 'carry' };
    // A villager shooting at game draws the bow it is actually using; against
    // anything that can hit back it swings the tool in its hands.
    case 'attacking': return { key: huntingTarget(state, entity) ? 'villager-hunter' : 'villager', name: 'attack' };
    case 'moving': return { key: variant, name: 'walk' };
    default: return { key: variant, name: 'idle' };
  }
}

interface EntityLookupCache {
  nonResRef: readonly DeepReadonly<Entity>[] | undefined;
  nonResLen: number;
  nonResFirst: DeepReadonly<Entity> | undefined;
  nonResLast: DeepReadonly<Entity> | undefined;
  nonResById: Map<number, DeepReadonly<Entity>>;
  resLen: number;
  resFirst: DeepReadonly<Entity> | undefined;
  resLast: DeepReadonly<Entity> | undefined;
  resById: Map<number, DeepReadonly<Entity>>;
}
const stateEntityLookup = new WeakMap<ReadonlyGameState, EntityLookupCache>();

function findStateEntityById(state: ReadonlyGameState, targetId: number): DeepReadonly<Entity> | undefined {
  const entities = state.entities;
  const len = entities.length;
  if (len <= 64) {
    for (let i = 0; i < len; i++) {
      if (entities[i].id === targetId) return entities[i];
    }
    return undefined;
  }
  const spatial = scannerSpatialIndex(state);
  const nonRes = spatial.nonResRefs;
  const res = spatial.resRefs;
  const nonResLen = nonRes.length;
  const resLen = res.length;
  const nonResFirst = nonRes[0];
  const nonResLast = nonRes[nonResLen - 1];
  const resFirst = res[0];
  const resLast = res[resLen - 1];

  let cached = stateEntityLookup.get(state);
  if (!cached) {
    cached = {
      nonResRef: undefined,
      nonResLen: -1,
      nonResFirst: undefined,
      nonResLast: undefined,
      nonResById: new Map(),
      resLen: -1,
      resFirst: undefined,
      resLast: undefined,
      resById: new Map(),
    };
    stateEntityLookup.set(state, cached);
  }
  if (cached.nonResRef !== nonRes || cached.nonResLen !== nonResLen
    || cached.nonResFirst !== nonResFirst || cached.nonResLast !== nonResLast) {
    cached.nonResRef = nonRes;
    cached.nonResLen = nonResLen;
    cached.nonResFirst = nonResFirst;
    cached.nonResLast = nonResLast;
    const map = cached.nonResById;
    map.clear();
    for (let i = 0; i < nonResLen; i++) {
      const e = nonRes[i];
      if (!map.has(e.id)) map.set(e.id, e);
    }
  }
  const nonResHit = cached.nonResById.get(targetId);
  if (nonResHit !== undefined) return nonResHit;

  if (cached.resLen !== resLen || cached.resFirst !== resFirst || cached.resLast !== resLast) {
    cached.resLen = resLen;
    cached.resFirst = resFirst;
    cached.resLast = resLast;
    const map = cached.resById;
    map.clear();
    for (let i = 0; i < resLen; i++) {
      const e = res[i];
      if (!map.has(e.id)) map.set(e.id, e);
    }
  }
  return cached.resById.get(targetId);
}

/** The villager variant an animal task calls for, or undefined for anything else. */
function animalVariant(state: ReadonlyGameState, target: DeepReadonly<Entity> | undefined): string | undefined {
  if (!target || !isAnimal(target.kind, rulesForPlayer(state, target.owner))) return undefined;
  // A herdable is walked home and milked where it stands; everything else on
  // four legs is hunted. The rules already draw that line for gathering.
  return rulesForPlayer(state, target.owner).units[target.kind].herdRange !== undefined
    ? 'villager-shepherd'
    : 'villager-hunter';
}

/** Whether what this unit is attacking is game rather than an enemy. */
function huntingTarget(state: ReadonlyGameState, entity: Entity): boolean {
  const order = entity.order;
  if (order.kind !== 'attack') return false;
  const target = findStateEntityById(state, order.targetId);
  return !!target && isAnimal(target.kind, rulesForPlayer(state, target.owner));
}

function gatherTarget(state: ReadonlyGameState, entity: Entity): DeepReadonly<Entity> | undefined {
  if (entity.order.kind !== 'gather') return undefined;
  return findStateEntityById(state, entity.order.targetId);
}

function buildTarget(state: ReadonlyGameState, entity: Entity): DeepReadonly<Entity> | undefined {
  if (entity.order.kind !== 'build') return undefined;
  return findStateEntityById(state, entity.order.targetId);
}

export function gatherTargetResource(state: ReadonlyGameState, entity: Entity) {
  return gatherTarget(state, entity)?.resourceKind;
}

function bindTexture(piece: Piece, texture: THREE.Texture): boolean {
  const material = piece.mesh.material as THREE.MeshBasicMaterial;
  if (piece.mapNode) {
    const prev = piece.mapNode.value;
    const nextRed = texture.format === THREE.RED_RGTC1_Format ? 1 : 0;
    if (prev !== texture || (piece.useRedUniform && piece.useRedUniform.value !== nextRed)) {
      piece.mapNode.value = texture;
      if (piece.useRedUniform) piece.useRedUniform.value = nextRed;
      // Avoid material.needsUpdate on compatible atlas/page swaps so WebGPU
      // updates NodeSampledTexture bindings in place without disposing the
      // RenderObject or rebuilding the TSL node graph (#455).
      if (samplerDiffers(prev, texture)) material.needsUpdate = true;
      return true;
    }
    return false;
  }
  const prev = material.map;
  if (prev !== texture) {
    material.map = texture;
    if (samplerDiffers(prev, texture)) material.needsUpdate = true;
    return true;
  }
  return false;
}

function configureShadow(piece: Piece, assets: ContentAssets): boolean {
  const material = piece.mesh.material as THREE.MeshBasicMaterial;
  // The SLD mask already contains soft coverage. The old extra 0.55 multiplier
  // weakened it again; use the owned Default profile until biome grading lands.
  const opacity = assets.shadows?.strength ?? 1;
  const color = assets.shadows?.color ?? DEFAULT_SHADOW_COLOR;
  const r = color[0], g = color[1], b = color[2];
  let changed = false;
  if (material.opacity !== opacity) {
    material.opacity = opacity;
    changed = true;
  }
  if (material.color.r !== r || material.color.g !== g || material.color.b !== b) {
    material.color.setRGB(r, g, b);
    piece.lastTint = undefined;
    changed = true;
  }
  return changed;
}

function bumpShadowVersion(view: EntityView): void {
  view.shadowVersion = (view.shadowVersion ?? 0) + 1;
}

function refreshPieceTexture(
  piece: Piece | undefined,
  assets: ContentAssets,
  contour: boolean,
  onVisualChange?: (piece: Piece) => void,
): boolean {
  if (!piece) return false;
  if (!piece.mesh.visible && !piece.pendingTexture && !contour) return false;
  const image = piece.textureImage ?? piece.pendingTexture;
  if (!image) return false;
  const texture = spriteTexture(assets, image);
  if (!texture) {
    const wasVisible = piece.mesh.visible;
    piece.pendingTexture = image;
    piece.mesh.visible = false;
    if (wasVisible) onVisualChange?.(piece);
    return true;
  }
  const pending = !!piece.pendingTexture;
  const rebound = bindTexture(piece, texture);
  piece.pendingTexture = undefined;
  // Contour visibility belongs to updateOcclusion, not to a texture load.
  if (pending && !contour) {
    piece.mesh.visible = true;
    onVisualChange?.(piece);
  } else if (rebound && piece.mesh.visible) {
    onVisualChange?.(piece);
  }
  return false;
}

function refreshPieceList(
  pieces: readonly Piece[] | undefined,
  assets: ContentAssets,
  contour = false,
  onVisualChange?: (piece: Piece) => void,
): boolean {
  if (!pieces || pieces.length === 0) return false;
  let hasPending = false;
  for (let i = 0; i < pieces.length; i++) {
    if (refreshPieceTexture(pieces[i], assets, contour, onVisualChange)) hasPending = true;
  }
  return hasPending;
}

function listHasPending(pieces: readonly Piece[] | undefined): boolean {
  if (!pieces || pieces.length === 0) return false;
  for (let i = 0; i < pieces.length; i++) {
    if (pieces[i].pendingTexture) return true;
  }
  return false;
}

function hasAnyPendingTexture(view: EntityView): boolean {
  return !!(
    view.body.pendingTexture
    || view.shadow.pendingTexture
    || view.color.pendingTexture
    || view.outline.pendingTexture
    || view.damage?.pendingTexture
    || view.leap?.pendingTexture
    || view.packGhost?.body.pendingTexture
    || view.packGhost?.color.pendingTexture
    || listHasPending(view.annexes)
    || listHasPending(view.annexColors)
    || listHasPending(view.annexShadows)
    || listHasPending(view.layerShadows)
    || listHasPending(view.layerOutlines)
    || listHasPending(view.layerDamage)
    || listHasPending(view.garrisonFlags)
    || listHasPending(view.garrisonColors)
    || listHasPending(view.flames)
  );
}

function recordTextureRefresh(view: EntityView, assets: ContentAssets, hasPending: boolean): void {
  view.hasPendingTextures = hasPending;
  view.textureRefreshAssets = assets;
  const residency = assets.spriteResidency;
  view.textureRefreshResidency = residency;
  view.textureRefreshEvictions = residency ? residency.evictionCount : 0;
  view.textureRefreshAt = residency ? residency.currentTime() : 0;
  view.textureRefreshCount = assets.textures.size;
}

/** Finish loading a fog snapshot without re-reading live state, choosing a
 * newer age/animation, or advancing its clock. The pose was laid out when the
 * snapshot was made; only its texture binding is allowed to change here. */
export function refreshEntityTextures(view: EntityView, assets: ContentAssets | undefined): void {
  if (!assets) return;
  const residency = assets.spriteResidency;
  if (view.hasPendingTextures === false && view.textureRefreshAssets === assets) {
    if (residency) {
      if (view.textureRefreshResidency === residency
        && view.textureRefreshEvictions === residency.evictionCount) {
        const elapsed = residency.currentTime() - (view.textureRefreshAt ?? -Infinity);
        if (elapsed >= 0 && elapsed < residency.touchIntervalMs) return;
      }
    } else if (view.textureRefreshResidency === undefined
      && view.textureRefreshCount === assets.textures.size) {
      return;
    }
  }
  let hasPending = false;
  let shadowChanged = false;
  const markShadowChanged = (piece: Piece) => { if (!piece.dynamicShadow) shadowChanged = true; };
  if (refreshPieceTexture(view.body, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.shadow, assets, false, markShadowChanged)) hasPending = true;
  if (refreshPieceTexture(view.color, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.damage, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.leap, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.packGhost?.body, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.packGhost?.color, assets, false)) hasPending = true;
  if (refreshPieceList(view.annexes, assets)) hasPending = true;
  if (refreshPieceList(view.annexColors, assets)) hasPending = true;
  if (refreshPieceList(view.annexShadows, assets, false, markShadowChanged)) hasPending = true;
  if (refreshPieceList(view.layerShadows, assets, false, markShadowChanged)) hasPending = true;
  if (refreshPieceList(view.layerOutlines, assets, true)) hasPending = true;
  if (refreshPieceList(view.layerDamage, assets)) hasPending = true;
  if (refreshPieceList(view.garrisonFlags, assets)) hasPending = true;
  if (refreshPieceList(view.garrisonColors, assets)) hasPending = true;
  if (refreshPieceList(view.flames, assets)) hasPending = true;
  if (refreshPieceTexture(view.outline, assets, true)) hasPending = true;
  if (shadowChanged) bumpShadowVersion(view);
  recordTextureRefresh(view, assets, hasPending);
}

const DEFAULT_SHADOW_COLOR = [0, 0, 0] as const;
const ENTITY_VIEW_KEY_CAP = 65536;
const entityViewKeyCache: (string | undefined)[] = new Array(ENTITY_VIEW_KEY_CAP);
function entityViewKey(id: number): string {
  if (id >= 0 && id < ENTITY_VIEW_KEY_CAP && (id | 0) === id) {
    return entityViewKeyCache[id] ??= `e${id}`;
  }
  return `e${id}`;
}

interface StaticResourcePoseCache {
  assets: ContentAssets;
  importedKey: string;
  imported: ImportedEntity;
  animName: string;
  shadowAtlasKey: string;
  animation: AnimationInfo;
  alpha: number;
  bodyAtlas: Atlas;
  shadowAtlas: Atlas | undefined;
  id: number;
  resourceKind: Entity['resourceKind'];
  node: Entity['node'];
  felled: boolean;
  matchSeed: number;
  x: number;
  y: number;
  raise: number;
  shadowStrength: number;
  shadowR: number;
  shadowG: number;
  shadowB: number;
  frameIndex: number;
  bodyImage: string | undefined;
  bodyAtlasW: number;
  bodyAtlasH: number;
  bodyScale: number;
  bodyFx: number;
  bodyFy: number;
  bodyFw: number;
  bodyFh: number;
  bodyFcx: number;
  bodyFcy: number;
  shadowImage: string | undefined;
  shadowAtlasW: number;
  shadowAtlasH: number;
  shadowScale: number;
  shadowFx: number;
  shadowFy: number;
  shadowFw: number;
  shadowFh: number;
  shadowFcx: number;
  shadowFcy: number;
  soundPose: SoundPose;
}
const staticResourcePoseCache = new WeakMap<EntityView, StaticResourcePoseCache>();

interface BoundPieceEntry {
  readonly piece: Piece;
  readonly image: string;
  readonly texture: THREE.Texture;
  readonly contour: boolean;
}

interface EntityPoseCache {
  assets: ContentAssets;
  ownerCiv: string | undefined;
  importedKey: string;
  imported: ImportedEntity;
  animName: string;
  shadowKey: string;
  colorKey: string;
  outlineKey: string;
  damageKey: string;
  animation: AnimationInfo;
  bodyAtlas: Atlas;
  shadowAtlas: Atlas | undefined;
  colorAtlas: Atlas | undefined;
  outlineAtlas: Atlas | undefined;
  damageAtlas: Atlas | undefined;
  animationLayers: ImportedEntity['animationLayers'];
  annexes: ImportedEntity['annexes'];
  damageStages: ImportedEntity['damageStages'];
  bodyFrame: Atlas['frames'][number] | undefined;
  bodyFw: number;
  bodyFh: number;
  outlineFrame: Atlas['frames'][number] | undefined;
  outlineFw: number;
  outlineFh: number;
  entityId: number;
  kind: Entity['kind'];
  owner: Entity['owner'];
  ownerAge: number;
  matchSeed: number;
  isUnit: boolean;
  isBuilding: boolean;
  isWall: boolean;
  x: number;
  y: number;
  raise: number;
  facing: number;
  hp: number;
  maxHp: number;
  buildProgress: number | undefined;
  gateState: Entity['gateState'];
  unpacked: boolean | undefined;
  fpX: number | undefined;
  fpY: number | undefined;
  convertedRules: Entity['convertedRules'];
  activity: Entity['activity'];
  orderKind: Entity['order']['kind'];
  orderTargetId: number | undefined;
  orderTargetRef: DeepReadonly<Entity> | undefined;
  orderTargetKind: Entity['kind'] | undefined;
  orderTargetResource: Entity['resourceKind'] | undefined;
  orderTargetNode: Entity['node'] | undefined;
  carryingKind: Entity['resourceKind'] | undefined;
  carryingNode: Entity['node'] | undefined;
  carryingTask: string | undefined;
  carryingPositive: boolean;
  attackCooldown: number | undefined;
  attackWindup: number | undefined;
  attackWeapon: Entity['attackWeapon'];
  attackAnimation: Entity['attackAnimation'];
  relicsLen: number;
  swingBroken: boolean | undefined;
  attackMotionVersion: number | undefined;
  isTimedSwing: boolean;
  baseSwing: number;
  frameSeconds: number;
  framesPerDirection: number;
  frameInDirection: number;
  soundFrame: number;
  soundPose: SoundPose | undefined;
  bodyOpacity: number;
  shadowStrength: number;
  shadowR: number;
  shadowG: number;
  shadowB: number;
  stateTick: number;
  entitiesRef: readonly DeepReadonly<Entity>[];
  entitiesLen: number;
  nextId: number;
  boundPieces: readonly BoundPieceEntry[];
}
const entityPoseCache = new WeakMap<EntityView, EntityPoseCache>();

/** Called once when making a last-seen view. Dim RGB rather than opacity:
 * remembered trees keep their entire silhouette, with no terrain showing
 * through their trunks. Shadows and farm patches already receive ground fog. */
export function dimFogSnapshot(view: EntityView): void {
  staticResourcePoseCache.delete(view);
  entityPoseCache.delete(view);
  for (const piece of [view.body, view.color, view.outline, view.damage, view.leap,
    view.packGhost?.body, view.packGhost?.color,
    ...view.annexes, ...view.annexColors, ...(view.layerDamage ?? []),
    ...(view.garrisonFlags ?? []), ...(view.garrisonColors ?? []), ...view.flames]) {
    if (piece) {
      (piece.mesh.material as THREE.MeshBasicMaterial).color.multiplyScalar(1 - FOG_EXPLORED);
      piece.lastTint = undefined;
    }
  }
  // Remembered fog snapshots are static until retired; freeze their matrices so
  // Three.js skips per-frame matrix traversal on hundreds of explored objects.
  setViewMatricesFrozen(view, true);
}

export function applyFrame(
  piece: Piece,
  assets: ContentAssets,
  atlas: Atlas,
  frameIndex: number,
  position: Point,
  tint: number,
  groundHeightPixels = 0,
  offsetX = 0,
  offsetY = 0,
): boolean {
  const mesh = piece.mesh;
  const isoX = (position.y - position.x) * HALF_TILE_W;
  const isoY = -(position.x + position.y) * HALF_TILE_H;
  const frame = atlas.frames[Math.min(frameIndex, atlas.frames.length - 1)];
  const page = frame && atlasPage(atlas, frame);
  // Shadow atlases hold zero-sized entries where a frame casts none.
  if (!page || !frame || frame.w === 0 || frame.h === 0) {
    const wasVisible = mesh.visible;
    piece.pendingTexture = undefined;
    piece.textureImage = undefined;
    mesh.visible = false;
    // Reset even an empty frame: caller-applied layer offsets must never build
    // up while a piece is hidden.
    mesh.position.set(isoX, isoY + groundHeightPixels, 0);
    return wasVisible;
  }
  const texture = spriteTexture(assets, page.image);
  piece.textureImage = page.image;
  piece.pendingTexture = texture ? undefined : page.image;
  const nextVisible = !!texture;
  let changed = mesh.visible !== nextVisible;
  mesh.visible = nextVisible;
  const meshMaterial = mesh.material as THREE.MeshBasicMaterial;
  if (texture && bindTexture(piece, texture) && nextVisible) changed = true;
  // Geometry, UVs, tint and subsequent elevation/annex offsets must be fixed
  // even while the page is absent: cached fog views are not animated again.
  if (tint >= 0 && (piece.lastTint !== tint || meshMaterial.color.getHex() !== tint)) {
    meshMaterial.color.set(tint);
    piece.lastTint = tint;
    if (nextVisible) changed = true;
  }
  const [atlasWidth, atlasHeight] = page.size;
  // Half-texel inset: linear filtering samples across the frame edge, which
  // would drag in whichever neighbouring frame the packer placed alongside.
  const insetX = 0.5 / atlasWidth;
  const insetY = 0.5 / atlasHeight;
  const left = frame.x / atlasWidth + insetX;
  const right = (frame.x + frame.w) / atlasWidth - insetX;
  const top = 1 - frame.y / atlasHeight - insetY;
  const bottom = 1 - (frame.y + frame.h) / atlasHeight + insetY;
  const fLeft = Math.fround(left);
  const fRight = Math.fround(right);
  const fTop = Math.fround(top);
  const fBottom = Math.fround(bottom);
  const uv = mesh.geometry.getAttribute('uv') as THREE.BufferAttribute;
  if (uv.getX(0) !== fLeft || uv.getY(0) !== fTop || uv.getX(1) !== fRight || uv.getY(2) !== fBottom) {
    uv.setXY(0, fLeft, fTop);
    uv.setXY(1, fRight, fTop);
    uv.setXY(2, fLeft, fBottom);
    uv.setXY(3, fRight, fBottom);
    uv.needsUpdate = true;
    if (nextVisible) changed = true;
  }
  // The frame's pixels per screen unit: x2 art draws at half its size, and
  // its hotspot is halved with it.
  const scale = atlas.scale ?? 1;
  const w = frame.w / scale;
  const h = frame.h / scale;
  if (mesh.scale.x !== w || mesh.scale.y !== h || mesh.scale.z !== 1) {
    mesh.scale.set(w, h, 1);
    if (nextVisible) changed = true;
  }
  // Anchor the hotspot at the entity ground position.
  const tx = isoX + w / 2 - frame.cx / scale + offsetX;
  const ty = isoY + groundHeightPixels - h / 2 + frame.cy / scale + offsetY;
  if (mesh.position.x !== tx || mesh.position.y !== ty || mesh.position.z !== 0) {
    mesh.position.set(tx, ty, 0);
    if (nextVisible) changed = true;
  }
  return changed;
}

/** Resolve the imported entity data for a given game entity (used by view effects to get particle definitions). */
export function importedEntityFor(
  assets: ContentAssets | undefined,
  entity: { readonly kind: Entity['kind']; readonly owner: Entity['owner']; readonly resourceKind?: Entity['resourceKind']; readonly node?: Entity['node'] },
): ImportedEntity | undefined {
  if (!assets) return undefined;
  return assets.entities[profileArtKey(assets, entity.owner, entityKey(entity))];
}

/**
 * A building's damage, two ways the reference shows it (issue #73). The SLD
 * damage layer is soot: a per-pixel weight over the standing art, drawn
 * black at the fraction of hit points lost, so a building blackens as it
 * goes. And the DAT's `damage_graphics` are the fires: past each threshold
 * of hit points lost, the reference's flame particles at their places on
 * this age's picture, each a flipbook cycling on its own clock and fading
 * in over its own seconds when the stage begins. Neither shows on a
 * foundation, a corpse or an undamaged building.
 */
function buildingDamageFraction(entity: Entity): number {
  return isBuilding(entity.kind) && !entity.dead && entity.buildProgress === undefined && entity.maxHp > 0
    ? Math.max(0, 1 - entity.hp / entity.maxHp) : 0;
}

function updateDamage(
  view: EntityView, assets: ContentAssets, state: ReadonlyGameState, entity: Entity,
  imported: ImportedEntity | undefined, animationName: string, frameIndex: number, depth: number, time: number, raise: number,
  offsetX = 0, offsetY = 0,
): void {
  const lost = buildingDamageFraction(entity);
  const standing = lost > 0;
  const damageAtlas = standing ? imported?.atlases[`${animationName}-damage`] : undefined;
  if (view.damage && damageAtlas) {
    applyFrame(view.damage, assets, damageAtlas, frameIndex, entity.position, 0x000000, raise, offsetX, offsetY);
    view.damage.mesh.renderOrder = spriteLayerOrder(depth, 1.5);
    (view.damage.mesh.material as THREE.MeshBasicMaterial).opacity = lost;
  } else if (view.damage) {
    view.damage.mesh.visible = false;
  }

  // The stage: the DAT lists them ascending, and the one that shows is the
  // last whose threshold has been passed. The age's own picture has its own
  // list, found through the same chain as the art.
  const stages = standing
    ? ageChain(state, entity, 'idle').map(name => imported?.damageStages?.[name]).find(Boolean)
    : undefined;
  let stageIndex = -1;
  for (const [index, stage] of (stages ?? []).entries()) {
    if (lost * 100 >= stage.percent) stageIndex = index;
  }
  if (stageIndex !== view.flameStage) {
    view.flameStage = stageIndex;
    view.flameStageSince = time;
  }
  const flames = stageIndex >= 0 ? stages![stageIndex].flames : [];
  while (view.flames.length < flames.length) {
    const piece = makePiece();
    view.group.add(piece.mesh);
    view.flames.push(piece);
  }
  const iso = worldToIso(entity.position.x, entity.position.y);
  for (const [index, piece] of view.flames.entries()) {
    const flame = flames[index];
    const effect = flame ? assets.particles?.[flame.effect] : undefined;
    if (!flame || !effect) { piece.mesh.visible = false; continue; }
    // Each fire runs its own cycle, drawn from the reference's range by the
    // flame's place in the list, and starts its loop at its own phase.
    const [shortest, longest] = effect.cycleSeconds;
    const cycle = shortest + (longest - shortest) * ((index * 7919) % 97) / 97;
    const phase = ((index * 104729) % 89) / 89;
    const frames = effect.atlas.framesInFile;
    const frame = Math.floor(((time / cycle) + phase) * frames) % Math.max(1, frames);
    applyFrame(piece, assets, effect.atlas, frame,
      { x: 0, y: 0 }, 0xffffff, raise);
    // Placed by hand: the offset is in sprite pixels from the hotspot, y
    // down, and applyFrame anchored the hotspot at the origin.
    piece.mesh.position.x += iso.x + flame.offset[0];
    piece.mesh.position.y += iso.y - flame.offset[1];
    piece.mesh.renderOrder = spriteLayerOrder(depth, 9);
    const lit = time - (view.flameStageSince ?? time);
    (piece.mesh.material as THREE.MeshBasicMaterial).opacity =
      effect.fadeInSeconds > 0 ? Math.min(1, lit / effect.fadeInSeconds) : 1;
  }
}

/**
 * DE sprite frame 0 faces screen-east; frames rotate clockwise as the index
 * increases (openage's DE exporter encodes this as start_angle=270 with
 * degree 0 = south/front-facing, degree increasing clockwise; see
 * convert/entity_object/export/metadata_export.py in the pinned openage
 * checkout). facing is a world-space angle; convert to screen space first.
 */
function directionIndex(facing: number, directions: number): number {
  const dx = Math.cos(facing);
  const dy = Math.sin(facing);
  const screenX = dy - dx;
  const screenDown = (dx + dy) / 2;
  const angle = Math.atan2(-screenX, screenDown) + Math.PI / 2;
  const index = Math.round(angle / (2 * Math.PI) * directions);
  return ((index % directions) + directions) % directions;
}

function layerFrameIndex(animation: AnimationInfo, atlas: Atlas, facing: number, elapsed: number, dead: boolean): number {
  const frames = Math.max(1, animation.frames);
  const directions = Math.max(1, Math.floor(atlas.framesInFile / frames));
  const phase = Math.floor(elapsed / (animation.frameSeconds || 0.1));
  const inDir = dead ? Math.max(0, Math.min(phase, frames - 1)) : ((phase % frames) + frames) % frames;
  return (directionIndex(facing, animation.directions) % directions) * frames + inDir;
}

/** Deterministic 2D spatial integer hash for scenery/tree variation frames (#424).
 * Linear `entity.id % frames` produces diagonal stripes across row-ordered forests;
 * mixing tile coordinates, entity id, and match seed breaks periodic patterns while
 * staying 100% deterministic across saves and replays. */
export function sceneryVariantIndex(
  entityId: number, x: number, y: number, matchSeed: number, framesInFile: number,
): number {
  const count = Math.max(1, Math.floor(framesInFile));
  let h = Math.imul(Math.floor(x) | 0, 0x27d4eb2d)
    ^ Math.imul(Math.floor(y) | 0, 0x165667b1)
    ^ Math.imul(entityId | 0, 0x9e3779b1)
    ^ Math.imul(matchSeed | 0, 0x85ebca6b);
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) % count;
}

/**
 * Shared inert piece for unused slots (`shadow`/`color`/`outline` on projectiles,
 * `outline` on rally flags) that are never mounted in `group`. Prevents leaking
 * off-group `PlaneGeometry` and `MeshBasicMaterial` instances on disposal (#455).
 */
let sharedInertPiece: Piece | undefined;
function inertPiece(): Piece {
  return sharedInertPiece ??= makePiece();
}

const DEFAULT_PROJECTILE_LAYERS: readonly { readonly animation: string; readonly x: number; readonly y: number }[] = [
  { animation: 'idle', x: 0, y: 0 },
];

/**
 * The gather-point flag. Like an arrow it is not simulation state, so it draws
 * from the order it marks rather than through the entity path — but it is the
 * owner's flag, so it gets the same player-colour ramp a unit does.
 */
export function createFlagView(assets: ContentAssets | undefined, owner: number): EntityView {
  const group = new THREE.Group();
  const shadow = makeMaskPiece();
  group.add(shadow.mesh);
  const body = makePiece();
  group.add(body.mesh);
  const ramp = assets?.playerRamps.get(owner);
  const color = ramp ? makeRampPiece(ramp) : makePiece();
  group.add(color.mesh);
  return {
    group, owner, shadow, body, color, outline: inertPiece(), annexes: [], annexColors: [], flames: [],
    fallback: false, facing: 0, playerColor: playerColorHex(assets, owner),
  };
}

/** The flag waves on its own clock; it marks a place, not a moment. */
export function updateFlagView(
  view: EntityView, assets: ContentAssets | undefined,
  owner: number, position: Point, time: number, groundHeightPixels = 0,
): void {
  const flag = assets?.entities[profileArtKey(assets, owner, 'rally-flag')];
  const atlas = flag?.atlases['idle'];
  const animation = flag?.animations['idle'];
  if (!assets || !atlas || !animation) {
    if (view.group.visible && view.shadow.mesh.visible) bumpShadowVersion(view);
    view.group.visible = false;
    return;
  }
  let shadowChanged = !view.group.visible;
  view.group.visible = true;
  const seconds = animation.frameSeconds > 0 ? animation.frameSeconds : 0.05;
  const frame = Math.floor(time / seconds) % Math.max(1, atlas.framesInFile);
  const depth = isoDepth(position.x, position.y);
  const shadowAtlas = flag?.atlases['idle-shadow'];
  if (shadowAtlas) {
    if (applyFrame(view.shadow, assets, shadowAtlas, frame, position, SHADOW_TINT_DEFERRED, groundHeightPixels)) {
      shadowChanged = true;
    }
    const order = groundLayerOrder(500, depth);
    if (view.shadow.mesh.renderOrder !== order) {
      view.shadow.mesh.renderOrder = order;
      if (view.shadow.mesh.visible) shadowChanged = true;
    }
    if (configureShadow(view.shadow, assets) && view.shadow.mesh.visible) shadowChanged = true;
  } else if (view.shadow.mesh.visible) {
    view.shadow.mesh.visible = false;
    shadowChanged = true;
  }
  if (shadowChanged) bumpShadowVersion(view);
  // Over every sprite: the flag marks a point on the map, and a building
  // between the camera and that point must not swallow it.
  applyFrame(view.body, assets, atlas, frame, position, 0xffffff, groundHeightPixels);
  view.body.mesh.renderOrder = rallyLayerOrder(depth);
  const colorAtlas = flag?.atlases['idle-playercolor'];
  if (colorAtlas && owner !== 0) {
    applyFrame(
      view.color, assets, colorAtlas, frame, position,
      view.color.mapNode ? 0xffffff : PLAYER_COLORS[owner], groundHeightPixels,
    );
    view.color.mesh.renderOrder = rallyLayerOrder(depth, 1);
    (view.color.mesh.material as THREE.MeshBasicMaterial).opacity = 1;
  } else {
    view.color.mesh.visible = false;
  }
  recordTextureRefresh(view, assets, hasAnyPendingTexture(view));
}

/**
 * Arrows in flight. They are not entities in the simulation, so they render
 * from their own state rather than through the entity path, but they reuse the
 * atlas frame and direction machinery: `p_arrow_x1` carries 32 angles, so the
 * shaft points along its actual heading.
 */
export function createProjectileView(): EntityView {
  const group = new THREE.Group();
  const body = makePiece();
  group.add(body.mesh);
  const inert = inertPiece();
  return {
    group, owner: 0, shadow: inert, body, color: inert, outline: inert,
    annexes: [], annexColors: [], flames: [], fallback: false, facing: 0,
    isProjectile: true, hasShadow: false,
  };
}

export function renderShotPosition(
  view: EntityView, shot: Projectile, sample: Point, shooter: Point | undefined, launchFraction: number,
): Point {
  view.shotContext = {
    id: shot.id,
    origin: shot.origin,
    aim: shot.aim,
    sample,
    isImpact: Boolean(shot.impact),
  };
  // updateProjectiles has already swept the release step. Any later step
  // can hit unexpectedly, even before aim. Join the authoritative path at
  // the end of that first clear segment, never by guessing the eventual hit.
  if (shot.impact || Math.hypot(shot.position.x - shot.origin.x, shot.position.y - shot.origin.y)
    > shot.speed * TICK_SECONDS + 1e-6) return sample;
  if (view.launch?.shot !== shot) {
    const start = shooter ?? shot.origin;
    view.launch = { shot, dx: start.x - shot.origin.x, dy: start.y - shot.origin.y, point: { x: 0, y: 0 } };
  }
  const { dx, dy, point } = view.launch;
  if ((!dx && !dy) || launchFraction >= 1) return sample;
  // A new shot has no previous shared sample. Interpolate along the first
  // segment as the offset decays so it doesn't slide sideways in place.
  const remaining = 1 - Math.max(0, launchFraction);
  point.x = sample.x + (shot.origin.x + dx - sample.x) * remaining;
  point.y = sample.y + (shot.origin.y + dy - sample.y) * remaining;
  return point;
}

export function updateProjectileView(
  view: EntityView,
  assets: ContentAssets | undefined,
  position: Point,
  heading: number,
  progress: number,
  span: number,
  launchHeight: number,
  /** Which shot this is: an arrow unless a siege engine threw it. */
  projectileKey = 'arrow',
  /** Wall-clock seconds, for art whose frames are a timed tumble. */
  timeSeconds = 0,
  groundHeightPixels = 0,
  impactEffect?: string,
): void {
  const shotCtx = view.shotContext;
  view.shotContext = undefined;
  let effectiveHeading = heading;
  let effectiveProgress = progress;
  let effectiveSpan = span;
  if (!impactEffect && shotCtx && !shotCtx.isImpact) {
    const aimFlown = Math.hypot(shotCtx.sample.x - shotCtx.origin.x, shotCtx.sample.y - shotCtx.origin.y);
    const aimLeft = Math.hypot(shotCtx.aim.x - shotCtx.sample.x, shotCtx.aim.y - shotCtx.sample.y);
    const aimSpan = aimFlown + aimLeft;
    // Callers that compute `left` from `targetId` pass `progress=1, heading=0`
    // (or `span=0` on tick 0) whenever `targetId` is missing (attack-ground,
    // tree target, or target killed mid-flight), collapsing the parabolic arc
    // and launch height to 0 (#463). Recover the authoritative `origin -> aim`
    // trajectory so siege boulders and arrows keep their true lofted arc.
    const missingTargetDegenerate =
      (effectiveProgress >= 1 - 1e-6 && aimLeft > 1e-3)
      || (effectiveSpan <= 1e-6 && aimSpan > 1e-3);
    if (missingTargetDegenerate && aimSpan > 1e-6) {
      effectiveSpan = aimSpan;
      effectiveProgress = Math.max(0, Math.min(1, aimFlown / aimSpan));
      const dxAim = shotCtx.aim.x - shotCtx.origin.x;
      const dyAim = shotCtx.aim.y - shotCtx.origin.y;
      if (Math.hypot(dxAim, dyAim) > 1e-6) {
        effectiveHeading = Math.atan2(dyAim, dxAim);
      }
    }
  }

  const arrow = assets?.entities[projectileKey] ?? assets?.entities['arrow'];
  // A composite flight may become a one-piece impact effect. Retire all old
  // layers, including pending pages, before choosing this frame's art.
  for (let i = 0; i < view.annexes.length; i++) {
    const piece = view.annexes[i];
    piece.mesh.visible = false;
    piece.pendingTexture = undefined;
    piece.textureImage = undefined;
  }
  const flame = impactEffect ? assets?.particles?.[impactEffect]
    : arrow?.particleEffect ? assets?.particles?.[arrow.particleEffect] : undefined;
  if (assets && flame) {
    const frame = Math.min(flame.atlas.framesInFile - 1, Math.floor(effectiveProgress * flame.atlas.framesInFile));
    applyFrame(view.body, assets, flame.atlas, frame, position, 0xffffff);
    (view.body.mesh.material as THREE.MeshBasicMaterial).opacity = 1;
    const height = !impactEffect && projectileKey.endsWith('fire-charge')
      ? launchHeight * (1 - effectiveProgress) + 4 * Math.abs(arrow?.projectile?.arc ?? 0) * effectiveSpan * effectiveProgress * (1 - effectiveProgress)
      : launchHeight;
    view.body.mesh.position.y += groundHeightPixels + height * HEIGHT_PIXELS;
    view.body.mesh.renderOrder = projectileLayerOrder(isoDepth(position.x, position.y));
    view.animationState = `${projectileKey}/${impactEffect ? 'impact' : 'flight'}/${impactEffect ?? arrow?.particleEffect}`;
    view.frameIndex = frame;
    recordTextureRefresh(view, assets, hasAnyPendingTexture(view));
    return;
  }
  const atlas = arrow?.atlases['idle'];
  const animation = arrow?.animations['idle'];
  if (!assets || !atlas || !animation) { view.body.mesh.visible = false; return; }
  // Cosmetic secondary Mangonel/Onager scatter stones (DAT unit 369: zero
  // damage, zero blast) share the primary boulder's aim line in sim; give them
  // a deterministic 3D visual fan so they read as a catapult stone cluster
  // rather than a single-file dotted bead line (#463).
  let renderPos = position;
  let arcScale = 1;
  if (!impactEffect && (projectileKey === 'dat-projectile-369' || projectileKey.endsWith('/dat-projectile-369'))) {
    const seed = shotCtx?.id ?? (Math.round(position.x * 131 + position.y * 257) | 0);
    const laneHash = (Math.imul(seed | 0, 0x9e3779b1) >>> 0) / 4294967296;
    const arcHash = (Math.imul((seed | 0) ^ 0x85ebca6b, 0xc2b2ae35) >>> 0) / 4294967296;
    const lateral = (laneHash * 2 - 1) * 0.45 * effectiveProgress;
    renderPos = {
      x: position.x - Math.sin(effectiveHeading) * lateral,
      y: position.y + Math.cos(effectiveHeading) * lateral,
    };
    arcScale = 1 + (arcHash * 2 - 1) * 0.16;
  }
  // The frames within a direction are the shaft's pitch along the arc, from
  // steeply up through level to steeply down, so the frame tracks how far the
  // arrow has flown. Holding one frame is what made shots look rigid.
  // A rock is different, and the DAT says which is which: an arrow's frames
  // have no duration (pitch alternatives), a rock's do (a tumble to play).
  // Trajectory: drop from the launch height to the ground over the flight,
  // bulged by the DAT's arc fraction of the span. A tower shoots from its top,
  // so a close shot is descending the whole way and never points up, while a
  // long one still lobs. The sign of `arc` varies between units in ways the
  // import does not interpret, so use its magnitude.
  const arc = Math.abs(arrow?.projectile?.arc ?? 0) * arcScale;
  const bulge = 4 * arc * effectiveSpan;
  const height = launchHeight * (1 - effectiveProgress) + bulge * effectiveProgress * (1 - effectiveProgress);
  // Pitch is the trajectory's slope in screen space, where the ground track is
  // foreshortened by the projection but height is not.
  const climbPerFlight = -launchHeight + bulge * (1 - 2 * effectiveProgress);
  const dxSpan = Math.cos(effectiveHeading) * effectiveSpan;
  const dySpan = Math.sin(effectiveHeading) * effectiveSpan;
  const groundScreen = Math.hypot((dySpan - dxSpan) * HALF_TILE_W, -(dxSpan + dySpan) * HALF_TILE_H);
  const angle = Math.atan2(climbPerFlight * HEIGHT_PIXELS, Math.max(1e-6, groundScreen));
  const normalized = Math.max(-1, Math.min(1, angle / (Math.PI / 2)));
  // The Cannon Galleon's DAT graphic3382 includes shadow graphic3383. The
  // imported layer order starts with that shadow-only SLD (empty main frames);
  // the ball itself is idle-layer-1. Draw every imported main layer, not just
  // idle, using each layer's own timing/directions and native pixel offsets.
  const layers = arrow?.animationLayers?.idle ?? DEFAULT_PROJECTILE_LAYERS;
  while (view.annexes.length < layers.length - 1) {
    const piece = makePiece();
    view.annexes.push(piece); view.group.add(piece.mesh);
  }
  view.body.mesh.visible = false;
  view.frameIndex = undefined;
  view.animationState = `${projectileKey}/flight`;
  for (let index = 0; index < layers.length; index++) {
    const layer = layers[index];
    const sheet = arrow?.atlases[layer.animation], anim = arrow?.animations[layer.animation];
    if (!sheet || !anim) continue;
    const framesPerDirection = Math.max(1, anim.frames);
    const directionsInFile = Math.max(1, Math.floor(sheet.framesInFile / framesPerDirection));
    const direction = directionIndex(effectiveHeading, anim.directions) % directionsInFile;
    const pitch = Math.round((1 - normalized) / 2 * (framesPerDirection - 1));
    const frame = anim.frameSeconds <= 0 || anim.mirroringMode === 24
      ? pitch : Math.floor(timeSeconds / anim.frameSeconds) % framesPerDirection;
    const frameIndex = direction * framesPerDirection + frame;
    const piece = index === 0 ? view.body : view.annexes[index - 1];
    applyFrame(piece, assets, sheet, frameIndex, renderPos, 0xffffff);
    piece.mesh.position.x += layer.x;
    piece.mesh.position.y += height * HEIGHT_PIXELS + groundHeightPixels - layer.y;
    piece.mesh.renderOrder = projectileLayerOrder(isoDepth(renderPos.x, renderPos.y));
    (piece.mesh.material as THREE.MeshBasicMaterial).opacity = anim.alpha ?? 1;
    if (index === 0) view.frameIndex = frameIndex;
  }
  recordTextureRefresh(view, assets, hasAnyPendingTexture(view));
}

/**
 * Show each unit's contour where something drawn in front of it hides it.
 *
 * A sprite occludes whatever sorts behind it, so the test is the one the
 * renderer already makes: a piece with a greater isometric depth, covering the
 * unit's own art. Buildings and trees are what stand tall enough to swallow a
 * unit; other units do not hide each other in AoE2.
 */
const HIDDEN_FRACTION = 0.5;
const HIDDEN_EXIT_FRACTION = 0.42;
const OCCLUSION_BUCKET_PX = 128;
const OCCLUSION_ENTER_HITS = 3;
const OCCLUSION_EXIT_HITS = 2;

const occluderAlphaMaskCache = new WeakMap<THREE.Texture, { version: number; hasMask: boolean }>();
let canvasAlphaProbeSupported: boolean | undefined;

function canProbeCanvasAlpha(): boolean {
  if (canvasAlphaProbeSupported !== undefined) return canvasAlphaProbeSupported;
  if (typeof document === 'undefined') { canvasAlphaProbeSupported = false; return false; }
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    canvasAlphaProbeSupported = canvas.getContext('2d', { willReadFrequently: true }) !== null;
  } catch {
    canvasAlphaProbeSupported = false;
  }
  return canvasAlphaProbeSupported;
}

/**
 * Returns true only when `texture` carries a real readable alpha/opaque pixel
 * buffer (BC1 compressed mip 0, non-blank RGBA DataTexture, or loaded browser
 * image with 2D canvas readout). Blank mock DataTextures and headless untextured
 * stubs return false so `updateOcclusion` falls back cleanly to AABB overlap.
 */
function textureHasAlphaMask(texture: THREE.Texture | null | undefined): boolean {
  if (!texture) return false;
  const cached = occluderAlphaMaskCache.get(texture);
  if (cached && cached.version === texture.version) return cached.hasMask;

  let hasMask = false;
  let cacheable = true;
  const compressed = texture as THREE.CompressedTexture;
  if (compressed.isCompressedTexture) {
    const mip = compressed.mipmaps?.[0] as { data?: Uint8Array; width?: number; height?: number } | undefined;
    hasMask = !!(mip?.data instanceof Uint8Array && mip.width && mip.height
      && (compressed.format === THREE.RGBA_S3TC_DXT1_Format || mip.data.byteLength === (mip.width * mip.height) / 2));
  } else if ((texture as THREE.DataTexture).isDataTexture) {
    const image = (texture as THREE.DataTexture).image as { data?: Uint8Array | Uint8ClampedArray; width?: number; height?: number } | undefined;
    if (image?.data && image.width && image.height && image.data.length >= image.width * image.height * 4) {
      const len = image.width * image.height * 4;
      for (let i = 3; i < len; i += 4) {
        if (image.data[i] > 0) { hasMask = true; break; }
      }
    }
  } else if (canProbeCanvasAlpha()) {
    const image = texture.image as { width?: number; height?: number; naturalWidth?: number; naturalHeight?: number; complete?: boolean } | undefined;
    const w = image?.naturalWidth ?? image?.width ?? 0;
    const h = image?.naturalHeight ?? image?.height ?? 0;
    if (image && w > 0 && h > 0 && image.complete !== false) {
      hasMask = true;
    } else {
      cacheable = false;
    }
  }

  if (cacheable) occluderAlphaMaskCache.set(texture, { version: texture.version, hasMask });
  return hasMask;
}

function opaqueBodyHitsAtLeast(
  mesh: THREE.Mesh,
  cx: number,
  cy: number,
  insetX: number,
  insetY: number,
  required: number,
): boolean {
  let hits = 0;
  if (meshOpaqueAt(mesh, cx, cy)) hits++;
  if (hits >= required) return true;
  if (meshOpaqueAt(mesh, cx - insetX, cy - insetY)) hits++;
  if (hits >= required) return true;
  if (meshOpaqueAt(mesh, cx + insetX, cy - insetY)) hits++;
  if (hits >= required) return true;
  if (hits + 2 < required) return false;
  if (meshOpaqueAt(mesh, cx - insetX, cy + insetY)) hits++;
  if (hits >= required) return true;
  if (hits + 1 < required) return false;
  if (meshOpaqueAt(mesh, cx + insetX, cy + insetY)) hits++;
  return hits >= required;
}

interface OccluderBox {
  depth: number;
  topPiece: number;
  left: number;
  right: number;
  bottom: number;
  top: number;
  /** Present when the occluder sprite carries a readable alpha mask for
   * 5-point opaque pixel verification (#466). */
  alphaMesh?: THREE.Mesh;
  /** World-space front footprint edges (`cx + hx`, `cy + hy`) and horizontal
   * isometric column span (`cy - cx`, `hx + hy + margin`) for buildings (#463).
   * Prevents foreground units standing along SW/SE walls or outside transparent
   * rectangular sprite corners from triggering behind-building silhouettes. */
  frontX?: number;
  frontY?: number;
  centerDiff?: number;
  halfSpanDiff?: number;
}

interface OcclusionUnitCandidate {
  view: EntityView;
  wx: number;
  wy: number;
  depth: number;
  left: number;
  right: number;
  bottom: number;
  top: number;
  cx: number;
  cy: number;
  insetX: number;
  insetY: number;
  occluded: boolean;
  minOverlapArea: number;
}

/**
 * Highest solid sprite piece offset drawn at `depth` for an occluding building
 * (excluding burning flames at piece 9 so flames render naturally over hidden
 * outlines). Placing an occluded unit's contour at `spriteLayerOrder(o.depth,
 * topPiece)` keeps it clearly visible through the occluding building while
 * staying strictly underneath foreground units standing in front of it (#463).
 */
function occluderTopPieceForView(view: EntityView, isBuildingOccluder: boolean): number {
  if (!isBuildingOccluder) return 0.5;
  if (view.occluderTopPiece !== undefined) return view.occluderTopPiece;
  let top = 0.25;
  if (view.color.mesh.visible) top = 1.25;
  if (view.damage?.mesh.visible) top = 1.75;
  if (view.garrisonFlags) {
    for (let i = 0; i < view.garrisonFlags.length; i++) {
      if (view.garrisonFlags[i].mesh.visible) { top = 2.35; break; }
    }
  }
  for (let i = 0; i < view.annexes.length; i++) {
    const pieceTop = view.layerDamage?.[i]?.mesh.visible
      ? 2 + i * 2 + 1.75
      : view.annexColors[i]?.mesh.visible
        ? 3 + i * 2 + 0.25
        : view.annexes[i].mesh.visible
          ? 2 + i * 2 + 0.25
          : 0;
    if (pieceTop > top) top = pieceTop;
  }
  return top;
}

let occlusionCellMinDepth = new Float64Array(1024);

export type StaticOccluderVisitor = (
  minX: number, maxX: number, minY: number, maxY: number, minDepth: number,
  visit: (depth: number, left: number, right: number, bottom: number, top: number) => void,
) => void;

export function updateOcclusion(
  views: Map<string, EntityView>,
  state: ReadonlyGameState,
  visibleLiveEntities?: readonly Entity[],
  nonResourceEntities?: readonly Entity[],
  extraOccluders?: StaticOccluderVisitor,
): void {
  const candidates: OcclusionUnitCandidate[] = [];
  let minUnitX = Infinity;
  let maxUnitX = -Infinity;
  let minUnitY = Infinity;
  let maxUnitY = -Infinity;
  let minUnitDepth = Infinity;

  const nonRes = nonResourceEntities ?? getSpatialEntities(state).nonResRefs;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const entity = nonRes[i];
    if (entity.dead || !isUnit(entity.kind)) continue;
    const view = views.get(entityViewKey(entity.id));
    const mesh = view?.outline.mesh;
    if (!view || !mesh || !view.body.mesh.visible) continue;
    const mainReady = !!view.outline.textureImage && !view.outline.pendingTexture;
    let layerReady = false;
    if (view.layerOutlines) {
      for (let j = 0; j < view.layerOutlines.length; j++) {
        const part = view.layerOutlines[j];
        if (part.textureImage && !part.pendingTexture) { layerReady = true; break; }
      }
    }
    if (!mainReady && !layerReady) {
      view.occluded = false;
      mesh.visible = false;
      if (view.layerOutlines) {
        for (let j = 0; j < view.layerOutlines.length; j++) view.layerOutlines[j].mesh.visible = false;
      }
      continue;
    }
    const body = view.body.mesh;
    const area = body.scale.x * body.scale.y;
    if (!(area > 0)) {
      view.occluded = false;
      mesh.visible = false;
      if (view.layerOutlines) {
        for (let j = 0; j < view.layerOutlines.length; j++) view.layerOutlines[j].mesh.visible = false;
      }
      continue;
    }
    const at = view.motion?.position ?? entity.position;
    const depth = isoDepth(at.x, at.y);
    const halfW = body.scale.x * 0.5;
    const halfH = body.scale.y * 0.5;
    const left = body.position.x - halfW;
    const right = body.position.x + halfW;
    const bottom = body.position.y - halfH;
    const top = body.position.y + halfH;
    if (left < minUnitX) minUnitX = left;
    if (right > maxUnitX) maxUnitX = right;
    if (bottom < minUnitY) minUnitY = bottom;
    if (top > maxUnitY) maxUnitY = top;
    if (depth < minUnitDepth) minUnitDepth = depth;
    const cx = body.position.x;
    const cy = body.position.y;
    const occluded = !!view.occluded;
    candidates.push({
      view, wx: at.x, wy: at.y, depth, left, right, bottom, top,
      cx, cy, insetX: halfW * 0.25, insetY: halfH * 0.25, occluded,
      minOverlapArea: area * (occluded ? HIDDEN_EXIT_FRACTION : HIDDEN_FRACTION),
    });
  }

  if (candidates.length === 0) return;

  const cols = Math.max(1, Math.floor((maxUnitX - minUnitX) / OCCLUSION_BUCKET_PX) + 1);
  const rows = Math.max(1, Math.floor((maxUnitY - minUnitY) / OCCLUSION_BUCKET_PX) + 1);
  const cellCount = cols * rows;
  if (occlusionCellMinDepth.length < cellCount) occlusionCellMinDepth = new Float64Array(cellCount);
  const cellMinDepth = occlusionCellMinDepth;
  cellMinDepth.fill(Infinity, 0, cellCount);
  for (let i = 0; i < candidates.length; i++) {
    const u = candidates[i];
    const c0 = Math.max(0, Math.floor((u.left - minUnitX) / OCCLUSION_BUCKET_PX));
    const c1 = Math.min(cols - 1, Math.floor((u.right - minUnitX) / OCCLUSION_BUCKET_PX));
    const r0 = Math.max(0, Math.floor((u.bottom - minUnitY) / OCCLUSION_BUCKET_PX));
    const r1 = Math.min(rows - 1, Math.floor((u.top - minUnitY) / OCCLUSION_BUCKET_PX));
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        if (u.depth < cellMinDepth[rowBase + c]) cellMinDepth[rowBase + c] = u.depth;
      }
    }
  }

  const buckets: (OccluderBox[] | undefined)[] = new Array(cellCount);
  const addBoxOccluder = (
    depth: number, left: number, right: number, bottom: number, top: number,
    topPiece = 0.5, frontX?: number, frontY?: number, centerDiff?: number, halfSpanDiff?: number,
    alphaMesh?: THREE.Mesh,
  ) => {
    if (right <= minUnitX || left >= maxUnitX) return;
    if (top <= minUnitY || bottom >= maxUnitY) return;
    const c0 = Math.max(0, Math.floor((left - minUnitX) / OCCLUSION_BUCKET_PX));
    const c1 = Math.min(cols - 1, Math.floor((right - minUnitX) / OCCLUSION_BUCKET_PX));
    const r0 = Math.max(0, Math.floor((bottom - minUnitY) / OCCLUSION_BUCKET_PX));
    const r1 = Math.min(rows - 1, Math.floor((top - minUnitY) / OCCLUSION_BUCKET_PX));
    let anyActiveCell = false;
    for (let r = r0; r <= r1 && !anyActiveCell; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        if (depth > cellMinDepth[rowBase + c]) { anyActiveCell = true; break; }
      }
    }
    if (!anyActiveCell) return;
    const box: OccluderBox = { depth, topPiece, left, right, bottom, top, alphaMesh, frontX, frontY, centerDiff, halfSpanDiff };
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        const cell = rowBase + c;
        if (depth <= cellMinDepth[cell]) continue;
        let list = buckets[cell];
        if (!list) { list = []; buckets[cell] = list; }
        list.push(box);
      }
    }
  };
  const addPieceOccluder = (
    mesh: THREE.Mesh, depth: number, topPiece: number,
    frontX?: number, frontY?: number, centerDiff?: number, halfSpanDiff?: number,
  ) => {
    if (!mesh.visible) return;
    const halfW = mesh.scale.x * 0.5;
    const halfH = mesh.scale.y * 0.5;
    const map = (mesh.material as { map?: THREE.Texture | null } | undefined)?.map;
    const alphaMesh = textureHasAlphaMask(map) ? mesh : undefined;
    addBoxOccluder(
      depth, mesh.position.x - halfW, mesh.position.x + halfW,
      mesh.position.y - halfH, mesh.position.y + halfH,
      topPiece, frontX, frontY, centerDiff, halfSpanDiff, alphaMesh,
    );
  };

  const occluderSource = visibleLiveEntities ?? state.entities;
  for (let i = 0, occluderCount = occluderSource.length; i < occluderCount; i++) {
    const entity = occluderSource[i];
    if (entity.dead) continue;
    const buildingOccluder = isBuilding(entity.kind);
    const tall = entity.kind === 'resource' ? entity.resourceKind === 'wood' : buildingOccluder;
    if (!tall) continue;
    const depth = isoDepth(entity.position.x, entity.position.y);
    if (depth <= minUnitDepth) continue;
    const view = views.get(entityViewKey(entity.id));
    if (!view) continue;
    const topPiece = occluderTopPieceForView(view, buildingOccluder);
    let frontX: number | undefined;
    let frontY: number | undefined;
    let centerDiff: number | undefined;
    let halfSpanDiff: number | undefined;
    if (buildingOccluder) {
      const hx = entity.footprint?.x ?? entity.radius;
      const hy = entity.footprint?.y ?? entity.radius;
      frontX = entity.position.x + hx;
      frontY = entity.position.y + hy;
      centerDiff = entity.position.y - entity.position.x;
      halfSpanDiff = hx + hy + 0.15;
    }
    // Annexes are the building's art too — the town center's roofs are all
    // annex, and they are what a unit walks behind.
    addPieceOccluder(view.body.mesh, depth, topPiece, frontX, frontY, centerDiff, halfSpanDiff);
    for (let j = 0; j < view.annexes.length; j++) {
      addPieceOccluder(view.annexes[j].mesh, depth, topPiece, frontX, frontY, centerDiff, halfSpanDiff);
    }
  }
  if (extraOccluders) {
    extraOccluders(minUnitX, maxUnitX, minUnitY, maxUnitY, minUnitDepth, (depth, left, right, bottom, top) => {
      addBoxOccluder(depth, left, right, bottom, top, 0.5);
    });
  }

  for (let i = 0; i < candidates.length; i++) {
    const u = candidates[i];
    const c0 = Math.max(0, Math.floor((u.left - minUnitX) / OCCLUSION_BUCKET_PX));
    const c1 = Math.min(cols - 1, Math.floor((u.right - minUnitX) / OCCLUSION_BUCKET_PX));
    const r0 = Math.max(0, Math.floor((u.bottom - minUnitY) / OCCLUSION_BUCKET_PX));
    const r1 = Math.min(rows - 1, Math.floor((u.top - minUnitY) / OCCLUSION_BUCKET_PX));
    let bestOrder = -Infinity;
    const unitDiff = u.wy - u.wx;
    const unitTieBreak = 0.001 * (u.depth / (1 + Math.abs(u.depth)));
    // Most of the unit has to be behind the thing, not a sliver of it: a
    // sprite's box includes its transparent margins, so brushing past a tree
    // would otherwise light the contour up.
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1; c++) {
        const list = buckets[rowBase + c];
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const o = list[k];
          if (o.depth <= u.depth) continue;
          if (o.frontX !== undefined) {
            if (u.wx >= o.frontX || u.wy >= o.frontY!) continue;
            if (Math.abs(unitDiff - o.centerDiff!) >= o.halfSpanDiff!) continue;
          }
          const overlapX = Math.min(o.right, u.right) - Math.max(o.left, u.left);
          if (overlapX <= 0) continue;
          const overlapY = Math.min(o.top, u.top) - Math.max(o.bottom, u.bottom);
          if (overlapY > 0 && overlapX * overlapY >= u.minOverlapArea) {
            if (o.alphaMesh) {
              const required = u.occluded ? OCCLUSION_EXIT_HITS : OCCLUSION_ENTER_HITS;
              if (!opaqueBodyHitsAtLeast(o.alphaMesh, u.cx, u.cy, u.insetX, u.insetY, required)) {
                continue;
              }
            }
            const order = spriteLayerOrder(o.depth, o.topPiece + unitTieBreak);
            if (order > bestOrder) bestOrder = order;
          }
        }
      }
    }
    const covered = bestOrder > -Infinity;
    // Occlusion may choose to show a contour, but cannot make an absent,
    // pending or retired frame drawable. Its old texture may be evicted (#172).
    const view = u.view;
    view.occluded = covered;
    const showMain = covered && !!view.outline.textureImage && !view.outline.pendingTexture;
    view.outline.mesh.visible = showMain;
    if (showMain) view.outline.mesh.renderOrder = bestOrder;
    if (view.layerOutlines) {
      for (let j = 0; j < view.layerOutlines.length; j++) {
        const part = view.layerOutlines[j];
        const showPart = covered && !!part.textureImage && !part.pendingTexture;
        part.mesh.visible = showPart;
        if (showPart) part.mesh.renderOrder = bestOrder;
      }
    }
  }
}

const FARM_CONSTRUCTION_SLOTS = ['farm-construction', 'farm-construction-2', 'farm-construction-3'];
export const FALLOW_FARM_SLOT = 'farm-dead';
/** Weathered dry-earth multiplier applied only when falling back to
 * `farm-construction` (`g_fc1`) because `farm-dead` (`g_fm2`) is absent. */
export const FALLOW_FARM_FALLBACK_TINT = 0xc4c0b6;
export { isDepletedFarm };

/** Prefer owned `Farm2` (`farm-dead`) when imported, otherwise bare ploughed `farm-construction`. */
export function fallowFarmTerrainSlot(terrain: ContentAssets['terrain'] | undefined): string {
  return terrain?.[FALLOW_FARM_SLOT] ? FALLOW_FARM_SLOT : FARM_CONSTRUCTION_SLOTS[0];
}

/**
 * A farm going up steps through the DAT's three `Farm Cnst` terrains (29-31)
 * before its grown `Farm1`. The DAT does not say when each stage shows; equal
 * thirds of build progress are inferred (ledger). Imports without the later
 * stages keep the first. A spent farm draws `farm-dead` when imported, or the
 * bare first-stage furrows tinted dry/weathered otherwise (#393).
 */
export function farmTerrainSlot(entity: Entity, terrain: ContentAssets['terrain'] | undefined): string {
  if (isDepletedFarm(entity)) return fallowFarmTerrainSlot(terrain);
  if (entity.buildProgress === undefined) return 'farm';
  const stage = Math.min(2, Math.max(0, Math.floor(entity.buildProgress * 3)));
  for (let index = stage; index > 0; index--) {
    if (terrain?.[FARM_CONSTRUCTION_SLOTS[index]]) return FARM_CONSTRUCTION_SLOTS[index];
  }
  return FARM_CONSTRUCTION_SLOTS[0];
}

function applyPatchTint(patch: THREE.Mesh, tint: number): void {
  const materials = Array.isArray(patch.material) ? patch.material : [patch.material];
  for (const entry of materials) (entry as THREE.MeshBasicMaterial).color.setHex(tint);
}

/**
 * Apply translucent legality tint and renderOrder to a building placement ghost
 * terrain patch (`buildMode === 'farm'`), supporting multi-material patches
 * whose feather ring spans more than one receiving terrain blend family.
 */
export function styleGhostPatch(patch: THREE.Mesh, tint: number, opacity = 0.55, renderOrder = 5950): void {
  const materials = Array.isArray(patch.material) ? patch.material : [patch.material];
  for (const entry of materials) {
    const mat = entry as THREE.MeshBasicMaterial;
    mat.opacity = opacity;
    mat.color.set(tint);
  }
  patch.renderOrder = renderOrder;
}

/** Local terrain + elevation fingerprint for the farm patch & its 1-tile feather ring. */
function farmPatchTerrainHash(
  state: ReadonlyGameState,
  atX: number,
  atY: number,
  half: number,
  hasBlends: boolean,
): number {
  const tiles = Math.max(1, Math.round(half * 2));
  const ring = hasBlends ? 1 : 0;
  const minX = Math.floor(atX) - ring - 1;
  const maxX = Math.ceil(atX) + tiles + ring;
  const minY = Math.floor(atY) - ring - 1;
  const maxY = Math.ceil(atY) + tiles + ring;
  let hash = ((state.width * 73856093) ^ (state.height * 19349663) ^ (hasBlends ? 0x9e3779b9 : 0)) >>> 0;
  const terrain = state.terrain;
  const elevation = state.elevation;
  for (let ty = minY; ty <= maxY; ty++) {
    for (let tx = minX; tx <= maxX; tx++) {
      if (tx < 0 || ty < 0 || tx >= state.width || ty >= state.height) {
        hash = (Math.imul(hash ^ 0x7fff, 16777619)) >>> 0;
        continue;
      }
      const idx = ty * state.width + tx;
      const t = terrain[idx] ?? 0;
      const e = Math.round((elevation?.[idx] ?? 0) * 1024);
      hash = (Math.imul(hash ^ ((t << 16) ^ e), 16777619)) >>> 0;
    }
  }
  return hash;
}

/** Farms swap between the construction stages, grown crops and spent fallow plots. */
function updateFarmView(
  view: EntityView, assets: ContentAssets | undefined, state: ReadonlyGameState, entity: Entity,
): void {
  const fallow = isDepletedFarm(entity);
  const slot = farmTerrainSlot(entity, assets?.terrain);
  const atX = entity.position.x - entity.radius;
  const atY = entity.position.y - entity.radius;
  const hasBlends = Boolean(assets?.blends);
  const terrainHash = farmPatchTerrainHash(state, atX, atY, entity.radius, hasBlends);
  let patchChanged = false;
  // Placement previews move between receiving terrain families, and map/terrain/elevation
  // updates change corner lifts or blend masks. Rebuild whenever slot, origin or local terrain changes.
  if (view.patchSlot !== slot
    || view.patchOriginX !== atX
    || view.patchOriginY !== atY
    || view.patchTerrainHash !== terrainHash
    || view.patchTerrainWidth !== state.width
    || view.patchTerrainHeight !== state.height
    || view.patchTerrainBlends !== hasBlends) {
    if (view.patch) {
      view.group.remove(view.patch);
      view.patch.geometry.dispose();
      const material = view.patch.material;
      if (Array.isArray(material)) material.forEach(entry => entry.dispose());
      else material.dispose();
    }
    // The north corner in world tiles, so the patch samples its texture by
    // absolute position like the ground does and two farms side by side are
    // not the same picture twice.
    view.patch = createTerrainPatch(assets, slot, entity.radius, { x: atX, y: atY }, state);
    view.patchSlot = slot;
    view.patchOriginX = atX;
    view.patchOriginY = atY;
    view.patchOrigin = `${atX},${atY}`;
    view.patchTerrainHash = terrainHash;
    view.patchTerrainWidth = state.width;
    view.patchTerrainHeight = state.height;
    view.patchTerrainBlends = hasBlends;
    view.patchTerrainSignature = `${state.width}x${state.height}:${terrainHash}`;
    view.patchTint = undefined;
    if (view.patch) view.group.add(view.patch);
    patchChanged = true;
  }
  if (!view.patch) {
    if (patchChanged) bumpShadowVersion(view);
    return;
  }
  // The patch vertices already carry the absolute terrain heights; anchor the
  // local geometry at its world origin without adding a centre lift again.
  const isoX = (atY - atX) * HALF_TILE_W;
  const isoY = -(atX + atY) * HALF_TILE_H;
  if (view.patch.position.x !== isoX || view.patch.position.y !== isoY || view.patch.position.z !== 0) {
    view.patch.position.set(isoX, isoY, 0);
    patchChanged = true;
  }
  // Sit below live/building farms (200) and ground fog (900) so neighbouring
  // crops cleanly overlap a spent border and explored fog dims fallow soil.
  const nextOrder = groundLayerOrder(fallow ? 190 : 200, isoDepth(entity.position.x, entity.position.y));
  if (view.patch.renderOrder !== nextOrder) {
    view.patch.renderOrder = nextOrder;
    patchChanged = true;
  }
  const nextTint = fallow && slot !== FALLOW_FARM_SLOT ? FALLOW_FARM_FALLBACK_TINT : 0xffffff;
  if (view.patchTint !== nextTint) {
    applyPatchTint(view.patch, nextTint);
    view.patchTint = nextTint;
    patchChanged = true;
  }
  const nextVisible = !entity.dead || fallow;
  if (view.patch.visible !== nextVisible) {
    view.patch.visible = nextVisible;
    patchChanged = true;
  }
  if (patchChanged) bumpShadowVersion(view);
}

function updateGarrisonFlags(
  view: EntityView, assets: ContentAssets | undefined, state: ReadonlyGameState,
  entity: Entity, time: number, occupied: boolean,
): void {
  if (!occupied && !view.garrisonFlags?.length) return;
  for (const piece of [...(view.garrisonFlags ?? []), ...(view.garrisonColors ?? [])]) {
    piece.mesh.visible = false;
    piece.pendingTexture = undefined;
  }
  if (!occupied || entity.dead || entity.buildProgress !== undefined) return;
  const imported = assets?.entities[profileArtKey(assets, entity.owner, entityKey(entity))];
  const flags = ageChain(state, entity, 'idle').map(name => imported?.garrisonFlags?.[name]).find(Boolean) ?? [];
  const count = assets && imported ? flags.length : 1;
  const bodies = view.garrisonFlags ??= [];
  const colors = view.garrisonColors ??= [];
  const ramp = assets?.playerRamps.get(entity.owner);
  while (bodies.length < count) {
    const body = makePiece();
    const color = ramp ? makeRampPiece(ramp) : makePiece();
    bodies.push(body); colors.push(color);
    view.group.add(body.mesh, color.mesh);
  }
  const at = view.motion?.position ?? entity.position;
  const raise = interpolatedElevationAt(state, at.x, at.y) * ELEVATION_PIXELS;
  for (let i = 0; i < count; i++) {
    const body = bodies[i], color = colors[i], flag = flags[i];
    const depth = isoDepth(at.x, at.y);
    const order = spriteLayerOrder(depth, 2);
    if (!assets || !imported) {
      const iso = worldToIso(at.x, at.y);
      body.mesh.visible = true;
      body.mesh.scale.set(8, 5, 1);
      body.mesh.position.set(iso.x + 4, iso.y + entity.radius * 32 + raise, 0);
      (body.mesh.material as THREE.MeshBasicMaterial).color.set(PLAYER_COLORS[entity.owner] ?? 0xffffff);
      body.mesh.renderOrder = order;
      continue;
    }
    const animation = imported.animations[flag.animation];
    const atlas = imported.atlases[flag.animation];
    if (!animation || !atlas) continue;
    const frame = Math.floor(time / (animation.frameSeconds || 0.1)) % Math.max(1, animation.frames);
    applyFrame(body, assets, atlas, frame, at, 0xffffff);
    body.mesh.position.x += flag.x;
    body.mesh.position.y += raise - flag.y;
    body.mesh.renderOrder = order;
    const mask = imported.atlases[`${flag.animation}-playercolor`];
    if (mask && entity.owner !== 0) {
      applyFrame(color, assets, mask, frame, at, color.mapNode ? 0xffffff : PLAYER_COLORS[entity.owner]);
      color.mesh.position.x += flag.x;
      color.mesh.position.y += raise - flag.y;
      color.mesh.renderOrder = spriteLayerOrder(depth, 2.1);
    }
  }
}

function swingSubTickOffset(state: ReadonlyGameState, time: number, motionTime: number): number {
  const simTime = gameTimeSeconds(state as GameState);
  const rawSubTick = (time > simTime ? time : motionTime) - simTime;
  // Continuous motionTime sits within one simulation step ahead of state.tick;
  // arbitrary wall clocks passed by unit-test reloads (e.g. time = 42 at tick 0)
  // must not perturb authoritative swing timing (#466).
  return rawSubTick > 0 && rawSubTick <= 2 * TICK_SECONDS
    ? Math.min(TICK_SECONDS, rawSubTick)
    : 0;
}

interface DirectionPrewarmCache {
  assets: ContentAssets;
  imported: ImportedEntity;
  animName: string;
  dir: number;
  owner: number;
  evictions: number;
  unpacking: boolean;
}
const directionPrewarmCache = new WeakMap<EntityView, DirectionPrewarmCache>();
const prewarmOverflowPages = new Set<number>();

function prewarmAtlasDirection(
  assets: ContentAssets,
  sheet: Atlas | undefined,
  fpd: number,
  dir: number,
  includeSinglePage: boolean,
): void {
  if (!sheet || !assets.loadTexture) return;
  const safeFpd = Math.max(1, fpd);
  const dirsInFile = Math.max(1, Math.floor(sheet.framesInFile / safeFpd));
  const clampedDir = ((dir % dirsInFile) + dirsInFile) % dirsInFile;
  const start = clampedDir * safeFpd;
  const end = Math.min(sheet.frames.length, start + safeFpd);
  const pages = sheet.pages;
  if (!pages || pages.length <= 1) {
    if (!includeSinglePage) return;
    for (let i = start; i < end; i++) {
      const frame = sheet.frames[i];
      if (frame && frame.w > 0 && frame.h > 0) {
        const image = atlasPage(sheet, frame).image;
        if (!assets.textures.has(image)) assets.loadTexture(image);
        return;
      }
    }
    return;
  }
  let seenMask = 0;
  let usedOverflow = false;
  for (let i = start; i < end; i++) {
    const frame = sheet.frames[i];
    if (!frame || frame.w <= 0 || frame.h <= 0) continue;
    const pageIdx = frame.page ?? 0;
    if (pageIdx < 31) {
      const bit = 1 << pageIdx;
      if ((seenMask & bit) !== 0) continue;
      seenMask |= bit;
    } else {
      if (prewarmOverflowPages.has(pageIdx)) continue;
      prewarmOverflowPages.add(pageIdx);
      usedOverflow = true;
    }
    const page = pages[pageIdx];
    if (page && !assets.textures.has(page.image)) assets.loadTexture(page.image);
  }
  if (usedOverflow) prewarmOverflowPages.clear();
}

function prewarmAnimationDirection(
  assets: ContentAssets,
  imported: ImportedEntity | undefined,
  animName: string,
  facing: number,
  owner: number,
  includeSinglePage: boolean,
): void {
  if (!imported || !assets.loadTexture) return;
  const anim = imported.animations[animName];
  const bodyAtlas = imported.atlases[animName];
  if (!anim || !bodyAtlas) return;
  const fpd = Math.max(1, anim.frames);
  const dirsInFile = Math.max(1, Math.floor(bodyAtlas.framesInFile / fpd));
  const dir = anim.directions > 1 ? directionIndex(facing, anim.directions) % dirsInFile : 0;
  prewarmAtlasDirection(assets, bodyAtlas, fpd, dir, includeSinglePage);
  prewarmAtlasDirection(assets, imported.atlases[`${animName}-shadow`], fpd, dir, includeSinglePage);
  if (owner !== 0) {
    prewarmAtlasDirection(assets, imported.atlases[`${animName}-playercolor`], fpd, dir, includeSinglePage);
  }
  const extraLayers = imported.animationLayers?.[animName];
  if (extraLayers && extraLayers.length > 1) {
    for (let i = 1; i < extraLayers.length; i++) {
      const layerName = extraLayers[i].animation;
      const layerAnim = imported.animations[layerName];
      const layerAtlas = imported.atlases[layerName];
      if (!layerAnim || !layerAtlas) continue;
      const lfpd = Math.max(1, layerAnim.frames);
      const ldirs = Math.max(1, Math.floor(layerAtlas.framesInFile / lfpd));
      const ldir = layerAnim.directions > 1 ? directionIndex(facing, layerAnim.directions) % ldirs : 0;
      prewarmAtlasDirection(assets, layerAtlas, lfpd, ldir, includeSinglePage);
      prewarmAtlasDirection(assets, imported.atlases[`${layerName}-shadow`], lfpd, ldir, includeSinglePage);
      if (owner !== 0) {
        prewarmAtlasDirection(assets, imported.atlases[`${layerName}-playercolor`], lfpd, ldir, includeSinglePage);
      }
    }
  }
}

function hasMultiPageSheet(
  imported: ImportedEntity | undefined,
  animName: string,
  owner: number,
): boolean {
  if (!imported) return false;
  const body = imported.atlases[animName];
  if (body?.pages && body.pages.length > 1) return true;
  const shadow = imported.atlases[`${animName}-shadow`];
  if (shadow?.pages && shadow.pages.length > 1) return true;
  if (owner !== 0) {
    const color = imported.atlases[`${animName}-playercolor`];
    if (color?.pages && color.pages.length > 1) return true;
  }
  const extraLayers = imported.animationLayers?.[animName];
  if (extraLayers && extraLayers.length > 1) {
    for (let i = 1; i < extraLayers.length; i++) {
      const lname = extraLayers[i].animation;
      if ((imported.atlases[lname]?.pages?.length ?? 0) > 1
        || (imported.atlases[`${lname}-shadow`]?.pages?.length ?? 0) > 1
        || (owner !== 0 && (imported.atlases[`${lname}-playercolor`]?.pages?.length ?? 0) > 1)) {
        return true;
      }
    }
  }
  return false;
}

function prewarmActiveDirection(
  view: EntityView,
  assets: ContentAssets,
  entity: Entity,
  imported: ImportedEntity | undefined,
  animName: string,
  animation: AnimationInfo,
  atlas: Atlas,
  facing: number,
  salt: number,
  unpacking: boolean,
): void {
  if (!assets.loadTexture || !imported) return;
  const multiPage = hasMultiPageSheet(imported, animName, entity.owner);
  if (!multiPage && !unpacking) return;

  const unpackedImported = unpacking
    ? assets.entities[artKey(assets, entity, `${entityKey(entity)}-unpacked`, salt)]
    : undefined;
  const dirAnim = (unpacking ? unpackedImported?.animations.attack : undefined) ?? animation;
  const dirAtlas = (unpacking ? unpackedImported?.atlases.attack : undefined) ?? atlas;
  const fpd = Math.max(1, dirAnim.frames);
  const dirsInFile = Math.max(1, Math.floor(dirAtlas.framesInFile / fpd));
  const dir = dirAnim.directions > 1 ? directionIndex(facing, dirAnim.directions) % dirsInFile : 0;
  const evictions = assets.spriteResidency?.evictionCount ?? 0;

  const prev = directionPrewarmCache.get(view);
  if (prev
    && prev.assets === assets
    && prev.imported === imported
    && prev.animName === animName
    && prev.dir === dir
    && prev.owner === entity.owner
    && prev.evictions === evictions
    && prev.unpacking === unpacking) {
    return;
  }

  if (multiPage) {
    prewarmAnimationDirection(assets, imported, animName, facing, entity.owner, false);
  }
  if (unpacking && unpackedImported) {
    prewarmAnimationDirection(assets, unpackedImported, 'idle', facing, entity.owner, true);
    prewarmAnimationDirection(assets, unpackedImported, 'attack', facing, entity.owner, true);
  }

  if (prev) {
    prev.assets = assets;
    prev.imported = imported;
    prev.animName = animName;
    prev.dir = dir;
    prev.owner = entity.owner;
    prev.evictions = evictions;
    prev.unpacking = unpacking;
  } else {
    directionPrewarmCache.set(view, {
      assets,
      imported,
      animName,
      dir,
      owner: entity.owner,
      evictions,
      unpacking,
    });
  }
}

function retirePiece(piece: Piece): boolean {
  const wasVisible = piece.mesh.visible;
  const wasStatic = !piece.dynamicShadow;
  piece.mesh.visible = false;
  piece.pendingTexture = undefined;
  piece.textureImage = undefined;
  piece.dynamicShadow = undefined;
  return wasVisible && wasStatic;
}

function retirePieces(pieces: readonly Piece[] | undefined): boolean {
  if (!pieces) return false;
  let hidVisible = false;
  for (let i = 0; i < pieces.length; i++) {
    if (retirePiece(pieces[i])) hidVisible = true;
  }
  return hidVisible;
}

function tryUpdateEntityPoseFast(
  view: EntityView,
  assets: ContentAssets,
  state: ReadonlyGameState,
  entity: Entity,
  time: number,
  motionTime: number,
  hasGarrison: boolean,
  position: Point,
  raise: number,
  facing: number,
  motion: UnitMotion | undefined,
): boolean {
  const cached = entityPoseCache.get(view);
  if (!cached || cached.assets !== assets || view.fallback || view.hasPendingTextures) return false;
  if (entity.id !== cached.entityId || entity.kind !== cached.kind || entity.owner !== cached.owner) return false;
  if (entity.dead || hasGarrison || view.garrisonFlags?.length) return false;
  if (entity.packingTicks !== undefined && entity.packingTicks > 0) return false;
  if (position.x !== cached.x || position.y !== cached.y || raise !== cached.raise) return false;
  if ((state.matchSeed ?? 0) !== cached.matchSeed) return false;
  const ownerAge = entity.owner === 0 ? 0 : state.players[entity.owner]?.age ?? 0;
  if (ownerAge !== cached.ownerAge) return false;
  if (assets.civilizationForOwner?.(entity.owner) !== cached.ownerCiv) return false;
  if (entity.hp !== cached.hp || entity.maxHp !== cached.maxHp) return false;
  if (entity.buildProgress !== cached.buildProgress || entity.gateState !== cached.gateState) return false;
  if (entity.unpacked !== cached.unpacked) return false;
  if (entity.footprint?.x !== cached.fpX || entity.footprint?.y !== cached.fpY) return false;
  if (entity.convertedRules !== cached.convertedRules) return false;
  if ((entity.relics?.length ?? 0) !== cached.relicsLen) return false;

  if (cached.isWall) {
    if (state.tick !== cached.stateTick || state.entities !== cached.entitiesRef
      || state.entities.length !== cached.entitiesLen || state.nextId !== cached.nextId) {
      return false;
    }
  }

  if (cached.isUnit) {
    if (facing !== cached.facing || motion?.translating || motion?.snapped) return false;
    if (entity.activity !== cached.activity) return false;
    if (entity.order.kind !== cached.orderKind) return false;
    const orderTargetId = 'targetId' in entity.order ? entity.order.targetId : undefined;
    if (orderTargetId !== cached.orderTargetId) return false;
    if (orderTargetId !== undefined
      && (cached.orderKind === 'gather' || cached.orderKind === 'build' || cached.orderKind === 'attack')) {
      const target = findStateEntityById(state, orderTargetId);
      if (target !== cached.orderTargetRef || target?.kind !== cached.orderTargetKind
        || target?.resourceKind !== cached.orderTargetResource || target?.node !== cached.orderTargetNode) {
        return false;
      }
    }
    if (entity.carrying?.kind !== cached.carryingKind || entity.carrying?.node !== cached.carryingNode
      || entity.carrying?.task !== cached.carryingTask
      || ((entity.carrying?.amount ?? 0) > 0) !== cached.carryingPositive) {
      return false;
    }
    if (entity.attackCooldown !== cached.attackCooldown || entity.attackWindup !== cached.attackWindup
      || entity.attackWeapon !== cached.attackWeapon || entity.attackAnimation !== cached.attackAnimation) {
      return false;
    }
    if (state.attackMotionVersion !== cached.attackMotionVersion) return false;
    if (view.swingBroken !== cached.swingBroken) return false;
  }

  if (cached.isTimedSwing) {
    if (state.tick !== cached.stateTick) return false;
    const subTick = swingSubTickOffset(state, time, motionTime);
    const nextFrameInDir = Math.min(
      cached.framesPerDirection - 1,
      Math.floor((cached.baseSwing + subTick) / cached.frameSeconds),
    );
    if (nextFrameInDir !== cached.frameInDirection) return false;
  } else if (cached.frameSeconds > 0) {
    const elapsed = time - (view.animationStartedAt ?? time);
    if (elapsed < 0) return false;
    const nextFrameInDir = Math.floor(elapsed / cached.frameSeconds) % cached.framesPerDirection;
    if (nextFrameInDir !== cached.frameInDirection) return false;
    if (cached.animation.frameSeconds > 0) {
      const soundElapsed = time - (view.soundStartedAt ?? time);
      if (soundElapsed < 0) return false;
      const nextSoundFrame = Math.floor(soundElapsed / cached.animation.frameSeconds);
      if (nextSoundFrame !== cached.soundFrame) return false;
    }
  }

  const shadowStrength = assets.shadows?.strength ?? 1;
  const shadowColor = assets.shadows?.color ?? DEFAULT_SHADOW_COLOR;
  if (shadowStrength !== cached.shadowStrength
    || shadowColor[0] !== cached.shadowR || shadowColor[1] !== cached.shadowG || shadowColor[2] !== cached.shadowB) {
    return false;
  }

  const imported = cached.imported;
  if (assets.entities[cached.importedKey] !== imported) return false;
  if (imported.animations[cached.animName] !== cached.animation) return false;
  if (imported.atlases[cached.animName] !== cached.bodyAtlas) return false;
  if (imported.atlases[cached.shadowKey] !== cached.shadowAtlas) return false;
  if (imported.atlases[cached.colorKey] !== cached.colorAtlas) return false;
  if (imported.atlases[cached.outlineKey] !== cached.outlineAtlas) return false;
  if (imported.atlases[cached.damageKey] !== cached.damageAtlas) return false;
  if (imported.animationLayers !== cached.animationLayers || imported.annexes !== cached.annexes) return false;
  if (imported.damageStages !== cached.damageStages) return false;
  if (cached.bodyFrame && (cached.bodyFrame.w !== cached.bodyFw || cached.bodyFrame.h !== cached.bodyFh)) return false;
  if (cached.outlineFrame && (cached.outlineFrame.w !== cached.outlineFw || cached.outlineFrame.h !== cached.outlineFh)) return false;

  const bodyMat = view.body.mesh.material as THREE.MeshBasicMaterial;
  if (bodyMat.color.r !== 1 || bodyMat.color.g !== 1 || bodyMat.color.b !== 1 || bodyMat.opacity !== cached.bodyOpacity) {
    return false;
  }

  const residency = assets.spriteResidency;
  const now = residency ? residency.currentTime() : 0;
  const shouldTouch = residency !== undefined
    && (view.textureRefreshResidency !== residency
      || view.textureRefreshEvictions !== residency.evictionCount
      || now - (view.textureRefreshAt ?? -Infinity) >= residency.touchIntervalMs);

  const bound = cached.boundPieces;
  const textures = assets.textures;
  for (let i = 0, len = bound.length; i < len; i++) {
    const entry = bound[i];
    if (entry.piece.pendingTexture) return false;
    const liveTex = textures.get(entry.image);
    if (liveTex !== entry.texture) return false;
    if (!entry.contour && !entry.piece.mesh.visible) return false;
    if (shouldTouch) residency!.touch(entry.image);
  }
  if (shouldTouch) {
    view.textureRefreshResidency = residency;
    view.textureRefreshEvictions = residency!.evictionCount;
    view.textureRefreshAt = now;
  }

  motion?.commit();
  view.soundPose = cached.soundPose;
  if (cached.isUnit) {
    view.outline.mesh.visible = false;
    if (view.layerOutlines) {
      for (let i = 0; i < view.layerOutlines.length; i++) view.layerOutlines[i].mesh.visible = false;
    }
  }
  return true;
}

function tryUpdateStaticResourceFast(
  view: EntityView,
  assets: ContentAssets,
  state: ReadonlyGameState,
  entity: Entity,
  raise: number,
  sample: Point,
): boolean {
  const cached = staticResourcePoseCache.get(view);
  if (!cached || cached.assets !== assets || view.fallback) return false;
  if (entity.id !== cached.id || entity.owner !== 0 || entity.dead) return false;
  if (entity.resourceKind !== cached.resourceKind || entity.node !== cached.node) return false;
  if (sample.x !== cached.x || sample.y !== cached.y || raise !== cached.raise) return false;
  if ((state.matchSeed ?? 0) !== cached.matchSeed) return false;
  if (treeIsFelled(state, entity) !== cached.felled) return false;
  if (assets.entities[cached.importedKey] !== cached.imported) return false;
  const imported = cached.imported;
  if (imported.animations[cached.animName] !== cached.animation || cached.animation.frameSeconds !== 0) return false;
  if ((cached.animation.alpha ?? 1) !== cached.alpha) return false;
  if (imported.atlases[cached.animName] !== cached.bodyAtlas) return false;
  if (imported.atlases[cached.shadowAtlasKey] !== cached.shadowAtlas) return false;
  if (imported.animationLayers || imported.annexes?.length || imported.atlases.leap) return false;
  const shadowStrength = assets.shadows?.strength ?? 1;
  const shadowColor = assets.shadows?.color ?? DEFAULT_SHADOW_COLOR;
  if (shadowStrength !== cached.shadowStrength
    || shadowColor[0] !== cached.shadowR || shadowColor[1] !== cached.shadowG || shadowColor[2] !== cached.shadowB) {
    return false;
  }
  const bodyFrame = cached.bodyAtlas.frames[Math.min(cached.frameIndex, cached.bodyAtlas.frames.length - 1)];
  const bodyPage = bodyFrame && atlasPage(cached.bodyAtlas, bodyFrame);
  if ((bodyPage && bodyFrame && bodyFrame.w > 0 && bodyFrame.h > 0 ? bodyPage.image : undefined) !== cached.bodyImage) return false;
  if (bodyFrame && bodyPage) {
    if (bodyPage.size[0] !== cached.bodyAtlasW || bodyPage.size[1] !== cached.bodyAtlasH
      || (cached.bodyAtlas.scale ?? 1) !== cached.bodyScale
      || bodyFrame.x !== cached.bodyFx || bodyFrame.y !== cached.bodyFy
      || bodyFrame.w !== cached.bodyFw || bodyFrame.h !== cached.bodyFh
      || bodyFrame.cx !== cached.bodyFcx || bodyFrame.cy !== cached.bodyFcy) return false;
  }
  const bodyMat = view.body.mesh.material as THREE.MeshBasicMaterial;
  if (bodyMat.color.r !== 1 || bodyMat.color.g !== 1 || bodyMat.color.b !== 1 || view.body.pendingTexture) return false;
  if (cached.bodyImage) {
    const bodyTex = spriteTexture(assets, cached.bodyImage);
    if (!bodyTex || bodyMat.map !== bodyTex || !view.body.mesh.visible) return false;
  } else if (view.body.mesh.visible) {
    return false;
  }
  const shadowFrame = cached.shadowAtlas?.frames[Math.min(cached.frameIndex, cached.shadowAtlas.frames.length - 1)];
  const shadowPage = cached.shadowAtlas && shadowFrame ? atlasPage(cached.shadowAtlas, shadowFrame) : undefined;
  const expectedShadowImage = shadowPage && shadowFrame && shadowFrame.w > 0 && shadowFrame.h > 0 ? shadowPage.image : undefined;
  if (expectedShadowImage !== cached.shadowImage || view.shadow.pendingTexture) return false;
  if (shadowFrame && shadowPage && cached.shadowAtlas) {
    if (shadowPage.size[0] !== cached.shadowAtlasW || shadowPage.size[1] !== cached.shadowAtlasH
      || (cached.shadowAtlas.scale ?? 1) !== cached.shadowScale
      || shadowFrame.x !== cached.shadowFx || shadowFrame.y !== cached.shadowFy
      || shadowFrame.w !== cached.shadowFw || shadowFrame.h !== cached.shadowFh
      || shadowFrame.cx !== cached.shadowFcx || shadowFrame.cy !== cached.shadowFcy) return false;
  }
  if (cached.shadowImage) {
    const boundShadow = view.shadow.mapNode
      ? view.shadow.mapNode.value
      : (view.shadow.mesh.material as THREE.MeshBasicMaterial).map;
    const shadowTex = spriteTexture(assets, cached.shadowImage);
    if (!shadowTex || boundShadow !== shadowTex || !view.shadow.mesh.visible) return false;
  } else if (view.shadow.mesh.visible) {
    return false;
  }
  view.soundPose = cached.soundPose;
  return true;
}

export function updateEntityView(
  view: EntityView,
  assets: ContentAssets | undefined,
  state: ReadonlyGameState,
  entity: Entity,
  time: number,
  hasGarrison = hasGarrisonFlag(entity),
  sample = entity.position,
  motionTime = time,
): void {
  const unit = isUnit(entity.kind);
  const motion = unit ? view.motion ??= new UnitMotion() : undefined;
  if (motion) view.facing = motion.update(state, entity, sample, motionTime, view.facing);
  const facing = motion?.displayFacing ?? view.facing;
  const position = motion?.position ?? sample;
  let depth = isoDepth(position.x, position.y);
  let raise = interpolatedElevationAt(state, position.x, position.y) * ELEVATION_PIXELS;
  if (entity.kind === 'resource' && assets && !hasGarrison && !view.garrisonFlags?.length) {
    if (tryUpdateStaticResourceFast(view, assets, state, entity, raise, sample)) return;
  } else if (entity.kind !== 'farm' && assets) {
    if (tryUpdateEntityPoseFast(view, assets, state, entity, time, motionTime, hasGarrison, position, raise, facing, motion)) {
      return;
    }
  }
  entityPoseCache.delete(view);
  if (staticResourcePoseCache.delete(view) || !view.group.matrixWorldAutoUpdate) {
    setViewMatricesFrozen(view, false);
  }
  view.soundPose = undefined;
  let shadowChanged = false;
  // A new animation may have no contour. Do not leave the previous animation
  // eligible for updateOcclusion to revive after its texture expires.
  const clearOutlines = () => {
    retirePiece(view.outline);
    retirePieces(view.layerOutlines);
  };
  const retirePackGhost = () => {
    if (view.packGhost) {
      retirePiece(view.packGhost.body);
      retirePiece(view.packGhost.color);
    }
  };
  const retireAllExtraShadows = () => {
    if (retirePieces(view.annexShadows)) shadowChanged = true;
    if (retirePieces(view.layerShadows)) shadowChanged = true;
  };
  const packing = packingProgress(state, entity);
  if (!packing) {
    view.packStage = undefined;
    retirePackGhost();
  }
  const coherentUnit = !!assets && !view.fallback && unit && !entity.dead;
  if (!coherentUnit) clearOutlines();
  retirePieces(view.layerDamage);
  // Buildings can carry both annexes and extra graphic layers. Retire the
  // previous pose's body/colour pieces even when death has no body atlas.
  // Shadow pieces are retired lazily per-slot (or on early return) so unchanged
  // shadows never flicker visible -> false -> true and falsely dirty the pass.
  if (!coherentUnit) {
    retirePieces(view.annexes);
    retirePieces(view.annexColors);
  }
  updateGarrisonFlags(view, assets, state, entity, time, hasGarrison);
  if (entity.kind === 'farm') {
    retireAllExtraShadows();
    if (shadowChanged) bumpShadowVersion(view);
    updateFarmView(view, assets, state, entity);
    return;
  }
  // A cleared resource (such as a felled tree removed when a building
  // foundation is placed over it) carries `dead: true`, `amount: 0`, and
  // `decayTicks: 0`: hide its sprite immediately instead of drawing a stump
  // or fallback shape through the foundation (#452).
  if (entity.kind === 'resource' && entity.dead && entity.decayTicks !== undefined
    && entity.decayTicks <= 0 && (entity.amount ?? 0) <= 0) {
    if (retirePiece(view.shadow)) shadowChanged = true;
    retireAllExtraShadows();
    for (const piece of [view.body, view.color, view.outline, ...view.annexes, ...view.annexColors,
      ...(view.layerOutlines ?? [])]) {
      retirePiece(piece);
    }
    if (shadowChanged) bumpShadowVersion(view);
    if (assets) recordTextureRefresh(view, assets, hasAnyPendingTexture(view));
    return;
  }
  if (view.fallback || !assets) {
    view.occluderTopPiece = 0.25;
    retireAllExtraShadows();
    if (shadowChanged) bumpShadowVersion(view);
    retirePackGhost();
    const iso = elevatedWorldToIso(state, position.x, position.y);
    const fallbackMaterial = view.body.mesh.material as THREE.MeshBasicMaterial;
    if (unit && unitRulesForEntity(state, entity).unpacked) {
      const baseSize = Math.max(18, entity.radius * 2 * 48);
      if (packing) {
        const stage = packingFrameInDirection(packing.progress, packing.unpacking, 3);
        const deploy = packing.unpacking ? packing.progress : 1 - packing.progress;
        const env = Math.sin(packing.progress * Math.PI);
        const heave = Math.abs(Math.sin(packing.progress * Math.PI * 6)) * env * 4;
        const w = baseSize * (0.85 + 0.30 * deploy);
        const h = baseSize * (0.75 + 0.65 * deploy);
        view.body.mesh.scale.set(w, h, 1);
        view.body.mesh.position.set(iso.x, iso.y + h / 2 + heave, 0);
        fallbackMaterial.opacity = 0.85 + 0.15 * Math.cos(packing.progress * Math.PI * 6) * env;
        view.packStage = stage;
        view.frameIndex = stage;
        view.animationState = `${entity.unpacked ? `${entity.kind}-unpacked` : entity.kind}/pack-fallback`;
      } else {
        const deploy = entity.unpacked ? 1 : 0;
        const w = baseSize * (0.85 + 0.30 * deploy);
        const h = baseSize * (0.75 + 0.65 * deploy);
        view.body.mesh.scale.set(w, h, 1);
        view.body.mesh.position.set(iso.x, iso.y + h / 2, 0);
        fallbackMaterial.opacity = entity.dead ? 0.4 : 1;
        view.packStage = undefined;
      }
      view.body.mesh.renderOrder = spriteLayerOrder(depth);
      return;
    }
    view.body.mesh.position.set(iso.x, iso.y + view.body.mesh.scale.y / 2, 0);
    view.body.mesh.renderOrder = spriteLayerOrder(depth);
    if (isBuilding(entity.kind)) {
      const baseColor = PLAYER_COLORS[entity.owner] ?? 0xffffff;
      if (entity.dead) {
        fallbackMaterial.opacity = 0.4;
      } else if (entity.buildProgress !== undefined) {
        fallbackMaterial.opacity = 0.55 + 0.3 * constructionStage(entity.buildProgress).fraction;
        fallbackMaterial.color.set(baseColor);
      } else {
        fallbackMaterial.opacity = 1;
        fallbackMaterial.color.set(fallbackBuildingDamageTint(buildingDamageTier(entity), baseColor));
      }
    } else {
      fallbackMaterial.opacity = entity.dead ? 0.4 : 1;
    }
    return;
  }

  const traveling = !!state.attackMotionVersion && !!motion?.translating && !entity.dead;
  const cooldown = entity.attackCooldown ?? 0;
  if (motion?.snapped || entity.attackWindup !== undefined || cooldown > (view.lastAttackCooldown ?? cooldown)) {
    view.swingBroken = false;
  }
  view.lastAttackCooldown = cooldown;
  if (entity.attackWindup === undefined && (entity.activity !== 'attacking' || traveling)) {
    view.swingBroken = true;
  }
  const choice = chooseAnimation(state, entity, traveling);
  // A snapshot from before the seed was kept has none; the roll still holds.
  const salt = state.matchSeed ?? 0;
  choice.key = artKey(assets, entity, choice.key, salt);
  if (!assets.entities[choice.key]) choice.key = artKey(assets, entity, entityKey(entity), salt);
  let imported = assets.entities[choice.key];
  // A task may have no laden sheet or no walk of its own. Prefer walking
  // with the same tools, then the unit's own walk, to sliding its idle pose.
  const locomotion = state.attackMotionVersion && isLocomotion(choice.name);
  if (locomotion && (!imported?.animations[choice.name] || !imported.atlases[choice.name])) {
    choice.name = 'walk';
    if (!imported?.animations.walk || !imported.atlases.walk) {
      choice.key = artKey(assets, entity, entityKey(entity), salt);
      imported = assets.entities[choice.key];
    }
  }
  // What is left behind is a chain in the DAT: the dying graphic plays once,
  // then the dead unit's own art lies there — a corpse rotting, a felled tree
  // reduced to its stump. Switch when the first has played out.
  let deathElapsed: number | undefined;
  let dyingSeconds = 0;
  if (entity.dead) {
    view.diedAt ??= time;
    const dying = imported?.animations[choice.name]
      ?? imported?.animations[ageChain(state, entity, 'death').find(name => imported.animations[name]) ?? 'death'];
    const played = dying ? dying.frames * dying.frameSeconds : 0;
    dyingSeconds = played;
    deathElapsed = corpseAgeSeconds(state, entity) ?? time - view.diedAt;
    const decay = ageChain(state, entity, 'decay').find(name => imported?.atlases[name]);
    if (decay && deathElapsed >= played) choice.name = decay;
  } else {
    view.diedAt = undefined;
  }
  const deathEffect = entity.dead && imported?.deathEffect ? assets.particles?.[imported.deathEffect] : undefined;
  if (deathEffect) {
    const elapsed = deathElapsed ?? 0;
    const deathAnimation = imported?.animations[choice.name];
    if (deathAnimation) view.soundPose = {
      key: `${choice.key}/death-effect`, direction: directionIndex(facing, deathAnimation.directions),
      frame: Math.min(deathAnimation.frames - 1,
        Math.floor(elapsed / (deathAnimation.frameSeconds || 0.1))), animation: deathAnimation,
    };
    const duration = deathEffect.cycleSeconds[1];
    const frame = Math.min(deathEffect.atlas.framesInFile - 1,
      Math.floor(elapsed / duration * deathEffect.atlas.framesInFile));
    view.frameIndex = frame;
    view.animationState = `${choice.key}/death-effect/${imported!.deathEffect}`;
    applyFrame(view.body, assets, deathEffect.atlas, frame, position, 0xffffff, raise);
    view.body.mesh.renderOrder = spriteLayerOrder(depth, 9);
    if (elapsed >= duration) view.body.mesh.visible = false;
    if (retirePiece(view.shadow)) shadowChanged = true;
    retirePiece(view.color);
    retirePiece(view.outline);
    retireAllExtraShadows();
    if (shadowChanged) bumpShadowVersion(view);
    recordTextureRefresh(view, assets, hasAnyPendingTexture(view));
    return;
  }
  // An attack plays once per swing, on the simulation's own clock: the frame
  // is where the swing is, so the stone leaves the arm at the DAT's frame,
  // and once the art has played out the unit stands until the next swing
  // (issue #72). Without swing timing -- a fallback unit mid-order -- the
  // view's clock stands in as before.
  // The one place the view hands its read-only state to a simulation helper
  // typed on the mutable one; `swingSeconds` only reads.
  if (state.attackMotionVersion && choice.name.startsWith('attack') && entity.activity === 'attacking'
    && entity.attackWindup === undefined && (entity.attackCooldown ?? 0) > 0 && view.swingBroken) {
    // Once a post-release follow-through is interrupted by pursuit or catch-up
    // walking, never pop back into late swing frames at the new tile (#376).
    choice.name = 'idle';
  }
  if (choice.name.startsWith('attack') && choice.name !== 'attack'
    && (!imported?.animations[choice.name] || !imported?.atlases[choice.name])) {
    choice.name = 'attack';
  }
  let swing = choice.name.startsWith('attack') ? swingSeconds(state as GameState, entity) : undefined;
  if (swing !== undefined) {
    const attack = imported?.animations[choice.name];
    if (attack && swing >= attack.frames * (attack.frameSeconds > 0 ? attack.frameSeconds : 0.1)) {
      choice.name = 'idle';
      swing = undefined;
    }
  }
  const simTime = gameTimeSeconds(state as GameState);
  let animation: AnimationInfo | undefined = imported?.animations[choice.name];
  let atlas: Atlas | undefined = imported?.atlases[choice.name];
  interface PackFallbackPose {
    stateKey: string;
    stage: number;
    primaryAlpha: number;
    primaryScaleY: number;
    liftPx: number;
    secondary?: ImportedEntity;
    secondaryAlpha: number;
    secondaryScaleY: number;
  }
  let packFallback: PackFallbackPose | undefined;
  if (choice.name === 'pack' && packing) {
    // Both packed and unpacked DAT units share `animations.pack` (graphic 137);
    // if only one carries it in a custom fixture, borrow the sibling's `pack`.
    if (!animation || !atlas) {
      const siblingBase = entity.unpacked ? entityKey(entity) : `${entityKey(entity)}-unpacked`;
      const siblingKey = artKey(assets, entity, siblingBase, salt);
      const sibling = assets.entities[siblingKey];
      if (sibling?.animations.pack && sibling.atlases.pack) {
        choice.key = siblingKey;
        imported = sibling;
        animation = sibling.animations.pack;
        atlas = sibling.atlases.pack;
      }
    }
    if (animation && atlas) {
      retirePackGhost();
    } else {
      // Pre-regen manifest fallback: cross-fade packed <-> unpacked poses with
      // ground-anchored assembly staging so trebuchets visibly animate through
      // the full 11.1 s unpack/repack even before `animations.pack` publishes.
      const basePackKey = choice.key;
      const stage = packingFrameInDirection(packing.progress, packing.unpacking, 3);
      const p = packing.progress;
      const tRaw = Math.max(0, Math.min(1, (p - 0.1) / 0.8));
      const toWeight = tRaw * tRaw * (3 - 2 * tRaw);
      const fromAlpha = Math.max(0, Math.min(1, 1 - Math.pow(toWeight, 1.4)));
      const toAlpha = Math.max(0, Math.min(1, Math.pow(toWeight, 0.75)));
      const env = Math.sin(p * Math.PI);
      const crank = Math.sin(p * Math.PI * 6) * env;
      const liftPx = Math.abs(crank) * 3.5;
      const fromScaleY = 1 - 0.12 * toWeight + crank * 0.03;
      const toScaleY = 0.82 + 0.18 * toWeight + crank * 0.03;
      const fromArtKey = artKey(assets, entity, packing.unpacking ? entityKey(entity) : `${entityKey(entity)}-unpacked`, salt);
      const toArtKey = artKey(assets, entity, packing.unpacking ? `${entityKey(entity)}-unpacked` : entityKey(entity), salt);
      const fromImported = assets.entities[fromArtKey] ?? imported;
      const toImported = assets.entities[toArtKey];
      const useTargetPrimary = p >= 0.5 && !!toImported?.animations.idle && !!toImported.atlases.idle;
      const primaryImported = useTargetPrimary ? toImported! : fromImported;
      const secondaryImported = useTargetPrimary ? fromImported : toImported;
      choice.name = 'idle';
      imported = primaryImported;
      animation = primaryImported?.animations.idle;
      atlas = primaryImported?.atlases.idle;
      packFallback = {
        stateKey: `${basePackKey}/pack-fallback`,
        stage,
        primaryAlpha: secondaryImported && secondaryImported !== primaryImported
          ? (useTargetPrimary ? toAlpha : fromAlpha) : 1,
        primaryScaleY: useTargetPrimary ? toScaleY : fromScaleY,
        liftPx,
        secondary: secondaryImported && secondaryImported !== primaryImported ? secondaryImported : undefined,
        secondaryAlpha: useTargetPrimary ? fromAlpha : toAlpha,
        secondaryScaleY: useTargetPrimary ? fromScaleY : toScaleY,
      };
      view.packStage = stage;
    }
  } else {
    retirePackGhost();
  }
  // An age's idle falls back through the older ages before the base art, so a
  // building the DAT restyles only at the Castle Age keeps its Dark Age
  // picture through the Feudal one instead of losing it (issue #13). Its
  // collapse falls back the same way (issue #61).
  const aged = (!animation || !atlas) ? AGED_NAME.exec(choice.name) : null;
  if (aged) {
    for (const name of ageChain(state, entity, aged[1])) {
      if (imported?.animations[name] && imported?.atlases[name]) {
        choice.name = name;
        animation = imported.animations[name];
        atlas = imported.atlases[name];
        break;
      }
    }
  }
  // A task's second graphic falls back to its first: a farm going up under
  // content without the sowing sheet is still a building going up.
  if ((!animation || !atlas) && choice.name === 'work-farm') {
    choice.name = 'work';
    animation = imported?.animations['work'];
    atlas = imported?.atlases['work'];
  }
  if (!animation || !atlas) {
    // Idle is the right stand-in for a missing walk or attack. It is the wrong
    // one for something that has died: a worked-out forage bush has no death
    // and leaves nothing (the DAT gives it no dying graphic at all), and
    // drawing its living self there is worse than drawing nothing (issue #12).
    if (entity.dead) {
      if (retirePiece(view.shadow)) shadowChanged = true;
      retireAllExtraShadows();
      for (const piece of [view.body, view.color, view.outline, ...view.annexes, ...view.annexColors,
        ...(view.layerOutlines ?? [])]) {
        retirePiece(piece);
      }
      if (shadowChanged) bumpShadowVersion(view);
      recordTextureRefresh(view, assets, hasAnyPendingTexture(view));
      return;
    }
    if (locomotion && motion) {
      // No task or base walk exists. Don't drag an idle frame through the
      // correction, or hold a clickable unit at a stale anchor indefinitely.
      choice.name = 'idle';
      if (motion.translating) {
        motion.snapTo(entity.position);
        depth = isoDepth(position.x, position.y);
        raise = interpolatedElevationAt(state, position.x, position.y) * ELEVATION_PIXELS;
        updateGarrisonFlags(view, assets, state, entity, time, hasGarrison);
      }
    }
    // A missing attack clip stands in as idle on the view clock, not frozen on
    // the swing clock (#376): drop the swing so the idle loop keeps playing.
    if (choice.name.startsWith('attack')) { choice.name = 'idle'; swing = undefined; }
    animation = imported?.animations['idle'];
    atlas = imported?.atlases['idle'];
  }
  if (!animation || !atlas) {
    clearOutlines();
    retireAllExtraShadows();
    if (shadowChanged) bumpShadowVersion(view);
    view.body.mesh.visible = false;
    recordTextureRefresh(view, assets, hasAnyPendingTexture(view));
    return;
  }

  const stateKey = packFallback?.stateKey ?? `${choice.key}/${choice.name}`;
  if (view.animationState !== stateKey) {
    view.animationState = stateKey;
    view.animationStartedAt = time;
  }
  const elapsed = deathElapsed === undefined ? time - (view.animationStartedAt ?? time)
    : choice.name.startsWith('decay') ? Math.max(0, deathElapsed - dyingSeconds) : deathElapsed;

  let visualSwing = swing !== undefined ? swing + swingSubTickOffset(state, time, motionTime) : undefined;

  // Pre-warm every page of the active direction on multi-page animations (e.g.
  // trebuchet-unpacked/attack) and proactively warm unpacked idle/attack while
  // unpacking so cold pages load during windup/setup instead of mid-swing (#466).
  prewarmActiveDirection(view, assets, entity, imported, choice.name, animation, atlas, facing, salt, !!packing?.unpacking);

  let frameIndex: number;
  if (choice.name === 'pack' && packing) {
    const framesPerDirection = Math.max(1, animation.frames);
    const directionsInFile = Math.max(1, Math.floor(atlas.framesInFile / framesPerDirection));
    const direction = directionIndex(facing, animation.directions) % directionsInFile;
    const frameInDirection = packingFrameInDirection(packing.progress, packing.unpacking, framesPerDirection);
    frameIndex = direction * framesPerDirection + frameInDirection;
    view.packStage = frameInDirection;
  } else if (isWallKind(entity.kind) && choice.name === 'idle') {
    frameIndex = Math.min(atlas.framesInFile - 1, wallShape(state, entity));
  } else if (choice.name === 'construction') {
    // Ahead of the variation rule: a foundation's frames are the stages of
    // going up, and the palisade's three of them would otherwise read as
    // three different foundations. Directional walls (`4f x 5d`) keep their
    // own `wallShape` orientation across all construction stages (#466).
    if (isWallKind(entity.kind) && animation.directions > 1 && animation.frames > 1) {
      const dirsInFile = Math.max(1, Math.floor(atlas.framesInFile / animation.frames));
      const shape = Math.max(0, Math.min(dirsInFile - 1, wallShape(state, entity)));
      frameIndex = shape * animation.frames + constructionFrameIndex(entity.buildProgress, animation.frames);
    } else {
      frameIndex = constructionFrameIndex(entity.buildProgress, atlas.framesInFile);
    }
  } else if (entity.kind === 'resource' && animation.frameSeconds > 0) {
    // A fish is the one node that moves: ninety frames on the DAT's clock,
    // each school started at its own frame so the sea does not swim in step.
    frameIndex = (entity.id + Math.floor(elapsed / animation.frameSeconds)) % Math.max(1, animation.frames);
  } else if (entity.kind === 'resource' || isVariantArt(entity, animation)) {
    // Angle count encodes art variations for scenery; hash spatial position + id
    // + match seed so row-ordered forests never form diagonal colour stripes (#424).
    frameIndex = sceneryVariantIndex(entity.id, position.x, position.y, salt, atlas.framesInFile);
  } else {
    const framesPerDirection = animation.frames;
    const directionsInFile = Math.max(1, Math.floor(atlas.framesInFile / framesPerDirection));
    const direction = isBuilding(entity.kind) && directionsInFile > 1
      ? sceneryVariantIndex(entity.id, position.x, position.y, salt, directionsInFile)
      : directionIndex(facing, animation.directions) % directionsInFile;
    const frameSeconds = animation.frameSeconds > 0 ? animation.frameSeconds : 0.1;
    // Carcass art follows food left, whether gathered or spoiled, so it stays
    // recognisable while it is still worth gathering.
    const eaten = choice.name === 'decay' ? decayFraction(state, entity) : undefined;
    let frameInDirection = eaten !== undefined
      ? Math.floor(eaten * framesPerDirection)
      : Math.floor((visualSwing ?? elapsed) / frameSeconds);
    // Neither a death nor a corpse loops: both hold their last frame. Nor
    // does a swing the simulation is timing.
    if (choice.name.startsWith('death') || choice.name.startsWith('decay') || swing !== undefined) {
      frameInDirection = Math.min(frameInDirection, framesPerDirection - 1);
    }
    else frameInDirection %= framesPerDirection;
    frameIndex = direction * framesPerDirection + frameInDirection;
  }

  // The imported player-colour mask carries ownership, so the body itself is
  // drawn untinted.
  const tint = 0xffffff;

  // Cold pages used to hide each piece independently: the first idle -> walk
  // transition blinked the body off, and the colour could arrive a frame later.
  // Request every layer of this pose together and keep the previous complete
  // pose until they all arrive. Only retained locomotion can travel (#381).
  let usedUnpackedIdleFallback = false;
  if (coherentUnit) {
    let ready = true;
    const request = (sheet: Atlas | undefined, index: number) => {
      const frame = sheet?.frames[Math.min(index, sheet.frames.length - 1)];
      if (sheet && frame && frame.w > 0 && frame.h > 0) {
        if (!spriteTexture(assets, atlasPage(sheet, frame).image)) ready = false;
      }
    };
    const requestLayers = (name: string, index: number) => {
      request(imported?.atlases[name], index);
      request(imported?.atlases[`${name}-shadow`], index);
      if (entity.owner !== 0) request(imported?.atlases[`${name}-playercolor`], index);
      // Contours are optional occlusion feedback; their pending/empty-frame
      // lifecycle stays independent of the visible pose.
    };
    request(atlas, frameIndex);
    requestLayers(choice.name, frameIndex);
    for (const layer of imported?.animationLayers?.[choice.name]?.slice(1) ?? []) {
      const anim = imported!.animations[layer.animation], sheet = imported!.atlases[layer.animation];
      if (anim && sheet) {
        const continuous = !entity.dead && anim.frames > animation.frames;
        const layerClock = continuous ? time : (visualSwing ?? elapsed);
        const layerClamp = continuous ? false : swing !== undefined;
        requestLayers(layer.animation, layerFrameIndex(anim, sheet, facing, layerClock, layerClamp));
      }
    }
    // Deployed siege engines (e.g. unpacked trebuchet) whose multi-page attack
    // atlas is still cold must not hold onto a stale packed/pack pose while
    // firing if the compact unpacked idle sheet is already resident (#463).
    if (!ready && entity.unpacked && !packing && choice.name !== 'idle'
      && (view.poseArtKey !== choice.key || view.poseAnimation === 'pack')) {
      const idleAnim = imported?.animations.idle;
      const idleAtlas = imported?.atlases.idle;
      if (idleAnim && idleAtlas) {
        const idleFrames = Math.max(1, idleAnim.frames);
        const idleDirs = Math.max(1, Math.floor(idleAtlas.framesInFile / idleFrames));
        const idleIndex = (directionIndex(facing, idleAnim.directions) % idleDirs) * idleFrames;
        let idleReady = true;
        const probeIdle = (sheet: Atlas | undefined) => {
          const f = sheet?.frames[Math.min(idleIndex, sheet.frames.length - 1)];
          if (sheet && f && f.w > 0 && f.h > 0 && !spriteTexture(assets, atlasPage(sheet, f).image)) {
            idleReady = false;
          }
        };
        probeIdle(idleAtlas);
        probeIdle(imported?.atlases['idle-shadow']);
        if (entity.owner !== 0) probeIdle(imported?.atlases['idle-playercolor']);
        if (idleReady) {
          choice.name = 'idle';
          animation = idleAnim;
          atlas = idleAtlas;
          frameIndex = idleIndex;
          swing = undefined;
          visualSwing = undefined;
          usedUnpackedIdleFallback = true;
          ready = true;
        }
      }
    }
    if (!ready) {
      // Do not publish sound events for a cold pose whose pages are still
      // loading; view.soundStateKey / view.soundStartedAt advance only once
      // the pose is ready to draw (#400), while view.animationState stays
      // unchanged for residency/slope retention (#303, #350).
      view.soundPose = undefined;
      refreshEntityTextures(view, assets);
      if (state.attackMotionVersion && motion && !motion.snapped && view.poseAnimation
        && (!isLocomotion(view.poseAnimation) || !motion.canRetainWalk(view.facing))) {
        if (motion.translating) {
          view.facing = motion.hold(entity.position);
          updateGarrisonFlags(view, assets, state, entity, time, hasGarrison);
        }
        if (!motion.snapped) return;
        // Re-anchor every retained layer together, including slope and order.
        depth = isoDepth(position.x, position.y);
      }
      motion?.commit(false);
      if (motion && view.poseAnimation) {
        const before = elevatedWorldToIso(state, motion.previous.x, motion.previous.y);
        const anchor = elevatedWorldToIso(state, position.x, position.y);
        const dx = anchor.x - before.x;
        const dy = anchor.y - before.y;
        if (dx !== 0 || dy !== 0) {
          for (const piece of [view.body, view.color, view.shadow, view.outline,
            view.packGhost?.body, view.packGhost?.color,
            ...view.annexes, ...view.annexColors, ...(view.annexShadows ?? []), ...(view.layerShadows ?? []), ...(view.layerOutlines ?? [])]) {
            if (!piece) continue;
            piece.mesh.position.x += dx;
            piece.mesh.position.y += dy;
          }
          if (view.shadow.mesh.visible
            || view.annexShadows?.some(p => p.mesh.visible)
            || view.layerShadows?.some(p => p.mesh.visible)) {
            shadowChanged = true;
          }
        }
      }
      const nextShadowOrder = groundLayerOrder(500, depth);
      view.body.mesh.renderOrder = spriteLayerOrder(depth);
      view.color.mesh.renderOrder = spriteLayerOrder(depth, 1);
      if (view.shadow.mesh.renderOrder !== nextShadowOrder) {
        view.shadow.mesh.renderOrder = nextShadowOrder;
        if (view.shadow.mesh.visible) shadowChanged = true;
      }
      view.outline.mesh.renderOrder = contourLayerOrder(depth);
      for (const [index, piece] of view.annexes.entries()) piece.mesh.renderOrder = spriteLayerOrder(depth, 2 + index * 2);
      for (const [index, piece] of view.annexColors.entries()) piece.mesh.renderOrder = spriteLayerOrder(depth, 3 + index * 2);
      for (const piece of view.layerShadows ?? []) {
        if (piece.mesh.renderOrder !== nextShadowOrder) {
          piece.mesh.renderOrder = nextShadowOrder;
          if (piece.mesh.visible) shadowChanged = true;
        }
      }
      for (const piece of view.layerOutlines ?? []) piece.mesh.renderOrder = contourLayerOrder(depth);
      if (shadowChanged) bumpShadowVersion(view);
      return;
    }
    motion?.commit();
    view.poseAnimation = choice.name;
    view.poseArtKey = choice.key;
    clearOutlines();
  }

  if (view.soundStateKey !== stateKey) {
    view.soundStateKey = stateKey;
    view.soundStartedAt = time;
  }
  const soundElapsed = deathElapsed === undefined ? time - (view.soundStartedAt ?? time)
    : choice.name.startsWith('decay') ? Math.max(0, deathElapsed - dyingSeconds) : deathElapsed;
  const soundFrame = animation.frameSeconds > 0
    ? Math.floor((swing ?? soundElapsed) / animation.frameSeconds) : 0;
  view.soundPose = {
    key: `${stateKey}/${swing !== undefined ? Math.round((simTime - swing) / TICK_SECONDS) : view.soundStartedAt}`,
    frame: entity.dead || swing !== undefined ? Math.min(soundFrame, animation.frames - 1) : soundFrame,
    direction: directionIndex(facing, animation.directions), animation,
  };

  // Layer 0 of a composite animation (e.g. a stone or fortified gate's back
  // corner pillar) carries its own DAT screen-pixel offset, applied the same
  // way layers 1..N are in the composite loop below (#449).
  const primaryLayer = imported?.animationLayers?.[choice.name]?.[0];
  const primaryOffsetX = primaryLayer?.x ?? 0;
  const primaryOffsetY = primaryLayer?.y ? -primaryLayer.y : 0;

  // Imported shadow layer, anchored by its own hotspot like the body. Every
  // shadow draws below every body so entities never occlude each other's.
  const shadowAtlasKey = `${choice.name}-shadow`;
  const shadowAtlas = imported?.atlases[shadowAtlasKey];
  const shadowOrder = groundLayerOrder(500, depth);
  if (shadowAtlas && primaryLayer?.shadow !== false && !entity.dead) {
    if (applyFrame(view.shadow, assets, shadowAtlas, frameIndex, position, SHADOW_TINT_DEFERRED, raise, primaryOffsetX, primaryOffsetY)) {
      shadowChanged = true;
    }
    if (view.shadow.mesh.renderOrder !== shadowOrder) {
      view.shadow.mesh.renderOrder = shadowOrder;
      if (view.shadow.mesh.visible) shadowChanged = true;
    }
    if (configureShadow(view.shadow, assets) && view.shadow.mesh.visible) shadowChanged = true;
  } else {
    if (retirePiece(view.shadow)) shadowChanged = true;
  }

  applyFrame(view.body, assets, atlas, frameIndex, position, tint, raise, primaryOffsetX, primaryOffsetY);
  view.frameIndex = frameIndex;
  view.body.mesh.renderOrder = spriteLayerOrder(depth);
  (view.body.mesh.material as THREE.MeshBasicMaterial).opacity = animation.alpha ?? 1;
  // The leap over the school, on the same clock; its empty frames draw nothing.
  const leapAtlas = imported?.atlases['leap'];
  if (view.leap && leapAtlas && !entity.dead) {
    applyFrame(view.leap, assets, leapAtlas, frameIndex % leapAtlas.framesInFile, position, tint, raise);
    view.leap.mesh.renderOrder = spriteLayerOrder(depth, 2);
  } else if (view.leap) {
    view.leap.mesh.visible = false;
  }

  // Player colour: the DAT's mask layer marks the cloth that takes the owner's
  // colour, laid over the body at the same frame and hotspot. Gaia has none.
  const colorAtlas = imported?.atlases[`${choice.name}-playercolor`];
  if (colorAtlas && entity.owner !== 0 && !entity.dead) {
    // A ramp piece reads the colour from the palette, so it draws untinted;
    // without imported ramps the sheet is multiplied by the flat player colour.
    const colorTint = view.color.mapNode ? 0xffffff : PLAYER_COLORS[entity.owner];
    applyFrame(view.color, assets, colorAtlas, frameIndex, position, colorTint, raise, primaryOffsetX, primaryOffsetY);
    view.color.mesh.renderOrder = spriteLayerOrder(depth, 1);
    (view.color.mesh.material as THREE.MeshBasicMaterial).opacity =
      (entity.buildProgress !== undefined ? 0.85 : 1) * (animation.alpha ?? 1);
  } else {
    view.color.mesh.visible = false;
  }
  (view.body.mesh.material as THREE.MeshBasicMaterial).opacity =
    (entity.buildProgress !== undefined ? 0.85 : 1) * (animation.alpha ?? 1);

  if (packFallback) {
    const groundY = worldToIso(position.x, position.y).y + raise;
    const scaleAroundGround = (mesh: THREE.Mesh, sy: number, lift: number): void => {
      if (!mesh.visible) return;
      mesh.scale.y *= sy;
      mesh.position.y = groundY + (mesh.position.y - groundY) * sy + lift;
    };
    const primaryOpacity = packFallback.primaryAlpha * (animation.alpha ?? 1);
    (view.body.mesh.material as THREE.MeshBasicMaterial).opacity = primaryOpacity;
    scaleAroundGround(view.body.mesh, packFallback.primaryScaleY, packFallback.liftPx);
    if (view.color.mesh.visible) {
      (view.color.mesh.material as THREE.MeshBasicMaterial).opacity = primaryOpacity;
      scaleAroundGround(view.color.mesh, packFallback.primaryScaleY, packFallback.liftPx);
    }
    const sec = packFallback.secondary;
    const secAnim = sec?.animations.idle;
    const secAtlas = sec?.atlases.idle;
    if (sec && secAnim && secAtlas && packFallback.secondaryAlpha > 0.005) {
      if (!view.packGhost) {
        const ramp = assets.playerRamps.get(entity.owner);
        const ghostBody = makePiece();
        const ghostColor = ramp ? makeRampPiece(ramp) : makePiece();
        view.packGhost = { body: ghostBody, color: ghostColor };
        view.group.add(ghostBody.mesh, ghostColor.mesh);
      }
      const secFrames = Math.max(1, secAnim.frames);
      const secDirs = Math.max(1, Math.floor(secAtlas.framesInFile / secFrames));
      const secFrame = (directionIndex(facing, secAnim.directions) % secDirs) * secFrames;
      const secOpacity = packFallback.secondaryAlpha * (secAnim.alpha ?? 1);
      applyFrame(view.packGhost.body, assets, secAtlas, secFrame, position, tint, raise);
      view.packGhost.body.mesh.renderOrder = spriteLayerOrder(depth, 1.2);
      (view.packGhost.body.mesh.material as THREE.MeshBasicMaterial).opacity = secOpacity;
      scaleAroundGround(view.packGhost.body.mesh, packFallback.secondaryScaleY, packFallback.liftPx);
      const secColorAtlas = sec.atlases['idle-playercolor'];
      if (secColorAtlas && entity.owner !== 0) {
        const colorTint = view.packGhost.color.mapNode ? 0xffffff : PLAYER_COLORS[entity.owner];
        applyFrame(view.packGhost.color, assets, secColorAtlas, secFrame, position, colorTint, raise);
        view.packGhost.color.mesh.renderOrder = spriteLayerOrder(depth, 1.4);
        (view.packGhost.color.mesh.material as THREE.MeshBasicMaterial).opacity = secOpacity;
        scaleAroundGround(view.packGhost.color.mesh, packFallback.secondaryScaleY, packFallback.liftPx);
      } else {
        retirePiece(view.packGhost.color);
      }
    } else {
      retirePackGhost();
    }
  }

  updateDamage(view, assets, state, entity, imported, choice.name, frameIndex, depth, time, raise, primaryOffsetX, primaryOffsetY);

  // The contour AoE2 shows through a building that hides a unit. It is
  // positioned every frame but stays hidden until `updateOcclusion` finds
  // something actually drawing in front of it.
  const outlineAtlas = imported?.atlases[`${choice.name}-outline`];
  if (outlineAtlas && view.outlineColor !== undefined && isUnit(entity.kind) && !entity.dead) {
    applyFrame(view.outline, assets, outlineAtlas, frameIndex, position, view.outlineColor, raise, primaryOffsetX, primaryOffsetY);
    // Above all bodies at every map depth. Visibility admits the whole entity;
    // ground fog remains below sprites and unseen units have no live view.
    view.outline.mesh.renderOrder = contourLayerOrder(depth);
  }
  view.outline.mesh.visible = false;

  const annexes = imported?.annexes ?? [];
  // Upgrading a ship can add masts/sails to the same entity id and view.
  const needed = annexes.length + (imported?.animationLayers?.[choice.name]?.length ?? 1) - 1;
  while (view.annexes.length < needed) {
    const piece = makePiece();
    const ramp = assets.playerRamps.get(entity.owner);
    const colorPiece = ramp ? makeRampPiece(ramp) : makePiece();
    view.annexes.push(piece); view.annexColors.push(colorPiece);
    view.group.add(piece.mesh, colorPiece.mesh);
  }
  if (entity.kind === 'resource' && entity.owner === 0 && !entity.dead
    && !hasGarrison && !view.garrisonFlags?.length && animation.frameSeconds === 0
    && imported && !imported.animationLayers && !annexes.length && !leapAtlas
    && !view.body.pendingTexture && !view.shadow.pendingTexture && view.soundPose) {
    const bodyFrame = atlas.frames[Math.min(frameIndex, atlas.frames.length - 1)];
    const bodyPage = bodyFrame && atlasPage(atlas, bodyFrame);
    const shadowFrame = shadowAtlas?.frames[Math.min(frameIndex, shadowAtlas.frames.length - 1)];
    const shadowPage = shadowAtlas && shadowFrame ? atlasPage(shadowAtlas, shadowFrame) : undefined;
    const shadowColor = assets.shadows?.color ?? DEFAULT_SHADOW_COLOR;
    staticResourcePoseCache.set(view, {
      assets,
      importedKey: choice.key,
      imported,
      animName: choice.name,
      shadowAtlasKey: `${choice.name}-shadow`,
      animation,
      alpha: animation.alpha ?? 1,
      bodyAtlas: atlas,
      shadowAtlas,
      id: entity.id,
      resourceKind: entity.resourceKind,
      node: entity.node,
      felled: treeIsFelled(state, entity),
      matchSeed: state.matchSeed ?? 0,
      x: sample.x,
      y: sample.y,
      raise,
      shadowStrength: assets.shadows?.strength ?? 1,
      shadowR: shadowColor[0],
      shadowG: shadowColor[1],
      shadowB: shadowColor[2],
      frameIndex,
      bodyImage: view.body.textureImage,
      bodyAtlasW: bodyPage?.size[0] ?? 0,
      bodyAtlasH: bodyPage?.size[1] ?? 0,
      bodyScale: atlas.scale ?? 1,
      bodyFx: bodyFrame?.x ?? 0,
      bodyFy: bodyFrame?.y ?? 0,
      bodyFw: bodyFrame?.w ?? 0,
      bodyFh: bodyFrame?.h ?? 0,
      bodyFcx: bodyFrame?.cx ?? 0,
      bodyFcy: bodyFrame?.cy ?? 0,
      shadowImage: view.shadow.textureImage,
      shadowAtlasW: shadowPage?.size[0] ?? 0,
      shadowAtlasH: shadowPage?.size[1] ?? 0,
      shadowScale: shadowAtlas?.scale ?? 1,
      shadowFx: shadowFrame?.x ?? 0,
      shadowFy: shadowFrame?.y ?? 0,
      shadowFw: shadowFrame?.w ?? 0,
      shadowFh: shadowFrame?.h ?? 0,
      shadowFcx: shadowFrame?.cx ?? 0,
      shadowFcy: shadowFrame?.cy ?? 0,
      soundPose: view.soundPose,
    });
    setViewMatricesFrozen(view, true);
  }
  if (imported?.animationLayers) {
    view.layerShadows ??= []; view.layerOutlines ??= [];
    while (view.layerShadows.length < view.annexes.length) {
      const shadow = makeMaskPiece(), outline = makePiece();
      view.layerShadows.push(shadow); view.layerOutlines.push(outline);
      view.group.add(shadow.mesh, outline.mesh);
    }
    if (isBuilding(entity.kind)) {
      view.layerDamage ??= [];
      while (view.layerDamage.length < view.annexes.length) {
        const damage = makeMaskPiece();
        view.layerDamage.push(damage); view.group.add(damage.mesh);
      }
    }
  }
  // The town center's four annex pieces are upgraded by the same age
  // technology as the building itself, so each follows the same chain.
  const annexAge = isBuilding(entity.kind) ? ageChain(state, entity) : ['idle'];
  let hasAnimatedExtraLayers = false;
  let maxNonFlamePiece = 0;
  if (view.color.mesh.visible || view.color.pendingTexture) maxNonFlamePiece = Math.max(maxNonFlamePiece, 1);
  if (view.damage && (view.damage.mesh.visible || view.damage.pendingTexture)) {
    maxNonFlamePiece = Math.max(maxNonFlamePiece, 1.5);
  }
  if (view.garrisonColors) {
    for (let i = 0; i < view.garrisonColors.length; i++) {
      if (view.garrisonColors[i].mesh.visible || view.garrisonColors[i].pendingTexture) {
        maxNonFlamePiece = Math.max(maxNonFlamePiece, 2.1);
        break;
      }
    }
  }
  if (maxNonFlamePiece < 2 && view.garrisonFlags) {
    for (let i = 0; i < view.garrisonFlags.length; i++) {
      if (view.garrisonFlags[i].mesh.visible || view.garrisonFlags[i].pendingTexture) {
        maxNonFlamePiece = Math.max(maxNonFlamePiece, 2);
        break;
      }
    }
  }
  for (let index = 0, len = view.annexes.length; index < len; index++) {
    const piece = view.annexes[index];
    const shadowPiece = view.annexShadows?.[index];
    const layerShadowPiece = view.layerShadows?.[index];
    const layerIndex = index - annexes.length;
    const layer = layerIndex >= 0 ? imported?.animationLayers?.[choice.name]?.[layerIndex + 1] : undefined;
    if (layerIndex >= 0) {
      if (shadowPiece && retirePiece(shadowPiece)) shadowChanged = true;
      const colorPiece = view.annexColors[index];
      piece.mesh.visible = false;
      if (colorPiece) colorPiece.mesh.visible = false;
      const anim = layer && imported.animations[layer.animation];
      const sheet = layer && imported.atlases[layer.animation];
      if (!layer || !anim || !sheet) {
        if (layerShadowPiece && retirePiece(layerShadowPiece)) shadowChanged = true;
        continue;
      }
      if (anim.frameSeconds > 0 || anim.frames > 1) hasAnimatedExtraLayers = true;
      const continuous = !entity.dead && anim.frames > animation.frames;
      const layerClock = continuous ? time : (visualSwing ?? elapsed);
      const layerClamp = continuous ? false : (!!entity.dead || swing !== undefined);
      const frame = layerFrameIndex(anim, sheet, facing, layerClock, layerClamp);
      const pieceOrder = layer.belowBody ? -2 : 2 + index * 2;
      const order = spriteLayerOrder(depth, pieceOrder);
      applyFrame(piece, assets, sheet, frame, position, 0xffffff, raise, layer.x, -layer.y);
      piece.mesh.renderOrder = order;
      (piece.mesh.material as THREE.MeshBasicMaterial).opacity = anim.alpha ?? 1;
      if (piece.mesh.visible || piece.pendingTexture) maxNonFlamePiece = Math.max(maxNonFlamePiece, pieceOrder);
      const layerShadowSheet = imported.atlases[`${layer.animation}-shadow`];
      if (layerShadowPiece && layer.shadow !== false && layerShadowSheet && !entity.dead) {
        const wasDynamic = !!layerShadowPiece.dynamicShadow;
        const wasVisible = layerShadowPiece.mesh.visible;
        const nextDynamic = !view.dynamicShadow && anim.frames > 1 && anim.frameSeconds > 0;
        layerShadowPiece.dynamicShadow = nextDynamic;
        const frameChanged = applyFrame(layerShadowPiece, assets, layerShadowSheet, frame, position, SHADOW_TINT_DEFERRED, raise, layer.x, -layer.y);
        let orderChanged = false;
        if (layerShadowPiece.mesh.renderOrder !== shadowOrder) {
          layerShadowPiece.mesh.renderOrder = shadowOrder;
          if (layerShadowPiece.mesh.visible) orderChanged = true;
        }
        const configChanged = configureShadow(layerShadowPiece, assets) && layerShadowPiece.mesh.visible;
        if (!nextDynamic) {
          if (frameChanged || orderChanged || configChanged || (wasDynamic && layerShadowPiece.mesh.visible)) {
            shadowChanged = true;
          }
        } else if (!wasDynamic && wasVisible) {
          shadowChanged = true;
        }
      } else if (layerShadowPiece) {
        if (retirePiece(layerShadowPiece)) shadowChanged = true;
      }
      const layerOutlinePiece = view.layerOutlines?.[index];
      const layerOutlineSheet = imported.atlases[`${layer.animation}-outline`];
      if (layerOutlinePiece && layerOutlineSheet && !entity.dead && view.outlineColor !== undefined) {
        applyFrame(layerOutlinePiece, assets, layerOutlineSheet, frame, position, view.outlineColor, raise, layer.x, -layer.y);
        layerOutlinePiece.mesh.renderOrder = contourLayerOrder(depth);
        layerOutlinePiece.mesh.visible = false;
      }
      const mask = imported.atlases[`${layer.animation}-playercolor`];
      if (colorPiece && mask && entity.owner !== 0 && !entity.dead) {
        applyFrame(colorPiece, assets, mask, frame, position, colorPiece.mapNode ? 0xffffff : PLAYER_COLORS[entity.owner], raise, layer.x, -layer.y);
        colorPiece.mesh.renderOrder = spriteLayerOrder(depth, pieceOrder + 1);
        (colorPiece.mesh.material as THREE.MeshBasicMaterial).opacity = anim.alpha ?? 1;
        if (colorPiece.mesh.visible || colorPiece.pendingTexture) {
          maxNonFlamePiece = Math.max(maxNonFlamePiece, pieceOrder + 1);
        }
      }
      const lost = buildingDamageFraction(entity);
      const damage = view.layerDamage?.[index];
      const damageAtlas = imported.atlases[`${layer.animation}-damage`];
      if (damage && damageAtlas && lost > 0) {
        applyFrame(damage, assets, damageAtlas, frame, entity.position, 0x000000, raise, layer.x, -layer.y);
        damage.mesh.renderOrder = spriteLayerOrder(depth, pieceOrder + 1.5);
        (damage.mesh.material as THREE.MeshBasicMaterial).opacity = lost;
        if (damage.mesh.visible || damage.pendingTexture) {
          maxNonFlamePiece = Math.max(maxNonFlamePiece, pieceOrder + 1.5);
        }
      }
      continue;
    }
    if (layerShadowPiece && retirePiece(layerShadowPiece)) shadowChanged = true;
    const annex = annexes[index];
    const annexName = annexAge.find(name => annex?.atlases[`annex${index}-${name}`]) ?? 'idle';
    const annexAtlas = annex?.atlases[`annex${index}-${annexName}`];
    const colorPiece = view.annexColors[index];
    if (!annex || !annexAtlas || entity.buildProgress !== undefined || entity.dead) {
      piece.mesh.visible = false;
      if (colorPiece) colorPiece.mesh.visible = false;
      if (shadowPiece && retirePiece(shadowPiece)) shadowChanged = true;
      continue;
    }
    // Annex art is anchored by its own frame hotspot; the DAT misplacement
    // is display-order metadata here, not an additional world offset.
    const annexPieceOrder = 1 + index * 2;
    const order = spriteLayerOrder(depth, annexPieceOrder);
    applyFrame(piece, assets, annexAtlas, 0, entity.position, 0xffffff, raise);
    piece.mesh.renderOrder = order;
    if (piece.mesh.visible || piece.pendingTexture) maxNonFlamePiece = Math.max(maxNonFlamePiece, annexPieceOrder);
    // A mask fits only the art it was decoded with. The Asian Castle/Imperial
    // front pieces have no player-colour layer, and borrowing the Dark Age
    // mask drew stray bands across their roofs (#294).
    const annexColorAtlas = annex.atlases[`annex${index}-${annexName}-playercolor`];
    if (colorPiece && annexColorAtlas && entity.owner !== 0) {
      applyFrame(
        colorPiece, assets, annexColorAtlas, 0, entity.position,
        colorPiece.mapNode ? 0xffffff : PLAYER_COLORS[entity.owner], raise,
      );
      colorPiece.mesh.renderOrder = spriteLayerOrder(depth, 2 + index * 2);
      (colorPiece.mesh.material as THREE.MeshBasicMaterial).opacity = 1;
      if (colorPiece.mesh.visible || colorPiece.pendingTexture) {
        maxNonFlamePiece = Math.max(maxNonFlamePiece, 2 + index * 2);
      }
    } else if (colorPiece) {
      colorPiece.mesh.visible = false;
    }
    // Shadow layer for the annex, if available. Like entity shadows, these are
    // anchored by their own hotspot and drawn below every body.
    const annexShadowAtlas = annex.atlases[`annex${index}-${annexName}-shadow`];
    if (shadowPiece && annexShadowAtlas) {
      if (applyFrame(shadowPiece, assets, annexShadowAtlas, 0, entity.position, SHADOW_TINT_DEFERRED, raise)) {
        shadowChanged = true;
      }
      if (shadowPiece.mesh.renderOrder !== shadowOrder) {
        shadowPiece.mesh.renderOrder = shadowOrder;
        if (shadowPiece.mesh.visible) shadowChanged = true;
      }
      if (configureShadow(shadowPiece, assets) && shadowPiece.mesh.visible) shadowChanged = true;
    } else if (shadowPiece) {
      if (retirePiece(shadowPiece)) shadowChanged = true;
    }
  }
  view.occluderTopPiece = maxNonFlamePiece + 0.25;
  if (view.annexShadows) {
    for (let i = view.annexes.length; i < view.annexShadows.length; i++) {
      if (retirePiece(view.annexShadows[i])) shadowChanged = true;
    }
  }
  if (view.layerShadows) {
    for (let i = view.annexes.length; i < view.layerShadows.length; i++) {
      if (retirePiece(view.layerShadows[i])) shadowChanged = true;
    }
  }
  if (shadowChanged) bumpShadowVersion(view);
  const hasPending = hasAnyPendingTexture(view);
  recordTextureRefresh(view, assets, hasPending);

  // Cache settled living buildings and stationary same-frame units so unchanged
  // animation frames skip chooseAnimation / wallShape / applyFrame / updateDamage.
  if (!hasPending && !usedUnpackedIdleFallback && !entity.dead && !packing && !packFallback
    && !motion?.translating && !motion?.snapped
    && entity.kind !== 'resource' && !hasGarrison && !view.garrisonFlags?.length
    && (view.flameStage === undefined || view.flameStage < 0)
    && !hasAnimatedExtraLayers && !imported?.animationLayers && !leapAtlas && imported) {
    const boundPieces: BoundPieceEntry[] = [];
    let allBound = true;
    const collectBound = (p: Piece | undefined, contour = false) => {
      if (!p || !p.textureImage) return;
      if (!contour && !p.mesh.visible) return;
      const tex = assets.textures.get(p.textureImage);
      if (!tex) { allBound = false; return; }
      boundPieces.push({ piece: p, image: p.textureImage, texture: tex, contour });
    };
    collectBound(view.body);
    collectBound(view.shadow);
    collectBound(view.color);
    collectBound(view.damage);
    collectBound(view.outline, true);
    for (let i = 0; i < view.annexes.length; i++) collectBound(view.annexes[i]);
    for (let i = 0; i < view.annexColors.length; i++) collectBound(view.annexColors[i]);
    if (view.annexShadows) for (let i = 0; i < view.annexShadows.length; i++) collectBound(view.annexShadows[i]);
    if (view.layerShadows) for (let i = 0; i < view.layerShadows.length; i++) collectBound(view.layerShadows[i]);
    if (view.layerOutlines) for (let i = 0; i < view.layerOutlines.length; i++) collectBound(view.layerOutlines[i], true);
    if (view.layerDamage) for (let i = 0; i < view.layerDamage.length; i++) collectBound(view.layerDamage[i]);

    if (allBound) {
      const building = isBuilding(entity.kind);
      const wall = isWallKind(entity.kind);
      const isStaticFrame = isVariantArt(entity, animation)
        || (wall && choice.name === 'idle')
        || choice.name === 'construction'
        || (animation.frameSeconds === 0 && animation.frames <= 1);
      const framesPerDirection = Math.max(1, animation.frames);
      const frameSeconds = isStaticFrame ? 0 : (animation.frameSeconds > 0 ? animation.frameSeconds : 0.1);
      const orderTargetId = 'targetId' in entity.order ? entity.order.targetId : undefined;
      const orderTargetRef = orderTargetId !== undefined
        && (entity.order.kind === 'gather' || entity.order.kind === 'build' || entity.order.kind === 'attack')
        ? findStateEntityById(state, orderTargetId) : undefined;
      const shadowColor = assets.shadows?.color ?? DEFAULT_SHADOW_COLOR;
      const bodyFrame = atlas.frames[Math.min(frameIndex, atlas.frames.length - 1)];
      const outlineFrame = outlineAtlas?.frames[Math.min(frameIndex, outlineAtlas.frames.length - 1)];
      const damageKey = `${choice.name}-damage`;
      entityPoseCache.set(view, {
        assets,
        ownerCiv: assets.civilizationForOwner?.(entity.owner),
        importedKey: choice.key,
        imported,
        animName: choice.name,
        shadowKey: shadowAtlasKey,
        colorKey: `${choice.name}-playercolor`,
        outlineKey: `${choice.name}-outline`,
        damageKey,
        animation,
        bodyAtlas: atlas,
        shadowAtlas,
        colorAtlas,
        outlineAtlas,
        damageAtlas: imported.atlases[damageKey],
        animationLayers: imported.animationLayers,
        annexes: imported.annexes,
        damageStages: imported.damageStages,
        bodyFrame,
        bodyFw: bodyFrame?.w ?? 0,
        bodyFh: bodyFrame?.h ?? 0,
        outlineFrame,
        outlineFw: outlineFrame?.w ?? 0,
        outlineFh: outlineFrame?.h ?? 0,
        entityId: entity.id,
        kind: entity.kind,
        owner: entity.owner,
        ownerAge: entity.owner === 0 ? 0 : state.players[entity.owner]?.age ?? 0,
        matchSeed: salt,
        isUnit: unit,
        isBuilding: building,
        isWall: wall,
        x: position.x,
        y: position.y,
        raise,
        facing,
        hp: entity.hp,
        maxHp: entity.maxHp,
        buildProgress: entity.buildProgress,
        gateState: entity.gateState,
        unpacked: entity.unpacked,
        fpX: entity.footprint?.x,
        fpY: entity.footprint?.y,
        convertedRules: entity.convertedRules,
        activity: entity.activity,
        orderKind: entity.order.kind,
        orderTargetId,
        orderTargetRef,
        orderTargetKind: orderTargetRef?.kind,
        orderTargetResource: orderTargetRef?.resourceKind,
        orderTargetNode: orderTargetRef?.node,
        carryingKind: entity.carrying?.kind,
        carryingNode: entity.carrying?.node,
        carryingTask: entity.carrying?.task,
        carryingPositive: (entity.carrying?.amount ?? 0) > 0,
        attackCooldown: entity.attackCooldown,
        attackWindup: entity.attackWindup,
        attackWeapon: entity.attackWeapon,
        attackAnimation: entity.attackAnimation,
        relicsLen: entity.relics?.length ?? 0,
        swingBroken: view.swingBroken,
        attackMotionVersion: state.attackMotionVersion,
        isTimedSwing: swing !== undefined,
        baseSwing: swing ?? 0,
        frameSeconds,
        framesPerDirection,
        frameInDirection: frameIndex % framesPerDirection,
        soundFrame,
        soundPose: view.soundPose,
        bodyOpacity: (view.body.mesh.material as THREE.MeshBasicMaterial).opacity,
        shadowStrength: assets.shadows?.strength ?? 1,
        shadowR: shadowColor[0],
        shadowG: shadowColor[1],
        shadowB: shadowColor[2],
        stateTick: state.tick,
        entitiesRef: state.entities,
        entitiesLen: state.entities.length,
        nextId: state.nextId,
        boundPieces,
      });
    } else {
      entityPoseCache.delete(view);
    }
  } else {
    entityPoseCache.delete(view);
  }
}
