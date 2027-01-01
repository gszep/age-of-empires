import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FALLBACK_RULES, groundAllows, isBuilding, isFishKind, restrictionOf, rowAdmitsWater,
  rulesFromManifest, terrainAllows, type GameRules,
} from './data';
import { applyCommand, computeDamage, createGame, holdOf, placementLegal, rateOn, stepGame } from './game';
import { isOpenWater } from './mapgen';
import { checksumState } from './checksum';
import type { BuildingKind, Entity, GameState, Point, UnitKind } from './types';
import { playerFor } from './army-teams';

/**
 * Naval parity: the contract the shared water has to hold for every hull the
 * DAT names. Fishing ships gather shore and deep fish and bank at the nearest
 * dock; transports load at the shoreline, cross the open sea and land their
 * cargo on walkable ground; warships keep to the water and fight by the DAT's
 * own class arithmetic. Nothing here may strand a hull ashore, drop a
 * passenger in the sea, or produce a NaN.
 *
 * The Islands stories run the same commands through twin matches compared by
 * checksum, so a failure there is a divergence in the simulation and never a
 * flake in the test.
 */

const imported = existsSync('public/imported/aoe2/manifest.json')
  ? rulesFromManifest(JSON.parse(readFileSync('public/imported/aoe2/manifest.json', 'utf8'))) : undefined;
const modes: [string, GameRules][] = [['fallback', FALLBACK_RULES],
  ...(imported ? [['imported', imported] as [string, GameRules]] : [])];

const islands = (seed = 2, rules = FALLBACK_RULES): GameState =>
  createGame(seed, rules, undefined, 'islands');

const tileAt = (state: GameState, p: Point): number =>
  state.terrain[Math.floor(p.y) * state.width + Math.floor(p.x)];

/** A body stands where its own DAT row lets it: a water row on open water
 * only, a land row on ground the row admits. One check is both the "never
 * ashore" and the "never awash" invariant, per hull. */
const standsLegal = (state: GameState, entity: Entity): boolean =>
  groundAllows(state.rules, restrictionOf(state.rules, entity), tileAt(state, entity.position));

function auditStanding(state: GameState, entities: Entity[], label: string): void {
  for (const entity of entities) {
    expect(Number.isFinite(entity.position.x) && Number.isFinite(entity.position.y),
      `${label}: ${entity.kind}#${entity.id} position is not a finite point`).toBe(true);
    expect(Number.isFinite(entity.hp), `${label}: ${entity.kind}#${entity.id} hp`).toBe(true);
    expect(standsLegal(state, entity),
      `${label}: ${entity.kind}#${entity.id} stands on terrain ${tileAt(state, entity.position)}`).toBe(true);
  }
  for (const projectile of state.projectiles) {
    expect(Number.isFinite(projectile.position.x) && Number.isFinite(projectile.position.y)
      && Number.isFinite(projectile.aim.x) && Number.isFinite(projectile.aim.y),
    `${label}: projectile ${projectile.id} is not a finite flight`).toBe(true);
  }
}

/** Every hull here is afloat: its row admits water, so the law of
 * `groundAllows` leaves it nowhere but the open sea. */
function auditAfloat(state: GameState, ships: Entity[], label: string): void {
  for (const ship of ships) {
    expect(Number.isFinite(ship.position.x) && Number.isFinite(ship.position.y),
      `${label}: ${ship.kind}#${ship.id} position is not a finite point`).toBe(true);
    expect(rowAdmitsWater(state.rules, restrictionOf(state.rules, ship)),
      `${label}: ${ship.kind} is not a water row`).toBe(true);
    expect(isOpenWater(tileAt(state, ship.position)),
      `${label}: ${ship.kind}#${ship.id} stands on terrain ${tileAt(state, ship.position)}`).toBe(true);
  }
}

interface Rig {
  state: GameState;
  /** A second identical match driven through the same commands and ticks. */
  twin?: GameState;
  marks: string[];
}

const islandRig = (seed = 2, twin = true): Rig =>
  ({ state: islands(seed), twin: twin ? islands(seed) : undefined, marks: [] });

/** The twin's copy of an entity, by its shared position in the entity list.
 * Commands keep both lists in lockstep, so the index is the identity. */
function mirrorOf(rig: Rig, entity: Entity): Entity | undefined {
  if (!rig.twin) return undefined;
  const at = rig.state.entities.indexOf(entity);
  return at >= 0 ? rig.twin.entities[at] : undefined;
}

/** Fixture surgery, applied to both matches at once. */
function rigMutate(rig: Rig, entity: Entity, apply: (e: Entity) => void): void {
  apply(entity);
  const mirror = mirrorOf(rig, entity);
  if (mirror) apply(mirror);
}

/** One tick on the match and its twin. */
function sail(rig: Rig, ticks: number, watch?: (state: GameState) => void): void {
  for (let i = 0; i < ticks; i++) {
    stepGame(rig.state);
    if (rig.twin) stepGame(rig.twin);
    watch?.(rig.state);
  }
}

/** Pin the twins together at a phase boundary, so any divergence names the
 * tick it happened on rather than the whole voyage. */
function mark(rig: Rig): void {
  if (!rig.twin) return;
  const a = checksumState(rig.state);
  expect(checksumState(rig.twin), `twin diverged by tick ${rig.state.tick}`).toBe(a);
  rig.marks.push(a);
}

function rigCommand(rig: Rig, command: Parameters<typeof applyCommand>[1]): ReturnType<typeof applyCommand> {
  const result = applyCommand(rig.state, command);
  if (rig.twin) expect(applyCommand(rig.twin, command)).toEqual(result);
  return result;
}

/** The shore tiles a dock may stand on, scanned out from the town centre so
 * they are the home coast's and not the enemy's. One scan serves the file. */
const spotCache = new Map<string, Point[]>();
function dockSpots(seed: number, rules: GameRules): Point[] {
  const key = `${seed}|${rules.origin}`;
  let spots = spotCache.get(key);
  if (spots) return spots;
  const state = islands(seed, rules);
  const home = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!.position;
  spots = [];
  for (let y = 2.5; y < state.height - 2; y++) {
    for (let x = 2.5; x < state.width - 2; x++) {
      if (placementLegal(state, 'dock', { x, y }).ok) spots.push({ x, y });
    }
  }
  spots.sort((a, b) => Math.hypot(a.x - home.x, a.y - home.y) - Math.hypot(b.x - home.x, b.y - home.y));
  spotCache.set(key, spots);
  return spots;
}

/** A finished dock on the chosen shore spot, with the wood to pay for it. */
function dockFor(rig: Rig, at: Point): Entity {
  const state = rig.state;
  playerFor(state, 1).wood = Math.max(playerFor(state, 1).wood, 2000);
  const villager = state.entities.find(e => e.kind === 'villager' && e.owner === 1)!;
  expect(rigCommand(rig, {
    kind: 'build', player: 1, builderIds: [villager.id], building: 'dock', target: at,
  })).toEqual({ ok: true });
  for (const s of rig.twin ? [rig.state, rig.twin] : [rig.state]) {
    const dock = s.entities.filter(e => e.kind === 'dock').at(-1)!;
    dock.buildProgress = undefined;
  }
  return rig.state.entities.filter(e => e.kind === 'dock').at(-1)!;
}

/** A trained hull off its dock, paid for and launched afloat: the hull this
 * launch added, never one that was already at sea. */
function launch(rig: Rig, dock: Entity, kind: UnitKind): Entity {
  const owner = dock.owner as 1 | 2;
  for (const s of rig.twin ? [rig.state, rig.twin] : [rig.state]) {
    const player = playerFor(s, owner);
    player.wood = Math.max(player.wood, 5000);
    player.gold = Math.max(player.gold, 5000);
    player.food = Math.max(player.food, 5000);
  }
  const known = new Set(rig.state.entities.map(e => e.id));
  expect(rigCommand(rig, { kind: 'train', player: owner, buildingId: dock.id, unit: kind })).toEqual({ ok: true });
  let ship: Entity | undefined;
  for (let i = 0; i < 3000 && !ship; i++) {
    sail(rig, 1);
    ship = rig.state.entities.find(e => e.kind === kind && e.owner === owner && !e.dead && !known.has(e.id));
  }
  expect(ship, `${kind} trained within 3000 ticks`).toBeDefined();
  auditAfloat(rig.state, [ship!], `launch ${kind}`);
  mark(rig);
  return ship!;
}

/** An open-water tile whose whole neighbourhood is open water: the open sea,
 * with no sand a hull could brush while crossing. */
function openSea(state: GameState, from: Point, min: number, max: number): Point | undefined {
  for (let r = Math.ceil(min); r <= max; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = Math.floor(from.x) + dx;
        const y = Math.floor(from.y) + dy;
        if (x < 1 || y < 1 || x >= state.width - 1 || y >= state.height - 1) continue;
        const wet = [-1, 0, 1].every(oy => [-1, 0, 1].every(ox =>
          isOpenWater(state.terrain[(y + oy) * state.width + x + ox])));
        if (wet) return { x: x + 0.5, y: y + 0.5 };
      }
    }
  }
  return undefined;
}

/** The same, but the tile must also be clear of every footprint, so a fish
 * can be moved onto it without standing inside somebody else. */
function openBerth(state: GameState, from: Point, min: number, max: number): Point | undefined {
  for (let r = Math.ceil(min); r <= max; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = Math.floor(from.x) + dx;
        const y = Math.floor(from.y) + dy;
        if (x < 1 || y < 1 || x >= state.width - 1 || y >= state.height - 1) continue;
        const wet = [-1, 0, 1].every(oy => [-1, 0, 1].every(ox =>
          isOpenWater(state.terrain[(y + oy) * state.width + x + ox])));
        if (!wet) continue;
        const at = { x: x + 0.5, y: y + 0.5 };
        const crowded = state.entities.some(e => !e.dead
          && Math.abs(at.x - e.position.x) < (e.footprint?.x ?? e.radius) + 1
          && Math.abs(at.y - e.position.y) < (e.footprint?.y ?? e.radius) + 1);
        if (!crowded) return at;
      }
    }
  }
  return undefined;
}

/** A coast within reach of a hull: open water beside ground a land row walks. */
function coastPair(state: GameState, from: Point, min: number, max: number): { water: Point; land: Point } | undefined {
  for (let r = Math.ceil(min); r <= max; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const x = Math.floor(from.x) + dx;
        const y = Math.floor(from.y) + dy;
        if (x < 1 || y < 1 || x >= state.width - 1 || y >= state.height - 1) continue;
        if (!isOpenWater(state.terrain[y * state.width + x])) continue;
        for (let oy = -1; oy <= 1; oy++) {
          for (let ox = -1; ox <= 1; ox++) {
            if (!ox && !oy) continue;
            if (terrainAllows(state.rules, 7, state.terrain[(y + oy) * state.width + x + ox])) {
              return { water: { x: x + 0.5, y: y + 0.5 }, land: { x: x + ox + 0.5, y: y + oy + 0.5 } };
            }
          }
        }
      }
    }
  }
  return undefined;
}

/** Walkable ground near a hull, free of every footprint, nearest first. */
function landBeside(state: GameState, hull: Entity, reach: number): Point[] {
  const found: { at: Point; d: number }[] = [];
  const cx = Math.floor(hull.position.x);
  const cy = Math.floor(hull.position.y);
  for (let dy = -reach; dy <= reach; dy++) {
    for (let dx = -reach; dx <= reach; dx++) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 1 || y < 1 || x >= state.width - 1 || y >= state.height - 1) continue;
      if (!terrainAllows(state.rules, 7, state.terrain[y * state.width + x])) continue;
      const at = { x: x + 0.5, y: y + 0.5 };
      const crowded = state.entities.some(e => !e.dead && (isBuilding(e.kind) || e.kind === 'resource')
        && Math.abs(at.x - e.position.x) < (e.footprint?.x ?? e.radius) + 0.2
        && Math.abs(at.y - e.position.y) < (e.footprint?.y ?? e.radius) + 0.2);
      if (crowded) continue;
      found.push({ at, d: Math.hypot(at.x - hull.position.x, at.y - hull.position.y) });
    }
  }
  return found.sort((a, b) => a.d - b.d || a.at.x - b.at.x || a.at.y - b.at.y).map(s => s.at);
}

function fishOf(state: GameState, node: string): Entity[] {
  return state.entities.filter(e => e.kind === 'resource' && e.node === node && (e.amount ?? 0) > 0);
}

/** The reach a worker's automatic continuation trusts: three times its sight. */
function autoContinueReach(state: GameState, ship: Entity): number {
  return (state.rules.units[ship.kind as UnitKind].lineOfSight ?? 0) * 3;
}

describe('Islands fishing parity', () => {
  it.each(modes)('%s: a fishing ship works a deep fish dry, banks it at the nearest dock, then moves on to the adjacent ground', (_mode, rules) => {
    const rig = islandRig(2);
    const { state } = rig;
    const spots = dockSpots(2, rules);
    expect(spots.length, 'the home shore offers a dock').toBeGreaterThan(1);
    const dockA = dockFor(rig, spots[0]);
    const ship = launch(rig, dockA, 'fishing-ship');
    expect(holdOf(state, ship)).toBe(15);

    const deep = [...fishOf(state, 'fish'), ...fishOf(state, 'fish-salmon'), ...fishOf(state, 'fish-dorado')];
    const nearestTo = (p: Point) => (a: Entity, b: Entity) =>
      Math.hypot(a.position.x - p.x, a.position.y - p.y) - Math.hypot(b.position.x - p.x, b.position.y - p.y);
    const fishA = [...deep].sort(nearestTo(ship.position))[0];
    expect(fishA, 'a deep fish off the launch shore').toBeDefined();
    expect(rateOn(state, ship, fishA)).toBeCloseTo(0.42, 5);
    rigMutate(rig, fishA, f => { f.amount = 15; }); // one full hold: the ship banks from the fishery itself.

    // The adjacent ground the continuation may take: another deep fish within
    // sight of the fishery, or one moved onto open water two to four tiles
    // away -- either way a step, not a cross-map swim. Which of them the ship
    // takes is its own nearest-first choice; the test accepts any fish within
    // the continuation reach and checks the work it did there.
    const sight = state.rules.units['fishing-ship'].lineOfSight ?? 0;
    let fishB = deep.find(f => f.id !== fishA.id
      && Math.hypot(f.position.x - fishA.position.x, f.position.y - fishA.position.y) <= sight
      && Math.hypot(f.position.x - ship.position.x, f.position.y - ship.position.y) <= sight);
    if (!fishB) {
      const berth = openBerth(state, fishA.position, 2, 4);
      expect(berth, 'open water beside the fishery for an adjacent ground').toBeDefined();
      fishB = deep.find(f => f.id !== fishA.id)!;
      rigMutate(rig, fishB, f => { f.position = { ...berth! }; });
    }
    const fishBStart = fishB.amount ?? 0;
    expect(fishBStart).toBeGreaterThan(0);

    // A second dock, clearly farther from this fishery than the first, so
    // "bank at the nearest" is a measured claim and not a truism.
    const away = Math.hypot(dockA.position.x - fishA.position.x, dockA.position.y - fishA.position.y);
    const farther = spots.find(at =>
      Math.hypot(at.x - fishA.position.x, at.y - fishA.position.y) > away + 3);
    expect(farther, 'a dock spot away from this fishery').toBeDefined();
    const dockB = dockFor(rig, farther!);

    const before = playerFor(state, 1).food;
    expect(rigCommand(rig, {
      kind: 'order', player: 1, entityIds: [ship.id], target: fishA.position, targetId: fishA.id,
    })).toEqual({ ok: true });
    let bankedAtA = false;
    let continued: Entity | undefined;
    for (let i = 0; i < 9000; i++) {
      if ((fishA.amount ?? 0) <= 0 && continued && playerFor(state, 1).food - before >= 30) break;
      sail(rig, 1, s => {
        auditAfloat(s, [ship], `deep fish tick ${i}`);
        expect(Number.isFinite(playerFor(s, 1).food), `tick ${i}: food`).toBe(true);
      });
      if (!bankedAtA && playerFor(state, 1).food - before > 0) {
        const dA = Math.hypot(ship.position.x - dockA.position.x, ship.position.y - dockA.position.y);
        const dB = Math.hypot(ship.position.x - dockB.position.x, ship.position.y - dockB.position.y);
        expect(dA, `first load banked nearer dock A (${dA.toFixed(2)}) than dock B (${dB.toFixed(2)})`).toBeLessThan(dB);
        bankedAtA = true;
        mark(rig);
      }
      const order = ship.order;
      if (!continued && (fishA.amount ?? 0) <= 0 && order.kind === 'gather' && order.targetId !== fishA.id) {
        continued = state.entities.find(e => e.id === order.targetId);
        if (continued) mark(rig);
      }
    }
    expect(bankedAtA, 'the first load reached the nearest dock').toBe(true);
    expect(continued, 'the ship took an adjacent ground once its fish was spent').toBeDefined();
    expect(isFishKind(continued!.node), `continued on ${continued!.node}`).toBe(true);
    expect(Math.hypot(continued!.position.x - fishA.position.x, continued!.position.y - fishA.position.y),
      'the next ground is a step away, not a crossing').toBeLessThanOrEqual(autoContinueReach(state, ship));
    expect((continued!.amount ?? 0), 'the ship worked the ground it moved to').toBeLessThan(fishBStart);
    expect(fishA.amount ?? 0).toBe(0);
    expect(playerFor(state, 1).food - before).toBeGreaterThanOrEqual(30);
    auditStanding(state, [ship, dockA, dockB], 'after the deep-fish run');
    mark(rig);
  });

  it.each(modes)('%s: a fishing ship casts for a shore fish beside the beach and banks it, never touching the sand', (_mode, rules) => {
    const rig = islandRig(3, false);
    const { state } = rig;
    const dock = dockFor(rig, dockSpots(3, rules)[0]);
    const ship = launch(rig, dock, 'fishing-ship');
    const byShip = (a: Entity, b: Entity) =>
      Math.hypot(a.position.x - ship.position.x, a.position.y - ship.position.y)
        - Math.hypot(b.position.x - ship.position.x, b.position.y - ship.position.y);
    const fish = [...fishOf(state, 'shore-fish')].sort(byShip)[0];
    expect(fish, 'a shore fish near the launch').toBeDefined();
    expect(rateOn(state, ship, fish)).toBeCloseTo(0.24, 5);
    fish.amount = 15;
    const before = playerFor(state, 1).food;
    expect(rigCommand(rig, {
      kind: 'order', player: 1, entityIds: [ship.id], target: fish.position, targetId: fish.id,
    })).toEqual({ ok: true });
    for (let i = 0; i < 9000 && playerFor(state, 1).food - before < 15; i++) {
      sail(rig, 1, s => auditAfloat(s, [ship], `shore fish tick ${i}`));
    }
    expect(playerFor(state, 1).food - before).toBeGreaterThanOrEqual(15);
    expect(fish.amount ?? 0).toBe(0);
    auditStanding(state, [ship, dock], 'after the shore-fish run');
  });

  it('banks with the next dock when the nearest one falls mid-trip, and never loses the load', () => {
    const rig = islandRig(2, false);
    const { state } = rig;
    const spots = dockSpots(2, FALLBACK_RULES);
    const dockA = dockFor(rig, spots[0]);
    const ship = launch(rig, dockA, 'fishing-ship');
    const deep = [...fishOf(state, 'fish'), ...fishOf(state, 'fish-salmon'), ...fishOf(state, 'fish-dorado')];
    const nearestTo = (p: Point) => (a: Entity, b: Entity) =>
      Math.hypot(a.position.x - p.x, a.position.y - p.y) - Math.hypot(b.position.x - p.x, b.position.y - p.y);
    const fishA = [...deep].sort(nearestTo(ship.position))[0];
    fishA.amount = 20;
    const away = Math.hypot(dockA.position.x - fishA.position.x, dockA.position.y - fishA.position.y);
    const farther = spots.find(at =>
      Math.hypot(at.x - fishA.position.x, at.y - fishA.position.y) > away + 3);
    expect(farther, 'a surviving dock away from this fishery').toBeDefined();
    const dockB = dockFor(rig, farther!);
    expect(rigCommand(rig, {
      kind: 'order', player: 1, entityIds: [ship.id], target: fishA.position, targetId: fishA.id,
    })).toEqual({ ok: true });
    for (let i = 0; i < 6000 && ship.activity !== 'carrying'; i++) {
      sail(rig, 1, s => auditAfloat(s, [ship], `mid-trip gather tick ${i}`));
    }
    expect(ship.activity).toBe('carrying');
    const load = ship.carrying!.amount;
    expect(load).toBeGreaterThan(0);
    expect(rigCommand(rig, { kind: 'delete', player: 1, entityIds: [dockA.id] })).toEqual({ ok: true });
    const before = playerFor(state, 1).food;
    let banked = false;
    for (let i = 0; i < 8000 && !banked; i++) {
      sail(rig, 1, s => auditAfloat(s, [ship], `redirect tick ${i}`));
      if (playerFor(state, 1).food - before >= load) banked = true;
    }
    expect(banked, 'the load reached the surviving dock').toBe(true);
    expect(ship.carrying).toBeUndefined();
    auditStanding(state, [ship, dockB], 'after the redirect');
  });
  it('returns to its remembered ground and takes the adjacent fish when a rival strips it during banking', () => {
    const rig = islandRig(2, false);
    const { state } = rig;
    const dock = dockFor(rig, dockSpots(2, FALLBACK_RULES)[0]);
    const ship = launch(rig, dock, 'fishing-ship');
    const deep = [...fishOf(state, 'fish'), ...fishOf(state, 'fish-salmon'), ...fishOf(state, 'fish-dorado')];
    const nearestTo = (p: Point) => (a: Entity, b: Entity) =>
      Math.hypot(a.position.x - p.x, a.position.y - p.y) - Math.hypot(b.position.x - p.x, b.position.y - p.y);
    const fishA = [...deep].sort(nearestTo(ship.position))[0];
    const sight = state.rules.units['fishing-ship'].lineOfSight ?? 0;
    let fishB = deep.find(f => f.id !== fishA.id
      && Math.hypot(f.position.x - fishA.position.x, f.position.y - fishA.position.y) <= sight
      && Math.hypot(f.position.x - ship.position.x, f.position.y - ship.position.y) <= sight);
    if (!fishB) {
      const berth = openBerth(state, fishA.position, 2, 4);
      expect(berth, 'open water beside the fishery for an adjacent ground').toBeDefined();
      fishB = deep.find(f => f.id !== fishA.id)!;
      fishB.position = { ...berth! };
    }
    const fishBStart = fishB.amount ?? 0;
    fishA.amount = holdOf(state, ship) + 1; // one bank trip, one fish left behind.

    // A rival strips the last fish while the ship is out banking it. The
    // starting town centre houses five, so free one seat first: otherwise the
    // dock holds the rival hull at 100% behind the population cap.
    const spare = state.entities.find(e => e.kind === 'villager' && e.owner === 1 && !e.dead)!;
    expect(rigCommand(rig, { kind: 'delete', player: 1, entityIds: [spare.id] })).toEqual({ ok: true });
    const rival = launch(rig, dock, 'fishing-ship');
    expect(rival.id).not.toBe(ship.id);
    expect(rigCommand(rig, {
      kind: 'order', player: 1, entityIds: [ship.id], target: fishA.position, targetId: fishA.id,
    })).toEqual({ ok: true });
    for (let i = 0; i < 4000 && ship.activity !== 'carrying'; i++) {
      sail(rig, 1, s => auditAfloat(s, [ship, rival], `memory gather tick ${i}`));
    }
    expect(ship.activity).toBe('carrying');
    expect(ship.fishingPosition, 'the ground is remembered for the return').toBeDefined();
    expect(rigCommand(rig, {
      kind: 'order', player: 1, entityIds: [rival.id], target: fishA.position, targetId: fishA.id,
    })).toEqual({ ok: true });
    for (let i = 0; i < 4000 && (fishA.amount ?? 0) > 0; i++) {
      sail(rig, 1, s => auditAfloat(s, [ship, rival], `rival strip tick ${i}`));
    }
    expect(fishA.amount ?? 0).toBe(0);
    const before = playerFor(state, 1).food;
    expect(rigCommand(rig, { kind: 'stop', player: 1, entityIds: [rival.id] })).toEqual({ ok: true });
    // The ship banks, sails back to its own ground, finds it swept, and takes
    // the adjacent fish rather than idling on empty water.
    let continued: Entity | undefined;
    for (let i = 0; i < 6000 && !continued; i++) {
      sail(rig, 1, s => auditAfloat(s, [ship, rival], `return tick ${i}`));
      const order = ship.order;
      if (order.kind === 'gather' && order.targetId !== fishA.id) {
        continued = state.entities.find(e => e.id === order.targetId);
      }
    }
    expect(continued, 'the ship went back to work beside the swept ground').toBeDefined();
    expect(isFishKind(continued!.node), `continued on ${continued!.node}`).toBe(true);
    expect(Math.hypot(continued!.position.x - fishA.position.x, continued!.position.y - fishA.position.y))
      .toBeLessThanOrEqual(autoContinueReach(state, ship));
    expect(playerFor(state, 1).food - before).toBeGreaterThanOrEqual(0);
    for (let i = 0; i < 2000 && (continued!.amount ?? fishBStart) >= fishBStart; i++) {
      sail(rig, 1, s => auditAfloat(s, [ship], `adjacent work tick ${i}`));
    }
    expect((continued!.amount ?? 0), 'the ship worked the ground it moved to').toBeLessThan(fishBStart);
    auditStanding(state, [ship, rival, dock], 'after the remembered return');
  });
});

describe('Islands transport parity', () => {
  it('loads land units at the shoreline, crosses the open sea, and lands every passenger on walkable ground', () => {
    const rig = islandRig(2);
    const { state } = rig;
    const dock = dockFor(rig, dockSpots(2, FALLBACK_RULES)[0]);
    const transport = launch(rig, dock, 'transport-ship');
    const berths = landBeside(state, transport, 5).slice(0, 3);
    expect(berths, 'walkable ground beside the berth').toHaveLength(3);
    const villagers = state.entities.filter(e => e.kind === 'villager' && e.owner === 1).slice(0, 3);
    expect(villagers).toHaveLength(3);
    villagers.forEach((v, i) => rigMutate(rig, v, u => { u.position = { ...berths[i] }; }));
    expect(rigCommand(rig, {
      kind: 'order', player: 1, entityIds: villagers.map(v => v.id),
      target: transport.position, targetId: transport.id,
    })).toEqual({ ok: true });
    for (let i = 0; i < 2000 && (transport.garrison?.length ?? 0) < 3; i++) {
      sail(rig, 1, s => {
        for (const v of villagers) if (s.entities.includes(v)) auditStanding(s, [v], `boarding walk tick ${i}`);
        auditAfloat(s, [transport], `boarding tick ${i}`);
      });
    }
    expect(transport.garrison, 'all three boarded').toHaveLength(3);
    for (const v of villagers) expect(state.entities.includes(v)).toBe(false);
    mark(rig);

    // Out into the open sea, cargo and all.
    const sea = openSea(state, transport.position, 12, 80);
    expect(sea, 'open water to cross').toBeDefined();
    expect(rigCommand(rig, { kind: 'order', player: 1, entityIds: [transport.id], target: sea! })).toEqual({ ok: true });
    for (let i = 0; i < 6000 && transport.order.kind !== 'idle'; i++) {
      sail(rig, 1, s => {
        auditAfloat(s, [transport], `crossing tick ${i}`);
        if (i % 100 === 0) expect(transport.garrison, `crossing tick ${i}`).toHaveLength(3);
      });
    }
    expect(transport.order.kind).toBe('idle');
    expect(isOpenWater(tileAt(state, transport.position))).toBe(true);
    expect(transport.garrison).toHaveLength(3);
    mark(rig);

    // A landing ground on a coast within reach of the hull.
    const shore = coastPair(state, transport.position, 0, 80);
    expect(shore, 'a coast to land on').toBeDefined();
    expect(rigCommand(rig, {
      kind: 'ungarrison', player: 1, buildingId: transport.id, target: shore!.land,
    })).toEqual({ ok: true });
    for (let i = 0; i < 6000 && (transport.garrison?.length ?? 0) > 0; i++) {
      sail(rig, 1, s => auditAfloat(s, [transport], `landing approach tick ${i}`));
    }
    expect(transport.garrison ?? []).toHaveLength(0);
    for (const v of villagers) {
      expect(state.entities.includes(v), `villager ${v.id} came ashore`).toBe(true);
      expect(groundAllows(state.rules, 7, tileAt(state, v.position)),
        `landed on terrain ${tileAt(state, v.position)}`).toBe(true);
      expect(v.hp).toBe(v.maxHp);
    }
    auditStanding(state, [transport, ...villagers], 'after the crossing');
    mark(rig);
  });

  it('keeps the cargo aboard when the landing ground is open water, and sinks with it intact', () => {
    const rig = islandRig(2, false);
    const { state } = rig;
    const dock = dockFor(rig, dockSpots(2, FALLBACK_RULES)[0]);
    const transport = launch(rig, dock, 'transport-ship');
    const berths = landBeside(state, transport, 5).slice(0, 2);
    expect(berths).toHaveLength(2);
    const villagers = state.entities.filter(e => e.kind === 'villager' && e.owner === 1).slice(0, 2);
    villagers.forEach((v, i) => { v.position = { ...berths[i] }; });
    expect(rigCommand(rig, {
      kind: 'order', player: 1, entityIds: villagers.map(v => v.id),
      target: transport.position, targetId: transport.id,
    })).toEqual({ ok: true });
    for (let i = 0; i < 2000 && (transport.garrison?.length ?? 0) < 2; i++) {
      sail(rig, 1, s => auditAfloat(s, [transport], `board tick ${i}`));
    }
    expect(transport.garrison).toHaveLength(2);
    const population = playerFor(state, 1).population;

    // Deep water with no land within a landing ring's reach: the cargo stays.
    const sea = openSea(state, transport.position, 8, 80);
    expect(sea).toBeDefined();
    expect(rigCommand(rig, {
      kind: 'ungarrison', player: 1, buildingId: transport.id, target: sea!,
    })).toEqual({ ok: true });
    for (let i = 0; i < 6000 && transport.order.kind !== 'idle'; i++) {
      sail(rig, 1, s => auditAfloat(s, [transport], `refusal tick ${i}`));
    }
    expect(transport.order.kind).toBe('idle');
    expect(transport.garrison).toHaveLength(2);
    expect(state.entities.some(e => villagers.some(v => v.id === e.id))).toBe(false);
    expect(playerFor(state, 1).population).toBe(population);

    // A hull that goes down mid-sea takes its cargo with it: nobody swims.
    expect(rigCommand(rig, { kind: 'delete', player: 1, entityIds: [transport.id] })).toEqual({ ok: true });
    expect(state.entities.some(e => villagers.some(v => v.id === e.id))).toBe(false);
    expect(transport.dead).toBe(true);
    expect(transport.garrison ?? []).toHaveLength(0);
    expect(playerFor(state, 1).population).toBe(population - 3);
    auditStanding(state, [transport], 'after the sinking');
  });
});

/** The flat proving sea: known tiles, known distances, no map quirks. */
function sea(rules: GameRules) {
  const state = createGame(97, rules);
  state.entities = state.entities.filter(e => e.owner !== 0);
  state.terrain = state.terrain.map(() => 0);
  for (let y = 8; y < 40; y++) for (let x = 8; x < 112; x++) state.terrain[y * state.width + x] = 1;
  const add = (kind: UnitKind | BuildingKind, owner: 1 | 2, position: Point): Entity => {
    const r = kind in rules.units ? rules.units[kind as UnitKind] : rules.buildings[kind as BuildingKind];
    const e: Entity = { id: state.nextId++, kind, owner, position, hp: r.hp, maxHp: r.hp, radius: r.radius,
      activity: 'idle', order: { kind: 'idle' } };
    state.entities.push(e);
    if (kind in rules.units) playerFor(state, owner).population += rules.units[kind as UnitKind].popCost;
    return e;
  };
  for (const p of [1, 2] as const) Object.assign(playerFor(state, p),
    { food: 10000, wood: 10000, gold: 10000, stone: 10000, age: 3, populationCap: 75 });
  return { state, add };
}

function orderAt(state: GameState, unit: Entity, target: Entity | Point, targetId?: number) {
  const at = 'position' in target ? target.position : target;
  return applyCommand(state, {
    kind: 'order', player: unit.owner as 1 | 2, entityIds: [unit.id], target: at,
    ...(targetId !== undefined ? { targetId } : {}),
  });
}

describe('warship parity', () => {
  it.each(modes)('%s: a galley bolt costs exactly the DAT class arithmetic', (_mode, rules) => {
    const { state, add } = sea(rules);
    const shooter = add('galley', 1, { x: 25.5, y: 20.5 });
    const target = add('galley', 2, { x: 27.5, y: 20.5 });
    expect(orderAt(state, shooter, target, target.id).ok).toBe(true);
    for (let i = 0; i < 400 && target.hp === target.maxHp; i++) {
      stepGame(state);
      auditAfloat(state, [shooter, target], `galley duel tick ${i}`);
    }
    const galley = rules.units.galley;
    expect(target.maxHp - target.hp).toBe(computeDamage(galley.attacks, galley.armors));
    expect(shooter.hp).toBe(shooter.maxHp);
  });

  it.each(modes)('%s: a fire ship outburns a galley both ways, by the same class tables', (_mode, rules) => {
    const lit = sea(rules);
    const fire = lit.add('fire-galley', 1, { x: 25.5, y: 20.5 });
    const galley = lit.add('galley', 2, { x: 27.5, y: 20.5 });
    expect(orderAt(lit.state, fire, galley, galley.id).ok).toBe(true);
    for (let i = 0; i < 400 && galley.hp === galley.maxHp; i++) {
      stepGame(lit.state);
      auditAfloat(lit.state, [fire, galley], `fire attack tick ${i}`);
    }
    const burnedOnce = galley.maxHp - galley.hp;
    expect(burnedOnce).toBe(computeDamage(rules.units['fire-galley'].attacks, rules.units.galley.armors));

    const mirrored = sea(rules);
    const beak = mirrored.add('galley', 1, { x: 25.5, y: 20.5 });
    const kindling = mirrored.add('fire-galley', 2, { x: 27.5, y: 20.5 });
    expect(orderAt(mirrored.state, beak, kindling, kindling.id).ok).toBe(true);
    for (let i = 0; i < 400 && kindling.hp === kindling.maxHp; i++) {
      stepGame(mirrored.state);
      auditAfloat(mirrored.state, [beak, kindling], `galley attack tick ${i}`);
    }
    const bittenOnce = kindling.maxHp - kindling.hp;
    expect(bittenOnce).toBe(computeDamage(rules.units.galley.attacks, rules.units['fire-galley'].armors));
    expect(burnedOnce).toBeGreaterThan(bittenOnce);

    // Six more seconds of sustained fire: the class tables hold for the whole
    // bout, no NaN, no hull ashore, and the fire ship plainly wins the trade.
    for (let i = 0; i < 120; i++) {
      stepGame(lit.state);
      auditAfloat(lit.state, [fire, galley], `fire bout tick ${i}`);
    }
    for (let i = 0; i < 120; i++) {
      stepGame(mirrored.state);
      auditAfloat(mirrored.state, [beak, kindling], `galley bout tick ${i}`);
    }
    expect(galley.maxHp - galley.hp).toBeGreaterThan((kindling.maxHp - kindling.hp) * 2);
  });

  it.each(modes)('%s: a demolition raft dies once, kills inside its blast, and spares friends and the far hull', (_mode, rules) => {
    const { state, add } = sea(rules);
    const demo = add('demolition-raft', 1, { x: 30.5, y: 20.5 });
    const victim = add('transport-ship', 2, { x: 31.5, y: 20.5 });
    const friend = add('transport-ship', 1, { x: 30.5, y: 22 });
    const far = add('transport-ship', 2, { x: 34.4, y: 20.5 });
    expect(orderAt(state, demo, victim, victim.id).ok).toBe(true);
    for (let i = 0; i < 40; i++) {
      stepGame(state);
      auditAfloat(state, [demo, victim, friend, far].filter(e => !e.dead), `demolition tick ${i}`);
    }
    expect(demo.dead).toBe(true);
    expect(victim.dead).toBe(true);
    expect(friend.dead ?? false).toBe(false);
    expect(friend.hp).toBe(friend.maxHp);
    expect(far.dead ?? false).toBe(false);
    expect(far.hp).toBe(far.maxHp);
    // The blast followed the hull out and stopped at its radius: nobody was
    // wounded part-way at the edge, and no friendly hull felt it at all.
    expect(state.entities.filter(e => !e.dead && e.hp < e.maxHp)).toHaveLength(0);
  });

  it.each(modes)('%s: a warship keeps to the water against a shore target and an ashore move order', (_mode, rules) => {
    const { state, add } = sea(rules);
    const galley = add('galley', 1, { x: 25.5, y: 12.5 });
    const house = add('house', 2, { x: 25.5, y: 7.5 });
    expect(orderAt(state, galley, house, house.id).ok).toBe(true);
    let hit = false;
    for (let i = 0; i < 400 && !hit; i++) {
      stepGame(state);
      auditAfloat(state, [galley], `shore bombardment tick ${i}`);
      if (house.hp < house.maxHp) hit = true;
    }
    expect(hit, 'the shore target took the broadside').toBe(true);
    expect(house.maxHp - house.hp).toBe(computeDamage(rules.units.galley.attacks, rules.buildings.house.armors));

    // An order onto dry land ends at the last water tile, never on the sand.
    expect(orderAt(state, galley, { x: 25.5, y: 3 }).ok).toBe(true);
    for (let i = 0; i < 600 && galley.order.kind !== 'idle'; i++) {
      stepGame(state);
      auditAfloat(state, [galley], `ashore order tick ${i}`);
    }
    expect(galley.order.kind).toBe('idle');
    expect(isOpenWater(tileAt(state, galley.position)), 'the hull held the water line').toBe(true);
    auditStanding(state, [galley], 'after the ashore order');
  });

  it.each(modes)('%s: a demolition raft detonates when it is sunk, and the killer eats the blast at its own risk', (_mode, rules) => {
    const { state, add } = sea(rules);
    const demo = add('demolition-raft', 1, { x: 30.5, y: 20.5 });
    // The killer stands outside the blast (3.7 - 0.5 > 2.5) but inside its
    // own weapon range; a bystander of the demo's enemy rides inside it.
    const killer = add('galley', 2, { x: 34.2, y: 20.5 });
    const bystander = add('transport-ship', 2, { x: 29, y: 20.5 });
    const friend = add('transport-ship', 1, { x: 30.5, y: 22 });
    expect(orderAt(state, killer, demo, demo.id).ok).toBe(true);
    for (let i = 0; i < 900 && !(demo.dead && bystander.dead); i++) {
      stepGame(state);
      auditAfloat(state, [demo, killer, bystander, friend].filter(e => !e.dead), `sunk demolition tick ${i}`);
    }
    expect(demo.dead).toBe(true);
    expect(bystander.dead, 'the blast caught the enemy hull beside it').toBe(true);
    expect(friend.dead ?? false).toBe(false);
    expect(friend.hp).toBe(friend.maxHp);
    expect(killer.hp).toBe(killer.maxHp);
  });

  it.each(modes)('%s: an attack-ground order into open water flies, lands, and never strands the hull', (_mode, rules) => {
    // The DAT's attack-ground ability flag (8) lives on the unit's rules; the
    // importer sets it for the hulls that may bombard a spot, and the command
    // requires it. Clone the rules rather than touching the shared table.
    const groundRules: GameRules = {
      ...rules, units: { ...rules.units, galley: { ...rules.units.galley, abilityFlags: 8 } },
    };
    const { state, add } = sea(groundRules);
    const galley = add('galley', 1, { x: 25.5, y: 20.5 });
    expect(applyCommand(state, {
      kind: 'attack-ground', player: 1, entityIds: [galley.id], target: { x: 29.5, y: 20.5 },
    }).ok).toBe(true);
    for (let i = 0; i < 200; i++) {
      stepGame(state);
      auditAfloat(state, [galley], `attack-ground tick ${i}`);
    }
    expect(galley.order.kind).toBe('attack-ground');
    expect(galley.hp).toBe(galley.maxHp);
    expect(state.entities.every(e => !e.dead)).toBe(true);
    auditStanding(state, [galley], 'after the attack-ground');
  });

  it.each(modes)('%s: a transport sunk in battle loses its passengers to the sea, not to the shore', (_mode, rules) => {
    const { state, add } = sea(rules);
    const transport = add('transport-ship', 1, { x: 25.5, y: 20.5 });
    const aboard = Array.from({ length: 3 }, () => {
      const villager = add('villager', 1, { x: 25.5, y: 19.5 });
      transport.garrison ??= [];
      transport.garrison.push(villager);
      state.entities = state.entities.filter(e => e.id !== villager.id);
      return villager;
    });
    const killer = add('galley', 2, { x: 28.5, y: 20.5 });
    expect(orderAt(state, killer, transport, transport.id).ok).toBe(true);
    for (let i = 0; i < 1200 && !transport.dead; i++) {
      stepGame(state);
      auditAfloat(state, [transport, killer].filter(e => !e.dead), `sinking tick ${i}`);
    }
    expect(transport.dead, 'the transport went down under fire').toBe(true);
    for (const villager of aboard) {
      expect(state.entities.some(e => e.id === villager.id), `passenger ${villager.id} survives nowhere`).toBe(false);
    }
    expect(state.entities.filter(e => e.kind === 'villager' && (e.position.x > 8 && e.position.x < 112 && e.position.y > 8 && e.position.y < 40))).toHaveLength(0);
    auditAfloat(state, [killer], 'after the sinking');
  });

  it('a trade cog earns gold between foreign docks and never leaves the water', () => {
    const { state, add } = sea(FALLBACK_RULES);
    const home = add('dock', 1, { x: 15.5, y: 8.5 });
    const cog = add('trade-cog', 1, { x: 18.5, y: 10.5 });
    const foreign = add('dock', 2, { x: 45.5, y: 8.5 });
    const before = playerFor(state, 1).gold;
    expect(orderAt(state, cog, foreign, foreign.id).ok).toBe(true);
    expect(cog.order.kind).toBe('trade');
    for (let i = 0; i < 6000 && playerFor(state, 1).gold === before; i++) {
      stepGame(state);
      auditAfloat(state, [cog], `trade run tick ${i}`);
    }
    expect(playerFor(state, 1).gold).toBeGreaterThan(before);
    auditStanding(state, [cog, home, foreign], 'after the trade run');
  });

  it('a crowded sea of every hull takes crossing orders for fifteen seconds without a NaN, a beaching, or a divergence', () => {
    const build = (): { state: GameState; ships: Entity[] } => {
      const { state, add } = sea(FALLBACK_RULES);
      const ships = [
        add('galley', 1, { x: 20.5, y: 20.5 }),
        add('fire-galley', 1, { x: 22.5, y: 21.5 }),
        add('demolition-raft', 1, { x: 24.5, y: 20.5 }),
        add('transport-ship', 1, { x: 26.5, y: 21.5 }),
        add('fishing-ship', 1, { x: 28.5, y: 20.5 }),
        add('trade-cog', 1, { x: 30.5, y: 21.5 }),
        add('galley', 2, { x: 31.5, y: 19.5 }),
        add('hulk', 2, { x: 29.5, y: 18.5 }),
        add('transport-ship', 2, { x: 27.5, y: 19.5 }),
        add('fishing-ship', 2, { x: 25.5, y: 18.5 }),
      ];
      return { state, ships };
    };
    const a = build();
    const b = build();
    const rig: Rig = { state: a.state, twin: b.state, marks: [] };
    // Crossing traffic: every hull sails through every other, then the two
    // fleets close on each other and fight it out on the water.
    const destinations = [ { x: 60.5, y: 12.5 }, { x: 58.5, y: 14.5 }, { x: 56.5, y: 12.5 },
      { x: 54.5, y: 14.5 }, { x: 52.5, y: 12.5 }, { x: 50.5, y: 14.5 },
      { x: 14.5, y: 30.5 }, { x: 16.5, y: 32.5 }, { x: 18.5, y: 30.5 }, { x: 20.5, y: 32.5 } ];
    a.ships.forEach((ship, i) => {
      const command = { kind: 'order' as const, player: ship.owner as 1 | 2,
        entityIds: [ship.id], target: destinations[i] };
      expect(applyCommand(a.state, command)).toEqual({ ok: true });
      expect(applyCommand(b.state, command)).toEqual({ ok: true });
    });
    for (let i = 0; i < 1500; i++) {
      stepGame(a.state);
      stepGame(b.state);
      auditAfloat(a.state, a.ships.filter(s => !s.dead), `stress tick ${i}`);
      auditStanding(a.state, a.ships.filter(s => !s.dead), `stress tick ${i}`);
      if (i === 700) {
        // Half way across, both fleets turn and fight.
        const orders = [
          { ship: a.ships[0], target: a.ships[6] }, { ship: a.ships[1], target: a.ships[7] },
          { ship: a.ships[2], target: a.ships[8] }, { ship: a.ships[6], target: a.ships[0] },
          { ship: a.ships[7], target: a.ships[1] },
        ];
        for (const { ship, target } of orders) {
          if (ship.dead || target.dead) continue;
          const command = { kind: 'order' as const, player: ship.owner as 1 | 2,
            entityIds: [ship.id], target: target.position, targetId: target.id };
          expect(applyCommand(a.state, command)).toEqual({ ok: true });
          expect(applyCommand(b.state, command)).toEqual({ ok: true });
        }
        mark(rig);
      }
    }
    const afloat = (state: GameState) => state.entities.filter(e => !e.dead
      && rowAdmitsWater(state.rules, restrictionOf(state.rules, e)));
    auditAfloat(a.state, afloat(a.state), 'stress end');
    auditAfloat(b.state, afloat(b.state), 'stress twin end');
    const final = checksumState(a.state);
    expect(checksumState(b.state), 'the crowded sea diverged').toBe(final);
    rig.marks.push(final);
    expect(rig.marks).toHaveLength(2);
  });
});
