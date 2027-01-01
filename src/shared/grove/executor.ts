import { createRecovery } from './recover';
import type { PlayerObservation } from '../../protocol/types';
import type { Command } from '../../sim/types';
import { validateCommand, explain } from '../../protocol/validate';
import { execute } from './base';
import { parseStrategy, type Strategy } from './plan';
import { createTactics } from './tactics';
import { infrastructure, constructionScreen } from './sites';
import { createWoodRelocations, economy } from './eco';
import { createScout } from './scout';
import { protectHome } from './repair';

export function createPolicy() {
  const tactics = createTactics(), scout = createScout(), recovery = createRecovery();
  const wood = createWoodRelocations();
  return (o: PlayerObservation, plan: Strategy, decisionTime: number): Command[] => {
    const full = parseStrategy(plan);
    // Defer the siege option, not age research, until the agreed economy goal.
    const siege = full.gatherStone && o.age >= 3;
    const { development, formation, ...ordinary } = full;
    // Pass the same coordinates to the site screen that a subsequent public
    // observation can recover. Otherwise a tangent farm can overlap a camp.
    const routine = execute(o, { ...ordinary, gatherStone: siege }, decisionTime).map(c =>
      c.kind === 'build' && ['mining-camp', 'lumber-camp', 'mill'].includes(c.building)
        ? { ...c, target: { x: Math.round(c.target.x * 100) / 100, y: Math.round(c.target.y * 100) / 100 } } : c);
    // The optional post-Imperial siege budget remains the original controller's.
    const screen = siege ? constructionScreen(o) : null;
    const funded = screen ? routine.filter(c => c.kind !== 'build' || (screen.validSite(c.building, c.target)
      && c.builderIds.every(id => o.entities.some(e => e.id === id && screen.approach(e, c.target)))))
      : economy(o, full, infrastructure(o, full, routine), wood);
    const seen = new Set(o.entities.map(e => e.id));
    const mine = new Set(o.entities.filter(e => e.owner === o.player).map(e => e.id));
    const proposals = protectHome(o, scout(o, tactics(o, full, funded))).map(cmd => {
      const c = JSON.parse(JSON.stringify(cmd)) as Command;
      if (!validateCommand(c)) throw Error(`Invalid order: ${explain(validateCommand)}`);
      if (!['build', 'train', 'research', 'order', 'reseed', 'stop'].includes(c.kind))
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
