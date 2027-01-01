import { describe, expect, it } from 'vitest';
import { validateCommand } from '../protocol/validate';
import type { Entity } from '../sim/types';
import { GATE_LOCK_COPY, gateLockTooltip } from './command-help';
import { gateLockButton, gateLockIcon, gateLockToggle, gridKey, placeCommands, resolveCommandBinding } from './command-grid';
import { hotkeyLabel } from './hotkeys';
import type { HotkeyProfile } from './assets';

const gate = (extra: Partial<Entity> = {}): Entity => ({
  id: 1, kind: 'stone-gate', owner: 1, position: { x: 40, y: 40.5 },
  hp: 4000, maxHp: 4000, radius: 2, activity: 'idle', order: { kind: 'idle' }, ...extra,
});

describe('the gate lock command-card toggle', () => {
  it('names the state a click enters: Lock Gate while open, Unlock Gate once locked', () => {
    expect(gateLockToggle([], 1)).toBeUndefined();
    expect(gateLockToggle([gate()], 1))
      .toEqual({ locked: true, label: 'Lock Gate', help: GATE_LOCK_COPY.lockHelp });
    expect(gateLockToggle([gate({ gateLocked: true })], 1))
      .toEqual({ locked: false, label: 'Unlock Gate', help: GATE_LOCK_COPY.unlockHelp });
    expect(gateLockToggle([gate()], 1, { lockLabel: 'Verrouiller la porte' }))
      .toEqual({ locked: true, label: 'Verrouiller la porte', help: GATE_LOCK_COPY.lockHelp });
    // An untouched direction keeps its default copy.
    expect(gateLockToggle([gate({ gateLocked: true })], 1, { lockLabel: 'Verrouiller la porte' })?.label)
      .toBe('Unlock Gate');
  });

  it('acts only on owned completed gates, never an ally\'s, an enemy\'s or a half-built one', () => {
    expect(gateLockToggle([gate({ owner: 2 })], 1)).toBeUndefined();
    expect(gateLockToggle([gate({ buildProgress: 0.5 })], 1)).toBeUndefined();
    expect(gateLockToggle([gate({ kind: 'town-center' })], 1)).toBeUndefined();
    expect(gateLockToggle([gate({ kind: 'stone-wall' })], 1)).toBeUndefined();
    expect(gateLockToggle([gate({ kind: 'palisade-gate' }), gate({ id: 2, kind: 'fortified-gate' })], 1)?.locked)
      .toBe(true);
  });

  it('drives a mixed pair shut before it unlocks anything, the town bell\'s own reading', () => {
    expect(gateLockToggle([gate(), gate({ id: 2, gateLocked: true })], 1)?.locked).toBe(true);
    expect(gateLockToggle([gate({ id: 2, gateLocked: true }), gate({ id: 3, gateLocked: true })], 1)?.locked)
      .toBe(false);
  });

  it('arms the toggle as a command-card button whose padlock art says which way it acts', () => {
    const lock = gateLockButton(gateLockToggle([gate()], 1)!, { slot: 1 });
    expect(lock).toMatchObject({ id: 'lock-gate', label: 'Lock Gate', slot: 1, enabled: true });
    expect(lock.help).toBe(GATE_LOCK_COPY.lockHelp);
    const unlock = gateLockButton(gateLockToggle([gate({ gateLocked: true })], 1)!, { slot: 1 });
    expect(unlock.label).toBe('Unlock Gate');
    expect(unlock.help).toBe(GATE_LOCK_COPY.unlockHelp);
    expect(unlock.icon).not.toBe(lock.icon);
    for (const icon of [lock.icon!, unlock.icon!]) {
      expect(icon.startsWith('url("data:image/svg+xml,')).toBe(true);
    }
    expect(gateLockIcon(true)).toBe(lock.icon);
    expect(gateLockIcon(false)).toBe(unlock.icon);
    // A caller may wear its own art, as the Garrison action accepts one.
    expect(gateLockButton(gateLockToggle([gate()], 1)!, { slot: 1, icon: 'url(custom)' }).icon).toBe('url(custom)');
  });

  it('takes the first cell of a gate\'s own card and spills only beside a real collision', () => {
    const toggle = gateLockToggle([gate()], 1)!;
    const lone = placeCommands([gateLockButton(toggle, { slot: 1 })]);
    expect(lone[0]?.id).toBe('lock-gate');
    expect(lone.slice(1).every(cell => cell === undefined)).toBe(true);
    const neighbours = placeCommands([
      { id: 'stop', slot: 10 }, { id: 'cancel', slot: 15 }, gateLockButton(toggle, { slot: 1 }),
    ]);
    expect(neighbours[0]?.id).toBe('lock-gate');
    expect(neighbours[9]?.id).toBe('stop');
    expect(neighbours[14]?.id).toBe('cancel');
    const crowded = placeCommands([
      { id: 'page-economic', slot: 1 }, { id: 'page-military', slot: 2 }, gateLockButton(toggle, { slot: 1 }),
    ]);
    expect(crowded[0]?.id).toBe('page-economic');
    expect(crowded[2]?.id).toBe('lock-gate');
  });

  it('resolves the reference\'s own LOCK_UNLOCK_GATE binding per profile and falls back to the cell letter', () => {
    const definitive: HotkeyProfile = { names: {}, commands: {}, actions: { 157: { key: 'Q' }, 158: { key: 'Q' } } };
    const classic: HotkeyProfile = { names: { LOCK_UNLOCK_GATE: { key: 'L' } }, commands: {}, actions: {} };
    expect(hotkeyLabel(resolveCommandBinding(definitive, 'britons', 'lock-gate', gridKey(1), 157, 'LOCK_UNLOCK_GATE')!))
      .toBe('Q');
    expect(hotkeyLabel(resolveCommandBinding(classic, 'britons', 'lock-gate', gridKey(1), 157, 'LOCK_UNLOCK_GATE')!))
      .toBe('L');
    // An explicitly unbound native entry never borrows another profile's key.
    const unbound: HotkeyProfile = { names: { LOCK_UNLOCK_GATE: null }, commands: {}, actions: {} };
    expect(resolveCommandBinding(unbound, 'britons', 'lock-gate', gridKey(1), 157, 'LOCK_UNLOCK_GATE')).toBeUndefined();
    // Without a profile, the definitive grid fallback names the same cell.
    expect(hotkeyLabel(resolveCommandBinding(undefined, 'britons', 'lock-gate', gridKey(1), 157, 'LOCK_UNLOCK_GATE')!))
      .toBe('Q');
  });

  it('builds the structured tooltip from the toggle\'s own copy', () => {
    const toggle = gateLockToggle([gate()], 1)!;
    expect(gateLockTooltip(toggle)).toEqual({ title: 'Lock Gate', body: [GATE_LOCK_COPY.lockHelp] });
    expect(gateLockTooltip({ label: 'Unlock Gate' })).toEqual({ title: 'Unlock Gate', body: undefined });
  });

  it('emits the schema\'s lock-gate payload for each selected gate', () => {
    const toggle = gateLockToggle([gate({ id: 7 }), gate({ id: 8, gateLocked: true })], 1)!;
    expect(toggle.locked).toBe(true);
    expect(validateCommand({ kind: 'lock-gate', player: 1, buildingId: 7, locked: toggle.locked })).toBe(true);
    expect(validateCommand({ kind: 'lock-gate', player: 1, buildingId: 8, locked: toggle.locked })).toBe(true);
    const release = gateLockToggle([gate({ id: 7, gateLocked: true })], 1)!;
    expect(release.locked).toBe(false);
    expect(validateCommand({ kind: 'lock-gate', player: 1, buildingId: 7, locked: release.locked })).toBe(true);
  });
});
