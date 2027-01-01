import { describe, expect, it } from 'vitest';
import { createArmyGame, type ArmySeatSetup } from './army-scenario';
import {
  assignTeamRoles,
  coopAiCommands,
  planAlliedDefenseCommands,
  planAlliedTributeCommands,
} from './ai-roles';
import { FALLBACK_RULES } from './data';
import { addStartingEntity, applyCommand } from './game';
import { observe } from './observe';
import { updateVisibility } from './visibility';
import { playerFor } from './army-teams';

const CIV = FALLBACK_RULES.civilization.key;

const SEATS_2V1: ArmySeatSetup[] = [
  { id: 1, team: 1, civ: CIV },
  { id: 2, team: 1, civ: CIV },
  { id: 3, team: 2, civ: CIV },
];

const SEATS_3V2: ArmySeatSetup[] = [
  { id: 1, team: 1, civ: CIV },
  { id: 2, team: 1, civ: CIV },
  { id: 3, team: 1, civ: CIV },
  { id: 4, team: 2, civ: CIV },
  { id: 5, team: 2, civ: CIV },
];

describe('co-op AI tactical roles & allied assistance', () => {
  it('assigns deterministic flank/pocket/frontline roles for 1-, 2-, and 3-seat teams', () => {
    const g2v1 = createArmyGame(42, FALLBACK_RULES, SEATS_2V1, { map: 'arabia' });
    const team1Roles = assignTeamRoles(g2v1, 1);
    const team2Roles = assignTeamRoles(g2v1, 2);
    expect([...team1Roles.values()].sort()).toEqual(['flank-archers', 'pocket-boom']);
    expect([...team2Roles.values()]).toEqual(['frontline-infantry']);
    // Determinism across repeated calls.
    expect([...assignTeamRoles(g2v1, 1).entries()]).toEqual([...team1Roles.entries()]);

    const g3v2 = createArmyGame(42, FALLBACK_RULES, SEATS_3V2, { map: 'arabia' });
    expect([...assignTeamRoles(g3v2, 1).values()].sort()).toEqual([
      'flank-archers', 'frontline-infantry', 'pocket-boom',
    ]);
  });

  it('rallies idle military units to defend an ally under visible attack while respecting fog of war', () => {
    const state = createArmyGame(42, FALLBACK_RULES, SEATS_2V1, { map: 'arabia' });
    const allyTc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const selfTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    const enemyTc = state.entities.find(e => e.owner === 3 && e.kind === 'town-center')!;

    // Give seat 2 two idle militia defenders near its own base.
    const d1 = addStartingEntity(state, 'militia', 2, { x: selfTc.position.x + 4, y: selfTc.position.y }, FALLBACK_RULES.units.militia);
    const d2 = addStartingEntity(state, 'militia', 2, { x: selfTc.position.x + 5, y: selfTc.position.y }, FALLBACK_RULES.units.militia);

    // An enemy raider standing far in fog beside enemyTc triggers NO defense rally.
    addStartingEntity(state, 'militia', 3, { x: enemyTc.position.x + 3, y: enemyTc.position.y }, FALLBACK_RULES.units.militia);
    updateVisibility(state);
    expect(planAlliedDefenseCommands(observe(state, 2), 'pocket-boom')).toEqual([]);

    // An enemy raider visible beside ally's TC triggers an immediate rally of seat 2's idle militia.
    const raider = addStartingEntity(state, 'militia', 3, { x: allyTc.position.x + 4, y: allyTc.position.y }, FALLBACK_RULES.units.militia);
    updateVisibility(state);
    const cmds = planAlliedDefenseCommands(observe(state, 2), 'pocket-boom');
    expect(cmds).toHaveLength(1);
    expect(cmds[0]).toMatchObject({
      kind: 'order',
      player: 2,
      targetId: raider.id,
    });
    if (cmds[0].kind === 'order') {
      expect(cmds[0].entityIds).toContain(d1.id);
      expect(cmds[0].entityIds).toContain(d2.id);
    }
    expect(applyCommand(state, cmds[0]).ok).toBe(true);
  });

  it('sends bounded cooldown-gated tribute to a needy ally only when a completed Market and surplus exist', () => {
    const state = createArmyGame(42, FALLBACK_RULES, SEATS_2V1, { map: 'arabia' });
    const selfTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    playerFor(state, 2).food = 700;
    playerFor(state, 2).wood = 700;
    playerFor(state, 2).gold = 700;
    playerFor(state, 1).food = 40;

    // Without a completed Market, no tribute is emitted.
    updateVisibility(state);
    expect(planAlliedTributeCommands(observe(state, 2), {
      role: 'pocket-boom',
      allyResources: { 1: { food: 40, wood: 200, gold: 200 } },
    })).toEqual([]);

    // Add a completed Market for seat 2 -> emits bounded 100-food tribute to ally seat 1.
    addStartingEntity(state, 'market', 2, { x: selfTc.position.x - 5, y: selfTc.position.y }, FALLBACK_RULES.buildings.market);
    updateVisibility(state);
    const obs = observe(state, 2);
    const cmds = planAlliedTributeCommands(obs, {
      role: 'pocket-boom',
      allyResources: { 1: { food: 40, wood: 200, gold: 200 } },
    });
    expect(cmds).toEqual([{
      kind: 'tribute',
      player: 2,
      recipient: 1,
      resource: 'food',
      amount: 100,
    }]);
    expect(applyCommand(state, cmds[0]).ok).toBe(true);
    expect(playerFor(state, 1).food).toBe(140);

    // Cooldown prevents spamming tribute immediately on the next tick.
    expect(planAlliedTributeCommands(observe(state, 2), {
      role: 'pocket-boom',
      allyResources: { 1: { food: 40, wood: 200, gold: 200 } },
      lastTributeTime: obs.time,
      cooldownSeconds: 30,
    })).toEqual([]);

    // Reserve guard prevents draining self below role buffer.
    playerFor(state, 2).food = 350;
    expect(planAlliedTributeCommands(observe(state, 2), {
      role: 'pocket-boom',
      allyResources: { 1: { food: 40, wood: 200, gold: 200 } },
    })).toEqual([]);

    // Unified wrapper produces valid commands on a co-op observation.
    const combined = coopAiCommands(observe(state, 2), { role: 'pocket-boom' });
    expect(Array.isArray(combined)).toBe(true);
  });
});
