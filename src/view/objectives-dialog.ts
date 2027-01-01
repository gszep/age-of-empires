import { sameSide, seatValue, visibilityFor } from '../sim/army-teams';
import { evaluateScenarioObjectives, type HistoricalScenarioId } from '../sim/historical-scenarios';
import { WONDER_YEARS } from '../sim/wonder';
import type { PlayerId, ReadonlyGameState, SeatMap } from '../sim/types';
import { materialUrl, type UiAssets } from './assets';
import { findWidget } from './feedback';
import { widgetBox } from './layout';
import { displayedWonderCountdowns, wonderTimerText, wonderYearsRemaining } from './wonder';

export interface HistoricalBriefing {
  mapId: 'senlac' | 'windsor';
  title: string;
  subtitle: string;
  geography: string;
  notes: readonly string[];
}

export interface ObjectiveEntry {
  id: 'conquest' | 'regicide' | 'wonder' | 'relics' | 'campaign';
  label: string;
  details: string[];
}

export interface ObjectivesBriefingModel {
  title: string;
  closeLabel: string;
  conditions: ObjectiveEntry[];
  briefing?: HistoricalBriefing;
}

export interface ObjectivesBriefingOptions {
  map?: string;
  scenarioId?: HistoricalScenarioId;
  strings?: Record<string, string>;
  names?: SeatMap<string>;
}

const HISTORICAL_BRIEFINGS: Record<'senlac' | 'windsor', HistoricalBriefing> = {
  senlac: {
    mapId: 'senlac',
    title: 'Senlac Hill (1066)',
    subtitle: 'Battle of Hastings — Battle, East Sussex',
    geography: '120×120 battlefield surveyed from 10 m Environment Agency LIDAR relief and woods.',
    notes: [
      'Hold the central Senlac ridge to claim elevation advantage in ranged and melee fights.',
      'Hedgerows and copses funnel flanking cavalry into narrow approaches—wall or patrol key gaps.',
      'Secure your flank timber and gold lines early before contesting the crest.',
    ],
  },
  windsor: {
    mapId: 'windsor',
    title: 'Windsor (1216)',
    subtitle: 'Siege of Windsor — Thames Corridor & Long Walk',
    geography: '392×392 surveyed estate featuring the Thames riverbanks, Long Walk road, Windsor Castle, and Copper Horse.',
    notes: [
      'Use the Long Walk road to move reinforcements rapidly between allied bases and the front.',
      'The Thames riverbanks divide the northern shore—scout crossings before committing siege.',
      'Stage forward production in the open meadows surrounding Windsor Castle.',
    ],
  },
};

export function historicalBriefingFor(mapId: string | undefined): HistoricalBriefing | undefined {
  if (mapId === 'senlac' || mapId === 'windsor') return HISTORICAL_BRIEFINGS[mapId];
  return undefined;
}

/**
 * Pure, fog-safe selector for the Objectives & Historical Briefing modal.
 * Never mutates `state` and never inspects hidden enemy entities beyond the
 * simulation's public countdown selectors.
 */
export function buildObjectivesBriefing(
  state: ReadonlyGameState,
  player: PlayerId,
  options: ObjectivesBriefingOptions = {},
): ObjectivesBriefingModel {
  seatValue(state.players, player);
  const strings = options.strings ?? {};
  const names: SeatMap<string> = options.names ?? { 1: 'Player 1', 2: 'Player 2' };
  const conditions: ObjectiveEntry[] = [];

  if (state.mode === 'regicide') {
    const ownKing = state.entities.find(e => e.owner === player && e.kind === 'king');
    const kingStatus = ownKing && !ownKing.dead
      ? `Your King: Alive (${Math.ceil(ownKing.hp)}/${ownKing.maxHp} HP)`
      : 'Your King: Fallen';
    conditions.push({
      id: 'regicide',
      label: 'Regicide: Protect your King and eliminate every enemy King.',
      details: [kingStatus],
    });
  } else {
    conditions.push({
      id: 'conquest',
      label: strings['9823'] ?? 'Conquest: Destroy all enemies.',
      details: [],
    });
  }

  if (state.wonderVictory) {
    const details: string[] = [];
    const timers = displayedWonderCountdowns(state);
    for (const timer of [...timers.filter(t => t.owner === player), ...timers.filter(t => t.owner !== player)]) {
      details.push(`${seatValue(names, timer.owner)} — ${wonderTimerText(wonderYearsRemaining(timer.finishTick, state.tick), strings['11301'])}`);
    }
    conditions.push({
      id: 'wonder',
      label: `${strings['11436'] ?? 'Build a Wonder'} — ${wonderTimerText(WONDER_YEARS, strings['11301'])}`,
      details,
    });
  }

  // Own Monastery Relics: show only when the local player holds relics or has
  // explored/seen a relic on the map (zero hidden enemy fog peeking).
  const vis = visibilityFor(state, player);
  let ownRelics = 0;
  let knownRelicExists = false;
  for (const e of state.entities) {
    if (e.dead) continue;
    if (e.kind === 'relic') {
      const tile = Math.floor(e.position.y) * state.width + Math.floor(e.position.x);
      if (vis?.explored[tile] || vis?.visible[tile]) knownRelicExists = true;
    } else if (e.owner !== 0 && e.relics?.length && sameSide(state, e.owner, player)) {
      if (e.owner === player) ownRelics += e.relics.length;
      knownRelicExists = true;
    }
  }
  if (knownRelicExists) {
    conditions.push({
      id: 'relics',
      label: `Relics: ${ownRelics} garrisoned in your Monasteries`,
      details: ['Garrisoned relics generate a steady gold trickle for your treasury.'],
    });
  }

  if (options.scenarioId) {
    const report = evaluateScenarioObjectives(state, options.scenarioId, 1);
    conditions.push({
      id: 'campaign',
      label: 'Campaign Objectives',
      details: report.objectives.map(obj => {
        const tag = obj.status === 'completed' ? 'Completed' : obj.status === 'failed' ? 'Failed' : 'In Progress';
        return `[${tag}] ${obj.title}`;
      }),
    });
  }

  return {
    title: strings['10910'] ?? 'Objectives',
    closeLabel: strings['9249'] ?? 'Close',
    conditions,
    briefing: historicalBriefingFor(options.map),
  };
}

/**
 * Pure-DOM (createElement/textContent, zero innerHTML) Objectives & Historical
 * Briefing modal. Never auto-opens on construction; closes cleanly on Close
 * button, Escape (`cancel`), or backdrop click.
 */
export class ObjectivesBriefingDialog {
  readonly element: HTMLDialogElement;
  private titleEl: HTMLHeadingElement;
  private linesEl: HTMLDivElement;
  private closeBtn: HTMLButtonElement;
  private previousFocus?: HTMLElement;
  private lastSignature = '';

  constructor(root: HTMLElement, ui: UiAssets | undefined, private sound: () => void = () => {}) {
    const dialog = this.element = document.createElement('dialog');
    dialog.id = 'objectives-dialog';
    dialog.setAttribute('aria-labelledby', 'objectives-title');

    this.titleEl = document.createElement('h2');
    this.titleEl.id = 'objectives-title';
    this.titleEl.textContent = ui?.objectivesStrings?.['10910'] ?? 'Objectives';

    this.linesEl = document.createElement('div');
    this.linesEl.className = 'objectives-lines';

    this.closeBtn = document.createElement('button');
    this.closeBtn.type = 'button';
    this.closeBtn.dataset.objectivesClose = '';
    this.closeBtn.textContent = ui?.objectivesStrings?.['9249'] ?? 'Close';

    dialog.append(this.titleEl, this.linesEl, this.closeBtn);

    const layout = ui?.layouts.dialogobjectives;
    if (layout) {
      dialog.classList.add('objectives-native');
      const { width, height } = layout.viewPort;
      dialog.style.width = `calc(${width}px * var(--ui-scale))`;
      dialog.style.height = `calc(${height}px * var(--ui-scale))`;
      const background = findWidget(layout.widgets, 'BackgroundObjectives')!;
      const art = materialUrl(ui, background.StateMaterials?.StateNormal?.Material ?? '');
      if (art) { dialog.style.backgroundImage = `url("${art}")`; dialog.style.backgroundColor = 'transparent'; }
      for (const [element, within, name] of [
        [this.titleEl, 'BackgroundObjectives', 'Title'],
        [this.linesEl, 'BackgroundObjectives', 'ObjectivesBox'],
        [this.closeBtn, 'Clipped', 'ButtonCancel'],
      ] as const) {
        const box = widgetBox(layout, within, name)!;
        Object.assign(element.style, {
          left: `${box.left / width * 100}%`, top: `${box.top / height * 100}%`,
          width: `${box.width / width * 100}%`, height: `${box.height / height * 100}%`,
        });
        const widget = findWidget(name === 'ButtonCancel' ? layout.widgets : background.ChildWidgets ?? [], name)!;
        const font = (widget.StateMaterials?.StateNormal ?? widget.StateMaterials?.StateTextNormal)?.Font;
        if (font) {
          element.style.fontSize = `calc(${font.PointSize}px * var(--ui-scale))`;
          const c = font.TextColor;
          if (c) element.style.color = `rgb(${c.r}, ${c.g}, ${c.b})`;
        }
        if (name === 'ButtonCancel') {
          for (const [state, property] of [['StateNormal', '--normal'], ['StateHover', '--hover'], ['StatePressed', '--pressed']]) {
            const image = materialUrl(ui, widget.StateMaterials?.[state]?.Material ?? '');
            if (image) element.style.setProperty(property, `url("${image}")`);
          }
        }
      }
    } else {
      dialog.classList.add('objectives-fallback');
    }

    this.closeBtn.addEventListener('click', () => { this.sound(); this.close(); });
    dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const outside = event.clientX < rect.left || event.clientX > rect.right
        || event.clientY < rect.top || event.clientY > rect.bottom;
      if (outside) { this.sound(); this.close(); }
    });
    dialog.addEventListener('keydown', event => { if (dialog.open) event.stopPropagation(); });
    root.append(dialog);
  }

  get open(): boolean { return this.element.open; }

  show(model: ObjectivesBriefingModel): void {
    if (this.open) { this.update(model); return; }
    this.previousFocus = document.activeElement as HTMLElement;
    this.update(model);
    this.element.showModal();
    this.closeBtn.focus();
  }

  update(model: ObjectivesBriefingModel): void {
    const signature = JSON.stringify(model);
    if (signature === this.lastSignature) return;
    this.lastSignature = signature;
    this.titleEl.textContent = model.title;
    this.closeBtn.textContent = model.closeLabel;
    this.linesEl.replaceChildren();

    const list = document.createElement('section');
    list.className = 'objectives-conditions';
    for (const cond of model.conditions) {
      const item = document.createElement('div');
      item.className = 'objectives-condition';
      item.dataset.objective = cond.id;
      const label = document.createElement('p');
      label.className = 'objectives-condition-label';
      label.textContent = cond.label;
      item.append(label);
      for (const detail of cond.details) {
        const sub = document.createElement('p');
        sub.className = 'objectives-condition-detail';
        sub.textContent = detail;
        item.append(sub);
      }
      list.append(item);
    }
    this.linesEl.append(list);

    if (model.briefing) {
      const card = document.createElement('section');
      card.className = 'objectives-briefing';
      card.dataset.briefingMap = model.briefing.mapId;
      const heading = document.createElement('h3');
      heading.className = 'objectives-briefing-title';
      heading.textContent = model.briefing.title;
      const sub = document.createElement('p');
      sub.className = 'objectives-briefing-subtitle';
      sub.textContent = model.briefing.subtitle;
      const geo = document.createElement('p');
      geo.className = 'objectives-briefing-geo';
      geo.textContent = model.briefing.geography;
      const notes = document.createElement('ul');
      notes.className = 'objectives-briefing-notes';
      for (const text of model.briefing.notes) {
        const li = document.createElement('li');
        li.textContent = text;
        notes.append(li);
      }
      card.append(heading, sub, geo, notes);
      this.linesEl.append(card);
    }
  }

  close(): void {
    if (!this.open) return;
    this.element.close();
    if (this.previousFocus?.isConnected) this.previousFocus.focus();
  }
}
