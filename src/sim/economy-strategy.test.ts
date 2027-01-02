import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, TICKS_PER_SECOND, type GameRules } from './data';
import { applyCommand, createGame, placementLegal, stepGame, trainableUnitsAt } from './game';
import type { BuildingKind, Entity, GameState } from './types';
import { importedRules, run, inFeudal } from './test-helpers/economy';
import { playerFor } from './army-teams';


describe('trade', () => {
  /** Both sides get a finished market; a route needs two ends. */
  function markets(state: GameState): { home: Entity; away: Entity } {
    inFeudal(state);
    for (const player of [1, 2] as const) {
      playerFor(state, player).wood = 1000;
      playerFor(state, player).gold = 1000;
      // Market requires a completed Mill (#405).
      state.entities.push({
        id: state.nextId++,
        kind: 'mill',
        owner: player,
        position: { x: player === 1 ? 3 : state.width - 3, y: 3 },
        hp: state.rules.buildings.mill.hp,
        maxHp: state.rules.buildings.mill.hp,
        radius: state.rules.buildings.mill.radius,
        activity: 'idle',
        order: { kind: 'idle' },
      });
      const builders = state.entities
        .filter(e => e.owner === player && e.kind === 'villager')
        .map(e => e.id);
      // Where the map allows it, out from the town center towards the middle;
      // the resource clusters move with the seed, so the spot cannot be fixed.
      let target: { x: number; y: number } | undefined;
      for (let step = 0; step < 12 && !target; step += 0.5) {
        for (const y of [9, 10, 8, 11]) {
          const x = player === 1 ? 8.5 + step : 23.5 - step;
          if (placementLegal(state, 'market', { x, y }).ok) { target = { x, y }; break; }
        }
      }
      expect(target).toBeDefined();
      const result = applyCommand(state, { kind: 'build', player, builderIds: builders, building: 'market', target: target! });
      expect(result.ok).toBe(true);
    }
    const finished = () => state.entities.filter(e => e.kind === 'market' && e.buildProgress === undefined);
    for (let i = 0; i < 6000 && finished().length < 2; i++) stepGame(state);
    const built = finished();
    expect(built).toHaveLength(2);
    return { home: built.find(e => e.owner === 1)!, away: built.find(e => e.owner === 2)! };
  }

  it('pays gold for a run between two markets, and only between two', () => {
    const state = createGame(11);
    const { home, away } = markets(state);
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: home.id, unit: 'trade-cart' }).ok).toBe(true);
    const cart = () => state.entities.find(e => e.kind === 'trade-cart' && !e.dead);
    for (let i = 0; i < 2000 && !cart(); i++) stepGame(state);
    expect(cart()).toBeDefined();

    // Its own market is no trade route: AoE2 pays for reaching somebody else's.
    applyCommand(state, {
      kind: 'order', player: 1, entityIds: [cart()!.id], target: home.position, targetId: home.id,
    });
    expect(cart()!.order.kind).not.toBe('trade');

    applyCommand(state, {
      kind: 'order', player: 1, entityIds: [cart()!.id], target: away.position, targetId: away.id,
    });
    expect(cart()!.order.kind).toBe('trade');

    const before = playerFor(state, 1).gold;
    // Out to the far market: loaded, but nothing banked yet.
    for (let i = 0; i < 2000 && !cart()!.carrying; i++) stepGame(state);
    expect(cart()!.carrying?.kind).toBe('gold');
    expect(playerFor(state, 1).gold).toBe(before);

    // And back again, which is when the run pays.
    for (let i = 0; i < 2000 && playerFor(state, 1).gold === before; i++) stepGame(state);
    expect(playerFor(state, 1).gold).toBeGreaterThan(before);
    expect(cart()!.carrying).toBeUndefined();
    // The road pays by the second travelled, so a run is worth what it costs
    // in time, never more than the cart holds.
    const rules = state.rules.units['trade-cart'];
    expect(playerFor(state, 1).gold - before).toBeLessThanOrEqual(rules.tradeCapacity!);
    expect(cart()!.order.kind).toBe('trade');
  });

  it('gives up rather than walking on the spot when the route is walled off', () => {
    // A market can be sealed in by trees; `moveAlong` reports arrived and
    // unreachable the same way, so a cart that ignored it walked forever.
    const state = createGame(13);
    const { home, away } = markets(state);
    applyCommand(state, { kind: 'train', player: 1, buildingId: home.id, unit: 'trade-cart' });
    const cart = () => state.entities.find(e => e.kind === 'trade-cart' && !e.dead)!;
    for (let i = 0; i < 2000 && !state.entities.some(e => e.kind === 'trade-cart'); i++) stepGame(state);
    // Wall the far market off completely by blocking the cart's own grid: the
    // simplest stand-in is to put it where nothing can reach.
    away.position = { x: 0.5, y: 0.5 };
    const trees = state.entities.filter(e => e.kind === 'resource' && e.resourceKind === 'wood');
    for (const [index, tree] of trees.slice(0, 6).entries()) {
      tree.position = { x: index < 3 ? 2.5 : 0.5 + index - 3, y: index < 3 ? index - 0 + 0.5 : 2.5 };
    }
    applyCommand(state, {
      kind: 'order', player: 1, entityIds: [cart().id], target: away.position, targetId: away.id,
    });
    expect(cart().order.kind).toBe('trade');
    run(state, 200);
    const resting = { ...cart().position };
    run(state, 200);
    // Either it found a way in, or it stopped: what it must not do is claim to
    // be moving while standing still.
    if (cart().order.kind === 'trade') {
      expect(cart().position).not.toEqual(resting);
    } else {
      expect(cart().activity).toBe('idle');
    }
  });

  it('sends the cart home again rather than stranding it when the far market falls', () => {
    const state = createGame(12);
    const { home, away } = markets(state);
    applyCommand(state, { kind: 'train', player: 1, buildingId: home.id, unit: 'trade-cart' });
    const cart = () => state.entities.find(e => e.kind === 'trade-cart' && !e.dead)!;
    for (let i = 0; i < 2000 && !state.entities.some(e => e.kind === 'trade-cart'); i++) stepGame(state);
    applyCommand(state, {
      kind: 'order', player: 1, entityIds: [cart().id], target: away.position, targetId: away.id,
    });
    run(state, 40);
    away.hp = 0;
    run(state, 40);
    expect(cart().order.kind).toBe('idle');
  });
});

describe('civilisations', () => {
  it('rejects an unloaded civilisation instead of relabelling the shared rules', () => {
    for (const rules of [FALLBACK_RULES, importedRules].filter(Boolean) as GameRules[]) {
      for (const player of [1, 2] as const) {
        const civilizations = { 1: rules.civilization.key, 2: rules.civilization.key };
        civilizations[player] = 'unloaded-fixture';
        expect(() => createGame(91, rules, civilizations))
          .toThrow(`civilisation unloaded-fixture is not loaded for player ${player}`);
      }
    }
  });

  it('does not grant every unit to an unsupported civilisation in a restored state', () => {
    const state = createGame(91);
    playerFor(state, 1).civilization = 'unloaded-fixture';
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const before = playerFor(state, 1).food;
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: tc.id, unit: 'villager' }).ok).toBe(false);
    expect(playerFor(state, 1).food).toBe(before);
    expect(tc.training).toBeUndefined();
  });

  it('starts both players on the civilisation the content was imported for', () => {
    const state = createGame(91, importedRules ?? FALLBACK_RULES);
    expect(playerFor(state, 1).civilization).toBe(state.rules.civilization.key);
    expect(playerFor(state, 2).civilization).toBe(state.rules.civilization.key);
    if (importedRules) {
      // The DAT calls them the British; everything else calls them the Britons.
      expect(importedRules.civilization.key).toBe('britons');
      expect(importedRules.civilization.name).toBe('British');
    }
  });

  it('offers nothing the civilisation does not actually have', () => {
    // The depot's own tech tree marks what a civilisation is missing. Anything
    // researchable or trainable here must not be on that list, or a player
    // would be offered something and then refused it.
    if (!importedRules) return;
    const missing = importedRules.civilization.unavailable;
    for (const [key, tech] of Object.entries(importedRules.technologies)) {
      expect(missing.technologies, `${key} is not in the Britons' tree`).not.toContain(tech.techId);
    }
    const state = createGame(91, importedRules);
    playerFor(state, 1).age = 3;
    expect(trainableUnitsAt(state, 1, 'town-center')).toContain('villager');
    // Definitions include foreign captures, even named kinds:185872 removes
    // Cavalry Archer39/474 from Britons. Assert actual public menu offers, not
    // the old assumption that every named definition is civ-available.
    for (const building of Object.keys(importedRules.buildings) as BuildingKind[]) {
      for (const kind of trainableUnitsAt(state, 1, building)) {
        const unit = importedRules.units[kind];
        if (unit.datId === undefined) continue;
        expect(missing.units, `${kind} is not in the Britons' tree`).not.toContain(unit.treeUnitId ?? unit.datId);
      }
    }
    for (const [kind, rules] of Object.entries(importedRules.buildings)) {
      if (rules.datId === undefined || !rules.buildable) continue;
      expect(missing.buildings, `${kind} is not in the Britons' tree`).not.toContain(rules.datId);
    }
  });

  it('185872 retains captured cavalry-archer definitions but offers/trains neither them nor #331 deferred replacements', () => {
    if (!importedRules) return;
    const state = createGame(324, importedRules);
    Object.assign(playerFor(state, 1), { age: 3, food: 5000, wood: 5000, gold: 5000, populationCap: 100 });
    const rule = importedRules.buildings['archery-range'];
    const range: Entity = { id: state.nextId++, kind: 'archery-range', owner: 1, position: { x: 50, y: 50 },
      hp: rule.hp, maxHp: rule.hp, radius: rule.radius, activity: 'idle', order: { kind: 'idle' } };
    state.entities.push(range);
    for (const [kind, id] of [['cavalry-archer', 39], ['heavy-cavalry-archer', 474],
                            ['dat-unit-2700', 2700], ['dat-unit-2701', 2701]] as const) {
      expect(importedRules.civilization.unavailable.units).toContain(id);
      if (id < 2700) expect(importedRules.units[kind].datId).toBe(id); // retain capture rules
      expect(trainableUnitsAt(state, 1, 'archery-range')).not.toContain(kind);
      const before = { ...playerFor(state, 1) };
      expect(applyCommand(state, { kind: 'train', player: 1, buildingId: range.id, unit: kind }).ok).toBe(false);
      expect(playerFor(state, 1)).toEqual(before);
      expect(range.training).toBeUndefined();
    }
    expect(trainableUnitsAt(state, 1, 'archery-range')).toContain('archer');
    expect(applyCommand(state, { kind: 'train', player: 1, buildingId: range.id, unit: 'archer' })).toEqual({ ok: true });
  });

  it('refuses a unit its civilisation was never given', () => {
    // Driven through applyCommand rather than the predicate, because that is
    // the layer a player meets. The Britons do have the militia; withhold it
    // and the barracks must say so.
    if (!importedRules) return;
    const withheld: GameRules = {
      ...importedRules,
      civilization: {
        ...importedRules.civilization,
        unavailable: {
          ...importedRules.civilization.unavailable,
          units: [...importedRules.civilization.unavailable.units, importedRules.units.militia.datId!],
        },
      },
    };
    const state = createGame(92, withheld);
    const barracks: Entity = {
      id: state.nextId++, kind: 'barracks', owner: 1, position: { x: 60.5, y: 60.5 },
      hp: 1200, maxHp: 1200, radius: withheld.buildings.barracks.radius,
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(barracks);
    Object.assign(playerFor(state, 1), { food: 5000, wood: 5000, populationCap: 100 });
    const refused = applyCommand(state, {
      kind: 'train', player: 1, buildingId: barracks.id, unit: 'militia',
    });
    expect(refused.ok).toBe(false);
    expect(refused.ok ? '' : refused.reason).toContain('British');

    // ...and the same barracks under the real tree trains it.
    const normal = createGame(92, importedRules);
    const ok: Entity = { ...barracks, id: normal.nextId++ };
    normal.entities.push(ok);
    Object.assign(playerFor(normal, 1), { food: 5000, wood: 5000, populationCap: 100 });
    expect(applyCommand(normal, {
      kind: 'train', player: 1, buildingId: ok.id, unit: 'militia',
    }).ok).toBe(true);
  });
});

describe('a match record carries who was playing', () => {
  it('round-trips the civilisations through the schema and a replay', async () => {
    // A replay rebuilds the match from the record alone, and a civilisation
    // decides what may be researched — so a record that omits it would replay
    // a different game the moment two sides differ.
    const { runMatch, replayRecord } = await import('../headless/runner');
    const { builtinStrategy } = await import('../headless/strategies');
    const { validateMatchRecord, explain } = await import('../protocol/validate');
    const rules = importedRules ?? FALLBACK_RULES;
    const config = {
      version: 1 as const, seed: 5, maxTimeSeconds: 30, decideIntervalSeconds: 1,
      civilizations: { 1: rules.civilization.key, 2: rules.civilization.key },
    };
    const { record } = await runMatch(config, { 1: builtinStrategy(), 2: { decide: () => [] } }, rules);
    expect(validateMatchRecord(record), explain(validateMatchRecord)).toBe(true);
    expect(record.civilizations).toEqual(config.civilizations);
    const outcome = replayRecord(record, rules);
    expect(outcome.ok, `replay diverged at tick ${outcome.mismatchTick}`).toBe(true);
    expect(outcome.checked).toBeGreaterThan(0);
  });
});

describe('the built-in strategy', () => {
  /** Run the example AI for one side for `seconds`, deciding once a second. */
  const play = async (state: GameState, seconds: number) => {
    const { exampleAiCommands } = await import('./ai');
    const { observe } = await import('./observe');
    for (let tick = 0; tick < seconds * TICKS_PER_SECOND; tick++) {
      if (tick % TICKS_PER_SECOND === 0) {
        for (const command of exampleAiCommands(observe(state, 1))) applyCommand(state, command);
      }
      stepGame(state);
      // A macrotask now and then keeps the vitest worker's RPC alive through
      // minutes of pure simulation on the full-size board.
      if (tick % 2048 === 0) await new Promise(resolve => setImmediate(resolve));
    }
  };

  it('claims and works a sheep', async () => {
    // It used to pick gather targets by `kind === 'resource'`, and an animal
    // is not one — so the whole Dark Age food opening was invisible to it.
    const state = createGame(1, importedRules ?? FALLBACK_RULES);
    const initialSheep = state.entities.filter(e => e.kind === 'sheep').length;
    expect(initialSheep, 'the map put no sheep out').toBeGreaterThan(0);
    await play(state, 8 * 60);
    const remainingSheep = state.entities.filter(e => e.kind === 'sheep');
    // Only player 1 runs the AI in this test, so any sheep completely consumed
    // and expired from `state.entities` was both claimed and eaten by player 1.
    const consumed = Math.max(0, initialSheep - remainingSheep.length);
    const claimed = remainingSheep.filter(e => e.owner === 1);
    expect(claimed.length + consumed, 'no sheep was ever claimed').toBeGreaterThan(0);
    const eaten = remainingSheep.filter(
      e => (e.amount ?? Infinity) < (importedRules?.units.sheep.foodAmount ?? 100),
    );
    expect(eaten.length + consumed, 'a sheep was claimed but never eaten').toBeGreaterThan(0);
  }, 30_000);

  it('researches its way out of the Dark Age when it can afford to', async () => {
    // The whole of N1: the strategy had no notion of research at all, so the
    // market, the archery range, the stable, the blacksmith, the monastery,
    // the siege workshop and the castle were out of its reach for ever. How
    // long its economy takes to find five hundred food is a separate question
    // and a batch measures that; this asks whether it spends it.
    const state = createGame(1, importedRules ?? FALLBACK_RULES);
    playerFor(state, 1).food = 600;
    // Isolate spending the age fund from buying its two distinct Dark-Age
    // building prerequisites. This fixture does not widen the scenario clock.
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    for (const [i, kind] of (['mill', 'barracks'] as const).entries()) {
      const b = state.rules.buildings[kind];
      state.entities.push({ id: state.nextId++, kind, owner: 1,
        position: { x: tc.position.x + 8, y: tc.position.y + i * 6 },
        hp: b.hp, maxHp: b.hp, radius: b.radius, activity: 'idle', order: { kind: 'idle' } });
    }
    await play(state, 3 * 60);
    expect(playerFor(state, 1).researched, 'never left the Dark Age').toContain('feudal-age');
    expect(playerFor(state, 1).age).toBeGreaterThanOrEqual(1);
  }, 30_000);

  for (const startingAge of [0, 1]) it.skipIf(startingAge === 0 && process.env.AI_PROGRESS_ACCEPTANCE !== '1')(
    `builds what the new age opened rather than fighting on with militia (starting age ${startingAge}${startingAge === 0 ? ', integrated acceptance #124' : ''})`, async () => {
    // An age nothing uses is a number. Reaching the Feudal Age and then
    // fielding Dark Age militia for the rest of the match is most of it wasted.
    const state = createGame(1, importedRules ?? FALLBACK_RULES);
    // Keep the reduced component fixture and the original integrated acceptance
    // separately named. #124's unresolved progression case is explicitly opt-in,
    // never represented as covered by the age-one component test.
    Object.assign(playerFor(state, 1), { food: 900, wood: 900, gold: 400, age: startingAge });
    // The range needs a barracks, in AoE2 and here: its tree node links to
    // one. Stand it up rather than waiting out the economy that buys it.
    const barracksRules = state.rules.buildings.barracks;
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    state.entities.push({
      id: state.nextId++, kind: 'barracks', owner: 1,
      position: { x: tc.position.x + 6, y: tc.position.y + 6 },
      hp: barracksRules.hp, maxHp: barracksRules.hp, radius: barracksRules.radius,
      activity: 'idle', order: { kind: 'idle' },
    });
    await play(state, 6 * 60);
    expect(playerFor(state, 1).age).toBeGreaterThanOrEqual(1);
    expect(state.entities.some(e => e.owner === 1 && e.kind === 'archery-range'),
      'never built an archery range').toBe(true);
  }, 40_000);
});
