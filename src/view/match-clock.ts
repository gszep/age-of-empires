/**
 * Pure presentation helpers for AoE2:DE's in-game match clock (`F11`) and
 * pause banner (`F3`). 100% presentation-only; zero simulation impact.
 */

export interface MatchClockSnapshot {
  /** Elapsed match simulation time in seconds (non-negative). */
  elapsedSeconds: number;
  /** Current game speed multiplier (e.g. 1, 1.5, 1.7, 2). */
  speedMultiplier: number;
  /** Optional speed preset label (e.g. 'Slow', 'Casual', 'Normal', 'Fast'). */
  speedLabel?: string;
  /** Current age name (e.g. 'Dark Age', 'Feudal Age'). */
  ageLabel: string;
  /** Current population used by the local player. */
  population: number;
  /** Current population cap for the local player. */
  populationCap: number;
  /** Whether the match is currently paused. */
  paused: boolean;
  /** Whether the match is a shared / co-op multiplayer session. */
  shared?: boolean;
}

export interface MatchClockDisplay {
  time: string;
  speed: string;
  detail: string;
  line: string;
  title: string;
}

export interface PauseBannerDisplay {
  visible: boolean;
  text: string;
}

/** Format elapsed match seconds as `HH:MM:SS` (clamping negative/non-finite to 0). */
export function formatMatchClock(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(hours)}:${pad(minutes)}:${pad(secs)}`;
}

/** Format game speed multiplier as `1.0x`, `1.5x`, `1.7x`, `2.0x`. */
export function formatSpeedMultiplier(multiplier: number): string {
  const safe = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
  return `${safe.toFixed(1)}x`;
}

/** Build the structured display fields for the F11 top-right match clock HUD. */
export function formatMatchClockDisplay(snapshot: MatchClockSnapshot): MatchClockDisplay {
  const time = formatMatchClock(snapshot.elapsedSeconds);
  const speed = formatSpeedMultiplier(snapshot.speedMultiplier);
  const pop = `${Math.max(0, Math.round(snapshot.population))}/${Math.max(0, Math.round(snapshot.populationCap))}`;
  const parts = [snapshot.ageLabel || 'Dark Age', `Pop ${pop}`];
  if (snapshot.paused) parts.push('Paused');
  const detail = parts.join(' · ');
  const speedWithLabel = snapshot.speedLabel ? `${speed} (${snapshot.speedLabel})` : speed;
  const line = `${time} · ${speed} · ${detail}`;
  const title = `Match time ${time} · Speed ${speedWithLabel} · ${detail} (F11 to hide)`;
  return { time, speed, detail, line, title };
}

/** Build the pause banner state for solo and shared/co-op matches. */
export function formatPauseBanner(paused: boolean, shared = false, matchEnded = false): PauseBannerDisplay {
  if (!paused || matchEnded) return { visible: false, text: '' };
  return {
    visible: true,
    text: shared ? 'Shared Match — Game Paused (F3 to resume)' : 'Game Paused (F3 to resume)',
  };
}
