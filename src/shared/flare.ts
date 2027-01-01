/**
 * Presentation-only allied flare validation and rate limiting for shared and
 * private lobby WebSockets. Never mutates simulation state or replay hashes.
 */
export const MAX_FLARES_PER_SECOND = 2;

export function validateFlareCoords(
  x: unknown,
  y: unknown,
  width: number,
  height: number,
): { x: number; y: number } | undefined {
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
    return undefined;
  }
  if (x < 0 || y < 0 || x >= width || y >= height) {
    return undefined;
  }
  return {
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
  };
}

export class FlareRateLimiter {
  private windows = new WeakMap<object, { start: number; count: number }>();

  constructor(
    private readonly limit = MAX_FLARES_PER_SECOND,
    private readonly now: () => number = () => Date.now(),
  ) {}

  allow(key: object): boolean {
    const t = this.now();
    const entry = this.windows.get(key);
    if (!entry || t - entry.start >= 1000) {
      this.windows.set(key, { start: t, count: 1 });
      return true;
    }
    if (entry.count >= this.limit) return false;
    entry.count++;
    return true;
  }
}
