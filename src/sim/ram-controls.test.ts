import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, TICK_SECONDS, isUnit, rulesFromManifest, type GameRules } from './data';
import { applyCommand, canGarrison, canRamBoardUnit, createGame, isRamCarrier, planContextCommand, resolveUnitOrder, stepGame } from './game';
import { synchronizationHash } from '../shared/checksum';
import { observe } from './observe';
import { validateCommand } from '../protocol/validate';
import type { BuildingKind, Entity, GameState, UnitKind } from './types';
import { visibilityFor } from './army-teams';

const contentPath = process.env.CIV_PROFILE_CONTENT ?? 'public/imported/aoe2/manifest.json';
const importedRules = existsSync(contentPath) ? rulesFromManifest(JSON.parse(readFileSync(contentPath, 'utf8'))) : undefined;
const modes: [string, GameRules][] = [['fallback', FALLBACK_RULES]];
if (importedRules) modes.push(['imported', importedRules]);

function fixture(rules: GameRules) {
  const state = createGame(418, rules);
  state.entities = state.entities.filter(e => e.owner !== 0);
  state.terrain.fill(0);
  const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  const put = (kind: BuildingKind | UnitKind, dx: number, dy: number): Entity => {
    const rule = isUnit(kind) ? rules.units[kind] : rules.buildings[kind];
    const e: Entity = { id: state.nextId++, kind, owner: 1, hp: rule.hp, maxHp: rule.hp,
      radius: rule.radius, position: { x: tc.position.x + dx, y: tc.position.y + dy },
      activity: 'idle', order: { kind: 'idle' } };
    state.entities.push(e); return e;
  };
  return { state, tc, put };
}
function until(state: GameState, done: () => boolean, limit = 4000) {
  for (let i = 0; i < limit && !done(); i++) stepGame(state);
  expect(done()).toBe(true);
}
function ramKinds(rules: GameRules): UnitKind[] {
  return (Object.keys(rules.units) as UnitKind[]).filter(kind => {
    const u = rules.units[kind];
    return (u.infantryCapacity ?? 0) > 0 && u.datClass === 13 && u.passengerTypes === undefined;
  });
}

describe.each(modes)('%s ram input controls (#418)', (_mode, rules) => {
  it('keeps legacy unmarked orders free of the intent and unchanged', () => {
    const { state, put } = fixture(rules);
    const ram = put('battering-ram', 8, 0);
    const archer = put('archer', 7, 0);
    const worker = put('villager', 7, 1);
    const soldier = put('militia', 7, 2);
    expect(canGarrison(state, archer, ram)).toBe(false);
    expect(canRamBoardUnit(state, archer)).toBe(true);
    const command = planContextCommand(state, 1, [archer], ram.position, ram)!;
    expect(command.kind).toBe('order');
    expect(Object.hasOwn(command, 'boardRam')).toBe(false);
    expect(JSON.stringify(command)).not.toContain('boardRam');
    expect(validateCommand(command)).toBe(true);
    expect(applyCommand(state, command).ok).toBe(true);
    expect(archer.order.kind).toBe('move');
    const workerCommand = planContextCommand(state, 1, [worker], ram.position, ram)!;
    expect(Object.hasOwn(workerCommand, 'boardRam')).toBe(false);
    expect(applyCommand(state, workerCommand).ok).toBe(true);
    expect(worker.order).toEqual({ kind: 'garrison', targetId: ram.id });
    expect(Object.hasOwn(worker.order, 'boardRam')).toBe(false);
    ram.hp = 50;
    expect(resolveUnitOrder(state, put('villager', 6, 0), ram.position, ram)).toEqual({ kind: 'repair', targetId: ram.id });
    expect(resolveUnitOrder(state, put('militia', 6, 1), ram.position, ram)).toEqual({ kind: 'garrison', targetId: ram.id });
    expect(resolveUnitOrder(state, soldier, ram.position, ram, true)).toEqual({ kind: 'garrison', targetId: ram.id, boardRam: true });
  });

  it('boards only eligible foot units with explicit intent and leaves ineligible members alone', () => {
    const { state, put } = fixture(rules);
    const ram = put('battering-ram', 8, 0);
    const archer = put('archer', 7, 0);
    const soldier = put('militia', 7, 1);
    const worker = put('villager', 7, 2);
    const knight = put('knight', 7, 3);
    const monk = put('monk', 7, 4);
    const selected = [knight, monk, archer, soldier, worker];
    const command = planContextCommand(state, 1, selected, ram.position, ram, false, true)!;
    expect(command).toMatchObject({ kind: 'order', boardRam: true, targetId: ram.id });
    expect(validateCommand(command)).toBe(true);
    expect(validateCommand({ ...command, boardRam: false })).toBe(false);
    const before = new Map(selected.map(e => [e.id, structuredClone(e.order)]));
    expect(applyCommand(state, command).ok).toBe(true);
    expect(knight.order).toEqual(before.get(knight.id));
    expect(monk.order).toEqual(before.get(monk.id));
    for (const e of [archer, soldier, worker]) expect(e.order).toEqual({ kind: 'garrison', targetId: ram.id, boardRam: true });
    until(state, () => (ram.garrison?.length ?? 0) === 3);
    expect(new Set(ram.garrison!.map(e => e.id))).toEqual(new Set([archer.id, soldier.id, worker.id]));
    expect(state.entities.some(e => [archer.id, soldier.id, worker.id].includes(e.id))).toBe(false);
    expect(observe(state, 1).entities.find(e => e.id === ram.id)?.hasGarrison).toBe(true);
    expect(observe(state, 1).entities.find(e => e.id === ram.id)?.garrisoned).toBe(3);
    visibilityFor(state, 2).visible.fill(1);
    const seen = observe(state, 2).entities;
    const enemyView = seen.find(e => e.id === ram.id);
    expect(enemyView?.hasGarrison).toBe(true);
    expect(enemyView).not.toHaveProperty('garrisoned');
    expect(seen.some(e => [archer.id, soldier.id, worker.id].includes(e.id))).toBe(false);
    expect(state.entities.some(e => e.id === knight.id || e.id === monk.id)).toBe(true);
  });

  it('carries archers and villagers in every data-defined ram and releases them on land', () => {
    const kinds = ramKinds(rules);
    expect(kinds).toEqual(expect.arrayContaining(['battering-ram', 'capped-ram'] as UnitKind[]));
    for (const kind of kinds) {
      const { state, put } = fixture(rules);
      const ram = put(kind, 8, 0);
      expect(isRamCarrier(state, ram)).toBe(true);
      if (Object.hasOwn(rules.units, 'siege-tower')) {
        const tower = put('siege-tower', 9, 0);
        expect(isRamCarrier(state, tower)).toBe(false);
        expect(canGarrison(state, put('archer', 9, 1), tower, true)).toBe(false);
      }
      const archer = put('archer', 7, 0);
      const worker = put('villager', 7, 1);
      const command = planContextCommand(state, 1, [archer, worker], ram.position, ram, false, true)!;
      expect(validateCommand(command)).toBe(true);
      expect(applyCommand(state, command).ok).toBe(true);
      until(state, () => (ram.garrison?.length ?? 0) === 2);
      const center = { ...ram.position };
      expect(applyCommand(state, { kind: 'ungarrison', player: 1, buildingId: ram.id }).ok).toBe(true);
      expect(ram.garrison).toBeUndefined();
      for (const unit of [archer, worker]) {
        expect(state.entities.some(e => e.id === unit.id)).toBe(true);
        expect(Math.hypot(unit.position.x - center.x, unit.position.y - center.y)).toBeLessThan(6);
      }
    }
  });

  it('refuses invalid, full, foreign, dead, non-ram and self targets without mutating state', () => {
    const { state, put } = fixture(rules);
    const ram = put('battering-ram', 8, 0);
    const archer = put('archer', 7, 0);
    const knight = put('knight', 7, 1);
    const enemyRam = put('battering-ram', 9, 0); enemyRam.owner = 2;
    const deadRam = put('battering-ram', 10, 0); deadRam.dead = true;
    const tower = put('siege-tower', 11, 0);
    const house = put('house', 12, 0);
    const snapshot = () => JSON.stringify(state);
    const base = { kind: 'order' as const, player: 1 as const, entityIds: [archer.id], target: { x: ram.position.x, y: ram.position.y }, boardRam: true as const };
    const noTarget: any = { ...base }; delete noTarget.targetId;
    const foreignReason = (applyCommand(state, { ...base, targetId: enemyRam.id }) as any).reason;
    for (const bad of [
      { ...base, targetId: enemyRam.id },
      { ...base, targetId: deadRam.id },
      { ...base, targetId: tower.id },
      { ...base, targetId: house.id },
      { ...base, targetId: 999999 },
      noTarget,
      { ...base, targetId: ram.id, target: { x: Number.NaN, y: 0 } },
      { ...base, targetId: ram.id, entityIds: [ram.id] },
      { ...base, targetId: ram.id, entityIds: [knight.id] },
    ]) {
      const before = snapshot();
      const result = applyCommand(state, bad) as any;
      expect(result.ok).toBe(false);
      if ([enemyRam.id, deadRam.id, tower.id, house.id, 999999].includes(bad.targetId as number)) expect(result.reason).toBe(foreignReason);
      expect(snapshot()).toBe(before);
    }
    expect(foreignReason).toBe('target is not an owned ram');
    const full = fixture(rules);
    const fullRam = full.put('battering-ram', 8, 0);
    const fullArcher = full.put('archer', 7, 0);
    const capacity = rules.units['battering-ram'].infantryCapacity!;
    fullRam.garrison = Array.from({ length: capacity }, (_, i) => ({ ...fullArcher, id: 90000 + i }));
    const beforeFull = JSON.stringify(full.state);
    const refused = applyCommand(full.state, { ...base, entityIds: [fullArcher.id], target: fullRam.position, targetId: fullRam.id });
    expect(refused).toEqual({ ok: false, reason: 'ram is full' });
    expect(JSON.stringify(full.state)).toBe(beforeFull);
  });

  it('ignores non-owned actors and refuses foreign/missing/dead carriers identically', () => {
    const { state, put } = fixture(rules);
    const ram = put('battering-ram', 8, 0);
    const archer = put('archer', 7, 0);
    const enemyArcher = put('archer', 7, 1); enemyArcher.owner = 2;
    const base = { kind: 'order' as const, player: 1 as const, target: { x: ram.position.x, y: ram.position.y }, targetId: ram.id, boardRam: true as const };
    const enemyBefore = structuredClone(enemyArcher.order);
    expect(applyCommand(state, { ...base, entityIds: [archer.id, enemyArcher.id] })).toEqual({ ok: true });
    expect(enemyArcher.order).toEqual(enemyBefore);
    expect(archer.order).toEqual({ kind: 'garrison', targetId: ram.id, boardRam: true });
    const other = fixture(rules);
    const oRam = other.put('battering-ram', 8, 0);
    const oEnemy = other.put('archer', 7, 0); oEnemy.owner = 2;
    const before = JSON.stringify(other.state);
    expect(applyCommand(other.state, { ...base, entityIds: [oEnemy.id], targetId: oRam.id, target: oRam.position }).ok).toBe(false);
    expect(JSON.stringify(other.state)).toBe(before);
  });

  it('never plans a rally or a combat reset from a forced boarding request', () => {
    const { state, tc, put } = fixture(rules);
    const ram = put('battering-ram', 8, 0);
    const tower = put('watch-tower', 5, 3);
    const knight = put('knight', 6, 3);
    const archer = put('archer', 7, 0);
    const enemy = put('battering-ram', 10, 0); enemy.owner = 2;
    for (const actor of [tower, knight]) {
      actor.order = { kind: 'attack', targetId: enemy.id };
      actor.attackWindup = 2;
    }
    const before = JSON.stringify(state);
    for (const selection of [[tc], [tower], [knight], [ram], [tc, knight]]) {
      expect(planContextCommand(state, 1, selection, ram.position, ram, false, true)).toBeUndefined();
    }
    for (const target of [undefined, tc, enemy]) {
      expect(planContextCommand(state, 1, [archer], ram.position, target, false, true)).toBeUndefined();
    }
    expect(JSON.stringify(state)).toBe(before);
  });

  it('overflows one available slot without retasking the extra arrival', () => {
    const { state, put } = fixture(rules);
    const ram = put('battering-ram', 8, 0);
    const cap = rules.units['battering-ram'].infantryCapacity!;
    const archers = Array.from({ length: 2 }, (_, i) => put('archer', 7, i * 0.4));
    ram.garrison = Array.from({ length: cap - 1 }, (_, i) => ({ ...archers[0], id: 93000 + i }));
    const command = planContextCommand(state, 1, archers, ram.position, ram, false, true)!;
    expect(command).toMatchObject({ kind: 'order', boardRam: true });
    expect(applyCommand(state, command).ok).toBe(true);
    until(state, () => (ram.garrison?.length ?? 0) === cap);
    for (let i = 0; i < 20; i++) stepGame(state);
    const inside = new Set(ram.garrison!.map(e => e.id));
    expect(archers.filter(e => inside.has(e.id))).toHaveLength(1);
    const extra = archers.find(e => !inside.has(e.id))!;
    expect(extra.order.kind).toBe('idle');
    expect(state.entities.includes(extra)).toBe(true);
  });

  it('queues without clearing active windup or bell work, and stop/replacement cancels boarding', () => {
    const { state, put } = fixture(rules);
    const ram = put('battering-ram', 8, 0);
    const archer = put('archer', 7, 0);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    archer.order = { kind: 'attack', targetId: 12345 };
    archer.attackWindup = 3;
    archer.bellReturn = { townCenterId: tc.id, order: { kind: 'move', target: { x: archer.position.x + 2, y: archer.position.y } } };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [archer.id], target: ram.position, targetId: ram.id, boardRam: true, queue: true })).toEqual({ ok: true });
    expect(archer.attackWindup).toBe(3);
    expect(archer.bellReturn).toBeDefined();
    expect(archer.order.kind).toBe('attack');
    expect(archer.orderQueue).toHaveLength(1);
    expect(archer.orderQueue![0]).toMatchObject({ boardRam: true, targetId: ram.id });
    expect(applyCommand(state, { kind: 'stop', player: 1, entityIds: [archer.id] }).ok).toBe(true);
    expect(archer.order.kind).toBe('idle');
    expect(archer.orderQueue).toBeUndefined();
    expect(archer.bellReturn).toBeUndefined();
    archer.bellReturn = { townCenterId: tc.id, order: { kind: 'move', target: { x: archer.position.x + 2, y: archer.position.y } } };
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [archer.id], target: ram.position, targetId: ram.id, boardRam: true }).ok).toBe(true);
    expect(archer.bellReturn).toBeUndefined();
    expect(archer.attackWindup).toBeUndefined();
    expect(archer.order).toEqual({ kind: 'garrison', targetId: ram.id, boardRam: true });
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [archer.id], target: { x: archer.position.x + 3, y: archer.position.y } }).ok).toBe(true);
    expect(archer.order.kind).toBe('move');
    expect(Object.hasOwn(archer.order, 'boardRam')).toBe(false);
    expect(archer.orderQueue).toBeUndefined();
  });

  it('returns on invalid queued boarding so auto-acquire cannot eat the next waypoint', () => {
    const { state, put } = fixture(rules);
    visibilityFor(state, 1).visible.fill(1);
    const ram = put('battering-ram', 8, 0);
    const archer = put('archer', 7, 0);
    const cap = rules.units['battering-ram'].infantryCapacity!;
    ram.garrison = Array.from({ length: cap }, (_, i) => ({ ...archer, id: 94000 + i }));
    const enemy = put('militia', 7, 2); enemy.owner = 2;
    const waypoint = { x: archer.position.x + 3, y: archer.position.y };
    archer.orderQueue = [{ target: { ...ram.position }, targetId: ram.id, boardRam: true }, { target: waypoint }];
    state.tick = 9; // next step is tick 10, the auto-acquire cadence
    stepGame(state);
    expect(archer.order.kind).not.toBe('attack');
    expect(archer.orderQueue).toHaveLength(1);
    stepGame(state);
    expect(archer.order).toEqual({ kind: 'move', target: waypoint });
    expect(archer.orderQueue).toBeUndefined();
  });

  it('appends Shift-boarding during the idle tick between actual waypoints', () => {
    const { state, put } = fixture(rules);
    const ram = put('capped-ram', 10, 0);
    const archer = put('archer', 6, 0);
    const second = { x: archer.position.x + 2, y: archer.position.y };
    const route = { kind: 'order' as const, player: 1 as const, entityIds: [archer.id] };
    expect(applyCommand(state, { ...route, target: { ...archer.position } }).ok).toBe(true);
    expect(applyCommand(state, { ...route, target: second, queue: true }).ok).toBe(true);
    until(state, () => archer.order.kind === 'idle');
    expect(archer.orderQueue).toEqual([{ target: second }]);
    const board = planContextCommand(state, 1, [archer], ram.position, ram, true, true)!;
    expect(applyCommand(state, board)).toEqual({ ok: true });
    expect(archer.order.kind).toBe('idle');
    expect(archer.orderQueue).toEqual([{ target: second }, { target: ram.position, targetId: ram.id, boardRam: true }]);
    stepGame(state);
    expect(archer.order).toEqual({ kind: 'move', target: second });
    until(state, () => ram.garrison?.[0]?.id === archer.id);
  });

  it('keeps a pending boarding click when Shift adds a fallback waypoint at handoff', () => {
    const { state, put } = fixture(rules);
    const ram = put('battering-ram', 10, 0);
    const archer = put('archer', 6, 0);
    archer.order = { kind: 'move', target: { ...archer.position } };
    expect(applyCommand(state, planContextCommand(state, 1, [archer], ram.position, ram, true, true)!).ok).toBe(true);
    stepGame(state);
    expect(archer.order.kind).toBe('idle');
    const fallback = { x: archer.position.x, y: archer.position.y + 3 };
    expect(applyCommand(state, planContextCommand(state, 1, [archer], fallback, undefined, true)!).ok).toBe(true);
    expect(archer.orderQueue).toEqual([{ target: ram.position, targetId: ram.id, boardRam: true }, { target: fallback }]);
    ram.owner = 2;
    stepGame(state);
    expect(archer.order.kind).toBe('idle');
    stepGame(state);
    expect(archer.order).toEqual({ kind: 'move', target: fallback });
  });

  it('discards a missing, dead or captured queued target without walking or attacking', () => {
    for (const change of ['removed', 'dead', 'captured']) {
      const { state, put } = fixture(rules);
      const ram = put('battering-ram', 10, 0);
      const archer = put('archer', 6, 0);
      const position = { ...archer.position };
      archer.order = { kind: 'move', target: position };
      expect(applyCommand(state, planContextCommand(state, 1, [archer], ram.position, ram, true, true)!).ok).toBe(true);
      stepGame(state);
      expect(archer.order.kind).toBe('idle');
      if (change === 'removed') state.entities = state.entities.filter(e => e !== ram);
      if (change === 'dead') ram.dead = true;
      if (change === 'captured') ram.owner = 2;
      stepGame(state);
      expect(archer.order.kind).toBe('idle');
      expect(archer.orderQueue).toBeUndefined();
      expect(archer.position).toEqual(position);
    }
  });

  it('queues explicit intent, revalidates at dequeue and admission, and stays deterministic through JSON', () => {
    const { state, put } = fixture(rules);
    const ram = put('battering-ram', 8, 0);
    const archer = put('archer', 7, 0);
    expect(applyCommand(state, { kind: 'order', player: 1, entityIds: [archer.id], target: { x: archer.position.x + 4, y: archer.position.y } }).ok).toBe(true);
    const queued = { kind: 'order' as const, player: 1 as const, entityIds: [archer.id], target: { x: ram.position.x, y: ram.position.y }, targetId: ram.id, boardRam: true as const, queue: true };
    expect(validateCommand(queued)).toBe(true);
    expect(applyCommand(state, queued).ok).toBe(true);
    expect(archer.orderQueue).toHaveLength(1);
    expect(archer.orderQueue![0].boardRam).toBe(true);
    expect(Object.keys(archer.orderQueue![0]).sort()).toEqual(['boardRam', 'target', 'targetId']);
    const clone = JSON.parse(JSON.stringify(state)) as GameState;
    until(state, () => (ram.garrison?.length ?? 0) === 1);
    until(clone, () => (clone.entities.find(e => e.id === ram.id)?.garrison?.length ?? 0) === 1);
    expect(synchronizationHash(state)).toBe(synchronizationHash(clone));
    const legacy = fixture(rules);
    const lram = legacy.put('battering-ram', 8, 0);
    const larcher = legacy.put('archer', 7, 0);
    expect(applyCommand(legacy.state, { kind: 'order', player: 1, entityIds: [larcher.id], target: { x: larcher.position.x + 4, y: larcher.position.y } }).ok).toBe(true);
    expect(applyCommand(legacy.state, { kind: 'order', player: 1, entityIds: [larcher.id], target: lram.position, targetId: lram.id, queue: true }).ok).toBe(true);
    expect(Object.hasOwn(legacy.state.entities.find(e => e.id === larcher.id)!.orderQueue![0], 'boardRam')).toBe(false);
    until(legacy.state, () => !larcher.orderQueue);
    expect(larcher.order).toEqual({ kind: 'move', target: lram.position });
    expect(lram.garrison).toBeUndefined();
    const cap = rules.units['battering-ram'].infantryCapacity!;
    const deq = fixture(rules);
    const dRam = deq.put('battering-ram', 8, 0);
    const dArcher = deq.put('archer', 7, 0);
    dRam.garrison = Array.from({ length: cap }, (_, i) => ({ ...dArcher, id: 91000 + i }));
    dArcher.orderQueue = [{ target: { ...dRam.position }, targetId: dRam.id, boardRam: true }];
    const pos = { ...dArcher.position };
    stepGame(deq.state);
    expect(dArcher.order.kind).toBe('idle');
    expect(dArcher.position).toEqual(pos);
    expect(dRam.garrison).toHaveLength(cap);
    const adm = fixture(rules);
    const aRam = adm.put('battering-ram', 8, 0);
    const aArcher = adm.put('archer', 7, 0);
    aRam.garrison = Array.from({ length: cap }, (_, i) => ({ ...aArcher, id: 92000 + i }));
    aArcher.order = { kind: 'garrison', targetId: aRam.id, boardRam: true };
    stepGame(adm.state);
    expect(aArcher.order.kind).toBe('idle');
    expect(aRam.garrison!.some(e => e.id === aArcher.id)).toBe(false);
  });

  it('keeps siege tower, transport and building masks and type-44 foot gunners intact', () => {
    const { state, put } = fixture(rules);
    const ram = put('battering-ram', 8, 0);
    const house = put('house', 8, 2);
    const tower = put('siege-tower', 9, 0);
    const archer = put('archer', 7, 0);
    expect(canGarrison(state, archer, house)).toBe(false);
    expect(canGarrison(state, archer, house, true)).toBe(false);
    expect(isRamCarrier(state, tower)).toBe(false);
    expect(canGarrison(state, archer, tower, true)).toBe(false);
    if (Object.hasOwn(rules.units, 'transport-ship')) {
      const ship = put('transport-ship', 9, 1);
      expect(canGarrison(state, archer, ship, true)).toBe(false);
    }
    const gunnerKind = (Object.keys(rules.units) as UnitKind[]).find(kind => rules.units[kind].datClass === 44);
    const gunner = put(gunnerKind ?? 'archer', 7, 1);
    // No gunner in the open roster: exercise the class via a conversion
    // snapshot there, and use the real unit when present in the profile.
    if (!gunnerKind) gunner.convertedRules = { ...rules.units.archer, datClass: 44 };
    expect(canRamBoardUnit(state, gunner)).toBe(true);
    expect(canGarrison(state, gunner, ram)).toBe(true);
    expect(canGarrison(state, gunner, ram, true)).toBe(true);
    expect(applyCommand(state, planContextCommand(state, 1, [gunner], ram.position, ram, false, true)!).ok).toBe(true);
    until(state, () => ram.garrison?.[0]?.id === gunner.id);
    expect(applyCommand(state, { kind: 'ungarrison', player: 1, buildingId: ram.id }).ok).toBe(true);
    expect(state.entities).toContain(gunner);
  });

  it('counts only infantry in actual travel and building damage after explicit boarding', () => {
    const { state, put } = fixture(rules);
    state.elevation.fill(0);
    const ram = put('battering-ram', 8, 0);
    const crew = [put('archer', 7, 0), put('villager', 7, 1), put('militia', 7, 2)];
    expect(applyCommand(state, planContextCommand(state, 1, crew, ram.position, ram, false, true)!).ok).toBe(true);
    until(state, () => ram.garrison?.length === crew.length);
    const start = ram.position = { x: 50.5, y: 50.5 };
    const empty = JSON.parse(JSON.stringify(state)) as GameState;
    const control = empty.entities.find(e => e.id === ram.id)!;
    expect(applyCommand(empty, { kind: 'ungarrison', player: 1, buildingId: ram.id }).ok).toBe(true);
    empty.entities = empty.entities.filter(e => !crew.some(c => c.id === e.id));
    const move = { kind: 'order' as const, player: 1 as const, entityIds: [ram.id], target: { ...start, x: start.x + 10 } };
    expect(applyCommand(state, move).ok && applyCommand(empty, move).ok).toBe(true);
    for (let i = 0; i < 40; i++) { stepGame(state); stepGame(empty); }
    const bonus = rules.units['battering-ram'].infantryCrew!;
    expect(ram.position.x - control.position.x).toBeCloseTo(40 * TICK_SECONDS * bonus.speed, 5);
    const house = put('house', 0, 0);
    house.owner = 2; house.position = { x: ram.position.x + 1.5, y: ram.position.y };
    const other = structuredClone(house); empty.entities.push(other);
    const attack = { ...move, target: house.position, targetId: house.id };
    expect(applyCommand(state, attack).ok && applyCommand(empty, attack).ok).toBe(true);
    until(state, () => house.hp < house.maxHp);
    until(empty, () => other.hp < other.maxHp);
    expect(other.hp - house.hp).toBe(bonus.buildingAttack);
  });

  if (_mode === 'imported') {
    it('includes the imported Siege Ram dat-unit-548 in the ram family', () => {
      expect(Object.hasOwn(rules.units, 'dat-unit-548')).toBe(true);
      expect(ramKinds(rules)).toContain('dat-unit-548');
    });
  }
});

(importedRules ? describe : describe.skip)('imported Siege Ram (#418)', () => {
  it('boards and unloads dat-unit-548 explicitly with archers, villagers and infantry', () => {
    const rules = importedRules!;
    expect(Object.hasOwn(rules.units, 'dat-unit-548')).toBe(true);
    const { state, put } = fixture(rules);
    const ram = put('dat-unit-548', 8, 0);
    expect(isRamCarrier(state, ram)).toBe(true);
    expect(rules.units['dat-unit-548'].infantryCapacity).toBe(6);
    const archer = put('archer', 7, 0);
    const worker = put('villager', 7, 1);
    const soldier = put('militia', 7, 2);
    const command = planContextCommand(state, 1, [archer, worker, soldier], ram.position, ram, false, true)!;
    expect(validateCommand(command)).toBe(true);
    expect(applyCommand(state, command).ok).toBe(true);
    until(state, () => (ram.garrison?.length ?? 0) === 3);
    expect(new Set(ram.garrison!.map(e => e.id))).toEqual(new Set([archer.id, worker.id, soldier.id]));
    expect(applyCommand(state, { kind: 'ungarrison', player: 1, buildingId: ram.id }).ok).toBe(true);
    expect(ram.garrison).toBeUndefined();
    for (const unit of [archer, worker, soldier]) expect(state.entities.some(e => e.id === unit.id)).toBe(true);
  });
});
