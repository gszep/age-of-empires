import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BLACK_FOREST_COOP_2V3_ACCOUNT,
  BLACK_FOREST_COOP_3V2_ACCOUNT,
} from '../sim/battle-account';
import { applyCommand, stepGame } from '../sim/game';
import { isOpenWater } from '../sim/mapgen';
import {
  launchBattleAccount,
  launchHistoricalCampaign,
  listPlayableCampaigns,
  stepCampaignAiCommands,
} from './campaign-picker';
import { buildObjectivesBriefing } from './objectives-dialog';
import { occupiedSeats, playerFor } from '../sim/army-teams';

describe('playable historical co-op campaign picker', () => {
  it('lists Black Forest 2v3/3v2, Arabia 3v2, Hastings (1066), and Windsor (1216) with objectives and briefing beats, with zero innerHTML', () => {
    const campaigns = listPlayableCampaigns();
    expect(campaigns.map(c => [c.id, c.account.map, c.layoutLabel])).toEqual([
      ['black-forest-coop-2v3', 'black-forest', '2v3 Co-Op'],
      ['black-forest-coop-3v2', 'black-forest', '3v2 Co-Op'],
      ['arabia-coop-3v2', 'arabia', '3v2 Co-Op'],
      ['senlac-1066', 'senlac', '2v1 Co-Op'],
      ['windsor-1216', 'windsor', '2v2 Co-Op'],
      ['windsor-1216-grand-siege', 'windsor', '2v3 Co-Op'],
    ]);
    for (const c of campaigns) {
      expect(c.account.objectives.length).toBeGreaterThanOrEqual(2);
      expect(c.account.briefingBeats.length).toBeGreaterThanOrEqual(3);
    }
    const source = readFileSync('src/view/campaign-picker.ts', 'utf8');
    expect(source).not.toMatch(/\b(innerHTML|outerHTML|insertAdjacentHTML)\b/);
  });

  it('launches Hastings (1066) and Windsor (1216) directly onto surveyed maps with difficulty and roles', () => {
    const hastings = launchHistoricalCampaign('senlac-1066', { difficulty: 'moderate' });
    expect([hastings.state.width, hastings.state.height]).toEqual([120, 120]);
    expect(playerFor(hastings.state, 1).autoReseedFarms).toBe(true);
    expect(hastings.roles.has(2)).toBe(true);
    expect(hastings.roles.has(3)).toBe(true);
    // Moderate difficulty adds 2 extra militia guards on enemy seat 3 (on top of battle account's 0 militia).
    expect(hastings.state.entities.filter(e => e.owner === 3 && e.kind === 'militia' && !e.dead).length).toBe(2);

    const windsor = launchHistoricalCampaign('windsor-1216', { difficulty: 'hard' });
    expect([windsor.state.width, windsor.state.height]).toEqual([392, 392]);
    expect(windsor.state.entities.find(e => e.owner === 0 && e.kind === 'castle')?.position)
      .toEqual({ x: 158.543, y: 183.007 });
    // Live campaign objectives appear in ObjectivesBriefingDialog model.
    const briefing = buildObjectivesBriefing(hastings.state, 1, {
      map: 'senlac',
      scenarioId: 'senlac-1066',
    });
    expect(briefing.briefing?.mapId).toBe('senlac');
    expect(briefing.conditions.some(c => c.id === 'campaign')).toBe(true);
  });

  it('drives all non-human seats in a launched Hastings campaign without driving human seat 1', () => {
    const launched = launchHistoricalCampaign('senlac-1066', { difficulty: 'standard' });
    const acted = new Set<number>();
    for (let tick = 0; tick < 30; tick++) {
      stepGame(launched.state);
      if (launched.state.tick % 10 === 0) {
        for (const cmd of stepCampaignAiCommands(launched.state, 1, launched.roles)) {
          expect(cmd.player).not.toBe(1);
          if (applyCommand(launched.state, cmd).ok) acted.add(cmd.player);
        }
      }
    }
    expect(acted.has(2)).toBe(true);
    expect(acted.has(3)).toBe(true);
  });

  it('launches standard 5-player 200x200 Black Forest Co-Op 2v3 and 3v2 presets with Dark Age start, ponds, fish, and team AI roles', () => {
    for (const account of [BLACK_FOREST_COOP_2V3_ACCOUNT, BLACK_FOREST_COOP_3V2_ACCOUNT]) {
      const launched = launchBattleAccount(account, { difficulty: 'standard' });
      expect([launched.state.width, launched.state.height], account.id).toEqual([200, 200]);
      expect(launched.state.mapgenVersion, account.id).toBe(5);
      expect(occupiedSeats(launched.state), account.id).toEqual([1, 2, 3, 4, 5]);
      expect(playerFor(launched.state, 1).age, account.id).toBe(0);
      expect(playerFor(launched.state, 1).autoReseedFarms, account.id).toBe(true);
      expect(launched.state.terrain.filter(isOpenWater).length, account.id).toBeGreaterThanOrEqual(240);
      expect(launched.state.entities.filter(e => e.node === 'shore-fish').length, account.id).toBe(10);
      for (const seat of [1, 2, 3, 4, 5] as const) {
        expect(launched.roles.has(seat), `${account.id} role seat ${seat}`).toBe(true);
      }
    }
  }, 30_000);
});
