import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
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
});
