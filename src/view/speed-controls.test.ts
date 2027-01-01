import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_PREFERENCES,
  loadPreferences,
  PREFERENCES_KEY,
  savePreferences,
} from './preferences';
import {
  STANDARD_DE_SPEEDS,
  clampSpeedIndex,
  parseSpeedDelta,
  safeReadStorage,
  safeWriteStorage,
  stepGameSpeed,
} from './speed-controls';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AoE2:DE game speed hotkeys & resilient preference persistence', () => {
  it('parses +/=/NumpadAdd and -/_/NumpadSubtract while ignoring Ctrl/Meta/Alt modifiers', () => {
    expect(parseSpeedDelta({ key: '+', code: 'Equal' })).toBe(1);
    expect(parseSpeedDelta({ key: '=', code: 'Equal' })).toBe(1);
    expect(parseSpeedDelta({ key: 'Add', code: 'NumpadAdd' })).toBe(1);
    expect(parseSpeedDelta({ key: '-', code: 'Minus' })).toBe(-1);
    expect(parseSpeedDelta({ key: '_', code: 'Minus' })).toBe(-1);
    expect(parseSpeedDelta({ key: 'Subtract', code: 'NumpadSubtract' })).toBe(-1);

    // Browser zoom & modifier shortcuts must pass through untouched.
    expect(parseSpeedDelta({ key: '+', code: 'Equal', ctrlKey: true })).toBe(0);
    expect(parseSpeedDelta({ key: '-', code: 'Minus', metaKey: true })).toBe(0);
    expect(parseSpeedDelta({ key: '+', code: 'NumpadAdd', altKey: true })).toBe(0);
    expect(parseSpeedDelta({ key: 'a', code: 'KeyA' })).toBe(0);
  });

  it('steps across standard DE speeds (1.0x, 1.5x, 1.7x, 2.0x), clamps bounds, and refuses when sharedLocked', () => {
    expect(clampSpeedIndex(99, STANDARD_DE_SPEEDS.length)).toBe(3);
    expect(clampSpeedIndex(-3, STANDARD_DE_SPEEDS.length)).toBe(0);
    expect(clampSpeedIndex(Number.NaN, STANDARD_DE_SPEEDS.length)).toBe(0);

    // 1.5x -> 1.7x -> 2.0x -> fastest clamp
    const toNormal = stepGameSpeed(1, 1, STANDARD_DE_SPEEDS);
    expect(toNormal).toEqual({ changed: true, nextIndex: 2, message: 'Game speed: 1.7x (Normal)' });

    const toFast = stepGameSpeed(2, 1, STANDARD_DE_SPEEDS);
    expect(toFast).toEqual({ changed: true, nextIndex: 3, message: 'Game speed: 2.0x (Fast)' });

    const atCeiling = stepGameSpeed(3, 1, STANDARD_DE_SPEEDS);
    expect(atCeiling).toEqual({ changed: false, nextIndex: 3, message: 'Game speed: 2.0x (Fast, fastest)' });

    // 1.0x -> slowest clamp
    const atFloor = stepGameSpeed(0, -1, STANDARD_DE_SPEEDS);
    expect(atFloor).toEqual({ changed: false, nextIndex: 0, message: 'Game speed: 1.0x (Slow, slowest)' });

    // Locked shared client mode refuses cleanly without mutating speedIndex
    const locked = stepGameSpeed(2, 1, STANDARD_DE_SPEEDS, { sharedLocked: true });
    expect(locked.changed).toBe(false);
    expect(locked.nextIndex).toBe(2);
    expect(locked.message).toContain('host');
  });

  it('guards localStorage reads/writes against SecurityError, QuotaExceededError, and corrupt JSON', () => {
    const securityErr = new Error('The operation is insecure.');
    securityErr.name = 'SecurityError';
    const quotaErr = new Error('Storage quota exceeded.');
    quotaErr.name = 'QuotaExceededError';

    expect(safeReadStorage(PREFERENCES_KEY, { getItem: () => { throw securityErr; } })).toBeNull();
    expect(safeWriteStorage(PREFERENCES_KEY, '{}', { setItem: () => { throw quotaErr; } })).toBe(false);

    vi.stubGlobal('localStorage', {
      getItem: () => { throw securityErr; },
      setItem: () => { throw quotaErr; },
    });
    expect(loadPreferences()).toEqual(DEFAULT_PREFERENCES);
    expect(() => savePreferences(DEFAULT_PREFERENCES)).not.toThrow();

    // Corrupt JSON falls back cleanly to DEFAULT_PREFERENCES
    vi.stubGlobal('localStorage', {
      getItem: () => '{not valid json',
      setItem: () => undefined,
    });
    expect(loadPreferences()).toEqual(DEFAULT_PREFERENCES);
  });
});
