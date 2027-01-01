/**
 * #349 stage 2: the match setup surface — the lab dialog's own module.
 *
 * The screen keeps every existing control and id (`#map-setup`, `#map-choice`,
 * `#regicide-mode`, `#population-limit`, `#wonder-victory`, `#map-seed`,
 * `#random-map-seed`, `#civilization-1/2`, `#map-host-note`, `#replay-file`)
 * so all options and behaviours stay preserved, but lays them out after the
 * native `ScreenSinglePlayerCreate.xaml` (docs/aoe2de-menu-evidence.md §4/§7B):
 * a Players panel with one slot per player, separate Game Settings and Map
 * groups, and the bottom action bar Technology Tree | Reset | Randomize |
 * Start Game whose unsupported entries are greyed in place. This remains the
 * labelled Lab surface — not a native match — so it keeps the open dialog
 * skin; the seed field is a lab extension the native screen does not have,
 * and Reset/Randomize stay disabled because their native semantics are
 * unverified (§8.3). All behaviour (submit, replay loading, enabling) stays
 * wired in `src/view/hud.ts`; this module owns the structure and the
 * dialog's open/close mechanics.
 */

import type { MatchPresetId } from '../match-setup';
import { exampleAiCommands } from '../sim/ai';
import type { ArmySeatSetup } from '../sim/army-scenario';
import { occupiedSeats } from '../sim/army-teams';
import type { CampaignDifficulty } from '../sim/historical-scenarios';
import { observe } from '../sim/observe';
import type { Command, GameState, PlayerId } from '../sim/types';
import { CampaignPickerPanel, type PlayableCampaignEntry } from './campaign-picker';

export interface SetupBottomEntry {
  id: 'techtree' | 'reset' | 'randomize' | 'start';
  label: string;
  /** The owned key-value table's locale id for the native bottom bar. */
  locale: number;
  /** Present = unsupported in this build: greyed in place by our product policy. */
  reason?: string;
}

/** The native bottom bar, in XAML order (menu-evidence §4). */
export function setupBottomBar(): SetupBottomEntry[] {
  return [
    { id: 'techtree', label: 'Technology Tree', locale: 9799,
      reason: 'the pre-match technology tree view is not built' },
    { id: 'reset', label: 'Reset', locale: 4012,
      reason: 'native ButtonReset semantics are unverified (menu-evidence §8.3)' },
    { id: 'randomize', label: 'Randomize', locale: 13577,
      reason: 'native ButtonRandomize semantics are unverified (menu-evidence §8.3)' },
    { id: 'start', label: 'Start Game', locale: 9710 },
  ];
}

export interface SetupMapCard {
  id: 'arabia' | 'black-forest' | 'senlac' | 'windsor';
  label: string;
  tag: 'Skirmish' | 'Historical';
  summary: string;
  coopSupported: boolean;
}

/** Featured skirmish & historical geography maps shown as quick-pick cards. */
export function setupMapCards(): SetupMapCard[] {
  return [
    {
      id: 'arabia', label: 'Arabia', tag: 'Skirmish', coopSupported: true,
      summary: 'Open desert & savanna plains with woodlines and scattered hills.',
    },
    {
      id: 'black-forest', label: 'Black Forest', tag: 'Skirmish', coopSupported: true,
      summary: 'Dense wooded chokepoints, forest ponds, and walled lanes.',
    },
    {
      id: 'senlac', label: 'Senlac Hill (1066)', tag: 'Historical', coopSupported: true,
      summary: 'Real 10 m LIDAR ridge & woods at Battle, East Sussex (120×120).',
    },
    {
      id: 'windsor', label: 'Windsor (1216)', tag: 'Historical', coopSupported: true,
      summary: 'Surveyed Thames corridor, Long Walk & Windsor Castle (392×392).',
    },
  ];
}

const EXTRA_MAP_SUMMARIES: Record<string, string> = {
  islands: 'Separate coastal islands with shallow/medium sea and shore fish.',
  'painted-proof': 'Hand-painted wooded river crossing proof board.',
};

const COOP_MAP_IDS = new Set(setupMapCards().filter(card => card.coopSupported).map(card => card.id as string));

export function mapSummaryText(mapId: string): string {
  return setupMapCards().find(card => card.id === mapId)?.summary
    ?? EXTRA_MAP_SUMMARIES[mapId]
    ?? 'Custom map board.';
}

export interface MatchPresetCard {
  id: MatchPresetId;
  label: string;
  teams: readonly number[];
  summary: string;
  /** Present = unsupported for current map/settings: greyed in place fail-closed. */
  reason?: string;
}

export interface PresetAvailabilityOptions {
  shared?: boolean;
  regicide?: boolean;
  wonderVictory?: boolean;
}

/** Team/match preset cards: 1v1 skirmish + 2v1/2v2 co-op (fail-closed when unsupported). */
export function setupMatchPresets(mapId: string, options: PresetAvailabilityOptions = {}): MatchPresetCard[] {
  const coopReason = options.shared
    ? 'shared co-op rooms launch through the household lobby'
    : options.regicide
    ? 'Regicide is unavailable in co-op army matches'
    : options.wonderVictory
    ? 'Wonder victory is unavailable in co-op army matches'
    : !COOP_MAP_IDS.has(mapId)
    ? `co-op presets are not supported on ${mapId} yet`
    : undefined;
  return [
    {
      id: '1v1', label: '1v1 Skirmish', teams: [1, 2],
      summary: 'Classic 1v1 match (Player vs AI or shared guest).',
    },
    {
      id: '2v1', label: options.shared ? '2v1 Co-op' : '2v1 (You + AI vs AI)', teams: [1, 1, 2],
      summary: 'Two allied commanders vs one opponent on opposing flanks.',
      ...(coopReason ? { reason: coopReason } : {}),
    },
    {
      id: '2v2', label: options.shared ? '2v2 Co-op' : '2v2 (You + AI vs 2 AI)', teams: [1, 1, 2, 2],
      summary: 'Two allied commanders vs two opponents on opposing flanks.',
      ...(coopReason ? { reason: coopReason } : {}),
    },
  ];
}

/** Build neutral army-scenario seats for a 2v1 or 2v2 co-op preset. */
export function buildCoopSeats(preset: '2v1' | '2v2', team1Civ: string, team2Civ: string): ArmySeatSetup[] {
  const seats: ArmySeatSetup[] = [
    { id: 1, team: 1, civ: team1Civ },
    { id: 2, team: 1, civ: team1Civ },
    { id: 3, team: 2, civ: team2Civ },
  ];
  if (preset === '2v2') seats.push({ id: 4, team: 2, civ: team2Civ });
  return seats;
}

/**
 * Solo multi-seat AI driver: runs `exampleAiCommands` for every occupied
 * non-human seat (allies and opponents alike) so seats 3..5 never stand idle
 * in solo 2v1/2v2/2v3 matches.
 */
export function soloArmyAiCommands(state: GameState, humanSeat: PlayerId): Command[] {
  const commands: Command[] = [];
  for (const seat of occupiedSeats(state)) {
    if (seat === humanSeat) continue;
    commands.push(...exampleAiCommands(observe(state, seat)));
  }
  return commands;
}

export class SetupScreen {
  readonly element: HTMLDialogElement;
  /** A canceled file picker rides the dialog's close-watcher chain and fires
   * `cancel` at this dialog; that is not the user asking it to close. */
  pickerOpen = false;
  private previousFocus?: HTMLElement;
  private setupEnabled = true;
  private sharedSession = false;
  private mapCardsContainer!: HTMLElement;
  private mapSummaryEl!: HTMLParagraphElement;
  private presetCardsContainer!: HTMLElement;
  private presetInput!: HTMLInputElement;
  private campaignPicker?: CampaignPickerPanel;

  constructor(
    parent: HTMLElement,
    private sound: () => void,
    onLaunchCampaign?: (entry: PlayableCampaignEntry, difficulty: CampaignDifficulty) => void,
  ) {
    const dialog = document.createElement('dialog');
    this.element = dialog;
    dialog.id = 'lab-dialog';
    dialog.className = 'dialog';
    dialog.setAttribute('aria-labelledby', 'lab-title');
    dialog.innerHTML = `
      <h2 id="lab-title">Game Setup (Lab)</h2>
      <p class="lab-note">Lab surface: match setup, civilizations and replays. Not a native in-game menu action.</p>
      <form id="map-setup">
        <div class="setup-columns">
          <section class="setup-panel" aria-labelledby="setup-players-title">
            <h3 id="setup-players-title">Players</h3>
            <div class="setup-slots" id="setup-slots"></div>
          </section>
          <section class="setup-panel">
            <h3 data-map-label="gameSettings">Game Settings</h3>
            <label for="regicide-mode" data-map-label="regicideMode">Regicide Mode</label>
            <input id="regicide-mode" name="regicide" type="checkbox">
            <label for="population-limit" data-map-label="populationLimit">Population:</label>
            <select id="population-limit" name="populationLimit"></select>
            <label for="wonder-victory" id="wonder-victory-label">Wonder: 200 Years</label>
            <input id="wonder-victory" name="wonderVictory" type="checkbox">
          </section>
          <section class="setup-panel">
            <h3>Map</h3>
            <label for="map-choice" data-map-label="mapType">Map Type</label>
            <select id="map-choice" name="map"></select>
            <label for="map-seed" data-map-label="mapSeed">Seed</label>
            <div class="seed-row">
              <input id="map-seed" name="seed" type="number" min="1" max="4294967295" step="1" inputmode="numeric" placeholder="Random">
              <button type="button" id="random-map-seed" data-map-label="randomSeed">Random</button>
            </div>
            <output id="current-map-seed"></output>
          </section>
        </div>
        <p id="map-host-note" hidden>Ysgramor starts shared matches.</p>
        <div class="setup-actions" role="group" aria-label="Setup actions"></div>
      </form>
      <button data-menu="load-replay">Load replay…</button>
      <input id="replay-file" type="file" accept=".json" style="display:none">
      <button type="button" data-lab-close>Close</button>`;
    const actions = dialog.querySelector<HTMLElement>('.setup-actions')!;
    for (const entry of setupBottomBar()) {
      const button = document.createElement('button');
      if (entry.reason) {
        button.type = 'button';
        button.dataset.unsupported = '';
        button.dataset.setup = entry.id;
        button.disabled = true;
        const policy = `Unavailable in this build (${entry.reason}); `
          + 'greyed in place by our product policy — native runtime behaviour is unverified.';
        button.title = policy;
        button.setAttribute('aria-label', `${entry.label}: ${policy}`);
      } else {
        button.type = 'submit';
        button.dataset.mapLabel = 'startGame';
      }
      button.textContent = entry.label;
      actions.append(button);
    }
    this.mountPresetAndMapCards(dialog);
    if (onLaunchCampaign) {
      this.campaignPicker = new CampaignPickerPanel(onLaunchCampaign, this.sound);
      dialog.insertBefore(this.campaignPicker.element, dialog.querySelector('[data-menu="load-replay"]')!);
    }
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      if (this.pickerOpen) { this.pickerOpen = false; return; }
      this.close();
    });
    // Only swallow game keys while the dialog is actually open: a closed
    // <dialog> is still an ancestor in the DOM (#349). F10 dismisses it cleanly.
    dialog.addEventListener('keydown', event => {
      if (!dialog.open) return;
      if (event.key === 'F10') {
        event.preventDefault();
        event.stopPropagation();
        this.sound();
        this.close();
        return;
      }
      event.stopPropagation();
    });
    dialog.querySelector('[data-lab-close]')!.addEventListener('click', () => {
      this.sound();
      this.close();
    });
    parent.append(dialog);
  }

  private mountPresetAndMapCards(dialog: HTMLDialogElement): void {
    const playersPanel = dialog.querySelector('#setup-slots')!.parentElement!;
    this.presetInput = document.createElement('input');
    this.presetInput.type = 'hidden';
    this.presetInput.id = 'match-preset';
    this.presetInput.name = 'preset';
    this.presetInput.value = '1v1';
    this.presetCardsContainer = document.createElement('div');
    this.presetCardsContainer.id = 'setup-preset-cards';
    this.presetCardsContainer.className = 'setup-card-grid';
    this.presetCardsContainer.setAttribute('role', 'group');
    this.presetCardsContainer.setAttribute('aria-label', 'Match presets');
    playersPanel.insertBefore(this.presetInput, dialog.querySelector('#setup-slots')!);
    playersPanel.insertBefore(this.presetCardsContainer, dialog.querySelector('#setup-slots')!);

    const mapChoice = dialog.querySelector<HTMLSelectElement>('#map-choice')!;
    const mapPanel = mapChoice.parentElement!;
    this.mapCardsContainer = document.createElement('div');
    this.mapCardsContainer.id = 'setup-map-cards';
    this.mapCardsContainer.className = 'setup-card-grid';
    this.mapCardsContainer.setAttribute('role', 'group');
    this.mapCardsContainer.setAttribute('aria-label', 'Featured maps');
    for (const card of setupMapCards()) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'setup-card';
      btn.dataset.mapCard = card.id;
      btn.setAttribute('aria-pressed', 'false');
      const head = document.createElement('span');
      head.className = 'setup-card-head';
      const name = document.createElement('strong');
      name.textContent = card.label;
      const tag = document.createElement('span');
      tag.className = `setup-card-tag setup-card-tag-${card.tag.toLowerCase()}`;
      tag.textContent = card.tag;
      head.append(name, tag);
      const summary = document.createElement('span');
      summary.className = 'setup-card-summary';
      summary.textContent = card.summary;
      btn.append(head, summary);
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        this.sound();
        mapChoice.value = card.id;
        mapChoice.dispatchEvent(new Event('change', { bubbles: true }));
      });
      this.mapCardsContainer.append(btn);
    }
    this.mapSummaryEl = document.createElement('p');
    this.mapSummaryEl.id = 'map-summary';
    this.mapSummaryEl.className = 'setup-map-summary';
    const mapLabel = mapPanel.querySelector('[data-map-label="mapType"]')!;
    mapPanel.insertBefore(this.mapCardsContainer, mapLabel);
    mapChoice.insertAdjacentElement('afterend', this.mapSummaryEl);

    const arrowNav = (container: HTMLElement) => {
      container.addEventListener('keydown', event => {
        if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
        const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
        const idx = buttons.indexOf(document.activeElement as HTMLButtonElement);
        if (idx < 0 || buttons.length < 2) return;
        event.preventDefault();
        const next = (idx + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
        buttons[next].focus();
      });
    };
    arrowNav(this.mapCardsContainer);
    arrowNav(this.presetCardsContainer);

    const syncFromForm = () => {
      this.syncSelections(mapChoice.value, (this.presetInput.value as MatchPresetId) || '1v1', {
        enabled: this.setupEnabled,
        shared: this.sharedSession,
      });
    };
    mapChoice.addEventListener('change', syncFromForm);
    dialog.querySelector<HTMLInputElement>('#regicide-mode')!.addEventListener('change', syncFromForm);
    dialog.querySelector<HTMLInputElement>('#wonder-victory')!.addEventListener('change', syncFromForm);
  }

  /** Sync map cards, summary, and preset cards with current form values & permissions. */
  syncSelections(mapId: string, preset: MatchPresetId, state: { enabled: boolean; shared: boolean }): void {
    this.setupEnabled = state.enabled;
    this.sharedSession = state.shared;
    this.campaignPicker?.setAvailability(state.enabled, state.shared);
    this.mapSummaryEl.textContent = mapSummaryText(mapId);
    for (const btn of this.mapCardsContainer.querySelectorAll<HTMLButtonElement>('[data-map-card]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.mapCard === mapId));
      btn.disabled = !state.enabled;
    }
    const regicide = this.element.querySelector<HTMLInputElement>('#regicide-mode')?.checked ?? false;
    const wonderVictory = this.element.querySelector<HTMLInputElement>('#wonder-victory')?.checked ?? false;
    const presets = setupMatchPresets(mapId, { shared: state.shared, regicide, wonderVictory });
    const chosen = presets.find(p => p.id === preset && !p.reason)?.id ?? '1v1';
    this.presetInput.value = chosen;
    this.presetCardsContainer.replaceChildren();
    for (const entry of presets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'setup-card';
      btn.dataset.presetCard = entry.id;
      btn.setAttribute('aria-pressed', String(entry.id === chosen));
      if (entry.reason) {
        btn.dataset.unsupported = '';
        btn.disabled = true;
        btn.title = `Unavailable (${entry.reason}).`;
        btn.setAttribute('aria-label', `${entry.label}: unavailable (${entry.reason}).`);
      } else {
        btn.disabled = !state.enabled;
      }
      const title = document.createElement('strong');
      title.textContent = entry.label;
      const summary = document.createElement('span');
      summary.className = 'setup-card-summary';
      summary.textContent = entry.summary;
      btn.append(title, summary);
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        this.sound();
        this.syncSelections(mapId, entry.id, { enabled: this.setupEnabled, shared: this.sharedSession });
      });
      this.presetCardsContainer.append(btn);
    }
  }

  open(): void {
    if (!this.element.open) {
      const active = document.activeElement as HTMLElement | null;
      this.previousFocus = active && active !== document.body ? active : undefined;
      this.element.showModal();
    }
    this.element.querySelector<HTMLButtonElement>('[data-lab-close]')!.focus();
  }

  close(): void {
    if (this.element.open) this.element.close();
    const target = this.previousFocus;
    this.previousFocus = undefined;
    if (target && target.isConnected && !target.hidden && !(target as HTMLButtonElement).disabled) {
      target.focus();
    } else if (this.element.contains(document.activeElement)) {
      (document.activeElement as HTMLElement).blur();
    }
  }

  get shown(): boolean {
    return this.element.open;
  }
}
