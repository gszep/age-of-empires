import { describe, expect, it } from 'vitest';
import { gridKey, placeCommands, unitStopSlotButton } from './command-grid';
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
});
