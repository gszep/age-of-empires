import * as THREE from 'three/webgpu';
import { skinFamilies, type SkinFamily } from './skins';
import { SpriteResidency, spriteCachePolicy } from './sprite-residency';
import { expandAtlasFrames } from './atlas-metadata';
import { composeNativeWindows, type NativeWindowAtlas } from './blend-windows';
import { bcCapabilities, forcePng, hasGpuUploadBackend, loadBcTexture, uploadBcTexture, type BcRenderer } from './bc-pages';

/** A frame's box on its page, in the page's pixels; `page` indexes `Atlas.pages` and is absent on a one-page atlas. */
export type Frame = { x: number; y: number; w: number; h: number; cx: number; cy: number; page?: number };
export type AtlasPage = {
  image: string; size: [number, number];
  /** Optional BC-compressed version: alternative to PNG. */
  bc?: { image: string; format: 'bc1' | 'bc4' };
};
export type Atlas = {
  image: string; size: [number, number]; framesInFile: number; frames: Frame[];
  /** Optional BC-compressed version for the first page. */
  bc?: { image: string; format: 'bc1' | 'bc4' };
  /** Every page when the art outgrew one sheet; `image`/`size` are the first. */
  pages?: AtlasPage[];
  /** The art's pixels per screen unit: 1 for the base depot's `_x1` sprites
   * (the default), 2 for the Enhanced Graphics Pack's `_x2`, drawn at half
   * size so they land where the x1 art did. */
  scale?: number;
};

/** The page a frame is drawn from. */
export function atlasPage(atlas: Atlas, frame: Frame): AtlasPage {
  return atlas.pages?.[frame.page ?? 0] ?? atlas;
}

/**
 * A sprite page's texture, or undefined while it is still on its way.
 * Sprites load on first use: the Enhanced Graphics Pack's atlases are
 * 5.5 GB of PNG (#151), and loading all 1,839 up front took the machine
 * down, where a match draws a few dozen.
 */
export function spriteTexture(assets: ContentAssets, image: string): THREE.Texture | undefined {
  assets.spriteResidency?.touch(image);
  const texture = assets.textures.get(image);
  if (!texture) assets.loadTexture?.(image);
  return texture;
}
export type AnimationInfo = {
  frames: number; directions: number; frameSeconds: number; mirroringMode: number;
  soundEvents?: { frame: number; direction?: number; event: number }[];
  /** Drawn through one of the engine's alpha palettes: a fish's underwater
   * school at `n_alpha_underwater.palx`'s 86/255. Absent, opaque. */
  alpha?: number;
};

export interface ImportedEntity {
  category: string;
  iconId?: number;
  /**
   * The reference's own strings for it (issue #48): `name` is the DAT's
   * `language_dll_name` verbatim -- "Man-at-Arms", "Lumberjack", and for the
   * base villager "Villager (Male)", the editor's qualifier included --
   * `create` the button text ("Create Villager") and `help` the tooltip
   * with the reference's markup (`<b>`, `<cost>`, a literal `\n`).
   */
  text?: { name?: string; create?: string; help?: string };
  /** A skin: drawn in place of `skinOf` at `chance` percent (on the base's
   * skin only), one of the family `skin`. See `skins.ts`. */
  skinOf?: string;
  skin?: string;
  chance?: number;
  /** What a selection draws on the ground: the DAT's obstruction shape —
   * round under a unit, the outline box (half-extents in tiles, can exceed
   * the collision box) under a building or resource. `dead` is the corpse
   * unit's own shape, which is what a selected carcass is marked with. */
  selection?: {
    shape: 'round' | 'square';
    outline: [number, number];
    dead?: { shape: 'round' | 'square'; outline: [number, number] };
  };
  /** Projectiles only: arc height as a fraction of the shot's distance. */
  projectile?: { arc: number };
  animations: Record<string, AnimationInfo>;
  atlases: Record<string, Atlas>;
  animationLayers?: Record<string, { animation: string; x: number; y: number;
    /** Reviewed DAT delta below the parent, rather than a sail above it. */
    belowBody?: boolean;
    /** False when this layer's shadow is already routed to the parent atlas. */
    shadow?: boolean;
  }[]>;
  /** File-bearing garrison graphic deltas, indexed by the carrier's age art. */
  garrisonFlags?: Record<string, { animation: string; x: number; y: number }[]>;
  particleEffect?: string;
  deathEffect?: string;
  spawnEffect?: string;
  researchingEffect?: string;
  researchCompleteEffect?: string;
  constructionEffect?: string;
  annexes?: { unitId: number; misplacement: [number, number]; animations: Record<string, AnimationInfo>; atlases: Record<string, Atlas> }[];
  /**
   * A building's fires (issue #73): per standing animation (the age's own
   * picture has its own), the DAT's `damage_graphics` thresholds ascending,
   * each the particle effects it lights and where, in sprite pixels from the
   * hotspot, y down.
   */
  damageStages?: Record<string, DamageStage[]>;
}

export interface DamageStage {
  /** The fraction of hit points lost, in percent, past which this stage shows. */
  percent: number;
  flames: { effect: string; offset: [number, number] }[];
}

/**
 * One of the reference's particle effects, as the flipbook it is: frames cut
 * from its atlas at its own scale and pivot, cycling over a length drawn
 * between `cycleSeconds`, fading in and out over its own seconds.
 */
export interface ParticleEffect {
  atlas: Atlas;
  loop: boolean;
  cycleSeconds: [number, number];
  fadeInSeconds: number;
  fadeOutSeconds: number;
  /** Fade-in mode: 'Fade' to blend from alpha 0. */
  startMode?: string;
  /** Duration in seconds for fade-in. */
  startDuration?: number;
  /** Fade-out mode: 'Fade' to blend to alpha 0. */
  stopMode?: string;
  /** Duration in seconds for fade-out. */
  stopDuration?: number;
  /** Initial alpha (may exceed 1.0 for brightness/glow). */
  alphaStart?: number;
  /** Final alpha after fade. */
  alphaEnd?: number;
  /** Overall alpha multiplier. */
  alpha?: number;
  /** Layer: 'Terrain', 'Top', etc. */
  layer?: string;
  /** Display when fog hides this tile. */
  displayInFog?: boolean;
  /** Display in unexplored (hidden) terrain. */
  displayInHidden?: boolean;
  /** Darken when in fog. */
  dimInFog?: boolean;
  /** Start delay range [min, max] in seconds. */
  startDelay?: [number, number];
  /** Timer type: 'Real' or game time. */
  timer?: string;
  /** Sort bias for layering. */
  sortBias?: number;
  /** Display level: 'High', 'Low', etc. */
  displayLevel?: string;
}

/** One player's block of the game palette, found at the DAT's own colour base. */
export interface PlayerColor {
  name: string;
  colorBase: number;
  minimapColor: [number, number, number];
  /** What an obscured unit's contour is drawn in; a DAT field, not a choice. */
  outlineColor: [number, number, number];
  /** The eight shades AoE2 draws this player's colour with, darkest first. */
  ramp: [number, number, number][];
}

export interface PlayerColors {
  palette: string;
  /** The grey each shade stands for, from the grey player's identity block. */
  shadeLevels: number[];
  players: Record<string, PlayerColor>;
}

/** One DAT terrain slot: a tiling texture spanning `dimensions` tiles. */
export interface ImportedTerrain {
  /** Original DAT rows. Only non-obstructing scenery has a render key; forest
   * resource rows are retained as metadata, never decorative trees. */
  scatter?: { unitId: number; density: number; maskedDensity: number; centered: boolean; key?: string }[];
  /** The DAT slot this is, so the ground can be bucketed by what the map says. */
  terrainId: number;
  soundEvent?: number;
  /** Which of two meeting terrains is painted over the other, and which
   * family of blend masks the edge is drawn with. Both the DAT's own. */
  blendPriority: number;
  blendType: number;
  name: string;
  texture: string;
  image: string;
  dimensions: [number, number];
  /** The DAT's flat-ground minimap shade; `minimapShades` is up, flat, down. */
  minimapColor: [number, number, number];
  minimapShades?: [number, number, number][];
  /** For a water terrain, the preset class the surface is drawn over it in
   * (`WaterPreset.types`); absent on land. */
  waterClass?: string | null;
  /** The mask `TerrainBlend_ps` gates this terrain by where it is drawn
   * over a neighbour (the DAT's `overlay_mask_name`), sampled at the
   * tile's own uv; absent for a terrain that names none. */
  overlayMask?: string | null;
}

/**
 * The owned terrain blend masks, decoded from `blendomatic_x1.dat`.
 *
 * One atlas per blending mode, 31 masks laid left to right, each the
 * reference's own 97x49 diamond. `edges` says which columns face which world
 * neighbour — four interchangeable variants apiece, so a long boundary does
 * not repeat one silhouette.
 */
export interface BlendMasks {
  tile: [number, number];
  modes: THREE.Texture[];
  edges: Record<string, number[]>;
  masksPerMode: number;
  /** Pixels of gutter either side of every column, so a seam sample stays
   * inside its own mask. */
  gutter: number;
  /** The column past the owned masks: the whole diamond, opaque. Ours. */
  solid: number;
  /** DE square tile-axis terrain-family windows; absent/partial in old imports. */
  native?: Partial<Pick<BlendMasks, 'tile' | 'gutter' | 'masksPerMode'>> & {
    modes: Partial<Record<number, THREE.Texture>>;
    /** Family-specific source windows; old imports use the common tile size. */
    tiles?: Partial<Record<number, [number, number]>>;
    /** The authored fade ramp per family (new imports): `ramp[t]` is the
     * overlay alpha at the fraction `t` from a tile's far side to its blend
     * edge, so the length is the family's window side in pixels. The
     * per-configuration windows are composed from it at load; see
     * `blend-windows.ts` and issue #320. */
    ramps?: Partial<Record<number, number[]>>;
    /** The authored four-edge window (the whole-tile "islet" hole) per
     * family, published as its own image. */
    holes?: Partial<Record<number, string>>;
    /** The hole images' red channel, cached at load for the runtime atlas. */
    holePixels?: Partial<Record<number, Uint8Array>>;
    /** The composed runtime atlases, built on first use per family. */
    atlases?: Partial<Record<number, NativeWindowAtlas>>;
  };
}

export function nativeMaskLayout(blends: BlendMasks, mode: number): Pick<BlendMasks, 'tile' | 'gutter' | 'masksPerMode'> | undefined {
  const atlas = nativeWindowAtlas(blends, mode);
  if (atlas) {
    return { tile: [atlas.tile, atlas.tile], gutter: atlas.gutter, masksPerMode: atlas.columns.length };
  }
  const native = blends.native;
  if (!native?.modes[mode] || native.tile === undefined || native.gutter === undefined
    || native.masksPerMode === undefined) return undefined;
  return { tile: native.tiles?.[mode] ?? native.tile, gutter: native.gutter, masksPerMode: native.masksPerMode };
}

/**
 * The composed native window atlas for a family, built on first use from the
 * manifest's authored ramp and the family's authored four-edge hole. Old
 * imports (published window columns, no ramp) return undefined and the
 * classic per-column selection applies.
 */
export function nativeWindowAtlas(blends: BlendMasks, mode: number): NativeWindowAtlas | undefined {
  const native = blends.native;
  if (!native) return undefined;
  const ramp = native.ramps?.[mode];
  if (!ramp) {
    // A partial manifest (or a family the import does not carry) must fall
    // back to the classic path even if an atlas was built earlier in the
    // session: the cache is valid only while the family's ramp is present.
    if (native.atlases) delete native.atlases[mode];
    return undefined;
  }
  const built = native.atlases?.[mode];
  if (built) return built;
  const atlas = composeNativeWindows(ramp, native.holePixels?.[mode]);
  (native.atlases ??= {})[mode] = atlas;
  (native.modes ??= {})[mode] = atlasTexture(atlas);
  return atlas;
}

/** One composed window atlas as a texture: the columns laid left to right,
 * each padded by its replicated-edge gutters, clamped and linear within a
 * column exactly like the published mask sheets. RGBA with the mask in
 * every channel: the blend shaders read `.r`, and the farm patch's
 * classic `alphaMap` material reads `.g`. Rows are stored flipped (texture
 * row `y` carries field row `tile - 1 - y`) because a DataTexture does not
 * flip on upload where the published PNG sheets load flipped: the geometry
 * hands the north corner v1 = 1, which must read the field's north row. */
function atlasTexture(atlas: NativeWindowAtlas): THREE.DataTexture {
  const { tile, gutter, columns } = atlas;
  const pitch = tile + 2 * gutter;
  const width = pitch * columns.length;
  const data = new Uint8Array(width * tile * 4);
  const put = (index: number, value: number) => {
    data[index * 4] = value;
    data[index * 4 + 1] = value;
    data[index * 4 + 2] = value;
    data[index * 4 + 3] = 255;
  };
  for (let column = 0; column < columns.length; column++) {
    const field = columns[column];
    const start = column * pitch;
    for (let y = 0; y < tile; y++) {
      const source = (tile - 1 - y) * tile;
      const left = field[source];
      const right = field[source + tile - 1];
      for (let g = 0; g < gutter; g++) {
        put(y * width + start + g, left);
        put(y * width + start + gutter + tile + g, right);
      }
      for (let x = 0; x < tile; x++) put(y * width + start + gutter + x, field[source + x]);
    }
  }
  const texture = new THREE.DataTexture(data, width, tile);
  texture.colorSpace = THREE.NoColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.channel = 1;
  texture.needsUpdate = true;
  return texture;
}

/**
 * The atlas u of a point `t` (0..1) across mask `column`: the column's
 * pitch is the tile plus its gutters, and `t` spans the tile only.
 */
export function maskU(blends: Pick<BlendMasks, 'tile' | 'gutter' | 'masksPerMode'>, column: number, t: number): number {
  const pitch = blends.tile[0] + 2 * blends.gutter;
  return (column * pitch + blends.gutter + t * blends.tile[0]) / (pitch * blends.masksPerMode);
}

/**
 * One water preset as `water_def.json` states it and the importer carries
 * it: the reference draws water through a shader rather than a tile, and
 * these are that shader's inputs. Texture paths are relative to the content
 * base and are loaded into `ContentAssets.textures` like the terrain.
 */
export interface WaterPreset {
  name: string;
  normal: string;
  normalVelocity: [number, number];
  normalDirection: [[number, number], [number, number]];
  normalAzimuth: number;
  normalScale: number;
  sky: string;
  seaFloor: string;
  sunDirection: [number, number, number];
  sunColor: [number, number, number];
  skyColor: [number, number, number];
  waterColor: [number, number, number];
  seaFloorIntensity: number;
  skyIntensity: number;
  skyRotation: number;
  skyScale: number;
  specularIntensity: number;
  specularPower: number;
  mapScale: number;
  seaFloorScale: number;
  waveAnimationSpeed: number;
  waveRepeatLength: number;
  waveAmplitude: number;
  types: Record<string, { reflectivity: number; opacity: number }>;
}

/** One age as `eras.json` states it: its name and the shield it wears. */
export interface ImportedAge { name?: string; shield: string }

/**
 * The shore foam's frames: four sequences of 128 frames, each over two
 * 8x8 atlases of `frameSize` texels, luminance masks of a crest rolling
 * across the frame to the shore and back. `diag` is for a shore along a
 * tile edge (its crest lies at 45 degrees in the frame, the tile axis once
 * the quad is drawn two to one), `ortho` for a shore stepped along the
 * screen's axes; the second pair of each is the first mirrored.
 */
export interface FoamAtlases {
  diag: string[];
  ortho: string[];
  frameSize: number;
  framesPerRow: number;
}

export interface ContentAssets {
  civilizationForOwner?: (owner: number) => string | undefined;
  civilizationSkins?: Record<string, Map<string, SkinFamily[]>>;
  /** Default colorcorrection.json shadow settings; biome grading is separate. */
  shadows?: { profile: string; strength: number; color: [number, number, number] };
  entities: Record<string, ImportedEntity>;
  /** The base era's ages in order, Dark to Imperial. */
  ages: ImportedAge[];
  /** Skin families by the base key they stand in for. */
  skins: Map<string, SkinFamily[]>;
  terrain: Record<string, ImportedTerrain>;
  /** Water presets by `water_def.json` index; absent without owned content. */
  water?: Record<string, WaterPreset>;
  /** The shore foam's frame atlases (`WaveAnim_ps`); absent without owned content. */
  foam?: FoamAtlases;
  textures: Map<string, THREE.Texture>;
  /** Starts fetching a sprite page that `textures` lacks; a page lands in
   * the map when decoded. Absent in the tests, which fill the map themselves. */
  loadTexture?: (image: string) => void;
  /** True when no lazy sprite fetches or paced GPU uploads are in flight. */
  isTextureLoaderIdle?: () => boolean;
  /** Soft VRAM cache budget in bytes for the active renderer/device policy. */
  spriteCacheBudgetBytes?: number;
  /** Only lazy sprite pages; terrain, water and palette textures are pinned. */
  spriteResidency?: SpriteResidency;
  playerColors?: PlayerColors;
  /** One 256-texel ramp per player, indexed by a sprite's own grey. */
  playerRamps: Map<number, THREE.DataTexture>;
  blends?: BlendMasks;
  /** The reference's particle effects the content names, by name. */
  particles?: Record<string, ParticleEffect>;
}

interface UiMaterial {
  type: string;
  blend?: string | null;
  texture?: string;
  /** For a player-coloured icon: the owner's weight per pixel, white where all of it. */
  playerColorMask?: string;
  color?: { r: number; g: number; b: number; a: number };
}
export interface UiLayoutWidget {
  Name?: string;
  Type?: string;
  ViewPort?: { xorigin: number; yorigin: number; width: number; height: number; alignment?: string };
  /** An `Anchor` widget carries a bare origin here instead of a ViewPort. */
  Anchor?: { xorigin: number; yorigin: number };
  StateMaterials?: Record<string, { Material?: string; Color?: { r: number; g: number; b: number; a: number }; Font?: {
    PointSize: number; Style?: string; TextColor?: { r: number; g: number; b: number; a: number };
    TextOutlineWidth?: number;
  } }>;
  Box?: { gridstep: number };
  TextBox?: { linesize: number; linespacer: number };
  ChildWidgets?: UiLayoutWidget[];
}
export interface UiLayout {
  viewPort: { width: number; height: number; xorigin: number; yorigin: number; alignment?: string };
  widgets: UiLayoutWidget[];
}
/** A key the reference binds, as `hotkeys.json` gives it. */
export interface ImportedHotkey { key: string; control?: boolean; shift?: boolean; alt?: boolean }
export interface HotkeyProfile {
  goto?: Record<string, ImportedHotkey>;
  selectAll?: Record<string, ImportedHotkey>;
  commands: Record<string, ImportedHotkey | null>;
  names: Record<string, ImportedHotkey | null>;
  actions: Record<string, ImportedHotkey | null>;
}

export interface UiAssets {
  objectivesStrings?: Record<string, string>;
  techTrees?: Record<string, import('./techtree').TechTreeData>;
  techTreeStrings?: Record<string, string>;
  techTreeLayout?: import('./techtree').TechTreeLayout;
  base: string;
  commandButtons?: Record<string, { name: string; slot: number; iconId: number; helpId?: number; moreHelpId?: number }>;
  hotkeyProfiles?: Record<string, HotkeyProfile>;
  /** Native owned CUR files; dimensions and hotspots come from the CUR header. */
  cursors?: Record<string, { image: string; size: [number, number]; hotspot: [number, number] }>;
  /** The reference's faces, copied as they ship: file name -> path under `base`. */
  fonts?: Record<string, string>;
  /** Losslessly packed RGB distance glyphs; absent in open/older imports. */
  sdfFont?: import('./sdf-text').SDFFont | null;
  /** `UIColors.json`: per player colour name, the tints its text and bars use. */
  colors?: { PresetColors?: Record<string, number[]>; ColorTables?: Record<string, Record<string, number[]>> };
  colorPalettes?: Record<string, NonNullable<UiAssets['colors']>>;
  colorTags?: Record<string, number[]>;
  nativeFeedback?: {
    options?: { panelWidth: number; panelHeight: number; fontSize: number; headingSize: number; frame?: NativeSlices };
    diplomacy?: { width: number; columns: string[]; rowHeight: number; tributeSize: number[]; closeSize: number[];
      buttonWidth: number; icons: Record<string, string>; fonts: Record<string, number> };
    images: Record<string, string>;
    fonts: Record<string, string>;
    button: { height: number; fontSize: number; border: number; borderColor: string; gradient: { color: string; offset: number }[] };
    confirm: { messageWidth: number; fontSize: number; rows: string[]; buttonWidth: number; buttonMargin: number[];
      side: number; close: number[]; gradient: { color: string; offset: number }[]; frame: NativeSlices };
    end: { frame: { left: number; top: number; width: number; height: number }; defeat: NativeSlices; victory: NativeSlices;
      gridTop: number; gridHeight: number; rows: { Height: string; MinHeight?: string }[]; titleRows: string[];
      fontSize: number; buttonWidth: number; buttonGap: number; separator: number[];
      defeatGradient: { color: string; offset: number }[]; victoryGradient: { color: string; offset: number }[] };
  };
  /** Keys taken from the reference's own `hotkeys.json`, per action. */
  hotkeys?: { goto?: Record<string, ImportedHotkey>; selectAll?: Record<string, ImportedHotkey> };
  layouts: Record<string, UiLayout>;
  materials: Record<string, UiMaterial>;
  icons: Record<string, Record<string, string>>;
}

export interface NativeSlices { images: string[]; columns: number[]; rows: number[] }

export interface AudioAssets {
  music?: { playlist: string[] };
  base: string;
  audio: Record<string, { event: string; files: { file: string; mediaId: number; seconds: number }[]; layers?: AudioLayer[] }>;
  /** Reviewed source gaps; these aliases deliberately have no playable substitute. */
  unavailable?: Record<string, { event: string; eventId: number; switch: string;
    reason: 'event-absent-from-owned-banks'; issue: number }>;
}

export interface AudioLayer {
  actionId: number;
  fileIndices: number[];
  delaySeconds: number;
  delayRange: [number, number];
  fadeSeconds: number;
  fadeRange: [number, number];
  probability: number;
  probabilityRange: [number, number];
  curve: number;
}

const CONTENT_BASE = '/imported/aoe2/';
const UI_BASE = '/imported/aoe2/ui/';
const AUDIO_BASE = '/imported/aoe2/audio/';

async function fetchJson<T>(url: string): Promise<T | undefined> {
  try {
    const response = await fetch(url);
    if (!response.ok) return undefined;
    return await response.json() as T;
  } catch {
    return undefined;
  }
}

export const RAMP_LEVELS = 256;

/**
 * A player's ramp resolved for every grey a sprite can carry.
 *
 * The player-colour art is painted in greys, and the palette holds only eight
 * shades per player. `shadeLevels` says which grey each of those eight shades
 * stands for - it is the grey player's own block, which is why that block is an
 * identity ramp - so inverting it turns a sprite's grey into a position in this
 * player's block. Positions between two shades interpolate, which keeps a
 * smooth gradient without inventing a colour outside the player's own eight.
 */
export function rampLut(ramp: [number, number, number][], shadeLevels: number[]): Uint8Array {
  const data = new Uint8Array(RAMP_LEVELS * 4);
  const last = ramp.length - 1;
  for (let grey = 0; grey < RAMP_LEVELS; grey++) {
    let index = 0;
    while (index < last - 1 && shadeLevels[index + 1] < grey) index++;
    const span = shadeLevels[index + 1] - shadeLevels[index];
    const fraction = Math.max(0, Math.min(1, span > 0 ? (grey - shadeLevels[index]) / span : 0));
    for (let channel = 0; channel < 3; channel++) {
      data[grey * 4 + channel] = Math.round(
        ramp[index][channel] + (ramp[index + 1][channel] - ramp[index][channel]) * fraction,
      );
    }
    data[grey * 4 + 3] = 255;
  }
  return data;
}

function rampTexture(color: PlayerColor, shadeLevels: number[]): THREE.DataTexture {
  const texture = new THREE.DataTexture(rampLut(color.ramp, shadeLevels), RAMP_LEVELS, 1);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

export async function loadContentAssets(renderer?: BcRenderer, search = globalThis.location?.search ?? ''): Promise<ContentAssets | undefined> {
  const manifest = await fetchJson<{
    entities: Record<string, ImportedEntity>;
    civilizations?: Record<string, { entities: Record<string, ImportedEntity> }>;
    ages?: ImportedAge[];
    terrain?: Record<string, ImportedTerrain>;
    water?: Record<string, WaterPreset>;
    shadows?: ContentAssets['shadows'];
    foam?: FoamAtlases;
    playerColors?: PlayerColors;
    particles?: Record<string, ParticleEffect>;
  }>(`${CONTENT_BASE}manifest.json`);
  if (!manifest) return undefined;
  expandAtlasFrames(manifest);

  const rootSkins = skinFamilies(manifest.entities);
  const civilizationSkins: Record<string, Map<string, SkinFamily[]>> = {};
  for (const [civ, profile] of Object.entries(manifest.civilizations ?? {})) {
    civilizationSkins[civ] = skinFamilies(profile.entities);
    for (const [key, entity] of Object.entries(profile.entities)) {
      manifest.entities[`civilizations/${civ}/${key}`] = entity;
    }
  }
  const textures = new Map<string, THREE.Texture>();
  // Collect scatter image URLs:
  // - `scatterShadowImages` stay PNG because `scatter.ts` draws them with plain `MeshBasicMaterial`.
  // - `pinnedScatterImages` (static map-lifetime decoration bodies + shadows, ~2–5 MiB/biome)
  //   stay pinned in `textures` like terrain/water so paused ticks that skip `fillScatter()`
  //   never evict a still-visible scatter mesh's backing texture.
  const scatterShadowImages = new Set<string>();
  const pinnedScatterImages = new Set<string>();
  const scatterKeys = new Set<string>();
  for (const slot of Object.values(manifest.terrain ?? {})) {
    for (const row of slot.scatter ?? []) {
      if (row.key) scatterKeys.add(row.key);
    }
  }
  for (const [key, entity] of Object.entries(manifest.entities)) {
    if (entity.category !== 'decoration' && !scatterKeys.has(key)) continue;
    const body = entity.atlases?.['idle'];
    if (body) {
      for (const page of [body, ...(body.pages ?? [])]) pinnedScatterImages.add(page.image);
    }
    const shadow = entity.atlases?.['idle-shadow'];
    if (shadow) {
      for (const page of [shadow, ...(shadow.pages ?? [])]) {
        scatterShadowImages.add(page.image);
        pinnedScatterImages.add(page.image);
      }
    }
  }

  const caps = renderer && !forcePng(search) ? bcCapabilities(renderer) : { bc1: false, bc4: false };
  // Index after profile expansion; annexes and particle flipbooks are sprite
  // pages too. Shadow and damage layers use GPU-compressed BC4 through
  // `makeMaskPiece`'s red-channel node shader when RGTC/BC is supported.
  const bcPages = new Map<string, { image: string; format: 'bc1' | 'bc4'; size: [number, number] }>();
  const indexAtlas = (atlas: Atlas, atlasKey?: string) => {
    const isBc4Mask = atlasKey !== undefined && (atlasKey.endsWith('-shadow') || atlasKey.endsWith('-damage'));
    for (const page of [atlas, ...(atlas.pages ?? [])]) {
      if (page.bc?.format === 'bc1' && caps.bc1) {
        bcPages.set(page.image, { ...page.bc, format: 'bc1', size: page.size });
      } else if (page.bc?.format === 'bc4' && caps.bc4 && isBc4Mask && !scatterShadowImages.has(page.image)) {
        bcPages.set(page.image, { ...page.bc, format: 'bc4', size: page.size });
      }
    }
  };
  for (const entity of Object.values(manifest.entities)) {
    for (const part of [entity, ...(entity.annexes ?? [])]) {
      for (const [atlasKey, atlas] of Object.entries(part.atlases ?? {})) indexAtlas(atlas, atlasKey);
    }
  }
  for (const particle of Object.values(manifest.particles ?? {})) indexAtlas(particle.atlas);
  const cachePolicy = spriteCachePolicy(renderer);
  const spriteResidency = new SpriteResidency(textures, undefined, cachePolicy);
  // Bound per-frame GPU texture upload bursts (e.g. late-game lazy sprite page
  // loads such as 8-32 MiB BC1/BC4 or death-playercolor PNG sheets) so WebGPU
  // `writeTexture` / WebGL2 `texSubImage2D` never trigger multi-page pipeline
  // stalls during live ticks while still keeping startup loads responsive.
  const uploadPacer = new TextureUploadPacer({
    maxMsPerFrame: 2,
    maxBytesPerFrame: 4 * 1024 * 1024,
    maxTasksPerFrame: 2,
    oversizeCooldownFrames: 1,
  });
  const canPreuploadPng = hasGpuUploadBackend(renderer);
  const loader = new THREE.TextureLoader();
  const jobs: Promise<void>[] = [];
  // Sprite pages load on demand (`spriteTexture`); this is what a miss starts.
  const pending = new Set<string>();
  const waiting: string[] = [];
  const failedAt = new Map<string, number>();
  let active = 0;
  const loadTexture = (image: string) => {
    if (textures.has(image) || pending.has(image)) return;
    // Avoid retrying an absent page every render frame; allow recovery after a local import.
    if (performance.now() - (failedAt.get(image) ?? -Infinity) < 10_000) return;
    pending.add(image);
    waiting.push(image);
    pumpTextures();
  };
  const pumpTextures = () => {
    // Bound simultaneous PNG decoding/upload pressure when a new area comes into view.
    while (active < 4 && waiting.length) {
      active++;
      startTexture(waiting.shift()!);
    }
  };
  const startTexture = (image: string) => {
    const loadPage = async () => {
      const bc = bcPages.get(image);
      let texture: THREE.Texture | undefined = bc ? await loadBcTexture(
        CONTENT_BASE + bc.image, bc.format, bc.size,
        compressed => uploadPacer.enqueue(
          bc.size[0] * bc.size[1] / 2,
          () => uploadBcTexture(renderer!, compressed),
        ),
      ) : undefined;
      if (!texture) {
        texture = await loadPngTexture(CONTENT_BASE + image, loader);
        texture.colorSpace = THREE.SRGBColorSpace;
        // Half-texel UV insets prevent neighbouring frame bleed. Mipmaps
        // would mix atlas frames; x2 art at half size uses a 2x2 box filter.
        texture.magFilter = THREE.LinearFilter;
        texture.minFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        // Player-colour RGB is lookup data, not an sRGB picture.
        if (/-playercolor(-p\d+)?\.png$/.test(image)) texture.colorSpace = THREE.NoColorSpace;
        // Pre-upload PNG textures in the paced per-frame queue before publishing
        // so `_renderTransparents -> _init -> texSubImage2D` never stalls a frame.
        if (canPreuploadPng) {
          const img = texture.image as { width?: number; height?: number; close?: () => void } | null | undefined;
          const pngBytes = (img?.width ?? 0) * (img?.height ?? 0) * 4;
          try {
            await uploadPacer.enqueue(pngBytes, () => { renderer!.initTexture(texture!); });
          } catch (error) {
            texture.dispose();
            if (typeof img?.close === 'function') img.close();
            texture.source.data = null;
            throw error;
          }
        }
      }
      if (pinnedScatterImages.has(image)) textures.set(image, texture);
      else spriteResidency.add(image, texture);
      failedAt.delete(image);
    };
    void loadPage().catch(error => {
      failedAt.set(image, performance.now());
      console.error(`sprite page ${image} failed to load`, error);
    }).finally(() => {
      // One completion path for BC, BC→PNG, PNG and failures.
      pending.delete(image);
      active--;
      pumpTextures();
    });
  };
  const terrain = manifest.terrain ?? {};
  const masksStarted = new Set<string>();
  for (const slot of Object.values(terrain)) {
    jobs.push(loader.loadAsync(CONTENT_BASE + slot.image).then(texture => {
      texture.colorSpace = THREE.SRGBColorSpace;
      // Terrain is a continuous tiling surface, not a sprite atlas: repeat it
      // and filter smoothly so tile seams do not show at any zoom.
      texture.wrapS = THREE.RepeatWrapping;
      texture.wrapT = THREE.RepeatWrapping;
      texture.magFilter = THREE.LinearFilter;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.generateMipmaps = true;
      // The dimetric projection squashes a tile to half its height, so the
      // ground minifies about twice as fast vertically as horizontally.
      // Isotropic mipmapping would pick the level for the worst axis and blur
      // away detail the 2048px source actually has; sample along the axis
      // instead. 16 is the WebGPU maximum.
      texture.anisotropy = 16;
      textures.set(slot.image, texture);
    }));
    // The overlay mask tiles with the terrain at the same uv; it is data,
    // read by its red.
    if (slot.overlayMask && !masksStarted.has(slot.overlayMask)) {
      const mask = slot.overlayMask;
      masksStarted.add(mask);
      jobs.push(loader.loadAsync(CONTENT_BASE + mask).then(texture => {
        texture.colorSpace = THREE.NoColorSpace;
        texture.wrapS = THREE.RepeatWrapping;
        texture.wrapT = THREE.RepeatWrapping;
        texture.magFilter = THREE.LinearFilter;
        texture.minFilter = THREE.LinearMipmapLinearFilter;
        texture.generateMipmaps = true;
        // TerrainBlend_ps binds g_MaskTexture through sBilinear, unlike the
        // terrain pictures' sAnisotropic. Anisotropy here spreads the authored
        // crossing mask and disagrees with its bilinear source samples (#116).
        texture.anisotropy = 1;
        textures.set(mask, texture);
      }));
    }
  }
  // The water shader's textures. The normal map and the sea floor tile
  // across the water like terrain; the sky dome is looked up by a reflected
  // direction and is clamped. The normal map is data, not colour.
  const water = manifest.water ?? {};
  const waterImages = new Set<string>();
  for (const preset of Object.values(water)) {
    for (const image of [preset.normal, preset.sky, preset.seaFloor]) waterImages.add(image);
  }
  for (const image of waterImages) {
    jobs.push(loader.loadAsync(CONTENT_BASE + image).then(texture => {
      const sky = image === Object.values(water).find(p => p.sky === image)?.sky;
      const normal = Object.values(water).some(p => p.normal === image);
      texture.colorSpace = normal ? THREE.NoColorSpace : THREE.SRGBColorSpace;
      texture.wrapS = sky ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
      texture.wrapT = texture.wrapS;
      texture.magFilter = THREE.LinearFilter;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.generateMipmaps = true;
      texture.anisotropy = 16;
      textures.set(image, texture);
    }));
  }
  // The foam atlases: luminance masks of frames, read by their red.
  for (const image of [...(manifest.foam?.diag ?? []), ...(manifest.foam?.ortho ?? [])]) {
    jobs.push(loader.loadAsync(CONTENT_BASE + image).then(texture => {
      texture.colorSpace = THREE.NoColorSpace;
      texture.wrapS = THREE.ClampToEdgeWrapping;
      texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.magFilter = THREE.LinearFilter;
      texture.minFilter = THREE.LinearMipmapLinearFilter;
      texture.generateMipmaps = true;
      textures.set(image, texture);
    }));
  }
  await Promise.all(jobs);
  const playerColors = manifest.playerColors;
  const playerRamps = new Map<number, THREE.DataTexture>();
  for (const [player, color] of Object.entries(playerColors?.players ?? {})) {
    playerRamps.set(Number(player), rampTexture(color, playerColors!.shadeLevels));
  }
  // The blend masks. They are sampled per tile in the mesh's second UV set,
  // so they must not repeat or filter across a column boundary: clamped, and
  // linear only within a mask.
  let blends: BlendMasks | undefined;
  type BlendEntry = { image: string; masks: number; tile?: [number, number] };
  const blendSpec = (manifest as { blends?: { tile: [number, number]; gutter?: number; modes: BlendEntry[];
    edges: Record<string, number[]>; solid: number;
    native?: { ramps?: Record<string, number[]>; holes?: Record<string, string>;
      tile?: [number, number]; gutter?: number; modes?: Record<string, BlendEntry> };
  } }).blends;
  if (blendSpec?.modes?.length) {
    const loadMask = (mode: BlendEntry) => loader.loadAsync(CONTENT_BASE + mode.image).then(texture => {
      texture.colorSpace = THREE.NoColorSpace;
      texture.wrapS = THREE.ClampToEdgeWrapping;
      texture.wrapT = THREE.ClampToEdgeWrapping;
      texture.magFilter = THREE.LinearFilter;
      texture.minFilter = THREE.LinearFilter;
      texture.generateMipmaps = false;
      // The mask rides in the mesh's second UV set; the terrain it fades
      // keeps the first.
      texture.channel = 1;
      return texture;
    });
    const modes = await Promise.all(blendSpec.modes.map(loadMask));
    blends = {
      tile: blendSpec.tile, modes, edges: blendSpec.edges,
      masksPerMode: blendSpec.modes[0].masks, gutter: blendSpec.gutter ?? 0, solid: blendSpec.solid,
    };
    const nativeRamps = blendSpec.native?.ramps;
    if (nativeRamps && Object.keys(nativeRamps).length) {
      // New imports carry each family's authored fade ramp and its authored
      // four-edge hole; the per-configuration windows are composed from them
      // on first use (`nativeWindowAtlas`). Read the holes now, while the
      // page is already fetching its content, so composition stays
      // synchronous later.
      const ramps: Partial<Record<number, number[]>> = {};
      const holes: Partial<Record<number, string>> = {};
      const holePixels: Partial<Record<number, Uint8Array>> = {};
      for (const [mode, ramp] of Object.entries(nativeRamps)) {
        ramps[Number(mode)] = ramp;
        const hole = blendSpec.native?.holes?.[mode];
        if (hole) {
          holes[Number(mode)] = hole;
          const pixels = await readPixels(CONTENT_BASE + hole);
          const bytes = new Uint8Array(pixels.width * pixels.height);
          for (let index = 0; index < bytes.length; index++) bytes[index] = pixels.data[index * 4];
          holePixels[Number(mode)] = bytes;
        }
      }
      blends.native = { ramps, holes, holePixels, modes: {} };
    } else if (blendSpec.native && Object.keys(blendSpec.native.modes ?? {}).length) {
      const entries = Object.entries(blendSpec.native.modes!);
      const nativeModes = await Promise.all(entries.map(async ([mode, entry]) => [Number(mode), await loadMask(entry)]));
      blends.native = { tile: blendSpec.native.tile, gutter: blendSpec.native.gutter,
        masksPerMode: entries[0][1].masks, modes: Object.fromEntries(nativeModes),
        tiles: Object.fromEntries(entries.filter(([, entry]) => entry.tile).map(([mode, entry]) => [Number(mode), entry.tile])) };
    }
  }
  return {
    entities: manifest.entities, skins: rootSkins, civilizationSkins, ages: manifest.ages ?? [],
    terrain, water: Object.keys(water).length ? water : undefined,
    shadows: manifest.shadows,
    foam: manifest.foam?.diag?.length ? manifest.foam : undefined,
    textures, loadTexture,
    isTextureLoaderIdle: () => active === 0 && waiting.length === 0 && uploadPacer.isIdle,
    spriteCacheBudgetBytes: cachePolicy.budgetBytes,
    spriteResidency, playerColors, playerRamps, blends, particles: manifest.particles,
  };
}

async function loadPngTexture(url: string, loader: THREE.TextureLoader): Promise<THREE.Texture> {
  if (typeof createImageBitmap !== 'function' || typeof fetch !== 'function') {
    return loader.loadAsync(url);
  }
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const blob = await response.blob();
  // Decode and flip rows off the main thread without premultiplying alpha or
  // altering data channels (playercolor RGB is greyscale LUT data). With rows
  // already bottom-up, `flipY = false` matches HTMLImageElement's uploaded row
  // order on both WebGL2 and WebGPU without triggering a shader UV flip variant.
  const bitmap = await createImageBitmap(blob, {
    imageOrientation: 'flipY',
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
  const texture = new THREE.Texture(bitmap);
  texture.flipY = false;
  texture.needsUpdate = true;
  return texture;
}

export interface UploadPacerOptions {
  /** Stop starting more GPU uploads in a frame once this CPU time elapses. */
  maxMsPerFrame?: number;
  /** Stop starting more GPU uploads in a frame once this byte volume is queued. */
  maxBytesPerFrame?: number;
  /** Maximum number of texture upload tasks started in a single animation frame. */
  maxTasksPerFrame?: number;
  /** Extra animation frames to wait after an oversized (`> maxBytesPerFrame`)
   * single-page upload before starting the next queued upload so the GPU queue
   * drains without back-to-back multi-frame stalls. */
  oversizeCooldownFrames?: number;
  now?: () => number;
  schedule?: (cb: () => void) => void;
}

interface UploadTask {
  bytes: number;
  run: () => void | Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

function defaultFrameScheduler(cb: () => void): void {
  if (typeof requestAnimationFrame !== 'function') {
    cb();
    return;
  }
  let fired = false;
  const once = () => {
    if (fired) return;
    fired = true;
    clearTimeout(timer);
    cancelAnimationFrame(raf);
    cb();
  };
  const raf = requestAnimationFrame(once);
  // Safety fallback if the browser throttles/suspends rAF in a hidden tab.
  const timer = setTimeout(once, 50);
}

/** Per-frame GPU texture upload pacer. Guarantees at least one upload per frame
 * so huge atlases never starve, then defers remaining work to the next frame
 * once the CPU-time, byte-volume, or per-frame page-count budget is reached. */
export class TextureUploadPacer {
  private queue: UploadTask[] = [];
  private scheduled = false;
  private cooldownFramesRemaining = 0;
  private maxMsPerFrame: number;
  private maxBytesPerFrame: number;
  private maxTasksPerFrame: number;
  private oversizeCooldownFrames: number;
  private now: () => number;
  private schedule: (cb: () => void) => void;

  constructor(options: UploadPacerOptions = {}) {
    this.maxMsPerFrame = options.maxMsPerFrame ?? 4;
    this.maxBytesPerFrame = options.maxBytesPerFrame ?? 16 * 1024 * 1024;
    this.maxTasksPerFrame = options.maxTasksPerFrame ?? Infinity;
    this.oversizeCooldownFrames = Math.max(0, options.oversizeCooldownFrames ?? 0);
    this.now = options.now ?? (() => performance.now());
    this.schedule = options.schedule ?? defaultFrameScheduler;
  }

  /** True when no GPU texture uploads are queued or actively draining. */
  get isIdle(): boolean {
    return this.queue.length === 0 && !this.scheduled;
  }

  enqueue(bytes: number, run: () => void | Promise<void>): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.queue.push({ bytes: Math.max(0, bytes), run, resolve, reject });
      if (!this.scheduled) {
        this.scheduled = true;
        this.schedule(() => this.drain());
      }
    });
  }

  private drain(): void {
    this.scheduled = false;
    if (this.cooldownFramesRemaining > 0 && this.queue.length > 0) {
      this.cooldownFramesRemaining--;
      this.scheduled = true;
      this.schedule(() => this.drain());
      return;
    }
    const start = this.now();
    let uploadedBytes = 0;
    let count = 0;
    while (this.queue.length > 0) {
      if (count > 0 && (
        count >= this.maxTasksPerFrame
        || this.now() - start >= this.maxMsPerFrame
        || uploadedBytes >= this.maxBytesPerFrame
        || uploadedBytes + this.queue[0].bytes > this.maxBytesPerFrame
      )) {
        break;
      }
      const task = this.queue.shift()!;
      count++;
      uploadedBytes += task.bytes;
      try {
        const result = task.run();
        if (result && typeof (result as Promise<void>).then === 'function') {
          (result as Promise<void>).then(task.resolve, task.reject);
        } else {
          task.resolve();
        }
      } catch (error) {
        task.reject(error);
      }
    }
    if (this.oversizeCooldownFrames > 0 && uploadedBytes > this.maxBytesPerFrame) {
      this.cooldownFramesRemaining = this.oversizeCooldownFrames;
    }
    if (this.queue.length > 0 && !this.scheduled) {
      this.scheduled = true;
      this.schedule(() => this.drain());
    }
  }
}

/** Core Dark/Feudal buildings whose civ-specific sheets are small (0.04–4.4 MiB)
 * and commonly appear on the first pan to an enemy or allied base. Animated
 * windmills (`mill`, ~82 MiB uncompressed) are deliberately excluded. */
export const PREWARM_CORE_BUILDING_KEYS = [
  'town-center', 'house', 'barracks', 'lumber-camp', 'mining-camp',
  'palisade-wall', 'palisade-gate', 'archery-range', 'blacksmith', 'market', 'watch-tower',
] as const;

export const PREWARM_CORE_UNIT_KEYS = [
  'villager', 'villager-female', 'scout-cavalry', 'eagle-scout', 'militia', 'archer',
] as const;

export const PREWARM_CORE_RESOURCE_KEYS = [
  'gold', 'stone', 'berries', 'boar', 'deer',
] as const;

const PREWARM_BUILDING_ATLAS_RE = /^(annex\d+-)?(idle|construction)(-feudal)?(-shadow|-playercolor)?$/;
const PREWARM_UNIT_ATLAS_RE = /^(idle|walk)(-shadow|-playercolor)?$/;

export interface PrewarmCandidate {
  readonly image: string;
  readonly bytes: number;
  readonly priority: number;
}

export interface PrewarmOptions {
  /** Skip single sprite pages larger than this estimated GPU byte size (default 8 MiB). */
  maxPageBytes?: number;
  /** Cap cumulative prewarmed GPU byte volume per match (default 48 MiB, or 24 MiB on <=512 MiB budget). */
  maxTotalBytes?: number;
}

function estimatePageBytes(page: AtlasPage): number {
  const pixels = (page.size[0] || 0) * (page.size[1] || 0);
  return page.bc ? Math.ceil(pixels / 2) : pixels * 4;
}

/**
 * Collect the bounded, prioritized set of cold Dark/Feudal sprite pages for
 * the match's civilizations (caller passes non-local civilizations first so
 * enemy/ally base buildings warm up before local Feudal upgrades).
 * Purely deterministic and fog-of-war safe: depends only on the public lobby
 * civilization list and already-loaded texture keys.
 */
export function collectMatchCivPrewarmPages(
  assets: Pick<ContentAssets, 'entities' | 'textures' | 'spriteCacheBudgetBytes'>,
  civilizations: readonly string[],
  options: PrewarmOptions = {},
): PrewarmCandidate[] {
  const maxPageBytes = options.maxPageBytes ?? 8 * 1024 * 1024;
  const lowVram = (assets.spriteCacheBudgetBytes ?? 1024 * 1024 * 1024) <= 512 * 1024 * 1024;
  const maxTotalBytes = options.maxTotalBytes ?? (lowVram ? 24 * 1024 * 1024 : 48 * 1024 * 1024);

  const uniqueCivs: string[] = [];
  for (let i = 0; i < civilizations.length; i++) {
    const civ = civilizations[i];
    if (civ && !uniqueCivs.includes(civ)) uniqueCivs.push(civ);
  }
  if (uniqueCivs.length === 0) return [];

  const seen = new Map<string, PrewarmCandidate>();
  const considerAtlas = (atlas: Atlas | undefined, priority: number) => {
    if (!atlas) return;
    const pages = atlas.pages && atlas.pages.length > 0 ? atlas.pages : [atlas];
    for (let i = 0; i < pages.length; i++) {
      const page = pages[i];
      if (!page?.image || assets.textures.has(page.image)) continue;
      const bytes = estimatePageBytes(page);
      if (bytes <= 0 || bytes > maxPageBytes) continue;
      const existing = seen.get(page.image);
      if (!existing || priority < existing.priority) {
        seen.set(page.image, { image: page.image, bytes, priority });
      }
    }
  };
  const resolveEntity = (civ: string, key: string): ImportedEntity | undefined =>
    assets.entities[`civilizations/${civ}/${key}`] ?? assets.entities[key];

  // Other players' civilizations (index 0..n-2 when local civ is appended last,
  // or all civs when distinct) get top priority for Dark/Feudal base buildings.
  for (let c = 0; c < uniqueCivs.length; c++) {
    const civ = uniqueCivs[c];
    const isLastCiv = uniqueCivs.length > 1 && c === uniqueCivs.length - 1;
    const buildingPriority = isLastCiv ? 1 : 0;
    const unitPriority = isLastCiv ? 3 : 2;
    for (let k = 0; k < PREWARM_CORE_BUILDING_KEYS.length; k++) {
      const imported = resolveEntity(civ, PREWARM_CORE_BUILDING_KEYS[k]);
      if (!imported) continue;
      const parts = imported.annexes?.length ? [imported, ...imported.annexes] : [imported];
      for (let p = 0; p < parts.length; p++) {
        const atlases = parts[p].atlases;
        if (!atlases) continue;
        for (const [atlasKey, atlas] of Object.entries(atlases)) {
          if (PREWARM_BUILDING_ATLAS_RE.test(atlasKey)) considerAtlas(atlas, buildingPriority);
        }
      }
    }
    for (let k = 0; k < PREWARM_CORE_UNIT_KEYS.length; k++) {
      const imported = resolveEntity(civ, PREWARM_CORE_UNIT_KEYS[k]);
      if (!imported?.atlases) continue;
      for (const [atlasKey, atlas] of Object.entries(imported.atlases)) {
        if (PREWARM_UNIT_ATLAS_RE.test(atlasKey)) considerAtlas(atlas, unitPriority);
      }
    }
  }

  for (let k = 0; k < PREWARM_CORE_RESOURCE_KEYS.length; k++) {
    const imported = assets.entities[PREWARM_CORE_RESOURCE_KEYS[k]];
    if (!imported?.atlases) continue;
    for (const [atlasKey, atlas] of Object.entries(imported.atlases)) {
      if (PREWARM_UNIT_ATLAS_RE.test(atlasKey)) considerAtlas(atlas, 1);
    }
  }

  const ordered = [...seen.values()].sort((a, b) =>
    a.priority - b.priority || a.bytes - b.bytes || (a.image < b.image ? -1 : a.image > b.image ? 1 : 0));
  const bounded: PrewarmCandidate[] = [];
  let totalBytes = 0;
  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i];
    if (totalBytes + item.bytes > maxTotalBytes) continue;
    bounded.push(item);
    totalBytes += item.bytes;
  }
  return bounded;
}

export interface IdleSpritePrewarmerOptions extends PrewarmOptions {
  /** Calm idle frames to wait after match start/reset before trickling pages (default 45). */
  warmupDelayFrames?: number;
  /** Minimum calm frames between speculative prewarm requests (default 2). */
  minFrameInterval?: number;
  /** Stop prewarming once SpriteResidency reaches this fraction of its soft budget (default 0.5). */
  maxResidencyFraction?: number;
}

/**
 * Gentle idle-frame sprite pre-warmer: once opening loads finish and both the
 * texture fetch queue and `TextureUploadPacer` are idle, trickles at most one
 * small enemy/match-civ base page per interval so panning to an enemy base
 * avoids cold multi-hundred-millisecond upload spikes while never competing
 * with visible on-demand pages.
 */
export class IdleSpritePrewarmer {
  private readonly warmupDelayFrames: number;
  private readonly minFrameInterval: number;
  private readonly maxPageBytes?: number;
  private readonly maxTotalBytes?: number;
  private readonly maxResidencyFraction: number;
  private lastAssets: ContentAssets | undefined;
  private lastCivsRef: readonly string[] | undefined;
  private lastCivKey = '';
  private queue: PrewarmCandidate[] = [];
  private cursor = 0;
  private calmFrames = 0;
  private cooldown = 0;
  private _requestedCount = 0;

  constructor(options: IdleSpritePrewarmerOptions = {}) {
    this.warmupDelayFrames = Math.max(0, options.warmupDelayFrames ?? 45);
    this.minFrameInterval = Math.max(0, options.minFrameInterval ?? 2);
    this.maxPageBytes = options.maxPageBytes;
    this.maxTotalBytes = options.maxTotalBytes;
    this.maxResidencyFraction = options.maxResidencyFraction ?? 0.5;
  }

  get requestedCount(): number {
    return this._requestedCount;
  }

  get remainingCount(): number {
    return Math.max(0, this.queue.length - this.cursor);
  }

  reset(): void {
    this.lastAssets = undefined;
    this.lastCivsRef = undefined;
    this.lastCivKey = '';
    this.queue = [];
    this.cursor = 0;
    this.calmFrames = 0;
    this.cooldown = 0;
  }

  step(
    assets: ContentAssets | undefined,
    civilizations: readonly string[],
    calm = true,
  ): string | undefined {
    if (!calm || !assets?.loadTexture || civilizations.length === 0) return undefined;
    if (assets.isTextureLoaderIdle && !assets.isTextureLoaderIdle()) return undefined;

    if (this.lastAssets !== assets || this.lastCivsRef !== civilizations) {
      const civKey = civilizations.join(',');
      if (this.lastAssets !== assets || this.lastCivKey !== civKey) {
        this.lastAssets = assets;
        this.lastCivKey = civKey;
        this.queue = collectMatchCivPrewarmPages(assets, civilizations, {
          ...(this.maxPageBytes !== undefined ? { maxPageBytes: this.maxPageBytes } : {}),
          ...(this.maxTotalBytes !== undefined ? { maxTotalBytes: this.maxTotalBytes } : {}),
        });
        this.cursor = 0;
        this.calmFrames = 0;
        this.cooldown = 0;
      }
      this.lastCivsRef = civilizations;
    }

    if (this.cursor >= this.queue.length) return undefined;

    this.calmFrames++;
    if (this.calmFrames <= this.warmupDelayFrames) return undefined;

    if (this.cooldown > 0) {
      this.cooldown--;
      return undefined;
    }

    while (this.cursor < this.queue.length && assets.textures.has(this.queue[this.cursor].image)) {
      this.cursor++;
    }
    if (this.cursor >= this.queue.length) return undefined;

    const candidate = this.queue[this.cursor];
    const budget = assets.spriteCacheBudgetBytes ?? 1024 * 1024 * 1024;
    const residentBytes = assets.spriteResidency?.stats.bytes ?? 0;
    if (residentBytes + candidate.bytes > budget * this.maxResidencyFraction) {
      this.cursor = this.queue.length;
      return undefined;
    }

    this.cursor++;
    this.cooldown = this.minFrameInterval;
    this._requestedCount++;
    assets.loadTexture(candidate.image);
    return candidate.image;
  }
}

export async function loadUiAssets(): Promise<UiAssets | undefined> {
  const manifest = await fetchJson<Omit<UiAssets, 'base'>>(`${UI_BASE}manifest.json`);
  if (!manifest) return undefined;
  return { base: UI_BASE, ...manifest };
}

export async function loadAudioAssets(): Promise<AudioAssets | undefined> {
  const manifest = await fetchJson<Omit<AudioAssets, 'base'>>(`${AUDIO_BASE}manifest.json`);
  if (!manifest) return undefined;
  return { base: AUDIO_BASE, ...manifest };
}

/** CSS url for a material's converted texture, or undefined. */
export function materialUrl(ui: UiAssets | undefined, name: string): string | undefined {
  const texture = ui?.materials[name]?.texture;
  return texture ? `${ui!.base}${texture}` : undefined;
}

/** Icon material url by category/index. */
export function iconUrl(ui: UiAssets | undefined, category: string, index: number): string | undefined {
  if (!ui) return undefined;
  const material = ui.icons[category]?.[String(index).padStart(3, '0')];
  return material ? materialUrl(ui, material) : undefined;
}

/**
 * The blend the reference's icon materials declare. The shipped icon is
 * opaque everywhere but the owner's cloth, where its alpha is how much of
 * the icon's own colour stays and the RGB the shading the owner's colour
 * takes (issue #77). The importer splits that into an opaque picture and a
 * weight mask, because a canvas premultiplies and would lose the shading.
 */
export const PLAYER_COLOR_BLEND = 'AlphaPlayerColor';

/** The rec.601 luminance of a pixel, as a grey the ramp can be indexed by. */
export function luminance(red: number, green: number, blue: number): number {
  return Math.round(red * 0.299 + green * 0.587 + blue * 0.114);
}

/**
 * Colour one icon's RGBA bytes for an owner, in place. A pixel takes the
 * owner's shade by its weight in the mask and keeps its own colour for the
 * rest, the shade being the owner's palette ramp read at the pixel's own
 * luminance -- the same ramp a sprite's player-colour layer resolves through,
 * so a unit and its portrait wear the one colour.
 */
export function tintIconPixels(data: Uint8ClampedArray, mask: Uint8ClampedArray, lut: Uint8Array): void {
  for (let at = 0; at < data.length; at += 4) {
    const weight = mask[at] / 255;
    if (weight === 0) continue;
    const grey = luminance(data[at], data[at + 1], data[at + 2]);
    for (let channel = 0; channel < 3; channel++) {
      data[at + channel] = Math.round(data[at + channel] * (1 - weight) + lut[grey * 4 + channel] * weight);
    }
  }
}

/** Icons coloured for an owner, by material and owner; filled as asked for. */
const tintedIcons = new Map<string, string>();
const tintingIcons = new Set<string>();

/**
 * The icon url for `owner`'s copy of a player-coloured icon. Colouring takes
 * a decode, so the first request for a pair answers with the untinted icon
 * and starts the work; the HUD redraws often enough that the coloured one is
 * up within a frame or two. Without imported palettes, or in a page with no
 * canvas, the plain icon stands.
 */
export function ownedIconUrl(
  ui: UiAssets | undefined, colors: PlayerColors | undefined, category: string, index: number, owner: number,
): string | undefined {
  const base = iconUrl(ui, category, index);
  if (!ui || !base || !colors) return base;
  const material = ui.icons[category]?.[String(index).padStart(3, '0')];
  const mask = material ? ui.materials[material]?.playerColorMask : undefined;
  if (!material || !mask || ui.materials[material]?.blend !== PLAYER_COLOR_BLEND) return base;
  const color = colors.players[String(owner)];
  if (!color) return base;
  const key = `${material}:${owner}`;
  const tinted = tintedIcons.get(key);
  if (tinted) return tinted;
  if (!tintingIcons.has(key) && typeof document !== 'undefined') {
    tintingIcons.add(key);
    tintIcon(base, `${ui.base}${mask}`, rampLut(color.ramp, colors.shadeLevels))
      .then(url => tintedIcons.set(key, url))
      .catch(() => tintedIcons.set(key, base));
  }
  return base;
}

async function readPixels(url: string): Promise<ImageData> {
  const image = new Image();
  image.decoding = 'async';
  image.src = url;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('no 2d canvas');
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, canvas.width, canvas.height);
}

async function tintIcon(pictureUrl: string, maskUrl: string, lut: Uint8Array): Promise<string> {
  const [picture, mask] = await Promise.all([readPixels(pictureUrl), readPixels(maskUrl)]);
  if (picture.width !== mask.width || picture.height !== mask.height) throw new Error('mask does not fit');
  tintIconPixels(picture.data, mask.data, lut);
  const canvas = document.createElement('canvas');
  canvas.width = picture.width;
  canvas.height = picture.height;
  canvas.getContext('2d')!.putImageData(picture, 0, 0);
  return canvas.toDataURL('image/png');
}
