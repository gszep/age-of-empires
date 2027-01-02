/**
 * #444 / #349: AoE2:DE Unranked Game Lobby (`#lab-dialog`).
 *
 * Models `ScreenSinglePlayerCreate.xaml`, `SystemResourcesCreatePlayerItem.xaml`,
 * and `tabsingleplayercreategamesettings.xaml` (`docs/aoe2de-menu-evidence.md §4`)
 * as a clean, non-scrolling 2-column dark-bronze/antique-gold lobby window:
 * - Compact single-row header (`Unranked Game` + mode badge + `Load Replay…` + close)
 * - Left column (~56%): 5-seat Players roster table (`Ready | Color | Player | Civilization | Team`)
 *   matching `PLAYER_IDS = [1..5]` plus a 1-line Quick Teams strip (`1v1`, `2v1`, `2v2`, `2v3`, `3v2`)
 * - Right column (~44%): Tabbed `Game Settings` | `Scenarios` pane with live summary inset
 * - Bottom action bar: `Technology Tree | Reset | Randomize | Start Game` in XAML order
 *
 * Preserves every existing control ID and smoke/test hook (`#lab-dialog`, `#map-setup`,
 * `#setup-slots`, `#civilization-1/2`, `#regicide-mode`, `#population-limit`,
 * `#wonder-victory`, `#map-choice`, `#map-seed`, `#random-map-seed`,
 * `#current-map-seed`, `#map-host-note`, `#replay-file`, `[data-menu="load-replay"]`,
 * `[data-lab-close]`, and `.setup-actions button`).
 */

import { launchSeed, type MatchPresetId } from '../match-setup';
import { exampleAiCommands } from '../sim/ai';
import type { ArmySeatSetup } from '../sim/army-scenario';
import { occupiedSeats } from '../sim/army-teams';
import type { BattleAccountSpec, BattleSeatSpec } from '../sim/battle-account';
import type { CampaignDifficulty, HistoricalScenarioId } from '../sim/historical-scenarios';
import { observe } from '../sim/observe';
import { PLAYER_IDS, type Command, type GameState, type PlayerId } from '../sim/types';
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

/** Featured skirmish & historical geography maps. */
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

export function mapDimensionsText(mapId: string, activeSeats: number): string {
  if (mapId === 'windsor') return '392×392';
  if (mapId === 'senlac' || mapId === 'islands' || mapId === 'painted-proof') return '120×120';
  return activeSeats > 2 ? '200×200' : '120×120';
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

export type LobbyQuickTeamId = '1v1' | '2v1' | '2v2' | '2v3' | '3v2';

export interface LobbySeatConfig {
  id: PlayerId;
  active: boolean;
  team: 1 | 2;
  civ: string;
}

export interface LobbySeatInput {
  id: PlayerId;
  team: 1 | 2;
  civ: string;
}

export interface LobbyLiveSeatInfo {
  modelID: string;
  strategy?: string;
  providerID?: string;
}

export type LobbyLiveSeatsMap = Partial<Record<number, LobbyLiveSeatInfo>>;

export interface LobbyCivChoice {
  id: string;
  label: string;
  deferred: boolean;
}

const SUPPORTED_LOBBY_CIV_IDS: ReadonlySet<string> = new Set([
  'britons',
  'incas',
  'inca',
  'open',
]);

/**
 * Active supported civilizations in the current build (`Britons`, `Inca`, plus
 * the `open` open-content fallback). All other loaded DAT civilizations remain
 * deferred (#463).
 */
export function isSupportedLobbyCiv(civId: string): boolean {
  return SUPPORTED_LOBBY_CIV_IDS.has(civId.trim().toLowerCase());
}

/** Label deferred civilizations clearly in the Unranked Lobby dropdown (#463). */
export function formatLobbyCivLabel(choice: { id: string; label: string }): string {
  if (isSupportedLobbyCiv(choice.id)) return choice.label;
  if (/\((?:deferred|experimental)\)/i.test(choice.label)) return choice.label;
  return `${choice.label} (Deferred)`;
}

/**
 * Build the ordered civilization options for a lobby seat (#463):
 * - Supported civilizations (`Britons`, `Inca`) appear first cleanly.
 * - Deferred civilizations are clearly labeled `(Deferred)`.
 * - Server-authorized Live LLM seats are restricted exclusively to supported
 *   civilizations so players cannot assign an unsupported civ to a live LLM.
 */
export function lobbyCivChoicesForSeat(
  choices: readonly { id: string; label: string }[],
  isLiveLlmSeat: boolean,
): LobbyCivChoice[] {
  const supported: LobbyCivChoice[] = [];
  const deferred: LobbyCivChoice[] = [];
  for (const choice of choices) {
    if (isSupportedLobbyCiv(choice.id)) {
      supported.push({ id: choice.id, label: choice.label, deferred: false });
    } else {
      deferred.push({ id: choice.id, label: formatLobbyCivLabel(choice), deferred: true });
    }
  }
  if (isLiveLlmSeat) {
    return supported.length > 0 ? supported : deferred;
  }
  return [...supported, ...deferred];
}

export interface LobbyAiControllerBadge {
  kind: 'builtin' | 'llm';
  label: string;
  detail?: string;
  title: string;
}

/** Normalize server-supplied live AI strategy keys into crisp lobby labels (#457). */
export function formatLiveAiStrategy(strategy: string | undefined): string {
  if (!strategy) return 'Live';
  const norm = strategy.trim().toLowerCase();
  if (!norm || norm === 'custom') return 'Live';
  if (norm === 'grove') return 'Grove';
  if (norm === 'direct') return 'Direct';
  if (norm === 'skill-coder' || norm === 'skill_coder' || norm === 'skills' || norm === 'skill-library') {
    return 'Skill Coder';
  }
  return norm.split(/[-_\s]+/).filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
}

/**
 * Resolve honest, read-only AI controller badge metadata for a lobby seat (#457).
 * Only seats authorized server-side via `liveSeats` display Live LLM status;
 * all other AI seats clearly show `Built-in AI`.
 */
export function formatLobbyAiBadge(info: LobbyLiveSeatInfo | undefined): LobbyAiControllerBadge {
  const model = info?.modelID?.trim();
  if (!info || !model) {
    return {
      kind: 'builtin',
      label: 'Built-in AI',
      title: 'Local built-in deterministic AI commander.',
    };
  }
  const strategy = formatLiveAiStrategy(info.strategy);
  const providerPrefix = info.providerID?.trim() ? `${info.providerID.trim()}/` : '';
  return {
    kind: 'llm',
    label: `LLM · ${strategy}`,
    detail: model,
    title: `Server-authorized Live LLM (${providerPrefix}${model} · ${strategy}). Billing and seat authorization are enforced server-side.`,
  };
}

export interface LobbyRosterOptions {
  choices: readonly { id: string; label: string }[];
  seats: readonly LobbySeatInput[];
  enabled: boolean;
  shared: boolean;
  activeScenarioId?: string;
  activeDifficulty?: CampaignDifficulty;
  /** Optional server-authorized Live LLM seat metadata (read-only in browser UI, #457). */
  liveSeats?: LobbyLiveSeatsMap;
}

export const LOBBY_SEAT_COLORS: Record<PlayerId, { bg: string; fg: string; name: string }> = {
  1: { bg: '#4a80ff', fg: '#ffffff', name: 'Blue' },
  2: { bg: '#e64c4c', fg: '#ffffff', name: 'Red' },
  3: { bg: '#4ec762', fg: '#0c1d10', name: 'Green' },
  4: { bg: '#f0cf43', fg: '#1d1607', name: 'Yellow' },
  5: { bg: '#43d4d4', fg: '#071f1f', name: 'Cyan' },
};

const QUICK_TEAM_LAYOUTS: Record<LobbyQuickTeamId, readonly { id: PlayerId; active: boolean; team: 1 | 2 }[]> = {
  '1v1': [
    { id: 1, active: true, team: 1 },
    { id: 2, active: true, team: 2 },
    { id: 3, active: false, team: 2 },
    { id: 4, active: false, team: 2 },
    { id: 5, active: false, team: 2 },
  ],
  '2v1': [
    { id: 1, active: true, team: 1 },
    { id: 2, active: true, team: 1 },
    { id: 3, active: true, team: 2 },
    { id: 4, active: false, team: 2 },
    { id: 5, active: false, team: 2 },
  ],
  '2v2': [
    { id: 1, active: true, team: 1 },
    { id: 2, active: true, team: 1 },
    { id: 3, active: true, team: 2 },
    { id: 4, active: true, team: 2 },
    { id: 5, active: false, team: 2 },
  ],
  '2v3': [
    { id: 1, active: true, team: 1 },
    { id: 2, active: true, team: 1 },
    { id: 3, active: true, team: 2 },
    { id: 4, active: true, team: 2 },
    { id: 5, active: true, team: 2 },
  ],
  '3v2': [
    { id: 1, active: true, team: 1 },
    { id: 2, active: true, team: 1 },
    { id: 3, active: true, team: 1 },
    { id: 4, active: true, team: 2 },
    { id: 5, active: true, team: 2 },
  ],
};

export function quickTeamTemplate(id: LobbyQuickTeamId): readonly { id: PlayerId; active: boolean; team: 1 | 2 }[] {
  return QUICK_TEAM_LAYOUTS[id];
}

export function detectQuickTeam(seats: readonly LobbySeatConfig[]): LobbyQuickTeamId | undefined {
  for (const preset of ['1v1', '2v1', '2v2', '2v3', '3v2'] as const) {
    const template = QUICK_TEAM_LAYOUTS[preset];
    const matches = template.every(t => {
      const seat = seats.find(s => s.id === t.id);
      if (!seat || seat.active !== t.active) return false;
      return !t.active || seat.team === t.team;
    });
    if (matches) return preset;
  }
  return undefined;
}

export interface LobbyLaunchInput {
  seats: readonly LobbySeatConfig[];
  map: string;
  mapLabel?: string;
  explicitSeed?: number;
  preferRandomSeed?: boolean;
  regicide: boolean;
  wonderVictory: boolean;
  populationLimit?: number;
  difficulty: CampaignDifficulty;
  selectedScenario?: PlayableCampaignEntry;
  /** Optional server-authorized Live LLM seat map to fail-closed unsupported civs (#463). */
  liveSeats?: LobbyLiveSeatsMap;
}

export type LobbyLaunchPlan =
  | { ok: false; error: string }
  | {
      ok: true;
      kind: '1v1';
      map: string;
      seed: number;
      randomSeed?: true;
      civilizations: { 1: string; 2: string };
      mode: 'random-map' | 'regicide';
      populationLimit?: number;
      wonderVictory: boolean;
    }
  | {
      ok: true;
      kind: 'army';
      entry: PlayableCampaignEntry;
      difficulty: CampaignDifficulty;
      seed: number;
      populationLimit?: number;
      fallbackPreset?: '2v1' | '2v2';
    };

/**
 * Fail-closed validation and unified launch-plan builder for the Unranked Game Lobby:
 * - Standard 2-seat opposing match (without a scenario) -> classic 1v1 `MatchSetup`
 * - 3–5 active seats OR loaded scenario -> validated `BattleAccountSpec` honoring
 *   every active seat's exact Civilization and Team, selected Map, Difficulty,
 *   Population Limit, and Seed.
 */
export function buildLobbyLaunchPlan(input: LobbyLaunchInput): LobbyLaunchPlan {
  const active = input.seats.filter(s => s.active).sort((a, b) => a.id - b.id);
  const team1 = active.filter(s => s.team === 1);
  const team2 = active.filter(s => s.team === 2);
  if (team1.length === 0 || team2.length === 0) {
    return { ok: false, error: 'At least one active player is required on both Team 1 and Team 2.' };
  }
  if (input.liveSeats) {
    for (const seat of active) {
      if (input.liveSeats[seat.id]?.modelID?.trim() && !isSupportedLobbyCiv(seat.civ)) {
        return {
          ok: false,
          error: `Seat ${seat.id} is a Live LLM seat and only supports Britons or Inca (got ${seat.civ}).`,
        };
      }
    }
  }

  const scenario = input.selectedScenario && input.selectedScenario.account.map === input.map
    ? input.selectedScenario
    : undefined;

  if (active.length === 2 && !scenario) {
    const s1 = active.find(s => s.id === 1);
    const s2 = active.find(s => s.id === 2);
    if (s1 && s2) {
      const seedChoice = launchSeed(input.explicitSeed);
      return {
        ok: true,
        kind: '1v1',
        map: input.map,
        ...seedChoice,
        civilizations: { 1: s1.civ, 2: s2.civ },
        mode: input.regicide ? 'regicide' : 'random-map',
        populationLimit: input.populationLimit,
        wonderVictory: input.wonderVictory,
      };
    }
  }

  const mapName = input.mapLabel || setupMapCards().find(c => c.id === input.map)?.label || input.map;
  if (!COOP_MAP_IDS.has(input.map)) {
    return {
      ok: false,
      error: `Multi-seat matches (3–5 players) are not supported on ${mapName} yet. Choose Black Forest, Arabia, Senlac Hill, or Windsor — or switch to 1v1.`,
    };
  }
  if (input.regicide) {
    return {
      ok: false,
      error: 'Regicide Mode is only supported in 1v1 matches (team King defeat rules are not established for 3–5 seats). Uncheck Regicide or switch to 1v1.',
    };
  }
  if (input.wonderVictory) {
    return {
      ok: false,
      error: 'Wonder Victory is only supported in 1v1 matches (team countdown rules are not established for 3–5 seats). Uncheck Wonder Victory or switch to 1v1.',
    };
  }

  const resolvedSeed = input.explicitSeed !== undefined
    ? input.explicitSeed
    : (scenario && !input.preferRandomSeed ? scenario.account.defaultSeed : launchSeed().seed);

  const templateSeats = new Map<PlayerId, BattleSeatSpec>();
  if (scenario) {
    for (const side of scenario.account.sides) {
      for (const seat of side.seats) templateSeats.set(seat.id, seat);
    }
  }

  const toBattleSeat = (seat: LobbySeatConfig): BattleSeatSpec => {
    const base = templateSeats.get(seat.id);
    if (!base) return { id: seat.id, civ: seat.civ, startingAge: 0 };
    return {
      id: seat.id,
      civ: seat.civ,
      ...(base.startingAge !== undefined ? { startingAge: base.startingAge } : {}),
      ...(base.resourceDelta ? { resourceDelta: base.resourceDelta } : {}),
      ...(base.startingUnits ? { startingUnits: base.startingUnits } : {}),
    };
  };

  const t1Count = team1.length;
  const t2Count = team2.length;
  const layoutLabel = `${t1Count}v${t2Count} ${scenario ? 'Scenario' : 'Co-Op'}`;
  const baseSide1 = scenario?.account.sides.find(s => s.team === 1);
  const baseSide2 = scenario?.account.sides.find(s => s.team === 2);

  const account: BattleAccountSpec = scenario
    ? {
        ...scenario.account,
        map: input.map,
        defaultSeed: resolvedSeed,
        sides: [
          { team: 1, name: baseSide1?.name ?? 'Team 1', seats: team1.map(toBattleSeat) },
          { team: 2, name: baseSide2?.name ?? 'Team 2', seats: team2.map(toBattleSeat) },
        ],
      }
    : {
        id: `lobby-${input.map}-${t1Count}v${t2Count}`,
        title: `${mapName} (${t1Count}v${t2Count} Co-Op)`,
        year: 1216,
        summary: `Custom ${t1Count}v${t2Count} match on ${mapName}.`,
        map: input.map,
        defaultSeed: resolvedSeed,
        sides: [
          { team: 1, name: 'Allied Coalition', seats: team1.map(toBattleSeat) },
          { team: 2, name: 'Opposing Coalition', seats: team2.map(toBattleSeat) },
        ],
        objectives: [
          {
            id: 'conquest',
            kind: 'primary',
            type: 'conquest',
            title: 'Defeat the Opposing Team',
            description: `Eliminate all ${t2Count} opposing commander${t2Count === 1 ? '' : 's'} to claim team victory.`,
          },
        ],
        briefingBeats: [
          `${t1Count}v${t2Count} Unranked Lobby match on ${mapName} (${mapDimensionsText(input.map, active.length)}).`,
        ],
      };

  const detected = detectQuickTeam(input.seats);
  return {
    ok: true,
    kind: 'army',
    entry: {
      id: scenario?.id ?? account.id,
      scenarioId: scenario?.scenarioId,
      account,
      layoutLabel,
      custom: scenario?.custom,
    },
    difficulty: input.difficulty,
    seed: resolvedSeed,
    populationLimit: input.populationLimit,
    ...(detected === '2v1' || detected === '2v2' ? { fallbackPreset: detected } : {}),
  };
}

function defaultLobbySeats(defaultCiv = 'britons', secondCiv = defaultCiv): LobbySeatConfig[] {
  return [
    { id: 1, active: true, team: 1, civ: defaultCiv },
    { id: 2, active: true, team: 2, civ: secondCiv },
    { id: 3, active: false, team: 2, civ: defaultCiv },
    { id: 4, active: false, team: 2, civ: secondCiv },
    { id: 5, active: false, team: 2, civ: defaultCiv },
  ];
}

export class SetupScreen {
  readonly element: HTMLDialogElement;
  /** A canceled file picker rides the dialog's close-watcher chain and fires
   * `cancel` at this dialog; that is not the user asking it to close. */
  pickerOpen = false;
  private previousFocus?: HTMLElement;
  private setupEnabled = true;
  private sharedSession = false;
  private activeTab: 'settings' | 'scenarios' = 'settings';
  private civChoices: { id: string; label: string }[] = [];
  private seats: LobbySeatConfig[] = defaultLobbySeats();
  private liveSeats: LobbyLiveSeatsMap = {};
  private selectedScenario?: PlayableCampaignEntry;
  private preferRandomSeed = false;
  private difficulty: CampaignDifficulty = 'standard';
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
      <div class="lobby-shell">
        <header class="lobby-header">
          <div class="lobby-header-left">
            <h2 id="lab-title">Unranked Game</h2>
            <span id="lobby-status-badge" class="lobby-status-badge" data-mode="solo">Solo</span>
          </div>
          <div class="lobby-header-right">
            <button type="button" class="lobby-util-btn" data-menu="load-replay">Load Replay…</button>
            <input id="replay-file" type="file" accept=".json" style="display:none">
            <button type="button" class="lobby-close-btn" data-lab-close aria-label="Close" title="Close (Esc / F10)">×</button>
          </div>
        </header>
        <form id="map-setup">
          <div class="setup-columns">
            <section class="setup-panel lobby-players-panel" aria-labelledby="setup-players-title">
              <div class="lobby-panel-head">
                <h3 id="setup-players-title">Players</h3>
                <div class="setup-lobby-panel-meta">
                  <span id="lobby-llm-count" class="setup-lobby-llm-summary" hidden></span>
                  <span id="lobby-active-count" class="lobby-active-count">2 / 5 Active</span>
                </div>
              </div>
              <div class="lobby-roster-head setup-lobby-roster-head" aria-hidden="true">
                <span class="col-ready">Ready</span>
                <span class="col-color">Color</span>
                <span class="col-player">Player / Controller</span>
                <span class="col-civ">Civilization</span>
                <span class="col-team">Team</span>
              </div>
              <input type="hidden" id="match-preset" name="preset" value="1v1">
              <div class="setup-slots" id="setup-slots"></div>
              <div class="lobby-quick-teams" id="lobby-quick-teams" role="group" aria-label="Quick Teams">
                <span class="lobby-quick-label">Quick Teams:</span>
                <button type="button" class="lobby-team-pill" data-quick-team="1v1" aria-pressed="true">1v1</button>
                <button type="button" class="lobby-team-pill" data-quick-team="2v1" aria-pressed="false">2v1</button>
                <button type="button" class="lobby-team-pill" data-quick-team="2v2" aria-pressed="false">2v2</button>
                <button type="button" class="lobby-team-pill" data-quick-team="2v3" aria-pressed="false">2v3</button>
                <button type="button" class="lobby-team-pill" data-quick-team="3v2" aria-pressed="false">3v2</button>
              </div>
            </section>
            <section class="setup-panel lobby-right-panel">
              <div class="lobby-tabs" role="tablist" aria-label="Lobby settings">
                <button type="button" role="tab" id="lobby-tab-btn-settings" class="lobby-tab" data-lobby-tab="settings" aria-selected="true" aria-controls="lobby-tab-settings" data-map-label="gameSettings">Game Settings</button>
                <button type="button" role="tab" id="lobby-tab-btn-scenarios" class="lobby-tab" data-lobby-tab="scenarios" aria-selected="false" aria-controls="lobby-tab-scenarios">Scenarios</button>
              </div>
              <div id="lobby-tab-settings" class="lobby-tabpanel" role="tabpanel" aria-labelledby="lobby-tab-btn-settings">
                <div class="lobby-settings-grid">
                  <div class="lobby-field">
                    <label for="map-choice">Location</label>
                    <select id="map-choice" name="map"></select>
                  </div>
                  <div class="lobby-field">
                    <label for="ai-difficulty">AI Difficulty</label>
                    <select id="ai-difficulty" name="difficulty">
                      <option value="standard">Standard</option>
                      <option value="moderate">Moderate</option>
                      <option value="hard">Hard</option>
                    </select>
                  </div>
                  <div class="lobby-field">
                    <label for="population-limit" data-map-label="populationLimit">Population:</label>
                    <select id="population-limit" name="populationLimit"></select>
                  </div>
                  <div class="lobby-field">
                    <div class="lobby-seed-label-row">
                      <label for="map-seed" data-map-label="mapSeed">Seed</label>
                      <output id="current-map-seed" class="lobby-current-seed"></output>
                    </div>
                    <div class="seed-row">
                      <input id="map-seed" name="seed" type="number" min="1" max="4294967295" step="1" inputmode="numeric" placeholder="Random">
                      <button type="button" id="random-map-seed" data-map-label="randomSeed">Random</button>
                    </div>
                  </div>
                </div>
                <div class="lobby-rules-block">
                  <div class="lobby-rules-heading"><span>Victory &amp; Rules</span></div>
                  <div class="lobby-rules-row">
                    <label class="lobby-check" for="regicide-mode">
                      <input id="regicide-mode" name="regicide" type="checkbox">
                      <span data-map-label="regicideMode">Regicide Mode</span>
                    </label>
                    <label class="lobby-check" for="wonder-victory">
                      <input id="wonder-victory" name="wonderVictory" type="checkbox">
                      <span id="wonder-victory-label">Wonder: 200 Years</span>
                    </label>
                  </div>
                </div>
                <div class="lobby-summary-inset" id="lobby-summary-inset">
                  <div class="lobby-summary-top">
                    <strong id="lobby-summary-headline" class="lobby-summary-headline">Arabia · 120×120 · 1v1 Skirmish</strong>
                    <span id="lobby-team-pill" class="lobby-team-count-pill">Team 1: 1 vs Team 2: 1</span>
                  </div>
                  <p id="map-summary" class="setup-map-summary"></p>
                  <div id="lobby-scenario-banner" class="lobby-scenario-banner" hidden>
                    <div class="lobby-scenario-banner-text">
                      <strong id="lobby-scenario-title"></strong>
                      <span id="lobby-scenario-objective"></span>
                    </div>
                    <button type="button" id="reset-standard-skirmish" class="lobby-reset-skirmish-btn" data-reset-skirmish>Reset to Standard Skirmish</button>
                  </div>
                </div>
              </div>
              <div id="lobby-tab-scenarios" class="lobby-tabpanel" role="tabpanel" aria-labelledby="lobby-tab-btn-scenarios" hidden></div>
            </section>
          </div>
          <div class="lobby-footer">
            <div class="lobby-footer-notices">
              <p id="map-host-note" hidden>Ysgramor starts shared matches.</p>
              <p id="setup-validation-error" class="setup-validation-error" role="alert" hidden></p>
            </div>
            <div class="setup-actions" role="group" aria-label="Setup actions"></div>
          </div>
        </form>
      </div>`;

    const actions = dialog.querySelector<HTMLElement>('.setup-actions');
    if (actions) {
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
    }

    this.wireLobbyControls(dialog, onLaunchCampaign);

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
    dialog.querySelector('[data-lab-close]')?.addEventListener('click', () => {
      this.sound();
      this.close();
    });
    parent.append(dialog);
  }

  private wireLobbyControls(
    dialog: HTMLDialogElement,
    onLaunchCampaign?: (entry: PlayableCampaignEntry, difficulty: CampaignDifficulty) => void,
  ): void {
    const scenariosTab = dialog.querySelector<HTMLElement>('#lobby-tab-scenarios');
    if (onLaunchCampaign && scenariosTab) {
      this.campaignPicker = new CampaignPickerPanel(
        (entry, difficulty) => {
          // Ensure selecting & launching directly from Tab 2 syncs the lobby first.
          if (this.selectedScenario?.id !== entry.id) this.applyScenario(entry);
          this.setDifficulty(difficulty);
          onLaunchCampaign(entry, this.difficulty);
        },
        this.sound,
        {
          onSelect: entry => this.applyScenario(entry),
          onDifficultyChange: difficulty => this.setDifficulty(difficulty),
        },
      );
      scenariosTab.append(this.campaignPicker.element);
    }

    for (const tabBtn of dialog.querySelectorAll<HTMLButtonElement>('[data-lobby-tab]')) {
      tabBtn.addEventListener('click', () => {
        const next = tabBtn.dataset.lobbyTab === 'scenarios' ? 'scenarios' : 'settings';
        if (next === this.activeTab) return;
        this.sound();
        this.setActiveTab(next);
      });
    }

    for (const pill of dialog.querySelectorAll<HTMLButtonElement>('[data-quick-team]')) {
      pill.addEventListener('click', () => {
        if (pill.disabled) return;
        const preset = pill.dataset.quickTeam as LobbyQuickTeamId | undefined;
        if (!preset || !(preset in QUICK_TEAM_LAYOUTS)) return;
        this.sound();
        this.applyQuickTeam(preset);
      });
    }

    dialog.querySelector<HTMLSelectElement>('#ai-difficulty')?.addEventListener('change', event => {
      const value = (event.target as HTMLSelectElement).value as CampaignDifficulty;
      if (value === 'standard' || value === 'moderate' || value === 'hard') {
        this.setDifficulty(value);
      }
    });

    dialog.querySelector<HTMLSelectElement>('#map-choice')?.addEventListener('change', () => {
      const mapChoice = dialog.querySelector<HTMLSelectElement>('#map-choice');
      if (this.selectedScenario && mapChoice && this.selectedScenario.account.map !== mapChoice.value) {
        this.selectedScenario = undefined;
      }
      this.clearValidationError();
      this.refreshSummaryAndControls();
    });

    dialog.querySelector<HTMLInputElement>('#regicide-mode')?.addEventListener('change', () => {
      this.clearValidationError();
      this.refreshSummaryAndControls();
    });

    dialog.querySelector<HTMLInputElement>('#wonder-victory')?.addEventListener('change', () => {
      this.clearValidationError();
      this.refreshSummaryAndControls();
    });

    dialog.querySelector<HTMLInputElement>('#map-seed')?.addEventListener('input', () => {
      this.preferRandomSeed = false;
    });

    dialog.querySelector<HTMLButtonElement>('#random-map-seed')?.addEventListener('click', () => {
      this.preferRandomSeed = true;
    });

    dialog.querySelector<HTMLButtonElement>('[data-reset-skirmish]')?.addEventListener('click', () => {
      if (!this.setupEnabled) return;
      this.sound();
      this.selectedScenario = undefined;
      this.preferRandomSeed = false;
      this.clearValidationError();
      this.refreshSummaryAndControls();
    });
  }

  get shared(): boolean {
    return this.sharedSession;
  }

  /**
   * Update server-authorized Live LLM metadata shown on AI seats (#457).
   * Strictly read-only in the browser; never elevates authorization client-side.
   */
  setLiveSeats(liveSeats?: LobbyLiveSeatsMap): void {
    this.liveSeats = liveSeats ? { ...liveSeats } : {};
    this.renderRosterRows();
    this.refreshSummaryAndControls();
  }

  get authorizedLiveSeats(): LobbyLiveSeatsMap {
    return { ...this.liveSeats };
  }

  setActiveTab(tab: 'settings' | 'scenarios'): void {
    this.activeTab = tab;
    const settingsBtn = this.element.querySelector<HTMLButtonElement>('[data-lobby-tab="settings"]');
    const scenariosBtn = this.element.querySelector<HTMLButtonElement>('[data-lobby-tab="scenarios"]');
    const settingsPanel = this.element.querySelector<HTMLElement>('#lobby-tab-settings');
    const scenariosPanel = this.element.querySelector<HTMLElement>('#lobby-tab-scenarios');
    if (settingsBtn) settingsBtn.setAttribute('aria-selected', String(tab === 'settings'));
    if (scenariosBtn) scenariosBtn.setAttribute('aria-selected', String(tab === 'scenarios'));
    if (settingsPanel) settingsPanel.hidden = tab !== 'settings';
    if (scenariosPanel) scenariosPanel.hidden = tab !== 'scenarios';
  }

  setDifficulty(difficulty: CampaignDifficulty): void {
    this.difficulty = difficulty;
    const select = this.element.querySelector<HTMLSelectElement>('#ai-difficulty');
    if (select && select.value !== difficulty) select.value = difficulty;
    this.campaignPicker?.setDifficulty(difficulty);
  }

  /** Sync map summary, status badge, permissions, and quick-team preset state. */
  syncSelections(mapId: string, preset: MatchPresetId, state: { enabled: boolean; shared: boolean }): void {
    this.setupEnabled = state.enabled;
    this.sharedSession = state.shared;
    this.campaignPicker?.setAvailability(state.enabled, state.shared);
    this.updateStatusBadge();
    if (preset === '2v1' || preset === '2v2') {
      const currentQuick = detectQuickTeam(this.seats);
      if (currentQuick !== preset) this.applyQuickTeam(preset, false);
    }
    const summaryEl = this.element.querySelector<HTMLElement>('#map-summary');
    if (summaryEl) summaryEl.textContent = mapSummaryText(mapId);
    this.clearValidationError();
    this.refreshSummaryAndControls();
  }

  /** Populate all 5 player rows from the active match (or 1v1 fallback) and render `#setup-slots`. */
  configureRoster(options: LobbyRosterOptions): void {
    this.civChoices = [...options.choices];
    this.setupEnabled = options.enabled;
    this.sharedSession = options.shared;
    if (options.liveSeats !== undefined) {
      this.liveSeats = { ...options.liveSeats };
    }
    this.campaignPicker?.setAvailability(options.enabled, options.shared);
    this.updateStatusBadge();

    const defaultCiv = this.civChoices[0]?.id ?? 'britons';
    const altCiv = this.civChoices[1]?.id ?? defaultCiv;
    const validCiv = (civ: string | undefined, fallback: string): string =>
      civ && (this.civChoices.length === 0 || this.civChoices.some(c => c.id === civ)) ? civ : fallback;

    this.seats = PLAYER_IDS.map((id): LobbySeatConfig => {
      const found = options.seats.find(s => s.id === id);
      const fallbackCiv = id === 2 || id === 4 ? altCiv : defaultCiv;
      if (id === 1 || id === 2) {
        return {
          id,
          active: true,
          team: found ? found.team : (id === 1 ? 1 : 2),
          civ: validCiv(found?.civ, fallbackCiv),
        };
      }
      return {
        id,
        active: Boolean(found),
        team: found ? found.team : 2,
        civ: validCiv(found?.civ, fallbackCiv),
      };
    });

    const mapChoice = this.element.querySelector<HTMLSelectElement>('#map-choice');
    if (options.activeScenarioId && this.campaignPicker) {
      const matched = this.campaignPicker.selectEntryById(options.activeScenarioId);
      this.selectedScenario = matched && (!mapChoice?.value || matched.account.map === mapChoice.value)
        ? matched
        : undefined;
    } else {
      this.selectedScenario = undefined;
    }
    if (options.activeDifficulty) this.setDifficulty(options.activeDifficulty);
    this.preferRandomSeed = false;

    this.renderRosterRows();
    this.clearValidationError();
    this.refreshSummaryAndControls();
  }

  /** Apply a scenario from Tab 2 onto the Left Players Table, Map Location, and Summary Inset. */
  applyScenario(entry: PlayableCampaignEntry): void {
    this.selectedScenario = entry;
    this.preferRandomSeed = false;

    const mapChoice = this.element.querySelector<HTMLSelectElement>('#map-choice');
    if (mapChoice && Array.from(mapChoice.options).some(opt => opt.value === entry.account.map)) {
      mapChoice.value = entry.account.map;
    }

    const defaultCiv = this.civChoices[0]?.id ?? 'britons';
    const altCiv = this.civChoices[1]?.id ?? defaultCiv;
    const validCiv = (civ: string | undefined, fallback: string): string =>
      civ && (this.civChoices.length === 0 || this.civChoices.some(c => c.id === civ)) ? civ : fallback;

    const bySeat = new Map<PlayerId, { team: 1 | 2; civ: string }>();
    for (const side of entry.account.sides) {
      for (const seat of side.seats) {
        bySeat.set(seat.id, { team: side.team, civ: seat.civ });
      }
    }

    this.seats = PLAYER_IDS.map((id): LobbySeatConfig => {
      const spec = bySeat.get(id);
      const fallbackCiv = id === 2 || id === 4 ? altCiv : defaultCiv;
      if (id === 1 || id === 2) {
        return {
          id,
          active: true,
          team: spec?.team ?? (id === 1 ? 1 : 2),
          civ: validCiv(spec?.civ, fallbackCiv),
        };
      }
      return {
        id,
        active: Boolean(spec),
        team: spec?.team ?? 2,
        civ: validCiv(spec?.civ, fallbackCiv),
      };
    });

    // Co-op scenarios do not support Regicide or Wonder countdowns; clear stale checks cleanly.
    const regicide = this.element.querySelector<HTMLInputElement>('#regicide-mode');
    if (regicide) regicide.checked = false;
    const wonder = this.element.querySelector<HTMLInputElement>('#wonder-victory');
    if (wonder) wonder.checked = false;

    this.renderRosterRows();
    this.clearValidationError();
    this.refreshSummaryAndControls();
  }

  private applyQuickTeam(preset: LobbyQuickTeamId, clearScenario = true): void {
    const template = QUICK_TEAM_LAYOUTS[preset];
    this.seats = template.map(t => {
      const existing = this.seats.find(s => s.id === t.id);
      const fallbackCiv = this.civChoices[0]?.id ?? 'britons';
      return {
        id: t.id,
        active: t.active,
        team: t.team,
        civ: existing?.civ ?? fallbackCiv,
      };
    });
    if (clearScenario && (preset === '1v1' || this.selectedScenario)) {
      this.selectedScenario = undefined;
    }
    this.renderRosterRows();
    this.clearValidationError();
    this.refreshSummaryAndControls();
  }

  /** Read live DOM seat controls (tolerant of programmatic test `.value = ...` edits). */
  readSeatsFromDom(): LobbySeatConfig[] {
    return this.seats.map(seat => {
      const civEl = this.element.querySelector<HTMLSelectElement>(`#civilization-${seat.id}`);
      const teamEl = this.element.querySelector<HTMLSelectElement>(`#team-${seat.id}`);
      const ctrlEl = seat.id >= 3
        ? this.element.querySelector<HTMLSelectElement>(`#controller-${seat.id}`)
        : null;
      const active = seat.id <= 2 ? true : (ctrlEl ? ctrlEl.value === 'ai' : seat.active);
      const team: 1 | 2 = teamEl && teamEl.value === '1' ? 1 : teamEl && teamEl.value === '2' ? 2 : seat.team;
      const civ = civEl && civEl.value ? civEl.value : seat.civ;
      return { id: seat.id, active, team, civ };
    });
  }

  /** Validate the current form state and produce a unified launch plan (1v1 or army/scenario). */
  prepareLaunch(): LobbyLaunchPlan {
    this.seats = this.readSeatsFromDom();
    const mapEl = this.element.querySelector<HTMLSelectElement>('#map-choice');
    const map = mapEl?.value ?? 'arabia';
    const mapLabel = mapEl?.selectedOptions?.[0]?.textContent?.trim() || undefined;
    const seedEl = this.element.querySelector<HTMLInputElement>('#map-seed');
    const explicitSeed = seedEl && seedEl.value !== '' ? seedEl.valueAsNumber : undefined;
    const regicide = this.element.querySelector<HTMLInputElement>('#regicide-mode')?.checked ?? false;
    const wonderVictory = this.element.querySelector<HTMLInputElement>('#wonder-victory')?.checked ?? false;
    const popEl = this.element.querySelector<HTMLSelectElement>('#population-limit');
    const populationLimit = !popEl || popEl.value === '' ? undefined : Number(popEl.value);
    const diffEl = this.element.querySelector<HTMLSelectElement>('#ai-difficulty');
    const rawDiff = diffEl?.value;
    const difficulty: CampaignDifficulty = rawDiff === 'moderate' || rawDiff === 'hard' ? rawDiff : 'standard';

    const plan = buildLobbyLaunchPlan({
      seats: this.seats,
      map,
      mapLabel,
      explicitSeed,
      preferRandomSeed: this.preferRandomSeed,
      regicide,
      wonderVictory,
      populationLimit,
      difficulty,
      selectedScenario: this.selectedScenario,
      liveSeats: this.liveSeats,
    });
    if (!plan.ok) this.showValidationError(plan.error);
    else this.clearValidationError();
    return plan;
  }

  showValidationError(message: string): void {
    const el = this.element.querySelector<HTMLElement>('#setup-validation-error');
    if (!el) return;
    el.textContent = message;
    el.hidden = false;
  }

  clearValidationError(): void {
    const el = this.element.querySelector<HTMLElement>('#setup-validation-error');
    if (!el) return;
    el.textContent = '';
    el.hidden = true;
  }

  private updateStatusBadge(): void {
    const badge = this.element.querySelector<HTMLElement>('#lobby-status-badge');
    if (!badge) return;
    if (this.sharedSession) {
      badge.dataset.mode = this.setupEnabled ? 'host' : 'guest';
      badge.textContent = this.setupEnabled ? 'Shared Host' : 'Shared Guest · Read-only';
    } else {
      badge.dataset.mode = 'solo';
      badge.textContent = 'Solo';
    }
  }

  private createAiModeBadge(seatId: PlayerId, hidden = false): HTMLElement {
    const info = this.liveSeats[seatId];
    const resolved = formatLobbyAiBadge(info);
    const badge = document.createElement('span');
    badge.className = `lobby-ai-badge lobby-ai-badge-${resolved.kind}`;
    badge.dataset.aiMode = resolved.kind;
    if (resolved.detail) badge.dataset.model = resolved.detail;
    if (info?.strategy) badge.dataset.strategy = info.strategy;
    badge.title = resolved.title;
    badge.hidden = hidden;

    const labelEl = document.createElement('span');
    labelEl.className = 'lobby-ai-badge-label';
    labelEl.textContent = resolved.label;
    badge.append(labelEl);

    if (resolved.detail) {
      const modelEl = document.createElement('span');
      modelEl.className = 'lobby-ai-badge-model';
      modelEl.textContent = resolved.detail;
      badge.append(modelEl);
    }
    return badge;
  }

  private renderRosterRows(): void {
    const slots = this.element.querySelector<HTMLElement>('#setup-slots');
    if (!slots) return;
    slots.replaceChildren();

    const choices = this.civChoices.length > 0
      ? this.civChoices
      : [{ id: 'britons', label: 'Britons' }];

    for (const seat of this.seats) {
      const row = document.createElement('div');
      row.className = 'setup-slot lobby-seat-row setup-lobby-seat-row';
      row.dataset.seat = String(seat.id);
      row.dataset.seatState = seat.active ? 'active' : 'closed';

      // Col 1: Ready indicator
      const readyCell = document.createElement('span');
      readyCell.className = `lobby-ready-cell ${seat.active ? 'is-ready' : 'is-closed'}`;
      readyCell.textContent = seat.active ? '✓' : '—';
      readyCell.title = seat.active ? 'Ready' : 'Closed slot';
      readyCell.setAttribute('aria-label', seat.active ? `Seat ${seat.id} ready` : `Seat ${seat.id} closed`);

      // Col 2: Color badge
      const palette = LOBBY_SEAT_COLORS[seat.id];
      const colorBadge = document.createElement('span');
      colorBadge.className = 'lobby-color-badge';
      colorBadge.textContent = String(seat.id);
      colorBadge.title = `Player ${seat.id} (${palette.name})`;
      colorBadge.style.backgroundColor = palette.bg;
      colorBadge.style.color = palette.fg;

      // Col 3: Player identity or AI/Closed selector + honest Built-in AI / Live LLM badge
      const playerCell = document.createElement('div');
      playerCell.className = 'lobby-player-cell';
      if (seat.id === 1 || seat.id === 2) {
        const nameEl = document.createElement('span');
        nameEl.className = 'lobby-player-name';
        nameEl.textContent = seat.id === 1 ? 'Ysgramor' : 'Artemis';
        const liveSeat = this.liveSeats[seat.id];
        if (liveSeat?.modelID?.trim()) {
          playerCell.append(nameEl, this.createAiModeBadge(seat.id, false));
        } else if (seat.id === 1) {
          const rolePill = document.createElement('span');
          rolePill.className = 'lobby-role-pill lobby-role-host';
          rolePill.textContent = 'Host';
          playerCell.append(nameEl, rolePill);
        } else if (this.sharedSession) {
          const rolePill = document.createElement('span');
          rolePill.className = 'lobby-role-pill lobby-role-human';
          rolePill.textContent = 'Human';
          playerCell.append(nameEl, rolePill);
        } else {
          playerCell.append(nameEl, this.createAiModeBadge(seat.id, false));
        }
      } else {
        playerCell.className = 'lobby-player-cell setup-lobby-ai-cell';
        const ctrlSelect = document.createElement('select');
        ctrlSelect.id = `controller-${seat.id}`;
        ctrlSelect.className = 'lobby-select lobby-controller-select';
        ctrlSelect.setAttribute('aria-label', `Seat ${seat.id} controller`);
        ctrlSelect.append(new Option('AI', 'ai'), new Option('Closed', 'closed'));
        ctrlSelect.value = seat.active ? 'ai' : 'closed';
        ctrlSelect.disabled = !this.setupEnabled;
        const aiBadge = this.createAiModeBadge(seat.id, !seat.active);
        ctrlSelect.addEventListener('change', () => {
          seat.active = ctrlSelect.value === 'ai';
          this.sound();
          this.syncRowVisualState(row, seat, readyCell, civSelect, teamSelect, aiBadge);
          this.clearValidationError();
          this.refreshSummaryAndControls();
        });
        playerCell.append(ctrlSelect, aiBadge);
      }

      // Col 4: Civilization dropdown
      const isLiveLlmSeat = Boolean(this.liveSeats[seat.id]?.modelID?.trim());
      const seatChoices = lobbyCivChoicesForSeat(choices, isLiveLlmSeat);
      const civSelect = document.createElement('select');
      civSelect.id = `civilization-${seat.id}`;
      civSelect.className = 'lobby-select lobby-civ-select';
      civSelect.setAttribute('aria-label', `Seat ${seat.id} civilization`);
      if (isLiveLlmSeat) {
        civSelect.dataset.liveRestricted = 'true';
        civSelect.title = 'Live LLM seats support Britons and Inca.';
      }
      for (const choice of seatChoices) {
        const opt = new Option(choice.label, choice.id);
        if (choice.deferred) opt.dataset.deferred = 'true';
        civSelect.append(opt);
      }
      civSelect.value = seatChoices.some(c => c.id === seat.civ) ? seat.civ : seatChoices[0].id;
      seat.civ = civSelect.value;
      civSelect.disabled = !this.setupEnabled || !seat.active;
      civSelect.addEventListener('change', () => {
        seat.civ = civSelect.value;
        this.clearValidationError();
      });

      // Col 5: Team dropdown (1 / 2)
      const teamSelect = document.createElement('select');
      teamSelect.id = `team-${seat.id}`;
      teamSelect.className = 'lobby-select lobby-team-select';
      teamSelect.setAttribute('aria-label', `Seat ${seat.id} team`);
      teamSelect.append(new Option('1', '1'), new Option('2', '2'));
      teamSelect.value = String(seat.team);
      teamSelect.disabled = !this.setupEnabled || !seat.active;
      teamSelect.addEventListener('change', () => {
        seat.team = teamSelect.value === '1' ? 1 : 2;
        this.sound();
        this.clearValidationError();
        this.refreshSummaryAndControls();
      });

      row.append(readyCell, colorBadge, playerCell, civSelect, teamSelect);
      slots.append(row);
    }
  }

  private syncRowVisualState(
    row: HTMLElement,
    seat: LobbySeatConfig,
    readyCell: HTMLElement,
    civSelect: HTMLSelectElement,
    teamSelect: HTMLSelectElement,
    aiBadge?: HTMLElement,
  ): void {
    row.dataset.seatState = seat.active ? 'active' : 'closed';
    readyCell.className = `lobby-ready-cell ${seat.active ? 'is-ready' : 'is-closed'}`;
    readyCell.textContent = seat.active ? '✓' : '—';
    readyCell.title = seat.active ? 'Ready' : 'Closed slot';
    civSelect.disabled = !this.setupEnabled || !seat.active;
    teamSelect.disabled = !this.setupEnabled || !seat.active;
    if (aiBadge) aiBadge.hidden = !seat.active;
  }

  private refreshSummaryAndControls(): void {
    const activeSeats = this.seats.filter(s => s.active);
    const t1 = activeSeats.filter(s => s.team === 1).length;
    const t2 = activeSeats.filter(s => s.team === 2).length;
    const quick = detectQuickTeam(this.seats);

    // Sync hidden #match-preset for backward compatibility.
    const presetInput = this.element.querySelector<HTMLInputElement>('#match-preset');
    if (presetInput) {
      presetInput.value = quick === '2v1' || quick === '2v2' ? quick : '1v1';
    }

    // Sync Quick Teams pill buttons.
    for (const pill of this.element.querySelectorAll<HTMLButtonElement>('[data-quick-team]')) {
      pill.setAttribute('aria-pressed', String(pill.dataset.quickTeam === quick));
      pill.disabled = !this.setupEnabled;
    }

    // Active count + authorized Live LLM count readout in Players header.
    const activeCountEl = this.element.querySelector<HTMLElement>('#lobby-active-count');
    if (activeCountEl) {
      activeCountEl.textContent = `${activeSeats.length} / ${PLAYER_IDS.length} Active`;
    }
    const llmCountEl = this.element.querySelector<HTMLElement>('#lobby-llm-count');
    if (llmCountEl) {
      const llmActive = activeSeats.filter(s => Boolean(this.liveSeats[s.id]?.modelID?.trim())).length;
      if (llmActive > 0) {
        llmCountEl.hidden = false;
        llmCountEl.textContent = `${llmActive} Live LLM`;
        llmCountEl.title = 'Server-authorized Live LLM commanders active in this lobby.';
      } else {
        llmCountEl.hidden = true;
        llmCountEl.textContent = '';
      }
    }

    // Map & Format readout + summary inset.
    const mapSelect = this.element.querySelector<HTMLSelectElement>('#map-choice');
    const mapId = mapSelect?.value || 'arabia';
    const mapLabel = mapSelect?.selectedOptions?.[0]?.textContent?.trim()
      || setupMapCards().find(c => c.id === mapId)?.label
      || mapId;
    const dims = mapDimensionsText(mapId, activeSeats.length);
    const formatText = this.selectedScenario
      ? `${t1}v${t2} Scenario`
      : activeSeats.length === 2 && t1 === 1 && t2 === 1
      ? '1v1 Skirmish'
      : `${t1}v${t2} Co-Op`;

    const headlineEl = this.element.querySelector<HTMLElement>('#lobby-summary-headline');
    if (headlineEl) headlineEl.textContent = `${mapLabel} · ${dims} · ${formatText}`;

    const teamPillEl = this.element.querySelector<HTMLElement>('#lobby-team-pill');
    if (teamPillEl) {
      teamPillEl.textContent = `Team 1: ${t1} vs Team 2: ${t2}`;
      teamPillEl.classList.toggle('is-invalid', t1 === 0 || t2 === 0);
    }

    const summaryEl = this.element.querySelector<HTMLElement>('#map-summary');
    if (summaryEl) summaryEl.textContent = mapSummaryText(mapId);

    const scenarioBanner = this.element.querySelector<HTMLElement>('#lobby-scenario-banner');
    const scenarioTitle = this.element.querySelector<HTMLElement>('#lobby-scenario-title');
    const scenarioObj = this.element.querySelector<HTMLElement>('#lobby-scenario-objective');
    const resetBtn = this.element.querySelector<HTMLButtonElement>('[data-reset-skirmish]');
    if (scenarioBanner) {
      if (this.selectedScenario) {
        scenarioBanner.hidden = false;
        const primary = this.selectedScenario.account.objectives.find(o => o.kind === 'primary')
          ?? this.selectedScenario.account.objectives[0];
        if (scenarioTitle) scenarioTitle.textContent = this.selectedScenario.account.title;
        if (scenarioObj) scenarioObj.textContent = primary ? `Primary: ${primary.title}` : '';
        if (resetBtn) resetBtn.disabled = !this.setupEnabled;
      } else {
        scenarioBanner.hidden = true;
      }
    }

    // Re-enforce disabled state on closed seat civ/team selects so configureMapMenu's
    // host-enable pass never unlocks a closed slot.
    for (const seat of this.seats) {
      if (seat.id < 3) continue;
      const civEl = this.element.querySelector<HTMLSelectElement>(`#civilization-${seat.id}`);
      const teamEl = this.element.querySelector<HTMLSelectElement>(`#team-${seat.id}`);
      if (civEl) civEl.disabled = !this.setupEnabled || !seat.active;
      if (teamEl) teamEl.disabled = !this.setupEnabled || !seat.active;
    }

    // Seed placeholder reflects scenario default seed when one is loaded.
    const seedInput = this.element.querySelector<HTMLInputElement>('#map-seed');
    if (seedInput && this.setupEnabled) {
      seedInput.placeholder = this.selectedScenario && !this.preferRandomSeed
        ? `Default (${this.selectedScenario.account.defaultSeed})`
        : 'Random';
    }
  }

  open(): void {
    this.setActiveTab('settings');
    this.clearValidationError();
    if (!this.element.open) {
      const active = document.activeElement as HTMLElement | null;
      this.previousFocus = active && active !== document.body ? active : undefined;
      this.element.showModal();
    }
    this.element.querySelector<HTMLButtonElement>('[data-lab-close]')?.focus();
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
