import { createRecovery } from './recover';
import type { PlayerObservation } from '../../protocol/types';
import { isSeat } from '../../sim/army-teams';
import type { Command, PlayerId } from '../../sim/types';
import { validateCommand, explain } from '../../protocol/validate';
import { execute } from './base';
import { opposition, type GroveObservation } from './opposition';
import { parseStrategy, type Strategy } from './plan';
import { createTactics } from './tactics';
import { infrastructure, constructionScreen } from './sites';
import { createWoodRelocations, economy } from './eco';
import { createScout } from './scout';
import { protectHome } from './repair';

const POLICY_COMMAND_KINDS = new Set(['build', 'train', 'research', 'order', 'reseed', 'stop']);

function validPolicyCommand(c: Command): boolean {
  if (c.player === 1 || c.player === 2) return validateCommand(c);
  if (!isSeat(c.player) || !POLICY_COMMAND_KINDS.has(c.kind)) return false;
  return validateCommand({ ...c, player: 2 });
}

/**
 * Project a seat 3..5 observation onto seat 2 for `base.execute` (which validates
 * its wire boundary with the legacy 2-player `validateCommand`), preserving exact
 * entity IDs, enemy relations, and ally immunity (`owner: 3` + `allies: [3]`).
 * Legacy seats 1 and 2 pass straight through untouched for 100% frozen parity.
 */
function projectForBase(o: PlayerObservation): GroveObservation {
  if (o.player === 1 || o.player === 2) return o;
  const opp = opposition(o);
  const remapOwner = (owner: PlayerId | 0): PlayerId | 0 => {
    if (owner === 0) return 0;
    if (owner === o.player) return 2;
    return opp.isEnemyOwner(owner) ? 1 : 3;
  };
  const remapSeat = (seat: PlayerId): PlayerId => (seat === o.player ? 2 : opp.isEnemyOwner(seat) ? 1 : 3);
  const ext = o as GroveObservation;
  const hasAllies = opp.allySeats.length > 0;
  return {
    ...o,
    player: 2,
    allies: hasAllies ? [3] : [],
    enemies: [1],
    teams: undefined,
    players: undefined,
    ...(o.scores ? { scores: { 1: opp.score ?? 0, 2: o.scores[o.player] ?? 0 } } : {}),
    ...(o.winner !== undefined ? { winner: remapSeat(o.winner) } : {}),
    ...(o.wonderCountdowns ? {
      wonderCountdowns: o.wonderCountdowns.map(w => ({ ...w, owner: remapSeat(w.owner) })),
    } : {}),
    ...(o.treason ? {
      treason: { ...o.treason, kings: o.treason.kings.map(k => ({ ...k, owner: remapSeat(k.owner) })) },
    } : {}),
    entities: o.entities.map(e => ({ ...e, owner: remapOwner(e.owner) })),
    memory: o.memory.map(m => ({ ...m, owner: remapOwner(m.owner) })),
    ...(ext.teamVictory ? { teamVictory: ext.teamVictory } : {}),
  };
}

export function createPolicy() {
  const tactics = createTactics(), scout = createScout(), recovery = createRecovery();
  const wood = createWoodRelocations();
  return (o: PlayerObservation, plan: Strategy, decisionTime: number): Command[] => {
    if ((o as GroveObservation).teamVictory) return [];
    const full = parseStrategy(plan);
    // Defer the siege option, not age research, until the agreed economy goal.
    const siege = full.gatherStone && o.age >= 3;
    const { development, formation, ...ordinary } = full;
    // Pass the same coordinates to the site screen that a subsequent public
    // observation can recover. Otherwise a tangent farm can overlap a camp.
    const baseInput = projectForBase(o);
    const routine = execute(baseInput, { ...ordinary, gatherStone: siege }, decisionTime).map(raw => {
      const c = raw.player === o.player ? raw : { ...raw, player: o.player };
      return c.kind === 'build' && ['mining-camp', 'lumber-camp', 'mill', 'settlement'].includes(c.building)
        ? { ...c, target: { x: Math.round(c.target.x * 100) / 100, y: Math.round(c.target.y * 100) / 100 } } : c;
    });
    // The optional post-Imperial siege budget remains the original controller's.
    const screen = siege ? constructionScreen(o) : null;
    const funded = screen ? routine.filter(c => c.kind !== 'build' || (screen.validSite(c.building, c.target)
      && c.builderIds.every(id => o.entities.some(e => e.id === id && screen.approach(e, c.target)))))
      : economy(o, full, infrastructure(o, full, routine), wood);
    const seen = new Set(o.entities.map(e => e.id));
    const mine = new Set(o.entities.filter(e => e.owner === o.player).map(e => e.id));
    const proposals = protectHome(o, scout(o, tactics(o, full, funded))).map(cmd => {
      const c = JSON.parse(JSON.stringify(cmd)) as Command;
      if (!validPolicyCommand(c)) throw Error(`Invalid order: ${explain(validateCommand)}`);
      if (!POLICY_COMMAND_KINDS.has(c.kind))
        throw Error(`Unexpected command kind ${c.kind}`);
      const ids = 'entityIds' in c ? c.entityIds : 'builderIds' in c ? c.builderIds
        : 'buildingId' in c ? [c.buildingId] : [];
      if (c.player !== o.player || ids.some(id => !mine.has(id))) throw Error('Not a visible owned actor');
      if ('targetId' in c && c.targetId != null && !seen.has(c.targetId)) throw Error('No target ID under fog');
      return c;
    });

    const batch = recovery(o, proposals);
    // Only the parallel-plot extension can issue a farm while there is
    // already a foundation. Tactics can append military orders after the
    // economy stage, so finish the append at the public command boundary.
    const index = batch.findIndex(c => c.kind === 'build' && c.building === 'farm');
    if (index < 0 || o.age !== 2 || !o.entities.some(e =>
      e.owner === o.player && e.kind === 'farm' && e.hp > 0 && e.buildProgress !== undefined))
      return batch;
    const plot = batch[index];
    if (plot.kind !== 'build' || plot.builderIds.length !== 1) throw Error('Unexpected plot builder');
    const original = batch.filter((_, i) => i !== index);
    if (original.some(c => c.kind === 'build' || ('entityIds' in c && c.entityIds.includes(plot.builderIds[0]))))
      throw Error('Conflicting parallel plot order');
    return [...original, plot];
  };
}
