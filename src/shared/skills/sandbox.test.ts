import { describe, expect, it } from 'vitest';
import { createGame } from '../../sim/game';
import { createArmyGame } from '../../sim/army-scenario';
import { observe } from '../../sim/observe';
import {
  compileSkill,
  executeSkill,
  lintSkillCode,
  MAX_SKILL_COMMANDS,
  MAX_SKILL_MEMORY_BYTES,
  SKILL_HARD_TIMEOUT_MS,
  SKILL_SOFT_TIMEOUT_MS,
} from './sandbox';
import { createVerificationRules } from './verifier';
import type { SkillDirectiveEvent, SkillObservationInput } from './types';

function makeObs(seat: 1 | 2 | 3 | 4 | 5 = 2): SkillObservationInput {
  const rules = createVerificationRules();
  if (seat <= 2) {
    const state = createGame(42, rules, { 1: 'britons', 2: 'britons' });
    return observe(state, seat);
  }
  const state = createArmyGame(42, rules, [
    { id: 1, team: 1, civ: 'britons' },
    { id: 2, team: 1, civ: 'britons' },
    { id: 3, team: 1, civ: 'britons' },
    { id: 4, team: 2, civ: 'britons' },
    { id: 5, team: 2, civ: 'incas' },
  ]);
  return observe(state, seat);
}

describe('JS Skill Sandbox security & hardening', () => {
  it.each([
    ['process.exit', 'process.exit(1); return [];'],
    ['process.env', 'const x = process.env; return [];'],
    ['require fs', 'const x = require("fs"); return [];'],
    ['dynamic import', 'import("node:fs"); return [];'],
    ['eval', 'eval("1+1"); return [];'],
    ['Function constructor', 'const f = new Function("return 1"); return [];'],
    ['globalThis', 'const g = globalThis; return [];'],
    ['fs identifier', 'const x = fs; return [];'],
    ['child_process', 'const x = child_process; return [];'],
    ['fetch', 'fetch("http://127.0.0.1"); return [];'],
    ['WebSocket', 'new WebSocket("ws://127.0.0.1"); return [];'],
    ['__proto__ access', 'obs.__proto__.hacked = true; return [];'],
    ['constructor.constructor escape', '({}).constructor.constructor("return process")(); return [];'],
    ['string literal constructor bracket', '({})["constructor"]["constructor"]("return 1")(); return [];'],
    ['async function', 'async function f() {} return [];'],
  ])('statically blocks dangerous escape attempt: %s', (_label, code) => {
    const violations = lintSkillCode(code);
    expect(violations.length).toBeGreaterThan(0);

    const compiled = compileSkill('malicious_test', code);
    expect(compiled.ok).toBe(false);

    const obs = makeObs(2);
    const res = executeSkill({ id: 'malicious_test', code }, obs, {});
    expect(res.ok).toBe(false);
    expect(res.securityViolations.length).toBeGreaterThan(0);
    expect(res.commands).toEqual([]);
  });

  it('blocks indirect runtime Function code generation via codeGeneration: { strings: false } defense-in-depth', () => {
    // Even if a skill attempts to construct the property name dynamically at runtime
    // without matching a static literal, V8 codeGeneration: { strings: false } + isolated VM realm blocks it.
    const code = `
      const key = 'con' + 'structor';
      const fnCtor = (function () {})[key];
      const evil = fnCtor('return 123');
      evil();
      return [];
    `;
    const obs = makeObs(2);
    const res = executeSkill({ id: 'runtime_escape_test', code }, obs, {});
    expect(res.ok).toBe(false);
    expect(res.securityViolations.length).toBeGreaterThan(0);
    expect(res.error).toMatch(/Code generation from strings disallowed/i);
  });

  it('allows harmless words inside comments without false-positive lint failures', () => {
    const code = `
      // process idle villagers and evaluate best resource node
      /* constructor notes: move nearest villager */
      const vils = api.myUnits('villager');
      return vils.length ? [api.stop([vils[0].id])] : [];
    `;
    expect(lintSkillCode(code)).toEqual([]);
    const obs = makeObs(2);
    const res = executeSkill({ id: 'comment_safe', code }, obs, {});
    expect(res.ok).toBe(true);
    expect(res.commands).toHaveLength(1);
    expect(res.commands[0].kind).toBe('stop');
  });

  it('kills infinite loops within the hard VM timeout without hanging and uses 15ms default GC headroom (#461)', () => {
    expect(SKILL_HARD_TIMEOUT_MS).toBe(15);
    expect(SKILL_SOFT_TIMEOUT_MS).toBe(2);
    const obs = makeObs(2);
    const start = performance.now();
    const res = executeSkill(
      { id: 'infinite_loop', code: 'while (true) {}' },
      obs,
      {},
      {},
      { hardTimeoutMs: 5 },
    );
    const elapsed = performance.now() - start;
    expect(res.ok).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(res.commands).toEqual([]);
    // Allow minor OS scheduling jitter while verifying it never hangs.
    expect(elapsed).toBeLessThan(150);
  });

  it('deep-freezes observation so skills cannot mutate host observation state', () => {
    const obs = makeObs(2);
    const originalFood = obs.food;
    const originalHp = obs.entities[0].hp;

    const res = executeSkill(
      { id: 'mutate_obs', code: 'obs.food = 999999; obs.entities[0].hp = 1; return [];' },
      obs,
      {},
    );
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/read only|cannot assign/i);
    expect(obs.food).toBe(originalFood);
    expect(obs.entities[0].hp).toBe(originalHp);
  });

  it('persists bounded memory across ticks and reverts memory exceeding 16 KB', () => {
    const obs = makeObs(2);
    const mem: Record<string, unknown> = {};

    const r1 = executeSkill(
      { id: 'mem_ok', code: 'mem.count = (mem.count || 0) + 1; return [];' },
      obs,
      mem,
    );
    expect(r1.ok).toBe(true);
    expect(mem.count).toBe(1);

    const r2 = executeSkill(
      { id: 'mem_ok', code: 'mem.count = (mem.count || 0) + 1; return [];' },
      obs,
      mem,
    );
    expect(r2.ok).toBe(true);
    expect(mem.count).toBe(2);

    const rBig = executeSkill(
      { id: 'mem_huge', code: `mem.blob = 'a'.repeat(${MAX_SKILL_MEMORY_BYTES + 2048}); return [];` },
      obs,
      mem,
    );
    expect(rBig.ok).toBe(false);
    expect(rBig.error).toMatch(/16384|cap/i);
    // Previous valid memory stays intact.
    expect(mem.count).toBe(2);
    expect(mem.blob).toBeUndefined();
  });

  it('rejects foreign-player commands, unseen entity references, and enforces per-skill command cap', () => {
    const obs = makeObs(3);
    const myVil = obs.entities.find(e => e.owner === 3 && e.kind === 'villager')!;
    const code = `
      const out = [];
      // Foreign player attempt
      out.push({ kind: 'stop', player: 1, entityIds: [${myVil.id}] });
      // Unseen / non-owned entity id attempt
      out.push({ kind: 'stop', player: 3, entityIds: [999999] });
      // Unseen fogged targetId attempt
      out.push({ kind: 'order', player: 3, entityIds: [${myVil.id}], target: { x: 10, y: 10 }, targetId: 888888 });
      // Flood 40 valid commands to test 32-command cap
      for (let i = 0; i < 40; i++) {
        out.push(api.move([${myVil.id}], { x: 20 + (i % 5), y: 20 }));
      }
      return out;
    `;
    const res = executeSkill({ id: 'cap_and_privacy', code }, obs, {});
    expect(res.ok).toBe(true);
    expect(res.commands).toHaveLength(MAX_SKILL_COMMANDS);
    expect(res.commands.every(c => c.player === 3)).toBe(true);
    expect(res.rejectedCommands.length).toBe(3 + (40 - MAX_SKILL_COMMANDS));
    expect(res.rejectedCommands[0].reason).toMatch(/foreign player/i);
    expect(res.rejectedCommands[1].reason).toMatch(/not an owned visible entity/i);
    expect(res.rejectedCommands[2].reason).toMatch(/not in current view/i);
  });

  it('respects injected custom validateCommand gate', () => {
    const obs = makeObs(2);
    const myVil = obs.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    const res = executeSkill(
      { id: 'custom_gate', code: `return [api.stop([${myVil.id}]), api.move([${myVil.id}], { x: 10, y: 10 })];` },
      obs,
      {},
      {},
      { validateCommand: cmd => cmd.kind !== 'stop' },
    );
    expect(res.ok).toBe(true);
    expect(res.commands).toHaveLength(1);
    expect(res.commands[0].kind).toBe('order');
    expect(res.rejectedCommands).toHaveLength(1);
    expect(res.rejectedCommands[0].reason).toMatch(/custom validateCommand/i);
  });

  it('exposes ergonomic SkillApi helpers & command constructors bound strictly to obs.player (seats 1..5)', () => {
    const obs = makeObs(5); // Seat 5 Inca
    const events: SkillDirectiveEvent[] = [
      { kind: 'flare', gameTime: 10, fromSeat: 4, target: { x: 42.5, y: 55.25 } },
      { kind: 'chat', gameTime: 12, fromSeat: 4, text: 'Push north!' },
    ];
    const code = `
      const cmds = [];
      const tc = api.myBuildings('town-center')[0];
      const vils = api.myUnits('villager');
      const res = api.resources();
      const nearestRes = api.nearest(vils[0], res);
      mem.civ = api.civ;
      mem.allies = api.allies;
      mem.eventCount = api.events.length;
      mem.distCheck = api.dist({ x: 0, y: 0 }, { x: 3, y: 4 });
      mem.canAffordVil = api.canAfford({ food: 50 });
      mem.enemyCount = api.enemyUnits().length + api.enemyBuildings().length;
      mem.allyCount = api.allyUnits().length + api.allyBuildings().length;

      cmds.push(api.move([vils[0].id], { x: tc.x + 2, y: tc.y }));
      if (nearestRes) cmds.push(api.gather([vils[1].id], nearestRes));
      cmds.push(api.train(tc.id, 'villager'));
      cmds.push(api.townBell(tc.id, true));
      cmds.push(api.stance([vils[2].id], 'stand-ground'));
      cmds.push(api.flare({ x: 40.123, y: 50.678 })); // returns null, emits sideband flare
      return cmds;
    `;
    const mem: Record<string, unknown> = {};
    const res = executeSkill({ id: 'api_check', code }, obs, mem, {}, { events });

    expect(res.ok).toBe(true);
    expect(res.rejectedCommands).toEqual([]);
    expect(res.commands.length).toBeGreaterThanOrEqual(4);
    expect(res.commands.every(c => c.player === 5)).toBe(true);
    expect(res.flares).toEqual([{ player: 5, x: 40.12, y: 50.68 }]);
    expect(mem.civ).toBe('inca');
    expect(mem.allies).toEqual([4]);
    expect(mem.eventCount).toBe(2);
    expect(mem.distCheck).toBe(5);
    expect(mem.canAffordVil).toBe(true);
    expect(res.durationMs).toBeLessThan(5);
  });

  it('exercises all remaining SkillApi command constructors (attack, attackMove, build, repair, research, garrison, ungarrison, tribute, patrol, deleteEntity)', () => {
    const obs = makeObs(3); // Seat 3 Britons with allies [1, 2]
    const tc = obs.entities.find(e => e.owner === 3 && e.kind === 'town-center')!;
    const vils = obs.entities.filter(e => e.owner === 3 && e.kind === 'villager');
    const scout = obs.entities.find(e => e.owner === 3 && e.kind === 'scout-cavalry')!;
    const code = `
      const tc = api.myBuildings('town-center')[0];
      const vils = api.myUnits('villager');
      const scout = api.myUnits('scout-cavalry')[0];
      return [
        api.attack([scout.id], tc),
        api.attackMove([scout.id], { x: tc.x + 5, y: tc.y }),
        api.build([vils[0].id], 'house', { x: tc.x + 4, y: tc.y + 4 }),
        api.repair([vils[1].id], tc),
        api.research(tc.id, 'loom'),
        api.garrison([vils[2].id], tc),
        api.ungarrison(tc.id),
        api.tribute(1, 'wood', 100),
        api.patrol([scout.id], { x: tc.x + 6, y: tc.y + 2 }),
        api.deleteEntity([vils[0].id]),
      ];
    `;
    const res = executeSkill({ id: 'all_constructors', code }, obs, {});
    expect(res.ok).toBe(true);
    expect(res.rejectedCommands).toEqual([]);
    expect(res.commands.map(c => c.kind)).toEqual([
      'order', 'attack-move', 'build', 'order', 'research',
      'order', 'ungarrison', 'tribute', 'patrol', 'delete',
    ]);
    expect(res.commands.every(c => c.player === 3)).toBe(true);
    expect(vils.length).toBeGreaterThanOrEqual(3);
    expect(scout.id).toBeGreaterThan(0);
    expect(tc.id).toBeGreaterThan(0);
  });

  it('prevents timeout-escaping host hangs from thrown toString(), getter message, and returned toJSON() traps', () => {
    const obs = makeObs(2);

    // 1. Thrown object with infinite-loop toString() must NOT hang host
    const t1 = performance.now();
    const r1 = executeSkill(
      { id: 'throw_tostring_trap', code: 'throw { toString() { while (true) {} } };' },
      obs,
      {},
      {},
      { hardTimeoutMs: 5 },
    );
    expect(performance.now() - t1).toBeLessThan(150);
    expect(r1.ok).toBe(false);
    expect(r1.error).toMatch(/non-Error|Error/i);

    // 2. Thrown object with infinite-loop message getter must NOT hang host
    const t2 = performance.now();
    const r2 = executeSkill(
      { id: 'throw_getter_trap', code: 'throw { get message() { while (true) {} } };' },
      obs,
      {},
      {},
      { hardTimeoutMs: 5 },
    );
    expect(performance.now() - t2).toBeLessThan(150);
    expect(r2.ok).toBe(false);

    // 3. Returned object with infinite-loop toJSON() must be killed inside VM watchdog
    const t3 = performance.now();
    const r3 = executeSkill(
      { id: 'tojson_trap', code: 'return [{ toJSON() { while (true) {} } }];' },
      obs,
      {},
      {},
      { hardTimeoutMs: 5 },
    );
    expect(performance.now() - t3).toBeLessThan(150);
    expect(r3.ok).toBe(false);
    expect(r3.timedOut).toBe(true);
  });

  it('prevents cross-skill shared VM global poisoning (Math/JSON/Object remain locked across skills)', () => {
    const obs = makeObs(2);

    // Attempt to overwrite Math and JSON globals on the VM root
    const rPoisonMath = executeSkill(
      { id: 'poison_math', code: 'Math = { hypot: () => 777 }; return [];' },
      obs,
      {},
    );
    expect(rPoisonMath.ok).toBe(false);
    expect(rPoisonMath.error).toMatch(/read only|cannot assign/i);

    const rPoisonJson = executeSkill(
      { id: 'poison_json', code: 'JSON = null; return [];' },
      obs,
      {},
    );
    expect(rPoisonJson.ok).toBe(false);

    // Subsequent skill sees intact Math.hypot and api.dist
    const mem: Record<string, unknown> = {};
    const rFollowUp = executeSkill(
      { id: 'verify_intact_math', code: 'mem.d = api.dist({ x: 0, y: 0 }, { x: 3, y: 4 }); mem.h = Math.hypot(3, 4); return [];' },
      obs,
      mem,
    );
    expect(rFollowUp.ok).toBe(true);
    expect(mem.d).toBe(5);
    expect(mem.h).toBe(5);
  });

  it('blocks compile-time function-wrapper breakout attempts via vm.compileFunction', () => {
    const breakoutCode = 'return []; }); Math = { hypot: () => 777 }; (function(){ return [];';
    const compiled = compileSkill('wrapper_breakout', breakoutCode);
    expect(compiled.ok).toBe(false);
    if (!compiled.ok) {
      expect(compiled.error).toMatch(/Compilation failed/i);
    }

    // Verify Math was never executed or mutated during failed compilation
    const obs = makeObs(2);
    const mem: Record<string, unknown> = {};
    const check = executeSkill(
      { id: 'post_breakout_check', code: 'mem.d = api.dist({ x: 0, y: 0 }, { x: 3, y: 4 }); return [];' },
      obs,
      mem,
    );
    expect(check.ok).toBe(true);
    expect(mem.d).toBe(5);
  });

  it('catches blocked tokens inside template literal ${...} interpolations (including nested braces & templates)', () => {
    expect(lintSkillCode('let g; `${g = globalThis}`; return [];').length).toBeGreaterThan(0);
    expect(lintSkillCode('`${process}`; return [];').length).toBeGreaterThan(0);
    expect(lintSkillCode('`${`${eval("1")}`}`; return [];').length).toBeGreaterThan(0);
    expect(lintSkillCode('`${(() => { const x = { a: 1 }; return constructor; })()}`; return [];').length).toBeGreaterThan(0);

    // Harmless template literals still pass lint and execute cleanly
    const obs = makeObs(2);
    const mem: Record<string, unknown> = {};
    const benign = executeSkill(
      { id: 'benign_template', code: 'mem.label = `seat-${obs.player}-age-${obs.age}`; return [];' },
      obs,
      mem,
    );
    expect(benign.ok).toBe(true);
    expect(mem.label).toBe('seat-2-age-0');
  });
});
