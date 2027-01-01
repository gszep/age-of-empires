import { AGE_NAMES, type Cost } from '../sim/data';
import type { GameState, PlayerId, BuildingKind, UnitKind } from '../sim/types';
import { rulesForPlayer } from '../sim/civilizations';
import { buildingPrerequisitesMet, civHas, trainableUnitsAt } from '../sim/game';
import { researchCostFor, technologyRequirementsMet } from '../sim/technologies';
import type { UiAssets } from './assets';
import { buildMenu } from './build-menu';
import { plainHelp } from './names';
import { playerFor } from '../sim/army-teams';

export interface TechTreeNode {
  nodeId: number; buildingId: number; ageId: number; simId?: number;
  useType: 'Tech' | 'Unit' | 'Building'; nodeType?: string; nodeStatus: string;
  iconId: number; nameStringId: number; helpStringId: number; name?: string; help?: string;
  newColumn?: boolean; upgradedFromId?: number;
  linkId?: number; linkType?: string; triggerTechId?: number;
  prerequisites: { id: number; type: string }[];
}
export interface TechTreeData { civId: string; nodes: TechTreeNode[] }
export interface TechTreeLayout {
  width: number; height: number; ageWidth: number;
  ages: { name: string; height: number }[]; title: string; close: string;
}
export type TreeStatus = 'disabled' | 'unsupported' | 'researched' | 'available' | 'locked';
export interface TreeNodeModel extends TechTreeNode {
  name: string; help: string; cost?: Cost; status: TreeStatus; simKey?: string;
  category: 'Units' | 'Buildings' | 'Techs';
}
export interface CivSummary {
  civKey: string;
  name: string;
  bonuses: string[];
  teamBonus: string;
  uniqueUnits: string[];
  uniqueTechs: string[];
}
export interface TechTreeModel {
  civilization: string;
  civKey?: string;
  /** Player's current unlocked age (0=Dark..3=Imperial) when viewing own civ; undefined in static comparison mode. */
  currentAge?: number;
  /** True when viewing another civ for static comparison (strictly fog-safe: never shows enemy research). */
  comparing?: boolean;
  /** Optional list of switchable civs (e.g. Britons / Inca) for the comparison bar. */
  availableCivs?: { key: string; label: string; isOwn: boolean }[];
  civSummary?: CivSummary;
  nodes: TreeNodeModel[];
}

const KNOWN_CIV_SUMMARIES: Readonly<Record<string, Omit<CivSummary, 'civKey'>>> = {
  britons: {
    name: 'Britons',
    bonuses: [
      'Town Centers cost -50% wood starting in Castle Age',
      'Foot archers (except Skirmishers) +1 range in Castle Age, +1 in Imperial Age (+2 total)',
      'Shepherds work 25% faster',
    ],
    teamBonus: 'Archery Ranges work 10% faster',
    uniqueUnits: ['Longbowman'],
    uniqueTechs: ['Yeomen (+1 foot archer range, +2 tower attack)', 'Warwolf (Trebuchets deal blast damage, 100% accuracy vs units)'],
  },
  inca: {
    name: 'Inca',
    bonuses: [
      'Start with a free Llama',
      'Villagers benefit from Blacksmith infantry upgrades starting in Castle Age',
      'Houses support 10 population',
      'Buildings cost -15% stone',
      'Military units cost -10/-15/-20/-25% food per Age',
    ],
    teamBonus: 'Start with a free Llama',
    uniqueUnits: ['Kamayuk', 'Slinger'],
    uniqueTechs: ['Andean Sling (Skirmishers & Slingers have no minimum range, +1 attack)', 'Fabric Shields (Kamayuks, Slingers & Eagles +1/+2 armor)'],
  },
};

/**
 * Derive a concise, DAT-backed civilization summary for the Tech Tree header
 * (Britons, Inca, or any loaded civilization profile).
 */
export function civTechTreeSummary(civKey: string, state: GameState, owner: PlayerId): CivSummary {
  const normalized = civKey.toLowerCase();
  const base = KNOWN_CIV_SUMMARIES[normalized];
  const civRules = state.rules.civilizations?.[normalized]
    ?? (state.players[owner]?.civilization === normalized ? rulesForPlayer(state, owner) : undefined);
  const displayName = civRules?.civilization.displayName ?? civRules?.civilization.name ?? base?.name ?? civKey;
  if (base) {
    return { civKey: normalized, ...base, name: displayName };
  }
  const uniqueTechs = Object.values(civRules?.technologies ?? {})
    .filter(t => t.requiresAge >= 2 && (t.researchedAt === 'castle'))
    .map(t => t.name)
    .slice(0, 2);
  return {
    civKey: normalized,
    name: displayName,
    bonuses: [],
    teamBonus: '',
    uniqueUnits: [],
    uniqueTechs,
  };
}

const DEFAULT_TECHTREE_AGES: readonly { name: string; height: number }[] = AGE_NAMES.map(name => ({ name, height: 0 }));

function cleanTreeToken(value: string | undefined): string {
  if (!value) return '';
  const trimmed = value.trim();
  return trimmed === 'undefined' || trimmed === 'NaN' ? '' : trimmed;
}

function formatTreeHelp(node: Pick<TreeNodeModel, 'help' | 'cost'>): string {
  const cleaned = cleanTreeToken(node.help);
  return cleaned ? plainHelp(cleaned, node.cost).replace(/\s*\(\s*\)/g, '').trim() : '';
}

/** Read-only tree availability, not a promise that a command is payable or has
 * a producer. Use the same sim gates as the command grid, never native static
 * ResearchedCompleted as a player's research history. IDs are typed namespaces.
 * When `compareCiv` differs from `playerFor(state, owner).civilization`, returns
 * a strictly fog-safe static comparison model (never reading enemy research). */
export function techTreeModel(tree: TechTreeData, state: GameState, owner: PlayerId,
  strings: Record<string, string> = {}, compareCiv?: string, availableCivKeys?: readonly string[]): TechTreeModel {
  const ownCiv = playerFor(state, owner).civilization;
  const targetCiv = compareCiv ?? ownCiv;
  const comparing = targetCiv !== ownCiv;
  const rules = comparing
    ? (state.rules.civilizations?.[targetCiv] ?? rulesForPlayer(state, owner))
    : rulesForPlayer(state, owner);
  const player = playerFor(state, owner);
  const techs = Object.entries(rules.technologies);
  const buildings = Object.entries(rules.buildings), units = Object.entries(rules.units);
  const buildable = comparing ? new Set<BuildingKind>() : new Set([...buildMenu(rules, player.age, 'economic', player.researched),
    ...buildMenu(rules, player.age, 'military', player.researched)]
    .filter(kind => buildingPrerequisitesMet(state, owner, kind)));
  const trainable = comparing ? new Map<number, Set<UnitKind>>() : new Map(buildings.map(([key, rule]) => [rule.datId,
    new Set(trainableUnitsAt(state, owner, key as BuildingKind))]));
  const ready = (key: string) => {
    const tech = rules.technologies[key];
    return civHas(state, owner, 'technologies', tech.techId)
      && !rules.civilizationBonuses?.nodes[tech.techId]?.disabled
      && (tech.requiredTechCount !== undefined || player.age >= tech.requiresAge)
      && technologyRequirementsMet(state, owner, tech);
  };
  const availableCivs = availableCivKeys?.length
    ? availableCivKeys.map(key => ({
      key,
      label: state.rules.civilizations?.[key]?.civilization.displayName
        ?? KNOWN_CIV_SUMMARIES[key]?.name
        ?? key.charAt(0).toUpperCase() + key.slice(1),
      isOwn: key === ownCiv,
    }))
    : undefined;
  const civilization = cleanTreeToken(rules.civilization.displayName)
    || cleanTreeToken(rules.civilization.name)
    || cleanTreeToken(tree.civId)
    || 'Civilization';
  return {
    civilization,
    civKey: targetCiv,
    currentAge: comparing ? undefined : player.age,
    comparing,
    availableCivs,
    civSummary: civTechTreeSummary(targetCiv, state, owner),
    nodes: tree.nodes.map(node => {
      const techNode = node.useType === 'Tech', buildingNode = node.useType === 'Building';
      const entityId = node.simId ?? node.nodeId;
      const entity = buildingNode
        ? buildings.find(([, b]) => (b.availabilityId ?? b.datId) === entityId || b.datId === entityId)
        : units.find(([, u]) => (u.treeUnitId ?? u.datId) === entityId);
      const tech = techs.find(([, t]) => t.techId === (techNode ? node.nodeId : node.triggerTechId))
        ?? (!techNode && entity ? techs.find(([, t]) => t.upgrades?.some(u => u.to === entity[0])) : undefined);
      const simKey = techNode ? tech?.[0] : entity?.[0];
      const cost = techNode
        ? (tech ? researchCostFor(state, owner, tech[0]) : undefined)
        : (entity?.[1].cost ?? (tech ? researchCostFor(state, owner, tech[0]) : undefined));
      let status: TreeStatus = 'locked';
      if (node.nodeStatus === 'NotAvailable') status = 'disabled';
      else if (!simKey) status = 'unsupported';
      else if (comparing) status = 'available';
      else if (node.simId !== undefined && (player.age < node.ageId - 1
        || (!buildingNode && !technologyRequirementsMet(state, owner, {
          requiredTechs: node.prerequisites.filter(p => p.type === 'Tech').map(p => p.id),
          requiredTechCount: node.prerequisites.filter(p => p.type === 'Tech').length,
        })))) status = 'locked';
      else if (tech && player.researched.includes(tech[0])) status = 'researched';
      else if (techNode || tech) { if (tech && ready(tech[0])) status = 'available'; }
      else if (buildingNode ? buildable.has(simKey as BuildingKind) : trainable.get(node.buildingId)?.has(simKey as UnitKind)) status = 'available';
      const localizedName = Number.isFinite(node.nameStringId) ? strings[node.nameStringId] : undefined;
      const parsedName = cleanTreeToken(plainHelp(cleanTreeToken(localizedName) || cleanTreeToken(node.name)).replace(/\s+/g, ' '));
      const fallbackId = Number.isFinite(node.nodeId) ? String(node.nodeId) : '';
      const name = parsedName || simKey || `${node.useType} ${fallbackId}`.trim() || 'Node';
      const localizedHelp = Number.isFinite(node.helpStringId) ? strings[node.helpStringId] : undefined;
      const help = cleanTreeToken(localizedHelp) || cleanTreeToken(node.help);
      return { ...node, name, help, ...(cost ? { cost } : {}), simKey, status,
        category: techNode ? 'Techs' : buildingNode ? 'Buildings' : 'Units' };
    }),
  };
}

/** Native false keeps a building in an existing column. Prefer the source's
 * upgrade/identity/link target; unlinked auxiliaries follow the preceding
 * building. Union rather than recursive links also handles forward targets
 * (Market precedes Mill in the source) without losing either node. */
export function techTreeColumns<T extends TechTreeNode>(nodes: T[]): { id: number; nodes: T[] }[] {
  const buildings = nodes.filter(n => n.useType === 'Building');
  const byId = new Map(buildings.map(n => [n.nodeId, n]));
  const parents = new Map<number, number>();
  const root = (id: number): number => {
    while (parents.has(id)) id = parents.get(id)!;
    return id;
  };
  for (const [i, building] of buildings.entries()) {
    if (building.newColumn !== false) continue;
    const target = [building.upgradedFromId, building.simId, building.linkId, buildings[i - 1]?.nodeId]
      .find(id => id !== undefined && id !== building.nodeId && byId.has(id));
    if (target !== undefined && root(building.nodeId) !== root(target)) parents.set(root(building.nodeId), root(target));
  }
  const columns = new Map<number, T[]>();
  for (const node of nodes) {
    const id = root(node.useType === 'Building' ? node.nodeId : node.buildingId);
    if (!columns.has(id)) columns.set(id, []);
    columns.get(id)!.push(node);
  }
  return [...columns].map(([id, nodes]) => ({ id, nodes }));
}

const labels: Record<TreeStatus, string> = {
  disabled: 'Unavailable to this civilization', unsupported: 'Not supported in this simulation',
  researched: 'Researched', available: 'Available in tree', locked: 'Requirements not met',
};

/** Read-only current-player adaptation of screentechtree.json. */
export class TechTreeDialog {
  readonly element: HTMLDialogElement;
  private previousFocus?: HTMLElement;
  private buttons: HTMLButtonElement[] = [];
  private ageRows: HTMLTableRowElement[] = [];
  private nodes: TreeNodeModel[] = [];
  private preview: HTMLElement;
  private selected = -1;
  private activeCivKey?: string;
  onSelectCiv?: (civKey: string) => void;
  constructor(root: HTMLElement, private ui: UiAssets | undefined,
    private icon: (category: TreeNodeModel['category'], index: number) => string | undefined,
    private sound: () => void = () => {}) {
    const dialog = this.element = document.createElement('dialog');
    dialog.id = 'techtree-dialog'; dialog.setAttribute('aria-labelledby', 'techtree-title');
    const headerEl = document.createElement('header');
    const h2 = document.createElement('h2'); h2.id = 'techtree-title';
    const switcher = document.createElement('div'); switcher.className = 'techtree-civ-switcher'; switcher.setAttribute('role', 'tablist'); switcher.setAttribute('aria-label', 'Compare civilization');
    const close = document.createElement('button'); close.setAttribute('data-techtree-close', '');
    headerEl.append(h2, switcher, close);
    const summaryEl = document.createElement('div'); summaryEl.className = 'techtree-civ-summary';
    const legend = document.createElement('p'); legend.className = 'techtree-legend';
    legend.textContent = 'Available in tree ≠ ready to pay/train. Costs, producers and queues still apply. Grey: civilization-disabled; dashed: unsupported; green ✓: researched.';
    const scroll = document.createElement('div'); scroll.className = 'techtree-scroll';
    const table = document.createElement('table');
    table.append(document.createElement('thead'), document.createElement('tbody'));
    scroll.append(table);
    const preview = document.createElement('section'); preview.className = 'techtree-preview'; preview.setAttribute('aria-label', 'Node details');
    dialog.append(headerEl, summaryEl, legend, scroll, preview);
    const layout = ui?.techTreeLayout;
    if (layout && Number.isFinite(layout.width) && layout.width > 0 && Number.isFinite(layout.height) && layout.height > 0) {
      dialog.style.aspectRatio = `${layout.width} / ${layout.height}`;
    }
    const closeBtn = dialog.querySelector<HTMLButtonElement>('[data-techtree-close]') ?? close;
    close.textContent = cleanTreeToken(layout?.close) || 'Back';
    closeBtn.textContent = cleanTreeToken(layout?.close) || 'Back';
    closeBtn.addEventListener('click', () => { this.sound(); this.close(); });
    dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    dialog.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'F2') {
        event.preventDefault();
        this.sound();
        this.close();
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        if (this.open) { this.sound(); this.close(); }
      }
    });
    dialog.addEventListener('keypress', event => event.stopPropagation());
    this.preview = preview;
    root.append(dialog);
  }
  get open(): boolean { return this.element.open; }
  get viewedCiv(): string | undefined { return this.activeCivKey; }
  show(model: TechTreeModel): void {
    const civChanged = this.activeCivKey !== model.civKey;
    if (this.open && !civChanged) { this.update(model); return; }
    if (!this.open) this.previousFocus = document.activeElement as HTMLElement;
    this.activeCivKey = model.civKey;
    const layout = this.ui?.techTreeLayout;
    const title = cleanTreeToken(layout?.title) || 'Technology Tree';
    const civ = cleanTreeToken(model.civilization) || 'Civilization';
    this.element.querySelector('h2')!.textContent = `${title} — ${civ}${model.comparing ? ' (Compare)' : ''}`;
    this.renderCivSwitcher(model);
    this.renderCivSummary(model);
    this.nodes = model.nodes; this.buttons = []; this.ageRows = []; this.selected = -1;
    this.preview.textContent = 'Hover, focus or click a node for its original description.';
    const head = this.element.querySelector('thead')!, body = this.element.querySelector('tbody')!;
    head.replaceChildren(); body.replaceChildren();
    const columns = techTreeColumns(model.nodes);
    const header = document.createElement('tr'); header.append(document.createElement('th'));
    for (const { id } of columns) {
      const th = document.createElement('th');
      const colName = cleanTreeToken(model.nodes.find(n => n.useType === 'Building' && n.nodeId === id)?.name);
      th.textContent = colName || (Number.isFinite(id) ? `Building ${id}` : 'Building');
      header.append(th);
    }
    head.append(header);
    const ages = layout?.ages?.length ? layout.ages : DEFAULT_TECHTREE_AGES;
    const validWidth = layout && Number.isFinite(layout.width) && layout.width > 0 && Number.isFinite(layout.ageWidth) && layout.ageWidth > 0;
    const validHeight = layout && Number.isFinite(layout.height) && layout.height > 0;
    for (const [age, row] of ages.entries()) {
      const tr = document.createElement('tr'), label = document.createElement('th');
      label.textContent = cleanTreeToken(row.name) || AGE_NAMES[age] || `Age ${age + 1}`;
      label.scope = 'row';
      if (validWidth) label.style.minWidth = `${(layout!.ageWidth / layout!.width) * 100}vw`;
      if (validHeight && Number.isFinite(row.height) && row.height > 0) {
        tr.style.height = `${(row.height / layout!.height) * 65}vh`;
      }
      tr.append(label);
      this.ageRows[age] = tr;
      for (const column of columns) {
        const td = document.createElement('td'), group = document.createElement('div');
        td.dataset.column = String(column.id);
        group.className = 'techtree-group'; td.append(group);
        for (const [i, node] of model.nodes.entries()) {
          if (!column.nodes.includes(node) || node.ageId !== age + 1) continue;
          const button = document.createElement('button'); button.className = 'techtree-node';
          button.dataset.node = `${node.useType}:${node.nodeId}`;
          const image = this.icon(node.category, node.iconId);
          if (image) { const icon = document.createElement('span'); icon.className = 'techtree-icon'; icon.style.backgroundImage = image; button.append(icon); }
          const name = document.createElement('span'); name.className = 'techtree-name'; name.textContent = node.name; button.append(name);
          for (const event of ['mouseenter', 'focus', 'click']) button.addEventListener(event, () => { this.selected = i; this.describe(); });
          this.buttons[i] = button; group.append(button);
        }
        tr.append(td);
      }
      body.append(tr);
    }
    this.update(model);
    if (!this.open) this.element.showModal();
  }
  private renderCivSwitcher(model: TechTreeModel): void {
    const switcher = this.element.querySelector<HTMLElement>('.techtree-civ-switcher');
    if (!switcher) return;
    switcher.replaceChildren();
    if (!model.availableCivs || model.availableCivs.length < 2) return;
    for (const civ of model.availableCivs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'techtree-civ-tab';
      btn.dataset.civTab = civ.key;
      btn.dataset.active = String(civ.key === model.civKey);
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(civ.key === model.civKey));
      btn.textContent = civ.isOwn ? `${civ.label} (You)` : civ.label;
      btn.addEventListener('click', () => {
        if (civ.key === this.activeCivKey) return;
        this.sound();
        this.onSelectCiv?.(civ.key);
      });
      switcher.append(btn);
    }
  }
  private renderCivSummary(model: TechTreeModel): void {
    const container = this.element.querySelector<HTMLElement>('.techtree-civ-summary');
    if (!container) return;
    container.replaceChildren();
    const summary = model.civSummary;
    if (!summary) return;
    const line = (label: string, text: string) => {
      if (!text) return;
      const span = document.createElement('span');
      span.className = 'techtree-summary-item';
      span.textContent = `${label}: ${text}`;
      container.append(span);
    };
    if (summary.uniqueUnits.length) line('Unique Units', summary.uniqueUnits.join(', '));
    if (summary.uniqueTechs.length) line('Unique Techs', summary.uniqueTechs.join(' · '));
    if (summary.teamBonus) line('Team Bonus', summary.teamBonus);
    if (summary.bonuses.length) line('Bonuses', summary.bonuses.join(' · '));
  }
  update(model: TechTreeModel): void {
    if (model.civKey !== undefined && this.activeCivKey !== undefined && model.civKey !== this.activeCivKey) {
      this.show(model);
      return;
    }
    this.nodes = model.nodes;
    for (const [age, tr] of this.ageRows.entries()) {
      if (!tr) continue;
      tr.dataset.ageUnlocked = model.currentAge !== undefined && age <= model.currentAge ? 'true' : 'false';
      tr.dataset.ageCurrent = model.currentAge !== undefined && age === model.currentAge ? 'true' : 'false';
    }
    for (const [i, node] of model.nodes.entries()) {
      const button = this.buttons[i]; if (!button) continue;
      button.dataset.status = node.status;
      const detail = formatTreeHelp(node);
      button.title = detail ? `${node.name} — ${labels[node.status]}\n${detail}` : `${node.name} — ${labels[node.status]}`;
      button.setAttribute('aria-label', `${node.name}: ${labels[node.status]}`);
    }
    this.describe();
  }
  private describe(): void {
    const node = this.nodes[this.selected]; if (!node) return;
    const previous = node.linkId !== undefined
      ? this.nodes.find(n => n.nodeId === node.linkId && n.nodeType === node.linkType)
      : undefined;
    const detail = formatTreeHelp(node);
    this.preview.textContent = `${node.name} — ${labels[node.status]}${node.simKey ? ` (${node.simKey})` : ''}${detail ? `\n${detail}` : ''}${previous ? `\nLinked from: ${previous.name}` : ''}`;
  }
  close(): void {
    if (!this.element.open) return;
    this.element.close();
    if (this.previousFocus?.isConnected) this.previousFocus.focus();
  }
}
