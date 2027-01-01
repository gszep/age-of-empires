import { describe, expect, it } from 'vitest';
import {
  MILL_ADD_FARM_ACTION,
  MILL_ADD_FARM_SLOT,
  MILL_AUTO_RESEED_ACTION,
  MILL_AUTO_RESEED_SLOT,
  farmReseedButtons,
  gridKey,
  placeCommands,
  resolveCommandBinding,
  unitStopSlotButton,
} from './command-grid';
import { matchEnabledCommandHotkey } from './command-help';
import { commandHotkey, hotkeyLabel } from './hotkeys';
import type { HotkeyProfile } from './assets';

describe('the command grid', () => {
  it('keeps a button at its stated cell whatever else is on the panel', () => {
    const before = placeCommands([{ id: 'militia', slot: 1 }, { id: 'spearman', slot: 2 }, { id: 'man-at-arms', slot: 6 }]);
    const after = placeCommands([{ id: 'man-at-arms-unit', slot: 1 }, { id: 'spearman', slot: 2 }, { id: 'long-swordsman', slot: 6 }]);
    expect(before.map(b => b?.id)).toEqual(['militia', 'spearman', undefined, undefined, undefined, 'man-at-arms', ...Array(9).fill(undefined)]);
    expect(after.map(b => b?.id)[1]).toBe('spearman');
    expect(after.map(b => b?.id)[5]).toBe('long-swordsman');
  });

  it('gives an unslotted button the first free cell, after the slotted ones are down', () => {
    const cells = placeCommands([{ id: 'reseed' }, { id: 'horse-collar', slot: 1 }, { id: 'stop', slot: 10 }]);
    expect(cells[0]?.id).toBe('horse-collar');
    expect(cells[1]?.id).toBe('reseed');
    expect(cells[9]?.id).toBe('stop');
  });

  it('spills a button whose cell is taken rather than dropping it', () => {
    const cells = placeCommands([{ id: 'villager', slot: 1 }, { id: 'militia', slot: 1 }]);
    expect(cells[0]?.id).toBe('villager');
    expect(cells[1]?.id).toBe('militia');
  });

  it('names the cells by the grid layout letters', () => {
    expect(gridKey(1)).toBe('q');
    expect(gridKey(6)).toBe('a');
    expect(gridKey(11)).toBe('z');
    expect(gridKey(15)).toBe('b');
    expect(gridKey(16)).toBeUndefined();
  });

  it('places Auto Scout in the Stop slot for idle scouts and flips back to Stop when busy or non-scout', () => {
    const opts = { slot: 10, stopIcon: 'url(stop)', autoScoutIcon: 'url(scout)' };
    const isScout = (u: { kind: string }) => u.kind === 'scout-cavalry' || u.kind === 'light-cavalry';

    // Single idle scout -> Auto Scout in slot 10.
    const idleScout = unitStopSlotButton([{ kind: 'scout-cavalry', order: { kind: 'idle' } }], isScout, opts);
    expect(idleScout).toMatchObject({ id: 'auto-scout', label: 'Auto Scout', slot: 10, enabled: true, icon: 'url(scout)' });

    // Actively auto-scouting or manually moving scout -> Stop in slot 10.
    expect(unitStopSlotButton([{ kind: 'scout-cavalry', order: { kind: 'auto-scout' } }], isScout, opts))
      .toMatchObject({ id: 'stop', label: 'Stop', slot: 10, icon: 'url(stop)' });
    expect(unitStopSlotButton([{ kind: 'scout-cavalry', order: { kind: 'move' } }], isScout, opts))
      .toMatchObject({ id: 'stop', label: 'Stop', slot: 10, icon: 'url(stop)' });

    // Multiple idle scouts or idle scout + idle villager -> Auto Scout.
    expect(unitStopSlotButton([
      { kind: 'scout-cavalry', order: { kind: 'idle' } },
      { kind: 'light-cavalry', order: { kind: 'idle' } },
    ], isScout, opts)?.id).toBe('auto-scout');
    expect(unitStopSlotButton([
      { kind: 'scout-cavalry', order: { kind: 'idle' } },
      { kind: 'villager', order: { kind: 'idle' } },
    ], isScout, opts)?.id).toBe('auto-scout');

    // Mixed busy + idle -> Stop so player can always halt the busy unit.
    expect(unitStopSlotButton([
      { kind: 'scout-cavalry', order: { kind: 'idle' } },
      { kind: 'scout-cavalry', order: { kind: 'auto-scout' } },
    ], isScout, opts)?.id).toBe('stop');
    expect(unitStopSlotButton([
      { kind: 'scout-cavalry', order: { kind: 'idle' } },
      { kind: 'villager', order: { kind: 'gather' } },
    ], isScout, opts)?.id).toBe('stop');

    // Non-scout unit -> always Stop.
    expect(unitStopSlotButton([{ kind: 'villager', order: { kind: 'idle' } }], isScout, opts)?.id).toBe('stop');
    expect(unitStopSlotButton([], isScout, opts)).toBeUndefined();

    // Native action 213 resolves per profile (Definitive G, Classic P, fallback G).
    const definitive: HotkeyProfile = { names: {}, commands: {}, actions: { 5: { key: 'G' }, 213: { key: 'G' } } };
    const classic: HotkeyProfile = { names: {}, commands: {}, actions: { 5: { key: 'S' }, 213: { key: 'P' } } };
    expect(hotkeyLabel(commandHotkey(definitive, 'britons', 'auto-scout', gridKey(10), 213)!)).toBe('G');
    expect(hotkeyLabel(commandHotkey(classic, 'britons', 'auto-scout', gridKey(10), 213)!)).toBe('P');
    expect(hotkeyLabel(commandHotkey(classic, 'britons', 'stop', gridKey(10), 5)!)).toBe('S');
    expect(hotkeyLabel(commandHotkey(undefined, 'britons', 'auto-scout', gridKey(10), 213)!)).toBe('G');
  });

  it('places Mill / Settlement Reseed Farm (+1 / Shift +5) beside Auto-Reseed at slots 4 & 5 with native profile hotkeys (#345)', () => {
    const buttons = farmReseedButtons({
      autoReseed: true,
      queued: 7,
      queueLimit: 40,
      costText: '60 wood',
      costs: [{ resource: 'wood', amount: 60 }],
      toggleIcon: 'url(reseed-on)',
    });
    expect(buttons).toHaveLength(2);
    expect(buttons[0]).toMatchObject({
      id: 'reseed-farm',
      slot: MILL_ADD_FARM_SLOT,
      count: 7,
      enabled: true,
    });
    expect(buttons[0].tooltip.statusLines).toEqual(['Queued farms: 7/40']);
    expect(buttons[1]).toMatchObject({
      id: 'reseed',
      slot: MILL_AUTO_RESEED_SLOT,
      active: true,
      enabled: true,
    });

    // Placed alongside Mill's slot-1 Horse Collar -> slots 1 (Q), 4 (R), 5 (T)
    // and Settlement's slots 11..14 -> zero slot collisions at either venue!
    const millCells = placeCommands([{ id: 'research-horse-collar', slot: 1 }, ...buttons]);
    expect(millCells[0]?.id).toBe('research-horse-collar');
    expect(millCells[3]?.id).toBe('reseed-farm');
    expect(millCells[4]?.id).toBe('reseed');

    const settlementCells = placeCommands([
      { id: 'research-horse-collar', slot: 11 },
      { id: 'research-double-bit-axe', slot: 12 },
      { id: 'research-gold-mining', slot: 13 },
      { id: 'research-stone-mining', slot: 14 },
      ...buttons,
    ]);
    expect(settlementCells[3]?.id).toBe('reseed-farm');
    expect(settlementCells[4]?.id).toBe('reseed');
    expect(settlementCells.slice(10, 14).map(c => c?.id)).toEqual([
      'research-horse-collar', 'research-double-bit-axe', 'research-gold-mining', 'research-stone-mining',
    ]);

    // Full queue reports native string 3039; empty queue omits count badge.
    const full = farmReseedButtons({ autoReseed: false, queued: 40, queueLimit: 40, costText: '60 wood' });
    expect(full[0].tooltip.statusLines).toEqual(['The reseed Farm queue is full.']);
    const empty = farmReseedButtons({ autoReseed: false, queued: 0, queueLimit: 40, costText: '60 wood' });
    expect(empty[0].count).toBeUndefined();

    // Hotkey bindings across Definitive (R / T), Classic (F / unbound) and Shift+R batching:
    const definitive: HotkeyProfile = {
      names: { MILL_ADD_FARM: { key: 'R' }, MILL_AUTO_QUEUE_SEEDS: { key: 'T' } },
      commands: {},
      actions: { [MILL_ADD_FARM_ACTION]: { key: 'R' }, [MILL_AUTO_RESEED_ACTION]: { key: 'T' } },
    };
    const classic: HotkeyProfile = {
      names: { MILL_ADD_FARM: { key: 'F' }, MILL_AUTO_QUEUE_SEEDS: null },
      commands: {},
      actions: { [MILL_ADD_FARM_ACTION]: { key: 'F' }, [MILL_AUTO_RESEED_ACTION]: null },
    };
    const defAdd = resolveCommandBinding(definitive, 'britons', 'reseed-farm', gridKey(4), MILL_ADD_FARM_ACTION, 'MILL_ADD_FARM');
    const defToggle = resolveCommandBinding(definitive, 'britons', 'reseed', gridKey(5), MILL_AUTO_RESEED_ACTION, 'MILL_AUTO_QUEUE_SEEDS');
    expect(hotkeyLabel(defAdd!)).toBe('R');
    expect(hotkeyLabel(defToggle!)).toBe('T');
    expect(hotkeyLabel(resolveCommandBinding(classic, 'britons', 'reseed-farm', undefined, MILL_ADD_FARM_ACTION, 'MILL_ADD_FARM')!)).toBe('F');
    expect(resolveCommandBinding(classic, 'britons', 'reseed', undefined, MILL_AUTO_RESEED_ACTION, 'MILL_AUTO_QUEUE_SEEDS')).toBeUndefined();

    // Shift + R matches reseed-farm for +5 batching, while Shift + T does not trigger the toggle.
    const bound = [
      { ...buttons[0], binding: defAdd, hotkey: 'R' },
      { ...buttons[1], binding: defToggle, hotkey: 'T' },
    ];
    expect(matchEnabledCommandHotkey(bound, {
      key: 'R', code: 'KeyR', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false,
    })?.id).toBe('reseed-farm');
    expect(matchEnabledCommandHotkey(bound, {
      key: 'T', code: 'KeyT', ctrlKey: false, altKey: false, shiftKey: true, metaKey: false,
    })).toBeUndefined();
  });
});
