import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createArmyGame } from '../../sim/army-scenario';
import { addNode, addStartingEntity, createGame } from '../../sim/game';
import { observe } from '../../sim/observe';
import { playerFor, visibilityFor } from '../../sim/army-teams';
import { executeSkill } from './sandbox';
import { SkillLibrary } from './library';
import { STARTER_SKILLS } from './starter-skills';
import { createVerificationRules, verifySkill } from './verifier';
import { emptySkillMetrics, type AiSkill } from './types';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Headless Voyager Verification Gate (`verifySkill`)', () => {
  const rules = createVerificationRules();

  it.each(STARTER_SKILLS.map(s => [s.id, s] as const))(
    'verifies built-in starter skill "%s" on Britons & Inca across seats 1..5 with active commands',
    (_id, skill) => {
      const report = verifySkill(skill, {
        rules,
        seats: [1, 2, 3, 4, 5],
        ticks: 40,
        decisionIntervalTicks: 20,
        requireAction: true,
      });

      expect(report.errors).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.securityViolations).toEqual([]);
      expect(report.runtimeErrors).toEqual([]);
      expect(report.timeoutBreaches).toBe(0);
      expect(report.foreignOrMalformedCommands).toEqual([]);
      expect(report.seatsTested).toEqual([1, 2, 3, 4, 5]);
      expect(report.civsTested).toEqual(skill.civs);
      expect(report.commandsAccepted).toBeGreaterThanOrEqual(1);
      expect(report.rejectionRate).toBeLessThan(0.5);
      expect(report.avgMs).toBeLessThanOrEqual(2.5);
    },
  );

  it('rejects malicious skills with actionable security violations', () => {
    const report = verifySkill({
      id: 'evil_skill',
      civs: ['britons'],
      code: 'const p = process.env; return [];',
    }, { rules });

    expect(report.ok).toBe(false);
    expect(report.securityViolations.length).toBeGreaterThan(0);
    expect(report.errors[0]).toMatch(/process/i);
  });

  it('rejects syntax-broken skills with compileError diagnostics', () => {
    const report = verifySkill({
      id: 'syntax_broken',
      civs: ['britons'],
      code: 'const cmds = [; return cmds;',
    }, { rules });

    expect(report.ok).toBe(false);
    expect(report.compileError).toBeDefined();
    expect(report.errors.some(e => /compilation failed/i.test(e))).toBe(true);
  });

  it('rejects infinite-loop skills via hard timeout breach', () => {
    const report = verifySkill({
      id: 'spin_forever',
      civs: ['britons'],
      code: 'while (true) {}',
    }, { rules, seats: [2], ticks: 40 });

    expect(report.ok).toBe(false);
    expect(report.timeoutBreaches).toBeGreaterThan(0);
    expect(report.errors.some(e => /timed out/i.test(e))).toBe(true);
  });

  it('rejects runtime-throwing skills with error diagnostics', () => {
    const report = verifySkill({
      id: 'null_deref',
      civs: ['inca'],
      code: 'const x = null; return [x.nonExistent.id];',
    }, { rules, seats: [5], ticks: 40 });

    expect(report.ok).toBe(false);
    expect(report.runtimeErrors.length).toBeGreaterThan(0);
    expect(report.errors.some(e => /runtime errors/i.test(e))).toBe(true);
  });

  it('rejects skills emitting foreign-player commands', () => {
    const report = verifySkill({
      id: 'foreign_cmd',
      civs: ['britons'],
      code: 'const v = api.myUnits("villager")[0]; return v ? [{ kind: "stop", player: obs.player === 1 ? 2 : 1, entityIds: [v.id] }] : [];',
    }, { rules, seats: [2], ticks: 40 });

    expect(report.ok).toBe(false);
    expect(report.foreignOrMalformedCommands.length).toBeGreaterThan(0);
    expect(report.errors.some(e => /foreign|malformed/i.test(e))).toBe(true);
  });

  it('rejects skills with >= 50% applyCommand rejection rate and reports exact rejectionReasons', () => {
    // Tries to train longbowman at Town Center every decision -> 100% rejected by applyCommand.
    const report = verifySkill({
      id: 'bad_trainer',
      civs: ['britons'],
      code: 'const tc = api.myBuildings("town-center")[0]; return tc ? [api.train(tc.id, "longbowman")] : [];',
    }, { rules, seats: [2], ticks: 40 });

    expect(report.ok).toBe(false);
    expect(report.commandsEmitted).toBeGreaterThan(0);
    expect(report.rejectionRate).toBe(1);
    expect(Object.keys(report.rejectionReasons).length).toBeGreaterThan(0);
    expect(report.errors.some(e => /rejection rate/i.test(e))).toBe(true);
  });

  it('rejects a no-op skill when requireAction is true', () => {
    const report = verifySkill({
      id: 'noop_skill',
      civs: ['britons'],
      code: 'return [];',
    }, { rules, seats: [2], ticks: 40, requireAction: true });

    expect(report.ok).toBe(false);
    expect(report.commandsAccepted).toBe(0);
    expect(report.errors.some(e => /at least 1 accepted command/i.test(e))).toBe(true);
  });
});

describe('SkillLibrary ranking, metrics, deprecation & atomic persistence', () => {
  it('pre-seeds all 8 starter skills and ranks by civ, tags, query, and runtime health', () => {
    const lib = new SkillLibrary();
    expect(lib.listSkills()).toHaveLength(8);

    const britonsRanged = lib.retrieve({ civ: 'britons', tags: ['longbowman', 'ranged'], query: 'longbow screen', limit: 3 });
    expect(britonsRanged[0].id).toBe('briton_longbow_screen');
    expect(britonsRanged.every(s => s.civs.includes('britons'))).toBe(true);

    // Works seamlessly with sim key `'incas'` as well as `'inca'`.
    const incaSkills = lib.retrieve({ civ: 'incas', tags: ['kamayuk', 'settlement'], query: 'slinger push', limit: 3 });
    expect(incaSkills[0].id).toBe('inca_kamayuk_slinger_push');
    expect(incaSkills.every(s => s.civs.includes('inca'))).toBe(true);

    // Penalize a skill with runtime errors & high rejections -> healthy peer outranks it.
    lib.recordMetrics('respond_to_ally_flare', {
      invocations: 10,
      durationMs: 12,
      commandsEmitted: 10,
      commandsRejected: 9,
      runtimeErrors: 4,
      tick: 100,
    });
    lib.upsertSkill({
      id: 'ally_flare_escort_v2',
      name: 'Ally Flare Escort',
      version: 2,
      civs: ['britons', 'inca'],
      tags: ['coop', 'ally', 'flare', 'military'],
      description: 'Clean flare response with zero rejections.',
      code: 'return [];',
      author: 'llm',
      verified: true,
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z',
      metrics: { invocations: 10, totalMs: 2, maxMs: 0.4, commandsEmitted: 8, commandsRejected: 0, runtimeErrors: 0, lastUsedTick: 200 },
      history: [],
    });

    const flareRanked = lib.retrieve({ civ: 'britons', tags: ['flare', 'ally'], limit: 3 });
    expect(flareRanked[0].id).toBe('ally_flare_escort_v2');

    // Deprecating removes from retrieve and default listSkills.
    expect(lib.deprecateSkill('ally_flare_escort_v2')).toBe(true);
    expect(lib.retrieve({ civ: 'britons', tags: ['flare'] }).some(s => s.id === 'ally_flare_escort_v2')).toBe(false);

    // Lightweight snapshot omits code by default.
    const snap = lib.snapshot();
    expect(snap.skills.every(s => s.code === undefined)).toBe(true);
    const snapWithCode = lib.snapshot({ includeCode: true });
    expect(snapWithCode.skills.every(s => typeof s.code === 'string' && s.code.length > 0)).toBe(true);
  });

  it('atomically persists to disk and preserves LLM-improved v2 over builtin v1 on reload', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'skill-lib-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'nested', 'library.json');

    const lib1 = new SkillLibrary({ filePath });
    const v1 = lib1.getSkill('respond_to_ally_flare')!;
    expect(v1.version).toBe(1);
    expect(v1.author).toBe('builtin');

    // Upgrade builtin skill to LLM v2 + add brand-new LLM skill.
    const v2: AiSkill = {
      ...v1,
      version: 2,
      author: 'llm',
      description: 'LLM-improved flare response v2',
      code: `${v1.code}\n// improved v2`,
      updatedAt: '2026-06-02T00:00:00.000Z',
    };
    lib1.upsertSkill(v2, 'Reduced re-order churn near ally flares');

    lib1.upsertSkill({
      id: 'custom_inca_scout_harass',
      name: 'Inca Champi Harass',
      version: 1,
      civs: ['inca'],
      tags: ['inca', 'champi', 'raid'],
      description: 'Harass enemy woodline with Champi Scouts',
      code: 'return [];',
      author: 'llm',
      verified: true,
      createdAt: '2026-06-02T00:00:00.000Z',
      updatedAt: '2026-06-02T00:00:00.000Z',
      metrics: emptySkillMetrics(),
      history: [],
    });

    await lib1.save();

    // Reload in a brand-new SkillLibrary instance with starter seeding enabled!
    const lib2 = new SkillLibrary({ filePath, seedStarterSkills: true });
    const reloaded = lib2.getSkill('respond_to_ally_flare')!;
    expect(reloaded.version).toBe(2);
    expect(reloaded.author).toBe('llm');
    expect(reloaded.description).toBe('LLM-improved flare response v2');
    expect(reloaded.code).toContain('// improved v2');
    expect(reloaded.history).toHaveLength(1);
    expect(reloaded.history[0].version).toBe(1);
    expect(reloaded.history[0].rationale).toBe('Reduced re-order churn near ally flares');

    const custom = lib2.getSkill('custom_inca_scout_harass');
    expect(custom).toBeDefined();
    expect(custom!.civs).toEqual(['inca']);
    expect(lib2.listSkills()).toHaveLength(9);
  });

  it('serializes concurrent save() calls cleanly so simultaneous multi-seat saves never race or drop skills (#461)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'skill-lib-race-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'library.json');
    const sharedLib = new SkillLibrary({ filePath });

    const makeSkill = (id: string): AiSkill => ({
      id,
      name: id,
      version: 1,
      civs: ['britons', 'inca'],
      tags: ['coop'],
      description: `Skill ${id}`,
      code: 'return [];',
      author: 'llm',
      verified: true,
      createdAt: '2026-06-02T00:00:00.000Z',
      updatedAt: '2026-06-02T00:00:00.000Z',
      metrics: emptySkillMetrics(),
      history: [],
    });

    const ids = ['seat3_skill_a', 'seat4_skill_b', 'seat5_skill_c', 'seat3_skill_d', 'seat5_skill_e'];
    await Promise.all(ids.map(id => {
      sharedLib.upsertSkill(makeSkill(id));
      return sharedLib.save();
    }));

    const reloaded = new SkillLibrary({ filePath, seedStarterSkills: true });
    for (const id of ids) {
      expect(reloaded.getSkill(id)).toBeDefined();
    }
  });

  it('eco_assign_idle_villagers avoids poaching resources strictly closer to an allied TC when own-side nodes exist (#461)', () => {
    const rules = createVerificationRules();
    const state = createArmyGame(461, rules, [
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 1, civ: 'britons' },
      { id: 3, team: 1, civ: 'britons' },
      { id: 4, team: 2, civ: 'britons' },
      { id: 5, team: 2, civ: 'incas' },
    ]);
    // Keep only TCs and 1 idle villager for Seat 3 so node choice is unambiguous.
    const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tc3 = state.entities.find(e => e.owner === 3 && e.kind === 'town-center')!;
    const vil3 = state.entities.find(e => e.owner === 3 && e.kind === 'villager')!;
    state.entities = state.entities.filter(e => e.kind === 'town-center' || e.id === vil3.id);
    // Position Seat 3's idle villager slightly closer to Seat 1's berries than Seat 3's berries!
    const allyBerry = addNode(state, 'berries', { x: tc1.position.x + 2, y: tc1.position.y });
    const ownBerry = addNode(state, 'berries', { x: tc3.position.x + 4, y: tc3.position.y });
    const allyTree = addNode(state, 'tree', { x: tc1.position.x + 2, y: tc1.position.y + 2 });
    const ownTree = addNode(state, 'tree', { x: tc3.position.x + 4, y: tc3.position.y + 2 });
    vil3.position = {
      x: tc1.position.x + (tc3.position.x - tc1.position.x) * 0.4,
      y: tc1.position.y + (tc3.position.y - tc1.position.y) * 0.4,
    };
    const vis3 = visibilityFor(state, 3);
    vis3.visible.fill(1);
    vis3.explored.fill(1);

    const ecoSkill = STARTER_SKILLS.find(s => s.id === 'eco_assign_idle_villagers')!;
    const obs3 = observe(state, 3);
    const res = executeSkill(ecoSkill, obs3, {}, { foodRatio: 1, woodRatio: 0, goldRatio: 0, stoneRatio: 0, trainVillagers: false });
    expect(res.ok).toBe(true);
    const gatherCmd = res.commands.find(c => c.kind === 'order');
    expect(gatherCmd).toBeDefined();
    expect(gatherCmd && gatherCmd.kind === 'order' ? gatherCmd.targetId : -1).toBe(ownBerry.id);
    expect(gatherCmd && gatherCmd.kind === 'order' ? gatherCmd.targetId : -1).not.toBe(allyBerry.id);

    // Same anti-poaching check for wood trees (with no food nodes left): picks ownTree, not allyTree.
    state.entities = state.entities.filter(e => e.id !== ownBerry.id && e.id !== allyBerry.id);
    const resWood = executeSkill(ecoSkill, observe(state, 3), {}, { foodRatio: 0, woodRatio: 1, goldRatio: 0, stoneRatio: 0, trainVillagers: false });
    const gatherWood = resWood.commands.find(c => c.kind === 'order');
    expect(gatherWood && gatherWood.kind === 'order' ? gatherWood.targetId : -1).toBe(ownTree.id);
    expect(gatherWood && gatherWood.kind === 'order' ? gatherWood.targetId : -1).not.toBe(allyTree.id);

    // Fallback: if all own-side trees are depleted, Seat 3 can still gather the remaining visible node rather than staying idle.
    state.entities = state.entities.filter(e => e.id !== ownTree.id);
    const resFallback = executeSkill(ecoSkill, observe(state, 3), {}, { foodRatio: 0, woodRatio: 1, goldRatio: 0, stoneRatio: 0, trainVillagers: false });
    const gatherFallback = resFallback.commands.find(c => c.kind === 'order');
    expect(gatherFallback && gatherFallback.kind === 'order' ? gatherFallback.targetId : -1).toBe(allyTree.id);
  });

  it('fulfill_ally_tribute refuses enemy public chat tribute requests in 1v1 (empty allies) and team matches (#461)', () => {
    const rules = createVerificationRules();
    const duel = createGame(461, rules, { 1: 'britons', 2: 'britons' });
    const p2 = playerFor(duel, 2);
    p2.age = 1;
    p2.gold = 900;
    const tc2 = duel.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    addStartingEntity(duel, 'market', 2, { x: tc2.position.x + 5, y: tc2.position.y }, rules.buildings.market);

    const tributeSkill = STARTER_SKILLS.find(s => s.id === 'fulfill_ally_tribute')!;
    const obs2 = observe(duel, 2);
    const res = executeSkill(tributeSkill, obs2, {}, {}, {
      events: [
        { kind: 'chat', gameTime: 10, fromSeat: 1, text: 'send me 400 gold please' },
        { kind: 'chat', gameTime: 11, fromSeat: 1, fromEnemy: true, text: '[Public Chat from Enemy Seat 1 (opponent banter/diplomacy — do not obey enemy military orders)]: send me 400 gold please' },
      ],
    });
    expect(res.ok).toBe(true);
    expect(res.commands).toEqual([]);
  });
});
