/**
 * Structured in-game command help and research availability evaluation (#392).
 *
 * Keeps the immediate next age visible at an owned completed Town Center with
 * rule-derived prerequisites and resource shortfalls, and formats AoE2 help
 * markup into safe structured sections for the HUD's in-game tooltip.
 */
import {
  AGE_NAMES,
  TICK_SECONDS,
  type AttackValue,
  type BuildingRules,
  type Cost,
  type GameRules,
  type TechKey,
  type TechRules,
  type UnitRules,
} from '../sim/data';
import { rulesForPlayer } from '../sim/civilizations';
import { buildingRulesFor } from '../sim/rules';
import { TRAINING_QUEUE_LIMIT, activeProductionKind, civHas, productionQueuedCount, shortfall, unmetBuildingPrerequisites } from '../sim/game';
import { researchCostFor, researchSecondsFor, technologyRequirementsMet } from '../sim/technologies';
import type { BuildingKind, Entity, GameState, PlayerId, PlayerState, ResourceKind } from '../sim/types';
import { costLabel, displayName } from './names';
import { matchesHotkey } from './hotkeys';
import type { ImportedHotkey } from './assets';
import { playerFor } from '../sim/army-teams';

export interface CommandHelpCost {
  resource: ResourceKind;
  amount: number;
  available?: number;
  short?: boolean;
}

export type CommandHelpStatKind = 'hp' | 'damage' | 'pierceAttack' | 'armor' | 'pierceArmor' | 'range' | 'garrison';

export interface CommandHelpStat {
  kind: CommandHelpStatKind;
  label: string;
  value: string;
}

export type CommandStatusTone = 'locked' | 'active' | 'queued';

export interface CommandHelp {
  /** Bold ivory heading without a duplicated parenthetical cost. */
  title: string;
  /** Resource costs rendered inline beside the title. */
  costs?: CommandHelpCost[];
  /** Visual emphasis for disabled / in-progress status lines. */
  statusTone?: CommandStatusTone;
  /** Actionable locked conditions or researching/queued status lines. */
  statusLines?: string[];
  /** Body paragraphs parsed from existing help text. */
  body?: string[];
  /** Muted italic upgrade summary lines parsed from existing help text. */
  upgrades?: string[];
  /** Data-driven tactical attack-bonus line (e.g. "Strong vs: Cavalry (+15)"). */
  bonuses?: string;
  /** Real live unit/building stats rendered with stat icons. */
  stats?: CommandHelpStat[];
  /** Hotkey text rendered at the bottom of the panel. */
  hotkey?: string;
}

export type ResearchEvaluationStatus = 'unavailable' | 'ready' | 'unmet' | 'busy' | 'researching' | 'queued';

export interface ResearchEvaluation {
  visible: boolean;
  canResearch: boolean;
  status: ResearchEvaluationStatus;
  statusTone?: CommandStatusTone;
  statusLines?: string[];
  building?: Entity;
  cost?: Cost;
  tech?: TechRules;
  isNextAge: boolean;
}

export interface ResearchCommandDescriptor {
  id: string;
  techKey: TechKey;
  label: string;
  help?: string;
  slot?: number;
  enabled: boolean;
  statusKind?: 'locked' | 'researching' | 'queued';
  iconId?: number;
  tooltip: CommandHelp;
}

export interface RectBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

const COST_ORDER: readonly ResourceKind[] = ['food', 'wood', 'gold', 'stone'];
const KNOWN_FORMAT_TAGS = /<\/?(?:b|i)>|<(?:GREY|DEFAULT)>/gi;
const STAT_PLACEHOLDER_TAGS = /<(?:hp|attack|armor|piercearmor|range|garrison)>/gi;
const STATIC_COST_TAG = /<static_cost=([A-Za-z]+),(\d+)>/gi;

export function formatHelpStatValue(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 100) / 100;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

export function costEntriesFor(
  cost: Cost,
  player?: Pick<PlayerState, ResourceKind>,
): CommandHelpCost[] {
  return COST_ORDER
    .filter(resource => cost[resource] > 0)
    .map(resource => {
      const amount = Math.round(cost[resource]);
      return {
        resource,
        amount,
        ...(player ? {
          available: Math.max(0, Math.floor(player[resource] + 1e-9)),
          short: player[resource] < cost[resource],
        } : {}),
      };
    });
}

export function resourceShortfallLines(
  cost: Cost,
  player: Pick<PlayerState, ResourceKind>,
): string[] {
  const missing = COST_ORDER
    .filter(resource => cost[resource] > 0 && player[resource] < cost[resource])
    .map(resource => {
      const required = Math.round(cost[resource]);
      const have = Math.max(0, Math.min(required - 1, Math.floor(player[resource] + 1e-9)));
      const need = Math.max(1, required - have);
      return `${need} more ${resource} (${have}/${required})`;
    });
  return missing.length ? [`Need ${missing.join(', ')}`] : [];
}

/**
 * Parse AoE2 help markup into plain text paragraphs and italic upgrade lines
 * without interpreting or injecting HTML. Only AoE2's own formatting and
 * placeholder tokens are stripped; arbitrary text (including `<script>`) is
 * preserved verbatim for safe `.textContent` rendering.
 *
 * `populationSupport`, when given, is the live rules' population support for
 * the thing the help describes. The owned strings hard-code the base count
 * ("Provides 5 population."), which a civilisation bonus raises -- Inca tech
 * 495 gives Houses and Settlements +5, so the tooltip must read the supported
 * ten, not the string's five. Substituting the number keeps the reference's
 * own sentence shape and stays text-only.
 */
export function parseHelpMarkup(
  rawHelp: string | undefined,
  title?: string,
  cost?: Cost,
  populationSupport?: number,
): { body: string[]; upgrades: string[] } {
  if (!rawHelp) return { body: [], upgrades: [] };
  const body: string[] = [];
  const upgrades: string[] = [];
  const normalized = rawHelp.replace(/\\n/g, '\n');
  const lines = normalized.split('\n');
  const normalizedTitle = title?.trim().toLowerCase();
  const baseTitle = normalizedTitle?.replace(/\s*\([^)]*\)\s*$/, '').trim();

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i].trim();
    if (!rawLine) continue;
    let expanded = rawLine
      .replace(/<cost>/gi, cost ? costLabel(cost) : '')
      .replace(STATIC_COST_TAG, (_, resource: string, amount: string) => `${amount} ${resource.toLowerCase()}`);
    if (populationSupport !== undefined) {
      expanded = expanded.replace(/Provides \d+ population/gi, `Provides ${populationSupport} population`);
    }
    const withoutKnown = expanded
      .replace(STAT_PLACEHOLDER_TAGS, '')
      .replace(KNOWN_FORMAT_TAGS, '')
      .replace(/([a-z]{2,})\.([A-Z][a-z])/g, '$1. $2')
      .replace(/^Upgrades:\s+Upgrades:\s*/i, 'Upgrades: ')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
    if (!withoutKnown) continue;
    if (i === 0) {
      const hasHeadingCost = /<cost>|<static_cost=/i.test(rawLine);
      const lowerLine = withoutKnown.toLowerCase();
      const duplicatesTitle = normalizedTitle !== undefined
        && (lowerLine === normalizedTitle || (baseTitle !== undefined && baseTitle.length > 0 && lowerLine === baseTitle));
      if (hasHeadingCost || duplicatesTitle) continue;
    }
    if (/<i\b[^>]*>|<i>/i.test(rawLine) || /^Upgrades:/i.test(withoutKnown)) {
      upgrades.push(withoutKnown);
    } else {
      body.push(withoutKnown);
    }
  }
  return { body, upgrades };
}

function primaryAttack(attacks: readonly AttackValue[]): AttackValue | undefined {
  return attacks.find(a => a.class === 4 && a.amount > 0)
    ?? attacks.find(a => a.class === 3 && a.amount > 0);
}

function armorValue(armors: readonly AttackValue[], armorClass: number): number {
  return armors.find(a => a.class === armorClass)?.amount ?? 0;
}

export function unitHelpStats(unit: UnitRules): CommandHelpStat[] {
  const stats: CommandHelpStat[] = [
    { kind: 'hp', label: 'HP', value: String(Math.round(unit.hp)) },
  ];
  const attack = primaryAttack(unit.attacks)
    ?? (unit.unpacked ? primaryAttack(unit.unpacked.attacks) : undefined);
  if (attack && attack.amount > 0) {
    stats.push({
      kind: attack.class === 3 ? 'pierceAttack' : 'damage',
      label: 'Attack',
      value: formatHelpStatValue(attack.amount),
    });
  }
  stats.push(
    { kind: 'armor', label: 'Melee armor', value: formatHelpStatValue(armorValue(unit.armors, 4)) },
    { kind: 'pierceArmor', label: 'Pierce armor', value: formatHelpStatValue(armorValue(unit.armors, 3)) },
  );
  const range = unit.range && unit.range > 0 ? unit.range : unit.unpacked?.range;
  if (range && range > 0) {
    stats.push({ kind: 'range', label: 'Range', value: formatHelpStatValue(range) });
  }
  const garrison = unit.transportCapacity ?? unit.infantryCapacity;
  if (garrison && garrison > 0) {
    stats.push({ kind: 'garrison', label: 'Garrison', value: String(Math.round(garrison)) });
  }
  return stats;
}

export function buildingHelpStats(building: BuildingRules): CommandHelpStat[] {
  const stats: CommandHelpStat[] = [
    { kind: 'hp', label: 'HP', value: String(Math.round(building.hp)) },
  ];
  const attack = building.attack ? primaryAttack(building.attack.attacks) : undefined;
  if (attack && attack.amount > 0) {
    stats.push({
      kind: attack.class === 3 ? 'pierceAttack' : 'damage',
      label: 'Attack',
      value: formatHelpStatValue(attack.amount),
    });
  }
  stats.push(
    { kind: 'armor', label: 'Melee armor', value: formatHelpStatValue(armorValue(building.armors, 4)) },
    { kind: 'pierceArmor', label: 'Pierce armor', value: formatHelpStatValue(armorValue(building.armors, 3)) },
  );
  if (building.attack?.range && building.attack.range > 0) {
    stats.push({ kind: 'range', label: 'Range', value: formatHelpStatValue(building.attack.range) });
  }
  if (building.garrison?.capacity && building.garrison.capacity > 0) {
    stats.push({ kind: 'garrison', label: 'Garrison', value: String(Math.round(building.garrison.capacity)) });
  }
  return stats;
}

type PrereqClause =
  | { kind: 'age'; age: number; label: string }
  | { kind: 'tech'; key: string; name: string }
  | { kind: 'building'; buildings: BuildingKind[] }
  | { kind: 'count'; needed: number; metCount: number; metNames: string[]; remaining: PrereqClause[] };

type NodeAnalysis =
  | { state: 'met'; metLabel?: string }
  | { state: 'unreachable' }
  | { state: 'unmet'; clause: PrereqClause };

function joinList(items: string[], conjunction: 'or' | 'and'): string {
  const unique = [...new Set(items)];
  if (unique.length <= 1) return unique[0] ?? '';
  if (unique.length === 2) return `${unique[0]} ${conjunction} ${unique[1]}`;
  return `${unique.slice(0, -1).join(', ')}, ${conjunction} ${unique[unique.length - 1]}`;
}

function isBuildingAvailable(state: GameState, owner: PlayerId, rules: GameRules, kind: string): boolean {
  const building = rules.buildings[kind as BuildingKind];
  if (!building || !building.buildable) return false;
  return civHas(state, owner, 'buildings', building.availabilityId ?? building.datId);
}

function metLabelForNode(
  state: GameState,
  owner: PlayerId,
  rules: GameRules,
  nodeId: number,
  nameOfBuilding: (kind: BuildingKind) => string,
  visited: Set<number>,
): string | undefined {
  if (visited.has(nodeId)) return undefined;
  const nodes = rules.civilizationBonuses?.nodes ?? {};
  const node = nodes[nodeId];
  if (!node) return undefined;
  const player = playerFor(state, owner);
  if (node.triggeredByBuildings?.length) {
    const owned = node.triggeredByBuildings.find(kind =>
      state.entities.some(e => !e.dead && e.owner === owner && e.kind === kind && e.buildProgress === undefined));
    const chosen = (owned ?? node.triggeredByBuildings.find(k => isBuildingAvailable(state, owner, rules, k))
      ?? node.triggeredByBuildings[0]) as BuildingKind;
    return nameOfBuilding(chosen);
  }
  if (node.automatic && node.requiredTechs.length) {
    const nextVisited = new Set(visited);
    nextVisited.add(nodeId);
    for (const childId of node.requiredTechs) {
      const child = nodes[childId];
      if (!child || child.disabled) continue;
      if (player.researched.includes(child.key) || (child.age !== undefined && player.age >= child.age)) {
        const label = metLabelForNode(state, owner, rules, childId, nameOfBuilding, nextVisited);
        if (label) return label;
      }
    }
  }
  if (rules.technologies[node.key]) return rules.technologies[node.key].name;
  if (node.age !== undefined) return AGE_NAMES[node.age];
  return undefined;
}

function analyzeBonusNode(
  state: GameState,
  owner: PlayerId,
  rules: GameRules,
  nodeId: number,
  nameOfBuilding: (kind: BuildingKind) => string,
  visited: Set<number>,
): NodeAnalysis {
  const nodes = rules.civilizationBonuses?.nodes ?? {};
  const node = nodes[nodeId];
  if (!node || node.disabled) return { state: 'unreachable' };
  const player = playerFor(state, owner);
  const satisfied = player.researched.includes(node.key)
    || (node.age !== undefined && player.age >= node.age);
  if (satisfied) {
    return { state: 'met', metLabel: metLabelForNode(state, owner, rules, nodeId, nameOfBuilding, new Set(visited)) };
  }
  if (node.disabledByTechs?.some(id => player.researched.includes(nodes[id]?.key))) {
    return { state: 'unreachable' };
  }
  if (visited.has(nodeId)) return { state: 'unreachable' };
  const nextVisited = new Set(visited);
  nextVisited.add(nodeId);

  if (node.age !== undefined) {
    return { state: 'unmet', clause: { kind: 'age', age: node.age, label: AGE_NAMES[node.age] ?? `Age ${node.age}` } };
  }
  if (node.triggeredByBuildings?.length) {
    const available = node.triggeredByBuildings.filter(k => isBuildingAvailable(state, owner, rules, k)) as BuildingKind[];
    if (!available.length) return { state: 'unreachable' };
    return { state: 'unmet', clause: { kind: 'building', buildings: available } };
  }
  if (!node.automatic) {
    const publicTech = rules.technologies[node.key];
    if (publicTech && civHas(state, owner, 'technologies', publicTech.techId)) {
      return { state: 'unmet', clause: { kind: 'tech', key: node.key, name: publicTech.name } };
    }
    return { state: 'unreachable' };
  }
  if (!node.requiredTechs.length || node.requiredTechCount <= 0) {
    return { state: 'unreachable' };
  }
  let metCount = 0;
  const metNames: string[] = [];
  const remaining: PrereqClause[] = [];
  for (const childId of node.requiredTechs) {
    const result = analyzeBonusNode(state, owner, rules, childId, nameOfBuilding, nextVisited);
    if (result.state === 'met') {
      metCount += 1;
      if (result.metLabel) metNames.push(result.metLabel);
    } else if (result.state === 'unmet') {
      remaining.push(result.clause);
    }
  }
  if (metCount + remaining.length < node.requiredTechCount) {
    return { state: 'unreachable' };
  }
  if (node.requiredTechCount === 1 && metCount === 0 && remaining.length === 1) {
    return { state: 'unmet', clause: remaining[0] };
  }
  return {
    state: 'unmet',
    clause: { kind: 'count', needed: node.requiredTechCount, metCount, metNames, remaining },
  };
}

function formatBuildingCount(
  clause: Extract<PrereqClause, { kind: 'count' }>,
  nameOfBuilding: (kind: BuildingKind) => string,
  excludeKinds: Set<BuildingKind> = new Set(),
): string {
  const allKinds = clause.remaining
    .filter((c): c is Extract<PrereqClause, { kind: 'building' }> => c.kind === 'building')
    .flatMap(c => c.buildings);
  const filteredKinds = allKinds.filter(kind => !excludeKinds.has(kind));
  const options = (filteredKinds.length ? filteredKinds : allKinds).map(nameOfBuilding);
  const stillNeed = Math.max(1, clause.needed - clause.metCount);
  if (clause.metCount === 0) {
    return `${clause.needed} qualifying buildings (0/${clause.needed}: ${joinList(options, 'or')})`;
  }
  const builtPart = clause.metNames.length ? `built: ${[...new Set(clause.metNames)].join(', ')}; ` : '';
  return `${clause.needed} qualifying buildings (${clause.metCount}/${clause.needed} — ${builtPart}need ${stillNeed} more: ${joinList(options, 'or')})`;
}

function formatPrereqClause(
  clause: PrereqClause,
  nameOfBuilding: (kind: BuildingKind) => string,
): string {
  if (clause.kind === 'age') return `Reach ${clause.label}`;
  if (clause.kind === 'tech') return `Research ${clause.name}`;
  if (clause.kind === 'building') return `${joinList(clause.buildings.map(nameOfBuilding), 'or')} (0/1)`;
  if (clause.needed === 1 && clause.metCount === 0) {
    const singleBuildings = clause.remaining
      .filter((c): c is Extract<PrereqClause, { kind: 'building' }> => c.kind === 'building');
    const excluded = new Set<BuildingKind>(singleBuildings.flatMap(c => c.buildings));
    // Present single-building shortcuts first (e.g. "Castle (0/1) or 2 qualifying buildings ...").
    const ordered = [
      ...singleBuildings,
      ...clause.remaining.filter(c => c.kind !== 'building'),
    ];
    return ordered.map(sub => {
      if (sub.kind === 'count' && sub.needed >= 2 && sub.remaining.every(r => r.kind === 'building')) {
        return formatBuildingCount(sub, nameOfBuilding, excluded);
      }
      return formatPrereqClause(sub, nameOfBuilding);
    }).join(' or ');
  }
  if (clause.needed >= 2 && clause.remaining.every(r => r.kind === 'building')) {
    return formatBuildingCount(clause, nameOfBuilding);
  }
  return `${clause.metCount}/${clause.needed} prerequisites: ${clause.remaining.map(c => formatPrereqClause(c, nameOfBuilding)).join(', ')}`;
}

/**
 * Derive unmet prerequisite messages strictly from the active player's rules.
 * Never fabricates building requirements for fallback rules that do not have them.
 */
export function describeTechnologyPrerequisites(
  state: GameState,
  owner: PlayerId,
  tech: TechRules,
  nameOfBuilding: (kind: BuildingKind) => string = kind => displayName(kind),
): string[] {
  const rules = rulesForPlayer(state, owner);
  const player = playerFor(state, owner);
  if (tech.requiredTechCount === undefined) {
    const lines: string[] = [];
    if (player.age < tech.requiresAge) {
      lines.push(`Requires ${AGE_NAMES[tech.requiresAge] ?? `Age ${tech.requiresAge}`}`);
    }
    for (const reqKey of tech.requires ?? []) {
      if (!player.researched.includes(reqKey)) {
        const reqName = rules.technologies[reqKey]?.name ?? displayName(reqKey);
        lines.push(`Requires ${reqName}`);
      }
    }
    return lines;
  }

  if (technologyRequirementsMet(state, owner, tech)) return [];

  const requiredTechs = tech.requiredTechs ?? [];
  const analyses = requiredTechs.map(id => analyzeBonusNode(state, owner, rules, id, nameOfBuilding, new Set()));
  const metCount = analyses.filter(a => a.state === 'met').length;
  const unmetClauses = analyses
    .filter((a): a is Extract<NodeAnalysis, { state: 'unmet' }> => a.state === 'unmet')
    .map(a => a.clause);

  if (!unmetClauses.length) {
    return ['Prerequisites not yet met'];
  }
  if (tech.requiredTechCount >= requiredTechs.length) {
    return unmetClauses.map(clause => `Requires: ${formatPrereqClause(clause, nameOfBuilding)}`);
  }
  const metNames = analyses
    .filter((a): a is Extract<NodeAnalysis, { state: 'met' }> => a.state === 'met')
    .map(a => a.metLabel)
    .filter((label): label is string => Boolean(label));
  return [`Requires: ${formatPrereqClause({
    kind: 'count',
    needed: tech.requiredTechCount,
    metCount,
    metNames,
    remaining: unmetClauses,
  }, nameOfBuilding)}`];
}

export interface BuildCommandEvaluation {
  enabled: boolean;
  statusKind?: 'locked';
  statusTone?: CommandStatusTone;
  statusLines?: string[];
}

/**
 * Format actionable unmet building-prerequisite lines for the villager build
 * menu and refusal message (#405), including live construction progress when
 * an owned prerequisite foundation is already going up.
 */
export function describeBuildingPrerequisites(
  state: GameState,
  owner: PlayerId,
  kind: BuildingKind,
  nameOfBuilding: (kind: BuildingKind) => string = k => displayName(k),
): string[] {
  const unmet = unmetBuildingPrerequisites(state, owner, kind);
  if (!unmet.length) return [];
  return unmet.map(clause => {
    const label = joinList(clause.map(nameOfBuilding), 'or');
    const foundations = state.entities.filter(
      (e): e is Entity & { buildProgress: number } =>
        !e.dead && e.owner === owner && clause.includes(e.kind as BuildingKind) && typeof e.buildProgress === 'number',
    );
    if (foundations.length) {
      const best = Math.max(...foundations.map(f => f.buildProgress));
      const pct = Math.max(0, Math.min(99, Math.floor(best * 100)));
      return `Requires: ${label} (0/1 — under construction, ${pct}%)`;
    }
    return `Requires: ${label} (0/1)`;
  });
}

/**
 * Authoritative villager build-button state (#405):
 * - Unlocked buildings remain clickable (`enabled: true`) even when resources
 *   are short so pressing plays AoE2's `"not enough <resource>"` refusal (#70).
 * - Buildings whose prerequisite building has not yet been completed render
 *   locked (`enabled: false`, `statusKind: 'locked'`) with structured `#392`
 *   in-game tooltip status lines (and zero native `title` attributes).
 */
export function evaluateBuildCommand(
  state: GameState,
  owner: PlayerId,
  kind: BuildingKind,
  nameOfBuilding: (kind: BuildingKind) => string = k => displayName(k),
): BuildCommandEvaluation {
  const prereqLines = describeBuildingPrerequisites(state, owner, kind, nameOfBuilding);
  if (!prereqLines.length) {
    return { enabled: true };
  }
  const building = buildingRulesFor(state, owner, kind);
  const statusLines = [
    ...prereqLines,
    ...resourceShortfallLines(building.cost, playerFor(state, owner)),
  ];
  return {
    enabled: false,
    statusKind: 'locked',
    statusTone: 'locked',
    statusLines,
  };
}

/**
 * Single authoritative UI guard for research visibility and execution.
 * Shared by command-grid construction and `runUiCommand('research-...')` so
 * pointer clicks and hotkeys obey identical ownership, rule, prereq, cost,
 * queue and active-research checks.
 */
export function evaluateResearchCommand(
  state: GameState,
  owner: PlayerId,
  selection: readonly Entity[],
  techKey: string,
  nameOfBuilding: (kind: BuildingKind) => string = kind => displayName(kind),
): ResearchEvaluation {
  const rules = rulesForPlayer(state, owner);
  const player = playerFor(state, owner);
  const tech = Object.hasOwn(rules.technologies, techKey)
    ? rules.technologies[techKey as TechKey]
    : undefined;
  if (!tech) return { visible: false, canResearch: false, status: 'unavailable', isNextAge: false };
  if (state.mode === 'regicide' && tech.effects.some(e => e.resource === 'spies')) {
    return { visible: false, canResearch: false, status: 'unavailable', isNextAge: false };
  }
  if (!civHas(state, owner, 'technologies', tech.techId)) {
    return { visible: false, canResearch: false, status: 'unavailable', isNextAge: false };
  }
  if (rules.civilizationBonuses?.nodes[tech.techId]?.disabled) {
    return { visible: false, canResearch: false, status: 'unavailable', isNextAge: false };
  }
  const ownedCompleted = selection.filter(e =>
    !e.dead && e.owner === owner && e.kind === tech.researchedAt && e.buildProgress === undefined);
  if (!ownedCompleted.length) {
    return { visible: false, canResearch: false, status: 'unavailable', isNextAge: false };
  }
  if (player.researched.includes(techKey)) {
    return { visible: false, canResearch: false, status: 'unavailable', isNextAge: false };
  }

  const isAgeTech = tech.grantsAge !== undefined;
  const isNextAge = isAgeTech && tech.researchedAt === 'town-center' && tech.grantsAge === player.age + 1;
  if (isAgeTech && !isNextAge) {
    return { visible: false, canResearch: false, status: 'unavailable', isNextAge: false };
  }

  const building = ownedCompleted.find(e => !e.researching && !e.training)
    ?? ownedCompleted.find(e => !e.researching && productionQueuedCount(e) < TRAINING_QUEUE_LIMIT)
    ?? ownedCompleted.find(e => productionQueuedCount(e) < TRAINING_QUEUE_LIMIT)
    ?? ownedCompleted[0];
  const cost = researchCostFor(state, owner, techKey);

  const activeHolder = state.entities.find(
    e => !e.dead && e.owner === owner && e.researching?.tech === techKey && activeProductionKind(e) === 'research',
  );
  if (activeHolder) {
    if (!isNextAge) return { visible: false, canResearch: false, status: 'researching', building, cost, tech, isNextAge };
    const totalTicks = Math.max(1, researchSecondsFor(state, owner, techKey) / TICK_SECONDS);
    const pct = Math.max(0, Math.min(100, Math.floor((1 - activeHolder.researching!.remainingTicks / totalTicks) * 100)));
    return {
      visible: true,
      canResearch: false,
      status: 'researching',
      statusTone: 'active',
      statusLines: [`Currently researching (${pct}%)`],
      building,
      cost,
      tech,
      isNextAge,
    };
  }

  const queuedHolder = state.entities.find(
    e => !e.dead && e.owner === owner && (
      e.researchQueue?.includes(techKey)
      || (e.researching?.tech === techKey && activeProductionKind(e) !== 'research')
    ),
  );
  if (queuedHolder) {
    if (!isNextAge) return { visible: false, canResearch: false, status: 'queued', building, cost, tech, isNextAge };
    return {
      visible: true,
      canResearch: false,
      status: 'queued',
      statusTone: 'queued',
      statusLines: ['Queued for research'],
      building,
      cost,
      tech,
      isNextAge,
    };
  }

  const ageGateMet = tech.requiredTechCount !== undefined || player.age >= tech.requiresAge;
  const reqsMet = ageGateMet && technologyRequirementsMet(state, owner, tech);
  if (!reqsMet && !isNextAge) {
    return { visible: false, canResearch: false, status: 'unmet', building, cost, tech, isNextAge };
  }

  const busy = Boolean(building.researching && !state.researchQueueVersion);
  const shortResource = shortfall(state, owner, cost);
  const statusLines: string[] = [];
  if (!reqsMet) {
    statusLines.push(...describeTechnologyPrerequisites(state, owner, tech, nameOfBuilding));
  }
  if (shortResource) {
    statusLines.push(...resourceShortfallLines(cost, player));
  }
  if (busy) {
    const busyTech = rules.technologies[building.researching!.tech as TechKey]?.name
      ?? displayName(building.researching!.tech);
    statusLines.push(`${nameOfBuilding(building.kind as BuildingKind)} is currently researching ${busyTech}`);
  }

  const canResearch = reqsMet && !shortResource && !busy;
  return {
    visible: true,
    canResearch,
    status: canResearch ? 'ready' : busy && reqsMet && !shortResource ? 'busy' : 'unmet',
    statusTone: canResearch ? undefined : 'locked',
    statusLines: statusLines.length ? statusLines : undefined,
    building,
    cost,
    tech,
    isNextAge,
  };
}

/**
 * Build the research command descriptors for the current selection, including
 * the always-visible immediate next age at an owned completed Town Center.
 */
export function researchCommandsForSelection(
  state: GameState,
  owner: PlayerId,
  selection: readonly Entity[],
  nameOfBuilding: (kind: BuildingKind) => string = kind => displayName(kind),
): ResearchCommandDescriptor[] {
  const rules = rulesForPlayer(state, owner);
  const player = playerFor(state, owner);
  const descriptors: ResearchCommandDescriptor[] = [];

  for (const [key, tech] of Object.entries(rules.technologies) as [TechKey, TechRules][]) {
    const evaluation = evaluateResearchCommand(state, owner, selection, key, nameOfBuilding);
    if (!evaluation.visible || !evaluation.cost) continue;
    const cost = evaluation.cost;
    const title = evaluation.isNextAge ? `Advance to ${tech.name}` : `Research ${tech.name}`;
    const parsed = parseHelpMarkup(tech.help, title, cost);
    const statusKind = evaluation.status === 'researching'
      ? 'researching'
      : evaluation.status === 'queued'
        ? 'queued'
        : evaluation.canResearch ? undefined : 'locked';
    descriptors.push({
      id: `research-${key}`,
      techKey: key,
      label: `${title} (${costLabel(cost)})`,
      help: parsed.body.length ? parsed.body.join('\n') : undefined,
      slot: tech.button,
      enabled: evaluation.canResearch,
      statusKind,
      iconId: tech.iconId,
      tooltip: {
        title,
        costs: costEntriesFor(cost, player),
        statusTone: evaluation.statusTone,
        statusLines: evaluation.statusLines,
        body: parsed.body.length ? parsed.body : undefined,
        upgrades: parsed.upgrades.length ? parsed.upgrades : undefined,
      },
    });
  }
  return descriptors;
}

/** What the gate's Lock/Unlock toggle says, overridable from the manifest's
 * own strings. */
export interface GateLockCopy {
  lockLabel?: string;
  unlockLabel?: string;
  lockHelp?: string;
  unlockHelp?: string;
}

/**
 * The toggle's default copy. The reference names the pair "Lock/Unlock Gate"
 * (its hotkey string 19122) and explains each direction ("Lock the Gate so it
 * does not open when your units try to pass through it", string 41104), but
 * says nothing of co-op allies, whom a locked gate here stops too -- so the
 * help says that outright instead of leaving a teammate to discover it at the
 * wall.
 */
export const GATE_LOCK_COPY: Required<GateLockCopy> = {
  lockLabel: 'Lock Gate',
  unlockLabel: 'Unlock Gate',
  lockHelp: 'Lock the gate so it stays closed and blocks every unit that tries to pass, allies included, until it is unlocked.',
  unlockHelp: 'Unlock the gate so friendly units, allies included, can pass through it again.',
};

/** The toggle's structured hover help (#392's panel): the state a click enters
 * as the title, its explanation as the body. */
export function gateLockTooltip(toggle: { label: string; help?: string }): CommandHelp {
  return { title: toggle.label, body: toggle.help ? [toggle.help] : undefined };
}

export function formatCommandAriaLabel(button: {
  label: string;
  hotkey?: string;
  enabled: boolean;
  tooltip?: CommandHelp;
}): string {
  const base = `${button.label}${button.hotkey ? ` (${button.hotkey.toUpperCase()})` : ''}`;
  const status = button.tooltip?.statusLines?.join('; ');
  if (!button.enabled && status) return `${base} — ${status}`;
  return base;
}

/**
 * Find the first enabled command matching a keyboard event. Disabled commands
 * (including locked/researching/queued next ages) are never matched.
 */
export function matchEnabledCommandHotkey<T extends { id: string; enabled: boolean; hotkey?: string; binding?: ImportedHotkey }>(
  commands: readonly T[],
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>,
): T | undefined {
  return commands.find(command => command.enabled
    && matchesHotkey(
      event,
      command.binding ?? (command.hotkey ? { key: command.hotkey } : undefined),
      command.id.startsWith('train-') || command.id === 'reseed-farm' || command.id.startsWith('exchange-'),
    ));
}

/**
 * Place the command tooltip anchored left above the bottom command panel,
 * clamped strictly inside the viewport with margin.
 */
export function clampTooltipPosition(
  anchorRect: RectBox,
  tooltipSize: { width: number; height: number },
  viewport: { width: number; height: number },
  margin = 10,
  gap = 10,
): { left: number; top: number } {
  const safeMargin = Number.isFinite(margin) && margin >= 0 ? margin : 10;
  const safeGap = Number.isFinite(gap) && gap >= 0 ? gap : 10;
  const vw = Number.isFinite(viewport.width) && viewport.width > 0 ? viewport.width : 1280;
  const vh = Number.isFinite(viewport.height) && viewport.height > 0 ? viewport.height : 800;
  const tw = Number.isFinite(tooltipSize.width) && tooltipSize.width > 0 ? tooltipSize.width : 360;
  const th = Number.isFinite(tooltipSize.height) && tooltipSize.height > 0 ? tooltipSize.height : 140;
  const anchorLeft = Number.isFinite(anchorRect.left) ? anchorRect.left : 0;
  const anchorTop = Number.isFinite(anchorRect.top) ? anchorRect.top : vh - 200;

  const maxLeft = Math.max(safeMargin, vw - tw - safeMargin);
  const maxTop = Math.max(safeMargin, vh - th - safeMargin);
  const desiredLeft = Math.max(safeMargin, anchorLeft + safeMargin);
  const desiredTop = anchorTop - th - safeGap;
  return {
    left: Math.round(Math.max(safeMargin, Math.min(maxLeft, desiredLeft))),
    top: Math.round(Math.max(safeMargin, Math.min(maxTop, desiredTop))),
  };
}

export interface CommandTooltipItem {
  id: string;
  label: string;
  help?: string;
  hotkey?: string;
  enabled: boolean;
  tooltip?: CommandHelp;
}

export interface CommandTooltipIcons {
  resourceIcon(resource: ResourceKind): string | undefined;
  statIcon(kind: CommandHelpStatKind): string | undefined;
}

function buildFallbackTooltip(item: CommandTooltipItem): CommandHelp {
  const parsed = parseHelpMarkup(item.help, item.label);
  return {
    title: item.label,
    body: parsed.body.length ? parsed.body : undefined,
    upgrades: parsed.upgrades.length ? parsed.upgrades : undefined,
    hotkey: item.hotkey,
  };
}

/**
 * In-game hover/focus help panel for `#command-grid` buttons (#392).
 *
 * Uses strictly safe DOM construction (`createElement` + `textContent`) and
 * grid-level pointer hit-testing so disabled buttons (such as a locked next
 * age) display live hover help across browsers that suppress pointer events
 * directly on `<button disabled>`.
 */
export class CommandTooltip {
  private items = new Map<string, { item: CommandTooltipItem; slot: number }>();
  private hoveredId?: string;
  private hoveredSlot?: number;
  private lastRenderSignature = '';
  private onPointerOver: (event: Event) => void;
  private onPointerMove: (event: Event) => void;
  private onPointerLeave: () => void;
  private onFocusIn: (event: Event) => void;
  private onFocusOut: () => void;
  private onWindowBlur: () => void;

  constructor(
    readonly element: HTMLElement,
    private commandPanel: HTMLElement,
    private commandGrid: HTMLElement,
    private icons: CommandTooltipIcons,
    private isBlocked: () => boolean,
  ) {
    this.element.hidden = true;
    this.onPointerOver = event => this.handlePointer(event);
    this.onPointerMove = event => this.handlePointer(event);
    this.onPointerLeave = () => this.hide();
    this.onFocusIn = event => {
      const target = event.target as HTMLElement | null;
      const button = target?.closest?.<HTMLElement>('.command-button');
      if (button?.dataset.command) this.showFor(button.dataset.command);
    };
    this.onFocusOut = () => this.hide();
    this.onWindowBlur = () => this.hide();

    this.commandGrid.addEventListener('pointerover', this.onPointerOver);
    this.commandGrid.addEventListener('mouseover', this.onPointerOver);
    this.commandGrid.addEventListener('pointermove', this.onPointerMove);
    this.commandGrid.addEventListener('mousemove', this.onPointerMove);
    this.commandGrid.addEventListener('pointerleave', this.onPointerLeave);
    this.commandGrid.addEventListener('mouseleave', this.onPointerLeave);
    this.commandGrid.addEventListener('focusin', this.onFocusIn);
    this.commandGrid.addEventListener('focusout', this.onFocusOut);
    if (typeof addEventListener === 'function') addEventListener('blur', this.onWindowBlur);
  }

  get activeCommandId(): string | undefined {
    return this.element.hidden ? undefined : this.hoveredId;
  }

  destroy(): void {
    this.hide();
    this.commandGrid.removeEventListener('pointerover', this.onPointerOver);
    this.commandGrid.removeEventListener('mouseover', this.onPointerOver);
    this.commandGrid.removeEventListener('pointermove', this.onPointerMove);
    this.commandGrid.removeEventListener('mousemove', this.onPointerMove);
    this.commandGrid.removeEventListener('pointerleave', this.onPointerLeave);
    this.commandGrid.removeEventListener('mouseleave', this.onPointerLeave);
    this.commandGrid.removeEventListener('focusin', this.onFocusIn);
    this.commandGrid.removeEventListener('focusout', this.onFocusOut);
    if (typeof removeEventListener === 'function') removeEventListener('blur', this.onWindowBlur);
  }

  /** Sync with the currently rendered 15-cell command grid. */
  sync(placed: readonly (CommandTooltipItem | undefined)[]): void {
    this.items.clear();
    for (let i = 0; i < placed.length; i++) {
      const item = placed[i];
      if (item) this.items.set(item.id, { item, slot: i + 1 });
    }
    if (!this.hoveredId) return;
    if (this.isBlocked()) {
      this.hide();
      return;
    }
    const current = this.items.get(this.hoveredId);
    if (!current || (this.hoveredSlot !== undefined && current.slot !== this.hoveredSlot)) {
      this.hide();
      return;
    }
    this.render(current.item);
  }

  showFor(commandId: string): void {
    if (this.isBlocked()) {
      this.hide();
      return;
    }
    const entry = this.items.get(commandId);
    if (!entry) {
      this.hide();
      return;
    }
    this.hoveredId = commandId;
    this.hoveredSlot = entry.slot;
    this.render(entry.item);
  }

  hide(): void {
    this.hoveredId = undefined;
    this.hoveredSlot = undefined;
    this.lastRenderSignature = '';
    this.element.hidden = true;
    this.element.replaceChildren();
  }

  reposition(): void {
    if (this.element.hidden) return;
    const viewport = {
      width: typeof innerWidth === 'number' && innerWidth > 0 ? innerWidth : 1280,
      height: typeof innerHeight === 'number' && innerHeight > 0 ? innerHeight : 800,
    };
    // Reset stale left/top and cap max dimensions before measuring so a previous
    // right-shifted tooltip never shrink-wraps the newly rendered content.
    this.element.style.maxWidth = `${Math.max(120, Math.min(440, viewport.width - 20))}px`;
    this.element.style.maxHeight = `${Math.max(80, viewport.height - 20)}px`;
    this.element.style.left = '0px';
    this.element.style.top = '0px';
    const anchor = this.commandPanel.getBoundingClientRect?.()
      ?? { left: 0, top: viewport.height - 200, width: 330, height: 200 };
    const box = this.element.getBoundingClientRect?.() ?? { width: 360, height: 140 };
    const pos = clampTooltipPosition(
      anchor,
      { width: box.width || 360, height: box.height || 140 },
      viewport,
    );
    this.element.style.left = `${pos.left}px`;
    this.element.style.top = `${pos.top}px`;
  }

  private handlePointer(event: Event): void {
    if (this.isBlocked()) {
      this.hide();
      return;
    }
    const target = event.target as HTMLElement | null;
    const direct = target?.closest?.<HTMLElement>('.command-button');
    if (direct?.dataset.command) {
      this.showFor(direct.dataset.command);
      return;
    }
    const pointer = event as Partial<MouseEvent>;
    if (typeof pointer.clientX === 'number' && typeof pointer.clientY === 'number') {
      const hit = this.hitTestButton(pointer.clientX, pointer.clientY);
      if (hit?.dataset.command) {
        this.showFor(hit.dataset.command);
        return;
      }
    }
    this.hide();
  }

  private hitTestButton(clientX: number, clientY: number): HTMLElement | undefined {
    const buttons = this.commandGrid.querySelectorAll<HTMLElement>('.command-button');
    for (const button of buttons) {
      const rect = button.getBoundingClientRect?.();
      if (!rect || rect.width <= 0 || rect.height <= 0) continue;
      if (clientX >= rect.left && clientX <= rect.right && clientY >= rect.top && clientY <= rect.bottom) {
        return button;
      }
    }
    return undefined;
  }

  private render(item: CommandTooltipItem): void {
    const help: CommandHelp = item.tooltip
      ? { ...item.tooltip, hotkey: item.tooltip.hotkey ?? item.hotkey }
      : buildFallbackTooltip(item);
    const signature = JSON.stringify(help);
    if (!this.element.hidden && signature === this.lastRenderSignature) return;
    this.lastRenderSignature = signature;

    const nodes: HTMLElement[] = [];

    // 1. Header: bold ivory serif label, optional keycap badge, + inline cost pills.
    const header = document.createElement('div');
    header.className = 'command-tooltip-header';
    const title = document.createElement('span');
    title.className = 'command-tooltip-title';
    title.textContent = help.title;
    header.append(title);

    if (help.hotkey) {
      const keycap = document.createElement('kbd');
      keycap.className = 'command-tooltip-key';
      keycap.textContent = help.hotkey.toUpperCase();
      header.append(keycap);
    }

    if (help.costs?.length) {
      const costs = document.createElement('span');
      costs.className = 'command-tooltip-costs';
      for (const entry of help.costs) {
        const chip = document.createElement('span');
        chip.className = entry.short ? 'command-tooltip-cost short' : 'command-tooltip-cost';
        chip.setAttribute('aria-label', `${entry.amount} ${entry.resource}`);
        const iconUrl = this.icons.resourceIcon(entry.resource);
        if (iconUrl) {
          const icon = document.createElement('span');
          icon.className = 'command-tooltip-icon';
          icon.style.backgroundImage = `url('${iconUrl}')`;
          icon.setAttribute('aria-hidden', 'true');
          const amount = document.createElement('span');
          amount.className = 'command-tooltip-amount';
          amount.textContent = String(entry.amount);
          chip.append(icon, amount);
        } else {
          const swatch = document.createElement('span');
          swatch.className = `command-tooltip-swatch resource-${entry.resource}`;
          swatch.setAttribute('aria-hidden', 'true');
          const amount = document.createElement('span');
          amount.className = 'command-tooltip-amount';
          amount.textContent = `${entry.amount} ${entry.resource}`;
          chip.append(swatch, amount);
        }
        costs.append(chip);
      }
      header.append(costs);
    }
    nodes.push(header);

    // 2. Actionable locked requirements or active/queued status.
    if (help.statusLines?.length) {
      const status = document.createElement('div');
      status.className = `command-tooltip-status tone-${help.statusTone ?? 'locked'}`;
      for (const line of help.statusLines) {
        const row = document.createElement('div');
        row.className = 'command-tooltip-status-line';
        row.textContent = line;
        status.append(row);
      }
      nodes.push(status);
    }

    // 3. Clear body prose from existing help text.
    if (help.body?.length) {
      const body = document.createElement('div');
      body.className = 'command-tooltip-body';
      for (const paragraph of help.body) {
        const p = document.createElement('div');
        p.className = 'command-tooltip-paragraph';
        p.textContent = paragraph;
        body.append(p);
      }
      nodes.push(body);
    }

    // 4. Muted italic upgrades line(s).
    if (help.upgrades?.length) {
      const upgrades = document.createElement('div');
      upgrades.className = 'command-tooltip-upgrades';
      for (const line of help.upgrades) {
        const row = document.createElement('div');
        row.textContent = line;
        upgrades.append(row);
      }
      nodes.push(upgrades);
    }

    // 4b. Data-driven tactical attack-bonus matchup line.
    if (help.bonuses) {
      const bonuses = document.createElement('div');
      bonuses.className = 'command-tooltip-bonuses';
      bonuses.textContent = help.bonuses;
      nodes.push(bonuses);
    }

    // 5. Relevant stat icons and real live values.
    if (help.stats?.length) {
      const stats = document.createElement('div');
      stats.className = 'command-tooltip-stats';
      for (const stat of help.stats) {
        const chip = document.createElement('span');
        chip.className = 'command-tooltip-stat';
        chip.setAttribute('aria-label', `${stat.label}: ${stat.value}`);
        const iconUrl = this.icons.statIcon(stat.kind);
        if (iconUrl) {
          const icon = document.createElement('span');
          icon.className = 'command-tooltip-icon';
          icon.style.backgroundImage = `url('${iconUrl}')`;
          icon.setAttribute('aria-hidden', 'true');
          const value = document.createElement('span');
          value.className = 'command-tooltip-stat-value';
          value.textContent = stat.value;
          chip.append(icon, value);
        } else {
          const text = document.createElement('span');
          text.className = 'command-tooltip-stat-value';
          text.textContent = `${stat.label} ${stat.value}`;
          chip.append(text);
        }
        stats.append(chip);
      }
      nodes.push(stats);
    }

    // 6. Hotkey footer.
    if (help.hotkey) {
      const footer = document.createElement('div');
      footer.className = 'command-tooltip-hotkey';
      footer.textContent = `Hotkey: ${help.hotkey.toUpperCase()}`;
      nodes.push(footer);
    }

    this.element.replaceChildren(...nodes);
    this.element.hidden = false;
    this.reposition();
  }
}
