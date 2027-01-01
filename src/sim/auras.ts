import { TICK_SECONDS, isUnit, isBuilding } from './data';
import { unitRulesForEntity, buildingRulesForEntity } from './rules';
import { rulesForPlayer } from './civilizations';
import { technologyFor } from './technologies';
import type { GameState } from './types';
import { armySeat, occupiedSeats, sameSide, playerFor } from './army-teams';

/** Passive XS healing tasks. Resolve converted sources through their captured
 * rules, and apply the strongest overlapping aura once per recipient.
 * Only deployed entities participate; cargo receives ordinary garrison healing,
 * not an additional aura. Geometry/stacking/cargo policy remains inferred. */
export function updateHealingAuras(state: GameState, candidates: readonly import('./types').Entity[] = state.entities): void {
  let kinds: Map<number, Set<string>> | undefined;
  for (const owner of occupiedSeats(state)) {
    const researched = playerFor(state, owner).researched;
    if (!researched.length) continue;
    const rules = rulesForPlayer(state, owner);
    let enabled: Set<string> | undefined;
    for (let r = 0, rLen = researched.length; r < rLen; r++) {
      const effects = technologyFor(rules, researched[r])?.effects;
      if (!effects) continue;
      for (let e = 0, eLen = effects.length; e < eLen; e++) {
        const effect = effects[e];
        if (effect.healingAura && effect.unit) {
          if (!enabled) enabled = new Set();
          enabled.add(effect.unit);
        }
      }
    }
    if (enabled) {
      if (!kinds) kinds = new Map();
      kinds.set(owner, enabled);
    }
  }
  let sources: import('./types').Entity[] | undefined;
  for (let i = 0, len = candidates.length; i < len; i++) {
    const source = candidates[i];
    if (source.dead || source.hp <= 0 || source.buildProgress !== undefined || source.kind === 'resource') continue;
    if (!source.convertedRules?.healingAura && !source.convertedBuildingRules?.healingAura
      && (!kinds || !kinds.get(source.owner)?.has(source.kind))) continue;
    if (!isUnit(source.kind) && !isBuilding(source.kind)) continue;
    if (!sources) sources = [];
    sources.push(source);
  }
  if (!sources) return;
  const rates = new Map<number, number>();
  for (const source of sources) {
    const aura = (isBuilding(source.kind) ? buildingRulesForEntity(state, source)
      : unitRulesForEntity(state, source)).healingAura;
    if (!aura || (source.owner && armySeat(state, source.owner)?.defeated)) continue;
    for (let i = 0, len = candidates.length; i < len; i++) {
      const target = candidates[i];
      if (target.id === source.id || target.dead || target.hp <= 0 || target.hp >= target.maxHp
        || target.kind === 'resource' || !sameSide(state, target.owner, source.owner)
        || target.buildProgress !== undefined) continue;
      const rules = rulesForPlayer(state, target.owner);
      const targetRules = isUnit(target.kind) ? (target.convertedRules ?? rules.units[target.kind])
        : isBuilding(target.kind) ? (target.convertedBuildingRules ?? rules.buildings[target.kind]) : undefined;
      if (!targetRules || !(aura.targetClasses.includes(targetRules.datClass ?? -1)
        || aura.targetUnitIds?.includes(targetRules.datId ?? -1))) continue;
      const dx = source.position.x - target.position.x, dy = source.position.y - target.position.y;
      if (dx * dx + dy * dy > aura.range * aura.range) continue;
      rates.set(target.id, Math.max(rates.get(target.id) ?? 0, aura.hitPointsPerSecond));
    }
  }
  if (!rates.size) return;
  for (let i = 0, len = candidates.length; i < len; i++) {
    const target = candidates[i];
    const rate = rates.get(target.id);
    if (rate) target.hp = Math.min(target.maxHp, target.hp + rate * TICK_SECONDS);
  }
}
