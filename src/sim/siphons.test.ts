import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { rulesFromManifest } from './data';
import { activateAutomaticTechnologies, applyCommand, createGame, stepGame } from './game';
import { checksumState } from './checksum';
import { observe } from './observe';
import { updateVisibility } from './visibility';
import { addRelic } from './relics';
import type { Entity, GameState, UnitKind } from './types';
import { playerFor } from './army-teams';

const path = process.env.CIV_PROFILE_CONTENT ?? 'public/imported/aoe2/manifest.json';
if (process.env.CIV_PROFILE_CONTENT && !existsSync(path)) throw new Error(`Requested Siphons fixture not found: ${path}`);
const owned = existsSync(path) ? rulesFromManifest(JSON.parse(readFileSync(path, 'utf8'))) : undefined;
function fixture() {
  const s = createGame(909, structuredClone(owned!));
  s.entities = s.entities.filter(e => e.kind === 'town-center');
  s.terrain = s.terrain.map(() => 0); s.elevation.fill(0);
  for (let y = 30; y < 60; y++) for (let x = 30; x < 60; x++) s.terrain[y * s.width + x] = 1;
  Object.assign(playerFor(s, 1), { age: 3, food: 10000, wood: 10000, gold: 10000, stone: 10000 });
  const r = s.rules.buildings.university;
  const university: Entity = { id: s.nextId++, kind: 'university', owner: 1, position: { x: 25, y: 25 },
    hp: r.hp, maxHp: r.hp, radius: r.radius, activity: 'idle', order: { kind: 'idle' } };
  s.entities.push(university); activateAutomaticTechnologies(s);
  const unit = (kind: UnitKind, owner: 1 | 2, x: number, y: number) => {
    const rule = s.rules.units[kind];
    const e: Entity = { id: s.nextId++, kind, owner, position: { x, y }, hp: 10000, maxHp: 10000,
      radius: rule.radius, order: { kind: 'idle' }, activity: 'idle' }; s.entities.push(e); return e;
  };
  return { s, university, unit };
}
const run = (s: GameState, n: number) => { for (let i = 0; i < n; i++) stepGame(s); };

describe.skipIf(!owned)('owned Siphons outcomes', () => {
  it.each(['dock', 'transport-ship'] as const)('preserves charge against buildings but spends it against ships: %s, including JSON continuation', kind => {
    const { s, university, unit } = fixture();
    const [key, tech] = Object.entries(s.rules.technologies).find(([, t]) => t.techId === 909)!;
    expect(applyCommand(s, { kind: 'research', player: 1, buildingId: university.id, tech: key })).toEqual({ ok: true });
    run(s, tech.researchSeconds * 20 + 1);
    expect(playerFor(s, 1).researched).toContain(key);
    const ship = unit('fire-ship', 1, 40, 40);
    ship.charge = 1;
    const target = kind === 'transport-ship' ? unit(kind, 2, 43.5, 40.5) : (() => {
      const r = s.rules.buildings.dock;
      const dock: Entity = { id: s.nextId++, kind, owner: 2, position: { x: 43.5, y: 40.5 },
        hp: r.hp, maxHp: r.hp, radius: r.radius, activity: 'idle', order: { kind: 'idle' } };
      s.entities.push(dock); return dock;
    })();
    updateVisibility(s);
    expect(applyCommand(s, { kind: 'order', player: 1, entityIds: [ship.id], target: target.position, targetId: target.id })).toEqual({ ok: true });
    const copy = JSON.parse(JSON.stringify(s)) as GameState;
    let spent = false, launchedCharge = false;
    for (let i = 0; i < 200; i++) {
      stepGame(s); stepGame(copy);
      spent ||= ship.charge < 1;
      launchedCharge ||= s.projectiles.some(p => p.shooterId === ship.id && p.art === 'fire-charge');
      expect(checksumState(copy)).toBe(checksumState(s));
    }
    // Positive ordinary damage prevents a failed attack/path from proving immunity.
    expect(target.hp).toBeLessThan(target.maxHp);
    expect(spent).toBe(kind === 'transport-ship');
    expect(launchedCharge).toBe(kind === 'transport-ship');
    if (kind === 'dock') expect(ship.charge).toBe(1);
    else expect(ship.charge).toBeLessThan(1);
  });

  it('research enables one extra explosive shot, damages a bystander and replays flight/impact/recharge through JSON', () => {
    const { s, university, unit } = fixture();
    const entry = Object.entries(s.rules.technologies).find(([, t]) => t.techId === 909);
    expect(entry, 'Siphons must be offered by the published Briton profile').toBeDefined();
    const [key, tech] = entry!;
    expect(applyCommand(s, { kind: 'research', player: 1, buildingId: university.id, tech: key })).toEqual({ ok: true });
    run(s, tech.researchSeconds * 20 + 1);
    expect(playerFor(s, 1).researched).toContain(key);
    // Stage the combat after research, so the ships do not spend the entire
    // research interval fighting and separating before the measured shot.
    const ship = unit('fire-ship', 1, 40, 40);
    // A shore target leaves the neighbouring ship strictly inside splash.
    // Two radius0.5 galleys separate to exactly1 tile, the splash boundary;
    // floating-point tie direction must not decide this damage assertion.
    s.terrain = s.terrain.slice(); s.terrain[40 * s.width + 43] = 0;
    const target = unit('villager', 2, 43.5, 40.5), nearby = unit('galley', 2, 43.5, 41.4);
    const relic = addRelic(s, { x: 43, y: 40.5 });
    run(s, 1);
    expect(applyCommand(s, { kind: 'order', player: 1, entityIds: [ship.id], target: target.position, targetId: target.id }).ok).toBe(true);
    for (let i = 0; i < 100 && !s.projectiles.some(p => p.art === 'fire-charge'); i++) stepGame(s);
    expect(s.projectiles.filter(p => p.art === 'fire-charge')).toHaveLength(1);
    expect(ship.charge).toBeLessThan(.01);
    expect(observe(s, 1).entities.find(e => e.id === ship.id)?.charge?.maximum).toBe(1);
    applyCommand(s, { kind: 'stop', player: 1, entityIds: [ship.id] });
    const copy = JSON.parse(JSON.stringify(s)) as GameState;
    run(s, 25); run(copy, 25);
    expect(nearby.hp).toBeLessThan(nearby.maxHp);
    expect(relic.hp).toBe(relic.maxHp); expect(relic.dead).not.toBe(true);
    expect(s.projectiles.some(p => p.impact?.effect === 'impact_grenade')).toBe(true);
    expect(checksumState(copy)).toBe(checksumState(s));
    run(s, 475); run(copy, 475);
    expect(ship.charge).toBe(1); expect(checksumState(copy)).toBe(checksumState(s));
    expect(s.projectiles.some(p => p.art === 'fire-charge')).toBe(false);
  });

  it('does not grant the unresearched opponent a charge attack', () => {
    const { s, university, unit } = fixture();
    const [key, tech] = Object.entries(s.rules.technologies).find(([, t]) => t.techId === 909)!;
    expect(applyCommand(s, { kind: 'research', player: 1, buildingId: university.id, tech: key })).toEqual({ ok: true });
    run(s, tech.researchSeconds * 20 + 1);
    const ship = unit('fire-ship', 2, 40, 40), target = unit('galley', 1, 42, 40);
    run(s, 1);
    expect(applyCommand(s, { kind: 'order', player: 2, entityIds: [ship.id], target: target.position, targetId: target.id }).ok).toBe(true);
    run(s, 150);
    expect(s.projectiles.some(p => p.art === 'fire-charge')).toBe(false);
    expect(ship.charge).toBeUndefined();
  });
});
