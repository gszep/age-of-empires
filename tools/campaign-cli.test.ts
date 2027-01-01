import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCampaignCli } from './campaign-cli.mjs';

describe('headless historical campaign CLI', () => {
  it('lists built-in accounts and exports + verifies a starter template round-trip', () => {
    const list = runCampaignCli(['--list']);
    expect(list.exitCode).toBe(0);
    expect(list.payload.accounts.map((a: { id: string }) => a.id)).toEqual([
      'arabia-coop-3v2', 'hastings-1066', 'windsor-1216', 'windsor-1216-grand-siege',
    ]);

    const dir = mkdtempSync(join(tmpdir(), 'oel-campaign-cli-'));
    try {
      const outPath = join(dir, 'hastings.json');
      const exp = runCampaignCli(['--export', 'hastings-1066', '--out', outPath]);
      expect(exp.exitCode).toBe(0);
      expect(exp.payload.exported).toBe('hastings-1066');

      const verified = runCampaignCli([
        '--verify', outPath, '--ticks', '20', '--difficulty', 'moderate', '--seed', '1066',
      ]);
      expect(verified.exitCode).toBe(0);
      expect(verified.payload.ok).toBe(true);
      expect([verified.payload.width, verified.payload.height]).toEqual([120, 120]);
      expect(verified.payload.commandsAppliedBySeat[1]).toBeGreaterThan(0);
      expect(verified.payload.commandsAppliedBySeat[2]).toBeGreaterThan(0);
      expect(verified.payload.commandsAppliedBySeat[3]).toBeGreaterThan(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('verifies Windsor (1216) directly on surveyed 392x392 geography at Hard difficulty', () => {
    const res = runCampaignCli([
      '--verify', 'windsor-1216', '--ticks', '20', '--difficulty', 'hard', '--seed', '1216',
    ]);
    expect(res.exitCode).toBe(0);
    expect(res.payload.ok).toBe(true);
    expect([res.payload.width, res.payload.height]).toEqual([392, 392]);
    for (const seat of [1, 2, 3, 4]) {
      expect(res.payload.commandsAppliedBySeat[seat], `seat ${seat}`).toBeGreaterThan(0);
    }

    // Full 5-seat (2v3) Grand Siege of Windsor on surveyed 392x392 geography for 60 ticks.
    const grand = runCampaignCli([
      '--verify', 'windsor-1216-grand-siege', '--ticks', '60', '--difficulty', 'standard', '--seed', '1217',
    ]);
    expect(grand.exitCode).toBe(0);
    expect(grand.payload.ok).toBe(true);
    expect([grand.payload.width, grand.payload.height]).toEqual([392, 392]);
    for (const seat of [1, 2, 3, 4, 5]) {
      expect(grand.payload.commandsAppliedBySeat[seat], `2v3 seat ${seat}`).toBeGreaterThan(0);
    }
  });

  it('fails closed with exit code 2 on invalid CLI flags, unknown IDs, and hostile JSON files', () => {
    expect(runCampaignCli([]).exitCode).toBe(2);
    expect(runCampaignCli(['--list', '--verify', 'hastings-1066']).exitCode).toBe(2);
    expect(runCampaignCli(['--export', 'unknown', '--out', '/tmp/x.json']).exitCode).toBe(2);
    expect(runCampaignCli(['--verify', 'hastings-1066', '--difficulty', 'impossible']).exitCode).toBe(2);

    const dir = mkdtempSync(join(tmpdir(), 'oel-campaign-cli-bad-'));
    try {
      const badFile = join(dir, 'polluted.json');
      writeFileSync(badFile, '{"__proto__": {"x": 1}, "id": "bad"}', 'utf8');
      const res = runCampaignCli(['--verify', badFile]);
      expect(res.exitCode).toBe(2);
      expect(res.payload.ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
