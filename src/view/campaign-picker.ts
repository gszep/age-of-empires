/**
 * Playable Historical Co-Op Campaign Picker (`Hastings 1066` & `Windsor 1216`)
 * with difficulty selector, live objective/briefing preview, and campaign AI
 * role wiring. Pure DOM (`createElement`/`textContent` only).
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
 * Pure-DOM Historical Co-Op Campaign Picker panel mounted inside `#lab-dialog`.
 * Keeps all existing `#map-setup` form controls and IDs untouched.
 */
export class CampaignPickerPanel {
  readonly element: HTMLElement;
  private entries: PlayableCampaignEntry[] = [...CAMPAIGN_ENTRIES];
  private selectedId: string = 'black-forest-coop-2v3';
  private difficulty: CampaignDifficulty = 'standard';
  private cardsEl: HTMLDivElement;
  private diffEl: HTMLDivElement;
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
  ) {
    const root = this.element = document.createElement('section');
    root.id = 'campaign-picker';
    root.className = 'campaign-picker';
    root.setAttribute('aria-labelledby', 'campaign-picker-title');

    const title = document.createElement('h3');
    title.id = 'campaign-picker-title';
    title.textContent = 'Co-Op Campaigns & 3v2 / 2v3 Battles';

    this.cardsEl = document.createElement('div');
    this.cardsEl.className = 'setup-card-grid';
    this.cardsEl.setAttribute('role', 'group');
    this.cardsEl.setAttribute('aria-label', 'Historical co-op campaigns');

    this.diffEl = document.createElement('div');
    this.diffEl.className = 'campaign-difficulty-row';
    this.diffEl.setAttribute('role', 'group');
    this.diffEl.setAttribute('aria-label', 'Campaign difficulty');

    this.previewEl = document.createElement('div');
    this.previewEl.className = 'campaign-preview';

    this.actionsEl = document.createElement('div');
    this.actionsEl.className = 'campaign-actions-row';

    this.launchBtn = document.createElement('button');
    this.launchBtn.type = 'button';
    this.launchBtn.id = 'launch-campaign-btn';
    this.launchBtn.className = 'campaign-launch-btn';
    this.launchBtn.textContent = 'Launch Historical Co-Op Campaign';
    this.launchBtn.addEventListener('click', () => {
      if (this.launchBtn.disabled) return;
      const active = this.entries.find(c => c.id === this.selectedId) ?? this.entries[0];
      this.sound();
      this.onLaunch(active, this.difficulty);
    });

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

    this.actionsEl.append(this.launchBtn, this.importBtn, this.importInput);
    root.append(title, this.cardsEl, this.diffEl, this.previewEl, this.actionsEl, this.errorEl);
    this.render();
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
    return true;
  }

  setAvailability(enabled: boolean, shared: boolean): void {
    this.enabled = enabled;
    this.shared = shared;
    this.render();
  }

  private render(): void {
    // In shared household mode, Player 1 (host, enabled=true) can launch any
    // 2v1/2v2/2v3/3v2 co-op scenario for both machines; Player 2 (guest) sees it disabled.
    const playable = this.enabled;
    this.cardsEl.replaceChildren();
    for (const entry of this.entries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'setup-card';
      btn.dataset.campaignCard = entry.id;
      btn.setAttribute('aria-pressed', String(entry.id === this.selectedId));
      btn.disabled = !playable;
      const head = document.createElement('span');
      head.className = 'setup-card-head';
      const name = document.createElement('strong');
      name.textContent = entry.account.title;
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
      });
      this.cardsEl.append(btn);
    }

    this.diffEl.replaceChildren();
    const diffLabel = document.createElement('span');
    diffLabel.className = 'campaign-difficulty-label';
    diffLabel.textContent = 'Difficulty:';
    this.diffEl.append(diffLabel);
    for (const opt of CAMPAIGN_DIFFICULTIES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'campaign-diff-btn';
      btn.dataset.campaignDifficulty = opt.id;
      btn.setAttribute('aria-pressed', String(opt.id === this.difficulty));
      btn.disabled = !playable;
      btn.textContent = opt.label;
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        this.sound();
        this.difficulty = opt.id;
        this.render();
      });
      this.diffEl.append(btn);
    }

    const active = this.entries.find(c => c.id === this.selectedId) ?? this.entries[0];
    this.previewEl.replaceChildren();
    const objTitle = document.createElement('p');
    objTitle.className = 'campaign-preview-heading';
    objTitle.textContent = `Objectives (${active.account.year})`;
    const objList = document.createElement('ul');
    objList.className = 'campaign-preview-list';
    for (const obj of active.account.objectives) {
      const li = document.createElement('li');
      const badge = obj.kind === 'primary' ? '[Primary] ' : '[Bonus] ';
      li.textContent = `${badge}${obj.title}: ${obj.description}`;
      objList.append(li);
    }
    const beatsTitle = document.createElement('p');
    beatsTitle.className = 'campaign-preview-heading';
    beatsTitle.textContent = 'Battle Briefing';
    const beatsList = document.createElement('ul');
    beatsList.className = 'campaign-preview-list';
    for (const beat of active.account.briefingBeats) {
      const li = document.createElement('li');
      li.textContent = beat;
      beatsList.append(li);
    }
    this.previewEl.append(objTitle, objList, beatsTitle, beatsList);

    this.launchBtn.disabled = !playable;
    this.importBtn.disabled = !playable;
    this.launchBtn.textContent = this.shared ? 'Launch Shared Co-Op Match' : 'Launch Historical Co-Op Campaign';
    this.launchBtn.title = playable
      ? `Launch ${active.account.title} (${this.difficulty})${this.shared ? ' for both shared players' : ''}`
      : 'Host (Player 1) controls shared co-op match setup.';
  }
}
