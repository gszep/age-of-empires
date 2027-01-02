/**
 * Playable Historical Co-Op Campaign & Scenario Picker mounted inside Tab 2
 * (`Scenarios`) of the Unranked Game Lobby (`#lab-dialog`).
 * Pure DOM (`createElement`/`textContent` only).
 */
import { assignTeamRoles, coopAiCommands, type CoopAiRole } from '../sim/ai-roles';
import { occupiedSeats, playerFor } from '../sim/army-teams';
import {
  ARABIA_COOP_3V2_ACCOUNT,
  BLACK_FOREST_COOP_2V3_ACCOUNT,
  BLACK_FOREST_COOP_3V2_ACCOUNT,
  compileBattleAccountToGame,
  HASTINGS_1066_ACCOUNT,
  WINDSOR_1216_ACCOUNT,
  WINDSOR_1216_GRAND_SIEGE_ACCOUNT,
  type BattleAccountSpec,
} from '../sim/battle-account';
import { parseBattleAccountJson } from '../sim/battle-account-io';
import { FALLBACK_RULES, type GameRules } from '../sim/data';
import {
  applyScenarioDifficulty,
  type CampaignDifficulty,
  type HistoricalScenarioId,
} from '../sim/historical-scenarios';
import { observe } from '../sim/observe';
import type { Command, GameState, PlayerId } from '../sim/types';

export interface PlayableCampaignEntry {
  id: string;
  scenarioId?: HistoricalScenarioId;
  account: BattleAccountSpec;
  layoutLabel: string;
  custom?: boolean;
}

export interface CampaignLaunchOptions {
  difficulty?: CampaignDifficulty;
  rules?: GameRules;
  seed?: number;
  populationLimit?: number;
}

export interface LaunchedCampaign {
  state: GameState;
  account: BattleAccountSpec;
  scenarioId?: HistoricalScenarioId;
  difficulty: CampaignDifficulty;
  roles: Map<PlayerId, CoopAiRole>;
}

export interface CampaignPickerOptions {
  onSelect?: (entry: PlayableCampaignEntry) => void;
  onDifficultyChange?: (difficulty: CampaignDifficulty) => void;
}

const CAMPAIGN_ENTRIES: readonly PlayableCampaignEntry[] = [
  { id: 'black-forest-coop-2v3', account: BLACK_FOREST_COOP_2V3_ACCOUNT, layoutLabel: '2v3 Co-Op' },
  { id: 'black-forest-coop-3v2', account: BLACK_FOREST_COOP_3V2_ACCOUNT, layoutLabel: '3v2 Co-Op' },
  { id: 'arabia-coop-3v2', account: ARABIA_COOP_3V2_ACCOUNT, layoutLabel: '3v2 Co-Op' },
  { id: 'senlac-1066', scenarioId: 'senlac-1066', account: HASTINGS_1066_ACCOUNT, layoutLabel: '2v1 Co-Op' },
  { id: 'windsor-1216', scenarioId: 'windsor-1216', account: WINDSOR_1216_ACCOUNT, layoutLabel: '2v2 Co-Op' },
  { id: 'windsor-1216-grand-siege', scenarioId: 'windsor-1216', account: WINDSOR_1216_GRAND_SIEGE_ACCOUNT, layoutLabel: '2v3 Co-Op' },
];

export const CAMPAIGN_DIFFICULTIES: readonly { id: CampaignDifficulty; label: string }[] = [
  { id: 'standard', label: 'Standard' },
  { id: 'moderate', label: 'Moderate' },
  { id: 'hard', label: 'Hard' },
];

export function listPlayableCampaigns(): readonly PlayableCampaignEntry[] {
  return CAMPAIGN_ENTRIES;
}

export function launchBattleAccount(
  account: BattleAccountSpec,
  options: CampaignLaunchOptions & { scenarioId?: HistoricalScenarioId } = {},
): LaunchedCampaign {
  const difficulty = options.difficulty ?? 'standard';
  const rules = options.rules ?? FALLBACK_RULES;
  const compiled = compileBattleAccountToGame(account, {
    seed: options.seed ?? account.defaultSeed,
    rules,
    fallbackCiv: true,
    populationLimit: options.populationLimit,
  });
  applyScenarioDifficulty(compiled.state, difficulty, 1);
  playerFor(compiled.state, 1).autoReseedFarms = true;

  const roles = new Map<PlayerId, CoopAiRole>([
    ...assignTeamRoles(compiled.state, 1),
    ...assignTeamRoles(compiled.state, 2),
  ]);
  return {
    state: compiled.state,
    account,
    scenarioId: options.scenarioId,
    difficulty,
    roles,
  };
}

export function launchHistoricalCampaign(
  campaignId: HistoricalScenarioId,
  options: CampaignLaunchOptions = {},
): LaunchedCampaign {
  const entry = CAMPAIGN_ENTRIES.find(c => c.id === campaignId);
  if (!entry) throw new Error(`unknown playable campaign ${String(campaignId)}`);
  return launchBattleAccount(entry.account, { ...options, scenarioId: entry.scenarioId });
}

/** Drive every non-human seat in a launched historical campaign via co-op AI roles. */
export function stepCampaignAiCommands(
  state: GameState,
  humanSeat: PlayerId,
  roles: ReadonlyMap<PlayerId, CoopAiRole>,
): Command[] {
  const commands: Command[] = [];
  for (const seat of occupiedSeats(state)) {
    if (seat === humanSeat) continue;
    commands.push(...coopAiCommands(observe(state, seat), { role: roles.get(seat) }));
  }
  return commands;
}

/**
 * Pure-DOM Scenarios & Co-Op Battles picker mounted inside `#lab-dialog` Tab 2.
 * Selecting any scenario syncs the Unranked Lobby's Left Players Table, Map
 * Location, and AI Difficulty so players can customize seats/seed before clicking
 * the unified bottom-right Start Game button (or Launch Scenario directly).
 */
export class CampaignPickerPanel {
  readonly element: HTMLElement;
  private entries: PlayableCampaignEntry[] = [...CAMPAIGN_ENTRIES];
  private selectedId: string = 'black-forest-coop-2v3';
  private difficulty: CampaignDifficulty = 'standard';
  private cardsEl: HTMLDivElement;
  private previewEl: HTMLDivElement;
  private actionsEl: HTMLDivElement;
  private launchBtn: HTMLButtonElement;
  private importBtn: HTMLButtonElement;
  private importInput: HTMLInputElement;
  private errorEl: HTMLParagraphElement;
  private enabled = true;
  private shared = false;

  constructor(
    private onLaunch: (entry: PlayableCampaignEntry, difficulty: CampaignDifficulty) => void,
    private sound: () => void = () => {},
    private options: CampaignPickerOptions = {},
  ) {
    const root = this.element = document.createElement('section');
    root.id = 'campaign-picker';
    root.className = 'campaign-picker';
    root.setAttribute('aria-labelledby', 'campaign-picker-title');

    const title = document.createElement('h3');
    title.id = 'campaign-picker-title';
    title.className = 'campaign-picker-sr-title';
    title.textContent = 'Scenarios & Co-Op Battles';

    this.cardsEl = document.createElement('div');
    this.cardsEl.className = 'campaign-list-grid';
    this.cardsEl.setAttribute('role', 'group');
    this.cardsEl.setAttribute('aria-label', 'Playable scenarios and co-op battles');

    this.previewEl = document.createElement('div');
    this.previewEl.className = 'campaign-preview';

    this.actionsEl = document.createElement('div');
    this.actionsEl.className = 'campaign-actions-row';

    this.importBtn = document.createElement('button');
    this.importBtn.type = 'button';
    this.importBtn.id = 'import-campaign-btn';
    this.importBtn.className = 'campaign-import-btn';
    this.importBtn.textContent = 'Load Custom Battle (.json)';

    this.importInput = document.createElement('input');
    this.importInput.type = 'file';
    this.importInput.id = 'campaign-file';
    this.importInput.accept = '.json';
    this.importInput.style.display = 'none';

    this.launchBtn = document.createElement('button');
    this.launchBtn.type = 'button';
    this.launchBtn.id = 'launch-campaign-btn';
    this.launchBtn.className = 'campaign-launch-btn';
    this.launchBtn.textContent = 'Launch Scenario';
    this.launchBtn.addEventListener('click', () => {
      if (this.launchBtn.disabled) return;
      const active = this.getSelectedEntry();
      this.sound();
      this.onLaunch(active, this.difficulty);
    });

    this.importBtn.addEventListener('click', () => {
      if (this.importBtn.disabled) return;
      this.sound();
      this.importInput.value = '';
      this.importInput.click();
    });
    this.importInput.addEventListener('change', async () => {
      const file = this.importInput.files?.[0];
      if (!file) return;
      const text = await file.text();
      this.importBattleAccountJson(text);
    });

    this.errorEl = document.createElement('p');
    this.errorEl.id = 'campaign-import-error';
    this.errorEl.className = 'campaign-import-error';
    this.errorEl.hidden = true;

    this.actionsEl.append(this.importBtn, this.importInput, this.launchBtn);
    root.append(title, this.cardsEl, this.previewEl, this.actionsEl, this.errorEl);
    this.render();
  }

  getSelectedEntry(): PlayableCampaignEntry {
    return this.entries.find(c => c.id === this.selectedId) ?? this.entries[0];
  }

  getDifficulty(): CampaignDifficulty {
    return this.difficulty;
  }

  setDifficulty(difficulty: CampaignDifficulty): void {
    if (this.difficulty === difficulty) return;
    this.difficulty = difficulty;
    this.render();
  }

  /** Highlight a built-in/custom scenario entry without firing `onSelect`. */
  selectEntryById(id: string | undefined): PlayableCampaignEntry | undefined {
    if (!id) return undefined;
    const match = this.entries.find(e => e.id === id || e.scenarioId === id);
    if (!match) return undefined;
    this.selectedId = match.id;
    this.render();
    return match;
  }

  /** Parse, validate, and register a custom battle-account JSON payload in the picker. */
  importBattleAccountJson(rawText: string): boolean {
    const parsed = parseBattleAccountJson(rawText);
    if (!parsed.ok) {
      this.errorEl.hidden = false;
      this.errorEl.textContent = `Custom battle rejected: ${parsed.errors[0]}`;
      return false;
    }
    this.errorEl.hidden = true;
    this.errorEl.textContent = '';
    const spec = parsed.spec;
    const t1 = spec.sides.find(s => s.team === 1)?.seats.length ?? 1;
    const t2 = spec.sides.find(s => s.team === 2)?.seats.length ?? 1;
    const entry: PlayableCampaignEntry = {
      id: spec.id,
      account: spec,
      layoutLabel: `${t1}v${t2} Custom`,
      custom: true,
    };
    const existingIdx = this.entries.findIndex(e => e.id === entry.id);
    if (existingIdx >= 0) this.entries[existingIdx] = entry;
    else this.entries.push(entry);
    this.selectedId = entry.id;
    this.render();
    this.options.onSelect?.(entry);
    return true;
  }

  setAvailability(enabled: boolean, shared: boolean): void {
    this.enabled = enabled;
    this.shared = shared;
    this.render();
  }

  private render(): void {
    const playable = this.enabled;
    this.cardsEl.replaceChildren();
    for (const entry of this.entries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'setup-card campaign-card';
      btn.dataset.campaignCard = entry.id;
      btn.setAttribute('aria-pressed', String(entry.id === this.selectedId));
      btn.disabled = !playable;

      const head = document.createElement('span');
      head.className = 'setup-card-head';
      const name = document.createElement('strong');
      name.className = 'campaign-card-title';
      name.textContent = shortScenarioTitle(entry);
      const tag = document.createElement('span');
      tag.className = 'setup-card-tag setup-card-tag-historical';
      tag.textContent = entry.layoutLabel;
      head.append(name, tag);

      const summary = document.createElement('span');
      summary.className = 'setup-card-summary';
      summary.textContent = entry.account.summary;

      btn.append(head, summary);
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        this.sound();
        this.selectedId = entry.id;
        this.render();
        this.options.onSelect?.(entry);
      });
      this.cardsEl.append(btn);
    }

    const active = this.getSelectedEntry();
    this.previewEl.replaceChildren();

    const headerRow = document.createElement('div');
    headerRow.className = 'campaign-preview-head';
    const heading = document.createElement('strong');
    heading.className = 'campaign-preview-title';
    heading.textContent = active.account.title;
    const meta = document.createElement('span');
    meta.className = 'campaign-preview-meta';
    meta.textContent = `${active.layoutLabel} · ${active.account.year}`;
    headerRow.append(heading, meta);

    const objList = document.createElement('ul');
    objList.className = 'campaign-preview-list';
    for (const obj of active.account.objectives) {
      const li = document.createElement('li');
      const badge = document.createElement('span');
      badge.className = `campaign-obj-badge campaign-obj-${obj.kind}`;
      badge.textContent = obj.kind === 'primary' ? 'Primary' : 'Bonus';
      const text = document.createElement('span');
      text.textContent = ` ${obj.title}: ${obj.description}`;
      li.append(badge, text);
      objList.append(li);
    }

    this.previewEl.append(headerRow, objList);

    this.launchBtn.disabled = !playable;
    this.importBtn.disabled = !playable;
    this.launchBtn.textContent = this.shared ? 'Launch Shared Scenario' : 'Launch Scenario';
    this.launchBtn.title = playable
      ? `Apply and launch ${active.account.title} (${this.difficulty})${this.shared ? ' for both shared players' : ''}`
      : 'Host (Player 1) controls shared co-op match setup.';
  }
}

function shortScenarioTitle(entry: PlayableCampaignEntry): string {
  switch (entry.id) {
    case 'black-forest-coop-2v3': return 'Black Forest 2v3';
    case 'black-forest-coop-3v2': return 'Black Forest 3v2';
    case 'arabia-coop-3v2': return 'Arabia 3v2';
    case 'senlac-1066': return 'Hastings (1066)';
    case 'windsor-1216': return 'Windsor (1216)';
    case 'windsor-1216-grand-siege': return 'Grand Siege (1216)';
    default: return entry.account.title;
  }
}
