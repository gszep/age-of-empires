/**
 * The shared task and animation contract (#315).
 *
 * Every state the simulation can put a fieldable Britons or Inca unit in --
 * its orders, activities, loads, swings and corpses -- must resolve through
 * `chooseAnimation` to art the imported manifest actually carries, with the
 * view's own designed fallbacks applied and nothing else. A pose that ends at
 * the idle stand-in, borrows another entity's art or leaves a corpse with
 * nothing to draw is a silent broken animation fallback; this suite exists so
 * one cannot ship unnoticed.
 *
 * Each state is staged on a real match board exactly the way the simulation
 * stages it (`kill` sets `dead`, the gatherer's banking walk sets
 * `carrying`, the builder sets `building`), then drawn through the real
 * `updateEntityView`. The assertion is the drawn outcome -- the pose string
 * the debug protocol reports, and a body that is actually visible -- not a
 * table read. The rosters come from the loaded rules rather than a
 * hand-listed inventory, so a unit added to either civilisation joins the
 * contract on its own.
 */
import { existsSync, readFileSync } from 'node:fs';
import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import {
  isAnimal, rulesFromManifest, TICK_SECONDS,
  type ContentManifest, type GameRules, type UnitRules,
} from '../sim/data';
import { createGame } from '../sim/game';
import { rulesForPlayer } from '../sim/civilizations';
import type { BuildingKind, Entity, GameState, Point, ResourceKind, UnitKind } from '../sim/types';
import { expandAtlasFrames } from './atlas-metadata';
import { skinFamilies, skinRoll, type SkinFamily } from './skins';
import {
  ageChain, artKey, chooseAnimation, createEntityView, entityKey, profileArtKey,
  updateEntityView, type EntityView,
} from './sprites';
import { isLocomotion } from './unit-motion';
import type { ContentAssets, ImportedEntity } from './assets';

/** The owned manifest, where every content-driven suite finds it. */
const manifestPaths = [
  process.env.CIV_PROFILE_CONTENT,
  'public/imported/aoe2/manifest.json',
  '/home/gszep/Documents/repos/age-of-empires/public/imported/aoe2/manifest.json',
].filter((path): path is string => !!path);
const manifestPath = manifestPaths.find(path => existsSync(path));

/** The view-side shape of the manifest (`loadContentAssets`'s own), with the
 * civilisation metadata the roster reads. The simulation reads the same JSON
 * through its own `ContentManifest` shape. */
interface ViewManifest {
  entities: Record<string, ImportedEntity>;
  civilizations?: Record<string, {
    entities: Record<string, ImportedEntity>;
    civilization: { key: string; enabled?: boolean; unavailable: { units: number[] } };
  }>;
  civilization?: { key: string; unavailable: { units: number[] } };
  ages?: { name?: string; shield: string }[];
  particles?: Record<string, import('./assets').ParticleEffect>;
}

/** A tiny stand-in for a sprite page: the contract is which pose is chosen,
 * not what the pixels look like, and the pack's pages at real size would not
 * fit a test process. */
const blankPage = (): THREE.Texture => {
  const texture = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  texture.needsUpdate = true;
  return texture;
};

interface Contract {
  state: GameState;
  assets: ContentAssets;
  manifest: ViewManifest;
  /** The unit kinds each focused civilisation can field somewhere in its
   * research history: everything trained, the map's fauna, a regicide king. */
  rosters: Record<'britons' | 'incas', UnitKind[]>;
}

let built: Contract | undefined;

/** The owned content as one match loads it: the root civilisation (Britons)
 * at the plain keys, every profile expanded beneath `civilizations/`, and a
 * board with a Britons seat and an Inca seat. */
function contract(): Contract {
  if (built) return built;
  const parsed: unknown = JSON.parse(readFileSync(manifestPath!, 'utf8'));
  const manifest = expandAtlasFrames(parsed as ViewManifest);
  const rules = rulesFromManifest(parsed as ContentManifest);
  const state = createGame(315, rules, { 1: 'britons', 2: 'incas' });
  built = {
    state,
    assets: manifestAssets(manifest),
    manifest,
    rosters: { britons: rosterOf(manifest, state, 'britons'), incas: rosterOf(manifest, state, 'incas') },
  };
  return built;
}

/** The `loadContentAssets` entity expansion the view really resolves
 * against, plus one blank texture per sprite page so no pose waits for a
 * page that is never coming in a test process. */
function manifestAssets(manifest: ViewManifest): ContentAssets {
  const entities: Record<string, ImportedEntity> = { ...manifest.entities };
  const civilizationSkins: Record<string, Map<string, SkinFamily[]>> = {};
  const skins = skinFamilies(manifest.entities);
  for (const [civ, profile] of Object.entries(manifest.civilizations ?? {})) {
    civilizationSkins[civ] = skinFamilies(profile.entities);
    for (const [key, entity] of Object.entries(profile.entities)) {
      entities[`civilizations/${civ}/${key}`] = entity;
    }
  }
  const textures = new Map<string, THREE.Texture>();
  const pageOf = (atlas: { image: string; pages?: { image: string }[] }): void => {
    textures.set(atlas.image, blankPage());
    for (const page of atlas.pages ?? []) textures.set(page.image, blankPage());
  };
  for (const entity of Object.values(entities)) {
    for (const part of [entity, ...(entity.annexes ?? [])]) {
      Object.values(part.atlases ?? {}).forEach(pageOf);
    }
  }
  for (const particle of Object.values(manifest.particles ?? {})) pageOf(particle.atlas);
  return {
    entities, skins, civilizationSkins,
    ages: manifest.ages ?? [],
    terrain: {},
    textures,
    playerRamps: new Map(),
    particles: manifest.particles,
    civilizationForOwner: owner => owner === 1 ? 'britons' : owner === 2 ? 'incas' : undefined,
  };
}

/** Every unit kind the civilisation can put on the board at some point in its
 * research history. `trainableUnitsAt` answers this for one research state; a
 * contract wants the union -- the base unit before its upgrade is researched,
 * the upgrade after -- so the hard gates are applied per kind and the ones
 * that are functions of research progress (age, `requires`, the upgrade
 * flips) are treated as reachable, which a long enough match makes of them
 * all. */
function rosterOf(manifest: ViewManifest, state: GameState, civ: 'britons' | 'incas'): UnitKind[] {
  const rules = civRulesOf(state, civ);
  const unavailable = civ === 'britons' ? manifest.civilization!.unavailable.units
    : manifest.civilizations!.incas!.civilization.unavailable.units;
  const kinds: UnitKind[] = [];
  for (const [kind, unit] of Object.entries(rules.units) as [UnitKind, UnitRules][]) {
    // The map deals fauna whatever the tree says, and regicide deals a king.
    if (isAnimal(kind, rules) || kind === 'king') { kinds.push(kind); continue; }
    if (unit.trainable === false) continue;
    if (!unit.trainedAt && !unit.trainLocations?.some(row => row.building)) continue;
    const datId = unit.treeUnitId ?? unit.datId;
    if (datId !== undefined && unavailable.includes(datId)) continue;
    kinds.push(kind);
  }
  return kinds.sort();
}

function civRulesOf(state: GameState, civ: 'britons' | 'incas'): GameRules {
  return civ === 'britons' ? state.rules : state.rules.civilizations!.incas!;
}

/**
 * What the view would actually draw for a pose: the mirror of
 * `updateEntityView`'s resolution (the `artKey` swap, the locomotion chain,
 * the corpse's decay, the terminal idle stand-in), carrying the reasons a
 * resolution is one of the silent broken fallbacks the contract forbids.
 */
type Pose =
  | {
    kind: 'drawn'; key: string; name: string;
    /** The variant key was missing, so the view would silently borrow the
     * base entity's art -- a farmer drawing a plain villager. */
    baseSwap?: string;
    /** A live unit's pose had no art, so the view would silently stand it in
     * the idle pose instead. */
    substitutedIdle?: string;
  }
  | {
    /** The unit died with an authored death explosion: the effect atlas is
     * drawn on the corpse clock, and the body hides once it has played. */
    kind: 'death-effect'; key: string; effect: string; seconds: number;
  }
  | { kind: 'hidden'; why: string };

function resolvePose(
  assets: ContentAssets, state: GameState, entity: Entity,
  traveling: boolean, deathElapsed: number | undefined,
): Pose {
  const raw = chooseAnimation(state, entity, traveling);
  const choice = { ...raw };
  const salt = state.matchSeed ?? 0;
  choice.key = artKey(assets, entity, choice.key, salt);
  let imported = assets.entities[choice.key];
  let baseSwap: string | undefined;
  if (!imported) {
    // sprites.ts: `if (!assets.entities[choice.key]) choice.key = ...` -- the
    // silent swap to the base entity's art.
    baseSwap = choice.key;
    choice.key = artKey(assets, entity, entityKey(entity), salt);
    imported = assets.entities[choice.key];
  }
  // sprites.ts: a task may have no laden sheet or no walk of its own; walk on
  // the same tools, then the unit's own walk, before anything slides to idle.
  const locomotion = !!state.attackMotionVersion && isLocomotion(choice.name);
  if (locomotion && (!imported?.animations[choice.name] || !imported.atlases[choice.name])) {
    choice.name = 'walk';
    if (!imported?.animations.walk || !imported.atlases.walk) {
      choice.key = artKey(assets, entity, entityKey(entity), salt);
      imported = assets.entities[choice.key];
    }
  }
  // sprites.ts: the dying graphic plays once, then the corpse's own decay
  // art -- the DAT's chain, walked by the view.
  if (entity.dead) {
    const dying = imported?.animations[choice.name]
      ?? imported?.animations[ageChain(state, entity, 'death').find(name => imported!.animations[name]) ?? 'death'];
    const played = dying ? dying.frames * dying.frameSeconds : 0;
    const decay = ageChain(state, entity, 'decay').find(name => !!imported?.atlases[name]);
    if (decay && (deathElapsed ?? 0) >= played) choice.name = decay;
  }
  // sprites.ts: an authored explosion draws its particle instead of the body.
  const deathEffect = entity.dead && imported?.deathEffect
    ? assets.particles?.[imported.deathEffect] : undefined;
  if (deathEffect) {
    if (!deathEffect.atlas.frames.length) {
      return { kind: 'hidden', why: `death effect ${imported!.deathEffect} carries no frames` };
    }
    return { kind: 'death-effect', key: choice.key, effect: imported!.deathEffect!,
      seconds: deathEffect.cycleSeconds[1] };
  }
  // sprites.ts: a farm going up falls back from the sowing sheet to the hammer.
  if (choice.name === 'work-farm' && (!imported?.animations['work-farm'] || !imported.atlases['work-farm'])) {
    choice.name = 'work';
  }
  let animation = imported?.animations[choice.name];
  let atlas = imported?.atlases[choice.name];
  if ((!animation || !atlas) && imported) {
    // sprites.ts: the dead leave nothing when neither dying nor decay art
    // exists; the living stand in the idle pose.
    if (entity.dead) return { kind: 'hidden', why: `${choice.key}/${choice.name} has no art` };
    if (locomotion) choice.name = 'idle';
    animation = imported.animations['idle'];
    atlas = imported.atlases['idle'];
  }
  if (!animation || !atlas) return { kind: 'hidden', why: `${choice.key}/${choice.name} has no art` };
  return {
    kind: 'drawn', key: choice.key, name: choice.name,
    baseSwap,
    substitutedIdle: choice.name === 'idle' && raw.name !== 'idle' ? `${raw.key}/${raw.name}` : undefined,
  };
}

/** One staged state: what the board looks like mid-step while the view draws. */
interface UnitCase {
  label: string;
  /** Stage the board and the actor beyond a plain idle spawn. */
  stage?(state: GameState, actor: Entity): void;
  /** Draw the pose as a unit mid-stride (the view's `traveling` flag). */
  traveling?: boolean;
  /** A mapping the DAT itself states, pinned so a silent re-map cannot pass:
   * an art key, resolved through the same skin roll and civilisation profile
   * the view resolves every pose through. */
  expectVariant?: string;
  expectName?: string;
}

const at = (x: number, y: number): Point => ({ x, y });

/** A unit with its rules' own hull, at an on-map spot. */
function spawnUnit(state: GameState, kind: UnitKind, owner: 1 | 2 | 0, skin?: 'male' | 'female'): Entity {
  const unit = rulesForPlayer(state, owner).units[kind];
  let id: number;
  if (skin) {
    // The skin roll (issue #50) reads the entity id alone, so a specific face
    // is reserved by stepping the id until the roll answers.
    const salt = state.matchSeed ?? 0;
    do { id = state.nextId++; } while ((skinRoll(id, salt) * 100 < 50) !== (skin === 'female'));
  } else {
    id = state.nextId++;
  }
  const entity: Entity = { id, kind, owner, position: at(42.5, 42.5),
    hp: unit.hp, maxHp: unit.hp, radius: unit.radius, activity: 'idle', order: { kind: 'idle' } };
  state.entities.push(entity);
  return entity;
}

/** A building with its rules' own hull, for workers to work on. */
function spawnBuilding(state: GameState, owner: 1 | 2, kind: BuildingKind, buildProgress?: number): Entity {
  const rules = rulesForPlayer(state, owner).buildings[kind];
  const entity: Entity = { id: state.nextId++, kind, owner, position: at(44, 44),
    hp: rules.hp, maxHp: rules.hp, radius: rules.radius, activity: 'idle', order: { kind: 'idle' },
    ...(buildProgress !== undefined ? { buildProgress } : {}) };
  state.entities.push(entity);
  return entity;
}

/** A resource node, for gatherers to work. */
function spawnNode(state: GameState, node: 'berries' | 'tree' | 'gold' | 'stone' | 'shore-fish'): Entity {
  const rules = state.rules.nodes[node];
  const resource: ResourceKind = node === 'tree' ? 'wood'
    : node === 'berries' || node === 'shore-fish' ? 'food' : node;
  const entity: Entity = { id: state.nextId++, kind: 'resource', owner: 0, position: at(43, 43),
    hp: 1, maxHp: 1, radius: rules.radius, activity: 'idle', order: { kind: 'idle' },
    resourceKind: resource, node, amount: rules.amount };
  state.entities.push(entity);
  return entity;
}

/** Everything a case added to the board is taken back off it, so cases stay
 * independent despite sharing one board. */
function withFreshBoard<T>(state: GameState, run: () => T): T {
  const kept = state.entities.length;
  try {
    return run();
  } finally {
    state.entities.length = kept;
  }
}

/** Draw a live pose the way the view does: one call to settle the motion
 * snap, then -- for a mid-stride sample -- a step forward and a second call,
 * which is what makes the view's own `traveling` flag true. */
function drawnLivePose(
  assets: ContentAssets, state: GameState, entity: Entity, traveling: boolean,
): EntityView {
  const view = createEntityView(assets, entity);
  updateEntityView(view, assets, state, entity, 0);
  if (traveling) {
    entity.position = at(entity.position.x + 0.05, entity.position.y);
    updateEntityView(view, assets, state, entity, TICK_SECONDS);
  }
  return view;
}

/** Draw a corpse at both stages of its afterlife: the dying animation from
 * its first frame, then past the moment the view hands the body to the decay
 * art (or holds the last dying frame when the DAT gives none). */
function drawnCorpsePoses(
  assets: ContentAssets, state: GameState, entity: Entity,
): Record<'dying' | 'decayed', { pose: Pose; view: EntityView; elapsed: number }> {
  const dyingView = createEntityView(assets, entity);
  updateEntityView(dyingView, assets, state, entity, 0);
  const dyingPose = resolvePose(assets, state, entity, false, 0);
  let played = 0;
  if (dyingPose.kind === 'drawn') {
    const animation = assets.entities[dyingPose.key]?.animations[dyingPose.name];
    played = animation ? animation.frames * animation.frameSeconds : 0;
  }
  const decayedView = createEntityView(assets, entity);
  updateEntityView(decayedView, assets, state, entity, 0);
  const elapsed = played + 1;
  updateEntityView(decayedView, assets, state, entity, elapsed);
  return {
    dying: { pose: dyingPose, view: dyingView, elapsed: 0 },
    decayed: { pose: resolvePose(assets, state, entity, false, elapsed), view: decayedView, elapsed },
  };
}

/** Assert one resolved pose against the manifest, the contract's forbidden
 * fallbacks and the drawn view. Returns a failure line per breach. */
function checkPose(
  pose: Pose, view: EntityView, assets: ContentAssets, entity: Entity, salt: number,
  label: string, phase: string, elapsed: number, requireBody: boolean,
  expected?: { expectVariant?: string; expectKey?: string; expectName?: string },
): string[] {
  const where = `${label}, ${phase}`;
  if (pose.kind === 'hidden') return [`${where}: nothing would be drawn -- ${pose.why}`];
  const failures: string[] = [];
  const wantedKey = expected?.expectVariant ? artKey(assets, entity, expected.expectVariant, salt) : undefined;
  if (wantedKey && wantedKey !== pose.key) {
    failures.push(`${where}: drew ${pose.key}, the contract says ${wantedKey}`);
  }
  if (pose.kind === 'death-effect') {
    if (!assets.particles?.[pose.effect]) {
      failures.push(`${where}: death effect ${pose.effect} is not in the manifest`);
    }
    const drawn = `${pose.key}/death-effect/${pose.effect}`;
    if (view.animationState !== drawn) {
      failures.push(`${where}: view drew "${view.animationState}", the contract says "${drawn}"`);
    }
    if (view.fallback) failures.push(`${where}: the view fell back to the placeholder box`);
    if (requireBody && view.body.mesh.visible !== elapsed < pose.seconds) {
      failures.push(`${where}: the explosion is ${view.body.mesh.visible ? 'drawn' : 'gone'} at ${elapsed}s of ${pose.seconds}s`);
    }
    return failures;
  }
  if (pose.baseSwap) {
    failures.push(`${where}: variant art ${pose.baseSwap} is missing; the view would silently borrow the base entity's`);
  }
  if (pose.substitutedIdle) {
    failures.push(`${where}: ${pose.substitutedIdle} has no art; the view would silently stand the unit in idle`);
  }
  if (expected?.expectName && expected.expectName !== pose.name) {
    failures.push(`${where}: drew ${pose.key}/${pose.name}, the contract says ${pose.key}/${expected.expectName}`);
  }
  const imported = assets.entities[pose.key];
  if (!imported) failures.push(`${where}: entity ${pose.key} is not in the manifest`);
  else if (!imported.animations[pose.name] || !imported.atlases[pose.name]?.frames?.length) {
    failures.push(`${where}: ${pose.key}/${pose.name} lacks ${!imported.animations[pose.name] ? 'an animation'
      : !imported.atlases[pose.name] ? 'an atlas' : 'every frame in its atlas'}`);
  }
  const drawn = `${pose.key}/${pose.name}`;
  if (view.animationState !== drawn) {
    failures.push(`${where}: view drew "${view.animationState}", the contract says "${drawn}"`);
  }
  if (view.fallback) failures.push(`${where}: the view fell back to the placeholder box`);
  if (requireBody && !view.body.mesh.visible) failures.push(`${where}: the body is not drawn`);
  return failures;
}

/** Run one staged case for one unit of one civilisation (and, for villagers,
 * one face), collecting every breach. */
function runCase(
  civ: 'britons' | 'incas', kind: UnitKind, unitCase: UnitCase, skin?: 'male' | 'female',
): string[] {
  const { state, assets } = contract();
  return withFreshBoard(state, () => {
    const actor = spawnUnit(state, kind, civ === 'britons' ? 1 : 2, skin);
    unitCase.stage?.(state, actor);
    const label = `${civ} ${kind}${skin ? ` (${skin})` : ''} ${unitCase.label}`;
    const salt = state.matchSeed ?? 0;
    if (actor.dead) {
      const poses = drawnCorpsePoses(assets, state, actor);
      // Once the dying art has played, a corpse may hold its last frame even
      // where that frame is empty: the fishing ship's sinking run ends with
      // the hull below the surface, which is what sinking looks like. The
      // pose and the view's pose string stay asserted either way.
      return [
        ...checkPose(poses.dying.pose, poses.dying.view, assets, actor, salt, label, 'dying', poses.dying.elapsed, true, unitCase),
        ...checkPose(poses.decayed.pose, poses.decayed.view, assets, actor, salt, label, 'decayed', poses.decayed.elapsed, false, unitCase),
      ];
    }
    const view = drawnLivePose(assets, state, actor, unitCase.traveling ?? false);
    const pose = resolvePose(assets, state, actor, unitCase.traveling ?? false, undefined);
    return checkPose(pose, view, assets, actor, salt, label,
      unitCase.traveling ? 'mid-stride' : 'holding', 0, true, unitCase);
  });
}

/** Sweep one civilisation's roster through one case list, collecting every
 * breach so one run reports the whole contract, not its first failure. */
function sweepCases(
  civ: 'britons' | 'incas', casesOf: (rules: GameRules, kind: UnitKind) => UnitCase[],
): string[] {
  const { state, rosters } = contract();
  const rules = civRulesOf(state, civ);
  return rosters[civ].flatMap(kind =>
    casesOf(rules, kind).flatMap(unitCase => runCase(civ, kind, unitCase)));
}

/** A hostile target beside the actor, and the attack order on it. */
function attackStage(state: GameState, actor: Entity): void {
  const target = spawnUnit(state, 'militia', actor.owner === 1 ? 2 : 1);
  target.position = at(actor.position.x + 1, actor.position.y);
  actor.order = { kind: 'attack', targetId: target.id };
  actor.activity = 'attacking';
}

function attackStageSecond(state: GameState, actor: Entity): void {
  attackStage(state, actor);
  actor.attackAnimation = 1;
}

function attackStageAlternate(state: GameState, actor: Entity): void {
  attackStage(state, actor);
  actor.attackWeapon = 'alternate';
}

/** The states every unit can be put in, with the ones a unit without the
 * rules for them can never reach left out: an unarmed unit is never given an
 * attack order (`resolveUnitOrder`), a packed engine only fights deployed
 * (`updateAttacker` starts the unpack before any swing), and nothing but a
 * carrier carries. */
function standingCases(rules: GameRules, kind: UnitKind): UnitCase[] {
  const unit = rules.units[kind];
  const armed = ((unit?.unpacked?.attacks ?? unit?.attacks) ?? []).some(attack => attack.amount > 0)
    && !unit?.unpacked;
  const cases: UnitCase[] = [
    { label: 'stands idle' },
    { label: 'walks an order' },
    { label: 'walks between ticks', traveling: true },
    {
      label: 'lies dead',
      stage: (state, actor) => {
        actor.dead = true;
        actor.activity = 'dying';
        // A carcass's decay frame follows the food left on it, so stage the
        // half-eaten body the way a worked-on animal is.
        const food = rules.units[kind]?.foodAmount;
        if (food) actor.amount = Math.floor(food / 2);
      },
    },
  ];
  if (armed) {
    cases.push({ label: 'swings at a target', stage: attackStage });
    if (unit.secondAttackReleaseSeconds !== undefined) {
      cases.push({ label: 'swings with the second graphic', stage: attackStageSecond });
    }
    if (unit.alternateAttack) {
      cases.push({ label: 'swings with the charged weapon', stage: attackStageAlternate });
    }
  }
  return cases;
}

/** The villager's task graph. The DAT gives every task its own unit, so every
 * task's states must land on that task's art -- for both faces the skin roll
 * deals -- and the DAT's own two overrides hold: the laden farmer walks
 * (its walk already carries the hoe) and the fisherman's art outranks the
 * food a fish yields. */
function villagerCases(skin: 'male' | 'female'): UnitCase[] {
  const gatherFrom = (label: string, expectVariant: string, stage: (state: GameState, actor: Entity) => void,
    pins: { expectName?: string } = {}): UnitCase =>
  ({ label, expectVariant, ...pins, stage });

  const gatherNode = (node: 'berries' | 'tree' | 'gold' | 'stone' | 'shore-fish', label: string, expectVariant: string): UnitCase =>
    gatherFrom(label, expectVariant, (state, actor) => {
      const target = spawnNode(state, node);
      actor.order = { kind: 'gather', targetId: target.id };
      actor.activity = 'gathering';
    });

  const gatherAnimal = (kind: UnitKind, label: string, expectVariant: string, dead = false): UnitCase =>
    gatherFrom(label, expectVariant, (state, actor) => {
      const target = spawnUnit(state, kind, 0);
      if (dead) { target.dead = true; target.activity = 'dying'; }
      actor.order = { kind: 'gather', targetId: target.id };
      actor.activity = 'gathering';
    });

  const gatherFarm = (label: string, expectVariant: string): UnitCase =>
    gatherFrom(label, expectVariant, (state, actor) => {
      const target = spawnBuilding(state, actor.owner as 1 | 2, 'farm');
      actor.order = { kind: 'gather', targetId: target.id };
      actor.activity = 'gathering';
    });

  const walkLaden = (label: string, node: 'berries' | 'tree' | 'gold' | 'stone' | 'shore-fish' | 'farm',
    load: ResourceKind, activity: 'moving' | 'carrying', expectVariant: string, expectName: string,
    traveling?: boolean): UnitCase =>
  ({
    label, expectVariant, expectName, traveling,
    stage: (state, actor) => {
      const target = node === 'farm'
        ? spawnBuilding(state, actor.owner as 1 | 2, 'farm')
        : spawnNode(state, node);
      actor.order = { kind: 'gather', targetId: target.id };
      actor.activity = activity;
      actor.carrying = { kind: load, amount: 10 };
    },
  });

  const walk = (state: GameState, actor: Entity): void => {
    actor.activity = 'moving';
    actor.order = { kind: 'move', target: at(46, 46) };
  };

  return [
    { label: 'stands idle' },
    { label: 'walks an order', stage: walk },
    { label: 'walks between ticks', traveling: true, stage: walk },
    gatherNode('berries', 'gathers berries', 'villager-forager'),
    gatherNode('tree', 'chops wood', 'villager-lumberjack'),
    gatherNode('gold', 'mines gold', 'villager-goldminer'),
    gatherNode('stone', 'mines stone', 'villager-stonemason'),
    gatherFarm('gathers from a farm', 'villager-farmer'),
    gatherNode('shore-fish', 'fishes from the shore', 'villager-fisher'),
    gatherAnimal('sheep', 'tends a herdable', 'villager-shepherd'),
    gatherAnimal('deer', 'hunts deer', 'villager-hunter'),
    gatherAnimal('boar', 'hunts a boar', 'villager-hunter'),
    gatherAnimal('dat-unit-305', 'milks a llama', 'villager-shepherd'),
    gatherAnimal('deer', 'butchers a deer carcass', 'villager-hunter', true),
    gatherAnimal('sheep', 'butchers a sheep carcass', 'villager-shepherd', true),
    walkLaden('walks home laden with food', 'berries', 'food', 'moving', 'villager-forager', 'carry'),
    walkLaden('walks home laden with wood', 'tree', 'wood', 'moving', 'villager-lumberjack', 'carry'),
    walkLaden('walks home laden with gold', 'gold', 'gold', 'moving', 'villager-goldminer', 'carry'),
    walkLaden('walks home laden with stone', 'stone', 'stone', 'moving', 'villager-stonemason', 'carry'),
    walkLaden('carries a catch home', 'shore-fish', 'food', 'moving', 'villager-fisher', 'carry'),
    // The DAT's own exception: the farmer's walk art already carries the hoe.
    walkLaden('walks between plots laden', 'farm', 'food', 'moving', 'villager-farmer', 'walk'),
    walkLaden('banks a farm load', 'farm', 'food', 'carrying', 'villager-farmer', 'carry'),
    walkLaden('carries wood home', 'tree', 'wood', 'carrying', 'villager-lumberjack', 'carry'),
    walkLaden('walks a load over mid-stride', 'tree', 'wood', 'moving', 'villager-lumberjack', 'carry', true),
    {
      label: 'force-drops its load', expectVariant: 'villager-lumberjack', expectName: 'carry',
      stage: (state, actor) => {
        const site = spawnBuilding(state, actor.owner as 1 | 2, 'lumber-camp');
        actor.order = { kind: 'drop', targetId: site.id };
        actor.activity = 'carrying';
        actor.carrying = { kind: 'wood', amount: 10, task: 'lumberjack' };
      },
    },
    {
      label: 'raises a barracks', expectVariant: 'villager-builder', expectName: 'work',
      stage: (state, actor) => {
        const site = spawnBuilding(state, actor.owner as 1 | 2, 'barracks', 0.5);
        actor.order = { kind: 'build', targetId: site.id };
        actor.activity = 'building';
      },
    },
    {
      label: 'sows a farm', expectVariant: 'villager-builder', expectName: 'work-farm',
      stage: (state, actor) => {
        const site = spawnBuilding(state, actor.owner as 1 | 2, 'farm', 0.5);
        actor.order = { kind: 'build', targetId: site.id };
        actor.activity = 'building';
      },
    },
    {
      label: 'walks to a site', expectVariant: 'villager-builder', expectName: 'walk', traveling: true,
      stage: (state, actor) => {
        const site = spawnBuilding(state, actor.owner as 1 | 2, 'barracks', 0.5);
        actor.order = { kind: 'build', targetId: site.id };
        actor.activity = 'moving';
      },
    },
    {
      label: 'mends a barracks', expectVariant: 'villager-builder', expectName: 'work',
      stage: (state, actor) => {
        const site = spawnBuilding(state, actor.owner as 1 | 2, 'barracks');
        site.hp = site.maxHp / 2;
        actor.order = { kind: 'repair', targetId: site.id };
        actor.activity = 'repairing';
      },
    },
    {
      label: 'attacks a soldier', expectVariant: 'villager', expectName: 'attack',
      stage: (state, actor) => {
        const target = spawnUnit(state, 'militia', actor.owner === 1 ? 2 : 1);
        target.position = at(43.5, 43.5);
        actor.order = { kind: 'attack', targetId: target.id };
        actor.activity = 'attacking';
      },
    },
    {
      label: 'shoots at deer', expectVariant: 'villager-hunter', expectName: 'attack',
      stage: (state, actor) => {
        const target = spawnUnit(state, 'deer', 0);
        target.position = at(43.5, 43.5);
        actor.order = { kind: 'attack', targetId: target.id };
        actor.activity = 'attacking';
      },
    },
    {
      label: 'lies dead', expectVariant: 'villager',
      stage: (state, actor) => { actor.dead = true; actor.activity = 'dying'; },
    },
    // `kill` resets the order but not the load, so a villager cut down while
    // carrying dies as the task it was working -- the load's own recorded
    // task (`carrying.task`) is what says which.
    {
      label: 'lies dead laden with wood', expectVariant: 'villager-lumberjack',
      stage: (state, actor) => {
        actor.dead = true;
        actor.activity = 'dying';
        actor.carrying = { kind: 'wood', amount: 10, task: 'lumberjack' };
      },
    },
    {
      label: 'lies dead laden from the farm', expectVariant: 'villager-farmer',
      stage: (state, actor) => {
        actor.dead = true;
        actor.activity = 'dying';
        actor.carrying = { kind: 'food', amount: 10, task: 'farmer' };
      },
    },
    {
      label: 'force-drops a farm load', expectVariant: 'villager-farmer', expectName: 'carry',
      stage: (state, actor) => {
        const site = spawnBuilding(state, actor.owner as 1 | 2, 'mill');
        actor.order = { kind: 'drop', targetId: site.id };
        actor.activity = 'carrying';
        actor.carrying = { kind: 'food', amount: 10, task: 'farmer' };
      },
    },
  ];
}

/** The units the DAT keeps as their own art when a state other units share
 * comes up: the relic-bearing monk, the trade pair's load, the fishing
 * ship's net, the deployed trebuchet and the two authored explosions. */
function specialistCases(): { civ: 'britons' | 'incas'; kind: UnitKind; cases: UnitCase[] }[] {
  const both = (kind: UnitKind, cases: UnitCase[]) =>
    (['britons', 'incas'] as const).map(civ => ({ civ, kind, cases }));
  const tradeLaden = (label: string, traveling?: boolean): UnitCase => ({
    label, traveling,
    stage: (state, actor) => {
      const far = spawnBuilding(state, actor.owner === 1 ? 2 : 1, 'market');
      actor.order = { kind: 'trade', targetId: far.id };
      actor.activity = traveling ? 'moving' : 'carrying';
      actor.carrying = { kind: 'gold', amount: 20 };
    },
  });
  return [
    ...both('monk', [
      {
        label: 'carries a relic', expectVariant: 'monk-relic', expectName: 'idle',
        stage: (state, actor) => {
          const relic: Entity = { id: state.nextId++, kind: 'relic', owner: 0,
            position: at(43, 43), hp: 1, maxHp: 1, radius: 0.2, activity: 'idle', order: { kind: 'idle' } };
          actor.relics = [relic];
        },
      },
      {
        label: 'walks with a relic', expectVariant: 'monk-relic', expectName: 'walk', traveling: true,
        stage: (state, actor) => {
          const relic: Entity = { id: state.nextId++, kind: 'relic', owner: 0,
            position: at(43, 43), hp: 1, maxHp: 1, radius: 0.2, activity: 'idle', order: { kind: 'idle' } };
          actor.relics = [relic];
        },
      },
      {
        label: 'mends a wounded ally', expectName: 'attack',
        stage: (state, actor) => {
          const target = spawnUnit(state, 'militia', actor.owner as 1 | 2);
          target.hp = target.maxHp / 2;
          actor.order = { kind: 'heal', targetId: target.id };
          actor.activity = 'healing';
        },
      },
      {
        label: 'preaches at a stranger', expectName: 'attack',
        stage: (state, actor) => {
          const target = spawnUnit(state, 'militia', actor.owner === 1 ? 2 : 1);
          actor.order = { kind: 'convert', targetId: target.id };
          actor.activity = 'converting';
        },
      },
    ]),
    ...both('fishing-ship', [
      {
        label: 'casts its net', expectName: 'work',
        stage: (state, actor) => {
          const target = spawnNode(state, 'shore-fish');
          actor.order = { kind: 'gather', targetId: target.id };
          actor.activity = 'gathering';
        },
      },
      {
        label: 'raises a fish trap', expectName: 'work',
        stage: (state, actor) => {
          const site = spawnBuilding(state, actor.owner as 1 | 2, 'fish-trap', 0.5);
          actor.order = { kind: 'build', targetId: site.id };
          actor.activity = 'building';
        },
      },
      {
        label: 'swims home laden', expectName: 'walk',
        stage: (state, actor) => {
          const target = spawnNode(state, 'shore-fish');
          actor.order = { kind: 'gather', targetId: target.id };
          actor.activity = 'carrying';
          actor.carrying = { kind: 'food', amount: 10, node: 'shore-fish' };
        },
      },
    ]),
    ...both('trade-cart', [
      tradeLaden('shuttles laden', undefined),
      tradeLaden('walks the road laden', true),
    ]),
    ...both('trade-cog', [tradeLaden('sails home laden', undefined)]),
    ...both('trebuchet', [
      {
        label: 'stands deployed', expectVariant: 'trebuchet-unpacked', expectName: 'idle',
        stage: (_state, actor) => { actor.unpacked = true; },
      },
      {
        label: 'swings deployed', expectVariant: 'trebuchet-unpacked', expectName: 'attack',
        stage: (state, actor) => {
          actor.unpacked = true;
          const target = spawnBuilding(state, actor.owner === 1 ? 2 : 1, 'barracks');
          actor.order = { kind: 'attack', targetId: target.id };
          actor.activity = 'attacking';
        },
      },
      {
        label: 'lies dead deployed', expectVariant: 'trebuchet-unpacked',
        stage: (_state, actor) => { actor.unpacked = true; actor.dead = true; actor.activity = 'dying'; },
      },
    ]),
    ...both('petard', [
      {
        label: 'lies dead in its explosion',
        stage: (_state, actor) => { actor.dead = true; actor.activity = 'dying'; },
      },
    ]),
  ];
}

/** Every rules-level unit whose rules can select a second/charged attack
 * graphic, checked against the art that unit's civilisation would draw. */
function secondGraphicGaps(animation: string, selects: (rules: UnitRules) => boolean): string[] {
  const { assets, state } = contract();
  const failures: string[] = [];
  for (const civ of ['britons', 'incas'] as const) {
    const rules = civRulesOf(state, civ);
    for (const [kind, unit] of Object.entries(rules.units) as [UnitKind, UnitRules][]) {
      if (!selects(unit)) continue;
      const key = profileArtKey(assets, civ === 'britons' ? 1 : 2, kind);
      const imported = assets.entities[key];
      if (!imported?.animations[animation] || !imported.atlases[animation]) {
        failures.push(`${civ} ${kind}: the rules select ${animation} but ${key} carries no such art`);
      }
    }
  }
  return failures;
}

/** Every content block the view resolves against: the root civilisation and
 * each profile under its own name. */
function manifestProfiles(manifest: ViewManifest): [string, Record<string, ImportedEntity>][] {
  return [
    ['root', manifest.entities],
    ...Object.entries(manifest.civilizations ?? {}).map(([civ, profile]) =>
      [civ, profile.entities] as [string, Record<string, ImportedEntity>]),
  ];
}

describe.skipIf(!manifestPath)('the shared animation contract (#315)', () => {
  it('carries art for every fieldable unit of both focused civilisations', () => {
    const failures: string[] = [];
    const { assets, rosters, state } = contract();
    for (const civ of ['britons', 'incas'] as const) {
      for (const kind of rosters[civ]) {
        failures.push(...withFreshBoard(state, () => {
          const actor = spawnUnit(state, kind, civ === 'britons' ? 1 : 2);
          return createEntityView(assets, actor).fallback
            ? [`${civ} ${kind}: no manifest art; the view would draw a placeholder box`]
            : [];
        }));
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('resolves every standing, travelling and attacking state of every Britons unit', () => {
    const failures = sweepCases('britons', standingCases);
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('resolves every standing, travelling and attacking state of every Inca unit', () => {
    const failures = sweepCases('incas', standingCases);
    expect(failures, failures.join('\n')).toEqual([]);
  });
});

describe.skipIf(!manifestPath)('the villager task contract (#315)', () => {
  it('lands every task, load and order on its own task art for both faces', () => {
    const failures = (['britons', 'incas'] as const).flatMap(civ =>
      (['male', 'female'] as const).flatMap(skin =>
        villagerCases(skin).flatMap(unitCase => runCase(civ, 'villager', unitCase, skin))));
    expect(failures, failures.join('\n')).toEqual([]);
  });
});

describe.skipIf(!manifestPath)('the specialists with their own art (#315)', () => {
  it('resolves the relic monk, the trade pair, the fishing ship, the deployed trebuchet and the explosions', () => {
    const failures = specialistCases().flatMap(({ civ, kind, cases }) =>
      cases.flatMap(unitCase => runCase(civ, kind, unitCase)));
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('sinks a fire ship through the shared explosion lifecycle an upgrade selects', () => {
    // Neither focused civilisation researches Incendiaries, but the lifecycle
    // is shared (`kill` reads the unit rules the same way for everyone), so
    // the art it selects must resolve wherever the rules point it.
    const failures = (['britons', 'incas'] as const).flatMap(civ => runCase(civ, 'fire-galley', {
      label: 'dies through its authored explosion',
      stage: (_state, actor) => {
        actor.dead = true;
        actor.activity = 'dying';
        actor.deathReplacement = { art: 'fire-ship-explosion', seconds: 2.5 };
      },
    }));
    expect(failures, failures.join('\n')).toEqual([]);
  });
});

describe.skipIf(!manifestPath)('the manifest behind the contract (#315)', () => {
  it('carries an atlas behind every animation of every entity', () => {
    const { manifest } = contract();
    const failures: string[] = [];
    const profiles = manifestProfiles(manifest);
    for (const [name, entities] of profiles) {
      for (const [key, entity] of Object.entries(entities)) {
        for (const animation of Object.keys(entity.animations ?? {})) {
          if (!entity.atlases?.[animation]) failures.push(`${name} ${key}/${animation} has no atlas`);
        }
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('carries the second attack graphic everywhere a rules table can select it', () => {
    const failures = secondGraphicGaps('attack-2', rules => rules.secondAttackReleaseSeconds !== undefined);
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('carries the charged-weapon graphic everywhere a rules table can select it', () => {
    const failures = secondGraphicGaps('attack-special', rules => rules.alternateAttack !== undefined);
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('carries the female counterpart of every villager art key', () => {
    const { manifest } = contract();
    const failures: string[] = [];
    const profiles = manifestProfiles(manifest);
    for (const [name, entities] of profiles) {
      for (const families of skinFamilies(entities).values()) {
        for (const family of families) {
          for (const [baseKey, skinnedKey] of family.keys) {
            if (!entities[skinnedKey]) failures.push(`${name}: skin ${family.name} replaces ${baseKey} with missing ${skinnedKey}`);
          }
        }
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('carries the particle every authored death explosion names', () => {
    const { manifest, assets } = contract();
    const failures: string[] = [];
    const profiles = manifestProfiles(manifest);
    for (const [name, entities] of profiles) {
      for (const [key, entity] of Object.entries(entities)) {
        const effect = entity.deathEffect;
        if (effect && !manifest.particles?.[effect]) failures.push(`${name} ${key}: death effect ${effect} is not in the manifest`);
        if (effect && !assets.particles?.[effect]?.atlas.frames.length) {
          failures.push(`${name} ${key}: death effect ${effect} carries no frames`);
        }
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('carries every composite layer a pose names', () => {
    // A galley's sail is a layer over its hull; a layer naming art the entity
    // does not carry would drop the sail with nothing said.
    const { manifest } = contract();
    const failures: string[] = [];
    const profiles = manifestProfiles(manifest);
    for (const [name, entities] of profiles) {
      for (const [key, entity] of Object.entries(entities)) {
        for (const [pose, layers] of Object.entries(entity.animationLayers ?? {})) {
          for (const layer of layers ?? []) {
            if (!entity.animations?.[layer.animation] || !entity.atlases?.[layer.animation]) {
              failures.push(`${name} ${key}: the ${pose} pose names layer ${layer.animation} with no such art`);
            }
          }
        }
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });

  it('fits every animation’s directions inside its atlas frame count', () => {
    // The frame picker divides the file's frames by the animation's frame
    // count and takes the direction modulo that; an atlas too short for the
    // animation's own direction count would silently draw one direction's
    // frames for another.
    const { manifest } = contract();
    const failures: string[] = [];
    const profiles = manifestProfiles(manifest);
    for (const [name, entities] of profiles) {
      for (const [key, entity] of Object.entries(entities)) {
        for (const [pose, animation] of Object.entries(entity.animations ?? {})) {
          const atlas = entity.atlases?.[pose];
          if (!atlas) continue;
          const perDirection = Math.max(1, Math.floor(atlas.framesInFile / Math.max(1, animation.frames)));
          if (perDirection < (animation.directions || 1)) {
            failures.push(`${name} ${key}: ${pose} promises ${animation.directions} directions over ${atlas.framesInFile} frames of ${animation.frames}`);
          }
        }
      }
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });
});

