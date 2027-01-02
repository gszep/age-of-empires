import { describe, expect, it } from 'vitest';
import { addStartingEntity, applyCommand, buildingFootprint, createGame, stepGame } from './game';
import { observe, describeObservation } from './observe';
import { isEntityVisible, isTileExplored, isTileVisible, updateVisibility } from './visibility';
import { canonicalSnapshot, checksumState, checksumText } from './checksum';
import { FALLBACK_RULES, TICKS_PER_SECOND } from './data';
import { civilizationRules, rulesForPlayer } from './civilizations';
import { parseArmyRoster, type RosterRules } from '../shared/army-roster';
import { ARMY_SCENARIO_SEATS_MAX, createArmyGame, type ArmySeatSetup } from './army-scenario';
import { armyBoardQuality, layoutSnapshot } from './map-quality';
import { distance } from './nav';
import { assertSeatInvariant, hasSeat, isSeat, occupiedSeats, seatRecords, seatValue, visibilityFor, playerFor } from './army-teams';
import { inheritConvertedUnit, unitRulesForEntity, buildingRulesForEntity } from './rules';
import { releaseFireCharge } from './fire-charge';
import { completeWonder } from './wonder';
import { createReplayGame } from './replay';
import { siphonsReplayRules } from '../headless/siphons-replay.fixture';
import { validateCommand, validateCommandForState } from '../protocol/validate';
import { observedTerrain } from '../protocol/terrain';
import { synchronizationHash } from '../shared/checksum';
import { calculateScore } from './score';
import { technologyRequirementsMet } from './technologies';
import { maximumTribute, applyMarketCommand } from './market';
import { applyTreason } from './regicide';
import { contextTargets } from '../view/selection';
import type { GameState, PlayerId, Point } from './types';

const rosterRules = (): RosterRules => ({
  availableCivs: [FALLBACK_RULES.civilization.key],
  enabledModels: [],
});

/**
 * The reviewed roster contract's canonical five-army split — two allied
 * seats versus three — reduced to the neutral data the simulation may
 * consume: ids, teams, civilisations. Controllers stay at the boundary.
 */
function armySeats(): ArmySeatSetup[] {
  const result = parseArmyRoster({
    seats: [1, 2, 3, 4, 5].map(id => ({
      id, team: id <= 2 ? 1 : 2, color: id, civ: FALLBACK_RULES.civilization.key,
      controller: { kind: 'human' as const },
    })),
  }, rosterRules());
  if (!result.ok) throw new Error(`expected the five-army roster to parse: ${JSON.stringify(result.issues)}`);
  return result.roster.seats.map(seat => {
    if (!isSeat(seat.id)) throw new Error('roster id outside simulation range');
    return { id: seat.id, team: seat.team, civ: seat.civ };
  });
}

const townCenterOf = (state: GameState, player: PlayerId) =>
  state.entities.find(e => e.kind === 'town-center' && e.owner === player)!;
const villagersOf = (state: GameState, player: PlayerId) =>
  state.entities.filter(e => e.kind === 'villager' && e.owner === player && !e.dead);

describe('army match scenario (#374 first slice)', () => {
  it('deals five armies five distinct legal starts on flat land', () => {
    const state = createArmyGame(42, FALLBACK_RULES, armySeats());
    assertSeatInvariant(state);
    expect(state.attackMotionVersion).toBe(1);
    expect(state.movingSeparationVersion).toBe(1);
    expect(state.boardingSeparationVersion).toBe(1);
    expect(state.meleeSpacingVersion).toBe(1);
    expect(occupiedSeats(state)).toEqual([1, 2, 3, 4, 5]);
    const ids = state.armies!.seats.map(s => String(s.id));
    expect(Reflect.ownKeys(state.players)).toEqual(ids);
    expect(Reflect.ownKeys(state.visibility)).toEqual(ids);
    expect(state.armies!.seats.map(seat => seat.team)).toEqual([1, 1, 2, 2, 2]);
    const centers = state.entities.filter(e => e.kind === 'town-center' && e.owner !== 0);
    expect(centers).toHaveLength(5);
    expect(new Set(centers.map(tc => `${tc.position.x},${tc.position.y}`)).size).toBe(5);
    // The creator itself refuses any illegal start (placementLegal, checked
    // before each centre is dealt), so verify the dealt board directly:
    // every footprint on the map, entirely on flat land, starts far apart.
    const half = buildingFootprint(state, 'town-center', 'x', centers[0].owner);
    for (const tc of centers) {
      expect(tc.position.x - half.x).toBeGreaterThanOrEqual(0);
      expect(tc.position.y - half.y).toBeGreaterThanOrEqual(0);
      expect(tc.position.x + half.x).toBeLessThanOrEqual(state.width);
      expect(tc.position.y + half.y).toBeLessThanOrEqual(state.height);
      for (let y = Math.floor(tc.position.y - half.y); y < Math.ceil(tc.position.y + half.y); y++) {
        for (let x = Math.floor(tc.position.x - half.x); x < Math.ceil(tc.position.x + half.x); x++) {
          expect(state.terrain[y * state.width + x]).toBe(0);
          expect(state.elevation[y * state.width + x]).toBe(0);
        }
      }
    }
    for (const [i, a] of centers.entries()) {
      for (const [j, b] of centers.entries()) {
        if (i >= j) continue;
        expect(Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y))
          .toBeGreaterThanOrEqual(2 * (half.x + half.y) + 2);
      }
    }
    const start = civilizationRules(FALLBACK_RULES, FALLBACK_RULES.civilization.key)!.startingResources;
    for (const player of [1, 2, 3, 4, 5] as PlayerId[]) {
      expect(villagersOf(state, player)).toHaveLength(3);
      // One scout beside the centre: the only other owned entity.
      expect(state.entities.filter(e => e.owner === player && !e.dead
        && e.kind !== 'town-center' && e.kind !== 'villager')).toHaveLength(1);
      expect(playerFor(state, player)).toMatchObject(start);
    }
  });

  it('lets each army order its own villager and nobody else\'s', () => {
    const state = createArmyGame(42, FALLBACK_RULES, armySeats());
    for (const player of [1, 2, 3, 4, 5] as PlayerId[]) {
      const villager = villagersOf(state, player)[0];
      const before = { ...villager.position };
      const target = { x: villager.position.x + 6, y: villager.position.y + 4 };
      const command = { kind: 'order' as const, player, entityIds: [villager.id], target };
      expect(validateCommandForState(state, command)).toBe(true);
      expect(applyCommand(state, command))
        .toEqual({ ok: true });
      for (const other of occupiedSeats(state).filter(seat => seat !== player)) {
        const stranger = villagersOf(state, other)[0];
        const beforeRejection = canonicalSnapshot(state);
        const foreign = { kind: 'order' as const, player, entityIds: [stranger.id],
          target: { x: stranger.position.x, y: stranger.position.y } };
        expect(validateCommandForState(state, foreign)).toBe(true);
        expect(applyCommand(state, foreign)).toEqual({ ok: false, reason: 'no owned units matched' });
        expect(canonicalSnapshot(state)).toBe(beforeRejection);
        expect(applyCommand(state, { kind: 'train', player, buildingId: townCenterOf(state, other).id,
          unit: 'villager' }).ok).toBe(false);
        expect(canonicalSnapshot(state)).toBe(beforeRejection);
      }
      stepGame(state);
      stepGame(state);
      stepGame(state);
      assertSeatInvariant(state);
      expect(villager.position).not.toEqual(before);
      expect(villager.activity).toBe('moving');
    }
  });

  it('gives armies independent fog, shared only with allies', () => {
    const state = createArmyGame(42, FALLBACK_RULES, armySeats());
    expect(isEntityVisible(state, 1, townCenterOf(state, 1))).toBe(true);
    expect(isEntityVisible(state, 1, townCenterOf(state, 2))).toBe(true); // ally: shared vision
    expect(isEntityVisible(state, 1, townCenterOf(state, 3))).toBe(false); // enemy start unseen
    expect(isEntityVisible(state, 3, townCenterOf(state, 1))).toBe(false);
    expect(isEntityVisible(state, 3, townCenterOf(state, 4))).toBe(true); // allied team 2
    expect(isTileExplored(state, 1, townCenterOf(state, 3).position.x, townCenterOf(state, 3).position.y)).toBe(false);
    expect(isTileExplored(state, 3, townCenterOf(state, 1).position.x, townCenterOf(state, 1).position.y)).toBe(false);
    expect(isTileExplored(state, 1, townCenterOf(state, 2).position.x, townCenterOf(state, 2).position.y)).toBe(true);
    for (const a of occupiedSeats(state)) for (const b of occupiedSeats(state)) {
      if (a === b) continue;
      expect(visibilityFor(state, a)).not.toBe(visibilityFor(state, b));
      expect(visibilityFor(state, a).visible).not.toBe(visibilityFor(state, b).visible);
      expect(visibilityFor(state, a).explored).not.toBe(visibilityFor(state, b).explored);
      expect(visibilityFor(state, a).memory).not.toBe(visibilityFor(state, b).memory);
      const allied = (a <= 2) === (b <= 2);
      expect(isEntityVisible(state, a, townCenterOf(state, b))).toBe(allied);
    }
    // An enemy seen only by our ally is revealed, without exposing its orders
    // or the allied army's private fields. Losing contact removes mobile units.
    const enemy = villagersOf(state, 3)[0];
    const home = { ...enemy.position };
    enemy.position = { ...villagersOf(state, 2)[0].position };
    updateVisibility(state);
    for (const player of [1, 2] as const) {
      const seen = observe(state, player);
      expect(seen.entities.some(e => e.id === enemy.id)).toBe(true);
      for (const e of seen.entities.filter(e => e.owner !== player)) {
        expect(e.order).toBeUndefined();
        expect(e.carrying).toBeUndefined();
        expect(e.researching).toBeUndefined();
      }
    }
    enemy.position = home;
    updateVisibility(state);
    expect(observe(state, 1).entities.some(e => e.id === enemy.id)).toBe(false);
  });

  it('keeps each army\'s resources independent', () => {
    const state = createArmyGame(42, FALLBACK_RULES, armySeats());
    const before = occupiedSeats(state).map(player => ({ ...playerFor(state, player) }));
    expect(applyCommand(state, { kind: 'cheat-resources', player: 3 }).ok).toBe(true);
    occupiedSeats(state).forEach((player, index) => {
      const after = playerFor(state, player);
      if (player === 3) expect(after.food - before[index].food).toBe(1000);
      else expect(after).toEqual(before[index]);
    });
  });

  it('reflects team alliance in observations', () => {
    const state = createArmyGame(42, FALLBACK_RULES, armySeats());
    for (const player of [1, 2] as PlayerId[]) {
      const ally: PlayerId = player === 1 ? 2 : 1;
      const observation = observe(state, player);
      expect(observation.scores).toEqual({
        1: expect.any(Number), 2: expect.any(Number), 3: expect.any(Number),
        4: expect.any(Number), 5: expect.any(Number),
      });
      expect(observation.entities.some(e => e.id === townCenterOf(state, ally).id)).toBe(true);
      for (const enemy of [3, 4, 5] as PlayerId[]) {
        expect(observation.entities.some(e => e.id === townCenterOf(state, enemy).id)).toBe(false);
      }
      const text = describeObservation(observation, state);
      expect(text).toContain(`allies: p${ally}`);
      expect(text).toContain('enemies: p3,p4,p5');
    }
    const third = observe(state, 3);
    expect(third.entities.some(e => e.id === townCenterOf(state, 4).id)).toBe(true);
    expect(third.entities.some(e => e.id === townCenterOf(state, 1).id)).toBe(false);
    expect(describeObservation(third, state)).toContain('allies: p4,p5');
    expect(describeObservation(third, state)).toContain('enemies: p1,p2');
  });

  it('starts deterministically from one seed', () => {
    const seats = armySeats();
    const first = createArmyGame(42, FALLBACK_RULES, seats);
    const second = createArmyGame(42, FALLBACK_RULES, seats);
    expect(canonicalSnapshot(second)).toBe(canonicalSnapshot(first));
    expect(checksumState(second)).toBe(checksumState(first));
    expect(checksumState(createArmyGame(7, FALLBACK_RULES, seats))).not.toBe(checksumState(first));
    expect(canonicalSnapshot(createArmyGame(42, FALLBACK_RULES, [...seats].reverse())))
      .toBe(canonicalSnapshot(first));
  });

  it('round-trips five armies through JSON and continues the same public commands identically', () => {
    const original = createArmyGame(42, FALLBACK_RULES, armySeats());
    for (const player of occupiedSeats(original)) {
      const villager = villagersOf(original, player)[0];
      expect(applyCommand(original, { kind: 'order', player, entityIds: [villager.id],
        target: { x: villager.position.x + 6, y: villager.position.y + 4 } }).ok).toBe(true);
      expect(applyCommand(original, { kind: 'train', player, buildingId: townCenterOf(original, player).id,
        unit: 'villager' }).ok).toBe(true);
    }
    for (let i = 0; i < 15; i++) stepGame(original);
    const restored: GameState = JSON.parse(JSON.stringify(original));
    assertSeatInvariant(restored);
    expect(synchronizationHash(restored)).toBe(synchronizationHash(original));
    expect(restored.armies).toEqual(original.armies);
    for (const player of occupiedSeats(original)) {
      const command = { kind: 'stop' as const, player, entityIds: [villagersOf(original, player)[0].id] };
      expect(validateCommandForState(restored, command)).toBe(true);
      expect(applyCommand(restored, command)).toEqual(applyCommand(original, command));
    }
    const trainingTicks = Math.ceil(FALLBACK_RULES.units.villager.trainSeconds * TICKS_PER_SECOND);
    for (let i = 0; i < trainingTicks; i++) {
      stepGame(original); stepGame(restored);
      if (i % 50 === 0) expect(synchronizationHash(restored)).toBe(synchronizationHash(original));
    }
    expect(JSON.parse(canonicalSnapshot(restored))).toEqual(JSON.parse(canonicalSnapshot(original)));
    for (const player of occupiedSeats(original)) {
      expect(observe(restored, player)).toEqual(observe(original, player));
      expect(villagersOf(restored, player)).toHaveLength(4);
    }
  });

  it('constructs genuinely sparse seat records without phantom entries', () => {
    const seats = armySeats().filter(s => s.id === 3 || s.id === 5).map(s => ({ ...s, team: s.id === 3 ? 1 : 2 }));
    const state = createArmyGame(42, FALLBACK_RULES, seats);
    assertSeatInvariant(state);
    expect(occupiedSeats(state)).toEqual([3, 5]);
    expect(Object.keys(state.players)).toEqual(['3', '5']);
    expect(Object.keys(state.visibility)).toEqual(['3', '5']);
    expect(Reflect.ownKeys(seatRecords([3, 5], id => id))).toEqual(['3', '5']);
    expect(() => seatRecords([3, 3], id => id)).toThrow('duplicate seat');
    expect(() => seatRecords([3], () => undefined)).toThrow('missing seat value');
    expect(() => seatRecords(new Array(2), id => id)).toThrow('invalid or duplicate seat');
    const absent = { kind: 'tribute-batch' as const, player: 3 as const, recipient: 1 as const, amounts: { food: 1 } };
    expect(validateCommandForState(state, absent)).toBe(false);
    expect(applyCommand(state, absent)).toEqual({ ok: false, reason: 'invalid tribute' });
    const market = addStartingEntity(state, 'market', 3, { x: 50, y: 50 }, state.rules.buildings.market);
    const tribute = { ...absent, recipient: 5 as const };
    const before = playerFor(state, 5).food;
    expect(validateCommandForState(state, tribute)).toBe(true);
    expect(applyCommand(state, tribute)).toEqual({ ok: true });
    expect(playerFor(state, 5).food).toBe(before + 1);
    expect(market.owner).toBe(3);
    assertSeatInvariant(state);
  });

  it('refuses malformed seat data fail-closed', () => {
    const civ = armySeats()[0].civ;
    expect(() => createArmyGame(42, FALLBACK_RULES, new Array(2))).toThrow('must be an object');
    expect(() => createArmyGame(42, FALLBACK_RULES, [armySeats()[0]])).toThrow(`occupies 2..${ARMY_SCENARIO_SEATS_MAX} seats`);
    expect(() => createArmyGame(42, FALLBACK_RULES, [{ id: 1, team: 9, civ }, { id: 2, team: 2, civ }]))
      .toThrow('invalid team');
    expect(() => createArmyGame(42, FALLBACK_RULES, [{ id: 1, team: 1, civ }, { id: 1, team: 2, civ }]))
      .toThrow('already taken');
    expect(() => createArmyGame(42, FALLBACK_RULES, [{ id: 1, team: 1, civ: 'huns' }, { id: 2, team: 2, civ }]))
      .toThrow('not loaded');
    expect(() => createArmyGame(42, FALLBACK_RULES, [{ id: 1, team: 1, civ }, { id: 2, team: 1, civ }]))
      .toThrow('at least two teams');
  });

  it('does not let extra fields override a checked starting owner, even from JavaScript', () => {
    const state = createGame(42);
    const position = { x: 5, y: 5 }, base = state.rules.units.villager;
    const before = canonicalSnapshot(state);
    expect(() => addStartingEntity(state, 'villager', 3, position, base)).toThrow('unknown player 3');
    expect(canonicalSnapshot(state)).toBe(before);
    Reflect.apply(addStartingEntity, undefined, [state, 'villager', 1, position, base, { owner: 3 }]);
    expect(state.entities.at(-1)).toMatchObject({ kind: 'villager', owner: 1 });
    expect(state.entities.some(e => e.owner === 3)).toBe(false);
    assertSeatInvariant(state);
  });

  it('refuses absent conversion, captured-rule, charge projectile and Wonder owners before mutation', () => {
    const state = createGame(42, siphonsReplayRules(), undefined, 'arabia', 'random-map', undefined, true);
    const unit = villagersOf(state, 1)[0], target = villagersOf(state, 2)[0];
    const forged = { ...unit, kind: 'fire-galley' as const, owner: 3 as const,
      convertedRules: state.rules.units['fire-galley'] };
    const building = { ...townCenterOf(state, 1), owner: 3 as const, convertedBuildingRules: state.rules.buildings['town-center'] };
    const before = canonicalSnapshot(state);
    expect(() => inheritConvertedUnit(state, unit, 3)).toThrow('unknown player 3');
    expect(() => unitRulesForEntity(state, forged)).toThrow('unknown player 3');
    expect(() => buildingRulesForEntity(state, building)).toThrow('unknown player 3');
    expect(() => releaseFireCharge(state, forged, target, target.position)).toThrow('unknown player 3');
    expect(forged.charge).toBeUndefined();
    expect(() => completeWonder(state, { ...building, kind: 'wonder' })).toThrow('unknown player 3');
    expect(canonicalSnapshot(state)).toBe(before);
    releaseFireCharge(state, { ...forged, owner: 1 }, target, target.position);
    expect(state.projectiles).toHaveLength(1);
    assertSeatInvariant(state);
    state.projectiles[0].owner = 3;
    expect(() => assertSeatInvariant(state)).toThrow('projectile.owner');
    state.projectiles[0].owner = 0;
    assertSeatInvariant(state);
  });

  it.each([14, 15, 16, 17, 18, 19, 20, 21] as const)('checks v%s replay seat references before accepting the command stream', version => {
    const start = { version, seed: 42, civilizations: { 1: 'open', 2: 'open' } };
    const state = createReplayGame(start);
    assertSeatInvariant(state);
    expect(state.attackMotionVersion).toBe(version >= 15 ? 1 : undefined);
    expect(state.movingSeparationVersion).toBe(version === 16 ? 1 : version >= 17 ? 2 : undefined);
    expect(state.boardingSeparationVersion).toBe(version >= 18 ? 1 : undefined);
    expect(state.meleeSpacingVersion).toBe(version >= 18 ? 1 : undefined);
    expect(state.orderQueueVersion).toBe(version >= 19 ? 1 : undefined);
    expect(state.controlFeelVersion).toBe(version >= 19 ? 1 : undefined);
    expect(state.solidResourceVersion).toBe(version >= 21 ? 3 : version === 20 ? 2 : version === 19 ? 1 : undefined);
    expect(() => createReplayGame({ ...start, commands: [
      { tick: 0, command: { kind: 'stop', player: 3, entityIds: [1] } },
    ] })).toThrow('Invalid seat reference: replay command');
    expect(() => createReplayGame({ ...start, commands: [
      { tick: 0, command: { kind: 'tribute', player: 1, recipient: 3, resource: 'food', amount: 1 } },
    ] })).toThrow('Invalid seat reference: replay command');
  });

  it('refuses inconsistent seat references on JSON continuation, including nested owners', () => {
    const valid = createArmyGame(42, FALLBACK_RULES, armySeats().filter(s => s.id !== 4));
    const json = JSON.stringify(valid);
    const corrupt = (edit: (state: GameState) => void, path: string) => {
      const restored: GameState = JSON.parse(json);
      edit(restored);
      expect(() => assertSeatInvariant(restored)).toThrow(`Invalid seat reference: ${path}`);
    };
    corrupt(s => { s.entities[0].owner = 4; }, 'entity.owner');
    corrupt(s => { s.entities[0].garrison = [{ ...s.entities[1], owner: 4 }]; }, 'entity.owner');
    corrupt(s => { s.entities[0].relics = [{ ...s.entities[1], owner: 4 }]; }, 'entity.owner');
    corrupt(s => { playerFor(s, 1).id = 4; }, 'players[1].id');
    corrupt(s => { s.players[4] = { ...playerFor(s, 1), id: 4 }; }, 'armies.seats');
    corrupt(s => { Reflect.deleteProperty(s.players, 5); }, 'armies.seats');
    corrupt(s => { s.visibility[4] = visibilityFor(s, 1); }, 'visibility');
    corrupt(s => { Reflect.deleteProperty(s.visibility, 5); }, 'visibility');
    corrupt(s => { Object.values(visibilityFor(s, 1).memory)[0].owner = 4; }, 'memory.owner');
    corrupt(s => { s.treasonUntil = { 4: 100 }; }, 'treasonUntil');
    corrupt(s => { s.armies!.seats[0].id = 4; }, 'armies.seats');
    corrupt(s => { s.armies!.seats[1].id = 1; }, 'armies.seats');
    corrupt(s => { s.armies!.seats[0].team = 0; }, 'armies.seats');
    corrupt(s => { s.winner = 4; }, 'winner');
    corrupt(s => { s.wonderCountdowns = [{ owner: 4, entityId: 1, finishTick: 50 }]; }, 'wonderCountdown.owner');
    corrupt(s => { Object.assign(s.players, { '01': playerFor(s, 1) }); }, 'players');
    corrupt(s => { delete s.armies; }, 'legacy players');
    assertSeatInvariant(valid);
    expect(() => assertSeatInvariant(valid, true)).toThrow('armies.seats');
    expect(JSON.stringify(valid)).toBe(json);
  });

  it('leaves legacy two-player games untouched without the opt-in', () => {
    const state = createGame(42);
    assertSeatInvariant(state);
    expect(Object.keys(state.players)).toEqual(['1', '2']);
    expect(Object.keys(state.visibility)).toEqual(['1', '2']);
    expect(state.armies).toBeUndefined();
    expect(canonicalSnapshot(createGame(42))).toBe(canonicalSnapshot(state));
    const villager = state.entities.find(e => e.kind === 'villager' && e.owner === 1)!;
    // The widened seat union admits the number; every public boundary refuses it.
    for (const player of [3, 4, 5] as const) {
      const before = canonicalSnapshot(state);
      const command = { kind: 'order' as const, player, entityIds: [villager.id], target: villager.position };
      expect(validateCommand(command)).toBe(false); // versioned wire schema stays two-player
      expect(validateCommandForState(state, command)).toBe(false);
      expect(applyCommand(state, command)).toEqual({ ok: false, reason: 'unknown player' });
      expect(() => observe(state, player)).toThrow(`unknown player ${player}`);
      expect(() => observedTerrain(state, player)).toThrow(`unknown player ${player}`);
      expect(() => calculateScore(state, player)).toThrow(`unknown player ${player}`);
      expect(() => rulesForPlayer(state, player)).toThrow(`unknown player ${player}`);
      expect(() => technologyRequirementsMet(state, player, {})).toThrow(`unknown player ${player}`);
      expect(() => maximumTribute(state, player, 'food')).toThrow(`unknown player ${player}`);
      expect(isTileVisible(state, player, villager.position.x, villager.position.y)).toBe(false);
      expect(isTileExplored(state, player, villager.position.x, villager.position.y)).toBe(false);
      expect(isEntityVisible(state, player, { ...villager, owner: player })).toBe(false);
      expect(() => [...contextTargets(state, player, true)]).toThrow(`unknown player ${player}`);
      expect(() => visibilityFor(state, player)).toThrow(`unknown player ${player}`);
      const exchange = { kind: 'exchange' as const, player, marketId: 1, side: 'buy' as const,
        resource: 'wood' as const, amount: 100 as const };
      expect(validateCommandForState(state, exchange)).toBe(false);
      expect(applyCommand(state, exchange)).toEqual({ ok: false, reason: 'unknown player' });
      expect(applyMarketCommand(state, exchange)).toEqual({ ok: false, reason: 'unknown player' });
      expect(applyMarketCommand(state, { kind: 'tribute', player, recipient: 1, resource: 'food', amount: 100 }).ok).toBe(false);
      expect(applyTreason(state, { kind: 'treason', player, castleId: 1 }).ok).toBe(false);
      const tribute = { kind: 'tribute' as const, player: 1 as const, recipient: player, resource: 'food' as const, amount: 100 };
      expect(validateCommandForState(state, tribute)).toBe(false);
      expect(applyCommand(state, tribute).ok).toBe(false);
      expect(applyMarketCommand(state, tribute)).toEqual({ ok: false, reason: 'invalid tribute' });
      const batch = { kind: 'tribute-batch' as const, player: 1 as const, recipient: player, amounts: { food: 1 } };
      expect(validateCommandForState(state, batch)).toBe(false);
      expect(applyMarketCommand(state, batch)).toEqual({ ok: false, reason: 'invalid tribute' });
      expect(applyCommand(state, batch)).toEqual({ ok: false, reason: 'invalid tribute' });
      expect(canonicalSnapshot(state)).toBe(before);
    }
    expect(hasSeat(Object.create({ 3: playerFor(state, 1) }), 3)).toBe(false);
    expect(() => seatValue({}, 3)).toThrow('unknown player 3');
    for (const player of [0, 6, -1, '1', null]) {
      expect(validateCommandForState(state, { kind: 'stop', player, entityIds: [villager.id] })).toBe(false);
    }
  });
});

describe('five-seat army boards on generated maps (#374 real boards)', () => {
  const maps = ['arabia', 'black-forest'] as const;
  const townCenters = (state: GameState) =>
    state.entities.filter(e => e.kind === 'town-center' && e.owner !== 0)
      .sort((a, b) => a.owner - b.owner);

  it('deals a 2v3 on Arabia and Black Forest v4 with opposing team arcs, resources and routes', () => {
    for (const map of maps) {
      const state = createArmyGame(42, FALLBACK_RULES, armySeats(), { map });
      assertSeatInvariant(state);
      expect(state.movingSeparationVersion).toBe(2);
      expect(state.boardingSeparationVersion).toBe(1);
      expect(state.meleeSpacingVersion).toBe(1);
      expect(state.width).toBe(200);
      expect(state.height).toBe(200);
      expect(state.terrain).toHaveLength(200 * 200);
      const centers = townCenters(state);
      expect(centers).toHaveLength(5);
      expect(new Set(centers.map(tc => `${tc.position.x},${tc.position.y}`)).size).toBe(5);
      for (const player of [1, 2, 3, 4, 5] as PlayerId[]) {
        expect(villagersOf(state, player)).toHaveLength(3);
      }
      // Team arcs: each team's starts lie on its own side of the axis that
      // joins the two team centroids -- allies together, enemies opposite.
      const positions = (owners: number[]) => owners
        .map(owner => centers.find(c => c.owner === owner)!.position);
      const centroid = (points: Point[]): Point => ({
        x: points.reduce((sum, p) => sum + p.x, 0) / points.length,
        y: points.reduce((sum, p) => sum + p.y, 0) / points.length,
      });
      const teamOne = centroid(positions([1, 2]));
      const teamTwo = centroid(positions([3, 4, 5]));
      const axis = { x: teamOne.x - teamTwo.x, y: teamOne.y - teamTwo.y };
      // Each team holds its own half-plane along the axis joining the team
      // centroids: for a two-seat team the centroid is the chord midpoint,
      // so the test measures from the map centre, not from the centroid.
      const middle = { x: state.width / 2, y: state.height / 2 };
      for (const p of positions([1, 2])) {
        expect((p.x - middle.x) * axis.x + (p.y - middle.y) * axis.y).toBeGreaterThan(0);
      }
      for (const p of positions([3, 4, 5])) {
        expect((p.x - middle.x) * axis.x + (p.y - middle.y) * axis.y).toBeLessThan(0);
      }
      // Every seat's measured opening: fair clearance, walkable routes, and
      // the starting resources the task names, present on the generated map.
      const quality = armyBoardQuality(state);
      expect(quality.error).toBeNull();
      expect(quality.minSeparation).toBeGreaterThanOrEqual(45);
      expect(quality.routes.every(route => route.exists && (route.steps ?? 0) > 0)).toBe(true);
      for (const seat of quality.seats) {
        expect(seat.kinds.berries.within20).toBeGreaterThanOrEqual(6);
        expect(seat.kinds.gold.within30).toBeGreaterThanOrEqual(7);
        expect(seat.kinds.stone.within30).toBeGreaterThanOrEqual(5);
        expect(seat.kinds.sheep.within20).toBeGreaterThanOrEqual(4);
        expect(seat.kinds.boar.within30).toBe(2);
        expect(seat.kinds.deer.within30).toBe(4);
        expect(seat.forestEdge ?? Infinity).toBeLessThanOrEqual(34);
      }
      // Resource fairness: every seat holds the same guaranteed opening the
      // script deals -- the first berries lump is one per seat
      // inside 20 tiles, so a seat whose counts differ has lost its share.
      expect(new Set(quality.seats.map(seat => seat.kinds.berries.within20))).toEqual(new Set([6]));

      // Exercise all five seats through the command and movement boundaries.
      const berries = state.entities.filter(e => e.node === 'berries');
      const workers = occupiedSeats(state).map(player => {
        const worker = villagersOf(state, player)[0];
        const start = { ...worker.position };
        const target = berries.reduce((a, b) => distance(start, a.position) < distance(start, b.position) ? a : b);
        expect(applyCommand(state, { kind: 'order', player, entityIds: [worker.id],
          target: target.position, targetId: target.id }).ok).toBe(true);
        return { worker, start, target };
      });
      for (let tick = 0; tick < TICKS_PER_SECOND; tick++) stepGame(state);
      for (const { worker, start, target } of workers) {
        expect(worker.order.kind).toBe('gather');
        expect(distance(worker.position, target.position)).toBeLessThan(distance(start, target.position));
      }
    }
  }, 120_000);

  it('is deterministic per seed and varies across seeds', () => {
    for (const map of maps) {
      const seats = armySeats();
      const first = createArmyGame(9, FALLBACK_RULES, seats, { map });
      expect(checksumState(createArmyGame(9, FALLBACK_RULES, seats, { map }))).toBe(checksumState(first));
      // The roster is sorted by seat id, so entry order cannot move a tree.
      expect(checksumState(createArmyGame(9, FALLBACK_RULES, [...seats].reverse(), { map })))
        .toBe(checksumState(first));
      expect(checksumState(createArmyGame(10, FALLBACK_RULES, seats, { map })))
        .not.toBe(checksumState(first));
    }
  }, 180_000);

  it('refuses unsupported army maps fail-closed and keeps the flat default and two-player boards unchanged', () => {
    for (const map of ['islands', 'painted-proof', 'made-up']) {
      expect(() => createArmyGame(42, FALLBACK_RULES, armySeats(), { map })).toThrow(/not dealt on/);
    }
    // The default army board stays the flat prototype, byte for byte.
    const flat = createArmyGame(42, FALLBACK_RULES, armySeats());
    expect(flat).not.toHaveProperty('mapgenVersion');
    expect(flat.width).toBe(120);
    expect(new Set(flat.terrain)).toEqual(new Set([0]));
    expect(checksumState(createArmyGame(42, FALLBACK_RULES, armySeats()))).toBe(checksumState(flat));
    // Two-player generation is untouched: the same seed deals the same
    // board twice, on both the grass and the forest map.
    const arabiaV1 = createGame(42, FALLBACK_RULES, undefined, 'arabia', 'random-map', undefined, undefined, 1);
    const arabia = createGame(42);
    const forest = createGame(42, FALLBACK_RULES, undefined, 'black-forest');
    expect(checksumState(arabia)).toBe(checksumState(createGame(42)));
    expect(checksumState(forest))
      .toBe(checksumState(createGame(42, FALLBACK_RULES, undefined, 'black-forest')));
    // Freeze the pre-fix terrain, elevation and object placements, independent
    // of unrelated changes to simulation version markers. The v5 hash covers
    // the memberNear floors (review #398/#399: starting sheep >= 6.5 and
    // primary gold >= 9.5 tiles from every TC).
    expect([flat, arabiaV1, arabia, forest].map(s => checksumText(JSON.stringify(layoutSnapshot(s).cells))))
      .toEqual(['473a5620', '35bfad37', '3106cceb', '6ec866b6']);
  });

  it('enforces sparse SeatMap typing with throwing playerFor/visibilityFor accessors (#382)', () => {
    const legacy = createGame(42);
    // Compile-time check: per-seat map entries are optional (PlayerState | undefined).
    const absentPlayer: GameState['players'][3] = undefined;
    const absentVis: GameState['visibility'][3] = undefined;
    expect(absentPlayer).toBeUndefined();
    expect(absentVis).toBeUndefined();
    expect(playerFor(legacy, 1).id).toBe(1);
    expect(playerFor(legacy, 2).id).toBe(2);
    expect(visibilityFor(legacy, 1).explored.length).toBe(legacy.width * legacy.height);
    expect(() => playerFor(legacy, 3)).toThrow('unknown player 3');
    expect(() => visibilityFor(legacy, 3)).toThrow('unknown player 3');
    expect(Object.keys(legacy.players)).toEqual(['1', '2']);
    expect(Object.keys(legacy.visibility)).toEqual(['1', '2']);

    const civ = FALLBACK_RULES.civilization.key;
    const sparse = createArmyGame(42, FALLBACK_RULES, [
      { id: 1, team: 1, civ }, { id: 3, team: 2, civ }, { id: 5, team: 2, civ },
    ]);
    expect(playerFor(sparse, 3).id).toBe(3);
    expect(visibilityFor(sparse, 5).explored.length).toBe(sparse.width * sparse.height);
    expect(() => playerFor(sparse, 2)).toThrow('unknown player 2');
    expect(() => visibilityFor(sparse, 4)).toThrow('unknown player 4');
  });

  it('deals sparse three-, four- and five-seat rosters without phantom seats (#382)', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const rosters: ArmySeatSetup[][] = [
      [{ id: 2, team: 1, civ }, { id: 4, team: 1, civ }, { id: 5, team: 2, civ }],
      [{ id: 1, team: 1, civ }, { id: 3, team: 2, civ }, { id: 4, team: 2, civ }, { id: 5, team: 2, civ }],
      ([1, 2, 3, 4, 5] as const).map(id => ({ id, team: id <= 2 ? 1 : 2, civ })),
    ];
    for (const seats of rosters) {
      const state = createArmyGame(42, FALLBACK_RULES, seats);
      assertSeatInvariant(state);
      const ids = seats.map(seat => String(seat.id));
      expect(occupiedSeats(state)).toEqual(seats.map(seat => seat.id));
      expect(Reflect.ownKeys(state.players)).toEqual(ids);
      expect(Reflect.ownKeys(state.visibility)).toEqual(ids);
      for (const seat of seats) {
        expect(playerFor(state, seat.id).id).toBe(seat.id);
        expect(visibilityFor(state, seat.id).explored).toHaveLength(state.width * state.height);
      }
      for (const absent of [1, 2, 3, 4, 5] as const) {
        if (ids.includes(String(absent))) continue;
        expect(() => playerFor(state, absent)).toThrow(`unknown player ${absent}`);
        expect(() => visibilityFor(state, absent)).toThrow(`unknown player ${absent}`);
      }
    }
  });
});
