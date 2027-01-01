import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES } from '../sim/data';
import { createGame } from '../sim/game';
import { WONDER_YEAR_TICKS } from '../sim/wonder';
import { buildObjectivesBriefing, historicalBriefingFor } from './objectives-dialog';
import type { GameState, PlayerId } from '../sim/types';
import { visibilityFor } from '../sim/army-teams';

function addWonderCountdown(state: GameState, owner: PlayerId, ticks: number) {
  const entity = structuredClone(state.entities.find(e => e.kind === 'town-center' && e.owner === owner)!);
  entity.id = state.nextId++;
  entity.kind = 'wonder';
  state.entities.push(entity);
  (state.wonderCountdowns ??= []).push({ entityId: entity.id, owner, finishTick: state.tick + ticks });
  return entity;
}

describe('objectives & historical briefing model', () => {
  it('returns historical campaign briefings for Senlac Hill (1066) and Windsor (1216) only', () => {
    const senlac = historicalBriefingFor('senlac');
    expect(senlac?.title).toBe('Senlac Hill (1066)');
    expect(senlac?.subtitle).toContain('Battle of Hastings');
    expect(senlac?.notes.length).toBeGreaterThanOrEqual(2);

    const windsor = historicalBriefingFor('windsor');
    expect(windsor?.title).toBe('Windsor (1216)');
    expect(windsor?.subtitle).toContain('Siege of Windsor');
    expect(windsor?.geography).toContain('Thames');
    expect(windsor?.notes.length).toBeGreaterThanOrEqual(2);

    expect(historicalBriefingFor('arabia')).toBeUndefined();
    expect(historicalBriefingFor('black-forest')).toBeUndefined();
    expect(historicalBriefingFor(undefined)).toBeUndefined();
  });

  it('builds Conquest, Wonder countdown, and Relic status without mutating state or leaking enemy relics', () => {
    const state = createGame(138, FALLBACK_RULES);
    state.tick = 100;
    state.wonderVictory = true;
    addWonderCountdown(state, 1, WONDER_YEAR_TICKS * 2);

    // Put 1 relic in Player 1's monastery and 2 relics in Player 2's monastery.
    const tc1 = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!;
    const tc2 = state.entities.find(e => e.kind === 'town-center' && e.owner === 2)!;
    const relic = state.entities.find(e => e.kind === 'relic')!;
    tc1.relics = [structuredClone(relic)];
    tc2.relics = [structuredClone(relic), structuredClone(relic)];

    const before = structuredClone(state);
    const model = buildObjectivesBriefing(state, 1, { map: 'senlac' });
    expect(state).toEqual(before);

    expect(model.title).toBe('Objectives');
    expect(model.closeLabel).toBe('Close');
    expect(model.conditions.map(c => c.id)).toEqual(['conquest', 'wonder', 'relics']);
    expect(model.conditions[0].label).toContain('Conquest');
    expect(model.conditions[1].label).toContain('200 Years');
    expect(model.conditions[1].details[0]).toBe('Player 1 — Wonder: 2 Years');
    // Only local player's garrisoned relics are counted (1, never enemy's 2).
    expect(model.conditions[2].label).toBe('Relics: 1 garrisoned in your Monasteries');
    expect(model.briefing?.mapId).toBe('senlac');
  });

  it('shows Regicide King survival status in regicide mode and omits Conquest duplicate', () => {
    const state = createGame(7, FALLBACK_RULES, undefined, 'arabia', 'regicide');
    const alive = buildObjectivesBriefing(state, 1, { map: 'windsor' });
    expect(alive.conditions.map(c => c.id)).toContain('regicide');
    expect(alive.conditions.map(c => c.id)).not.toContain('conquest');
    expect(alive.conditions[0].details[0]).toMatch(/Your King: Alive/);
    expect(alive.briefing?.mapId).toBe('windsor');

    const king = state.entities.find(e => e.owner === 1 && e.kind === 'king')!;
    king.dead = true;
    const fallen = buildObjectivesBriefing(state, 1, { map: 'arabia' });
    expect(fallen.conditions[0].details[0]).toBe('Your King: Fallen');
    expect(fallen.briefing).toBeUndefined();
  });

  it('uses localized owned strings when provided', () => {
    const state = createGame(7, FALLBACK_RULES);
    state.wonderVictory = true;
    const model = buildObjectivesBriefing(state, 1, {
      map: 'arabia',
      strings: {
        '10910': 'Localized Objectives',
        '9249': 'Localized Close',
        '9823': 'Localized Conquest',
        '11436': 'Localized Wonder',
        '11301': 'Timer: %d',
      },
    });
    expect(model.title).toBe('Localized Objectives');
    expect(model.closeLabel).toBe('Localized Close');
    expect(model.conditions[0].label).toBe('Localized Conquest');
    expect(model.conditions[1].label).toBe('Localized Wonder — Timer: 200');
  });

  it('does not leak unexplored enemy-garrisoned or shrouded map relics in fog of war', () => {
    const state = createGame(7, FALLBACK_RULES);
    // Remove all explored/visible flags on relic tiles and give enemy a garrisoned relic in fog.
    for (const e of state.entities) {
      if (e.kind === 'relic') {
        const tile = Math.floor(e.position.y) * state.width + Math.floor(e.position.x);
        visibilityFor(state, 1).explored[tile] = 0;
        visibilityFor(state, 1).visible[tile] = 0;
      }
    }
    const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    const relic = state.entities.find(e => e.kind === 'relic')!;
    enemyTc.relics = [structuredClone(relic)];

    const shrouded = buildObjectivesBriefing(state, 1, { map: 'arabia' });
    expect(shrouded.conditions.some(c => c.id === 'relics')).toBe(false);

    // Exploring a relic tile reveals the Relics objective row cleanly.
    const tile = Math.floor(relic.position.y) * state.width + Math.floor(relic.position.x);
    visibilityFor(state, 1).explored[tile] = 1;
    const revealed = buildObjectivesBriefing(state, 1, { map: 'arabia' });
    expect(revealed.conditions.some(c => c.id === 'relics')).toBe(true);
  });
});
