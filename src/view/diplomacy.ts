import type { GameState, PlayerId, ResourceKind } from '../sim/types';
import { armySeat } from '../sim/army-teams';
import { rulesForPlayer } from '../sim/civilizations';
import {
  DEFAULT_TRIBUTE_STEP,
  MAX_TRIBUTE_AMOUNT,
  SHIFT_TRIBUTE_STEP,
  hasMarket,
  maximumTribute,
  tributeFee,
  type TributeTransfer,
} from '../sim/market';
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

/**
 * Format an AoE2-style HUD notification for a completed tribute transfer.
 * Emitted exclusively to the sender and recipient so allied resource transfers
 * remain private from opposing teams in multi-seat matches.
 */
export function formatTributeNotice(
  tribute: { sender: PlayerId; recipient: PlayerId; transfers: readonly TributeTransfer[] },
  viewer: PlayerId,
  names: Partial<Record<PlayerId, string>> = {},
): string | undefined {
  if (!tribute.transfers.length) return undefined;
  if (viewer !== tribute.sender && viewer !== tribute.recipient) return undefined;
  const senderName = names[tribute.sender] ?? `Player ${tribute.sender}`;
  const recipientName = names[tribute.recipient] ?? `Player ${tribute.recipient}`;
  const gifts = tribute.transfers.map(t => `${t.amount} ${t.resource}`).join(', ');
  const totalFee = tribute.transfers.reduce((sum, t) => sum + t.fee, 0);
  if (viewer === tribute.sender) {
    const feeNote = totalFee > 0 ? ` (tax: ${totalFee})` : '';
    return `You tributed ${gifts} to ${recipientName}${feeNote}.`;
  }
  return `${senderName} tributed ${gifts} to you.`;
}

/** Two-player adaptation of dialogdiplomacy.xaml/SystemResourcesDiplomacyItem,
 * widened for team matches (#374): every occupied seat gets a line, a colour
 * swatch, its team and its score, and the table foots each team's total.
 * Built strictly via createElement/textContent (zero innerHTML), hotkey-isolated,
 * and closeable via Escape or F7. */
export class DiplomacyDialog {
  readonly element: HTMLDialogElement;
  private model?: DiplomacyModel;
  private draft: TributeDraft = {};
  private recipient?: PlayerId;
  private previousFocus?: HTMLElement;
  private readonly columns: string[];
  private readonly table: HTMLElement;
  private readonly summaryLine: HTMLElement;
  private readonly totalsLine: HTMLElement;
  private readonly marketLine: HTMLElement;
  private readonly victoryInput: HTMLInputElement;
  private readonly errorLine: HTMLElement;
  private readonly confirmButton: HTMLButtonElement;
  private readonly clearButton: HTMLButtonElement;
  private readonly cancelButton: HTMLButtonElement;
  private readonly closeButton: HTMLButtonElement;

  constructor(root: HTMLElement, ui: UiAssets | undefined, private text: Record<string, string>,
    private confirm: (draft: TributeDraft, recipient: PlayerId) => { ok: boolean; reason?: string }, private sound: () => void) {
    this.element = document.createElement('dialog');
    const dialog = this.element;
    // Keep each track intact: both minmax() and calc() contain whitespace.
    this.columns = ui?.nativeFeedback?.diplomacy?.columns.map(n => n === '*' ? 'minmax(0, 1fr)' : px(Number(n)))
      ?? ['35px', 'minmax(0, 1fr)', '130px', 'repeat(4, 65px)', 'repeat(4, 50px)'];
    dialog.id = 'diplomacy-dialog';
    dialog.setAttribute('aria-labelledby', 'diplomacy-title');

    const frame = document.createElement('div');
    frame.className = 'diplomacy-frame';
    const content = document.createElement('section');
    content.className = 'diplomacy-content';

    const title = document.createElement('h2');
    title.id = 'diplomacy-title';
    title.textContent = text.diplomacy ?? 'Diplomacy';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.dataset.diplomacyClose = '';
    closeBtn.className = 'native-button';
    closeBtn.textContent = '×';
    closeBtn.setAttribute('aria-label', text.close ?? 'Close');
    this.closeButton = closeBtn;

    const table = document.createElement('div');
    table.className = 'diplomacy-table';
    this.table = table;

    const summaryLine = document.createElement('p');
    summaryLine.dataset.diplomacySummary = '';
    summaryLine.hidden = true;
    this.summaryLine = summaryLine;

    const totalsLine = document.createElement('p');
    totalsLine.dataset.diplomacyTotals = '';
    totalsLine.hidden = true;
    this.totalsLine = totalsLine;

    const marketLine = document.createElement('p');
    marketLine.dataset.diplomacyMarket = '';
    this.marketLine = marketLine;

    const lockLabel = document.createElement('label');
    lockLabel.className = 'diplomacy-lock';
    lockLabel.title = text.lockTeamsHelp ?? 'Players cannot change teams mid game.';
    const lockInput = document.createElement('input');
    lockInput.type = 'checkbox';
    lockInput.checked = true;
    lockInput.disabled = true;
    const lockSpan = document.createElement('span');
    lockSpan.textContent = text.lockTeams ?? 'Lock Teams';
    lockLabel.append(lockInput, lockSpan);

    const victoryLabel = document.createElement('label');
    victoryLabel.className = 'diplomacy-victory';
    victoryLabel.title = text.alliedVictoryHelp ?? '';
    const victoryInput = document.createElement('input');
    victoryInput.type = 'checkbox';
    victoryInput.disabled = true;
    this.victoryInput = victoryInput;
    const victorySpan = document.createElement('span');
    victorySpan.textContent = text.alliedVictory ?? 'Allied Victory';
    victoryLabel.append(victoryInput, victorySpan);

    const errorLine = document.createElement('p');
    errorLine.dataset.diplomacyError = '';
    errorLine.setAttribute('role', 'alert');
    this.errorLine = errorLine;

    const actions = document.createElement('div');
    actions.className = 'diplomacy-actions';

    const makeAction = (key: 'confirm' | 'clear' | 'cancel', label: string): HTMLButtonElement => {
      const btn = document.createElement('button');
      btn.type = 'button';
      if (key === 'confirm') btn.dataset.diplomacyConfirm = '';
      else if (key === 'clear') btn.dataset.diplomacyClear = '';
      else btn.dataset.diplomacyCancel = '';
      btn.className = 'native-button';
      buttonText(btn, label);
      return btn;
    };
    this.confirmButton = makeAction('confirm', text.ok ?? 'OK');
    this.clearButton = makeAction('clear', text.clearTributes ?? 'Clear Tributes');
    this.cancelButton = makeAction('cancel', text.cancel ?? 'Cancel');
    actions.append(this.confirmButton, this.clearButton, this.cancelButton);

    content.append(
      title,
      closeBtn,
      table,
      summaryLine,
      totalsLine,
      marketLine,
      lockLabel,
      victoryLabel,
      errorLine,
      actions,
    );
    dialog.append(frame, content);
    root.append(dialog);

    const native = ui?.nativeFeedback;
    if (ui && native?.diplomacy) {
      const d = native.diplomacy;
      dialog.style.width = px(d.width);
      for (const [name, size] of Object.entries(d.fonts)) dialog.style.setProperty(`--diplomacy-${name}-font`, px(size));
      dialog.style.setProperty('--diplomacy-row', px(d.rowHeight));
      dialog.style.setProperty('--tribute-width', px(d.tributeSize[0]));
      dialog.style.setProperty('--tribute-height', px(d.tributeSize[1]));
      slices(frame, native.confirm.frame, ui);
      for (const resource of resources) for (const state of ['Normal', 'Hover', 'Active', 'Disabled']) {
        const key = resource[0].toUpperCase() + resource.slice(1) + state + 'Icon';
        dialog.style.setProperty(`--tribute-${resource}-${state.toLowerCase()}`, `url('${ui.base}${d.icons[key]}')`);
      }
      closeBtn.style.width = px(d.closeSize[0]); closeBtn.style.height = px(d.closeSize[1]);
      for (const button of [this.confirmButton, this.clearButton, this.cancelButton]) {
        button.style.width = px(d.buttonWidth);
      }
    } else {
      for (const button of [closeBtn, this.confirmButton, this.clearButton, this.cancelButton]) {
        button.classList.remove('native-button');
      }
    }
    dialog.addEventListener('cancel', event => { event.preventDefault(); this.close(); });
    dialog.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Escape' || event.key === 'F7') {
        event.preventDefault();
        if (this.open) { this.sound(); this.close(); }
      }
    });
    dialog.addEventListener('keypress', event => event.stopPropagation());
    dialog.addEventListener('click', event => {
      const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('button');
      if (!button || button.disabled) return;
      this.sound();
      if (button.dataset.diplomacyClose !== undefined || button.dataset.diplomacyCancel !== undefined) this.close();
      if (button.dataset.diplomacyClear !== undefined) { this.clearDraft(); this.render(); }
      if (button.dataset.tributeResource) this.adjust(button, event, 1);
      if (button.dataset.diplomacyConfirm !== undefined) {
        if (!this.recipient) { this.close(); return; }
        if (this.model?.readOnly || !this.model?.hasMarket) return;
        const result = this.confirm({ ...this.draft }, this.recipient);
        if (result.ok) this.close();
        else this.errorLine.textContent = result.reason ?? '';
      }
    });
    dialog.addEventListener('contextmenu', event => {
      event.preventDefault();
      const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-tribute-resource]');
      if (!button || button.disabled) return;
      this.adjust(button, event, -1);
    });
  }
  get open(): boolean { return this.element.open; }
  show(model: DiplomacyModel): void {
    this.model = model;
    if (this.open) { this.render(); return; }
    this.clearDraft(); this.previousFocus = document.activeElement as HTMLElement;
    this.errorLine.textContent = '';
    this.render(); this.element.showModal();
  }
  close(): void {
    this.clearDraft();
    if (!this.element.open) return;
    this.element.close();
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
  private canTributeTo(model: DiplomacyModel, recipient: DiplomacyPlayer, teamMode: boolean): boolean {
    if (recipient.defeated || recipient.id === model.player) return false;
    // In locked-team co-op matches, tribute buttons target allied teammates only;
    // legacy 1v1 matches keep direct tribute enabled as tested by diplomacy_smoke.
    if (teamMode && diplomacyStance(model, recipient.id) !== 'ally') return false;
    return true;
  }
  private adjust(button: HTMLButtonElement, event: MouseEvent, direction: number): void {
    if (!this.model || this.model.readOnly || !this.model.hasMarket) return;
    const teamMode = this.model.players.some(entry => entry.team !== undefined);
    const target = button.closest<HTMLElement>('[data-player]')?.dataset.player;
    const recipient = this.model.players.find(p => String(p.id) === target);
    if (!recipient || !this.canTributeTo(this.model, recipient, teamMode)) return;
    const resource = button.dataset.tributeResource as ResourceKind;
    const maxAllowed = Math.min(MAX_TRIBUTE_AMOUNT, this.model.maximum[resource]);
    const current = this.draft[resource] === 'all' ? maxAllowed : this.draft[resource] ?? 0;
    const step = event.shiftKey ? SHIFT_TRIBUTE_STEP : DEFAULT_TRIBUTE_STEP;
    const next = event.ctrlKey
      ? (direction > 0 ? (maxAllowed > 0 ? 'all' : 0) : 0)
      : Math.min(maxAllowed, Math.max(0, current + direction * step));
    if (next) this.draft[resource] = next; else delete this.draft[resource];
    this.recipient = Object.keys(this.draft).length ? recipient.id : undefined;
    this.render();
  }
  private render(): void {
    const model = this.model;
    if (!model) return;
    const table = this.table;
    const teamMode = model.players.some(entry => entry.team !== undefined);
    if (this.recipient && !model.players.some(p => p.id === this.recipient && this.canTributeTo(model, p, teamMode))) {
      this.clearDraft();
    }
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
      this.victoryInput.checked = teamMode;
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
          button.type = 'button';
          button.dataset.tributeResource = resource; button.className = 'tribute-button';
          button.setAttribute('aria-label', `${this.text.tribute ?? 'Tribute'} ${resource}`);
          const suffix = resource[0].toUpperCase() + resource.slice(1);
          button.title = this.text[`tribute${suffix}Help`]
            ?? `Click: +${DEFAULT_TRIBUTE_STEP} ${resource}; Shift: +${SHIFT_TRIBUTE_STEP}; Ctrl: all; Right-click: subtract`;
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
      row.dataset.stance = stance;
      row.classList.toggle('ally', stance === 'ally');
      row.classList.toggle('enemy', stance === 'enemy');
      row.classList.toggle('own', p.id === model.player);
      const values: Record<string, string> = { number: String(p.id), name: p.name, civilization: p.civilization,
        stance: stance === 'ally' ? this.text.ally ?? 'Ally' : this.text.enemy ?? 'Enemy' };
      if (teamMode) {
        values.team = p.team !== undefined ? `[${p.team}]` : '—';
        values.score = p.score !== undefined ? String(p.score) : '—';
      }
      for (const [key, value] of Object.entries(values)) {
        const cell = row.querySelector<HTMLElement>(`[data-diplomacy-cell="${key}"]`)!;
        if (cell.textContent !== value) cell.textContent = value;
        if (teamMode && (key === 'name' || key === 'civilization')) cell.title = value;
      }
      row.querySelector<HTMLElement>('[data-diplomacy-cell="number"]')!.style.backgroundColor = p.color;
      row.classList.toggle('defeated', p.defeated === true);
      row.title = p.defeated ? (this.text.playerDefeated ?? '%s was defeated').replace('%s', () => p.name) : '';
      for (const radio of row.querySelectorAll<HTMLInputElement>('[data-relation]')) radio.checked = radio.dataset.relation === stance;
      const eligible = this.canTributeTo(model, p, teamMode);
      for (const button of row.querySelectorAll<HTMLButtonElement>('[data-tribute-resource]')) {
        const resource = button.dataset.tributeResource as ResourceKind;
        const maxAllowed = Math.min(MAX_TRIBUTE_AMOUNT, model.maximum[resource]);
        const value = p.id === this.recipient ? this.draft[resource] ?? 0 : 0;
        button.textContent = String(value === 'all' ? maxAllowed : value);
        // The command is atomic for one recipient. Clear before changing seats.
        button.disabled = model.readOnly || !model.hasMarket || !eligible
          || (this.recipient !== undefined && p.id !== this.recipient);
      }
    }
    if (this.recipient !== undefined) {
      const target = model.players.find(p => p.id === this.recipient);
      const parts: string[] = [];
      let totalFee = 0;
      for (const resource of resources) {
        const raw = this.draft[resource];
        if (!raw) continue;
        const amount = raw === 'all' ? Math.min(MAX_TRIBUTE_AMOUNT, model.maximum[resource]) : raw;
        if (amount <= 0) continue;
        const fee = Math.max(0, Math.ceil(amount * (model.fee / 100) - 1e-9));
        totalFee += fee;
        parts.push(`${amount} ${resource}`);
      }
      this.summaryLine.hidden = parts.length === 0;
      this.summaryLine.textContent = parts.length
        ? `Pending tribute to ${target?.name ?? `Player ${this.recipient}`}: ${parts.join(', ')}${totalFee > 0 ? ` (tax ${model.fee}%: +${totalFee})` : ' (0% tax)'}`
        : '';
    } else {
      this.summaryLine.hidden = true;
      this.summaryLine.textContent = '';
    }
    const teamTotals = scoreTeamTotals(model.players);
    this.totalsLine.hidden = !teamTotals.length;
    this.totalsLine.textContent = teamTotals.map(total =>
      `${this.text.team ?? 'Team'} ${total.team}: ${total.total}`).join(' · ');
    this.marketLine.textContent = model.hasMarket ? '' : this.text.tributeNeedsMarket ?? 'You need a Market to pay tribute.';
    this.confirmButton.disabled = model.readOnly;
    this.clearButton.disabled = model.readOnly;
  }
}
