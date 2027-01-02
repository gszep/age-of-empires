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
import { corpseAgeSeconds, swingSeconds } from '../sim/game';
import { getSpatialEntities } from '../sim/visibility';
import { createTerrainPatch, interpolatedElevationAt, ELEVATION_PIXELS, elevatedWorldToIso, FOG_EXPLORED } from './world';
import { isDepletedFarm } from './fallow-farms';
import {
  buildingDamageTier,
  constructionFrameIndex,
  constructionStage,
  fallbackBuildingDamageTint,
} from './damage-fx';
import { contourLayerOrder, groundLayerOrder, projectileLayerOrder, rallyLayerOrder, spriteLayerOrder } from './render-order';
import { worldToIso, isoDepth, TILE_H } from './iso';
import type { Entity, GameState, Point, Projectile, ReadonlyGameState, DeepReadonly } from '../sim/types';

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
  patchTerrainSignature?: string;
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
  /** Last complete pose, distinct from an animation whose pages are pending. */
  poseAnimation?: string;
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
  texture.needsUpdate = true;
  return texture;
};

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
  const nodeMaterial = new THREE.MeshBasicNodeMaterial({
    transparent: true, depthWrite: false, depthTest: false,
  });
  nodeMaterial.colorNode = materialColor;
  nodeMaterial.opacityNode = mix(sheet.a, sheet.r, useRed).mul(materialOpacity);
  scopePageBindings(nodeMaterial, () => sheet.value);
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), nodeMaterial);
  mesh.visible = false;
  return { mesh, mapNode: sheet, useRedUniform: useRed };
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
  const key = profileArtKey(assets, entity.owner, entityKey(entity));
  const imported = assets?.entities[key];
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
  const view: EntityView = {
    group, owner: entity.owner, shadow, body, color, outline, annexes, annexColors,
    annexShadows: annexShadows.length > 0 ? annexShadows : undefined, leap, fallback: !imported,
    flames: [],
    facing: entity.owner === 2 ? Math.PI : 0,
    playerColor: playerColorHex(assets, entity.owner),
    outlineColor: outlineColorOf(assets, entity.owner),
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
  if (entity.kind === 'stone-wall' || entity.kind === 'fortified-wall') {
    // Owned frames: x, y, post, screen-horizontal/vertical diagonal. Unlike
    // palisades, 4 is not a post (tools/probes/building_wall_art.py).
    const axes = new Set<number>();
    for (const [dx, dy, frame] of [[1, 0, 0], [0, 1, 1], [1, -1, 3], [1, 1, 4]]) {
      for (const sign of [-1, 1]) {
        const at = { x: entity.position.x + dx * sign, y: entity.position.y + dy * sign };
        if (state.entities.some(other => !other.dead && other.id !== entity.id && other.owner === entity.owner
          && isWallLineKind(other.kind)
          && Math.abs(other.position.x - at.x) < (other.footprint?.x ?? other.radius)
          && Math.abs(other.position.y - at.y) < (other.footprint?.y ?? other.radius))) axes.add(frame);
      }
    }
    return axes.size === 1 ? [...axes][0] : WALL_JOINT;
  }
  let alongX = false;
  let alongY = false;
  for (const offset of [{ x: 1, y: 0 }, { x: -1, y: 0 }, { x: 0, y: 1 }, { x: 0, y: -1 }]) {
    // A gate is part of the run it stands in, and it covers two tiles rather
    // than sitting on one, so what is asked is whether it reaches this tile.
    const at = { x: entity.position.x + offset.x, y: entity.position.y + offset.y };
    const joined = state.entities.some(other => !other.dead && other.owner === entity.owner
      && isWallLineKind(other.kind)
      && Math.abs(other.position.x - at.x) < (other.footprint?.x ?? other.radius)
      && Math.abs(other.position.y - at.y) < (other.footprint?.y ?? other.radius));
    if (!joined) continue;
    if (offset.x !== 0) alongX = true; else alongY = true;
  }
  if (alongX && alongY) return WALL_JOINT;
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
    variant = animalVariant(state, target) ?? variant;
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

interface EntityLookupEntry {
  index: number;
  entity: DeepReadonly<Entity>;
}
interface EntityLookupCache {
  entitiesRef: readonly DeepReadonly<Entity>[];
  length: number;
  nextId: number;
  first: DeepReadonly<Entity> | undefined;
  last: DeepReadonly<Entity> | undefined;
  byId: Map<number, EntityLookupEntry>;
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
  let cached = stateEntityLookup.get(state);
  const first = entities[0];
  const last = entities[len - 1];
  if (!cached || cached.entitiesRef !== entities || cached.length !== len
    || cached.nextId !== state.nextId || cached.first !== first || cached.last !== last) {
    const byId = new Map<number, EntityLookupEntry>();
    for (let i = 0; i < len; i++) {
      const e = entities[i];
      if (!byId.has(e.id)) byId.set(e.id, { index: i, entity: e });
    }
    cached = { entitiesRef: entities, length: len, nextId: state.nextId, first, last, byId };
    stateEntityLookup.set(state, cached);
  }
  const hit = cached.byId.get(targetId);
  if (hit && entities[hit.index] === hit.entity && hit.entity.id === targetId) return hit.entity;
  for (let i = 0; i < len; i++) {
    if (entities[i].id === targetId) return entities[i];
  }
  return undefined;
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

function bindTexture(piece: Piece, texture: THREE.Texture): void {
  const material = piece.mesh.material as THREE.MeshBasicMaterial;
  if (piece.mapNode) {
    const nextRed = texture.format === THREE.RED_RGTC1_Format ? 1 : 0;
    if (piece.mapNode.value !== texture || (piece.useRedUniform && piece.useRedUniform.value !== nextRed)) {
      piece.mapNode.value = texture;
      if (piece.useRedUniform) piece.useRedUniform.value = nextRed;
      material.needsUpdate = true;
    }
  } else if (material.map !== texture) {
    material.map = texture;
    material.needsUpdate = true;
  }
}

function configureShadow(piece: Piece, assets: ContentAssets): void {
  const material = piece.mesh.material as THREE.MeshBasicMaterial;
  // The SLD mask already contains soft coverage. The old extra 0.55 multiplier
  // weakened it again; use the owned Default profile until biome grading lands.
  material.opacity = assets.shadows?.strength ?? 1;
  material.color.setRGB(...(assets.shadows?.color ?? [0, 0, 0]));
}

function refreshPieceTexture(piece: Piece | undefined, assets: ContentAssets, contour: boolean): boolean {
  if (!piece) return false;
  if (!piece.mesh.visible && !piece.pendingTexture && !contour) return false;
  const image = piece.textureImage ?? piece.pendingTexture;
  if (!image) return false;
  const texture = spriteTexture(assets, image);
  if (!texture) {
    piece.pendingTexture = image;
    piece.mesh.visible = false;
    return true;
  }
  const pending = !!piece.pendingTexture;
  bindTexture(piece, texture);
  piece.pendingTexture = undefined;
  // Contour visibility belongs to updateOcclusion, not to a texture load.
  if (pending && !contour) piece.mesh.visible = true;
  return false;
}

function refreshPieceList(pieces: readonly Piece[] | undefined, assets: ContentAssets, contour = false): boolean {
  if (!pieces || pieces.length === 0) return false;
  let hasPending = false;
  for (let i = 0; i < pieces.length; i++) {
    if (refreshPieceTexture(pieces[i], assets, contour)) hasPending = true;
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
  if (refreshPieceTexture(view.body, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.shadow, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.color, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.damage, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.leap, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.packGhost?.body, assets, false)) hasPending = true;
  if (refreshPieceTexture(view.packGhost?.color, assets, false)) hasPending = true;
  if (refreshPieceList(view.annexes, assets)) hasPending = true;
  if (refreshPieceList(view.annexColors, assets)) hasPending = true;
  if (refreshPieceList(view.annexShadows, assets)) hasPending = true;
  if (refreshPieceList(view.layerShadows, assets)) hasPending = true;
  if (refreshPieceList(view.layerOutlines, assets, true)) hasPending = true;
  if (refreshPieceList(view.layerDamage, assets)) hasPending = true;
  if (refreshPieceList(view.garrisonFlags, assets)) hasPending = true;
  if (refreshPieceList(view.garrisonColors, assets)) hasPending = true;
  if (refreshPieceList(view.flames, assets)) hasPending = true;
  if (refreshPieceTexture(view.outline, assets, true)) hasPending = true;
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

/** Called once when making a last-seen view. Dim RGB rather than opacity:
 * remembered trees keep their entire silhouette, with no terrain showing
 * through their trunks. Shadows and farm patches already receive ground fog. */
export function dimFogSnapshot(view: EntityView): void {
  staticResourcePoseCache.delete(view);
  for (const piece of [view.body, view.color, view.outline, view.damage, view.leap,
    view.packGhost?.body, view.packGhost?.color,
    ...view.annexes, ...view.annexColors, ...(view.layerDamage ?? []),
    ...(view.garrisonFlags ?? []), ...(view.garrisonColors ?? []), ...view.flames]) {
    if (piece) (piece.mesh.material as THREE.MeshBasicMaterial).color.multiplyScalar(1 - FOG_EXPLORED);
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
): void {
  const mesh = piece.mesh;
  const iso = worldToIso(position.x, position.y);
  // Reset even an empty frame: caller-applied layer offsets must never build
  // up while a piece is hidden. Cold (nonempty) pages still get full geometry.
  mesh.position.set(iso.x, iso.y + groundHeightPixels, 0);
  const frame = atlas.frames[Math.min(frameIndex, atlas.frames.length - 1)];
  const page = frame && atlasPage(atlas, frame);
  // Shadow atlases hold zero-sized entries where a frame casts none.
  if (!page || !frame || frame.w === 0 || frame.h === 0) {
    piece.pendingTexture = undefined;
    piece.textureImage = undefined;
    mesh.visible = false;
    return;
  }
  const texture = spriteTexture(assets, page.image);
  piece.textureImage = page.image;
  piece.pendingTexture = texture ? undefined : page.image;
  mesh.visible = !!texture;
  const meshMaterial = mesh.material as THREE.MeshBasicMaterial;
  if (texture) bindTexture(piece, texture);
  // Geometry, UVs, tint and subsequent elevation/annex offsets must be fixed
  // even while the page is absent: cached fog views are not animated again.
  meshMaterial.color.set(tint);
  const [atlasWidth, atlasHeight] = page.size;
  // Half-texel inset: linear filtering samples across the frame edge, which
  // would drag in whichever neighbouring frame the packer placed alongside.
  const insetX = 0.5 / atlasWidth;
  const insetY = 0.5 / atlasHeight;
  const left = frame.x / atlasWidth + insetX;
  const right = (frame.x + frame.w) / atlasWidth - insetX;
  const top = 1 - frame.y / atlasHeight - insetY;
  const bottom = 1 - (frame.y + frame.h) / atlasHeight + insetY;
  const uv = mesh.geometry.getAttribute('uv') as THREE.BufferAttribute;
  if (uv.getX(0) !== left || uv.getY(0) !== top || uv.getX(1) !== right || uv.getY(2) !== bottom) {
    uv.setXY(0, left, top);
    uv.setXY(1, right, top);
    uv.setXY(2, left, bottom);
    uv.setXY(3, right, bottom);
    uv.needsUpdate = true;
  }
  // The frame's pixels per screen unit: x2 art draws at half its size, and
  // its hotspot is halved with it.
  const scale = atlas.scale ?? 1;
  const w = frame.w / scale;
  const h = frame.h / scale;
  mesh.scale.set(w, h, 1);
  // Anchor the hotspot at the entity ground position.
  mesh.position.set(iso.x + w / 2 - frame.cx / scale, iso.y + groundHeightPixels - h / 2 + frame.cy / scale, 0);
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
): void {
  const lost = buildingDamageFraction(entity);
  const standing = lost > 0;
  const damageAtlas = standing ? imported?.atlases[`${animationName}-damage`] : undefined;
  if (view.damage && damageAtlas) {
    applyFrame(view.damage, assets, damageAtlas, frameIndex, entity.position, 0x000000, raise);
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
  const directions = Math.max(1, Math.floor(atlas.framesInFile / Math.max(1, animation.frames)));
  const phase = Math.floor(elapsed / (animation.frameSeconds || 0.1));
  return (directionIndex(facing, animation.directions) % directions) * animation.frames
    + (dead ? Math.min(phase, animation.frames - 1) : phase % Math.max(1, animation.frames));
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
    group, owner, shadow, body, color, outline: makePiece(), annexes: [], annexColors: [], flames: [],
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
    view.group.visible = false;
    return;
  }
  view.group.visible = true;
  const seconds = animation.frameSeconds > 0 ? animation.frameSeconds : 0.05;
  const frame = Math.floor(time / seconds) % Math.max(1, atlas.framesInFile);
  const depth = isoDepth(position.x, position.y);
  const shadowAtlas = flag?.atlases['idle-shadow'];
  if (shadowAtlas) {
    applyFrame(view.shadow, assets, shadowAtlas, frame, position, 0x000000, groundHeightPixels);
    view.shadow.mesh.renderOrder = groundLayerOrder(500, depth);
    configureShadow(view.shadow, assets);
  } else {
    view.shadow.mesh.visible = false;
  }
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
  const shadow = makePiece();
  const body = makePiece();
  group.add(body.mesh);
  return {
    group, owner: 0, shadow, body, color: makePiece(), outline: makePiece(),
    annexes: [], annexColors: [], flames: [], fallback: false, facing: 0,
  };
}

export function renderShotPosition(
  view: EntityView, shot: Projectile, sample: Point, shooter: Point | undefined, launchFraction: number,
): Point {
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
  const arrow = assets?.entities[projectileKey] ?? assets?.entities['arrow'];
  // A composite flight may become a one-piece impact effect. Retire all old
  // layers, including pending pages, before choosing this frame's art.
  for (const piece of view.annexes) {
    piece.mesh.visible = false;
    piece.pendingTexture = undefined;
    piece.textureImage = undefined;
  }
  const flame = impactEffect ? assets?.particles?.[impactEffect]
    : arrow?.particleEffect ? assets?.particles?.[arrow.particleEffect] : undefined;
  if (assets && flame) {
    const frame = Math.min(flame.atlas.framesInFile - 1, Math.floor(progress * flame.atlas.framesInFile));
    applyFrame(view.body, assets, flame.atlas, frame, position, 0xffffff);
    (view.body.mesh.material as THREE.MeshBasicMaterial).opacity = 1;
    const height = !impactEffect && projectileKey.endsWith('fire-charge')
      ? launchHeight * (1 - progress) + 4 * Math.abs(arrow?.projectile?.arc ?? 0) * span * progress * (1 - progress)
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
  const arc = Math.abs(arrow?.projectile?.arc ?? 0);
  const bulge = 4 * arc * span;
  const height = launchHeight * (1 - progress) + bulge * progress * (1 - progress);
  // Pitch is the trajectory's slope in screen space, where the ground track is
  // foreshortened by the projection but height is not.
  const climbPerFlight = -launchHeight + bulge * (1 - 2 * progress);
  const ground = worldToIso(Math.cos(heading) * span, Math.sin(heading) * span);
  const groundScreen = Math.hypot(ground.x, ground.y);
  const angle = Math.atan2(climbPerFlight * HEIGHT_PIXELS, Math.max(1e-6, groundScreen));
  const normalized = Math.max(-1, Math.min(1, angle / (Math.PI / 2)));
  // The Cannon Galleon's DAT graphic3382 includes shadow graphic3383. The
  // imported layer order starts with that shadow-only SLD (empty main frames);
  // the ball itself is idle-layer-1. Draw every imported main layer, not just
  // idle, using each layer's own timing/directions and native pixel offsets.
  const layers = arrow?.animationLayers?.idle ?? [{ animation: 'idle', x: 0, y: 0 }];
  while (view.annexes.length < layers.length - 1) {
    const piece = makePiece();
    view.annexes.push(piece); view.group.add(piece.mesh);
  }
  view.body.mesh.visible = false;
  view.frameIndex = undefined;
  view.animationState = `${projectileKey}/flight`;
  for (const [index, layer] of layers.entries()) {
    const sheet = arrow?.atlases[layer.animation], anim = arrow?.animations[layer.animation];
    if (!sheet || !anim) continue;
    const framesPerDirection = Math.max(1, anim.frames);
    const directionsInFile = Math.max(1, Math.floor(sheet.framesInFile / framesPerDirection));
    const direction = directionIndex(heading, anim.directions) % directionsInFile;
    const pitch = Math.round((1 - normalized) / 2 * (framesPerDirection - 1));
    const frame = anim.frameSeconds > 0
      ? Math.floor(timeSeconds / anim.frameSeconds) % framesPerDirection : pitch;
    const frameIndex = direction * framesPerDirection + frame;
    const piece = index === 0 ? view.body : view.annexes[index - 1];
    applyFrame(piece, assets, sheet, frameIndex, position, 0xffffff);
    piece.mesh.position.x += layer.x;
    piece.mesh.position.y += height * HEIGHT_PIXELS + groundHeightPixels - layer.y;
    piece.mesh.renderOrder = projectileLayerOrder(isoDepth(position.x, position.y));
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
const OCCLUSION_BUCKET_PX = 128;

interface OccluderBox {
  depth: number;
  left: number;
  right: number;
  bottom: number;
  top: number;
}

interface OcclusionUnitCandidate {
  view: EntityView;
  depth: number;
  left: number;
  right: number;
  bottom: number;
  top: number;
  minOverlapArea: number;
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
      mesh.visible = false;
      if (view.layerOutlines) {
        for (let j = 0; j < view.layerOutlines.length; j++) view.layerOutlines[j].mesh.visible = false;
      }
      continue;
    }
    const body = view.body.mesh;
    const area = body.scale.x * body.scale.y;
    if (!(area > 0)) {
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
    candidates.push({
      view, depth, left, right, bottom, top,
      minOverlapArea: area * HIDDEN_FRACTION,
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
  const addBoxOccluder = (depth: number, left: number, right: number, bottom: number, top: number) => {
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
    const box: OccluderBox = { depth, left, right, bottom, top };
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
  const addPieceOccluder = (mesh: THREE.Mesh, depth: number) => {
    if (!mesh.visible) return;
    const halfW = mesh.scale.x * 0.5;
    const halfH = mesh.scale.y * 0.5;
    addBoxOccluder(depth, mesh.position.x - halfW, mesh.position.x + halfW, mesh.position.y - halfH, mesh.position.y + halfH);
  };

  const occluderSource = visibleLiveEntities ?? state.entities;
  for (let i = 0, occluderCount = occluderSource.length; i < occluderCount; i++) {
    const entity = occluderSource[i];
    if (entity.dead) continue;
    const tall = entity.kind === 'resource' ? entity.resourceKind === 'wood' : isBuilding(entity.kind);
    if (!tall) continue;
    const depth = isoDepth(entity.position.x, entity.position.y);
    if (depth <= minUnitDepth) continue;
    const view = views.get(entityViewKey(entity.id));
    if (!view) continue;
    // Annexes are the building's art too — the town center's roofs are all
    // annex, and they are what a unit walks behind.
    addPieceOccluder(view.body.mesh, depth);
    for (let j = 0; j < view.annexes.length; j++) addPieceOccluder(view.annexes[j].mesh, depth);
  }
  if (extraOccluders) {
    extraOccluders(minUnitX, maxUnitX, minUnitY, maxUnitY, minUnitDepth, addBoxOccluder);
  }

  for (let i = 0; i < candidates.length; i++) {
    const u = candidates[i];
    const c0 = Math.max(0, Math.floor((u.left - minUnitX) / OCCLUSION_BUCKET_PX));
    const c1 = Math.min(cols - 1, Math.floor((u.right - minUnitX) / OCCLUSION_BUCKET_PX));
    const r0 = Math.max(0, Math.floor((u.bottom - minUnitY) / OCCLUSION_BUCKET_PX));
    const r1 = Math.min(rows - 1, Math.floor((u.top - minUnitY) / OCCLUSION_BUCKET_PX));
    let covered = false;
    // Most of the unit has to be behind the thing, not a sliver of it: a
    // sprite's box includes its transparent margins, so brushing past a tree
    // would otherwise light the contour up.
    for (let r = r0; r <= r1 && !covered; r++) {
      const rowBase = r * cols;
      for (let c = c0; c <= c1 && !covered; c++) {
        const list = buckets[rowBase + c];
        if (!list) continue;
        for (let k = 0; k < list.length; k++) {
          const o = list[k];
          if (o.depth <= u.depth) continue;
          const overlapX = Math.min(o.right, u.right) - Math.max(o.left, u.left);
          if (overlapX <= 0) continue;
          const overlapY = Math.min(o.top, u.top) - Math.max(o.bottom, u.bottom);
          if (overlapY > 0 && overlapX * overlapY >= u.minOverlapArea) {
            covered = true;
            break;
          }
        }
      }
    }
    // Occlusion may choose to show a contour, but cannot make an absent,
    // pending or retired frame drawable. Its old texture may be evicted (#172).
    const view = u.view;
    view.outline.mesh.visible = covered && !!view.outline.textureImage && !view.outline.pendingTexture;
    if (view.layerOutlines) {
      for (let j = 0; j < view.layerOutlines.length; j++) {
        const part = view.layerOutlines[j];
        part.mesh.visible = covered && !!part.textureImage && !part.pendingTexture;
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
function farmPatchTerrainSignature(
  state: ReadonlyGameState,
  at: { x: number; y: number },
  half: number,
  hasBlends: boolean,
): string {
  const tiles = Math.max(1, Math.round(half * 2));
  const ring = hasBlends ? 1 : 0;
  const minX = Math.floor(at.x) - ring - 1;
  const maxX = Math.ceil(at.x) + tiles + ring;
  const minY = Math.floor(at.y) - ring - 1;
  const maxY = Math.ceil(at.y) + tiles + ring;
  let hash = ((state.width * 73856093) ^ (state.height * 19349663) ^ (hasBlends ? 0x9e3779b9 : 0)) >>> 0;
  for (let ty = minY; ty <= maxY; ty++) {
    for (let tx = minX; tx <= maxX; tx++) {
      if (tx < 0 || ty < 0 || tx >= state.width || ty >= state.height) {
        hash = (Math.imul(hash ^ 0x7fff, 16777619)) >>> 0;
        continue;
      }
      const idx = ty * state.width + tx;
      const t = state.terrain[idx] ?? 0;
      const e = Math.round((state.elevation?.[idx] ?? 0) * 1024);
      hash = (Math.imul(hash ^ ((t << 16) ^ e), 16777619)) >>> 0;
    }
  }
  return `${state.width}x${state.height}:${hash}`;
}

/** Farms swap between the construction stages, grown crops and spent fallow plots. */
function updateFarmView(
  view: EntityView, assets: ContentAssets | undefined, state: ReadonlyGameState, entity: Entity,
): void {
  const fallow = isDepletedFarm(entity);
  const slot = farmTerrainSlot(entity, assets?.terrain);
  const at = { x: entity.position.x - entity.radius, y: entity.position.y - entity.radius };
  const origin = `${at.x},${at.y}`;
  const terrainSig = farmPatchTerrainSignature(state, at, entity.radius, Boolean(assets?.blends));
  // Placement previews move between receiving terrain families, and map/terrain/elevation
  // updates change corner lifts or blend masks. Rebuild whenever slot, origin or local terrain changes.
  if (view.patchSlot !== slot || view.patchOrigin !== origin || view.patchTerrainSignature !== terrainSig) {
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
    view.patch = createTerrainPatch(assets, slot, entity.radius, at, state);
    view.patchSlot = slot;
    view.patchOrigin = origin;
    view.patchTerrainSignature = terrainSig;
    if (view.patch) view.group.add(view.patch);
  }
  if (!view.patch) return;
  // The patch vertices already carry the absolute terrain heights; anchor the
  // local geometry at its world origin without adding a centre lift again.
  const iso = worldToIso(entity.position.x - entity.radius, entity.position.y - entity.radius);
  view.patch.position.set(iso.x, iso.y, 0);
  // Sit below live/building farms (200) and ground fog (900) so neighbouring
  // crops cleanly overlap a spent border and explored fog dims fallow soil.
  view.patch.renderOrder = groundLayerOrder(fallow ? 190 : 200, isoDepth(entity.position.x, entity.position.y));
  applyPatchTint(view.patch, fallow && slot !== FALLOW_FARM_SLOT ? FALLOW_FARM_FALLBACK_TINT : 0xffffff);
  view.patch.visible = !entity.dead || fallow;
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

function retirePiece(piece: Piece): void {
  piece.mesh.visible = false;
  piece.pendingTexture = undefined;
  piece.textureImage = undefined;
}

function retirePieces(pieces: readonly Piece[] | undefined): void {
  if (!pieces) return;
  for (let i = 0; i < pieces.length; i++) retirePiece(pieces[i]);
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
  }
  if (staticResourcePoseCache.delete(view) || !view.group.matrixWorldAutoUpdate) {
    setViewMatricesFrozen(view, false);
  }
  view.soundPose = undefined;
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
  const packing = packingProgress(state, entity);
  if (!packing) {
    view.packStage = undefined;
    retirePackGhost();
  }
  const coherentUnit = !!assets && !view.fallback && unit && !entity.dead;
  if (!coherentUnit) clearOutlines();
  // Retire old annex masks even on early returns (missing death art). A late
  // page must not revive one in a frozen construction/death snapshot.
  retirePieces(view.annexShadows);
  retirePieces(view.layerDamage);
  if (!coherentUnit) retirePieces(view.layerShadows);
  // Buildings can carry both annexes and extra graphic layers. Retire the
  // previous pose's pieces/pending pages even when death has no body atlas.
  if (!coherentUnit) {
    retirePieces(view.annexes);
    retirePieces(view.annexColors);
  }
  updateGarrisonFlags(view, assets, state, entity, time, hasGarrison);
  if (entity.kind === 'farm') {
    updateFarmView(view, assets, state, entity);
    return;
  }
  if (view.fallback || !assets) {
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
    for (const piece of [view.shadow, view.color, view.outline]) {
      piece.mesh.visible = false;
      piece.pendingTexture = undefined;
      piece.textureImage = undefined;
    }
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
  if (state.attackMotionVersion && choice.name.startsWith('attack') && entity.attackWindup === undefined && (entity.attackCooldown ?? 0) > 0 && view.swingBroken) {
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
      for (const piece of [view.body, view.color, view.shadow, view.outline, ...view.annexes, ...view.annexColors,
        ...(view.annexShadows ?? []), ...(view.layerShadows ?? []), ...(view.layerOutlines ?? [])]) {
        piece.mesh.visible = false;
        piece.pendingTexture = undefined;
        piece.textureImage = undefined;
      }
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
  if (!animation || !atlas) { clearOutlines(); view.body.mesh.visible = false; recordTextureRefresh(view, assets, hasAnyPendingTexture(view)); return; }

  const stateKey = packFallback?.stateKey ?? `${choice.key}/${choice.name}`;
  if (view.animationState !== stateKey) {
    view.animationState = stateKey;
    view.animationStartedAt = time;
  }
  const elapsed = deathElapsed === undefined ? time - (view.animationStartedAt ?? time)
    : choice.name.startsWith('decay') ? Math.max(0, deathElapsed - dyingSeconds) : deathElapsed;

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
    // three different foundations.
    frameIndex = constructionFrameIndex(entity.buildProgress, atlas.framesInFile);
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
    const direction = directionIndex(facing, animation.directions) % directionsInFile;
    const frameSeconds = animation.frameSeconds > 0 ? animation.frameSeconds : 0.1;
    // Carcass art follows food left, whether gathered or spoiled, so it stays
    // recognisable while it is still worth gathering.
    const eaten = choice.name === 'decay' ? decayFraction(state, entity) : undefined;
    let frameInDirection = eaten !== undefined
      ? Math.floor(eaten * framesPerDirection)
      : Math.floor((swing ?? elapsed) / frameSeconds);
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
      if (anim && sheet) requestLayers(layer.animation, layerFrameIndex(anim, sheet, facing, swing ?? elapsed, swing !== undefined));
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
        for (const piece of [view.body, view.color, view.shadow, view.outline,
          view.packGhost?.body, view.packGhost?.color,
          ...view.annexes, ...view.annexColors, ...(view.annexShadows ?? []), ...(view.layerShadows ?? []), ...(view.layerOutlines ?? [])]) {
          if (!piece) continue;
          piece.mesh.position.x += anchor.x - before.x;
          piece.mesh.position.y += anchor.y - before.y;
        }
      }
      view.body.mesh.renderOrder = spriteLayerOrder(depth);
      view.color.mesh.renderOrder = spriteLayerOrder(depth, 1);
      view.shadow.mesh.renderOrder = groundLayerOrder(500, depth);
      view.outline.mesh.renderOrder = contourLayerOrder(depth);
      for (const [index, piece] of view.annexes.entries()) piece.mesh.renderOrder = spriteLayerOrder(depth, 2 + index * 2);
      for (const [index, piece] of view.annexColors.entries()) piece.mesh.renderOrder = spriteLayerOrder(depth, 3 + index * 2);
      for (const piece of view.layerShadows ?? []) piece.mesh.renderOrder = groundLayerOrder(500, depth);
      for (const piece of view.layerOutlines ?? []) piece.mesh.renderOrder = contourLayerOrder(depth);
      return;
    }
    motion?.commit();
    view.poseAnimation = choice.name;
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
    key: `${stateKey}/${swing !== undefined ? Math.round((time - swing) / TICK_SECONDS) : view.soundStartedAt}`,
    frame: entity.dead || swing !== undefined ? Math.min(soundFrame, animation.frames - 1) : soundFrame,
    direction: directionIndex(facing, animation.directions), animation,
  };

  // Imported shadow layer, anchored by its own hotspot like the body. Every
  // shadow draws below every body so entities never occlude each other's.
  const shadowAtlas = imported?.atlases[`${choice.name}-shadow`];
  if (shadowAtlas && !entity.dead) {
    // Mask sheets are neutral white, so the shadow asks for black here.
    applyFrame(view.shadow, assets, shadowAtlas, frameIndex, position, 0x000000, raise);
    view.shadow.mesh.renderOrder = groundLayerOrder(500, depth);
    configureShadow(view.shadow, assets);
  } else {
    view.shadow.mesh.visible = false;
    view.shadow.pendingTexture = undefined;
    view.shadow.textureImage = undefined;
  }

  applyFrame(view.body, assets, atlas, frameIndex, position, tint, raise);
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
    applyFrame(view.color, assets, colorAtlas, frameIndex, position, colorTint, raise);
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

  updateDamage(view, assets, state, entity, imported, choice.name, frameIndex, depth, time, raise);

  // The contour AoE2 shows through a building that hides a unit. It is
  // positioned every frame but stays hidden until `updateOcclusion` finds
  // something actually drawing in front of it.
  const outlineAtlas = imported?.atlases[`${choice.name}-outline`];
  if (outlineAtlas && view.outlineColor !== undefined && isUnit(entity.kind) && !entity.dead) {
    applyFrame(view.outline, assets, outlineAtlas, frameIndex, position, view.outlineColor, raise);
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
  retirePieces(view.layerShadows);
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
  for (const [index, piece] of view.annexes.entries()) {
    const shadowPiece = view.annexShadows?.[index];
    const layerIndex = index - annexes.length;
    const layer = layerIndex >= 0 ? imported?.animationLayers?.[choice.name]?.[layerIndex + 1] : undefined;
    if (layerIndex >= 0) {
      const colorPiece = view.annexColors[index];
      piece.mesh.visible = false;
      if (colorPiece) colorPiece.mesh.visible = false;
      const anim = layer && imported.animations[layer.animation];
      const sheet = layer && imported.atlases[layer.animation];
      if (!layer || !anim || !sheet) continue;
      const frame = layerFrameIndex(anim, sheet, facing, swing ?? elapsed, !!entity.dead || swing !== undefined);
      const pieceOrder = layer.belowBody ? -2 : 2 + index * 2;
      const order = spriteLayerOrder(depth, pieceOrder);
      applyFrame(piece, assets, sheet, frame, position, 0xffffff, raise);
      piece.mesh.position.x += layer.x;
      piece.mesh.position.y -= layer.y;
      piece.mesh.renderOrder = order;
      (piece.mesh.material as THREE.MeshBasicMaterial).opacity = anim.alpha ?? 1;
      for (const [suffix, part, tint] of [
        ['shadow', view.layerShadows![index], 0x000000],
        ['outline', view.layerOutlines![index], view.outlineColor ?? 0xffffff],
      ] as const) {
        const maskSheet = imported.atlases[`${layer.animation}-${suffix}`];
        if (suffix === 'shadow' && layer.shadow === false) continue;
        if (!maskSheet || entity.dead || (suffix === 'outline' && view.outlineColor === undefined)) continue;
        applyFrame(part, assets, maskSheet, frame, position, tint, raise);
        part.mesh.position.x += layer.x; part.mesh.position.y -= layer.y;
        if (suffix === 'shadow') {
          part.mesh.renderOrder = groundLayerOrder(500, depth); configureShadow(part, assets);
        } else { part.mesh.renderOrder = contourLayerOrder(depth); part.mesh.visible = false; }
      }
      const mask = imported.atlases[`${layer.animation}-playercolor`];
      if (colorPiece && mask && entity.owner !== 0) {
        applyFrame(colorPiece, assets, mask, frame, position, colorPiece.mapNode ? 0xffffff : PLAYER_COLORS[entity.owner], raise);
        colorPiece.mesh.position.x += layer.x;
        colorPiece.mesh.position.y -= layer.y;
        colorPiece.mesh.renderOrder = spriteLayerOrder(depth, pieceOrder + 1);
        (colorPiece.mesh.material as THREE.MeshBasicMaterial).opacity = anim.alpha ?? 1;
      }
      const lost = buildingDamageFraction(entity);
      const damage = view.layerDamage?.[index];
      const damageAtlas = imported.atlases[`${layer.animation}-damage`];
      if (damage && damageAtlas && lost > 0) {
        applyFrame(damage, assets, damageAtlas, frame, entity.position, 0x000000, raise);
        damage.mesh.position.x += layer.x; damage.mesh.position.y -= layer.y;
        damage.mesh.renderOrder = spriteLayerOrder(depth, pieceOrder + 1.5);
        (damage.mesh.material as THREE.MeshBasicMaterial).opacity = lost;
      }
      continue;
    }
    const annex = annexes[index];
    const annexName = annexAge.find(name => annex?.atlases[`annex${index}-${name}`]) ?? 'idle';
    const annexAtlas = annex?.atlases[`annex${index}-${annexName}`];
    const colorPiece = view.annexColors[index];
    if (!annex || !annexAtlas || entity.buildProgress !== undefined || entity.dead) {
      piece.mesh.visible = false;
      if (colorPiece) colorPiece.mesh.visible = false;
      if (shadowPiece) shadowPiece.mesh.visible = false;
      continue;
    }
    // Annex art is anchored by its own frame hotspot; the DAT misplacement
    // is display-order metadata here, not an additional world offset.
    const order = spriteLayerOrder(depth, 1 + index * 2);
    applyFrame(piece, assets, annexAtlas, 0, entity.position, 0xffffff, raise);
    piece.mesh.renderOrder = order;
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
    } else if (colorPiece) {
      colorPiece.mesh.visible = false;
    }
    // Shadow layer for the annex, if available. Like entity shadows, these are
    // anchored by their own hotspot and drawn below every body.
    const annexShadowAtlas = annex.atlases[`annex${index}-${annexName}-shadow`];
    if (shadowPiece && annexShadowAtlas) {
      applyFrame(shadowPiece, assets, annexShadowAtlas, 0, entity.position, 0x000000, raise);
      shadowPiece.mesh.renderOrder = groundLayerOrder(500, depth);
      configureShadow(shadowPiece, assets);
    } else if (shadowPiece) {
      shadowPiece.mesh.visible = false;
    }
  }
  recordTextureRefresh(view, assets, hasAnyPendingTexture(view));
}
