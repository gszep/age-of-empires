/**
 * Headless Voyager Verification Gate (`verifySkill`) (#457).
 *
 * Every new or improved LLM-authored JS skill MUST pass this gate BEFORE
 * entering `SkillLibrary`:
 * - Static security lint + hardened `node:vm` compilation.
 * - Deterministic headless execution inside real `createGame` / `createArmyGame`
 *   scenarios (`40–100` ticks, strict `observe(state, seat)`, real `applyCommand`
 *   and `stepGame`) across each supported civ (`britons`, `inca`) and seats `1..5`.
 * - Enforces: 0 security violations, 0 compile/runtime errors, 0 timeout breaches,
 *   `avgMs <= 2.5`, `maxMs <= 5`, 0 foreign/malformed commands, rejection rate `< 50%`,
 *   and optional `requireAction` (>= 1 accepted command in matching fixture).
 */
import { FALLBACK_RULES, rulesFromManifest, type ContentManifest, type GameRules } from '../../sim/data';
import { addNode, addStartingEntity, applyCommand, createGame, recalculatePopulation, stepGame } from '../../sim/game';
import { createArmyGame, type ArmySeatSetup } from '../../sim/army-scenario';
import { civilizationRules, rulesForPlayer } from '../../sim/civilizations';
import { alliedSeats, playerFor } from '../../sim/army-teams';
import { observe } from '../../sim/observe';
import { updateVisibility } from '../../sim/visibility';
import { validateCommandForState } from '../../protocol/validate';
import type { BuildingKind, Command, GameState, PlayerId, UnitKind } from '../../sim/types';
import { compileSkill, executeSkill, lintSkillCode, SKILL_HARD_TIMEOUT_MS } from './sandbox';
import {
  normalizeSkillCiv,
  toSimCiv,
  type AiSkill,
  type AuthoredSkillDraft,
  type SkillCiv,
  type SkillDirectiveEvent,
  type SkillVerificationReport,
} from './types';

export type VerificationScenarioKind = 'opening' | 'raid' | 'repair' | 'flare' | 'tribute' | 'combat';

export interface VerifySkillOptions {
  /** Custom ruleset (e.g. owned imported rules). When absent or lacking Inca, a built-in Britons+Inca ruleset is synthesized. */
  rules?: GameRules;
  /** Seats to test across (`1..5`). Defaults to representative legacy + multi-seat army seats. */
  seats?: readonly PlayerId[];
  /** Number of ticks per scenario (default 60 = 3 game seconds; clamped to 40..100). */
  ticks?: number;
  /** Decision cadence in ticks during verification (default 20 = 1 game second). */
  decisionIntervalTicks?: number;
  /** Maximum average execution time in ms (default 2.5). */
  maxAvgMs?: number;
  /** Maximum peak execution time in ms (default 5.0). */
  maxPeakMs?: number;
  /** Hard VM timeout in ms (default 5). */
  hardTimeoutMs?: number;
  /** Strict upper bound on `applyCommand` rejection rate when commands are emitted (default 0.5). */
  maxRejectionRate?: number;
  /** Require at least 1 accepted command during verification (default false). */
  requireAction?: boolean;
  /** Scenario selector (default `'auto'`, matching tags/id/description). */
  scenario?: 'auto' | 'all' | VerificationScenarioKind;
  /** Optional skill parameters to pass during verification. */
  params?: Record<string, unknown>;
  /** Extra synthetic events injected into `api.events`. */
  events?: readonly SkillDirectiveEvent[];
  /** Deterministic map seed (default 457). */
  seed?: number;
}

let cachedVerificationRules: GameRules | undefined;

/**
 * Build a deterministic, open-content Britons + Inca `GameRules` using the
 * exact Inca source identities from `src/sim/ai-inca.test.ts` so `verifySkill`
 * validates both Britons and Inca without requiring locally imported owned assets.
 */
export function createVerificationRules(): GameRules {
  if (cachedVerificationRules) return cachedVerificationRules;
  const civilization = { ...structuredClone(FALLBACK_RULES.civilization), key: 'britons' };
  const baseEntity = { hitPoints: 600, collision: [1, 1] as [number, number], lineOfSight: 6 };
  const buildingDefs = Object.fromEntries(
    ([
      ['town-center', 109],
      ['barracks', 12],
      ['castle', 82],
      ['archery-range', 87],
      ['market', 84],
      ['watch-tower', 79],
      ['house', 70],
      ['mill', 68],
      ['lumber-camp', 562],
      ['mining-camp', 584],
    ] as const).map(([kind, id]) => {
      const r = FALLBACK_RULES.buildings[kind];
      return [
        kind,
        {
          ...baseEntity,
          id,
          category: 'building',
          hitPoints: r.hp,
          collision: [r.radius, r.radius] as [number, number],
          cost: r.cost,
          lineOfSight: r.lineOfSight,
          popSupport: r.popSupport,
          accepts: r.accepts,
          build: { builderId: 118, seconds: r.buildSeconds },
        },
      ];
    }),
  );

  const manifest: ContentManifest = {
    civilization,
    entities: {},
    civilizations: {
      incas: {
        civilization: {
          ...civilization,
          key: 'incas',
          startingScout: 'dat-unit-2550',
          unavailable: { buildings: [68, 562, 584], units: [74], technologies: [222] },
        },
        entities: {
          ...buildingDefs,
          militia: { ...baseEntity, id: 74, category: 'unit', train: { buildingId: 12, seconds: 21 } },
          settlement: {
            ...baseEntity,
            id: 2556,
            category: 'building',
            hitPoints: 1000,
            collision: [1.5, 1.5],
            cost: { wood: 125 },
            build: { builderId: 118, seconds: 40, button: 2 },
            popSupport: 5,
            accepts: ['food', 'wood', 'gold', 'stone'],
          },
          ...Object.fromEntries(
            ([
              [2550, 12, { food: 50, gold: 25 }, 35, 1.1, 0],
              [2588, 12, { food: 50, gold: 25 }, 45, 1.15, 0],
              [879, 82, { food: 65, gold: 30 }, 70, 1.0, 0],
              [881, 82, { food: 65, gold: 30 }, 80, 1.0, 0],
              [185, 87, { food: 40, gold: 40 }, 35, 0.96, 5],
            ] as const).map(([id, buildingId, cost, hp, speed, range]) => [
              `dat-unit-${id}`,
              {
                ...baseEntity,
                id,
                category: 'unit',
                hitPoints: hp,
                collision: [0.2, 0.2] as [number, number],
                speedTilesPerSecond: speed,
                cost,
                populationCost: 1,
                combat: {
                  attacks: [{ class: range > 0 ? 3 : 4, amount: 7 }],
                  reloadSeconds: 2,
                  ...(range > 0 ? { maximumRange: range, minimumRange: 1, projectileSpeed: 7 } : {}),
                },
                train: { buildingId, seconds: 30 },
              },
            ]),
          ),
          ...Object.fromEntries(
            ([
              ['forager', 'food'],
              ['lumberjack', 'wood'],
              ['goldminer', 'gold'],
              ['stonemason', 'stone'],
            ] as const).map(([task, resource]) => [
              `villager-${task}`,
              { ...baseEntity, gather: { resource, ratePerSecond: 1, capacity: 10, dropSites: [109, 2556] } },
            ]),
          ),
        },
        technologies: {
          ...Object.fromEntries(
            ['loom', 'feudal-age', 'castle-age'].map(key => [
              key,
              { ...FALLBACK_RULES.technologies[key], researchedAt: 109 },
            ]),
          ),
          'champi-runner': {
            techId: 1402,
            name: 'Champi Runner',
            button: 6,
            cost: { food: 90, gold: 60 },
            researchSeconds: 40,
            researchedAt: 12,
            requiresAge: 1,
            upgrades: [{ from: 'dat-unit-2550', to: 'dat-unit-2588' }],
            effects: [],
          },
          'elite-kamayuk': {
            techId: 509,
            name: 'Elite Kamayuk',
            button: 7,
            cost: { food: 900, gold: 500 },
            researchSeconds: 45,
            researchedAt: 82,
            requiresAge: 3,
            upgrades: [{ from: 'dat-unit-879', to: 'dat-unit-881' }],
            effects: [],
          },
        },
      },
    },
  };
  cachedVerificationRules = rulesFromManifest(manifest);
  return cachedVerificationRules;
}

function resolveRules(provided: GameRules | undefined, civs: readonly SkillCiv[]): GameRules {
  if (provided && civs.every(c => civilizationRules(provided, toSimCiv(c)))) {
    return provided;
  }
  return createVerificationRules();
}

function chooseScenarios(
  skill: Pick<AiSkill | AuthoredSkillDraft, 'id' | 'tags' | 'description'>,
  selector: VerifySkillOptions['scenario'],
): VerificationScenarioKind[] {
  if (selector === 'all') {
    return ['opening', 'raid', 'repair', 'flare', 'tribute', 'combat'];
  }
  if (selector && selector !== 'auto') {
    return [selector];
  }
  const haystack = `${skill.id} ${(skill.tags ?? []).join(' ')} ${skill.description ?? ''}`.toLowerCase();
  const picked: VerificationScenarioKind[] = ['opening'];
  const add = (k: VerificationScenarioKind) => { if (!picked.includes(k)) picked.push(k); };
  if (/flare|escort|ally_flare|ping/.test(haystack)) add('flare');
  if (/tribute|market|chat|sling/.test(haystack)) add('tribute');
  if (/repair|mend|burning/.test(haystack)) add('repair');
  if (/defend|raid|bell|home|threat|garrison/.test(haystack)) add('raid');
  if (/longbow|kamayuk|slinger|champi|push|attack|offense|harass|combat|screen|archer|military/.test(haystack)) add('combat');
  return picked;
}

function addUnit(state: GameState, kind: UnitKind, owner: PlayerId, x: number, y: number): void {
  const unitRules = rulesForPlayer(state, owner).units[kind];
  if (!unitRules) return;
  addStartingEntity(state, kind, owner, { x, y }, unitRules);
}

function addBuilding(state: GameState, kind: BuildingKind, owner: PlayerId, x: number, y: number, hpRatio = 1): void {
  const bRules = rulesForPlayer(state, owner).buildings[kind];
  if (!bRules) return;
  addStartingEntity(state, kind, owner, { x, y }, bRules);
  const created = state.entities[state.entities.length - 1];
  if (created && hpRatio < 1) {
    created.hp = Math.max(1, Math.round(created.maxHp * hpRatio));
  }
}

function buildScenarioState(
  civ: SkillCiv,
  seat: PlayerId,
  scenario: VerificationScenarioKind,
  rules: GameRules,
  seed: number,
  extraEvents: readonly SkillDirectiveEvent[],
): { state: GameState; events: SkillDirectiveEvent[] } {
  const simCiv = toSimCiv(civ);
  const useArmy = seat > 2 || scenario === 'flare' || scenario === 'tribute';

  let state: GameState;
  let enemySeat: PlayerId;
  if (useArmy) {
    const targetTeam = seat <= 3 ? 1 : 2;
    const seats: ArmySeatSetup[] = [
      { id: 1, team: 1, civ: seat === 1 ? simCiv : 'britons' },
      { id: 2, team: 1, civ: seat === 2 ? simCiv : 'britons' },
      { id: 3, team: 1, civ: seat === 3 ? simCiv : 'incas' },
      { id: 4, team: 2, civ: seat === 4 ? simCiv : 'britons' },
      { id: 5, team: 2, civ: seat === 5 ? simCiv : 'incas' },
    ];
    state = createArmyGame(seed, rules, seats);
    enemySeat = targetTeam === 1 ? 4 : 1;
  } else {
    const civs = {
      1: seat === 1 ? simCiv : 'britons',
      2: seat === 2 ? simCiv : 'britons',
    };
    state = createGame(seed, rules, civs, 'arabia');
    enemySeat = seat === 1 ? 2 : 1;
  }

  const tc = state.entities.find(e => e.owner === seat && e.kind === 'town-center')!;
  const p = playerFor(state, seat);
  const events: SkillDirectiveEvent[] = [...extraEvents];

  // Ensure nearby visible nodes for opening/eco fixtures even on dense seeds.
  if (scenario === 'opening') {
    addNode(state, 'berries', { x: tc.position.x - 4.5, y: tc.position.y + 0.5 });
    addNode(state, 'tree', { x: tc.position.x + 4.5, y: tc.position.y - 3.5 });
    addNode(state, 'gold', { x: tc.position.x + 5.5, y: tc.position.y + 3.5 });
  } else if (scenario === 'raid') {
    p.age = 1;
    p.wood = 400;
    tc.hp = Math.round(tc.maxHp * 0.8);
    addUnit(state, 'militia', enemySeat, tc.position.x + 5.5, tc.position.y + 0.5);
    addUnit(state, 'militia', enemySeat, tc.position.x + 6.5, tc.position.y + 1.5);
    addUnit(state, civ === 'inca' ? 'dat-unit-2550' : 'archer', seat, tc.position.x - 3.5, tc.position.y + 0.5);
    addUnit(state, civ === 'inca' ? 'dat-unit-2550' : 'militia', seat, tc.position.x - 3.5, tc.position.y + 2.5);
  } else if (scenario === 'repair') {
    p.wood = 400;
    p.stone = 250;
    tc.hp = Math.round(tc.maxHp * 0.65);
    addBuilding(state, 'watch-tower', seat, tc.position.x + 5.5, tc.position.y - 4.5, 0.6);
  } else if (scenario === 'flare') {
    const allies = alliedSeats(state, seat);
    const allySeat = allies[0] ?? (seat === 1 ? 2 : 1);
    const flareTarget = {
      x: Math.max(5, Math.min(state.width - 5, tc.position.x + 12)),
      y: Math.max(5, Math.min(state.height - 5, tc.position.y)),
    };
    addUnit(state, civ === 'inca' ? 'dat-unit-2550' : 'archer', seat, tc.position.x + 3.5, tc.position.y + 2.5);
    addUnit(state, civ === 'inca' ? 'dat-unit-2550' : 'archer', seat, tc.position.x + 4.5, tc.position.y + 2.5);
    events.push({ kind: 'flare', gameTime: 0, fromSeat: allySeat, target: flareTarget });
  } else if (scenario === 'tribute') {
    const allies = alliedSeats(state, seat);
    const allySeat = allies[0] ?? (seat === 1 ? 2 : 1);
    p.age = 1;
    p.food = 800;
    p.wood = 800;
    p.gold = 800;
    p.stone = 600;
    addBuilding(state, 'market', seat, tc.position.x - 6.5, tc.position.y - 5.5);
    events.push({ kind: 'chat', gameTime: 0, fromSeat: allySeat, text: 'Please send 200 wood!' });
  } else if (scenario === 'combat') {
    const dir = tc.position.x > state.width / 2 ? -1 : 1;
    p.age = 2;
    p.food = 600;
    p.wood = 600;
    p.gold = 600;
    p.stone = 300;
    addBuilding(state, 'castle', seat, tc.position.x - 7.5 * dir, tc.position.y + 4.5);
    addBuilding(state, 'archery-range', seat, tc.position.x - 7.5 * dir, tc.position.y - 4.5);
    addBuilding(state, 'barracks', seat, tc.position.x + 6.5 * dir, tc.position.y - 5.5);
    if (civ === 'inca') {
      addBuilding(state, 'settlement', seat, tc.position.x + 8.5 * dir, tc.position.y + 5.5);
      addNode(state, 'gold', { x: tc.position.x + 11.5 * dir, y: tc.position.y + 5.5 });
      addUnit(state, 'dat-unit-879', seat, tc.position.x + 11.5 * dir, tc.position.y + 1.5);
      addUnit(state, 'dat-unit-879', seat, tc.position.x + 11.5 * dir, tc.position.y + 2.5);
      addUnit(state, 'dat-unit-185', seat, tc.position.x + 10.5 * dir, tc.position.y + 1.5);
      addUnit(state, 'dat-unit-185', seat, tc.position.x + 10.5 * dir, tc.position.y + 2.5);
      addUnit(state, 'dat-unit-2550', seat, tc.position.x + 12.5 * dir, tc.position.y + 1.5);
    } else {
      addUnit(state, 'longbowman', seat, tc.position.x + 10.5 * dir, tc.position.y + 1.5);
      addUnit(state, 'longbowman', seat, tc.position.x + 10.5 * dir, tc.position.y + 2.5);
      addUnit(state, 'archer', seat, tc.position.x + 11.5 * dir, tc.position.y + 1.5);
      addUnit(state, 'spearman', seat, tc.position.x + 12.5 * dir, tc.position.y + 1.5);
    }
    // Sighted enemy forward camp outside the 14-tile home-TC defense radius so both
    // offensive push skills AND raid_enemy_economy engage realistically.
    addUnit(state, 'villager', enemySeat, tc.position.x + 15.5 * dir, tc.position.y + 1.5);
    addUnit(state, 'militia', enemySeat, tc.position.x + 15.5 * dir, tc.position.y + 2.5);
    addBuilding(state, 'lumber-camp', enemySeat, tc.position.x + 17.5 * dir, tc.position.y + 1.5);
  }

  recalculatePopulation(state);
  updateVisibility(state);
  return { state, events };
}

/**
 * Headless Voyager Verification Gate: statically lints, sandbox-compiles, and
 * executes a JS skill in real headless matches across supported civs & seats.
 */
export function verifySkill(
  skill: Pick<AiSkill | AuthoredSkillDraft, 'id' | 'civs' | 'code'> & Partial<Pick<AiSkill, 'name' | 'tags' | 'description'>>,
  options: VerifySkillOptions = {},
): SkillVerificationReport {
  const errors: string[] = [];
  const securityViolations = lintSkillCode(skill.code);
  const rawCivs = Array.isArray(skill.civs) ? skill.civs : [];
  const civs: SkillCiv[] = [];
  for (const c of rawCivs) {
    const norm = normalizeSkillCiv(c);
    if (norm && !civs.includes(norm)) civs.push(norm);
  }
  if (!civs.length) {
    errors.push('Skill must target at least one supported civilization (britons or inca)');
  }

  const report: SkillVerificationReport = {
    ok: false,
    skillId: skill.id,
    civsTested: [],
    seatsTested: [],
    scenariosTested: [],
    securityViolations,
    runtimeErrors: [],
    timeoutBreaches: 0,
    foreignOrMalformedCommands: [],
    invocations: 0,
    avgMs: 0,
    maxMs: 0,
    commandsEmitted: 0,
    commandsAccepted: 0,
    commandsRejected: 0,
    rejectionRate: 0,
    rejectionReasons: {},
    commandsSample: [],
    errors,
  };

  if (securityViolations.length > 0) {
    errors.push(...securityViolations);
    return report;
  }

  const compiled = compileSkill(skill.id, skill.code);
  if (!compiled.ok) {
    report.compileError = compiled.error;
    report.securityViolations.push(...compiled.securityViolations);
    errors.push(compiled.error);
    return report;
  }
  if (!civs.length) return report;

  const rules = resolveRules(options.rules, civs);
  const ticks = Math.max(40, Math.min(100, options.ticks ?? 60));
  const decisionIntervalTicks = Math.max(10, options.decisionIntervalTicks ?? 20);
  const maxAvgMs = options.maxAvgMs ?? 2.5;
  const maxPeakMs = options.maxPeakMs ?? 5.0;
  const hardTimeoutMs = options.hardTimeoutMs ?? SKILL_HARD_TIMEOUT_MS;
  const maxRejectionRate = options.maxRejectionRate ?? 0.5;
  const seed = options.seed ?? 457;
  const scenarios = chooseScenarios(
    { id: skill.id, tags: skill.tags ?? [], description: skill.description ?? '' },
    options.scenario ?? 'auto',
  );

  let totalMs = 0;
  const seatsTestedSet = new Set<PlayerId>();
  const scenariosTestedSet = new Set<string>();
  let warmedUp = false;

  for (const civ of civs) {
    report.civsTested.push(civ);
    const seatsForCiv: readonly PlayerId[] = options.seats && options.seats.length > 0
      ? options.seats
      : (civ === 'britons' ? [2, 3] : [3, 5]);

    for (const seat of seatsForCiv) {
      seatsTestedSet.add(seat);
      for (const scenario of scenarios) {
        scenariosTestedSet.add(`${civ}:seat${seat}:${scenario}`);
        const { state, events } = buildScenarioState(
          civ,
          seat,
          scenario,
          rules,
          seed + seat * 17,
          options.events ?? [],
        );
        const mem: Record<string, unknown> = {};

        // 1-call unmeasured JIT warmup on the first compiled scenario so cold V8
        // parsing doesn't skew steady-state per-tick execution latency measurements.
        if (!warmedUp) {
          const warmObs = observe(state, seat);
          const warmMem: Record<string, unknown> = {};
          const warmRes = executeSkill(skill, warmObs, warmMem, options.params ?? {}, {
            hardTimeoutMs,
            events,
            validateCommand: cmd => cmd.player === seat && validateCommandForState(state, cmd),
          });
          warmedUp = true;
          if (warmRes.timedOut) {
            report.timeoutBreaches++;
            report.runtimeErrors.push(`Timeout breach during warmup (${warmRes.durationMs.toFixed(2)}ms)`);
            errors.push(`Skill timed out (>${hardTimeoutMs}ms)`);
            report.seatsTested = [...seatsTestedSet];
            report.scenariosTested = [...scenariosTestedSet];
            return report;
          }
          if (warmRes.securityViolations.length > 0) {
            report.securityViolations.push(...warmRes.securityViolations);
            errors.push(...warmRes.securityViolations);
            report.seatsTested = [...seatsTestedSet];
            report.scenariosTested = [...scenariosTestedSet];
            return report;
          }
        }

        for (let t = 0; t <= ticks; t++) {
          if (t % decisionIntervalTicks === 0) {
            const obs = observe(state, seat);
            const res = executeSkill(skill, obs, mem, options.params ?? {}, {
              hardTimeoutMs,
              events,
              validateCommand: cmd => cmd.player === seat && validateCommandForState(state, cmd),
            });
            report.invocations++;
            totalMs += res.durationMs;
            if (res.durationMs > report.maxMs) report.maxMs = res.durationMs;

            if (res.securityViolations.length > 0) {
              report.securityViolations.push(...res.securityViolations);
            }
            if (res.timedOut) {
              report.timeoutBreaches++;
              report.runtimeErrors.push(`[${civ}/seat${seat}/${scenario}/t${t}] Timeout breach (${res.durationMs.toFixed(2)}ms)`);
              break;
            }
            if (!res.ok && res.error) {
              report.runtimeErrors.push(`[${civ}/seat${seat}/${scenario}/t${t}] ${res.error}`);
            }
            for (const bad of res.rejectedCommands) {
              report.foreignOrMalformedCommands.push(`[${civ}/seat${seat}/${scenario}/t${t}] ${bad.reason}`);
            }

            for (const cmd of res.commands) {
              report.commandsEmitted++;
              if (report.commandsSample.length < 12) report.commandsSample.push(cmd);
              const applied = applyCommand(state, cmd);
              if (applied.ok) {
                report.commandsAccepted++;
              } else {
                report.commandsRejected++;
                report.rejectionReasons[applied.reason] = (report.rejectionReasons[applied.reason] ?? 0) + 1;
              }
            }
          }
          if (t < ticks) stepGame(state);
        }
      }
    }
  }

  report.seatsTested = [...seatsTestedSet].sort((a, b) => a - b);
  report.scenariosTested = [...scenariosTestedSet];
  report.avgMs = report.invocations > 0 ? totalMs / report.invocations : 0;
  report.rejectionRate = report.commandsEmitted > 0 ? report.commandsRejected / report.commandsEmitted : 0;

  if (report.securityViolations.length > 0) {
    errors.push(`Security violations: ${report.securityViolations.slice(0, 3).join('; ')}`);
  }
  if (report.runtimeErrors.length > 0) {
    errors.push(`Runtime errors (${report.runtimeErrors.length}): ${report.runtimeErrors[0]}`);
  }
  if (report.timeoutBreaches > 0) {
    errors.push(`Exceeded hard ${hardTimeoutMs}ms VM timeout ${report.timeoutBreaches} time(s)`);
  }
  if (report.foreignOrMalformedCommands.length > 0) {
    errors.push(`Foreign or malformed commands (${report.foreignOrMalformedCommands.length}): ${report.foreignOrMalformedCommands[0]}`);
  }
  if (report.avgMs > maxAvgMs) {
    errors.push(`Average execution time ${report.avgMs.toFixed(2)}ms exceeded ${maxAvgMs}ms budget`);
  }
  if (report.maxMs > maxPeakMs) {
    errors.push(`Peak execution time ${report.maxMs.toFixed(2)}ms exceeded ${maxPeakMs}ms budget`);
  }
  if (report.commandsEmitted > 0 && report.rejectionRate >= maxRejectionRate) {
    const topReasons = Object.entries(report.rejectionReasons)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([r, n]) => `${r} (${n})`)
      .join(', ');
    errors.push(
      `applyCommand rejection rate ${(report.rejectionRate * 100).toFixed(1)}% >= ${(maxRejectionRate * 100).toFixed(0)}% (${topReasons})`,
    );
  }
  if (options.requireAction && report.commandsAccepted < 1) {
    errors.push('Expected skill to emit at least 1 accepted command in matching verification scenario, but emitted 0');
  }

  report.ok = errors.length === 0;
  return report;
}
