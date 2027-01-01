import type { Cost, GameRules, TechRules } from './data';
import { rulesForPlayer } from './civilizations';
import { playerAttributeFor } from './rules';
import type { Entity, GameState, PlayerId } from './types';
import { hostileTarget, seatValue, playerFor } from './army-teams';

/** Disabled automatic technologies. Legacy imports lost these live relic-count prerequisites. */
const DISABLED = new Set(['automatic-699', 'automatic-700', 'automatic-701', 'automatic-702']);
const AUTO_PREFIX = 'automatic-';
const autoNodeIdCache = new Map<string, string>();

/** Extract the numeric suffix of an `automatic-<id>` key without allocating on repeat lookups. */
export function automaticNodeId(key: string): string | undefined {
  if (key.length <= 10 || key.charCodeAt(0) !== 97 || !key.startsWith(AUTO_PREFIX)) return undefined;
  let id = autoNodeIdCache.get(key);
  if (id === undefined) {
    id = key.slice(10);
    autoNodeIdCache.set(key, id);
  }
  return id;
}

/** Automatic research-time bonuses preserve their own activation gates. */
export function researchSecondsFor(state: GameState, owner: PlayerId, key: string): number {
  const rules = rulesForPlayer(state, owner), tech = rules.technologies[key];
  let seconds = tech.researchSeconds;
  for (const completed of playerFor(state, owner).researched) {
    for (const effect of technologyFor(rules, completed)?.effects ?? []) {
      if (effect.technologyId !== tech.techId || effect.attribute !== 'researchSeconds') continue;
      seconds = effect.operation === 'set' ? effect.amount : effect.operation === 'add'
        ? seconds + effect.amount : seconds * effect.amount;
    }
  }
  return Math.max(0, seconds);
}

/** Random-map Spies: paid at acceptance, including villagers inside carriers. */
export function researchCostFor(state: GameState, owner: PlayerId, key: string): Cost {
  const tech = rulesForPlayer(state, owner).technologies[key];
  const factor = playerAttributeFor(state, owner, 'researchCostMod') || 1;
  const price = { ...tech.cost };
  // DAT technology-cost edits feed an integer price: native Turks Elite Cannon
  // Galleon accepts exactly 262 wood (525 * .5), not 263 (#302). Native
  // Chinese Fletching/Plate Mail then pay 47/127 gold, not 48/128 (#260).
  // Truncate the discounted price too; float32 multiplication preserves whole
  // results such as 200 * the DAT's .899999976 research-cost factor.
  for (const resource of ['food', 'wood', 'gold', 'stone'] as const) price[resource] = Math.max(0, Math.trunc(Math.fround(Math.trunc(price[resource]) * factor)));
  if (!tech.effects.some(e => e.resource === 'spies')) return price;
  const count = (entities: Entity[]): number => entities.reduce((n, e) => e.dead ? n : n
    + (hostileTarget(state, owner, e.owner) && e.kind === 'villager' ? 1 : 0) + count(e.garrison ?? []), 0);
  return { ...price, gold: Math.round(tech.cost.gold * count(state.entities) * factor) };
}

/** Hidden nodes share the same ordered research history and effect consumers. */
export function technologyFor(rules: GameRules, key: string) {
  // Legacy imports lost these live relic-count prerequisites. Fail closed.
  if (key.length === 13 && key.charCodeAt(0) === 97 && DISABLED.has(key)) return undefined;
  const direct = rules.technologies[key];
  if (direct !== undefined) return direct;
  const nodeId = automaticNodeId(key);
  return nodeId !== undefined ? rules.civilizationBonuses?.nodes[nodeId] : undefined;
}

export function technologyRequirementsMet(
  state: GameState, owner: PlayerId, tech: Pick<TechRules, 'requires' | 'requiredTechs' | 'requiredTechCount'>,
): boolean {
  const player = seatValue(state.players, owner);
  if (tech.requiredTechCount === undefined) {
    return (tech.requires ?? []).every(key => player.researched.includes(key));
  }
  const nodes = rulesForPlayer(state, owner).civilizationBonuses?.nodes ?? {};
  return (tech.requiredTechs ?? []).filter(id => {
    const node = nodes[id];
    return node && !node.disabled && (player.researched.includes(node.key)
      || (node.age !== undefined && player.age >= node.age));
  }).length >= tech.requiredTechCount;
}
