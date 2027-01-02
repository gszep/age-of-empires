import type { PlayerObservation } from '../../protocol/types';
import type { SimulationObservation } from '../../sim/observe';
import type { PlayerId, Point } from '../../sim/types';

export type GroveObservation = SimulationObservation & {
  /** Optional explicit seat->team map or roster array for multi-seat observations (#457). */
  teams?: Partial<Record<number, number>> | readonly { id: number; team: number }[];
  /** Optional explicit players map or array carrying per-seat team numbers (#457). */
  players?: Partial<Record<number, { team?: number }>> | readonly { id: number; team?: number }[];
};

export function isIncaCivilization(civ: string): boolean {
  return civ === 'incas' || civ === 'inca';
}

export function isSupportedGroveCivilization(civ: string): boolean {
  return civ === 'britons' || isIncaCivilization(civ);
}

function readTeamMap(o: GroveObservation): Map<number, number> | undefined {
  const map = new Map<number, number>();
  if (o.teams) {
    if (Array.isArray(o.teams)) {
      for (const entry of o.teams) {
        if (entry && typeof entry.id === 'number' && typeof entry.team === 'number') {
          map.set(entry.id, entry.team);
        }
      }
    } else if (typeof o.teams === 'object') {
      for (const [k, v] of Object.entries(o.teams)) {
        const seat = Number(k);
        if (Number.isInteger(seat) && typeof v === 'number') map.set(seat, v);
      }
    }
  }
  if (map.size === 0 && o.players) {
    if (Array.isArray(o.players)) {
      for (const entry of o.players) {
        if (entry && typeof entry.id === 'number' && typeof entry.team === 'number') {
          map.set(entry.id, entry.team);
        }
      }
    } else if (typeof o.players === 'object') {
      for (const [k, v] of Object.entries(o.players)) {
        const seat = Number(k);
        if (Number.isInteger(seat) && v && typeof v.team === 'number') map.set(seat, v.team);
      }
    }
  }
  return map.size > 0 ? map : undefined;
}

/** Grove's opposition boundary (#457).
 * Uses `allies`/`enemies`, `teams`, or `players` team metadata when present so
 * same-team allies are NEVER treated as enemies, falling back to
 * `owner !== o.player && owner !== 0` for legacy 1v1 observations without
 * team metadata. Preserves 100% bit-identity on frozen 1v1 Britons traces. */
export function opposition(o: PlayerObservation) {
  const ext = o as GroveObservation;
  const teamMap = readTeamMap(ext);
  const myTeam = teamMap?.get(o.player);
  const hasExplicitAllies = Array.isArray(ext.allies) || Array.isArray(ext.enemies);
  const hasTeams = hasExplicitAllies || myTeam !== undefined;

  const allySet = new Set<PlayerId>();
  const enemySet = new Set<PlayerId>();
  if (Array.isArray(ext.allies)) {
    for (const id of ext.allies) if (id !== o.player) allySet.add(id);
  }
  if (Array.isArray(ext.enemies)) {
    for (const id of ext.enemies) if (id !== o.player && !allySet.has(id)) enemySet.add(id);
  }
  if (teamMap && myTeam !== undefined) {
    for (const [seat, team] of teamMap) {
      if (seat === o.player) continue;
      if (team === myTeam) allySet.add(seat as PlayerId);
      else enemySet.add(seat as PlayerId);
    }
  }

  const isAllyOwner = (owner: number): boolean => {
    if (owner === 0 || owner === o.player) return false;
    if (allySet.has(owner as PlayerId)) return true;
    if (myTeam !== undefined && teamMap) {
      const ownerTeam = teamMap.get(owner);
      if (ownerTeam !== undefined) return ownerTeam === myTeam;
    }
    return false;
  };

  const isEnemyOwner = (owner: number): boolean => {
    if (owner === 0 || owner === o.player) return false;
    if (isAllyOwner(owner)) return false;
    if (enemySet.size > 0) return enemySet.has(owner as PlayerId);
    if (myTeam !== undefined && teamMap) {
      const ownerTeam = teamMap.get(owner);
      if (ownerTeam !== undefined) return ownerTeam !== myTeam;
    }
    return true;
  };

  const allySeats = [...allySet].sort((a, b) => a - b);
  const enemySeats = [...enemySet].sort((a, b) => a - b);

  // Score calculation: exact legacy `o.scores?.[other]` for 1v1 without teams;
  // for multi-seat team matches, track the top enemy seat's score.
  let score: number | undefined;
  if (o.scores) {
    if (!hasTeams && (o.player === 1 || o.player === 2)) {
      const other = o.player === 1 ? 2 : 1;
      score = o.scores[other];
    } else {
      const enemyScores: number[] = [];
      for (const [k, v] of Object.entries(o.scores)) {
        const seat = Number(k);
        if (typeof v === 'number' && isEnemyOwner(seat)) enemyScores.push(v);
      }
      if (enemyScores.length > 0) score = Math.max(...enemyScores);
    }
  }

  // Ensure the observation passed to `exampleAiCommands` always carries `allies`
  // when team metadata arrived via `teams`/`players` rather than `observe()`.
  const routine: SimulationObservation = !hasExplicitAllies && myTeam !== undefined
    ? { ...o, allies: allySeats, enemies: enemySeats }
    : o;

  const civLabel = isIncaCivilization(o.civilization) ? 'Inca' : 'Britons';

  return {
    hasTeams,
    allySeats,
    enemySeats,
    isAllyOwner,
    isEnemyOwner,
    enemy: (e: { owner: number; hp: number }) => isEnemyOwner(e.owner) && e.hp > 0,
    ally: (e: { owner: number; hp: number }) => isAllyOwner(e.owner) && e.hp > 0,
    score,
    estimate: (home: Point) => hasTeams
      ? { x: o.mapWidth - home.x, y: o.mapHeight - home.y }
      : { x: o.mapWidth - home.x, y: home.y },
    routine,
    brief: (frozen: boolean) => {
      if (frozen) {
        return `Black Forest Britons mirror, player ${o.player}. Lab objective: lose your TC = lose; destroy enemy TC.\nBoth players use this SAME deterministic executor`;
      }
      if (!hasTeams && o.civilization === 'britons') {
        return `Shared match, Britons player ${o.player}. Protect your TC and destroy the enemy TC.\nYou control a deterministic executor`;
      }
      if (hasTeams) {
        const teamDetail = allySeats.length || enemySeats.length
          ? ` (allies: ${allySeats.length ? allySeats.map(s => `seat ${s}`).join(', ') : 'none'}; enemies: ${enemySeats.length ? enemySeats.map(s => `seat ${s}`).join(', ') : 'unknown'})`
          : '';
        return `Shared team match, ${civLabel} seat ${o.player}${teamDetail}. Protect your and allied TCs and destroy enemy TCs.\nYou control a deterministic executor`;
      }
      return `Shared match, ${civLabel} player ${o.player}. Protect your TC and destroy the enemy TC.\nYou control a deterministic executor`;
    },
  };
}
