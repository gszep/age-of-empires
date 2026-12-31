import { opposition } from './opposition';
/** Observation-only Lab tactics. One instance per match seat; call every 3 seconds.
 * Distances/HP thresholds are policy choices, not native AoE2 rules. Combat range,
 * pathfinding, attack timing and damage remain the simulation's responsibility.
 */
import type { ObservedEntity, PlayerObservation } from '../../protocol/types';
import type { Command, EntityKind, Point } from '../../sim/types';
import { isBuilding, isUnit } from '../../sim/data';

export interface TacticsParams {
  stance: 'hold' | 'raid' | 'push';
  wave: number;
  formation: 'focus' | 'screen' | 'preserve';
}
const ranged = new Set<EntityKind>([
  'archer', 'crossbowman', 'arbalester', 'skirmisher', 'elite-skirmisher',
  'longbowman', 'elite-longbowman',
]);
const conventional = new Set<EntityKind>([
  ...ranged, 'militia', 'man-at-arms', 'long-swordsman', 'two-handed-swordsman',
  'champion', 'spearman', 'pikeman', 'halberdier',
]);
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const busy = (e: ObservedEntity) => e.activity === 'attacking'
  || (e.order !== 'idle' && e.order !== 'move');
type Issued = { key: string; at: Point; from: Point; time: number };

export function createTactics(): (
  o: PlayerObservation, p: TacticsParams, commands: Command[],
) => Command[] {
  const issued = new Map<number, Issued>();
  const deployed = new Set<number>();
  const retreating = new Set<number>();
  return (o, p, commands) => {
    if (o.winner || o.draw) return commands;
    const own = o.entities.filter(e => e.owner === o.player && e.hp > 0);
    // Explicit nonconventional/queued commands reserve their actors. Never
    // override a stop, garrison queue, pack, attack-ground, delete, etc.
    const reserved = new Set(commands.flatMap(c =>
      c.player === o.player && 'entityIds' in c && (c.kind !== 'order' || c.queue)
        ? c.entityIds : []));
    const army = own.filter(e => conventional.has(e.kind) && !reserved.has(e.id))
      .sort((a, b) => a.id - b.id);
    const ids = new Set(army.map(e => e.id));
    for (const id of issued.keys()) if (!ids.has(id)) issued.delete(id);
    for (const id of deployed) if (!ids.has(id)) deployed.delete(id);
    for (const id of retreating) if (!ids.has(id)) retreating.delete(id);
    // Split, do not discard, mixed orders. Everything except ordinary orders
    // for this narrow roster survives byte-for-byte (or with only actors split).
    const result: Command[] = commands.flatMap(c => {
      if (c.player !== o.player || c.kind !== 'order' || c.queue) return [c];
      const entityIds = c.entityIds.filter(id => !ids.has(id));
      return entityIds.length === c.entityIds.length ? [c]
        : entityIds.length ? [{ ...c, entityIds }] : [];
    });
    const homes = own.filter(e => e.kind === 'town-center');
    const home = homes[0];
    const { enemy } = opposition(o);
    const targetable = (e: ObservedEntity) => enemy(e) && !e.livestock && (isUnit(e.kind) || isBuilding(e.kind));
    const enemies = o.entities.filter(targetable);
    const intruders = enemies.filter(e => !isBuilding(e.kind)
      && homes.some(h => distance(h, e) <= 12));
    const clip = (at: Point): Point => ({
      x: Math.max(.5, Math.min(o.mapWidth - .5, at.x)),
      y: Math.max(.5, Math.min(o.mapHeight - .5, at.y)),
    });
    const send = (u: ObservedEntity, at: Point, key: string, targetId?: number) => {
      const last = issued.get(u.id);
      if (last?.key === key) {
        // Keep an accepted route/attack rather than resetting it every poll.
        if (targetId !== undefined && u.order === 'attack') return;
        if (targetId === undefined && u.order === 'move'
          && (distance(u, last.from) > .3 || o.time - last.time < 12)) return;
        if (o.time - last.time < 9) return;
      }
      const target = clip(at);
      result.push({ kind: 'order', player: o.player, entityIds: [u.id], target,
        ...(targetId === undefined ? {} : { targetId }) });
      issued.set(u.id, { key, at: target, from: { x: u.x, y: u.y }, time: o.time });
    };
    // Choose a short withdrawal that increases visible-enemy clearance without
    // crossing the visible front. The engine finds a legal path; this is not a
    // terrain/reachability oracle, and unknown threats cannot be guaranteed safe.
    const withdraw = (u: ObservedEntity) => {
      const threats = enemies.filter(e => distance(u, e) < 16);
      const nearest = Math.min(...threats.map(e => distance(u, e)));
      const last = issued.get(u.id);
      if (last?.key === 'retreat' && u.order === 'move'
        && (distance(u, last.from) > .3 || o.time - last.time < 12)
        && threats.every(e => distance(e, last.at) >= 5)) return;
      if (nearest >= 10 && (!home || distance(u, home) <= 12)
        && u.order === 'idle') return;
      let best: Point | undefined;
      let score = -Infinity;
      for (let i = 0; i < 16; i++) {
        const angle = i * Math.PI / 8;
        const at = clip({ x: u.x + Math.cos(angle) * 8, y: u.y + Math.sin(angle) * 8 });
        if (o.explored[Math.floor(at.y)]?.[Math.floor(at.x)] !== '1') continue;
        // Avoid routing straight into a known building/resource centre.
        if (o.entities.some(e => (isBuilding(e.kind) || e.kind === 'resource')
          && distance(e, at) < (isBuilding(e.kind) ? 4 : 1))) continue;
        const clearance = Math.min(16, ...threats.map(e => distance(e, at)));
        const mid = { x: (u.x + at.x) / 2, y: (u.y + at.y) / 2 };
        if (threats.some(e => distance(e, mid) < distance(e, u) - .25)) continue;
        const value = clearance - (home ? distance(at, home) * .15 : 0);
        if (value > score) { best = at; score = value; }
      }
      if (best) {
        // A newly dangerous destination may replace a route, but not every poll.
        if (last?.key === 'retreat' && o.time - last.time < 6) return;
        if (last?.key === 'retreat') issued.delete(u.id);
        send(u, best, 'retreat');
      }
    };
    for (const u of army) {
      if (p.formation !== 'preserve' || u.hp / u.maxHp >= .65) retreating.delete(u.id);
      else if (u.hp / u.maxHp < .35) retreating.add(u.id);
      if (retreating.has(u.id)) {
        deployed.delete(u.id);
        // Deliberate emergency exception to windup protection: a critically
        // wounded fighter must be able to leave an actual attack, not just idle.
        withdraw(u);
      }
    }
    const ready = army.filter(u => !retreating.has(u.id) && !busy(u));
    if (p.stance === 'hold' || intruders.length) deployed.clear();
    if (!intruders.length && p.stance === 'hold') {
      for (const u of ready) {
        if (!home) continue;
        if (distance(u, home) > 8) {
          // Stop outside the TC footprint, never use its ID (would garrison).
          const d = distance(u, home);
          send(u, { x: home.x + (u.x - home.x) * 5 / d,
            y: home.y + (u.y - home.y) * 5 / d }, 'home');
        } else if (u.order === 'move' && issued.get(u.id)?.key !== 'home') {
          result.push({ kind: 'stop', player: o.player, entityIds: [u.id] });
          issued.delete(u.id);
        }
      }
      return result;
    }
    if (!intruders.length) {
      const recruits = ready.filter(u => !deployed.has(u.id));
      const wave = Math.max(1, Math.ceil(p.wave));
      if (recruits.length >= wave) {
        for (const u of p.stance === 'raid' ? recruits.slice(0, wave) : recruits) deployed.add(u.id);
      }
    }
    const party = intruders.length ? ready : ready.filter(u => deployed.has(u.id));
    if (!party.length) return result;
    const centre = {
      x: party.reduce((sum, u) => sum + u.x, 0) / party.length,
      y: party.reduce((sum, u) => sum + u.y, 0) / party.length,
    };
    const rank = (e: ObservedEntity) => intruders.length ? (e.kind === 'villager' ? 1 : 0)
      : p.stance === 'raid' ? (e.kind === 'villager' ? 0 : isBuilding(e.kind) ? 2 : 1)
        : e.kind === 'town-center' ? 0 : isBuilding(e.kind) ? 1 : 2;
    const candidates = intruders.length ? intruders : enemies;
    const target = [...candidates].sort((a, b) => rank(a) - rank(b)
      // Meaningful classes first; reachable nearby wounded targets break ties.
      || (distance(centre, a) + a.hp / a.maxHp * 3)
        - (distance(centre, b) + b.hp / b.maxHp * 3) || a.id - b.id)[0];
    if (target) {
      const bows = army.filter(u => ranged.has(u.kind) && !retreating.has(u.id));
      const screen = p.formation === 'screen' && bows.length
        ? candidates.filter(e => !isBuilding(e.kind) && e.kind !== 'villager'
          && bows.some(b => distance(b, e) <= 7))
          .sort((a, b) => Math.min(...bows.map(u => distance(u, a)))
            - Math.min(...bows.map(u => distance(u, b))) || a.id - b.id)[0]
        : undefined;
      for (const u of party) {
        const at = !ranged.has(u.kind) && screen ? screen : target;
        // Ranged units ATTACK; the engine approaches to actual researched range.
        send(u, at, `attack:${at.id}`, at.id);
      }
    } else {
      // No unseen IDs. Use only a supplied executor waypoint or last-seen
      // building location; do not invent an omniscient enemy-base position.
      const remembered = o.memory.filter(e => targetable(e) && isBuilding(e.kind))
        .sort((a, b) => rank(a) - rank(b) || distance(centre, a) - distance(centre, b))[0];
      const waypoint = commands.find(c => c.kind === 'order' && c.player === o.player
        && c.entityIds.some(id => party.some(u => u.id === id)));
      const at = remembered ?? (waypoint?.kind === 'order' ? waypoint.target : undefined);
      if (at) for (const u of party) {
        if (distance(u, at) > 2) send(u, at, `travel:${at.x}:${at.y}`);
      }
    }
    return result;
  };
}
