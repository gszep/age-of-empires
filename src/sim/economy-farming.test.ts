import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES } from './data';
import { checksumState } from './checksum';
import { applyCommand, createGame, farmFoodAmountFor, rulesForPlayer, stepGame } from './game';
import type { Entity, GameState } from './types';
import { importedRules, run, villagerOf, freeSpot } from './test-helpers/economy';
import { trySoloLaunch } from '../launch-game';


describe('the mill technologies', () => {
  // Issue #23. Horse Collar and Heavy Plow were recorded as reaching nothing,
  // because the importer only read effect commands that change a *unit*
  // attribute. Both are really made of effect command type 1, the resource
  // modifier, which changes a player attribute: how much food a farm is built
  // with. The DAT keeps that as resource 36 and civ 1 starts it at 175 --
  // exactly the number the open fallback had hand-written.
  it.skipIf(!importedRules)('reads the farm\'s food out of the DAT rather than a constant', () => {
    expect(importedRules!.buildings.farm.farmAmount).toBe(175);
  });

  it.skipIf(!importedRules)('is researched at the mill, in the DAT\'s own order', () => {
    const collar = importedRules!.technologies['horse-collar'];
    const plow = importedRules!.technologies['heavy-plow'];
    expect(collar.researchedAt).toBe('mill');
    expect(plow.researchedAt).toBe('mill');
    expect(collar.cost).toMatchObject({ food: 75, wood: 75 });
    expect(plow.cost).toMatchObject({ food: 125, wood: 125 });
    // The DAT's own chain: the plough needs the collar, and the Castle Age.
    expect(plow.requires).toContain('horse-collar');
    expect(collar.requiresAge).toBe(1);
    expect(plow.requiresAge).toBe(2);
    // And each says what it could not deliver rather than looking whole: the
    // +1 carry Heavy Plow gives the farmer villagers (DAT units 214 and 259)
    // has no farmer variant here to land on.
    expect(plow.unmodelled).toContain('attribute 14 on unit 214');
  });

  it.skipIf(!importedRules)('adds the DAT\'s food to every farm sown after it', () => {
    const state = createGame(88, importedRules);
    expect(farmFoodAmountFor(state, 1)).toBe(175);
    state.players[1].researched.push('horse-collar');
    expect(farmFoodAmountFor(state, 1)).toBe(250);
    state.players[1].researched.push('heavy-plow');
    expect(farmFoodAmountFor(state, 1)).toBe(375);
    // The other player has researched nothing and gets nothing.
    expect(farmFoodAmountFor(state, 2)).toBe(175);
  });

  it.skipIf(!importedRules)('sows a richer farm once the mill has paid for it', () => {
    const state = createGame(89, importedRules);
    const villager = villagerOf(state);
    state.players[1].wood = 500;
    state.players[1].researched.push('horse-collar');
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'farm',
      target: freeSpot(state, 'farm', villager.position),
    })).toEqual({ ok: true });
    const farm = state.entities.find(e => e.kind === 'farm')!;
    for (let i = 0; i < 4000 && farm.buildProgress !== undefined; i++) stepGame(state);
    expect(farm.buildProgress).toBeUndefined();
    expect(farm.amount).toBe(250);
  });

  it.skipIf(!importedRules)('replays identically across the research', () => {
    const play = () => {
      const state = createGame(90, importedRules);
      state.players[1].researched.push('horse-collar');
      for (let i = 0; i < 400; i++) stepGame(state);
      return checksumState(state);
    };
    expect(play()).toBe(play());
  });
});

describe('sowing a fallow farm again', () => {
  // Issue #24. AoE2's own words for a farm are that it "goes fallow and must
  // be rebuilt", and the DAT gives it exactly one build location -- the
  // villager. Re-sowing at the mill is the engine's convenience rather than
  // anything in the data, so it is offered as an option and is off until it is
  // asked for. What it removes is the clicking, not the sixty wood.
  const millFor = (state: GameState): Entity => {
    const villager = villagerOf(state);
    state.players[1].wood = 1000;
    const at = freeSpot(state, 'mill', villager.position);
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'mill', target: at,
    })).toEqual({ ok: true });
    const mill = state.entities.find(e => e.kind === 'mill')!;
    mill.buildProgress = undefined;
    return mill;
  };

  /** A finished farm with one unit of food left, and its villager on it. */
  const nearlySpentFarm = (state: GameState): { farm: Entity; villager: Entity } => {
    const villager = villagerOf(state);
    state.players[1].wood = 1000;
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'farm',
      target: freeSpot(state, 'farm', villager.position),
    })).toEqual({ ok: true });
    const farm = state.entities.find(e => e.kind === 'farm')!;
    for (let i = 0; i < 4000 && farm.buildProgress !== undefined; i++) stepGame(state);
    expect(farm.buildProgress).toBeUndefined();
    farm.amount = 1;
    applyCommand(state, {
      kind: 'order', player: 1, entityIds: [villager.id], target: farm.position, targetId: farm.id,
    });
    return { farm, villager };
  };

  it('is off until a mill is asked for it', () => {
    const state = createGame(92);
    const mill = millFor(state);
    expect(state.players[1].autoReseedFarms).toBeFalsy();
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: mill.id, enabled: true }))
      .toEqual({ ok: true });
    expect(state.players[1].autoReseedFarms).toBe(true);
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: mill.id, enabled: false }))
      .toEqual({ ok: true });
    expect(state.players[1].autoReseedFarms).toBe(false);
    // Only at a mill, and only at one of your own.
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: tc.id, enabled: true }).ok)
      .toBe(false);
    expect(applyCommand(state, { kind: 'reseed', player: 2, buildingId: mill.id, enabled: true }).ok)
      .toBe(false);
  });

  it('leaves a worked-out farm alone while the option is off', () => {
    const state = createGame(93);
    const { farm, villager } = nearlySpentFarm(state);
    const where = { ...farm.position };
    for (let i = 0; i < 600 && !farm.dead; i++) stepGame(state);
    expect(farm.dead).toBe(true);
    run(state, 40);
    const sown = state.entities.find(
      e => e.kind === 'farm' && !e.dead && Math.abs(e.position.x - where.x) < 0.01);
    expect(sown).toBeUndefined();
    expect(villager.order.kind).not.toBe('build');
  });

  it('sows it again where it stood, and pays for it', () => {
    const state = createGame(93);
    const mill = millFor(state);
    applyCommand(state, { kind: 'reseed', player: 1, buildingId: mill.id, enabled: true });
    const { farm, villager } = nearlySpentFarm(state);
    const where = { ...farm.position };
    const wood = state.players[1].wood;
    for (let i = 0; i < 600 && !farm.dead; i++) stepGame(state);
    expect(farm.dead).toBe(true);
    run(state, 5);
    const sown = state.entities.find(
      e => e.kind === 'farm' && !e.dead && Math.abs(e.position.x - where.x) < 0.01);
    expect(sown, 'a new farm where the old one stood').toBeDefined();
    expect(state.players[1].wood).toBe(wood - FALLBACK_RULES.buildings.farm.cost.wood);
    // And the villager who emptied it is the one putting it back.
    expect(villager.order).toEqual({ kind: 'build', targetId: sown!.id });
  });

  it('does not sow one it cannot pay for', () => {
    const state = createGame(93);
    const mill = millFor(state);
    applyCommand(state, { kind: 'reseed', player: 1, buildingId: mill.id, enabled: true });
    const { farm } = nearlySpentFarm(state);
    const where = { ...farm.position };
    state.players[1].wood = FALLBACK_RULES.buildings.farm.cost.wood - 1;
    for (let i = 0; i < 600 && !farm.dead; i++) stepGame(state);
    run(state, 40);
    expect(state.entities.some(
      e => e.kind === 'farm' && !e.dead && Math.abs(e.position.x - where.x) < 0.01)).toBe(false);
    expect(state.players[1].wood).toBe(FALLBACK_RULES.buildings.farm.cost.wood - 1);
  });

  it('replays identically with the option on', () => {
    const play = () => {
      const state = createGame(94);
      const mill = millFor(state);
      applyCommand(state, { kind: 'reseed', player: 1, buildingId: mill.id, enabled: true });
      nearlySpentFarm(state);
      run(state, 800);
      return checksumState(state);
    };
    expect(play()).toBe(play());
  });

  /** A finished settlement, usable for Inca reseed. */
  const settlementFor = (state: GameState): Entity => {
    const villager = villagerOf(state);
    state.players[1].wood = 1000;
    const at = freeSpot(state, 'settlement', villager.position);
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'settlement', target: at,
    })).toEqual({ ok: true });
    const settlement = state.entities.find(e => e.kind === 'settlement')!;
    settlement.buildProgress = undefined;
    return settlement;
  };

  it.skipIf(!importedRules)('an Inca Settlement toggles farm reseeding', () => {
    const state = createGame(95, importedRules, { 1: 'incas', 2: 'britons' });
    const settlement = settlementFor(state);
    expect(rulesForPlayer(state, 1).buildings.mill.buildable).toBe(false);
    expect(state.players[1].autoReseedFarms).toBeFalsy();
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: settlement.id, enabled: true }))
      .toEqual({ ok: true });
    expect(state.players[1].autoReseedFarms).toBe(true);
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: settlement.id, enabled: false }))
      .toEqual({ ok: true });
    expect(state.players[1].autoReseedFarms).toBe(false);
    // Other building kinds and another player's venue are rejected.
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: tc.id, enabled: true }).ok)
      .toBe(false);
    expect(applyCommand(state, { kind: 'reseed', player: 2, buildingId: settlement.id, enabled: true }).ok)
      .toBe(false);
    // Under-construction settlement is rejected.
    state.players[1].wood = 1000;
    const villager = villagerOf(state);
    const at = freeSpot(state, 'settlement', villager.position);
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'settlement', target: at,
    })).toEqual({ ok: true });
    const unfinished = state.entities.find(e => e.kind === 'settlement' && e.id !== settlement.id)!;
    expect(unfinished.buildProgress).not.toBeUndefined();
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: unfinished.id, enabled: true }).ok)
      .toBe(false);
    settlement.dead = true;
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: settlement.id, enabled: true }).ok)
      .toBe(false);
    expect(state.players[1].autoReseedFarms).toBe(false);
    expect(state.players[2].autoReseedFarms).toBeFalsy();
  });

  it.skipIf(!importedRules)('a fallow farm is re-sown after reseeding is enabled at a Settlement', () => {
    const state = createGame(96, importedRules, { 1: 'incas', 2: 'britons' });
    const settlement = settlementFor(state);
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: settlement.id, enabled: true }))
      .toEqual({ ok: true });
    const { farm, villager } = nearlySpentFarm(state);
    const where = { ...farm.position };
    const wood = state.players[1].wood;
    for (let i = 0; i < 600 && !farm.dead; i++) stepGame(state);
    expect(farm.dead).toBe(true);
    run(state, 5);
    const sown = state.entities.find(
      e => e.kind === 'farm' && e.owner === 1 && !e.dead
        && Math.hypot(e.position.x - where.x, e.position.y - where.y) < 0.01);
    expect(sown, 'a new farm where the old one stood').toBeDefined();
    expect(state.players[1].wood).toBe(wood - rulesForPlayer(state, 1).buildings.farm.cost.wood);
    expect(villager.order).toEqual({ kind: 'build', targetId: sown!.id });
  });
});

describe('farms', () => {
  it('become a food source when finished and vanish once worked out', () => {
    const state = createGame();
    const villager = villagerOf(state);
    state.players[1].wood = 500;
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'farm', target: freeSpot(state, 'farm', villager.position),
    })).toEqual({ ok: true });
    const farm = state.entities.find(e => e.kind === 'farm')!;
    expect(farm.buildProgress).toBeDefined();
    // Stop the moment it completes: the builder switches straight to farming
    // it, so waiting longer would already have eaten into the store.
    for (let i = 0; i < 4000 && farm.buildProgress !== undefined; i++) stepGame(state);
    expect(farm.buildProgress).toBeUndefined();
    expect(farm.resourceKind).toBe('food');
    expect(farm.amount).toBe(FALLBACK_RULES.buildings.farm.farmAmount);

    // Drain it: the farm is consumed rather than lingering at zero.
    farm.amount = 2;
    applyCommand(state, {
      kind: 'order', player: 1, entityIds: [villager.id], target: farm.position, targetId: farm.id,
    });
    run(state, 2000);
    expect(farm.dead).toBe(true);
  });

  it('distinguishes harvest depletion (hp > 0, amount 0) from delete/combat destruction and unblocks replacement', () => {
    const state = createGame(393);
    const villager = villagerOf(state);
    state.players[1].wood = 500;
    const spot = freeSpot(state, 'farm', villager.position);
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'farm', target: spot,
    })).toEqual({ ok: true });
    const farm = state.entities.find(e => e.kind === 'farm')!;
    for (let i = 0; i < 4000 && farm.buildProgress !== undefined; i++) stepGame(state);
    farm.amount = 1;
    applyCommand(state, {
      kind: 'order', player: 1, entityIds: [villager.id], target: farm.position, targetId: farm.id,
    });
    for (let i = 0; i < 400 && !farm.dead; i++) stepGame(state);
    expect(farm.dead).toBe(true);
    expect(farm.hp).toBeGreaterThan(0);
    expect(farm.amount).toBe(0);
    expect(farm.buildProgress).toBeUndefined();

    // JSON round-trip preserves depletion metadata and deterministic checksum.
    const restored: GameState = { ...JSON.parse(JSON.stringify({ ...state, rules: undefined })), rules: state.rules };
    expect(checksumState(restored)).toBe(checksumState(state));

    // A second farm built right on the depleted spot is immediately legal even during the corpse window.
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'farm', target: spot,
    })).toEqual({ ok: true });
    const replacement = state.entities.find(e => e.kind === 'farm' && !e.dead)!;
    // Deleting the replacement sets hp to 0, clearly distinct from harvest depletion.
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: [replacement.id] })).toEqual({ ok: true });
    expect(replacement.dead).toBe(true);
    expect(replacement.hp).toBe(0);
  });
});

describe('fresh solo human match default auto-reseeding (#394)', () => {
  const soloState = (seed: number): GameState => {
    const launched = trySoloLaunch({ map: 'arabia', seed }, FALLBACK_RULES, message => {
      throw new Error(`unexpected launch error: ${message}`);
    })!;
    expect(launched.state.players[1].autoReseedFarms).toBe(true);
    expect(launched.state.players[2].autoReseedFarms).toBeUndefined();
    return launched.state;
  };

  const buildCompleteFarm = (state: GameState, villager: Entity, around = villager.position): Entity => {
    const woodBefore = state.players[1].wood;
    const price = rulesForPlayer(state, 1).buildings.farm.cost.wood;
    if (state.players[1].wood < price) state.players[1].wood = price;
    const target = freeSpot(state, 'farm', around);
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'farm', target,
    })).toEqual({ ok: true });
    const farm = state.entities.filter(e => e.kind === 'farm' && e.owner === 1 && !e.dead).at(-1)!;
    for (let i = 0; i < 4000 && farm.buildProgress !== undefined; i++) stepGame(state);
    expect(farm.buildProgress).toBeUndefined();
    state.players[1].wood = woodBefore;
    return farm;
  };

  const buildCompleteMill = (state: GameState, villager: Entity): Entity => {
    const woodBefore = state.players[1].wood;
    state.players[1].wood = Math.max(woodBefore, 500);
    const target = freeSpot(state, 'mill', villager.position);
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [villager.id], building: 'mill', target,
    })).toEqual({ ok: true });
    const mill = state.entities.find(e => e.kind === 'mill' && e.owner === 1 && !e.dead)!;
    mill.buildProgress = undefined;
    state.players[1].wood = woodBefore;
    return mill;
  };

  it('reseeds once and pays exact wood on depletion without toggling at a mill', () => {
    const state = soloState(394);
    const price = rulesForPlayer(state, 1).buildings.farm.cost.wood;
    const villager = villagerOf(state);
    const farm = buildCompleteFarm(state, villager);
    const where = { ...farm.position };
    farm.amount = 1;
    state.players[1].wood = price;
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [villager.id], target: farm.position, targetId: farm.id,
    })).toEqual({ ok: true });
    for (let i = 0; i < 600 && !farm.dead; i++) stepGame(state);
    expect(farm.dead).toBe(true);
    run(state, 5);
    const sown = state.entities.filter(
      e => e.kind === 'farm' && e.owner === 1 && !e.dead
        && Math.hypot(e.position.x - where.x, e.position.y - where.y) < 0.01);
    expect(sown).toHaveLength(1);
    expect(state.players[1].wood).toBe(0);
    expect(villager.order).toEqual({ kind: 'build', targetId: sown[0].id });
  });

  it('does not reseed or spend wood when one short of the farm wood price', () => {
    const state = soloState(395);
    const price = rulesForPlayer(state, 1).buildings.farm.cost.wood;
    const villager = villagerOf(state);
    const farm = buildCompleteFarm(state, villager);
    const where = { ...farm.position };
    farm.amount = 1;
    state.players[1].wood = price - 1;
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [villager.id], target: farm.position, targetId: farm.id,
    })).toEqual({ ok: true });
    for (let i = 0; i < 600 && !farm.dead; i++) stepGame(state);
    expect(farm.dead).toBe(true);
    run(state, 40);
    expect(state.entities.some(
      e => e.kind === 'farm' && e.owner === 1 && !e.dead
        && Math.hypot(e.position.x - where.x, e.position.y - where.y) < 0.01)).toBe(false);
    expect(state.players[1].wood).toBe(price - 1);
  });

  it('reseeds only one of two simultaneously depleting plots when wood covers one', () => {
    const state = soloState(396);
    const price = rulesForPlayer(state, 1).buildings.farm.cost.wood;
    const [v1, v2] = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    const farm1 = buildCompleteFarm(state, v1);
    const farm2 = buildCompleteFarm(state, v2, farm1.position);
    expect(farm1.id).not.toBe(farm2.id);
    // Stage both farmers directly on their respective plots with identical tiny
    // remaining food so both plots deplete on the exact same tick.
    farm1.amount = 0.01;
    farm2.amount = 0.01;
    v1.position = { ...farm1.position };
    v2.position = { ...farm2.position };
    v1.carrying = undefined;
    v2.carrying = undefined;
    state.players[1].wood = price;
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v1.id], target: farm1.position, targetId: farm1.id,
    })).toEqual({ ok: true });
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v2.id], target: farm2.position, targetId: farm2.id,
    })).toEqual({ ok: true });
    let tick1 = -1, tick2 = -1;
    for (let i = 0; i < 60 && (tick1 < 0 || tick2 < 0); i++) {
      stepGame(state);
      if (tick1 < 0 && farm1.dead) tick1 = state.tick;
      if (tick2 < 0 && farm2.dead) tick2 = state.tick;
    }
    expect(tick1).toBeGreaterThan(0);
    expect(tick2).toBe(tick1);
    run(state, 10);
    const replacementFarms = state.entities.filter(
      e => e.kind === 'farm' && e.owner === 1 && !e.dead && e.id !== farm1.id && e.id !== farm2.id);
    expect(replacementFarms).toHaveLength(1);
    expect(state.players[1].wood).toBe(0);
    const builders = [v1, v2].filter(v => v.order.kind === 'build' && v.order.targetId === replacementFarms[0].id);
    expect(builders).toHaveLength(1);
  });

  it('honors explicit toggle off (never charged) and re-enables on toggle back on', () => {
    const state = soloState(397);
    const price = rulesForPlayer(state, 1).buildings.farm.cost.wood;
    const [v1, v2] = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    const mill = buildCompleteMill(state, v2);
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: mill.id, enabled: false }))
      .toEqual({ ok: true });
    expect(state.players[1].autoReseedFarms).toBe(false);

    const farm1 = buildCompleteFarm(state, v1);
    const where1 = { ...farm1.position };
    farm1.amount = 1;
    state.players[1].wood = price * 4;
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v1.id], target: farm1.position, targetId: farm1.id,
    })).toEqual({ ok: true });
    for (let i = 0; i < 600 && !farm1.dead; i++) stepGame(state);
    expect(farm1.dead).toBe(true);
    run(state, 20);
    expect(state.entities.some(
      e => e.kind === 'farm' && e.owner === 1 && !e.dead
        && Math.hypot(e.position.x - where1.x, e.position.y - where1.y) < 0.01)).toBe(false);
    expect(state.players[1].wood).toBe(price * 4);

    // Toggle back ON: next depleting farm reseeds and pays once.
    expect(applyCommand(state, { kind: 'reseed', player: 1, buildingId: mill.id, enabled: true }))
      .toEqual({ ok: true });
    expect(state.players[1].autoReseedFarms).toBe(true);
    const farm2 = buildCompleteFarm(state, v1);
    const where2 = { ...farm2.position };
    farm2.amount = 1;
    state.players[1].wood = price * 4;
    expect(applyCommand(state, {
      kind: 'order', player: 1, entityIds: [v1.id], target: farm2.position, targetId: farm2.id,
    })).toEqual({ ok: true });
    for (let i = 0; i < 600 && !farm2.dead; i++) stepGame(state);
    expect(farm2.dead).toBe(true);
    run(state, 5);
    const sown = state.entities.filter(
      e => e.kind === 'farm' && e.owner === 1 && !e.dead
        && Math.hypot(e.position.x - where2.x, e.position.y - where2.y) < 0.01);
    expect(sown).toHaveLength(1);
    expect(state.players[1].wood).toBe(price * 3);
    expect(v1.order).toEqual({ kind: 'build', targetId: sown[0].id });
  });
});
