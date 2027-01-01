/**
 * Presentation-only post-game summary & replay/seed report builder.
 * Derived strictly from existing `ReadonlyGameState` and `calculateScore` —
 * zero simulation, protocol, or replay format impact.
 */
import { AGE_NAMES, TICK_SECONDS, isUnit, type GameRules } from '../sim/data';
import { civilizationRules } from '../sim/civilizations';
import { calculateScore } from '../sim/score';
import { occupiedSeats, seatValue } from '../sim/army-teams';
import type { DeepReadonly, Entity, PlayerId, ReadonlyGameState } from '../sim/types';
import type { MatchSetup } from '../match-setup';

export interface PostGameSeatRow {
  seat: PlayerId;
  team?: number;
  name: string;
  civilization: string;
  defeated: boolean;
  winner: boolean;
  totalScore: number;
  militaryScore: number;
  economyScore: number;
  technologyScore: number;
  societyScore: number;
  finalAge: string;
  livingVillagers: number;
  livingMilitary: number;
  banked: { food: number; wood: number; gold: number; stone: number };
}

export interface PostGameSummary {
  durationSeconds: number;
  durationLabel: string;
  tick: number;
  map: string;
  seed: number;
  mode: string;
  populationLimit: number;
  reportText: string;
  rows: PostGameSeatRow[];
}

export function formatMatchDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
  const hours = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = safe % 60;
  if (hours > 0) {
    return `${hours}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

function countLivingUnits(
  entities: readonly DeepReadonly<Entity>[],
  seat: PlayerId,
): { villagers: number; military: number } {
  let villagers = 0;
  let military = 0;
  const visit = (list: readonly DeepReadonly<Entity>[]) => {
    for (const entity of list) {
      if (entity.dead) continue;
      if (entity.owner === seat && isUnit(entity.kind)) {
        if (entity.kind === 'villager') villagers++;
        else military++;
      }
      if (entity.garrison?.length) visit(entity.garrison);
    }
  };
  visit(entities);
  return { villagers, military };
}

function civilizationLabel(state: ReadonlyGameState, key: string): string {
  const profile = civilizationRules(state.rules as GameRules, key);
  if (profile?.civilization.displayName) return profile.civilization.displayName;
  if (profile?.civilization.name) return profile.civilization.name;
  return key ? key[0].toUpperCase() + key.slice(1) : 'Open';
}

export function buildPostGameSummary(
  state: ReadonlyGameState,
  setup?: Pick<MatchSetup, 'map' | 'seed' | 'mode'>,
): PostGameSummary {
  const durationSeconds = Math.floor(state.tick * TICK_SECONDS);
  const durationLabel = formatMatchDuration(durationSeconds);
  const map = setup?.map ?? 'arabia';
  const seed = setup?.seed ?? state.matchSeed;
  const mode = state.mode ?? setup?.mode ?? 'random-map';
  const populationLimit = state.populationLimit ?? state.rules.populationLimit ?? 200;

  const armySeats = new Map(state.armies?.seats.map(s => [s.id, s]) ?? []);
  const seats = occupiedSeats(state);

  const rows: PostGameSeatRow[] = seats.map(seat => {
    const p = seatValue(state.players, seat);
    const score = calculateScore(state, seat);
    const armySeat = armySeats.get(seat);
    const counts = countLivingUnits(state.entities, seat);
    const winner = state.teamVictory
      ? armySeat?.team === state.teamVictory.team
      : state.winner === seat;
    const defeated = armySeat
      ? Boolean(armySeat.defeated)
      : state.winner !== undefined && state.winner !== seat;
    return {
      seat,
      ...(armySeat ? { team: armySeat.team } : {}),
      name: `Player ${seat}`,
      civilization: civilizationLabel(state, p.civilization),
      defeated,
      winner,
      totalScore: score.total,
      militaryScore: Math.floor(score.military),
      economyScore: Math.floor(score.economy),
      technologyScore: Math.floor(score.technology),
      societyScore: Math.floor(score.society),
      finalAge: AGE_NAMES[p.age] ?? `Age ${p.age}`,
      livingVillagers: counts.villagers,
      livingMilitary: counts.military,
      banked: {
        food: Math.floor(p.food),
        wood: Math.floor(p.wood),
        gold: Math.floor(p.gold),
        stone: Math.floor(p.stone),
      },
    };
  });

  rows.sort((a, b) =>
    (a.team ?? 0) - (b.team ?? 0)
    || b.totalScore - a.totalScore
    || a.seat - b.seat,
  );

  const seatSummary = rows
    .map(r => `P${r.seat}${r.team !== undefined ? `[T${r.team}]` : ''} ${r.civilization} ${r.totalScore}${r.winner ? '*' : ''}`)
    .join(' | ');
  const reportText = `Open Empires Lab | map=${map} seed=${seed} mode=${mode} tick=${state.tick} time=${durationLabel} | ${seatSummary}`;

  return {
    durationSeconds,
    durationLabel,
    tick: state.tick,
    map,
    seed,
    mode,
    populationLimit,
    reportText,
    rows,
  };
}

/**
 * Copy text to the clipboard. `navigator.clipboard` only exists in secure
 * contexts, so a household host served over plain LAN HTTP falls back to a
 * transient off-screen textarea and `document.execCommand('copy')`.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fall through to the legacy path */ }
  }
  if (typeof document === 'undefined' || typeof document.execCommand !== 'function') return false;
  const field = document.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.left = '-9999px';
  field.style.top = '0';
  const previous = document.activeElement as HTMLElement | null;
  document.body.appendChild(field);
  try {
    field.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
    previous?.focus?.();
  }
}

export function renderPostGameSummary(
  container: HTMLElement,
  summary: PostGameSummary,
  options: { onCopy?: (text: string) => Promise<boolean> | boolean; onSound?: () => void } = {},
): void {
  container.textContent = '';
  container.hidden = false;

  const meta = document.createElement('div');
  meta.className = 'postgame-meta';

  const info = document.createElement('span');
  info.className = 'postgame-seed-badge';
  info.textContent = `Map: ${summary.map} · Seed: ${summary.seed} · Time: ${summary.durationLabel} · Tick: ${summary.tick}`;

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'postgame-copy';
  copyBtn.dataset.postgameCopy = '';
  copyBtn.textContent = 'Copy Match Info';
  copyBtn.addEventListener('click', async () => {
    options.onSound?.();
    let ok = false;
    try {
      if (options.onCopy) {
        ok = Boolean(await options.onCopy(summary.reportText));
      } else {
        ok = await copyTextToClipboard(summary.reportText);
      }
    } catch {
      ok = false;
    }
    copyBtn.textContent = ok ? 'Copied!' : 'Copy Failed';
  });
  meta.append(info, copyBtn);
  container.appendChild(meta);

  const hasTeams = summary.rows.some(r => r.team !== undefined);
  const table = document.createElement('table');
  table.className = 'postgame-table';

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  const headers = [
    ...(hasTeams ? ['Team'] : []),
    'Player / Civ',
    'Score',
    'Mil / Eco / Tech / Soc',
    'Age',
    'Vils',
    'Mil',
    'F / W / G / S',
  ];
  for (const label of headers) {
    const th = document.createElement('th');
    th.textContent = label;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = document.createElement('tbody');
  for (const row of summary.rows) {
    const tr = document.createElement('tr');
    if (row.winner) tr.dataset.winner = 'true';
    if (row.defeated) tr.dataset.defeated = 'true';
    const cells = [
      ...(hasTeams ? [`T${row.team ?? '-'}`] : []),
      `${row.name} (${row.civilization})`,
      String(row.totalScore),
      `${row.militaryScore} / ${row.economyScore} / ${row.technologyScore} / ${row.societyScore}`,
      row.finalAge,
      String(row.livingVillagers),
      String(row.livingMilitary),
      `${row.banked.food} / ${row.banked.wood} / ${row.banked.gold} / ${row.banked.stone}`,
    ];
    for (const value of cells) {
      const td = document.createElement('td');
      td.textContent = value;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  container.appendChild(table);
}
