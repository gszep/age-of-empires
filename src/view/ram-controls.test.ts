import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, isBuilding } from '../sim/data';
import { applyCommand, createGame, isRamCarrier, planContextCommand } from '../sim/game';
import { validateCommand } from '../protocol/validate';
import type { BuildingKind, Entity, EntityKind, GameState, UnitKind } from '../sim/types';
import type { HotkeyProfile, ImportedHotkey } from './assets';
import {
  dedupeBindingHotkeys, placeCommands, ramGarrisonButton, ramGarrisonIcon,
  ramUngarrisonChoice, resolveCommandBinding,
} from './command-grid';
import { contextCursor } from './cursors';
import { matchEnabledCommandHotkey } from './command-help';
import { dispatchPointerOrders, hasGroundMove, planPointerOrders } from './move-feedback';

function add(state: GameState, kind: EntityKind, owner: Entity['owner'], extra: Partial<Entity> = {}): Entity {
  const rule = isBuilding(kind) ? state.rules.buildings[kind as BuildingKind] : state.rules.units[kind as UnitKind];
  const entity: Entity = { id: state.nextId++, kind, owner, position: { x: 40.5, y: 50.5 },
    hp: rule.hp, maxHp: rule.hp, radius: rule.radius, activity: 'idle', order: { kind: 'idle' }, ...extra };
  state.entities.push(entity);
  return entity;
}
const profile = (names: HotkeyProfile['names'], actions: HotkeyProfile['actions'] = {}, commands: HotkeyProfile['commands'] = {}): HotkeyProfile =>
  ({ names, actions, commands });

describe('ram controls in the production command grid and cursor', () => {
  it('offers the Garrison action with distinct inward-arrow art in the free fourth cell', () => {
    const button = ramGarrisonButton(true);
    expect(button).toMatchObject({ id: 'garrison', label: 'Garrison', slot: 4, enabled: true });
    expect(button?.icon).toBe(ramGarrisonIcon());
    expect(button?.icon).toContain('data:image/svg+xml');
    expect(ramGarrisonButton(true, { icon: 'url(custom)' })?.icon).toBe('url(custom)');
    expect(ramGarrisonButton(false)).toBeUndefined();
    const cells = placeCommands([
      { id: 'page-economic', slot: 1 }, { id: 'page-military', slot: 2 }, { id: 'repair', slot: 3 },
      { id: 'stop', slot: 10 }, button!,
    ]);
    expect(cells[0]?.id).toBe('page-economic');
    expect(cells[1]?.id).toBe('page-military');
    expect(cells[2]?.id).toBe('repair');
    expect(cells[3]?.id).toBe('garrison');
    expect(cells[9]?.id).toBe('stop');
    const buildPage = placeCommands([{ id: 'build-house', slot: 1 }, { id: 'build-farm', slot: 2 }, { id: 'page-back', slot: 15 }]);
    expect(buildPage[0]?.id).toBe('build-house');
    expect(buildPage[1]?.id).toBe('build-farm');
    expect(buildPage[14]?.id).toBe('page-back');
  });

  it('keeps generic occupied carriers, loaded ram, transport, relic monk and building faces', () => {
    expect(ramUngarrisonChoice({ ram: false, transport: false, monk: false, buildingGarrison: false, carrier: true }))
      .toMatchObject({ slot: 9, actionId: 78, label: 'Ungarrison all units', building: false });
    expect(ramUngarrisonChoice({ ram: true, transport: false, monk: false, buildingGarrison: false, carrier: true }))
      .toMatchObject({ slot: 5, actionId: 172, label: 'Ungarrison all units' });
    expect(ramUngarrisonChoice({ ram: false, transport: true, monk: false, buildingGarrison: false, carrier: true }, { unloadLabel: 'Unload' }))
      .toMatchObject({ slot: 1, actionId: 7, label: 'Unload' });
    expect(ramUngarrisonChoice({ ram: false, transport: false, monk: true, buildingGarrison: false, carrier: false }))
      .toMatchObject({ slot: 1, actionId: 159, label: 'Drop Relic' });
    expect(ramUngarrisonChoice({ ram: false, transport: false, monk: false, buildingGarrison: true, carrier: false }, { nativeSlot: 10, nativeName: 'Ungarrison All Units' }))
      .toMatchObject({ slot: 10, actionId: 78, label: 'Ungarrison All Units', building: true });
    expect(ramUngarrisonChoice({ ram: true, transport: false, monk: false, buildingGarrison: true, carrier: true }))
      .toMatchObject({ slot: 5, actionId: 172 });
    expect(ramUngarrisonChoice({ ram: true, transport: true, monk: false, buildingGarrison: false, carrier: true }, { unloadLabel: 'Unload' }))
      .toMatchObject({ slot: 1, actionId: 7, label: 'Unload' });
    expect(ramUngarrisonChoice({ ram: false, transport: false, monk: false, buildingGarrison: false })).toBeUndefined();
  });

  it('labels and binds the loaded transport before a relic monk, matching the unload branch', () => {
    expect(ramUngarrisonChoice({ ram: true, transport: true, monk: true, buildingGarrison: true }, { unloadLabel: 'Unload here' }))
      .toEqual({ slot: 1, actionId: 7, label: 'Unload here', building: false });
  });

  it('does not let a disabled native command reserve the first enabled hotkey', () => {
    const event = { key: 't', code: 'KeyT', altKey: false, ctrlKey: false, metaKey: false, shiftKey: false };
    const disabled = { id: 'unpack', binding: { key: 'T' }, hotkey: 'T', enabled: false };
    const board = { ...disabled, id: 'garrison', enabled: true };
    const native = { ...board, id: 'ungarrison' };
    expect(matchEnabledCommandHotkey(dedupeBindingHotkeys([disabled, board, native]), event)?.id).toBe('ungarrison');
    expect(matchEnabledCommandHotkey(dedupeBindingHotkeys([disabled, board]), event)?.id).toBe('garrison');
    expect(matchEnabledCommandHotkey(dedupeBindingHotkeys([disabled, native]), event)?.id).toBe('ungarrison');
  });

  it('resolves native GARRISON profile names, preserves unbound entries and dedupes mixed selections', () => {
    expect(resolveCommandBinding(profile({ GARRISON: { key: 'T' } }), 'britons', 'garrison', 'r', undefined, 'GARRISON')).toEqual({ key: 'T' });
    expect(resolveCommandBinding(profile({ GARRISON: { key: 'G' } }), 'britons', 'garrison', 'r', undefined, 'GARRISON')).toEqual({ key: 'G' });
    expect(resolveCommandBinding(profile({ GARRISON: null }), 'britons', 'garrison', 'r', undefined, 'GARRISON')).toBeUndefined();
    expect(resolveCommandBinding(profile({}), 'britons', 'garrison', 'r', undefined, 'GARRISON')).toEqual({ key: 'r' });
    expect(resolveCommandBinding(profile({}, { 172: null }), 'britons', 'ungarrison', 'z', 172)).toBeUndefined();
    expect(resolveCommandBinding(profile({ GARRISON: { key: 'T' } }), 'britons', 'garrison', 'r', 23, 'GARRISON')).toEqual({ key: 'T' });
    const mixed: Array<{ id: string; enabled: boolean; binding?: ImportedHotkey; hotkey?: string; tooltip?: { hotkey?: string } }> = [
      { id: 'ungarrison', enabled: true, binding: { key: 'T' }, hotkey: 'T', tooltip: { hotkey: 'T' } },
      { id: 'attack-ground', enabled: true, binding: { key: 'T' }, hotkey: 'T' },
      { id: 'garrison', enabled: true, binding: { key: 'T' }, hotkey: 'T', tooltip: { hotkey: 'T' } },
      { id: 'stop', enabled: true, binding: { key: 'G' }, hotkey: 'G' },
    ];
    const deduped = dedupeBindingHotkeys(mixed);
    expect(deduped[0].binding).toEqual({ key: 'T' });
    expect(deduped[1].binding).toBeUndefined();
    expect(deduped[2].binding).toBeUndefined();
    expect(deduped[2].hotkey).toBeUndefined();
    expect(deduped[2].tooltip?.hotkey).toBeUndefined();
    expect(deduped[3].binding).toEqual({ key: 'G' });
    expect(dedupeBindingHotkeys([{ id: 'garrison', enabled: true, binding: { key: 'T' }, hotkey: 'T' }])[0].binding).toEqual({ key: 'T' });
  });

  it('shares healthy, repair and forced ram intent between dispatch and cursor', () => {
    const state = createGame(80, FALLBACK_RULES);
    const ram = add(state, 'battering-ram', 1);
    const enemy = add(state, 'battering-ram', 2);
    const worker = add(state, 'villager', 1);
    const archer = add(state, 'archer', 1);
    const knight = add(state, 'knight', 1);
    const plan = (actor: Entity, target: Entity, boardRam = false) =>
      planPointerOrders(state, 1, [actor], target.position, target, { boardRam });
    expect(plan(worker, ram)).toMatchObject([{ boardRam: true, targetId: ram.id }]);
    ram.hp--;
    expect(plan(worker, ram)).toEqual([planContextCommand(state, 1, [worker], ram.position, ram)]);
    expect(plan(archer, ram)).toMatchObject([{ boardRam: true, targetId: ram.id }]);
    expect(plan(worker, ram, true)).toMatchObject([{ boardRam: true, targetId: ram.id }]);
    expect(plan(archer, enemy, true)).toEqual([]);
    expect(plan(archer, enemy)).toEqual([planContextCommand(state, 1, [archer], enemy.position, enemy)]);
    expect(plan(knight, ram, true)).toEqual([]);
  });

  it('isolates Alt from minimap movement and explicit repair, including Shift', () => {
    const state = createGame(81, FALLBACK_RULES);
    const ram = add(state, 'battering-ram', 1, { hp: 1 });
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const archer = add(state, 'archer', 1);
    const worker = add(state, 'villager', 1);
    const groundOnly = { groundOnly: true, boardRam: true };
    const selection = [tc, worker, archer];
    const [ground] = dispatchPointerOrders(state, 1, selection, ram.position, ram, groundOnly, applyCommand);
    expect(ground.result.ok && ground.groundMove).toBe(true);
    expect(ground.command).not.toHaveProperty('boardRam');
    expect(ground.command).toMatchObject({ entityIds: [worker.id, archer.id], targetId: undefined });
    expect(worker.order.kind).toBe('move');
    expect(archer.order.kind).toBe('move');
    if (worker.order.kind === 'move' && archer.order.kind === 'move') {
      expect((worker.order.target.x + archer.order.target.x) / 2).toBeCloseTo(ram.position.x, 4);
      expect((worker.order.target.y + archer.order.target.y) / 2).toBeCloseTo(ram.position.y, 4);
    }
    const point = { x: 38, y: 52 };
    dispatchPointerOrders(state, 1, selection, point, ram, { ...groundOnly, queue: true }, applyCommand);
    expect(archer.orderQueue).toHaveLength(1);
    expect(worker.orderQueue).toHaveLength(1);
    expect(archer.orderQueue![0].targetId).toBeUndefined();
    expect((worker.orderQueue![0].target.x + archer.orderQueue![0].target.x) / 2).toBeCloseTo(point.x, 4);
    expect((worker.orderQueue![0].target.y + archer.orderQueue![0].target.y) / 2).toBeCloseTo(point.y, 4);
    expect(dispatchPointerOrders(state, 1, [tc], point, ram, groundOnly, applyCommand)).toEqual([]);
    expect(tc.rally).toBeUndefined();
    const before = structuredClone(archer);
    const [repair] = dispatchPointerOrders(state, 1, selection, ram.position, ram, { repair: true, boardRam: true }, applyCommand);
    expect(repair.command).not.toHaveProperty('boardRam');
    expect(repair.groundMove).toBe(false);
    expect(worker.order).toEqual({ kind: 'repair', targetId: ram.id });
    expect(archer).toEqual(before);
  });

  it('splits normal repair from boarding and forces both with Alt or armed Garrison', () => {
    const state = createGame(82, FALLBACK_RULES);
    const ram = add(state, 'battering-ram', 1, { hp: 1 });
    const worker = add(state, 'villager', 1);
    const knight = add(state, 'knight', 1, { order: { kind: 'attack', targetId: 444 }, attackWindup: 3,
      orderQueue: [{ target: { x: 39, y: 48 } }] });
    const soldier = add(state, 'militia', 1);
    const archer = add(state, 'archer', 1);
    const foreign = add(state, 'archer', 2);
    const before = structuredClone([knight, foreign]);
    const group = [worker, knight, archer, foreign, soldier];
    const outcomes = dispatchPointerOrders(state, 1, group, ram.position, ram, {}, applyCommand);
    expect(outcomes.map(o => o.command)).toMatchObject([
      { entityIds: [worker.id], targetId: ram.id },
      { entityIds: [archer.id, soldier.id], targetId: ram.id, boardRam: true },
    ]);
    expect(outcomes.every(o => validateCommand(o.command) && o.result.ok && !o.groundMove)).toBe(true);
    expect(worker.order).toEqual({ kind: 'repair', targetId: ram.id });
    const board = { kind: 'garrison', targetId: ram.id, boardRam: true };
    expect(archer.order).toEqual(board);
    expect(soldier.order).toEqual(board);
    const forced = dispatchPointerOrders(state, 1, group, ram.position, ram, { boardRam: true, queue: true }, applyCommand);
    expect(forced).toMatchObject([{ command: { entityIds: [worker.id, archer.id, soldier.id], queue: true, boardRam: true },
      result: { ok: true }, groundMove: false }]);
    expect(worker.order.kind).toBe('repair');
    expect(worker.orderQueue).toEqual([{ target: ram.position, targetId: ram.id, boardRam: true }]);
    dispatchPointerOrders(state, 1, group, ram.position, ram, { boardRam: true }, applyCommand);
    expect(worker.order).toEqual(board);
    expect([knight, foreign]).toEqual(before);
  });

  it('preserves protected orders when full, still submitting the separate repair cohort', () => {
    const state = createGame(83, FALLBACK_RULES);
    const ram = add(state, 'battering-ram', 1, { hp: 1 });
    const worker = add(state, 'villager', 1);
    const archer = add(state, 'archer', 1, { order: { kind: 'attack', targetId: 444 }, attackWindup: 3,
      orderQueue: [{ target: { x: 39, y: 48 } }] });
    const knight = add(state, 'knight', 1, { order: { kind: 'move', target: { x: 33, y: 53 } } });
    ram.garrison = Array.from({ length: state.rules.units['battering-ram'].infantryCapacity! },
      () => ({ ...worker, id: state.nextId++ }));
    const group = [archer, knight, worker];
    const before = structuredClone([archer, knight]);
    expect(contextCursor(state, 1, group, ram.position, ram)).toBe('repair');
    expect(contextCursor(state, 1, group, ram.position, ram, { boardRam: true })).toBe('not-allowed');
    const outcomes = dispatchPointerOrders(state, 1, group, ram.position, ram, {}, applyCommand);
    expect(outcomes.map(o => o.result)).toEqual([{ ok: false, reason: 'ram is full' }, { ok: true }]);
    expect(worker.order).toEqual({ kind: 'repair', targetId: ram.id });
    expect([archer, knight]).toEqual(before);
    const snapshot = JSON.stringify(state);
    const forced = dispatchPointerOrders(state, 1, group, ram.position, ram, { queue: true, boardRam: true }, applyCommand);
    expect(forced.map(o => o.result)).toEqual([{ ok: false, reason: 'ram is full' }]);
    expect(JSON.stringify(state)).toBe(snapshot);
  });

  it('submits nothing on a forced invalid click, including armed buildings and foreign targets', () => {
    const state = createGame(84, FALLBACK_RULES);
    const ram = add(state, 'capped-ram', 1);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tower = add(state, 'watch-tower', 1, { order: { kind: 'attack', targetId: 444 }, attackWindup: 2 });
    const archer = add(state, 'archer', 1);
    const knight = add(state, 'knight', 1);
    const enemy = add(state, 'battering-ram', 2);
    const before = JSON.stringify(state);
    for (const group of [[tc], [tower], [knight], [ram, tc, knight]]) {
      expect(dispatchPointerOrders(state, 1, group, ram.position, ram, { boardRam: true }, applyCommand)).toEqual([]);
    }
    for (const target of [undefined, enemy, tc]) {
      expect(dispatchPointerOrders(state, 1, [archer], ram.position, target, { boardRam: true }, applyCommand)).toEqual([]);
    }
    expect(JSON.stringify(state)).toBe(before);
  });

  it('shows the Garrison cursor only for an eligible own ram target and refuses others', () => {
    const state = createGame(77, FALLBACK_RULES);
    const ram = add(state, 'battering-ram', 1);
    const archer = add(state, 'archer', 1);
    const worker = add(state, 'villager', 1);
    const knight = add(state, 'knight', 1);
    const enemyRam = add(state, 'battering-ram', 2);
    const tower = add(state, 'siege-tower', 1);
    const house = add(state, 'house', 1);
    expect(isRamCarrier(state, ram)).toBe(true);
    expect(isRamCarrier(state, tower)).toBe(false);
    expect(contextCursor(state, 1, [archer], ram.position, ram, { boardRam: true })).toBe('garrison');
    expect(contextCursor(state, 1, [worker], ram.position, ram, { boardRam: true })).toBe('garrison');
    expect(contextCursor(state, 1, [knight], ram.position, ram, { boardRam: true })).toBe('not-allowed');
    expect(contextCursor(state, 1, [archer], enemyRam.position, enemyRam, { boardRam: true })).toBe('not-allowed');
    expect(contextCursor(state, 1, [archer], tower.position, tower, { boardRam: true })).toBe('not-allowed');
    expect(contextCursor(state, 1, [archer], house.position, house, { boardRam: true })).toBe('not-allowed');
    expect(contextCursor(state, 1, [archer], { x: 40, y: 50 }, undefined, { boardRam: true })).toBe('not-allowed');
    expect(contextCursor(state, 1, [archer], ram.position, ram, { boardRam: true, replay: true })).toBe('default');
  });

  it('previews the first participating cohort on a damaged ram, never an unrelated knight', () => {
    const state = createGame(79, FALLBACK_RULES);
    const ram = add(state, 'battering-ram', 1, { hp: 1 });
    const knight = add(state, 'knight', 1);
    const archer = add(state, 'archer', 1);
    const worker = add(state, 'villager', 1);
    expect(contextCursor(state, 1, [knight, archer, worker], ram.position, ram)).toBe('garrison');
    expect(contextCursor(state, 1, [knight, worker, archer], ram.position, ram)).toBe('repair');
    expect(contextCursor(state, 1, [worker, archer], ram.position, ram, { boardRam: true })).toBe('garrison');
    expect(contextCursor(state, 1, [worker, archer], ram.position, ram, { boardRam: true, repair: true })).toBe('repair');
  });

  it('does not flash a ground-move marker for explicit ram boarding, even in a mixed group', () => {
    const state = createGame(78, FALLBACK_RULES);
    const ram = add(state, 'battering-ram', 1);
    const archer = add(state, 'archer', 1);
    const knight = add(state, 'knight', 1);
    const explicit = planContextCommand(state, 1, [archer, knight], ram.position, ram, false, true)!;
    expect(explicit.kind).toBe('order');
    expect(explicit.kind === 'order' && explicit.boardRam).toBe(true);
    expect(hasGroundMove(state, explicit, [archer, knight])).toBe(false);
    const move = planContextCommand(state, 1, [knight], { x: 42, y: 50 })!;
    expect(hasGroundMove(state, move, [knight])).toBe(true);
    const legacy = planContextCommand(state, 1, [knight], ram.position, ram)!;
    expect(hasGroundMove(state, legacy, [knight])).toBe(true);
  });
});
