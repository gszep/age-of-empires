/**
 * Pure presentation helpers for AoE2:DE game-speed hotkeys (`+`/`=`/`NumpadAdd`,
 * `-`/`_`/`NumpadSubtract`) and resilient `localStorage` access (guarding against
 * private-mode `SecurityError`, `QuotaExceededError`, and corrupt JSON).
 *
 * 100% presentation-only; zero simulation/replay impact.
 */

export interface SpeedPreset {
  label: string;
  multiplier: number;
}

/** Standard AoE2:DE speed presets (1.0x, 1.5x, 1.7x, 2.0x). */
export const STANDARD_DE_SPEEDS: readonly SpeedPreset[] = [
  { label: 'Slow', multiplier: 1.0 },
  { label: 'Casual', multiplier: 1.5 },
  { label: 'Normal', multiplier: 1.7 },
  { label: 'Fast', multiplier: 2.0 },
];

export interface SpeedKeyLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}

export interface SpeedStepResult {
  changed: boolean;
  nextIndex: number;
  message: string;
}

/**
 * Parse AoE2:DE speed hotkeys (`+`/`=`/`NumpadAdd` -> +1, `-`/`_`/`NumpadSubtract` -> -1).
 * Ignores Ctrl/Cmd/Alt combinations so browser zoom (`Ctrl+`/`Ctrl-`) is preserved.
 */
export function parseSpeedDelta(event: SpeedKeyLike): 1 | -1 | 0 {
  if (event.ctrlKey || event.metaKey || event.altKey) return 0;
  if (event.code === 'NumpadAdd' || event.key === '+' || event.key === '=') return 1;
  if (event.code === 'NumpadSubtract' || event.key === '-' || event.key === '_') return -1;
  return 0;
}

/** Clamp a speed preset index safely into `[0, count - 1]`. */
export function clampSpeedIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(count - 1, Math.trunc(index)));
}

/**
 * Step game speed by `+1` or `-1` across `speeds`, returning the next clamped
 * index and a concise HUD toast message. Cleanly refuses when `sharedLocked`.
 */
export function stepGameSpeed(
  currentIndex: number,
  delta: 1 | -1,
  speeds: readonly SpeedPreset[] = STANDARD_DE_SPEEDS,
  options?: { sharedLocked?: boolean },
): SpeedStepResult {
  const safeCurrent = clampSpeedIndex(currentIndex, speeds.length);
  if (options?.sharedLocked) {
    return {
      changed: false,
      nextIndex: safeCurrent,
      message: 'Game speed is controlled by the host in shared play',
    };
  }
  const nextIndex = clampSpeedIndex(safeCurrent + delta, speeds.length);
  const preset = speeds[nextIndex] ?? STANDARD_DE_SPEEDS[0];
  const mult = `${preset.multiplier.toFixed(1)}x`;
  if (nextIndex !== safeCurrent) {
    return {
      changed: true,
      nextIndex,
      message: `Game speed: ${mult} (${preset.label})`,
    };
  }
  return {
    changed: false,
    nextIndex,
    message: delta > 0
      ? `Game speed: ${mult} (${preset.label}, fastest)`
      : `Game speed: ${mult} (${preset.label}, slowest)`,
  };
}

/**
 * Read a key from `localStorage` without ever throwing on private-mode
 * `SecurityError`, unavailable storage, or non-browser environments.
 */
export function safeReadStorage(
  key: string,
  storage?: Pick<Storage, 'getItem'>,
): string | null {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    if (!store) return null;
    const raw = store.getItem(key);
    return typeof raw === 'string' ? raw : null;
  } catch {
    return null;
  }
}

/**
 * Write a key to `localStorage` without ever throwing on `QuotaExceededError`,
 * `SecurityError`, or non-browser environments. Returns `true` on success.
 */
export function safeWriteStorage(
  key: string,
  value: string,
  storage?: Pick<Storage, 'setItem'>,
): boolean {
  try {
    const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : undefined);
    if (!store) return false;
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}
