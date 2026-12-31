import type { GameState, PlayerId, ResourceKind } from '../sim/types';
import { armySeat } from '../sim/army-teams';
import { rulesForPlayer } from '../sim/civilizations';
import { hasMarket, maximumTribute, tributeFee } from '../sim/market';
import { matchOver } from '../sim/regicide';
import type { UiAssets } from './assets';
import type { ScoreRow } from './hud';
import { buttonText, slices } from './native-feedback';

export type TributeDraft = Partial<Record<ResourceKind, number | 'all'>>;

/** One seat's line in the diplomacy table. `team`/`score`/`defeated` are set
 * by team matches only (#374); a legacy two-player model never carries them,
 * and renders exactly as before. */
export interface DiplomacyPlayer {
  id: PlayerId; name: string; civilization: string; color: string;
  team?: number; score?: number; defeated?: boolean;
}
export interface DiplomacyModel {
  player: PlayerId; readOnly: boolean; hasMarket: boolean; fee: number;
  maximum: Record<ResourceKind, number>;
  players: DiplomacyPlayer[];
}
const resources = ['wood', 'food', 'gold', 'stone'] as const;
const px = (value: number) => `calc(${value}px * var(--ui-scale))`;

/** Use the very same occupied rows as the score panel, not a second seat list. */
export function diplomacyModel(
  state: GameState, player: PlayerId, rows: readonly ScoreRow[], replay: boolean,
): DiplomacyModel {
  return {
    player, readOnly: replay || matchOver(state) || !!armySeat(state, player)?.defeated,
    hasMarket: hasMarket(state, player), fee: tributeFee(state, player, 100),
    maximum: Object.fromEntries(resources.map(r => [r, maximumTribute(state, player, r)])) as DiplomacyModel['maximum'],
    players: rows.map(({ number: id, color, name, team, score, defeated }) => {
      const civ = rulesForPlayer(state, id).civilization;
      return { id, color, civilization: civ.displayName ?? civ.name,
        ...(state.armies ? { name, team, score, defeated } : { name: `Player ${id}` }) };
    }),
  };
}

/** A seat's stance towards the viewer: itself or a teammate is an ally,
 * everybody else an enemy. Teams are fixed for the whole match (#374), so
 * the stance follows the roster, never a guessable player number. */
export function diplomacyStance(model: Pick<DiplomacyModel, 'player' | 'players'>, seat: PlayerId): 'ally' | 'enemy' {
  if (seat === model.player) return 'ally';
  const team = model.players.find(entry => entry.id === seat)?.team;
  const own = model.players.find(entry => entry.id === model.player)?.team;
  return team !== undefined && team === own ? 'ally' : 'enemy';
}

/** Team score totals from the seat lines, ascending by team id, counting
 * eliminated teammates (#374): the score panel's team rows agree with these. */
export function scoreTeamTotals(players: readonly Pick<DiplomacyPlayer, 'team' | 'score'>[]): { team: number; total: number }[] {
  const totals = new Map<number, number>();
  for (const entry of players) {
    if (entry.team === undefined) continue;
    totals.set(entry.team, (totals.get(entry.team) ?? 0) + (entry.score ?? 0));
  }
  return [...totals.entries()].map(([team, total]) => ({ team, total })).sort((a, b) => a.team - b.team);
}

/** Two-player adaptation of dialogdiplomacy.xaml/SystemResourcesDiplomacyItem,
 * widened for team matches (#374): every occupied seat gets a line, a colour
 * swatch, its team and its score, and the table foots each team's total.
 * Current matches are locked opposing teams. Display native stance controls as
 * locked rather than offering a relation the simulation cannot honour. */
export class DiplomacyDialog {
  readonly element: HTMLDialogElement;
  private model?: DiplomacyModel;
  private draft: TributeDraft = {};
  private recipient?: PlayerId;
  private previousFocus?: HTMLElement;
  private readonly columns: string[];
  constructor(root: HTMLElement, ui: UiAssets | undefined, private text: Record<string, string>,
    private confirm: (draft: TributeDraft, recipient: PlayerId) => { ok: boolean; reason?: string }, private sound: () => void) {
    this.element = document.createElement('dialog');
    const dialog = this.element;
    // Keep each track intact: both minmax() and calc() contain whitespace.
    this.columns = ui?.nativeFeedback?.diplomacy?.columns.map(n => n === '*' ? 'minmax(0, 1fr)' : px(Number(n)))
      ?? ['35px', 'minmax(0, 1fr)', '130px', 'repeat(4, 65px)', 'repeat(4, 50px)'];
    dialog.id = 'diplomacy-dialog'; dialog.setAttribute('aria-labelledby', 'diplomacy-title');
    dialog.innerHTML = `<div class="diplomacy-frame"></div><section class="diplomacy-content">
      <h2 id="diplomacy-title"></h2><button data-diplomacy-close class="native-button" aria-label="Close">×</button>
      <div class="diplomacy-table"></div><p data-diplomacy-totals hidden></p><p data-diplomacy-market></p>
      <label class="diplomacy-lock"><input type="checkbox" checked disabled><span></span></label>
      <label class="diplomacy-victory"><input type="checkbox" disabled><span></span></label>
      <p data-diplomacy-error role="alert"></p><div class="diplomacy-actions">
        <button data-diplomacy-confirm class="native-button"></button><button data-diplomacy-clear class="native-button"></button>
        <button data-diplomacy-cancel class="native-button"></button></div></section>`;
    root.append(dialog);
    dialog.querySelector('#diplomacy-title')!.textContent = text.diplomacy ?? 'Diplomacy';
    dialog.querySelector('.diplomacy-lock span')!.textContent = text.lockTeams ?? 'Lock Teams';
    dialog.querySelector<HTMLElement>('.diplomacy-lock')!.title = text.lockTeamsHelp ?? 'Players cannot change teams mid game.';
    dialog.querySelector('.diplomacy-victory span')!.textContent = text.alliedVictory ?? 'Allied Victory';
    dialog.querySelector<HTMLElement>('.diplomacy-victory')!.title = text.alliedVictoryHelp ?? '';
    for (const [selector, label] of [['confirm', text.ok ?? 'OK'], ['clear', text.clearTributes ?? 'Clear Tributes'], ['cancel', text.cancel ?? 'Cancel']]) {
      buttonText(dialog.querySelector(`[data-diplomacy-${selector}]`)!, label);
    }
    dialog.querySelector('[data-diplomacy-close]')!.setAttribute('aria-label', text.close ?? 'Close');
    const native = ui?.nativeFeedback;
    if (ui && native?.diplomacy) {
      const d = native.diplomacy;
      dialog.style.width = px(d.width);
      for (const [name, size] of Object.entries(d.fonts)) dialog.style.setProperty(`--diplomacy-${name}-font`, px(size));
      dialog.style.setProperty('--diplomacy-row', px(d.rowHeight));
      dialog.style.setProperty('--tribute-width', px(d.tributeSize[0]));
      dialog.style.setProperty('--tribute-height', px(d.tributeSize[1]));
      slices(dialog.querySelector<HTMLElement>('.diplomacy-frame')!, native.confirm.frame, ui);
      for (const resource of resources) for (const state of ['Normal', 'Hover', 'Active', 'Disabled']) {
        const key = resource[0].toUpperCase() + resource.slice(1) + state + 'Icon';
        dialog.style.setProperty(`--tribute-${resource}-${state.toLowerCase()}`, `url('${ui.base}${d.icons[key]}')`);
      }
      const close = dialog.querySelector<HTMLElement>('[data-diplomacy-close]')!;
      close.style.width = px(d.closeSize[0]); close.style.height = px(d.closeSize[1]);
      for (const button of dialog.querySelectorAll<HTMLElement>('.diplomacy-actions button')) button.style.width = px(d.buttonWidth);
    } else {
      for (const button of dialog.querySelectorAll('.native-button')) button.classList.remove('native-button');
    }
    dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    dialog.addEventListener('keydown', event => event.stopPropagation());
    dialog.addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('button');
      if (!button || button.disabled) return;
      this.sound();
      if (button.hasAttribute('data-diplomacy-close') || button.hasAttribute('data-diplomacy-cancel')) this.close();
      if (button.hasAttribute('data-diplomacy-clear')) { this.clearDraft(); this.render(); }
      if (button.dataset.tributeResource) this.adjust(button, event, 1);
      if (button.hasAttribute('data-diplomacy-confirm')) {
        if (!this.recipient) { this.close(); return; }
        if (this.model?.readOnly || !this.model?.hasMarket) return;
        const result = this.confirm({ ...this.draft }, this.recipient);
        if (result.ok) this.close();
        else dialog.querySelector('[data-diplomacy-error]')!.textContent = result.reason ?? '';
      }
    });
    dialog.addEventListener('contextmenu', event => {
      event.preventDefault();
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-tribute-resource]');
      if (!button || button.disabled) return;
      this.adjust(button, event, -1);
    });
  }
  get open(): boolean { return this.element.open; }
  show(model: DiplomacyModel): void {
    this.model = model;
    if (this.open) return;
    this.clearDraft(); this.previousFocus = document.activeElement as HTMLElement;
    this.element.querySelector('[data-diplomacy-error]')!.textContent = '';
    this.render(); this.element.showModal();
  }
  close(): void {
    this.clearDraft(); this.element.close();
    if (this.previousFocus?.isConnected) this.previousFocus.focus();
  }
  update(model: DiplomacyModel): void {
    this.model = model;
    if (this.open) this.render();
  }
  private clearDraft(): void {
    this.draft = {};
    this.recipient = undefined;
  }
  private adjust(button: HTMLButtonElement, event: MouseEvent, direction: number): void {
    if (!this.model || this.model.readOnly || !this.model.hasMarket) return;
    const target = button.closest<HTMLElement>('[data-player]')?.dataset.player;
    const recipient = this.model.players.find(p => String(p.id) === target);
    if (!recipient || recipient.defeated || recipient.id === this.model.player) return;
    const resource = button.dataset.tributeResource as ResourceKind;
    const current = this.draft[resource] === 'all' ? this.model.maximum[resource] : this.draft[resource] ?? 0;
    const next = event.ctrlKey ? direction > 0 ? 'all' : 0
      : Math.min(this.model.maximum[resource], Math.max(0, current + direction * (event.shiftKey ? 500 : 100)));
    if (next) this.draft[resource] = next; else delete this.draft[resource];
    this.recipient = Object.keys(this.draft).length ? recipient.id : undefined;
    this.render();
  }
  private render(): void {
    const model = this.model;
    if (!model) return;
    const table = this.element.querySelector<HTMLElement>('.diplomacy-table')!;
    if (this.recipient && !model.players.some(p => p.id === this.recipient && !p.defeated)) this.clearDraft();
    // Team matches (#374) add each seat's team and score to its line; a model
    // without team fields keeps the two-player table exactly as it was.
    const teamMode = model.players.some(entry => entry.team !== undefined);
    const layout = `${teamMode}:${model.players.map(p => p.id).join(',')}`;
    // Keep focused buttons stable across live quote updates.
    if (table.dataset.layout !== layout) {
      table.replaceChildren();
      table.dataset.layout = layout;
      const columns = [...this.columns];
      if (teamMode) {
        columns[1] = 'minmax(8em, 1fr)';
        columns.splice(3, 0, '5em', '7em');
      }
      this.element.classList.toggle('team-match', teamMode);
      this.element.querySelector<HTMLInputElement>('.diplomacy-victory input')!.checked = teamMode;
      this.element.style.setProperty('--diplomacy-columns', columns.join(' '));
      const header = document.createElement('div'); header.className = 'diplomacy-row diplomacy-heading';
      const labels = [teamMode ? '#' : '', this.text.diplomacyName ?? 'Name', this.text.civilization ?? 'Civilization'];
      if (teamMode) labels.push(this.text.team ?? 'Team', this.text.score ?? 'Score');
      labels.push(this.text.theirStance ?? 'Their Stance',
        this.text.ally ?? 'Ally', this.text.neutral ?? 'Neutral', this.text.enemy ?? 'Enemy');
      for (const label of labels) {
        const cell = document.createElement('span'); cell.textContent = label; header.append(cell);
      }
      const tribute = document.createElement('span'); tribute.dataset.tributeHeading = ''; tribute.style.gridColumn = 'span 4'; header.append(tribute);
      table.append(header);
      for (const p of model.players) {
        const row = document.createElement('div'); row.className = 'diplomacy-row'; row.dataset.player = String(p.id);
        for (const key of ['number', 'name', 'civilization', ...(teamMode ? ['team', 'score'] : []), 'stance']) {
          const cell = document.createElement('span'); cell.dataset.diplomacyCell = key; row.append(cell);
        }
        for (const relation of ['ally', 'neutral', 'enemy']) {
          const cell = document.createElement('label'), radio = document.createElement('input');
          radio.type = 'radio'; radio.name = `diplomacy-${p.id}`; radio.disabled = true; radio.dataset.relation = relation;
          radio.setAttribute('aria-label', this.text[relation] ?? relation); cell.title = this.text[`${relation}Help`] ?? '';
          cell.append(radio); row.append(cell);
        }
        for (const resource of resources) {
          const cell = document.createElement('div'), button = document.createElement('button');
          button.dataset.tributeResource = resource; button.className = 'tribute-button';
          button.setAttribute('aria-label', `${this.text.tribute ?? 'Tribute'} ${resource}`);
          const suffix = resource[0].toUpperCase() + resource.slice(1);
          button.title = this.text[`tribute${suffix}Help`] ?? `Click:100 ${resource}; Shift:500; Ctrl:all; right-click:subtract`;
          button.style.setProperty('--tribute-normal', `var(--tribute-${resource}-normal)`);
          button.style.setProperty('--tribute-hover', `var(--tribute-${resource}-hover)`);
          button.style.setProperty('--tribute-active', `var(--tribute-${resource}-active)`);
          button.style.setProperty('--tribute-disabled', `var(--tribute-${resource}-disabled)`);
          cell.append(button); row.append(cell);
        }
        table.append(row);
      }
    }
    table.querySelector('[data-tribute-heading]')!.textContent = (this.text.payTribute ?? 'Pay Tribute (cost %d%%)').replace('%d', String(model.fee)).replace('%%', '%');
    for (const p of model.players) {
      const row = table.querySelector<HTMLElement>(`[data-player="${p.id}"]`)!;
      const stance = diplomacyStance(model, p.id);
      const values: Record<string, string> = { number: String(p.id), name: p.name, civilization: p.civilization,
        stance: stance === 'ally' ? this.text.ally ?? 'Ally' : this.text.enemy ?? 'Enemy' };
      if (teamMode) {
        values.team = p.team !== undefined ? String(p.team) : '—';
        values.score = p.score !== undefined ? String(p.score) : '—';
      }
      for (const [key, value] of Object.entries(values)) {
        const cell = row.querySelector<HTMLElement>(`[data-diplomacy-cell="${key}"]`)!;
        if (cell.textContent !== value) cell.textContent = value;
        // Preserve the complete label for assistive technology and hover even
        // when the scaled table can display only the beginning of the name.
        if (teamMode && (key === 'name' || key === 'civilization')) cell.title = value;
      }
      row.querySelector<HTMLElement>('[data-diplomacy-cell="number"]')!.style.backgroundColor = p.color;
      row.classList.toggle('defeated', p.defeated === true);
      row.title = p.defeated ? (this.text.playerDefeated ?? '%s was defeated').replace('%s', () => p.name) : '';
      for (const radio of row.querySelectorAll<HTMLInputElement>('[data-relation]')) radio.checked = radio.dataset.relation === stance;
      for (const button of row.querySelectorAll<HTMLButtonElement>('[data-tribute-resource]')) {
        const resource = button.dataset.tributeResource as ResourceKind;
        const value = p.id === this.recipient ? this.draft[resource] ?? 0 : 0;
        button.textContent = String(value === 'all' ? model.maximum[resource] : value);
        // The command is atomic for one recipient. Clear before changing seats.
        button.disabled = model.readOnly || !model.hasMarket || p.id === model.player || !!p.defeated
          || (this.recipient !== undefined && p.id !== this.recipient);
      }
    }
    const totals = this.element.querySelector<HTMLElement>('[data-diplomacy-totals]')!;
    const teamTotals = scoreTeamTotals(model.players);
    totals.hidden = !teamTotals.length;
    totals.textContent = teamTotals.map(total =>
      `${this.text.team ?? 'Team'} ${total.team}: ${total.total}`).join(' · ');
    this.element.querySelector('[data-diplomacy-market]')!.textContent = model.hasMarket ? '' : this.text.tributeNeedsMarket ?? 'You need a Market to pay tribute.';
    this.element.querySelector<HTMLButtonElement>('[data-diplomacy-confirm]')!.disabled = model.readOnly;
    this.element.querySelector<HTMLButtonElement>('[data-diplomacy-clear]')!.disabled = model.readOnly;
  }
}
