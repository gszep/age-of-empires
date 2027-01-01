import { describe, expect, it } from 'vitest';
import { exampleAiCommands } from './ai';
import { observedBuildingSites } from './ai-placement';
import { addNode, applyCommand, createGame, placementLegal, stepGame } from './game';
import { observe } from './observe';
import { FALLBACK_RULES } from './data';
import type { BuildingKind, Entity, GameState, PlayerId } from './types';
import { playerFor, visibilityFor } from './army-teams';

function rulesWithWishTechs() {
  const rules = structuredClone(FALLBACK_RULES);
  rules.technologies.fletching ??= {
    techId: 199, name: 'Fletching', button: 0,
    cost: { food: 100, wood: 0, gold: 50, stone: 0 },
    researchSeconds: 30, researchedAt: 'blacksmith', requiresAge: 1, effects: [],
  };
  rules.technologies.crossbowman ??= {
    techId: 100, name: 'Crossbowman', button: 6,
    cost: { food: 175, wood: 0, gold: 100, stone: 0 },
    researchSeconds: 35, researchedAt: 'archery-range', requiresAge: 2,
    upgrades: [{ from: 'archer', to: 'crossbowman' }], effects: [],
  };
  return rules;
}

function flatFixture(seed = 367, player: PlayerId = 1) {
  const state = createGame(seed, rulesWithWishTechs());
  state.entities = state.entities.filter(e => e.owner !== 0);
  state.terrain.fill(0);
  state.elevation.fill(0);
  visibilityFor(state, player).visible.fill(1);
  visibilityFor(state, player).explored.fill(1);
  visibilityFor(state, player).memory = {};
  const tc = state.entities.find(e => e.owner === player && e.kind === 'town-center')!;
  const placeBuilding = (kind: BuildingKind, x: number, y: number, extra: Partial<Entity> = {}) => {
    const rule = state.rules.buildings[kind];
    const entity: Entity = {
      id: state.nextId++,
      kind,
      owner: player,
      position: { x, y },
      hp: rule.hp,
      maxHp: rule.hp,
      radius: rule.radius,
      activity: 'idle',
      order: { kind: 'idle' },
      ...extra,
    };
    state.entities.push(entity);
    return entity;
  };
  return { state, tc, placeBuilding };
}

describe('#367: WISH_LIST research age eligibility', () => {
  it('does not request Crossbowman in Feudal Age, still picks legal Feudal tech, and upgrades once Castle Age', () => {
    const { state, tc, placeBuilding } = flatFixture(367, 1);
    placeBuilding('lumber-camp', tc.position.x + 12, tc.position.y);
    placeBuilding('barracks', tc.position.x + 1, tc.position.y + 5);
    placeBuilding('archery-range', tc.position.x + 4, tc.position.y + 6);
    placeBuilding('blacksmith', tc.position.x - 5, tc.position.y + 6);
    placeBuilding('blacksmith', tc.position.x - 5, tc.position.y + 6);
    Object.assign(playerFor(state, 1), {
      age: 1,
      food: 400,
      wood: 300,
      gold: 300,
      populationCap: 50,
      researched: ['feudal-age', 'loom', 'man-at-arms', 'forging', 'padded-archer-armor', 'scale-mail-armor'],
    });

    // Legal Feudal alternative (fletching) is chosen while Crossbowman is skipped.
    const withAlt = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    const altResearch = withAlt.find(c => c.kind === 'research');
    expect(altResearch).toMatchObject({ kind: 'research', tech: 'fletching' });
    expect(applyCommand(structuredClone(state), altResearch!).ok).toBe(true);

    // Once all Feudal techs are done, Crossbowman must NOT be requested repeatedly in Feudal.
    playerFor(state, 1).researched.push('fletching');
    for (let step = 0; step < 5; step++) {
      state.tick = step * 60;
      const cmds = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
      expect(cmds.some(c => c.kind === 'research' && c.tech === 'crossbowman')).toBe(false);
    }

    // Once Castle Age is reached, Crossbowman is immediately requested and legal.
    playerFor(state, 1).age = 2;
    playerFor(state, 1).researched.push('castle-age');
    const castleCmds = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    const xbow = castleCmds.find(c => c.kind === 'research' && c.tech === 'crossbowman');
    expect(xbow).toBeDefined();
    expect(applyCommand(structuredClone(state), xbow!).ok).toBe(true);
  });
});

describe('#368: Barracks placement fallback when nominal five sites are blocked', () => {
  const BARRACKS_OFFSETS = [[1, 5], [-2, 5], [4, 4], [1, -6], [-5, -4]] as const;
  const EXTRA_OFFSETS = [
    [4, 6], [-5, 6], [7, 2], [-8, 2], [4, -7],
    [-1, -4], [2, -4], [-4, -2], [5, -4], [-4, 1], [8, -4], [-7, -2], [8, -1], [-7, 1], [5, 7],
  ] as const;

  it('finds an observed safe site, constructs the barracks, and trains a soldier when all 5 nominal spots are blocked', () => {
    const { state, tc, placeBuilding } = flatFixture(368, 1);
    placeBuilding('lumber-camp', tc.position.x + 15, tc.position.y);
    placeBuilding('house', tc.position.x + 15, tc.position.y + 4);
    placeBuilding('house', tc.position.x + 15, tc.position.y + 8);
    Object.assign(playerFor(state, 1), { age: 1, researched: ['feudal-age', 'loom'], wood: 300, food: 450, gold: 100, populationCap: 15 });
    for (const [dx, dy] of [...BARRACKS_OFFSETS, ...EXTRA_OFFSETS]) {
      addNode(state, 'tree', { x: Math.round(tc.position.x + dx), y: Math.round(tc.position.y + dy) });
    }
    stepGame(state);
    visibilityFor(state, 1).visible.fill(1);
    visibilityFor(state, 1).explored.fill(1);

    const firstCmds = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    const barracksBuild = firstCmds.find(c => c.kind === 'build' && c.building === 'barracks');
    expect(barracksBuild).toBeDefined();
    if (barracksBuild?.kind !== 'build') throw new Error('Expected barracks build');
    expect(placementLegal(state, 'barracks', barracksBuild.target, 'x', 1)).toEqual({ ok: true });
    for (const c of firstCmds) expect(applyCommand(state, c).ok).toBe(true);

    // Step until the barracks completes and trains a soldier, with zero duplicate foundations or build refusals.
    let trained = false;
    for (let tick = 0; tick < 3000 && !trained; tick++) {
      if (tick % 60 === 0) {
        const cmds = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
        const extraBarracks = cmds.filter(c => c.kind === 'build' && c.building === 'barracks');
        expect(extraBarracks).toHaveLength(0);
        for (const c of cmds) {
          const res = applyCommand(state, c);
          if (c.kind === 'build') expect(res.ok).toBe(true);
        }
      }
      stepGame(state);
      trained = state.entities.some(e => e.owner === 1 && (e.kind === 'militia' || e.kind === 'man-at-arms') && !e.dead);
    }
    const built = state.entities.filter(e => e.owner === 1 && e.kind === 'barracks');
    expect(built).toHaveLength(1);
    expect(built[0].buildProgress).toBeUndefined();
    expect(trained).toBe(true);
  });

  it('refuses to build a barracks on unexplored ground', () => {
    const { state, tc, placeBuilding } = flatFixture(368, 1);
    placeBuilding('lumber-camp', tc.position.x + 15, tc.position.y);
    Object.assign(playerFor(state, 1), { wood: 300, food: 300, populationCap: 20 });
    visibilityFor(state, 1).visible.fill(0);
    visibilityFor(state, 1).explored.fill(0);
    const cmds = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    expect(cmds.some(c => c.kind === 'build' && c.building === 'barracks')).toBe(false);
  });
});

describe('#369: Rounded public positions vs near-boundary farm placement', () => {
  it('rejects a farm overlapping an off-grid mining camp rounded to the boundary, while preserving exact legal adjacency', () => {
    const { state, tc, placeBuilding } = flatFixture(613, 2);
    // Keep TC clear of the test coordinates around (95, 68).
    tc.position = { x: 99, y: 64 };
    const camp = placeBuilding('mining-camp', 97.4950386549871, 70.1414670680291);
    const farmTarget = { x: 95, y: 68 };

    // Authoritative check rejects overlap (|95 - 97.495...| = 2.495 < 2.5).
    expect(placementLegal(state, 'farm', farmTarget, 'x', 2).ok).toBe(false);
    // Observation rounds camp to (97.5, 70.14); observedBuildingSites must also reject (95, 68).
    const obs = JSON.parse(JSON.stringify(observe(state, 2)));
    const observedCamp = obs.entities.find((e: { id: number }) => e.id === camp.id);
    expect(observedCamp).toMatchObject({ x: 97.5, y: 70.14 });
    expect(observedBuildingSites(obs)('farm', farmTarget)).toBe(false);

    // Control: exact legal half-grid adjacency at (97.5, 70) is accepted by both.
    camp.position = { x: 97.5, y: 70 };
    expect(placementLegal(state, 'farm', farmTarget, 'x', 2).ok).toBe(true);
    const exactObs = JSON.parse(JSON.stringify(observe(state, 2)));
    expect(observedBuildingSites(exactObs)('farm', farmTarget)).toBe(true);
  });

  it('prevents repeated refused farm builds beside an off-grid mining camp', () => {
    const { state, tc, placeBuilding } = flatFixture(613, 2);
    tc.position = { x: 99, y: 64 };
    placeBuilding('mill', 90, 64);
    placeBuilding('barracks', 99, 76);
    placeBuilding('mining-camp', 97.4950386549871, 70.1414670680291);
    Object.assign(playerFor(state, 2), { age: 1, food: 50, wood: 300, populationCap: 50 });

    for (let step = 0; step < 10; step++) {
      state.tick = step * 60;
      const cmds = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 2))));
      for (const c of cmds.filter(cmd => cmd.kind === 'build')) {
        expect(c.target).not.toEqual({ x: 95, y: 68 });
        expect(applyCommand(structuredClone(state), c).ok).toBe(true);
      }
    }
  });
});

describe('#372: Cumulative same-batch affordability across research and training', () => {
  it('does not spend the same food twice when queuing a villager and infantry together', () => {
    const { state, tc, placeBuilding } = flatFixture(4973, 1);
    placeBuilding('lumber-camp', tc.position.x + 12, tc.position.y);
    placeBuilding('barracks', tc.position.x + 1, tc.position.y + 5);
    Object.assign(playerFor(state, 1), {
      age: 3,
      food: 51,
      wood: 300,
      gold: 665,
      populationCap: 50,
      researched: ['feudal-age', 'castle-age', 'imperial-age', 'loom', 'man-at-arms'],
    });

    const tight = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    const trainsTight = tight.filter(c => c.kind === 'train');
    expect(trainsTight.map(c => c.unit)).toEqual(['villager']);
    const tightState = structuredClone(state);
    for (const c of tight) expect(applyCommand(tightState, c).ok).toBe(true);
    expect(playerFor(tightState, 1).food).toBe(1);

    // Funded control: 141 food pays for both villager (50) and man-at-arms (50), leaving 41.
    playerFor(state, 1).food = 141;
    const funded = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    const trainsFunded = funded.filter(c => c.kind === 'train');
    expect(trainsFunded.map(c => c.unit)).toEqual(['villager', 'man-at-arms']);
    const fundedState = structuredClone(state);
    for (const c of funded) expect(applyCommand(fundedState, c).ok).toBe(true);
    expect(playerFor(fundedState, 1).food).toBe(41);
  });

  it('accounts for research gold/food before subsequent military training in the same batch', () => {
    const { state, tc, placeBuilding } = flatFixture(1476, 1);
    placeBuilding('lumber-camp', tc.position.x + 12, tc.position.y);
    placeBuilding('barracks', tc.position.x + 1, tc.position.y + 5);
    placeBuilding('archery-range', tc.position.x + 4, tc.position.y + 6);
    placeBuilding('blacksmith', tc.position.x - 5, tc.position.y + 6);
    Object.assign(playerFor(state, 1), {
      age: 2,
      food: 584,
      wood: 300,
      gold: 105,
      populationCap: 50,
      researched: ['feudal-age', 'castle-age', 'loom', 'man-at-arms', 'fletching', 'forging', 'padded-archer-armor', 'scale-mail-armor'],
    });

    // Crossbowman (175F, 100G) + villager (50F) leave 359F / 5G: neither man-at-arms (20G) nor archer (45G) can be queued.
    const mixed = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    expect(mixed.filter(c => c.kind === 'research').map(c => c.tech)).toEqual(['crossbowman']);
    expect(mixed.filter(c => c.kind === 'train').map(c => c.unit)).toEqual(['villager']);
    const mixedState = structuredClone(state);
    for (const c of mixed) expect(applyCommand(mixedState, c).ok).toBe(true);
    expect(playerFor(mixedState, 1).gold).toBe(5);

    // Funded control: with 200G, research (100G) + villager + man-at-arms (20G) + archer (45G) all succeed (35G left).
    playerFor(state, 1).gold = 200;
    const funded = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    expect(funded.filter(c => c.kind === 'research').map(c => c.tech)).toEqual(['crossbowman']);
    expect(funded.filter(c => c.kind === 'train').map(c => c.unit)).toEqual(['villager', 'man-at-arms', 'archer']);
    const fundedState = structuredClone(state);
    for (const c of funded) expect(applyCommand(fundedState, c).ok).toBe(true);
    expect(playerFor(fundedState, 1).gold).toBe(35);
  });
});
