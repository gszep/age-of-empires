/**
 * AoE2DE WEST in-game HUD recreated from the imported widgetui geometry:
 * resource strip top-left, menu controls top-right, command grid bottom-left,
 * selection panel bottom-centre, minimap panel bottom-right. Falls back to an
 * open skin when imported assets are absent.
 */
import { garrisonCount } from '../sim/garrison';
import { rulesForPlayer } from '../sim/civilizations';
import { isBuilding, isUnit, type AttackValue } from '../sim/data';
import { isCarcass } from '../sim/game';
import { buildingRulesForEntity, unitRulesForEntity } from '../sim/rules';
import { materialUrl, iconUrl, ownedIconUrl, type ImportedHotkey, type PlayerColors, type UiAssets } from './assets';
import { placeCommands } from './command-grid';
import { CommandTooltip, formatCommandAriaLabel, type CommandHelp, type CommandHelpStatKind } from './command-help';
import { formatGlobalQueueTitle } from './global-queue';
import { widgetBox, type WidgetBox } from './layout';
import { findWidget, installUiColors, placeFeedback } from './feedback';
import { animateEmbers, buttonText, placeEndScreen, slices } from './native-feedback';
import { SetupScreen, type LobbyRosterOptions } from './setup-screen';
import { Minimap, SEAT_DOT_COLORS, type MinimapColorMode, type MinimapFilter } from './minimap';
import {
  MINIMAP_COLOR_LABELS,
  MINIMAP_COLOR_MATERIALS,
  MINIMAP_FILTER_LABELS,
  MINIMAP_FILTER_MATERIALS,
  cycleMinimapColorMode,
  cycleMinimapFilter,
  formatMinimapColorTitle,
  formatMinimapFilterTitle,
} from './minimap-modes';
import { wireMinimapPointer } from './map-input';
import { DiplomacyDialog, scoreTeamTotals, type TributeDraft } from './diplomacy';
import { TechTreeDialog } from './techtree';
import './techtree.css';
import './objectives.css';
import { ObjectivesBriefingDialog } from './objectives-dialog';
import { AiMindDrawer } from './ai-mind';
import { selectionMemberTooltip, type SelectionMemberModifiers } from './eco-counters';
import { renderPostGameSummary, type PostGameSummary } from './post-game';
import { OptionsDialog } from './options';
import type { Preferences } from './preferences';
import { POPULATION_LIMITS } from '../sim/population';
import { WONDER_YEARS } from '../sim/wonder';
import { AGE_SDF_TREATMENT, COUNTER_SDF_TREATMENT, SDFLabels, type SDFTreatment, type Tint } from './sdf-text';
import { carryStatForSelection } from './carry-display';
import { WonderPanel } from './wonder';
import { attachControlGroupBadge } from './control-groups';
import { formatMatchClockDisplay, formatPauseBanner, type MatchClockSnapshot } from './match-clock';
import { formatAttackStatTitle } from './unit-bonuses';
import { renderEventFeed, type MilestoneEvent } from './event-feed';
import { HotkeyGuideDialog } from './hotkey-guide';
import { EcoHealthTracker } from './eco-health';
import { activeAgeAdvance, AGE_BANNER_POINT_SIZE, fittedAgeBannerPointSize, formatAgeBannerText, formatAgeBannerTooltip } from './age-indicator';
import { formatQueueCancelTooltip } from './queue-progress';
import { resourceSlotTooltips } from './eco-tooltips';
import { describeIdleHudBanners } from './idle-banners';
import { ChatOverlay, type ChatDraft } from './chat';
import type { GameState, PlayerId, Point, ReadonlyGameState, ResourceKind } from '../sim/types';
import { seatValue, occupiedSeats, armySeat } from '../sim/army-teams';
import { calculateScore } from '../sim/score';
import type { MarketPriceBadge } from './market-panel';
import type { MatchOutcome } from './cues';
import { parseSpectatorPerspective, type SpectatorHeaderModel, type SpectatorPerspective } from './spectator';

/**
 * What the resource panel shows beside the stockpiles: who is gathering what,
 * how many stand idle, and the age -- its name, its shield, and how far the
 * next one has come.
 */
export interface ResourceStatus {
  workers: Record<'wood' | 'food' | 'gold' | 'stone', number>;
  /** How many villagers there are, the number under the population icon. */
  villagers: number;
  idle: number;
  ageName: string;
  /** The material of the age's shield, `ButtonsShield<Age>-AgeNormal`. */
  ageShield: string;
  /** 0..1 of the way to the next age, 0 when none is being researched. */
  ageProgress: number;
}

/** One line of the score panel. */
export interface ScoreRow {
  number: PlayerId;
  name: string;
  /** The player's colour as CSS, for the badge. */
  color: string;
  /** The tint the reference writes the name in, from `UIColors.json`. */
  textColor: string;
  /** Material of the civilisation's small icon, when imported. */
  civIcon?: string;
  /** Human-readable civilisation name for team/co-op scoreboards (e.g. "Britons", "Incas"). */
  civilization?: string;
  /** 0 Dark .. 3 Imperial. */
  age: number;
  score?: number;
  /** The seat's team in an army match (#374); absent in legacy matches. */
  team?: number;
  /** The seat has been eliminated; its line stays up, dimmed (#374). */
  defeated?: boolean;
  /** The seat is the viewer's own (#374). */
  own?: boolean;
  /** Optional fog-safe hover tooltip (`Military · Economy · Tech · Society` for own/allies, public total for enemies). */
  scoreTooltip?: string;
  /** True when the seat belongs to the viewer's allied team in an army match. */
  allied?: boolean;
}

/** One pass over occupied seats for the score panel, diplomacy and notices.
 * Presentation may supply names and colours, never a score or team. */
export function matchScoreRows(
  state: ReadonlyGameState, viewer: PlayerId,
  present?: (seat: PlayerId) => Partial<Pick<ScoreRow, 'name' | 'color' | 'textColor' | 'civIcon' | 'civilization'>>,
): ScoreRow[] {
  const viewerTeam = armySeat(state, viewer)?.team;
  return occupiedSeats(state).map(seat => {
    const roster = armySeat(state, seat);
    const civ = roster ? rulesForPlayer(state as GameState, seat).civilization : undefined;
    return {
      number: seat,
      name: `Player ${seat}`,
      color: SEAT_DOT_COLORS[seat],
      textColor: '#ffffff',
      ...(roster && civ ? { civilization: civ.displayName ?? civ.name } : {}),
      ...present?.(seat),
      age: seatValue(state.players, seat).age,
      score: calculateScore(state, seat).total,
      ...(roster && {
        team: roster.team,
        defeated: !!roster.defeated,
        own: seat === viewer,
        allied: seat === viewer || (viewerTeam !== undefined && roster.team === viewerTeam),
      }),
    };
  });
}

/** One seat of a public roster, e.g. the private lobby launch (#380). No
 * hidden state: absence of a score means "not reported", never zero. */
export interface PublicSeatRowInput {
  id: number;
  team: number;
  score?: number;
  defeated?: boolean;
}

/**
 * The #374 score panel's row shape built only from public data: the launch
 * roster and the scores this observer's own observation reports. Age is not
 * part of the public lobby view, so it stays 0 and a viewer must not draw an
 * age icon from it; seat, team, own, score and defeated are public.
 */
export function publicScoreRows(
  seats: readonly PublicSeatRowInput[], viewer: number,
  present?: (seat: PlayerId) => Partial<Pick<ScoreRow, 'name' | 'color' | 'textColor' | 'civIcon'>>,
): ScoreRow[] {
  return seats.map(seat => ({
    number: seat.id as PlayerId,
    name: `Player ${seat.id}`,
    color: SEAT_DOT_COLORS[seat.id as PlayerId] ?? '#ffffff',
    textColor: '#ffffff',
    ...present?.(seat.id as PlayerId),
    age: 0,
    ...(seat.score !== undefined ? { score: seat.score } : {}),
    team: seat.team,
    ...(seat.defeated !== undefined ? { defeated: seat.defeated } : {}),
    own: seat.id === viewer,
  }));
}

export interface CommandButton {
  id: string;
  label: string;
  /** Its cell in the grid, 1-15 across then down, where the DAT states one. */
  slot?: number;
  /** The reference's tooltip for it, already plain text, shown under the label. */
  help?: string;
  /** Structured in-game hover help rendered above the command panel (#392). */
  tooltip?: CommandHelp;
  /** Optional status marker for disabled next-age / research states. */
  statusKind?: 'locked' | 'researching' | 'queued';
  hotkey?: string;
  binding?: ImportedHotkey;
  icon?: string; // css background url
  /** Optional numeric badge drawn on the button (e.g. Mill pre-paid farm reseed queue #345). */
  count?: number;
  /** Live Buy/Sell gold price badge rendered on Market trade buttons. */
  marketBadge?: MarketPriceBadge;
  enabled: boolean;
  active?: boolean;
  /** Pure-DOM active indicator badge for ringing Town Bell on a selected TC. */
  bellActive?: boolean;
  /** Optional pure-DOM status pill (e.g. `ARMED` on Repair or `CONFIRM` on Delete). */
  guardBadge?: string;
}

export interface SelectionInfo {
  name: string;
  icon?: string;
  /** Optional control-group number (`1`..`9`) rendered as a badge on the portrait. */
  controlGroup?: number;
  /** Top-right owner and civilization label (`PlayerName (Civilization)`), in player colour (#416). */
  ownerLabel?: string;
  ownerColor?: string;
  /** Left off for something with no health to show: a carcass is read by the
   * food left on it, and the DAT gives its corpse unit no hit points at all. */
  hp?: number;
  maxHp?: number;
  hpColor?: string;
  details: string[];
  /**
   * The stat row the reference draws beside the portrait (`ObjectStats`):
   * each is one of the `staticons/` textures and a value. The DAT's own
   * `displayed_attack`/`_melee_armour`/`_pierce_armour`/`_range` are the
   * class-4 attack (else class-3), armour classes 4 and 3, and the range,
   * which is what these carry -- read through research, so an upgrade shows.
   */
  stats?: { icon: string; value: string; title: string }[];
  progress?: { label: string; name?: string; fraction: number };
  trainingQueue?: {
    buildingId: number; cancelLabel: string; entries: { kind: string; name: string; icon?: string }[];
    /** Active technology followed by FIFO waiting entries; indices are cancellation targets. */
    research?: { name: string; icon?: string; cancelLabel: string }[];
    /** Which kind (`'train'` or `'research'`) currently sits at the active head (#456). */
    activeKind?: 'train' | 'research';
    /** Shared FIFO production order across units and technologies when mixed (#456). */
    order?: ('train' | 'research')[];
    /** Pre-paid Mill / Settlement farm reseed queue count (#345); clicking subtracts and refunds. */
    reseed?: { count: number; name: string; icon?: string; cancelLabel: string };
  };
  /**
   * One entry per selected entity, when more than one is. AoE2 shows the
   * group as a grid of portraits rather than the first of them, and each is
   * clickable to single out that unit (issue #6).
   */
  members?: { id: number; name: string; icon?: string; hp: number; maxHp: number; hpColor?: string; controlGroup?: number }[];
  /**
   * Full selected count rendered as the AoE2:DE badge on the first multi-selection
   * portrait (#448). Defaults to `members.length`; callers that cap displayed
   * portraits can supply the uncapped selection total here.
   */
  totalCount?: number;
  /**
   * Garrisoned passengers inside a single selected owned building or carrier
   * (Town Center, Castle, Tower, Ram, Transport): each renders an icon + HP bar
   * and clicks to ungarrison that individual unit (AoE2:DE standard).
   */
  garrison?: {
    buildingId: number;
    ungarrisonLabel: string;
    units: { id: number; kind: string; name: string; icon?: string; hp: number; maxHp: number; hpColor?: string }[];
  };
}

export interface HudCallbacks {
  onWonderFocus?(id: number): void;
  onOptions?(): void;
  /** Toggle live FPS & frame-budget telemetry overlay from Options (#459). */
  onShowFps?(show: boolean): void;
  /** A chat line was composed and Enter'd (#318); delivery is the caller's. */
  onChatSend?(draft: ChatDraft): void;
  onPreferences?(preferences: Preferences): void;
  /** A grid button was pressed; `shift` is the reference's batch modifier. */
  onCommand(id: string, shift?: boolean): void;
  /** Right-click on a command button (e.g. refunding queued farms at a Mill #345). */
  onCancelCommand?(id: string, shift?: boolean): void;
  onTribute?(draft: TributeDraft, recipient: PlayerId): { ok: boolean; reason?: string };
  /** A portrait in the group grid was clicked: select that one entity. */
  onSelectMember(id: number, modifiers?: SelectionMemberModifiers): void;
  /** A tile in the global production queue was double-clicked: select and focus camera. */
  onFocusProducer?(id: number): void;
  /** A tile in the global production queue was right-clicked: cancel latest queued item of that kind. */
  onCancelGlobalProduction?(producerId: number, kind?: string): void;
  onCancelTraining(buildingId: number, index: number): void;
  onCancelResearch?(buildingId: number, index: number): void;
  onCancelReseed?(buildingId: number, shift?: boolean): void;
  onMinimapNavigate(point: Point): void;
  /** The flare button, then one click on the minimap: signal that spot
   * (canvas point). The consumer disarms the flare only when the spot is on
   * the map — the same guard as movement; an off-board click keeps it armed.
   * A click on the map itself drops the same flare without this callback
   * (#389). */
  onFlare(point: Point): void;
  /** The flare button's armed state changed. Arming it is the newest armed
   * intent: main clears its own armed command modes, so only one intent is
   * ever armed (#391 review). */
  onFlareArmed(armed: boolean): void;
  /** A right press on the minimap: order the selected owned units to that
   * ground spot (canvas point), Shift queueing like a press on the map
   * (#391). Never navigates, drags or opens a context menu. */
  onMinimapOrder(point: Point, queue: boolean): void;
  onSelectIdleVillager(): void;
  /** A garrisoned passenger portrait was clicked: eject that single unit. */
  onUngarrisonUnit?(buildingId: number, unitId: number): void;
  /** Return true when a second Delete press inside #confirm-dialog is within the 2.5s guard window. */
  onConfirmDeleteKey?(shiftKey: boolean): boolean;
  onMenu(action: 'resume' | 'restart' | 'pause' | 'quit' | 'resign'): void;
  /** Clicking the pause banner's Resume control resumes a paused match. */
  onResumePause?(): void;
  /** Export the current match recording as a downloadable `.json` replay. */
  onExportReplay?(): void;
  onReplayFile(record: unknown): void;
  onSound(alias: string): void;
  onStartMatch(setup: import('../match-setup').MatchSetup): boolean;
  onSpectatorPerspective?(perspective: SpectatorPerspective): void;
  onLaunchCampaign?(
    entry: import('./campaign-picker').PlayableCampaignEntry,
    difficulty: import('../sim/historical-scenarios').CampaignDifficulty,
    options?: { seed?: number; populationLimit?: number },
  ): boolean;
}

function escapeSelectionHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Format an entity's hit points for the selection panel (`2400/2400`, `#415`, `#416`).
 * Rounds `maxHp` to an integer so floating-point multiplier tails (such as
 * `1750.0004999999999`) never leak into the HUD or let `Math.ceil(hp)` exceed `maxHp`.
 */
export function formatSelectionHp(hp: number, maxHp: number): string {
  const roundedMax = Math.max(0, Math.round(maxHp));
  const clampedHp = Math.max(0, Math.min(roundedMax, Math.ceil(hp)));
  return `${clampedHp}/${roundedMax}`;
}

/**
 * Format the reference's top-right `ObjectOwnerNameCulture` label (`#416`),
 * e.g. `Player 1 (Britons)`. Returns `undefined` for Gaia / unowned objects.
 */
export function formatOwnerCultureLabel(
  ownerName: string | undefined, civilizationName: string | undefined,
): string | undefined {
  const owner = ownerName?.trim();
  if (!owner) return undefined;
  const civ = civilizationName?.trim();
  return civ ? `${owner} (${civ})` : owner;
}

/**
 * The stat rows beside the selection portrait (`ObjectStats`): garrison/transport
 * occupancy (`0/15`, `#416`) for completed owned carriers and garrisonable
 * buildings, followed by attack, melee/pierce armour, range, and carried load.
 */
export function selectionStatsForEntity(
  state: GameState, entity: GameState['entities'][number], viewer: PlayerId,
): SelectionInfo['stats'] {
  if (entity.kind === 'resource' || isCarcass(entity)) return undefined;
  const icons = 'textures/ingame/staticons/';
  const stats: NonNullable<SelectionInfo['stats']> = [];
  // Scorpions retain a zero melee attack for rams' negative melee armour;
  // their displayed attack and icon are nevertheless the pierce attack.
  const attacksOf = (attacks: AttackValue[]) =>
    attacks.find(a => a.class === 4 && a.amount > 0) ?? attacks.find(a => a.class === 3);
  const armourOf = (armors: AttackValue[], cls: number) =>
    armors.find(a => a.class === cls)?.amount ?? 0;
  if (isUnit(entity.kind)) {
    const unit = unitRulesForEntity(state, entity);
    if (entity.owner === viewer) {
      const capacity = unit.transportCapacity ?? unit.infantryCapacity;
      if (capacity && capacity > 0) {
        const icon = unit.transportCapacity ? 'transport' : 'garrison';
        stats.push({ icon: `${icons}${icon}.png`, value: `${garrisonCount(entity)}/${capacity}`, title: 'Garrison' });
      }
    }
    const attacks = entity.unpacked && unit.unpacked ? unit.unpacked.attacks : unit.attacks;
    const attack = attacksOf(attacks);
    if (attack && attack.amount > 0) {
      stats.push({
        icon: `${icons}${attack.class === 3 ? 'pierceAttack' : 'damage'}.png`,
        value: String(attack.amount),
        title: formatAttackStatTitle(attacks),
      });
    }
    stats.push({ icon: `${icons}armor.png`, value: `${armourOf(unit.armors, 4)}/${armourOf(unit.armors, 3)}`, title: 'Armor (melee/pierce)' });
    const range = entity.unpacked && unit.unpacked ? unit.unpacked.range : unit.range;
    if (range) stats.push({ icon: `${icons}range.png`, value: String(range), title: 'Range' });
    const carryStat = carryStatForSelection(state, entity, viewer);
    if (carryStat) stats.push(carryStat);
  } else if (isBuilding(entity.kind)) {
    const building = buildingRulesForEntity(state, entity);
    const used = garrisonCount(entity);
    const capacity = entity.owner === viewer && entity.buildProgress === undefined
      && ((building.garrison?.types ?? 0) > 0 || used > 0)
      ? building.garrison?.capacity
      : undefined;
    if (capacity && capacity > 0) {
      stats.push({ icon: `${icons}garrison.png`, value: `${used}/${capacity}`, title: 'Garrison' });
    }
    if (building.attack) {
      const attack = attacksOf(building.attack.attacks);
      if (attack?.amount) stats.push({ icon: `${icons}pierceAttack.png`, value: String(attack.amount), title: 'Attack' });
    }
    stats.push({ icon: `${icons}armor.png`, value: `${armourOf(building.armors, 4)}/${armourOf(building.armors, 3)}`, title: 'Armor (melee/pierce)' });
    if (building.attack) stats.push({ icon: `${icons}range.png`, value: String(building.attack.range), title: 'Range' });
  }
  return stats;
}

const REFERENCE_WIDTH = 3840;

/** The greying is stated as ours, never as native runtime behaviour (#349). */
const MENU_POLICY = (reason: string): string =>
  `Unavailable in this build (${reason}); greyed by our product policy — native runtime visibility is unverified.`;

/** Teardown is not a player response and must never dispatch a command. */
export type ConfirmationResult = 'yes' | 'no' | 'aborted';

export interface ProductionItem {
  producer: number; name: string; icon?: string; fraction: number; blocked: boolean; pending?: boolean; count?: number;
  /** Optional stable grouping key for condensing pending queue entries (#411). */
  kind?: string;
}

/**
 * #374: the setup menu's two-seat civilization selection. An army roster
 * deals its own sparse seats, so it selects nothing rather than reading or
 * inventing seats 1 and 2; a legacy match reads its two dealt seats.
 */
export function civilizationSelection(state: {
  armies?: unknown;
  players: { 1?: { civilization: string }; 2?: { civilization: string } };
}): { 1: string; 2: string } | undefined {
  if (state.armies) return undefined;
  return { 1: state.players[1]!.civilization, 2: state.players[2]!.civilization };
}

/** One queue row of placed production portraits, in reference px: the DE
 * capture `setTrainingQueue` places from measures 36 px portraits on this
 * 70 px pitch. */
const QUEUE_ROW_REFERENCE_PITCH = 70;

/** Inline style for one placed box, in reference px scaled by `--ui-scale`. */
function placedBoxStyle(box: WidgetBox): string {
  const scaled = (value: number): string => `calc(${value}px * var(--ui-scale))`;
  return `left:${scaled(box.left)};top:${scaled(box.top)};`
    + (box.width ? `width:${scaled(box.width)};` : '') + (box.height ? `height:${scaled(box.height)};` : '');
}

/**
 * The placed detail line's own row while a training or research progress is
 * showing (#437). The reference parks extra status detail in
 * `ObjectOwnerStance`, whose band `StatusLabel`'s `Creating %` /
 * `Researching %` text also occupies — a long right-aligned line there (the
 * Market's live `Buy/Sell: ...` rates) runs straight across it. With a live
 * progress the line takes the row below the Progress bar and the first
 * queue row instead, left-aligned at the Progress bar's own left edge.
 *
 * The row's right edge stops at `ObjectOwnerNameCulture`'s right margin —
 * where the reference's own owner line ends and the parchment's writing
 * area ends with it — never at the Clipped edge, which runs on across the
 * panel art's dark border bezel: a line right-aligned to that edge leaves
 * the parchment and its tail (`169/91`) becomes unreadable (#437 1280x720
 * QA). Without owner geometry the Clipped edge stays the only bound the
 * data gives; degenerate owner boxes fall back to it too. No widget
 * geometry at all means the caller keeps the reference's stance placement.
 */
export function detailBoxBelowProgress(
  clip: WidgetBox | undefined, progress: WidgetBox | undefined,
  owner: WidgetBox | undefined,
): WidgetBox | undefined {
  if (!clip || !progress) return undefined;
  const clipRight = clip.left + clip.width;
  const ownerRight = owner && owner.left + owner.width > progress.left
    ? Math.min(owner.left + owner.width, clipRight)
    : clipRight;
  return {
    left: progress.left,
    top: progress.top + progress.height + 4 + QUEUE_ROW_REFERENCE_PITCH + 2,
    width: ownerRight - progress.left,
    height: 40,
  };
}

/**
 * Placed bounds for the multi-selection portrait grid inside `#selection-panel`
 * (`BackgroundRight`, #448). Anchors at `ObjectImage`'s top-left, stops
 * horizontally at `ObjectOwnerNameCulture`'s right margin (where the parchment
 * ends, matching `#437`'s `detailBoxBelowProgress` — never at `Clipped`'s right
 * edge, which runs across the iron/stone bezel), and stops vertically above the
 * bottom panel bezel (`panelHeight - 40` = 373 reference px, clearing both
 * Britons `WEST` 377 and Inca `ANDE` 375 bezels rather than `Clipped`'s 470).
 */
export function multiSelectionGridBox(
  clip: WidgetBox | undefined,
  image: WidgetBox | undefined,
  owner: WidgetBox | undefined,
  panelHeight = 413,
): WidgetBox | undefined {
  if (!clip || !image) return undefined;
  const clipRight = clip.left + clip.width - 10;
  const right = owner && owner.left + owner.width > image.left
    ? Math.min(owner.left + owner.width, clipRight)
    : clipRight;
  const clipBottom = clip.top + clip.height - 10;
  const bottom = panelHeight > image.top + 40
    ? Math.min(clipBottom, panelHeight - 40)
    : clipBottom;
  if (right <= image.left || bottom <= image.top) return undefined;
  return {
    left: image.left,
    top: image.top,
    width: right - image.left,
    height: bottom - image.top,
  };
}

export class Hud {
  wonders: WonderPanel;
  /** The in-game chat surface (#318): the translucent feed and Enter's box. */
  chat: ChatOverlay;
  private civilizationName = 'Britons';
  root: HTMLElement;
  minimap: Minimap;
  diplomacy: DiplomacyDialog;
  techtree: TechTreeDialog;
  objectives: ObjectivesBriefingDialog;
  options: OptionsDialog;
  aiMind: AiMindDrawer;
  hotkeyGuide: HotkeyGuideDialog;
  private palette = 'default';
  private commandGrid!: HTMLElement;
  private commandTooltip!: CommandTooltip;
  private lastCommandLayout = '';
  private lastSelectionIdentity = '';
  private selectionPanel!: HTMLElement;
  private resourceValues: Record<string, HTMLElement> = {};
  private sdfLabels: SDFLabels;
  private sdfStyles = new Map<HTMLElement, { size: number; outline: number; color?: Tint;
    treatment: Readonly<SDFTreatment> }>();
  private messageBox!: HTMLElement;
  private messageTimers = new Map<HTMLElement, number>();
  private defeatTimer?: number;
  private stopEmbers?: () => void;
  private productionSignature = '';
  private lastMenuTechtreeCiv?: string;
  private lastSelectionContentSignature?: string;
  private lastSelectionPanelDisplay?: string;
  private lastSelectionPanelPlaced?: boolean;
  private lastResourcesSignature?: string;
  private lastResourcesState?: ReadonlyGameState;
  private lastAgeShield?: string;
  private lastProductionBlocked?: boolean;
  private lastProductionWarningText?: string;
  private lastProductionStructure?: string;
  private prodProgressEls?: HTMLElement[];
  private prodButtonEls?: HTMLButtonElement[];
  private prodLastFractions?: number[];
  private prodWarningEl?: HTMLElement | null;
  private prodWarningTextEl?: HTMLElement | null;
  private prodPopValueEl?: HTMLElement | null;
  private prodPopFlashEl?: HTMLElement | null;
  private prodQueueEl?: HTMLElement | null;
  private lastEventFeedSignature = '';
  private ecoHealth = new EcoHealthTracker();
  private resolveConfirmation?: (result: ConfirmationResult) => void;
  private menuDialog!: HTMLElement;
  private previousMenuFocus?: HTMLElement;
  private trapMenuFocus = (event: KeyboardEvent): void => {
    if (!this.menuOpen || event.key !== 'Tab') return;
    const focusable = Array.from(this.menuDialog.querySelectorAll<HTMLElement>('button:not(:disabled):not([hidden])'));
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable.at(-1)!;
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
  };
  /** The separate setup surface (#349): owns the #lab-dialog DOM and its
   * open/close mechanics; behaviour stays wired here. */
  private setup!: SetupScreen;
  private endDialog!: HTMLElement;
  private buttons = new Map<string, HTMLButtonElement>();
  private lastCommandSignature = '';
  private lastQueueSignature = '';
  private lastSpectatorSignature = '';
  private lastGarrisonSignature = '';
  /** The flare button was pressed: the next valid left click drops one, on
   * the map or the minimap (#389). */
  private flareArm = false;
  /** Whether the score panel is up; the player-stats ribbon toggles it. */
  private scoresShown = true;
  /** Whether the classic AoE2:DE F11 match clock & speed HUD is visible. */
  private clockShown = false;
  private lastClockSignature = '';
  private lastPauseSignature = '';
  private onResize = (): void => this.applyScale();

  /** The imported palette, so a portrait can wear its owner's colour. */
  playerColors: PlayerColors | undefined;

  constructor(
    parent: HTMLElement,
    private ui: UiAssets | undefined,
    private callbacks: HudCallbacks,
    private strings: Record<string, string> = {},
  ) {
    this.root = document.createElement('div');
    this.root.id = 'hud';
    if (!ui) this.root.classList.add('fallback');
    parent.appendChild(this.root);
    this.installFonts();
    this.build();
    this.sdfLabels = new SDFLabels(ui?.sdfFont, ui?.base ?? '');
    for (const [selector, widget, fallback] of [
      ['[data-value="wood"]', 'WoodStorage', 34], ['[data-value="food"]', 'FoodStorage', 34],
      ['[data-value="gold"]', 'GoldStorage', 34], ['[data-value="stone"]', 'StoneStorage', 34],
      ['[data-value="population"]', 'PopulationCount', 34], ['[data-age-text]', 'AgeTextLabel', AGE_BANNER_POINT_SIZE],
    ] as const) {
      const states = findWidget(ui?.layouts.resourcepanel?.widgets ?? [], widget)?.StateMaterials;
      const font = (states?.StateNormal ?? states?.UserState0)?.Font;
      const color = font?.TextColor;
      // Widget fonts use both normalized and byte RGBA (even in this panel).
      const rgbScale = color && Math.max(color.r, color.g, color.b) <= 1 ? 255 : 1;
      this.sdfStyles.set(this.root.querySelector<HTMLElement>(selector)!,
        { size: font?.PointSize ?? fallback,
          // Age outline multiplier is fitted, not a claim about native uniforms.
          outline: widget === 'AgeTextLabel' ? (font?.TextOutlineWidth ?? 0) * 2 : .025,
          color: color ? [color.r*rgbScale, color.g*rgbScale, color.b*rgbScale, color.a > 1 ? color.a/255 : color.a] : undefined,
          treatment: widget === 'AgeTextLabel' ? AGE_SDF_TREATMENT : COUNTER_SDF_TREATMENT });
    }
    if (!ui) {
      this.root.querySelector('[data-command="techtree"]')!.textContent = 'Tech Tree';
      this.root.querySelector<HTMLButtonElement>('[data-command="objectives"]')!.textContent = 'Objectives';
      this.root.querySelector<HTMLButtonElement>('[data-command="chat"]')!.textContent = 'Chat';
    }
    this.wonders = new WonderPanel(this.root, ui, strings, text => this.showMessage(text), id => this.callbacks.onWonderFocus?.(id));
    this.chat = new ChatOverlay(this.root, draft => this.callbacks.onChatSend?.(draft));
    installUiColors(this.root, ui, new URLSearchParams(location.search).get('uiPalette') ?? 'default');
    placeFeedback(this.root, ui);
    this.diplomacy = new DiplomacyDialog(this.root, ui, strings,
      (draft, recipient) => this.callbacks.onTribute?.(draft, recipient) ?? { ok: false, reason: 'read-only' },
      () => this.callbacks.onSound('button_ui'));
    this.options = new OptionsDialog(this.root, ui, strings,
      preferences => this.callbacks.onPreferences?.(preferences), () => this.callbacks.onSound('button_ui'),
      show => this.callbacks.onShowFps?.(show));
    this.techtree = new TechTreeDialog(this.root, ui, (category, index) => this.iconFor(category, index),
      () => this.callbacks.onSound('button_ui'));
    this.objectives = new ObjectivesBriefingDialog(this.root, ui, () => this.callbacks.onSound('button_ui'));
    this.aiMind = new AiMindDrawer(this.root, undefined, () => this.callbacks.onSound('button_ui'));
    this.hotkeyGuide = new HotkeyGuideDialog(this.root, () => this.callbacks.onSound('button_ui'));
    const canvas = this.root.querySelector<HTMLCanvasElement>('#minimap-canvas')!;
    this.minimap = new Minimap(canvas);
    this.minimap.playerColor = owner => this.uiColor(this.colorName(owner), 'MiniMap');
    this.applyScale();
    addEventListener('resize', this.onResize);
  }

  /**
   * The reference's own faces for the HUD's labels (issue #69). The widget
   * files index a face without naming it; the in-game text is drawn from a
   * glyph atlas (`fonts/combined.txt`) whose letters measure as Georgia's
   * and whose digits are lining figures Georgia 2.05 has not -- they
   * measure as Palatino's. So the family is composed: Georgia for every
   * character but the digits, and Palatino Linotype for U+0030-0039, which
   * the browser emboldens itself when the label is bold, since no bold
   * Palatino ships. The CSS says why the labels are bold. One `@font-face`
   * per imported file, once per page.
   */
  private installFonts(): void {
    const fonts = this.ui?.fonts;
    if (!fonts) return;
    this.root.classList.add('reference-fonts');
    if (document.getElementById('aoe2-fonts')) return;
    const style = document.createElement('style');
    style.id = 'aoe2-fonts';
    const digits = 'U+0030-0039';
    const notDigits = 'U+0000-002F, U+003A-10FFFF';
    style.textContent = Object.entries(fonts).map(([name, path]) => {
      const bold = /b\.ttf$/.test(name);
      const forDigits = /palatino/i.test(name);
      const range = fonts['PalatinoLinotype.ttf'] ? (forDigits ? digits : notDigits) : undefined;
      return `@font-face { font-family: 'AoE2 HUD'; src: url('${this.ui!.base}${path}'); font-weight: ${bold ? 'bold' : 'normal'};`
        + (range ? ` unicode-range: ${range};` : '') + ' font-display: swap; }';
    }).join('\n');
    document.head.appendChild(style);
    this.root.classList.add('reference-fonts');
  }

  /** The tint the reference gives a player colour's text, from `UIColors.json`. */
  textColor(colorName: string | undefined, fallback: string): string {
    const rgba = colorName ? this.ui?.colors?.ColorTables?.[colorName]?.Text : undefined;
    return rgba ? `var(--ui-${colorName}-Text, rgb(${rgba[0]}, ${rgba[1]}, ${rgba[2]}))` : fallback;
  }

  setPalette(palette: string): void {
    this.palette = palette;
    installUiColors(this.root, this.ui, palette);
  }

  /** Show or hide the live AI Mind / Prompt drawer (#402). */
  setLiveAiEnabled(active: boolean): void {
    this.aiMind.setActive(active);
  }

  private colorName(owner: number): string | undefined {
    const name = this.playerColors?.players[String(owner)]?.name;
    return name === 'teal' ? 'Aqua' : name ? name[0].toUpperCase() + name.slice(1) : undefined;
  }

  uiColor(name: string | undefined, role: string, fallback?: string): string | undefined {
    const color = name && (this.ui?.colorPalettes?.[this.palette]?.ColorTables?.[name]?.[role]
      ?? this.ui?.colors?.ColorTables?.[name]?.[role]);
    return color ? `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${color[3] / 255})` : fallback;
  }

  /** Detach every DOM node and listener this HUD owns (hot reload rebuilds it). */
  destroy(): void {
    this.commandTooltip?.destroy();
    this.sdfLabels.destroy();
    this.options.close();
    this.closeLab();
    this.diplomacy.close();
    this.techtree.close();
    this.objectives.close();
    this.aiMind.destroy();
    this.hotkeyGuide.close();
    this.resolveConfirmation?.('aborted');
    for (const timer of this.messageTimers.values()) window.clearTimeout(timer);
    window.clearTimeout(this.defeatTimer);
    this.closePopup();
    this.hideEnd();
    this.menuDialog?.removeEventListener('keydown', this.trapMenuFocus);
    removeEventListener('resize', this.onResize);
    this.root.remove();
  }

  private texture(name: string): string {
    const url = materialUrl(this.ui, name);
    return url ? `url('${url}')` : 'none';
  }

  /** Sync top-right menu button Normal/Disabled materials and the active civ's tech-tree crest. */
  private syncMenuButtons(): void {
    const menuPanel = this.root.querySelector<HTMLElement>('#menu-panel');
    if (!menuPanel) return;
    this.lastMenuTechtreeCiv = this.civilizationName;
    const menuArt: Record<string, string> = {
      techtree: menuTechtreeMaterial(this.ui, this.civilizationName),
      objectives: 'MenuObjectives',
      chat: 'MenuChat',
      diplomacy: 'MenuDiplomacy',
      settings: 'MenuSettings',
      menu: 'MenuMenu',
    };
    for (const button of menuPanel.querySelectorAll<HTMLButtonElement>('.menu-button')) {
      const icon = button.dataset.icon;
      const base = icon ? menuArt[icon] : undefined;
      if (!base) continue;
      const state = icon === 'techtree' ? '' : (button.disabled ? 'Disabled' : 'Normal');
      const nextBg = this.texture(base + state);
      if (button.style.backgroundImage !== nextBg) button.style.backgroundImage = nextBg;
    }
  }

  /** Enable or disable a `#menu-panel` button while keeping its Normal/Disabled artwork in sync. */
  setMenuButtonEnabled(
    icon: 'techtree' | 'objectives' | 'chat' | 'diplomacy' | 'settings' | 'menu',
    enabled: boolean,
    title?: string,
  ): void {
    const button = this.root.querySelector<HTMLElement>('#menu-panel')
      ?.querySelector<HTMLButtonElement>(`[data-icon="${icon}"]`);
    if (!button) return;
    const changed = button.disabled === enabled;
    if (changed) button.disabled = !enabled;
    if (title !== undefined && button.title !== title) button.title = title;
    if (changed || (icon === 'techtree' && this.lastMenuTechtreeCiv !== this.civilizationName)) {
      this.syncMenuButtons();
    }
  }

  private updateMinimapButtons(): void {
    // Material names from widgetui/materials.json, not the PNG stem names.
    // Short English labels transcribe help40048/40049; older publications
    // missing any cycling icon must not silently turn owned controls blank.
    const currentColor = this.minimap?.colorMode ?? 'color';
    const currentFilter = this.minimap?.filter ?? 'all';

    const colorButton = this.root.querySelector<HTMLButtonElement>('[data-map="color"]');
    if (colorButton) {
      const missing = !!this.ui && Object.values(MINIMAP_COLOR_MATERIALS).some(m => !materialUrl(this.ui, m.normal));
      const mats = MINIMAP_COLOR_MATERIALS[currentColor];
      const active = currentColor !== 'color';
      const chosen = active && materialUrl(this.ui, mats.active) ? mats.active : mats.normal;
      colorButton.disabled = missing;
      colorButton.dataset.mode = currentColor;
      colorButton.classList.toggle('active', active);
      colorButton.title = formatMinimapColorTitle(currentColor, missing);
      colorButton.setAttribute('aria-label', colorButton.title);
      colorButton.style.backgroundImage = this.texture(chosen);
      if (!this.ui) {
        colorButton.textContent = MINIMAP_COLOR_LABELS[currentColor];
        Object.assign(colorButton.style, { display: 'block', bottom: '0', fontSize: '12px', left: '0' });
      }
    }

    const filterButton = this.root.querySelector<HTMLButtonElement>('[data-map="filter"]');
    if (filterButton) {
      const missing = !!this.ui && Object.values(MINIMAP_FILTER_MATERIALS).some(m => !materialUrl(this.ui, m.normal));
      const mats = MINIMAP_FILTER_MATERIALS[currentFilter];
      const active = currentFilter !== 'all';
      const chosen = active && materialUrl(this.ui, mats.active) ? mats.active : mats.normal;
      filterButton.disabled = missing;
      filterButton.dataset.mode = currentFilter;
      filterButton.classList.toggle('active', active);
      filterButton.title = formatMinimapFilterTitle(currentFilter, missing);
      filterButton.setAttribute('aria-label', filterButton.title);
      filterButton.style.backgroundImage = this.texture(chosen);
      if (!this.ui) {
        filterButton.textContent = MINIMAP_FILTER_LABELS[currentFilter];
        Object.assign(filterButton.style, { display: 'block', bottom: '0', fontSize: '12px', right: '0' });
      }
    }
  }

  /** Set the minimap entity filter directly (`'all'` / `'military'` / `'economy'`) and sync HUD controls. */
  setMinimapFilter(filter: MinimapFilter): MinimapFilter {
    this.minimap.filter = filter;
    this.updateMinimapButtons();
    return filter;
  }

  /** Cycle the minimap entity filter forward (`Normal -> Combat -> Economic`) or backward (`reverse = true`). */
  cycleMinimapFilter(reverse = false): MinimapFilter {
    return this.setMinimapFilter(cycleMinimapFilter(this.minimap.filter, reverse));
  }

  /** Set the minimap terrain colour mode directly (`'color'` / `'grayscale'` / `'noterrain'`) and sync HUD controls. */
  setMinimapColorMode(mode: MinimapColorMode): MinimapColorMode {
    this.minimap.colorMode = mode;
    this.updateMinimapButtons();
    return mode;
  }

  /** Cycle the minimap terrain colour mode forward or backward (`reverse = true`). */
  cycleMinimapColorMode(reverse = false): MinimapColorMode {
    return this.setMinimapColorMode(cycleMinimapColorMode(this.minimap.colorMode, reverse));
  }

  /** Toggle or explicitly set the minimap flare arm and sync its button icon/class. */
  toggleFlare(force?: boolean): boolean {
    this.flareArm = force ?? !this.flareArm;
    const button = this.root.querySelector<HTMLElement>('[data-map="flare"]');
    if (button) {
      button.classList.toggle('active', this.flareArm);
      const wanted = this.flareArm ? 'MinimapFlareActive' : 'MinimapFlareNormal';
      if (!this.ui || materialUrl(this.ui, wanted)) {
        button.style.backgroundImage = this.texture(wanted);
      }
    }
    return this.flareArm;
  }

  private build(): void {
    this.root.innerHTML = `
      <div id="topbar-strip" class="panel"></div>
      <div id="spectator-bar" class="panel" hidden role="region" aria-label="Spectator controls">
        <span class="spectator-badge" data-spectator-mode>Spectator · Read-only</span>
        <div class="spectator-seats">
          <div class="spectator-seat" data-spectator-seat="1">
            <span class="spectator-seat-name"></span>
            <span class="spectator-seat-meta"></span>
            <span class="spectator-seat-ai" hidden></span>
          </div>
          <span class="spectator-vs">vs</span>
          <div class="spectator-seat" data-spectator-seat="2">
            <span class="spectator-seat-name"></span>
            <span class="spectator-seat-meta"></span>
            <span class="spectator-seat-ai" hidden></span>
          </div>
        </div>
        <div class="spectator-perspectives" role="group" aria-label="Spectator perspective">
          <button type="button" data-perspective="1" title="View Player 1 perspective and fog">P1</button>
          <button type="button" data-perspective="2" title="View Player 2 perspective and fog">P2</button>
          <button type="button" data-perspective="all" title="Reveal full map">Reveal All</button>
        </div>
      </div>
      <div id="resource-panel" class="panel">
        ${['wood', 'food', 'gold', 'stone'].map(resource => `
          <div class="resource-slot" data-resource="${resource}">
            <span class="resource-icon" data-icon="${resource}"><span class="workers" data-workers="${resource}"></span></span>
            <span class="resource-value" data-value="${resource}">0</span>
          </div>`).join('')}
        <div class="resource-slot" data-resource="population">
          <span class="resource-icon" data-icon="population"><span class="workers" data-workers="villagers"></span></span>
          <span class="resource-value" data-value="population">0/0</span>
        </div>
        <span class="workers idle-count" data-workers="idle"></span>
        <button class="idle-villager" data-command="idle-villager" title="Select idle villager (.)"></button>
        <div class="age-shield" data-age-shield></div>
        <div class="age-bar"><div class="age-fill"></div><div class="age-text" data-age-text></div></div>
        <div id="population-flash" hidden></div>
      </div>
      <div id="menu-panel" class="panel">
        <button class="menu-button" data-command="techtree" data-icon="techtree" data-widget="Techtree" title="Technology tree — requires imported owned tech-tree data" disabled></button>
        <button class="menu-button" data-command="objectives" data-icon="objectives" data-widget="Objectives" title="Objectives"></button>
        <button class="menu-button" data-command="chat" data-icon="chat" data-widget="Chat" title="Chat (Enter)"></button>
        <button class="menu-button" data-command="diplomacy" data-icon="diplomacy" data-widget="Diplomacy" title="Diplomacy (F7)"></button>
        <button data-options class="menu-button" data-icon="settings" data-widget="Settings" title="Options"></button>
        <button data-menu="open" class="menu-button" data-icon="menu" data-widget="Menu" title="Menu (F10)"></button>
      </div>
      <div id="bottombar-strip" class="panel"></div>
      <div id="command-panel" class="panel"><div id="command-grid"></div></div>
      <div id="command-tooltip" role="tooltip" hidden></div>
      <div id="selection-panel" class="panel"><div id="civ-emblem"></div><div id="selection-content"></div><div id="training-active"></div><div id="training-queue"></div><div id="garrison-panel" hidden></div></div>
      <div id="map-panel" class="panel">
        <canvas id="minimap-canvas" width="240" height="130"></canvas>
        <button class="map-button" data-widget="ButtonFlare" data-map="flare" title="Flare: click the map or the minimap to signal a spot"></button>
        <button class="map-button active" data-widget="ButtonPlayer" data-map="players" title="Show or hide the player scores"></button>
        <button class="map-button" data-widget="ButtonColor" data-map="color" title="Minimap colour mode: Color"></button>
        <button class="map-button" data-widget="ButtonFilter" data-map="filter" title="Minimap display filter: All"></button>
      </div>
      <div id="score-panel"></div>
      <div id="topright-overlays">
        <div id="match-clock" hidden role="status" aria-label="Match clock and speed">
          <span class="match-clock-time" data-clock-time>00:00:00</span>
          <span class="match-clock-speed" data-clock-speed>1.7x</span>
          <span class="match-clock-detail" data-clock-detail></span>
        </div>
        <div id="perf-overlay" hidden role="status" aria-label="Live framerate and frame-budget telemetry">
          <span class="perf-overlay-primary" data-perf-primary></span>
          <span class="perf-overlay-detail" data-perf-detail></span>
        </div>
      </div>
      <div id="pause-banner" hidden role="status" aria-live="polite">
        <span class="pause-banner-text" data-pause-text>Game Paused (F3 to resume)</span>
        <button type="button" class="pause-banner-resume" data-pause-resume title="Resume match (F3)">Resume</button>
      </div>
      <div id="game-message"><div class="message-lines" role="log" aria-live="polite" aria-relevant="additions"></div></div>
      <div id="global-production" aria-label="Global production queue"></div>
      <div id="event-feed" hidden role="log" aria-live="polite" aria-label="Match milestones"></div>
      <div id="production-warning" hidden role="status"><span class="warning-text"></span></div>
      <dialog id="confirm-dialog" aria-labelledby="confirm-message" tabindex="-1">
        <p id="confirm-message"></p>
        <div class="confirm-actions"><button data-answer="yes">Yes</button><button data-answer="no">No</button></div>
        <button data-confirm-cancel aria-label="Close">×</button>
      </dialog>
      <dialog id="popup-dialog" aria-labelledby="popup-message">
        <p id="popup-message"></p><button data-popup-ok>OK</button>
      </dialog>
      <div id="defeat-notification" hidden role="status" aria-live="polite">
        <span class="defeat-civ"></span><span class="defeat-number"></span><span class="defeat-text"></span>
      </div>
      <div id="army-defeats" role="log" aria-live="polite"></div>
      <!-- #349: the native in-game menu (dialogingamemenu.xaml) is one ButtonLarge
         stack in a dialog2 frame with no heading and no Resume control; Cancel
         and the X close carry the old dialog's resume/close semantics. The
         match-setup form and replay loading live in the separate lab surface
         (SetupScreen), reachable through the pause stack's clearly labelled
         entry and, before a match, from the start screen's Single Player. -->
      <div id="menu-dialog" class="dialog hidden" role="dialog" aria-modal="true" aria-label="Menu">
        <div class="menu-frame"></div>
        <button type="button" class="menu-close" data-menu="close"></button>
        <div class="menu-stack"></div>
      </div>
      <dialog id="end-dialog" aria-labelledby="end-title" tabindex="-1">
        <canvas class="end-embers" aria-hidden="true"></canvas>
        <div class="end-shell">
          <div class="end-frame" aria-hidden="true"></div>
          <div class="end-content">
            <header class="end-header">
              <div class="end-title-space">
                <h2 id="end-title"></h2>
                <p id="end-subtitle" class="end-subtitle"></p>
              </div>
              <div class="end-separator" aria-hidden="true"></div>
            </header>
            <div class="end-summary" hidden></div>
            <div class="end-actions">
              <button type="button" data-end="return" data-menu="return-map"></button>
              <button type="button" data-end="restart" data-menu="restart"></button>
              <button type="button" data-end="leave" data-menu="leave-map"></button>
              <button type="button" data-end="save-replay" data-menu="export-replay">Save Replay (.json)</button>
            </div>
          </div>
        </div>
      </dialog>
    `;
    this.root.querySelector<HTMLButtonElement>('[data-pause-resume]')?.addEventListener('click', event => {
      event.stopPropagation();
      this.callbacks.onSound('button_ui');
      this.callbacks.onResumePause?.();
    });
    this.menuDialog = this.root.querySelector('#menu-dialog')!;
    this.buildPauseMenu();
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('[data-options]')) {
      button.title = this.strings.options ?? 'Options';
      if (!button.classList.contains('menu-button')) button.textContent = button.title;
      button.addEventListener('click', () => {
        this.commandTooltip?.hide();
        this.callbacks.onSound('button_ui'); this.toggleMenu(false); this.callbacks.onOptions?.();
      });
    }

    // Imported panel art.
    const style = (selector: string, material: string) => {
      const element = this.root.querySelector<HTMLElement>(selector)!;
      element.style.backgroundImage = this.texture(material);
    };
    style('#topbar-strip', 'CivWestTopbar');
    style('#bottombar-strip', 'CivWestBottombar');
    style('#resource-panel', 'CivWestResourcePanel');
    style('#menu-panel', 'CivWestMenuPanel');
    style('#command-panel', 'CivWestCommandPanelExtended');
    style('#selection-panel', 'CivWestSingleSelectionPanel');
    style('#map-panel', 'CivWestMapPanel');
    this.placeFromWidgets();
    const resourceIcons: Record<string, string> = {
      wood: 'ResourceWood', food: 'ResourceFood', gold: 'ResourceGold', stone: 'ResourceStone',
      population: 'Population',
    };
    for (const [key, material] of Object.entries(resourceIcons)) {
      const element = this.root.querySelector<HTMLElement>(`[data-icon="${key}"]`);
      if (element) element.style.backgroundImage = this.texture(material);
    }
    const idle = this.root.querySelector<HTMLElement>('.idle-villager')!;
    idle.style.backgroundImage = this.texture('IdleVillagerNormal');
    // The menu panel's six buttons (menupanel.json), each in its own box
    // (issue #66). The tech tree's is the civilisation's shield -- the
    // material is `IconsMenuTechtree<Civ>`, the engine's per-civ substitute
    // for the file's Aztecs placeholder -- and it is what says who you are
    // playing. What has nothing behind it yet wears its Disabled state.
    this.syncMenuButtons();

    for (const resource of ['wood', 'food', 'gold', 'stone', 'population']) {
      this.resourceValues[resource] = this.root.querySelector(`[data-value="${resource}"]`)!;
    }
    this.commandGrid = this.root.querySelector('#command-grid')!;
    this.commandTooltip = new CommandTooltip(
      this.root.querySelector<HTMLElement>('#command-tooltip')!,
      this.root.querySelector<HTMLElement>('#command-panel')!,
      this.commandGrid,
      {
        resourceIcon: (resource: ResourceKind) => {
          const cap = resource[0].toUpperCase() + resource.slice(1);
          return materialUrl(this.ui, `StatIcons${cap}`) ?? materialUrl(this.ui, `Resource${cap}`);
        },
        statIcon: (kind: CommandHelpStatKind) => {
          const materials: Record<CommandHelpStatKind, string> = {
            hp: 'StatIconsHp',
            damage: 'StatIconsDamage',
            pierceAttack: 'StatIconsPierceAttack',
            armor: 'StatIconsArmor',
            pierceArmor: 'StatIconsRange-Armor',
            range: 'StatIconsRange',
            garrison: 'StatIconsGarrison',
          };
          return materialUrl(this.ui, materials[kind]);
        },
      },
      () => this.menuOpen || this.modalOpen,
    );
    this.selectionPanel = this.root.querySelector('#selection-content')!;
    this.messageBox = this.root.querySelector('#game-message')!;
    this.menuDialog.addEventListener('keydown', this.trapMenuFocus);
    this.stylePauseMenu();
    // The setup surface: its own module owns the #lab-dialog DOM (#444 / #349);
    // submit and campaign launches both flow through the unified lobby validator below.
    let submitSetupForm = (_playSound?: boolean): boolean => false;
    this.setup = new SetupScreen(
      this.root,
      () => this.callbacks.onSound('button_ui'),
      () => { submitSetupForm(false); },
    );
    this.endDialog = this.root.querySelector('#end-dialog')!;
    const confirmation = this.root.querySelector<HTMLDialogElement>('#confirm-dialog')!;
    confirmation.addEventListener('cancel', event => { event.preventDefault(); this.resolveConfirmation?.('no'); });
    confirmation.addEventListener('click', event => {
      if ((event.target as HTMLElement).closest('[data-confirm-cancel]')) { this.resolveConfirmation?.('no'); return; }
      const answer = (event.target as HTMLElement).closest<HTMLElement>('[data-answer]')?.dataset.answer;
      if (answer === 'yes' || answer === 'no') { this.callbacks.onSound('button_ui'); this.resolveConfirmation?.(answer); }
    });
    confirmation.addEventListener('keydown', event => {
      if (!confirmation.open) return;
      event.stopPropagation();
      if (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault(); this.resolveConfirmation?.('yes');
      } else if (event.key === 'Delete') {
        event.preventDefault();
        if (this.callbacks.onConfirmDeleteKey ? this.callbacks.onConfirmDeleteKey(event.shiftKey) : true) {
          this.resolveConfirmation?.('yes');
        }
      }
    });
    const popup = this.root.querySelector<HTMLDialogElement>('#popup-dialog')!;
    popup.addEventListener('cancel', event => { event.preventDefault(); this.closePopup(); });
    popup.querySelector('button')!.addEventListener('click', () => {
      this.callbacks.onSound('button_ui'); this.closePopup();
    });
    popup.addEventListener('keydown', event => { if (popup.open) event.stopPropagation(); });
    this.endDialog.addEventListener('cancel', event => { event.preventDefault(); this.hideEnd(); });
    this.endDialog.addEventListener('keydown', event => {
      if ((this.endDialog as HTMLDialogElement).open) event.stopPropagation();
    });
    this.endDialog.addEventListener('click', event => {
      const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-end]');
      const action = button?.dataset.end;
      if (!action || button?.disabled) return;
      event.stopPropagation();
      this.callbacks.onSound('button_ui');
      if (action === 'save-replay') {
        this.callbacks.onExportReplay?.();
        return;
      }
      this.hideEnd();
      if (action === 'leave') this.toggleMenu(true);
      else if (action === 'restart') this.callbacks.onMenu('restart');
    });
    const globalProduction = this.root.querySelector('#global-production')!;
    globalProduction.addEventListener('click', event => {
      const id = (event.target as HTMLElement).closest<HTMLElement>('[data-producer]')?.dataset.producer;
      if (id) this.callbacks.onSelectMember(Number(id));
    });
    globalProduction.addEventListener('dblclick', event => {
      const id = (event.target as HTMLElement).closest<HTMLElement>('[data-producer]')?.dataset.producer;
      if (id) (this.callbacks.onFocusProducer ?? this.callbacks.onSelectMember)(Number(id));
    });
    globalProduction.addEventListener('contextmenu', event => {
      const tile = (event.target as HTMLElement).closest<HTMLElement>('[data-producer]');
      if (!tile) return;
      event.preventDefault();
      this.callbacks.onCancelGlobalProduction?.(Number(tile.dataset.producer), tile.dataset.kind || undefined);
    });
    const mapForm = this.root.querySelector<HTMLFormElement>('#map-setup')!;
    const seedInput = this.root.querySelector<HTMLInputElement>('#map-seed')!;
    this.root.querySelector('#random-map-seed')!.addEventListener('click', () => {
      this.callbacks.onSound('button_ui');
      seedInput.value = '';
      seedInput.focus();
    });
    submitSetupForm = (playSound = true): boolean => {
      if (mapForm.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled || !mapForm.reportValidity()) {
        return false;
      }
      const plan = this.setup.prepareLaunch();
      if (!plan.ok) return false;
      if (playSound) this.callbacks.onSound('button_ui');
      if (plan.kind === '1v1') {
        const started = this.callbacks.onStartMatch({
          map: plan.map,
          seed: plan.seed,
          ...(plan.randomSeed ? { randomSeed: true as const } : {}),
          civilizations: plan.civilizations,
          mode: plan.mode,
          populationLimit: plan.populationLimit,
          wonderVictory: plan.wonderVictory,
        });
        if (started) this.toggleMenu(false);
        return started;
      }
      if (this.callbacks.onLaunchCampaign) {
        const launched = this.callbacks.onLaunchCampaign(plan.entry, plan.difficulty, {
          seed: plan.seed,
          populationLimit: plan.populationLimit,
        });
        if (launched) this.toggleMenu(false);
        return launched;
      }
      if (plan.fallbackPreset) {
        const first = this.root.querySelector<HTMLSelectElement>('#civilization-1');
        const second = this.root.querySelector<HTMLSelectElement>('#civilization-2');
        const civilizations = first && second ? { 1: first.value, 2: second.value } : undefined;
        const started = this.callbacks.onStartMatch({
          map: plan.entry.account.map,
          seed: plan.seed,
          civilizations,
          mode: 'random-map',
          populationLimit: plan.populationLimit,
          wonderVictory: false,
          preset: plan.fallbackPreset,
        });
        if (started) this.toggleMenu(false);
        return started;
      }
      return false;
    };
    mapForm.addEventListener('submit', event => {
      event.preventDefault();
      submitSetupForm(true);
    });

    this.root.addEventListener('pointerdown', event => event.stopPropagation());
    this.root.addEventListener('contextmenu', event => {
      const target = event.target as HTMLElement | null;
      const commandButton = target?.closest<HTMLElement>('[data-command]');
      if (!commandButton || (commandButton as HTMLButtonElement).disabled) return;
      const command = commandButton.dataset.command;
      if (command && this.callbacks.onCancelCommand) {
        event.preventDefault();
        this.callbacks.onCancelCommand(command, event.shiftKey);
      }
    });
    this.root.addEventListener('click', event => {
      const target = event.target as HTMLElement;
      const perspectiveChoice = parseSpectatorPerspective(target.closest<HTMLElement>('[data-perspective]')?.dataset.perspective);
      if (perspectiveChoice !== undefined) {
        this.callbacks.onSound('button_ui');
        this.callbacks.onSpectatorPerspective?.(perspectiveChoice);
        return;
      }
      const commandButton = target.closest<HTMLElement>('[data-command]');
      if (commandButton && (commandButton as HTMLButtonElement).disabled) return;
      const command = commandButton?.dataset.command;
      if (command === 'diplomacy' || command === 'techtree' || command === 'objectives' || command === 'market-tribute') {
        this.commandTooltip?.hide();
      }
      if (command === 'idle-villager') this.callbacks.onSelectIdleVillager();
      else if (command) this.callbacks.onCommand(command, event.shiftKey);
      const map = target.closest<HTMLElement>('[data-map]')?.dataset.map;
      if (map === 'flare') {
        const armed = this.toggleFlare();
        this.callbacks.onFlareArmed(armed);
        return;
      }
      // The ribbon beside the minimap (`ButtonPlayer`, the player-stats
      // button) shows and hides the score panel above it, as in the reference.
      if (map === 'players') {
        this.scoresShown = !this.scoresShown;
        const button = target.closest<HTMLElement>('[data-map]')!;
        button.classList.toggle('active', this.scoresShown);
        button.style.backgroundImage = this.texture(this.scoresShown ? 'MinimapPlayerStatsActive' : 'MinimapPlayerStatsNormal');
        this.root.querySelector<HTMLElement>('#score-panel')!.classList.toggle('hidden', !this.scoresShown);
        return;
      }
      // View-local modes; no simulation command/state change.
      if (map === 'color') {
        this.cycleMinimapColorMode(false);
        this.callbacks.onSound('button_ui');
        return;
      }
      // Minimap filter cycling
      if (map === 'filter') {
        this.cycleMinimapFilter(false);
        this.callbacks.onSound('button_ui');
        return;
      }
      const menu = target.closest<HTMLElement>('[data-menu]')?.dataset.menu;
      if (command || menu) this.callbacks.onSound('button_ui');
      if (menu === 'open') this.toggleMenu(true);
      else if (menu === 'resume') { this.toggleMenu(false); this.callbacks.onMenu('resume'); }
      else if (menu === 'pause') this.callbacks.onMenu('pause');
      else if (menu === 'restart') { this.toggleMenu(false); this.callbacks.onMenu('restart'); }
      // Quit Current Game (9273): a real action once the start screen exists
      // as a working destination (#349 stage 2); its enabled-state is the
      // app's call through setQuitToStart, never a reload.
      else if (menu === 'quit') { this.toggleMenu(false); this.callbacks.onMenu('quit'); }
      else if (menu === 'resign') { this.openResignConfirm(); }
      else if (menu === 'load-replay') {
        this.setup.pickerOpen = true;
        this.root.querySelector<HTMLInputElement>('#replay-file')!.click();
      }
      // Cancel (locale 19240) performs the old Resume affordance — close and
      // explicitly unpause; the X close (10824) closes without forcing an
      // unpause, exactly as Escape always has. #349, menu-evidence §7A.
      else if (menu === 'cancel') { this.toggleMenu(false); this.callbacks.onMenu('resume'); }
      else if (menu === 'close') this.toggleMenu(false);
      else if (menu === 'setup') this.openLab();
    });
    this.root.querySelector<HTMLInputElement>('#replay-file')!.addEventListener('change', async event => {
      this.setup.pickerOpen = false;
      const file = (event.target as HTMLInputElement).files?.[0];
      if (!file) return;
      // Allow retrying the same rejected file. Only the app knows whether a
      // replay was accepted and may close setup; rejection leaves it intact.
      (event.target as HTMLInputElement).value = '';
      try {
        this.callbacks.onReplayFile(JSON.parse(await file.text()));
      } catch {
        this.showPopup('Not a valid replay file');
      }
    });
    const mapPanel = this.root.querySelector<HTMLElement>('#map-panel')!;
    mapPanel.addEventListener('contextmenu', event => {
      const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('.map-button');
      if (!button || button.disabled) return;
      const kind = button.dataset.map;
      if (kind === 'filter') {
        event.preventDefault();
        this.cycleMinimapFilter(true);
        this.callbacks.onSound('button_ui');
      } else if (kind === 'color') {
        event.preventDefault();
        this.cycleMinimapColorMode(true);
        this.callbacks.onSound('button_ui');
      }
    });
    for (const button of mapPanel.querySelectorAll<HTMLButtonElement>('.map-button')) {
      button.addEventListener('pointerenter', () => {
        if (button.disabled || !this.ui) return;
        const kind = button.dataset.map;
        const hover = kind === 'filter'
          ? MINIMAP_FILTER_MATERIALS[this.minimap?.filter ?? 'all'].hover
          : kind === 'color'
            ? MINIMAP_COLOR_MATERIALS[this.minimap?.colorMode ?? 'color'].hover
            : kind === 'flare'
              ? 'MinimapFlareHover'
              : kind === 'players'
                ? 'MinimapPlayerStatsHover'
                : undefined;
        if (hover && materialUrl(this.ui, hover)) {
          button.style.backgroundImage = this.texture(hover);
        }
      });
      button.addEventListener('pointerleave', () => {
        if (button.disabled) return;
        const kind = button.dataset.map;
        if (kind === 'filter' || kind === 'color') {
          this.updateMinimapButtons();
        } else if (kind === 'flare') {
          this.toggleFlare(this.flareArm);
        } else if (kind === 'players') {
          button.style.backgroundImage = this.texture(this.scoresShown ? 'MinimapPlayerStatsActive' : 'MinimapPlayerStatsNormal');
        }
      });
    }
    const minimapCanvas = this.root.querySelector<HTMLCanvasElement>('#minimap-canvas')!;
    // The minimap's pointer rules (#391, #389) live in map-input.ts, where
    // they can be regression-tested without a booted page.
    wireMinimapPointer(minimapCanvas, {
      navigate: point => this.callbacks.onMinimapNavigate(point),
      order: (point, queue) => this.callbacks.onMinimapOrder(point, queue),
      flare: point => {
        if (!this.flareArm) return false;
        // onFlare spends the arm only when the spot is on the map; a
        // refused press keeps it armed for the next click (#389 review).
        this.callbacks.onFlare(point);
        return true;
      },
    });
  }

  /** Disarm the flare button and clear its pressed styling; true when one
   * was armed. A click whose spot is on the map — on either surface (#389) —
   * Escape, or a newer armed intent consumes it; an off-board press leaves
   * it armed. */
  consumeFlare(): boolean {
    if (!this.flareArm) return false;
    this.toggleFlare(false);
    return true;
  }

  /** True while the flare button is armed: the next valid left click on the
   * map or the minimap drops it (#389). */
  get flareArmed(): boolean {
    return this.flareArm;
  }

  /** Uniform HUD scale from the 3840x2160 widget reference space. */
  /**
   * Put a panel's contents where the shipped widget data says they go.
   *
   * Our panel elements are the panel art exactly — `map-panel.png` is 860x413
   * and the `Background` widget that draws it is 860x413 — so a widget's box
   * inside that background is a box inside our element. Centring the minimap
   * in its panel by flexbox instead put it at 70 where the data says 112, over
   * the left border decoration, and the command grid's hand-picked 36px of top
   * padding sat 54 above the anchor the buttons actually hang off (issue #35).
   *
   * The open fallback draws no panel art and has no decorations to line up
   * with, so it keeps the plain CSS composition.
   */
  private placeFromWidgets(): void {
    const place = (selector: string, box: { left: number; top: number; width: number; height: number } | undefined, sized: boolean): void => {
      if (!box) return;
      const element = this.root.querySelector<HTMLElement>(selector);
      if (!element) return;
      const scaled = (value: number): string => `calc(${value}px * var(--ui-scale))`;
      element.style.position = 'absolute';
      element.style.left = scaled(box.left);
      element.style.top = scaled(box.top);
      if (sized) {
        element.style.width = scaled(box.width);
        element.style.height = scaled(box.height);
      }
    };
    // Top and bottom frame strips (blanktoppanel.json height 52 vs blankbottompanel.json height 73).
    const topHeight = this.ui?.layouts.blanktoppanel?.viewPort?.height;
    const topStrip = this.root.querySelector<HTMLElement>('#topbar-strip');
    if (topStrip && topHeight) topStrip.style.height = `calc(${topHeight}px * var(--ui-scale))`;
    const bottomHeight = this.ui?.layouts.blankbottompanel?.viewPort?.height;
    const bottomStrip = this.root.querySelector<HTMLElement>('#bottombar-strip');
    if (bottomStrip && bottomHeight) bottomStrip.style.height = `calc(${bottomHeight}px * var(--ui-scale))`;
    // The minimap's inner diamond window inside Civ*MapPanel's wooden bezel,
    // and the anchor the command grid's five-by-three block of buttons hangs off.
    place('#minimap-canvas', minimapDiamondBox(widgetBox(this.ui?.layouts.mappanel, 'Background', 'MapView')), true);
    place('#command-grid', widgetBox(this.ui?.layouts.commandpanel, 'BackgroundLeft', 'Buttons'), false);
    // The resource panel's own boxes (resourcepanel.json): each icon 84x84,
    // its `Workers` count inside it, the storage label beside it, the idle
    // button with its count, the age shield (`AgeUp`) and the age bar with
    // its text (issue #65). The workers count is anchored TopRight in a
    // 60x32 label at (16,55) inside the icon.
    const resources = this.ui?.layouts.resourcepanel;
    if (resources) this.root.querySelector('#resource-panel')!.classList.add('placed');
    for (const [resource, widget] of [['wood', 'Wood'], ['food', 'Food'], ['gold', 'Gold'], ['stone', 'Stone'], ['population', 'Population']] as const) {
      const slot = this.root.querySelector<HTMLElement>(`.resource-slot[data-resource="${resource}"]`);
      const icon = widgetBox(resources, 'Background', widget);
      if (slot && icon) {
        place(`.resource-slot[data-resource="${resource}"]`, icon, true);
        const workers = widgetBox(resources, widget, 'Workers');
        const count = slot.querySelector<HTMLElement>('.workers');
        if (workers && count) {
          count.style.left = `calc(${workers.left}px * var(--ui-scale))`;
          count.style.top = `calc(${workers.top}px * var(--ui-scale))`;
          count.style.width = `calc(${workers.width}px * var(--ui-scale))`;
          count.style.height = `calc(${workers.height}px * var(--ui-scale))`;
        }
        const storage = widgetBox(resources, 'Background', resource === 'population' ? 'PopulationCount' : `${widget}Storage`);
        const value = slot.querySelector<HTMLElement>('.resource-value');
        if (storage && value) {
          value.style.left = `calc(${storage.left - icon.left}px * var(--ui-scale))`;
          value.style.top = `calc(${storage.top - icon.top}px * var(--ui-scale))`;
          value.style.height = `calc(${storage.height}px * var(--ui-scale))`;
        }
      }
    }
    // mappanel.json supplies geometry; mode materials are engine substitutions.
    const mapArt: Record<string, string> = {
      flare: 'MinimapFlareNormal', players: 'MinimapPlayerStatsActive',
      color: 'MinimapColorFullNormal', filter: 'MinimapFilterAllNormal',
    };
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('#map-panel .map-button')) {
      button.style.backgroundImage = this.texture(mapArt[button.dataset.map!]);
      place(`#map-panel [data-widget="${button.dataset.widget}"]`,
        widgetBox(this.ui?.layouts.mappanel, 'Background', button.dataset.widget!), true);
    }
    this.updateMinimapButtons();
    for (const button of this.root.querySelectorAll<HTMLElement>('#menu-panel [data-widget]')) {
      place(`#menu-panel [data-widget="${button.dataset.widget}"]`,
        widgetBox(this.ui?.layouts.menupanel, 'Background', button.dataset.widget!), true);
    }
    place('.idle-villager', widgetBox(resources, 'Background', 'Idle'), true);
    place('.idle-count', idleBadgeBox(
      widgetBox(resources, 'Background', 'Idle'),
      widgetBox(resources, 'Background', 'IdleWorkers'),
    ), true);
    place('.age-shield', widgetBox(resources, 'Background', 'AgeUp'), true);
    place('.age-bar', widgetBox(resources, 'Background', 'AgeBar'), true);
    const ageBar = this.root.querySelector<HTMLElement>('.age-bar');
    if (ageBar && resources) ageBar.querySelector<HTMLElement>('.age-fill')!.style.backgroundImage = this.texture('AgeBar');
    // The faded emblem on the empty parchment: the `CivEmblem` widget, whose
    // material the engine picks per civilisation (`CivEmblemBritons`).
    place('#civ-emblem', widgetBox(this.ui?.layouts.commandpanel, 'BackgroundRight', 'CivEmblem'), true);
    const emblem = this.root.querySelector<HTMLElement>('#civ-emblem');
    if (emblem) emblem.style.backgroundImage = this.texture(`CivEmblem${this.civilizationName}`);
  }

  private applyScale(): void {
    const scale = Math.max(0.24, Math.min(innerHeight / 2160, innerWidth / REFERENCE_WIDTH));
    this.root.style.setProperty('--ui-scale', String(scale));
    this.sdfLabels.resize(scale, devicePixelRatio);
    this.commandTooltip?.reposition();
  }

  configureMapMenu(
    choices: { id: string; label: string }[], setup: import('../match-setup').MatchSetup,
    enabled: boolean, strings: Record<string, string>, setupKnown = true, shared = false,
  ): void {
    const select = this.root.querySelector<HTMLSelectElement>('#map-choice')!;
    select.replaceChildren(...choices.map(choice => new Option(choice.label, choice.id)));
    select.value = setup.map;
    const mode = this.root.querySelector<HTMLInputElement>('#regicide-mode')!;
    mode.checked = setup.mode === 'regicide'; mode.title = strings.regicideHelp ?? 'If you lose your King, you are defeated.';
    const population = this.root.querySelector<HTMLSelectElement>('#population-limit')!;
    population.replaceChildren(...POPULATION_LIMITS.map(value => new Option(String(value), String(value))));
    if (setup.populationLimit === undefined) population.prepend(new Option('Default', ''));
    population.value = setup.populationLimit === undefined ? '' : String(setup.populationLimit);
    population.title = strings.populationLimitHelp ?? 'Select the maximum number of units each player can create.';
    this.root.querySelector<HTMLInputElement>('#wonder-victory')!.checked = !!setup.wonderVictory;
    this.root.querySelector('#wonder-victory-label')!.textContent = (strings.wonderTimer ?? 'Wonder: %d Years').replace('%d', String(WONDER_YEARS));
    const seed = this.root.querySelector<HTMLInputElement>('#map-seed')!;
    seed.value = !enabled && setupKnown ? String(setup.seed) : '';
    this.root.querySelector('#current-map-seed')!.textContent = setupKnown ? `Current seed: ${setup.seed}` : '';
    seed.placeholder = strings.randomSeed ?? 'Random';
    for (const label of this.root.querySelectorAll<HTMLElement>('[data-map-label]')) {
      const text = strings[label.dataset.mapLabel!];
      if (text) label.textContent = text;
    }
    for (const control of this.root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('#map-setup input, #map-setup select, #map-setup button')) {
      // The bottom bar's unsupported native slots (Technology Tree, Reset,
      // Randomize) stay greyed for every player, and tab switches stay
      // navigable for read-only guests; only real setup controls follow host enabling.
      if (control.dataset.unsupported !== undefined || control.dataset.lobbyTab !== undefined) continue;
      control.disabled = !enabled;
    }
    this.setup.syncSelections(setup.map, setup.preset ?? '1v1', { enabled, shared });
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('[data-menu="restart"]')) {
      button.disabled = !enabled || (!setupKnown && !button.closest('#end-dialog'));
    }
    const note = this.root.querySelector<HTMLElement>('#map-host-note')!;
    note.hidden = enabled && setupKnown;
    note.textContent = enabled ? 'Choose a map and seed to start a new game.' : 'Ysgramor starts shared matches.';
  }

  configureCivilizations(choices: { id: string; label: string }[], selected: { 1: string; 2: string } | undefined,
    enabled: boolean, _label: string, internalName?: string, hudStyle = 'CivWest'): void {
    if (internalName) this.civilizationName = internalName;
    if (selected !== undefined) {
      this.setup.configureRoster({
        choices,
        seats: [
          { id: 1, team: 1, civ: selected[1] },
          { id: 2, team: 2, civ: selected[2] },
        ],
        enabled,
        shared: this.setup.shared,
      });
    } else {
      const slots = this.root.querySelector<HTMLElement>('#setup-slots');
      slots?.replaceChildren();
    }
    const emblem = this.root.querySelector<HTMLElement>('#civ-emblem');
    if (emblem && internalName) emblem.style.backgroundImage = this.texture(`CivEmblem${internalName}`);
    const panels: Record<string, string> = { 'topbar-strip': 'Topbar', 'bottombar-strip': 'Bottombar',
      'resource-panel': 'ResourcePanel', 'menu-panel': 'MenuPanel', 'command-panel': 'CommandPanelExtended',
      'selection-panel': 'SingleSelectionPanel', 'map-panel': 'MapPanel' };
    for (const [id, suffix] of Object.entries(panels)) {
      this.root.querySelector<HTMLElement>(`#${id}`)!.style.backgroundImage = this.texture(hudStyle + suffix);
    }
    this.syncMenuButtons();
  }

  /**
   * Populate the 5-seat AoE2:DE Unranked Lobby Players table from the active
   * match roster (including 2–5 seat army matches where `civilizationSelection`
   * intentionally returns `undefined` for #374).
   */
  configureLobbyRoster(options: LobbyRosterOptions): void {
    this.setup.configureRoster(options);
  }

  /**
   * #374: an army roster keeps the seats its scenario dealt, so the
   * two-slot restart has nothing to re-deal; its actions grey out in the
   * pause menu and the end dialog under the same policy phrasing as quit.
   */
  setRestartUnavailable(reason: string): void {
    for (const button of this.root.querySelectorAll<HTMLButtonElement>('[data-menu="restart"]')) {
      button.disabled = true;
      button.title = MENU_POLICY(reason);
      button.setAttribute('aria-label', `${button.textContent?.trim() || 'Restart'}: ${button.title}`);
    }
  }

  toggleMenu(open?: boolean): void {
    const wasOpen = this.menuOpen;
    const wantOpen = open ?? !wasOpen;
    if (wantOpen) this.commandTooltip?.hide();
    if (wantOpen && !wasOpen) {
      const active = document.activeElement as HTMLElement | null;
      this.previousMenuFocus = active && active !== document.body ? active : undefined;
    }
    this.menuDialog.classList.toggle('hidden', !wantOpen);
    this.cancelResignConfirm();
    if (wantOpen && !wasOpen) {
      const target = this.menuDialog.querySelector<HTMLButtonElement>('[data-menu="cancel"]:not(:disabled)')
        ?? this.menuDialog.querySelector<HTMLButtonElement>('button:not(:disabled):not([hidden])');
      target?.focus();
    } else if (!wantOpen && wasOpen) {
      // The lab surface hangs off the pause dialog; a closed pause menu never
      // leaves it stranded open behind an invisible dialog.
      this.closeLab();
      const target = this.previousMenuFocus;
      this.previousMenuFocus = undefined;
      if (target && target.isConnected && !target.hidden && !(target as HTMLButtonElement).disabled) {
        target.focus();
      } else if (this.menuDialog.contains(document.activeElement)) {
        (document.activeElement as HTMLElement).blur();
      }
    } else if (!wantOpen) {
      this.closeLab();
    }
  }

  get resignConfirmOpen(): boolean {
    const box = this.menuDialog.querySelector<HTMLElement>('.resign-confirm');
    return !!box && !box.hidden;
  }

  openResignConfirm(): void {
    const box = this.menuDialog.querySelector<HTMLElement>('.resign-confirm');
    const stack = this.menuDialog.querySelector<HTMLElement>('.menu-stack');
    if (!box || !stack) return;
    stack.hidden = true;
    box.hidden = false;
    box.querySelector<HTMLButtonElement>('[data-resign="cancel"]')?.focus();
  }

  cancelResignConfirm(): void {
    const box = this.menuDialog.querySelector<HTMLElement>('.resign-confirm');
    const stack = this.menuDialog.querySelector<HTMLElement>('.menu-stack');
    if (box) box.hidden = true;
    if (stack) stack.hidden = false;
  }

  /**
   * Enable or disable the pause menu's Resign button (9280) with inline
   * confirmation so a player can never accidentally 1-click forfeit.
   */
  setResignEnabled(enabled: boolean, reason = 'resign is unavailable in this mode'): void {
    const button = this.menuDialog.querySelector<HTMLButtonElement>('[data-menu="resign"]');
    if (!button) return;
    button.disabled = !enabled;
    button.title = enabled
      ? 'Resign the current match (asks for confirmation first)'
      : MENU_POLICY(reason);
    button.setAttribute('aria-label', `Resign: ${button.title}`);
  }

  /**
   * Gate Save Replay (.json) controls to 2-seat solo matches so 3–5 seat army,
   * shared multiplayer, or replay playback sessions cannot export an invalid
   * 2-seat MatchRecord.
   */
  setExportReplayEnabled(enabled: boolean, reason = 'replay export is only available in 2-seat solo matches'): void {
    const menuBtn = this.menuDialog.querySelector<HTMLButtonElement>('[data-export-replay]');
    if (menuBtn) {
      menuBtn.disabled = !enabled;
      menuBtn.hidden = !enabled;
      menuBtn.title = enabled ? 'Download the current match recording as a JSON replay file' : MENU_POLICY(reason);
    }
    const endBtn = this.endDialog.querySelector<HTMLButtonElement>('[data-end="save-replay"]');
    if (endBtn) {
      endBtn.disabled = !enabled;
      endBtn.hidden = !enabled;
      endBtn.title = enabled ? 'Download the current match recording as a JSON replay file' : MENU_POLICY(reason);
    }
  }

  /**
   * #349 stage 2: Quit Current Game (9273) becomes a real action — leave for
   * the start screen, which stays a working destination — but only when the
   * app offers one: every solo launch, including pinned boards, but never
   * shared play (menu-evidence §7A/§C). The disabled
   * title keeps our policy phrasing so the greying is never read as native
   * runtime behaviour.
   */
  setQuitToStart(enabled: boolean, reason: string): void {
    const button = this.menuDialog.querySelector<HTMLButtonElement>('[data-menu="quit"]')!;
    button.disabled = !enabled;
    button.title = enabled
      ? 'Leave the match for the start screen; the match stays paused behind it (lab extension of the native action, menu-evidence §7A/§C).'
      : MENU_POLICY(reason);
    button.setAttribute('aria-label', `Quit Current Game: ${button.title}`);
  }

  get menuOpen(): boolean {
    return !this.menuDialog.classList.contains('hidden');
  }

  /**
   * The pause stack (#349): `dialogingamemenu.xaml`'s eleven named ButtonLarge
   * entries in their fixed XAML order. Labels are the owned key-value table's
   * observed English (locale ids cited inline); wiring them through
   * `import_content.py`'s hand-list is an importer change this slice does not
   * make. Every stack entry defaults Collapsed in the XAML and which the
   * engine reveals per game state is unverified (menu-evidence §1/§8), so
   * unsupported actions stay visible and greyed as our own product policy —
   * present, never removed, and never claimed as a native runtime match.
   * No heading and no Resume control: Cancel and the X close carry the old
   * dialog's resume/close semantics.
   */
  private buildPauseMenu(): void {
    const stack = this.root.querySelector<HTMLElement>('#menu-dialog .menu-stack')!;
    const policy = MENU_POLICY;
    const entry = (menu: string, label: string, reason?: string): HTMLButtonElement => {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.menu = menu;
      button.textContent = label;
      if (reason) {
        button.disabled = true;
        button.title = policy(reason);
        button.setAttribute('aria-label', `${label}: ${button.title}`);
      }
      stack.append(button);
      return button;
    };
    entry('invitations', 'Invitations', 'multiplayer invitations'); // 300008
    entry('quit', 'Quit Current Game', 'no start destination offered on this launch'); // 9273 — setQuitToStart owns this
    entry('resign', 'Resign', 'no resign flow exists yet'); // 9280
    entry('statistics', 'Statistics', 'no statistics screen'); // 9271
    entry('save', 'Save Game', 'no save system'); // 9272
    entry('load', 'Load Game', 'replays load from the lab setup surface'); // 9276
    entry('spectate', 'Spectate With CA', 'native spectator action unsupported'); // 19353
    entry('chapter', 'Save Chapter', 'no chapter system'); // 9289
    const options = document.createElement('button'); // 9274 — the existing options overlay
    options.type = 'button';
    options.dataset.options = '';
    options.textContent = this.strings.options ?? 'Options';
    stack.append(options);
    const restart = entry('restart', 'Restart'); // 9279
    restart.title = 'Restart with the same settings. Random seeds roll again; chosen seeds repeat.';
    const cancel = entry('cancel', 'Cancel'); // 19240 — the old Resume affordance
    cancel.title = 'Close the menu and resume the match';
    const lab = entry('setup', 'Game Setup (Lab)'); // our labelled entry, not a native slot
    lab.title = 'Open the lab setup surface: map, civilizations, seed, population, victory options and replay loading. Lab extension, not a native in-game menu action.';
    const close = this.root.querySelector<HTMLButtonElement>('#menu-dialog .menu-close')!; // 10824
    close.setAttribute('aria-label', this.strings.close ?? 'Close');
    close.title = close.getAttribute('aria-label')!;
    close.textContent = '×';

    // Pure-DOM inline Resign confirmation panel inside #menu-dialog (outside .menu-stack
    // so the 11 native XAML slots + lab entry order stays 100% preserved).
    const confirmBox = document.createElement('div');
    confirmBox.className = 'resign-confirm';
    confirmBox.hidden = true;
    confirmBox.setAttribute('role', 'alertdialog');
    confirmBox.setAttribute('aria-label', 'Confirm resign');
    const prompt = document.createElement('p');
    prompt.className = 'resign-confirm-text';
    prompt.textContent = 'Are you sure you want to resign?';
    const actions = document.createElement('div');
    actions.className = 'resign-confirm-actions';
    const confirmBtn = document.createElement('button');
    confirmBtn.type = 'button';
    confirmBtn.dataset.resign = 'confirm';
    confirmBtn.textContent = 'Confirm Resign';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.dataset.resign = 'cancel';
    cancelBtn.textContent = 'Cancel';
    confirmBtn.addEventListener('click', () => {
      this.callbacks.onSound('button_ui');
      this.toggleMenu(false);
      this.callbacks.onMenu('resign');
    });
    cancelBtn.addEventListener('click', () => {
      this.callbacks.onSound('button_ui');
      this.cancelResignConfirm();
    });
    actions.append(confirmBtn, cancelBtn);
    confirmBox.append(prompt, actions);
    this.menuDialog.append(confirmBox);

    // Pure-DOM one-click Save Replay (.json) footer control inside #menu-dialog.
    const exportBar = document.createElement('div');
    exportBar.className = 'menu-export-bar';
    const exportBtn = document.createElement('button');
    exportBtn.type = 'button';
    exportBtn.dataset.exportReplay = '';
    exportBtn.textContent = 'Save Replay (.json)';
    exportBtn.title = 'Download the current match recording as a JSON replay file';
    exportBtn.addEventListener('click', () => {
      this.callbacks.onSound('button_ui');
      this.callbacks.onExportReplay?.();
    });
    exportBar.append(exportBtn);
    this.menuDialog.append(exportBar);
  }

  /**
   * Static approximation of the owned pause dialog (menu-evidence §2/§9):
   * the dialog2 nine-slice frame (the same `DialogBackgroundRect` resource —
   * P1 84,133 / P2 133,84 — the yes/no dialog already imports), the large
   * button states, the close cross and the Trajan faces are all imported;
   * the shiny blur mask, `Age2SwipeEffect` entrance, `ControlDropShadowBig`
   * and the disabled/pressed border brushes are not, and no importer change
   * is made here. Falls back to the open dialog skin without them.
   */
  private stylePauseMenu(): void {
    const native = this.ui?.nativeFeedback;
    if (!native) return;
    this.menuDialog.classList.add('native-pause');
    slices(this.root.querySelector<HTMLElement>('#menu-dialog .menu-frame')!, native.confirm.frame, this.ui!);
    for (const button of this.menuDialog.querySelectorAll<HTMLButtonElement>('.menu-stack button')) {
      button.classList.add('native-button');
      buttonText(button, button.textContent!);
    }
    const close = this.menuDialog.querySelector<HTMLButtonElement>('.menu-close')!;
    close.textContent = '';
    close.style.setProperty('--menu-close-icon', `url('${this.ui!.base}${native.images.button_close_cross}')`);
  }

  /** The separate lab setup surface (#349): reachable from the pause stack's
   * labelled entry and, before a match, from the start screen's Single
   * Player — never a native in-game menu action. */
  openLab(): void {
    this.commandTooltip?.hide();
    this.setup.open();
  }

  closeLab(): void {
    this.setup.close();
  }

  get labOpen(): boolean { return this.setup.shown; }

  showMessage(text: string): void {
    const lines = this.messageBox.querySelector<HTMLElement>('.message-lines')!;
    const line = document.createElement('div');
    line.textContent = text;
    lines.append(line);
    // Bounded recent stack; expiry belongs to each line, not the whole panel.
    if (lines.children.length > 5) {
      const oldest = lines.firstElementChild as HTMLElement;
      window.clearTimeout(this.messageTimers.get(oldest));
      this.messageTimers.delete(oldest);
      oldest.remove();
    }
    this.messageBox.classList.add('show');
    lines.scrollTop = lines.scrollHeight;
    this.messageTimers.set(line, window.setTimeout(() => {
      line.remove();
      this.messageTimers.delete(line);
      this.messageBox.classList.toggle('show', lines.childElementCount > 0);
    }, 6000));
  }

  get confirmationOpen(): boolean { return this.root.querySelector<HTMLDialogElement>('#confirm-dialog')!.open; }

  get modalOpen(): boolean {
    return this.options.element.open || this.diplomacy.open || this.techtree.open || this.objectives.open
      || this.hotkeyGuide.open
      || this.confirmationOpen || this.root.querySelector<HTMLDialogElement>('#popup-dialog')!.open || this.endOpen
      || this.labOpen;
  }

  /** Errors that need acknowledgement use the owned generic OK modal. */
  showPopup(text: string): void {
    this.commandTooltip?.hide();
    const popup = this.root.querySelector<HTMLDialogElement>('#popup-dialog')!;
    popup.querySelector('#popup-message')!.textContent = text;
    popup.querySelector('button')!.textContent = this.strings.ok ?? 'OK';
    if (!popup.open) popup.showModal();
    popup.querySelector<HTMLButtonElement>('button')!.focus();
  }

  private closePopup(): void {
    const popup = this.root.querySelector<HTMLDialogElement>('#popup-dialog')!;
    if (popup.open) popup.close();
    if (popup.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  }

  showDefeat(player: ScoreRow): void {
    const army = player.team !== undefined;
    const panel = army ? document.createElement('div') : this.root.querySelector<HTMLElement>('#defeat-notification')!;
    if (army) {
      panel.dataset.player = String(player.number);
      panel.innerHTML = '<span class="defeat-civ"></span><span class="defeat-number"></span><span class="defeat-text"></span>';
    }
    const text = panel.querySelector<HTMLElement>('.defeat-text')!;
    text.textContent = (this.strings.playerDefeated ?? '%s was defeated').replace('%s', () => player.name);
    text.style.color = player.textColor;
    const badge = panel.querySelector<HTMLElement>('.defeat-number')!;
    badge.textContent = String(player.number);
    badge.style.backgroundColor = player.color;
    const civ = panel.querySelector<HTMLElement>('.defeat-civ')!;
    civ.style.backgroundImage = player.civIcon ? this.texture(player.civIcon) : 'none';
    if (army) {
      // The final tick can eliminate several seats. Each line owns its expiry.
      this.root.querySelector('#army-defeats')!.append(panel);
      this.messageTimers.set(panel, window.setTimeout(() => {
        panel.remove();
        this.messageTimers.delete(panel);
      }, 6000));
      return;
    }
    panel.hidden = false;
    window.clearTimeout(this.defeatTimer);
    this.defeatTimer = window.setTimeout(() => { panel.hidden = true; }, 6000);
  }

  confirmDelete(text: string, yes = 'Yes', no = 'No'): Promise<ConfirmationResult> {
    if (this.confirmationOpen) return Promise.resolve('aborted');
    this.commandTooltip?.hide();
    const dialog = this.root.querySelector<HTMLDialogElement>('#confirm-dialog')!;
    dialog.querySelector('#confirm-message')!.textContent = text;
    buttonText(dialog.querySelector<HTMLElement>('[data-answer="yes"]')!, yes);
    buttonText(dialog.querySelector<HTMLElement>('[data-answer="no"]')!, no);
    dialog.querySelector('[data-confirm-cancel]')!.setAttribute('aria-label', this.strings.close ?? 'Close');
    return new Promise(resolve => {
      this.resolveConfirmation = result => {
        this.resolveConfirmation = undefined;
        dialog.close();
        // Some browsers retain focus on a now-hidden dialog button when the
        // previous focus was the canvas/body. Let subsequent game keys out.
        if (dialog.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
        resolve(result);
      };
      dialog.showModal();
      dialog.focus();
    });
  }

  private applyCommandButton(element: HTMLButtonElement, button: CommandButton, blank: string): void {
    element.disabled = !button.enabled;
    element.removeAttribute('title');
    element.setAttribute('aria-label', formatCommandAriaLabel(button));
    if (button.statusKind) element.dataset.status = button.statusKind;
    else delete element.dataset.status;
    element.classList.toggle('active', Boolean(button.active));
    if (button.active !== undefined) element.setAttribute('aria-pressed', String(button.active));
    else element.removeAttribute('aria-pressed');
    element.style.backgroundImage = button.icon ? `${button.icon}, ${blank}` : blank;
    const existingCount = element.querySelector<HTMLElement>('.command-count');
    if (button.count !== undefined && button.count > 0) {
      const countText = String(button.count);
      if (existingCount) {
        existingCount.textContent = countText;
      } else {
        const badge = document.createElement('span');
        badge.className = 'command-count';
        badge.textContent = countText;
        element.appendChild(badge);
      }
    } else if (existingCount) {
      existingCount.remove();
    }
    const existingKey = element.querySelector<HTMLElement>('.hotkey');
    if (button.hotkey) {
      const label = button.hotkey.toUpperCase();
      if (existingKey) {
        existingKey.textContent = label;
      } else {
        const key = document.createElement('span');
        key.className = 'hotkey';
        key.textContent = label;
        element.appendChild(key);
      }
    } else if (existingKey) {
      existingKey.remove();
    }
    const existingMarket = element.querySelector<HTMLElement>('.market-badge');
    if (button.marketBadge) {
      const sideText = button.marketBadge.side === 'buy' ? 'BUY' : 'SELL';
      const priceText = String(button.marketBadge.gold);
      if (existingMarket) {
        existingMarket.dataset.side = button.marketBadge.side;
        const sideEl = existingMarket.querySelector<HTMLElement>('.market-side');
        const priceEl = existingMarket.querySelector<HTMLElement>('.market-price');
        if (sideEl) sideEl.textContent = sideText;
        if (priceEl) priceEl.textContent = priceText;
      } else {
        const badge = document.createElement('span');
        badge.className = 'market-badge';
        badge.dataset.side = button.marketBadge.side;
        const sideEl = document.createElement('span');
        sideEl.className = 'market-side';
        sideEl.textContent = sideText;
        const priceEl = document.createElement('span');
        priceEl.className = 'market-price';
        priceEl.textContent = priceText;
        badge.append(sideEl, priceEl);
        element.appendChild(badge);
      }
    } else if (existingMarket) {
      existingMarket.remove();
    }
    if (button.bellActive) element.dataset.bellActive = 'true';
    else delete element.dataset.bellActive;
    const existingBell = element.querySelector<HTMLElement>('.town-bell-badge');
    if (button.bellActive) {
      if (!existingBell) {
        const badge = document.createElement('span');
        badge.className = 'town-bell-badge';
        badge.textContent = 'RINGING';
        element.appendChild(badge);
      }
    } else if (existingBell) {
      existingBell.remove();
    }
    const existingGuard = element.querySelector<HTMLElement>('.command-guard-badge');
    if (button.guardBadge) {
      element.dataset.guardBadge = button.guardBadge.toLowerCase();
      if (existingGuard) {
        existingGuard.textContent = button.guardBadge;
      } else {
        const badge = document.createElement('span');
        badge.className = 'command-guard-badge';
        badge.textContent = button.guardBadge;
        element.appendChild(badge);
      }
    } else {
      delete element.dataset.guardBadge;
      if (existingGuard) existingGuard.remove();
    }
  }

  hideCommandTooltip(): void {
    this.commandTooltip?.hide();
  }

  setCommands(buttons: CommandButton[]): void {
    const signature = JSON.stringify(buttons);
    if (signature === this.lastCommandSignature) return;
    this.lastCommandSignature = signature;
    const placed = placeCommands(buttons);
    const layout = placed.map(button => button?.id ?? '').join('|');
    const blank = this.texture('ButtonCmdIconNormal');
    if (layout === this.lastCommandLayout && this.commandGrid.childElementCount === placed.length) {
      for (const button of placed) {
        if (!button) continue;
        const element = this.buttons.get(button.id);
        if (element) this.applyCommandButton(element, button, blank);
      }
    } else {
      this.lastCommandLayout = layout;
      this.commandGrid.replaceChildren();
      this.buttons.clear();
      // Every cell is rendered, empty ones as a spacer, so a button's cell is
      // its position on screen and not its rank in the list.
      for (const button of placed) {
        if (!button) {
          const spacer = document.createElement('div');
          spacer.className = 'command-cell';
          this.commandGrid.appendChild(spacer);
          continue;
        }
        const element = document.createElement('button');
        element.type = 'button';
        element.className = 'command-button';
        element.dataset.command = button.id;
        this.applyCommandButton(element, button, blank);
        element.addEventListener('pointerenter', () => this.commandTooltip.showFor(button.id));
        element.addEventListener('pointerleave', () => {
          if (this.commandTooltip.activeCommandId === button.id) this.commandTooltip.hide();
        });
        this.commandGrid.appendChild(element);
        this.buttons.set(button.id, element);
      }
    }
    this.commandTooltip.sync(placed);
  }

  /**
   * Inline placement for one of the selection panel's widgets, measured from
   * `BackgroundRight`'s top-left -- which is our `#selection-panel` element,
   * because its art is that widget's own (issue #64). Nothing when there is
   * no widget data: the open fallback keeps its flex layout.
   */
  private placedStyle(name: string): string {
    const box = widgetBox(this.ui?.layouts.commandpanel, 'BackgroundRight', name);
    return box ? placedBoxStyle(box) : '';
  }

  setSelection(info: SelectionInfo | undefined): void {
    const selectionIdentity = !info
      ? ''
      : info.members
        ? `g:${info.members.map(m => `${m.id}:${m.icon ?? ''}`).join(',')}`
        : `s:${info.name}:${info.icon ?? ''}`;
    if (selectionIdentity !== this.lastSelectionIdentity) {
      this.lastSelectionIdentity = selectionIdentity;
      this.commandTooltip?.hide();
    }
    this.setTrainingQueue(info?.trainingQueue, info?.progress?.name !== undefined);
    const activeFill = this.root.querySelector<HTMLElement>('.production-progress');
    if (activeFill) {
      const nextWidth = `${Math.max(0, Math.min(1, info?.progress?.fraction ?? 0)) * 100}%`;
      if (activeFill.style.width !== nextWidth) activeFill.style.width = nextWidth;
    }
    // The parchment is always there in the reference; only what is written
    // on it comes and goes. The open fallback, with no art, hides the panel.
    const panel = this.root.querySelector<HTMLElement>('#selection-panel')!;
    const placed = widgetBox(this.ui?.layouts.commandpanel, 'BackgroundRight', 'Clipped') !== undefined;
    if (this.lastSelectionPanelPlaced !== placed) {
      this.lastSelectionPanelPlaced = placed;
      panel.classList.toggle('placed', placed);
    }
    const nextDisplay = info || placed ? '' : 'none';
    if (this.lastSelectionPanelDisplay !== nextDisplay) {
      this.lastSelectionPanelDisplay = nextDisplay;
      panel.style.display = nextDisplay;
    }
    this.setGarrisonPanel(
      info && (!info.members || info.members.length <= 1) ? info.garrison : undefined,
      Boolean(info?.progress || info?.trainingQueue),
      placed,
    );
    if (!info) {
      if (this.lastSelectionContentSignature !== '') {
        this.lastSelectionContentSignature = '';
        this.selectionPanel.innerHTML = '';
      }
      return;
    }
    const contentSignature = selectionContentSignature(info, placed);
    if (contentSignature === this.lastSelectionContentSignature) return;
    this.lastSelectionContentSignature = contentSignature;
    // A group is shown as its members, not as whichever of them happens to be
    // first: one portrait per selected unit, each with what is left of it.
    if (info.members && info.members.length > 1) {
      // Placed inside the parchment: runs from `ObjectImage`'s top-left to
      // `ObjectOwnerNameCulture`'s right margin (matching #437, never `Clipped`'s
      // right edge across the bezel) and clears the bottom bezel (#448).
      // Like native AoE2:DE, the first portrait tile wears the total selection count.
      const gridBox = multiSelectionGridBox(
        widgetBox(this.ui?.layouts.commandpanel, 'BackgroundRight', 'Clipped'),
        widgetBox(this.ui?.layouts.commandpanel, 'BackgroundRight', 'ObjectImage'),
        widgetBox(this.ui?.layouts.commandpanel, 'BackgroundRight', 'ObjectOwnerNameCulture'),
        this.ui?.layouts.commandpanel?.viewPort?.height,
      );
      const grid = gridBox ? placedBoxStyle(gridBox) : '';
      const totalCount = Math.max(info.members.length, info.totalCount ?? info.members.length);
      this.selectionPanel.innerHTML = `
        <div class="placed-box" style="${grid}">
        <div class="selection-grid">
          ${info.members.map((member, index) => `
            <button class="selection-member${index === 0 ? ' selection-member-first' : ''}" data-id="${member.id}" title="${selectionMemberTooltip(member.name)}">
              <span class="member-portrait" style="background-image:${member.icon ?? 'none'}"></span>
              ${index === 0 ? `<span class="selection-count" aria-label="${totalCount} selected">${totalCount}</span>` : ''}
              <span class="member-hp"><span class="member-hp-fill" style="width:${
                (Math.max(0, Math.min(1, member.maxHp > 0 ? member.hp / member.maxHp : 0)) * 100).toFixed(1)
              }%;${member.hpColor ? `background:${member.hpColor}` : ''}"></span></span>
            </button>`).join('')}
        </div>
        </div>`;
      for (const button of this.selectionPanel.querySelectorAll<HTMLElement>('.selection-member')) {
        const id = Number(button.dataset.id);
        const member = info.members.find(m => m.id === id);
        attachControlGroupBadge(button, member?.controlGroup);
        button.addEventListener('click', event => {
          if (Number.isFinite(id)) {
            this.callbacks.onSelectMember(id, {
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              shiftKey: event.shiftKey,
            });
          }
        });
      }
      return;
    }
    const roundedMaxHp = info.maxHp !== undefined ? Math.round(info.maxHp) : 0;
    const health = info.hp !== undefined && info.maxHp !== undefined && roundedMaxHp > 0;
    const fraction = health ? Math.max(0, Math.min(1, info.hp! / info.maxHp!)) : 0;
    const hpText = health ? formatSelectionHp(info.hp!, info.maxHp!) : '';
    const ownerStyle = info.ownerColor ? ` style="color:${escapeSelectionHtml(info.ownerColor)}"` : '';
    const ownerHtml = info.ownerLabel
      ? `<div class="object-owner"${ownerStyle}>${escapeSelectionHtml(info.ownerLabel)}</div>`
      : '';
    if (!placed) {
      this.selectionPanel.innerHTML = `
        ${ownerHtml}
        <div class="portrait" style="background-image:${info.icon ?? 'none'}"></div>
        <div class="object-info">
          <div class="object-name">${info.name}</div>
          ${health ? `
          <div class="hp-bar"><div class="hp-fill" style="width:${(fraction * 100).toFixed(1)}%;${info.hpColor ? `background:${info.hpColor}` : ''}"></div></div>
          <div class="object-hp">${hpText}</div>` : ''}
          ${info.details.map(line => `<div class="object-detail">${line}</div>`).join('')}
        </div>
        ${info.stats?.length ? `<div class="object-stats">${info.stats.map(stat => `
          <div class="stat" title="${stat.title}"><span class="stat-value">${stat.title}: ${stat.value}</span></div>`).join('')}</div>` : ''}
        ${info.progress ? `<div class="object-progress">
          <div class="progress-label">${info.progress.label}${info.progress.name ? `<br>${info.progress.name}` : ''}</div>
          <div class="progress-bar"><div class="progress-fill" style="width:${(info.progress.fraction * 100).toFixed(1)}%"></div></div>
        </div>` : ''}`;
      attachControlGroupBadge(this.selectionPanel.querySelector('.portrait'), info.controlGroup);
      return;
    }
    // Each piece where the reference's `Clipped` area puts it: the name above
    // the portrait, the hit-point bar under it with the number beneath, the
    // owner's line in the top-right (`ObjectOwnerNameCulture`), any extra
    // status detail beneath it (`ObjectOwnerStance`), and the training or
    // research bar where `StatusLabel` and `Progress` sit. While a progress is
    // showing the status detail takes its own row below the Progress bar
    // (#437): the stance row is the StatusLabel's, and a long right-aligned
    // line there runs straight across `Creating %` / `Researching %`. That
    // row is bounded at the owner line's right margin — the Clipped edge
    // runs on across the dark bezel (#437 QA).
    const at = (name: string): string => `class="placed-box" style="${this.placedStyle(name)}`;
    const detailWidget = info.ownerLabel ? 'ObjectOwnerStance' : 'ObjectOwnerNameCulture';
    const detailBox = info.details.length && info.progress
      ? detailBoxBelowProgress(
        widgetBox(this.ui?.layouts.commandpanel, 'BackgroundRight', 'Clipped'),
        widgetBox(this.ui?.layouts.commandpanel, 'BackgroundRight', 'Progress'),
        widgetBox(this.ui?.layouts.commandpanel, 'BackgroundRight', 'ObjectOwnerNameCulture'),
      )
      : undefined;
    const detailAt = detailBox
      ? `class="placed-box" style="${placedBoxStyle(detailBox)}`
      : at(detailWidget);
    this.selectionPanel.innerHTML = `
      <div ${at('ObjectName')}"><div class="object-name">${info.name}</div></div>
      <div ${at('ObjectImage')}"><div class="portrait" style="background-image:${info.icon ?? 'none'}"></div></div>
      ${health ? `
      <div ${at('HPProgress')}"><div class="hp-bar"><div class="hp-fill" style="width:${(fraction * 100).toFixed(1)}%;${info.hpColor ? `background:${info.hpColor}` : ''}"></div></div></div>
      <div ${at('ObjectHealth')}"><div class="object-hp">${hpText}</div></div>` : ''}
      ${info.ownerLabel ? `<div ${at('ObjectOwnerNameCulture')}">${ownerHtml}</div>` : ''}
      ${info.details.length ? `<div ${detailAt}"><div class="object-detail${detailBox ? ' below-progress' : ''}">${info.details.join(' · ')}</div></div>` : ''}
      ${info.stats?.length ? `<div ${at('ObjectStats')}"><div class="object-stats">${info.stats.map(stat => `
        <div class="stat" title="${stat.title}"><span class="stat-icon" style="background-image:${this.ui ? `url('${this.ui.base}${stat.icon}')` : 'none'}"></span><span class="stat-value">${stat.value}</span></div>`).join('')}</div></div>` : ''}
      ${info.progress ? `
        <div ${at('StatusLabel')}"><div class="progress-label${info.progress.name ? ' training-status' : ''}">${info.progress.label}${info.progress.name ? `<br>${info.progress.name}` : ''}</div></div>
        <div ${at('Progress')}"><div class="progress-bar"><div class="progress-fill" style="width:${(info.progress.fraction * 100).toFixed(1)}%"></div></div></div>` : ''}
    `;
    attachControlGroupBadge(this.selectionPanel.querySelector('.portrait'), info.controlGroup);
  }

  private setTrainingQueue(queue: SelectionInfo['trainingQueue'], showActive: boolean): void {
    const signature = JSON.stringify([queue ?? null, showActive]);
    if (signature === this.lastQueueSignature) return;
    this.lastQueueSignature = signature;
    const row = this.root.querySelector<HTMLElement>('#training-queue')!;
    const active = this.root.querySelector<HTMLElement>('#training-active')!;
    row.replaceChildren();
    active.replaceChildren();
    const research = queue?.research ?? [];
    const entries = queue?.entries ?? [];
    const reseed = queue?.reseed && queue.reseed.count > 0 ? queue.reseed : undefined;
    const activeKind: 'train' | 'research' | undefined = !queue || (!entries.length && !research.length)
      ? undefined
      : queue.activeKind ?? (research.length ? 'research' : 'train');
    const waitingTotal = entries.length + research.length - (activeKind ? 1 : 0);
    row.hidden = !queue || (waitingTotal <= 0 && !reseed);
    active.hidden = !queue || !activeKind || !showActive;
    if (!queue || (!entries.length && !research.length && !reseed)) return;
    const layout = this.ui?.layouts.commandpanel;
    const anchor = widgetBox(layout, 'BackgroundRight', 'QueueButtons');
    const progress = widgetBox(layout, 'BackgroundRight', 'Progress');
    const status = widgetBox(layout, 'BackgroundRight', 'StatusLabel');
    const clip = widgetBox(layout, 'BackgroundRight', 'Clipped');
    // The supplied 2000x1125 DE capture measures 36px portraits (70 reference
    // pixels), touching, 2px below Progress. QueueButtons itself has no size.
    if (anchor && progress && clip) {
      row.style.left = `calc(${progress.left + anchor.left - clip.left}px * var(--ui-scale))`;
      row.style.top = `calc(${progress.top + progress.height + 4 + anchor.top - clip.top}px * var(--ui-scale))`;
      row.style.width = `calc(${clip.left + clip.width - progress.left}px * var(--ui-scale))`;
      if (status) {
        active.style.left = `calc(${progress.left}px * var(--ui-scale))`;
        active.style.top = `calc(${status.top}px * var(--ui-scale))`;
      }
    }
    const portrait = (entry: { kind: string; name: string; icon?: string }, index: number, count = 1,
      cancelLabel = queue.cancelLabel, cancel: (shift: boolean) => void = () => this.callbacks.onCancelTraining(queue.buildingId, index),
      alwaysShowCount = false): HTMLButtonElement => {
      const button = document.createElement('button');
      button.className = 'production-portrait command-button';
      button.dataset.index = String(index);
      button.dataset.kind = entry.kind;
      button.title = formatQueueCancelTooltip(entry.name, count);
      button.setAttribute('aria-label', button.title);
      button.style.backgroundImage = entry.icon
        ? `${entry.icon}, ${this.texture('ButtonCmdIconNormal')}` : this.texture('ButtonCmdIconNormal');
      if (!entry.icon) button.textContent = entry.name;
      if (count > 1 || alwaysShowCount) {
        const number = document.createElement('span');
        number.className = 'queue-count';
        number.textContent = String(count);
        button.appendChild(number);
      }
      button.addEventListener('click', event => {
        this.callbacks.onSound('button_ui');
        cancel(event.shiftKey);
      });
      return button;
    };
    const hasValidOrder = Boolean(
      queue.order && queue.order.length === entries.length + research.length,
    );
    let trainCursor = 0;
    let researchCursor = 0;
    if (showActive && activeKind) {
      const headIsResearch = activeKind === 'research' && research.length > 0;
      const current = headIsResearch ? research[0] : undefined;
      const button = current
        ? portrait({ kind: 'research', ...current }, 0, 1, current.cancelLabel,
          () => this.callbacks.onCancelResearch?.(queue.buildingId, 0))
        : portrait(entries[0], 0);
      if (headIsResearch) researchCursor = 1;
      else trainCursor = 1;
      const fill = document.createElement('span');
      fill.className = 'production-progress';
      button.appendChild(fill);
      active.appendChild(button);
    } else if (activeKind === 'research' && research.length > 0) {
      researchCursor = 1;
    } else if (activeKind === 'train' && entries.length > 0) {
      trainCursor = 1;
    }
    if (hasValidOrder && queue.order) {
      const startSlot = activeKind ? 1 : 0;
      for (let slot = startSlot; slot < queue.order.length;) {
        if (queue.order[slot] === 'research') {
          const idx = researchCursor++;
          const entry = research[idx];
          if (entry) {
            const button = portrait({ kind: 'research', ...entry }, idx, 1, entry.cancelLabel,
              () => this.callbacks.onCancelResearch?.(queue.buildingId, idx));
            button.classList.add('research-portrait');
            row.appendChild(button);
          }
          slot++;
        } else {
          const startTrain = trainCursor;
          const entry = entries[startTrain];
          if (!entry) { slot++; continue; }
          let runLength = 1;
          trainCursor++;
          while (
            slot + runLength < queue.order.length
            && queue.order[slot + runLength] === 'train'
            && entries[trainCursor]?.kind === entry.kind
          ) {
            runLength++;
            trainCursor++;
          }
          const button = portrait(entry, startTrain, runLength);
          button.classList.add('training-portrait');
          row.appendChild(button);
          slot += runLength;
        }
      }
    } else {
      for (let index = researchCursor; index < research.length; index++) {
        const entry = research[index];
        const button = portrait({ kind: 'research', ...entry }, index, 1, entry.cancelLabel,
          () => this.callbacks.onCancelResearch?.(queue.buildingId, index));
        button.classList.add('research-portrait');
        row.appendChild(button);
      }
      // Batch counts and cancellation targets here describe the waiting units
      // in the row, preserving order across mixed runs.
      for (let index = trainCursor; index < entries.length;) {
        const entry = entries[index];
        let end = index + 1;
        while (end < entries.length && entries[end].kind === entry.kind) end++;
        const button = portrait(entry, index, end - index);
        button.classList.add('training-portrait');
        row.appendChild(button);
        index = end;
      }
    }
    if (reseed) {
      const button = portrait(
        { kind: 'farm-reseed', name: reseed.name, icon: reseed.icon },
        0,
        reseed.count,
        reseed.cancelLabel,
        shift => this.callbacks.onCancelReseed?.(queue.buildingId, shift),
        true,
      );
      button.classList.add('reseed-portrait');
      row.appendChild(button);
    }
  }

  private setGarrisonPanel(
    garrison: SelectionInfo['garrison'],
    hasProduction: boolean,
    placed: boolean,
  ): void {
    const container = this.root.querySelector<HTMLElement>('#garrison-panel');
    if (!container) return;
    const signature = JSON.stringify([garrison ?? null, hasProduction, placed]);
    if (signature === this.lastGarrisonSignature) return;
    this.lastGarrisonSignature = signature;
    container.replaceChildren();
    if (!garrison || !garrison.units.length) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    if (placed) {
      container.style.left = hasProduction ? 'calc(760px * var(--ui-scale))' : 'calc(410px * var(--ui-scale))';
      container.style.top = 'calc(192px * var(--ui-scale))';
      container.style.width = hasProduction ? 'calc(540px * var(--ui-scale))' : 'calc(890px * var(--ui-scale))';
    } else {
      container.style.left = '';
      container.style.top = '';
      container.style.width = '';
    }
    const blank = this.texture('ButtonCmdIconNormal');
    for (const unit of garrison.units) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'garrison-unit selection-member';
      button.dataset.unitId = String(unit.id);
      button.dataset.kind = unit.kind;
      const hpText = formatSelectionHp(unit.hp, unit.maxHp);
      button.title = `${unit.name} (${hpText})\n${garrison.ungarrisonLabel}`;
      button.setAttribute('aria-label', `${unit.name} (${hpText}) — ${garrison.ungarrisonLabel}`);
      const portrait = document.createElement('span');
      portrait.className = 'member-portrait';
      portrait.style.backgroundImage = unit.icon
        ? (blank !== 'none' ? `${unit.icon}, ${blank}` : unit.icon)
        : blank;
      if (!unit.icon) {
        const fallback = document.createElement('span');
        fallback.className = 'garrison-unit-fallback';
        fallback.textContent = unit.name;
        portrait.appendChild(fallback);
      }
      const hpBar = document.createElement('span');
      hpBar.className = 'member-hp';
      const hpFill = document.createElement('span');
      hpFill.className = 'member-hp-fill';
      const pct = Math.max(0, Math.min(1, unit.maxHp > 0 ? unit.hp / unit.maxHp : 0)) * 100;
      hpFill.style.width = `${pct.toFixed(1)}%`;
      if (unit.hpColor) hpFill.style.background = unit.hpColor;
      hpBar.appendChild(hpFill);
      button.append(portrait, hpBar);
      button.addEventListener('click', () => {
        this.callbacks.onSound('button_ui');
        this.callbacks.onUngarrisonUnit?.(garrison.buildingId, unit.id);
      });
      container.appendChild(button);
    }
  }

  /**
   * The score panel (scorepanel.json): one row per player, anchored to the
   * bottom-right of a 400x400 `Surround` whose bottom edge is at y=1800 and
   * whose `FontsHolder` anchor sits 20 in from the right and 30 up from the
   * bottom, in a 48pt face (issue #67). The rows stack upward from there.
   */
  updateSpectator(model: SpectatorHeaderModel | undefined): void {
    const bar = this.root.querySelector<HTMLElement>('#spectator-bar')!;
    const signature = JSON.stringify(model ?? null);
    if (signature === this.lastSpectatorSignature) return;
    this.lastSpectatorSignature = signature;
    bar.hidden = !model;
    this.root.classList.toggle('spectator-mode', Boolean(model));
    if (!model) return;
    bar.querySelector<HTMLElement>('[data-spectator-mode]')!.textContent = `${model.modeLabel} · Read-only`;
    for (const seat of [1, 2] as const) {
      const info = model.seats[seat];
      const container = bar.querySelector<HTMLElement>(`[data-spectator-seat="${seat}"]`)!;
      const name = container.querySelector<HTMLElement>('.spectator-seat-name')!;
      name.textContent = `P${seat} ${info.name}`;
      name.style.color = info.color;
      container.querySelector<HTMLElement>('.spectator-seat-meta')!.textContent = `${info.score} · ${info.ageName}`;
      const ai = container.querySelector<HTMLElement>('.spectator-seat-ai')!;
      ai.hidden = !info.aiBadge;
      ai.textContent = info.aiBadge ?? '';
      if (info.aiPhase) ai.dataset.phase = info.aiPhase;
      else delete ai.dataset.phase;
    }
    for (const button of bar.querySelectorAll<HTMLButtonElement>('[data-perspective]')) {
      const active = button.dataset.perspective === String(model.perspective);
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    }
  }

  updateScore(rows: ScoreRow[]): void {
    const panel = this.root.querySelector<HTMLElement>('#score-panel')!;
    const signature = JSON.stringify(rows);
    if (panel.dataset.signature === signature) return;
    panel.dataset.signature = signature;
    panel.style.backgroundImage = this.texture('BlackPanel_CC');
    const totals = scoreTeamTotals(rows);
    panel.classList.toggle('team-match', totals.length > 0);
    const teamLabel = this.strings.team ?? 'Team';
    const alliesLabel = this.strings.allies ?? 'Allies';
    const enemiesLabel = this.strings.enemies ?? 'Enemies';
    const viewerTeam = rows.find(row => row.own)?.team ?? rows.find(row => row.allied)?.team;
    panel.replaceChildren();
    const renderRow = (row: ScoreRow, container: HTMLElement) => {
      const line = document.createElement('div');
      line.className = 'score-row';
      line.dataset.player = String(row.number);
      line.classList.toggle('defeated', !!row.defeated);
      line.classList.toggle('own', !!row.own);
      if (row.scoreTooltip) {
        line.title = row.scoreTooltip;
        line.setAttribute('aria-label', row.scoreTooltip);
      }
      if (row.defeated) {
        line.title = (this.strings.playerDefeated ?? '%s was defeated').replace('%s', () => row.name);
      }
      const cell = (className: string, text = '') => {
        const span = document.createElement('span');
        span.className = className;
        span.textContent = text;
        line.append(span);
        return span;
      };
      cell('score-badge', String(row.number)).style.backgroundColor = row.color;
      if (row.team !== undefined) {
        const isAlly = row.allied ?? (row.own === true || (viewerTeam !== undefined && row.team === viewerTeam));
        const isEnemy = row.allied === false || (!isAlly && viewerTeam !== undefined);
        line.dataset.team = String(row.team);
        line.classList.toggle('ally', isAlly);
        line.classList.toggle('enemy', isEnemy);
        if (isAlly || isEnemy) line.dataset.stance = isAlly ? 'ally' : 'enemy';
        const teamBadge = cell('score-team', `[${row.team}]`);
        const stanceNote = isAlly ? ` (${alliesLabel})` : isEnemy ? ` (${enemiesLabel})` : '';
        teamBadge.title = `${teamLabel} ${row.team}${stanceNote}`;
        const name = cell('score-name', row.name);
        name.style.color = row.textColor;
        if (row.civilization) {
          const civLabel = cell('score-civ-name', row.civilization);
          civLabel.title = row.civilization;
        }
        if (row.civIcon) {
          const civIcon = cell('score-civ');
          civIcon.style.backgroundImage = this.texture(row.civIcon);
          if (row.civilization) civIcon.title = row.civilization;
        }
        if (row.score !== undefined) cell('score-value', String(row.score));
      } else {
        const name = cell('score-name', row.name);
        name.style.color = row.textColor;
        if (row.score !== undefined) name.append(`: ${row.score}`);
        if (row.civIcon) cell('score-civ').style.backgroundImage = this.texture(row.civIcon);
      }
      cell('score-age').style.backgroundImage = this.texture(`PlayerAge${row.age + 1}Icon`);
      container.append(line);
    };
    const orderedTotals = [...totals].sort((a, b) => {
      if (viewerTeam !== undefined) {
        const aRank = a.team === viewerTeam ? 0 : 1;
        const bRank = b.team === viewerTeam ? 0 : 1;
        if (aRank !== bRank) return aRank - bRank;
      }
      return a.team - b.team;
    });
    for (const { team, total } of orderedTotals) {
      const group = document.createElement('div');
      group.className = 'score-team-group';
      group.dataset.team = String(team);
      const isAllyTeam = viewerTeam !== undefined ? team === viewerTeam : undefined;
      if (isAllyTeam !== undefined) {
        group.classList.add(isAllyTeam ? 'ally' : 'enemy');
        group.dataset.stance = isAllyTeam ? 'ally' : 'enemy';
      }
      const header = document.createElement('div');
      header.className = 'score-team-total';
      const stanceTag = isAllyTeam === true ? ` (${alliesLabel})` : isAllyTeam === false ? ` (${enemiesLabel})` : '';
      header.textContent = `[${team}] ${teamLabel} ${team}${stanceTag}: ${total}`;
      group.append(header);
      rows.filter(row => row.team === team).forEach(row => renderRow(row, group));
      panel.append(group);
    }
    rows.filter(row => row.team === undefined).forEach(row => renderRow(row, panel));
  }

  private setResourceText(element: HTMLElement, text: string, size?: number): void {
    const style = this.sdfStyles.get(element)!;
    this.sdfLabels.set(element, text, size ?? style.size, style.outline, style.color, style.treatment);
  }

  updateResources(state: ReadonlyGameState, player: PlayerId, status?: ResourceStatus): void {
    const p = seatValue(state.players, player);
    const scale = Math.max(0.24, Math.min(innerHeight / 2160, innerWidth / REFERENCE_WIDTH));
    const dpr = devicePixelRatio;
    // A DPR change can occur when moving the window between screens, without resize.
    this.sdfLabels.resize(scale, dpr);
    const statusSig = status
      ? `${status.workers.wood},${status.workers.food},${status.workers.gold},${status.workers.stone},${status.villagers},${status.idle},${status.ageName},${status.ageShield},${status.ageProgress}`
      : '';
    const resSig = `${state.tick}|${player}|${p.wood},${p.food},${p.gold},${p.stone},${p.population},${p.populationCap},${p.age}|${statusSig}|${scale}|${dpr}`;
    if (this.lastResourcesState === state && this.lastResourcesSignature === resSig) return;
    this.lastResourcesState = state;
    this.lastResourcesSignature = resSig;

    const ecoTooltips = resourceSlotTooltips(state, player);
    for (const resource of ['wood', 'food', 'gold', 'stone'] as const) {
      this.setResourceText(this.resourceValues[resource], String(p[resource]));
      const slot = this.root.querySelector<HTMLElement>(`.resource-slot[data-resource="${resource}"]`);
      if (slot && slot.title !== ecoTooltips[resource]) slot.title = ecoTooltips[resource];
    }
    this.setResourceText(this.resourceValues.population, `${p.population}/${p.populationCap}`);
    const eco = (this.ecoHealth ??= new EcoHealthTracker()).update(state, player);
    const popValueEl = this.resourceValues.population;
    if (popValueEl) {
      popValueEl.classList.toggle('pop-housed', eco.housed);
      if (popValueEl.title !== eco.tooltip) popValueEl.title = eco.tooltip;
      const popSlot = popValueEl.closest<HTMLElement>('.resource-slot');
      if (popSlot) {
        popSlot.classList.toggle('pop-housed', eco.housed);
        if (popSlot.title !== eco.tooltip) popSlot.title = eco.tooltip;
      }
    }
    if (!status) return;
    // The reference writes a 0 rather than leaving the corner blank, and
    // under the population icon it writes how many villagers there are.
    for (const resource of ['wood', 'food', 'gold', 'stone'] as const) {
      const count = this.root.querySelector<HTMLElement>(`[data-workers="${resource}"]`);
      const next = String(status.workers[resource]);
      if (count && count.textContent !== next) count.textContent = next;
    }
    const villagers = this.root.querySelector<HTMLElement>('[data-workers="villagers"]');
    const nextVillagers = String(status.villagers);
    if (villagers && villagers.textContent !== nextVillagers) villagers.textContent = nextVillagers;
    const idleBanners = describeIdleHudBanners(state, player, status.idle);
    const idle = this.root.querySelector<HTMLElement>('[data-workers="idle"]');
    if (idle) {
      const nextIdle = status.idle ? String(status.idle) : '';
      if (idle.textContent !== nextIdle) idle.textContent = nextIdle;
      idle.classList.toggle('idle-alert', idleBanners.villagers.alert);
    }
    const idleButton = this.root.querySelector<HTMLButtonElement>('.idle-villager');
    if (idleButton) {
      idleButton.classList.toggle('idle-alert', idleBanners.villagers.alert);
      idleButton.classList.toggle('idle-calm', idleBanners.villagers.dimmed);
      const nextIdleV = String(idleBanners.villagers.count);
      const nextIdleM = String(idleBanners.military.count);
      if (idleButton.dataset.idleVillagers !== nextIdleV) idleButton.dataset.idleVillagers = nextIdleV;
      if (idleButton.dataset.idleMilitary !== nextIdleM) idleButton.dataset.idleMilitary = nextIdleM;
      if (idleButton.title !== idleBanners.combinedTooltip) {
        idleButton.title = idleBanners.combinedTooltip;
        idleButton.setAttribute('aria-label', idleBanners.combinedTooltip);
      }
    }
    if (this.lastAgeShield !== status.ageShield) {
      this.lastAgeShield = status.ageShield;
      const shield = this.root.querySelector<HTMLElement>('[data-age-shield]');
      if (shield) shield.style.backgroundImage = this.texture(status.ageShield);
    }
    const text = this.root.querySelector<HTMLElement>('[data-age-text]');
    const advancing = activeAgeAdvance(state, player);
    if (text) {
      // #440: the 29-31 char advancing banners are wider than the AgeBar at
      // the AgeTextLabel's own 44 pt and clip at both ends, so the PointSize
      // is fitted to the bar's own width with clear margins either side.
      const banner = formatAgeBannerText(state, player, status.ageName);
      const base = this.sdfStyles.get(text)?.size ?? AGE_BANNER_POINT_SIZE;
      this.setResourceText(text, banner, fittedAgeBannerPointSize(
        banner, this.ui?.sdfFont,
        widgetBox(this.ui?.layouts.resourcepanel, 'Background', 'AgeBar')?.width, base));
    }
    const ageBar = this.root.querySelector<HTMLElement>('.age-bar');
    if (ageBar) {
      ageBar.classList.toggle('age-advancing', advancing !== undefined);
      const nextAgeTitle = formatAgeBannerTooltip(state, player);
      if (ageBar.title !== nextAgeTitle) ageBar.title = nextAgeTitle;
    }
    const fill = this.root.querySelector<HTMLElement>('.age-fill');
    const progress = advancing ? advancing.fraction : status.ageProgress;
    if (fill) {
      const nextWidth = `${(Math.max(0, Math.min(1, progress)) * 100).toFixed(1)}%`;
      if (fill.style.width !== nextWidth) fill.style.width = nextWidth;
    }
  }

  showEnd(outcome: MatchOutcome, army: boolean, summary?: PostGameSummary): void {
    this.commandTooltip?.hide();
    this.resolveConfirmation?.('aborted');
    this.closePopup();
    // Apply the official AoE2:DE Statistics Screen chrome to both 1v1 and
    // multi-seat army matches; keep live defeat notices visible above the backdrop.
    if (army) {
      const defeats = this.root.querySelector('#army-defeats');
      if (defeats) this.endDialog.append(defeats);
    }
    this.endDialog.dataset.outcome = outcome;
    placeEndScreen(this.root, this.ui, outcome === 'victory');
    const titleEl = this.endDialog.querySelector('#end-title');
    if (titleEl) {
      titleEl.textContent = outcome === 'draw' ? 'DRAW' : outcome === 'victory' ? 'VICTORY' : 'DEFEAT';
    }
    const subtitleEl = this.endDialog.querySelector<HTMLElement>('#end-subtitle');
    if (subtitleEl) {
      subtitleEl.textContent = outcome === 'draw'
        ? this.strings.gameDraw ?? 'The match is a draw.'
        : outcome === 'victory'
          ? this.strings.victoryTitle ?? 'You are victorious!'
          : this.strings.defeatTitle ?? 'You have been defeated!';
    }
    const summaryEl = this.endDialog.querySelector<HTMLElement>('.end-summary');
    if (summaryEl) {
      if (summary) renderPostGameSummary(summaryEl, summary, { onSound: () => this.callbacks.onSound('button_ui') });
      else { summaryEl.hidden = true; summaryEl.textContent = ''; }
    }
    buttonText(this.endDialog.querySelector<HTMLElement>('[data-end="return"]')!, this.strings.returnToMap ?? 'Return to Map');
    const restartBtn = this.endDialog.querySelector<HTMLElement>('[data-end="restart"]');
    if (restartBtn) buttonText(restartBtn, this.strings.playAgain ?? 'Play Again');
    buttonText(this.endDialog.querySelector<HTMLElement>('[data-end="leave"]')!, this.strings.leaveMap ?? 'Leave Map');
    const saveReplayBtn = this.endDialog.querySelector<HTMLElement>('[data-end="save-replay"]');
    if (saveReplayBtn) buttonText(saveReplayBtn, 'Save Replay (.json)');
    if (!this.endOpen) (this.endDialog as HTMLDialogElement).showModal();
    this.endDialog.focus();
    this.stopEmbers?.();
    if (this.ui?.nativeFeedback) this.stopEmbers = animateEmbers(this.endDialog.querySelector('canvas')!);
  }

  get endOpen(): boolean { return (this.endDialog as HTMLDialogElement).open; }

  hideEnd(): void {
    const notices = this.endDialog.querySelector('#army-defeats');
    if (notices) this.root.append(notices);
    this.stopEmbers?.(); this.stopEmbers = undefined;
    if (this.endOpen) (this.endDialog as HTMLDialogElement).close();
    if (this.endDialog.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
  }

  updateProduction(items: ProductionItem[]): void {
    const len = items.length;
    let blocked = false;
    for (let i = 0; i < len; i++) {
      if (items[i].blocked) { blocked = true; break; }
    }
    const warningMessage = this.strings.productionHoused ?? 'You need more houses to continue unit production.';
    if (this.lastProductionBlocked !== blocked || this.lastProductionWarningText !== warningMessage) {
      this.lastProductionBlocked = blocked;
      this.lastProductionWarningText = warningMessage;
      const warning = (this.prodWarningEl ??= this.root.querySelector<HTMLElement>('#production-warning'));
      if (warning) {
        warning.hidden = !blocked;
        const textEl = (this.prodWarningTextEl ??= warning.querySelector<HTMLElement>('.warning-text'));
        if (textEl && textEl.textContent !== warningMessage) textEl.textContent = warningMessage;
      }
      const popVal = (this.prodPopValueEl ??= this.root.querySelector<HTMLElement>('[data-value="population"]'));
      popVal?.classList.toggle('production-blocked', blocked);
      const popFlash = (this.prodPopFlashEl ??= this.root.querySelector<HTMLElement>('#population-flash'));
      if (popFlash) popFlash.hidden = !blocked;
    }

    if (len === 0) {
      if (this.lastProductionStructure === '' && this.productionSignature === '[]') return;
      this.productionSignature = '[]';
      this.lastProductionStructure = '';
      this.prodProgressEls = [];
      this.prodButtonEls = [];
      this.prodLastFractions = [];
      const queue = (this.prodQueueEl ??= this.root.querySelector<HTMLElement>('#global-production'));
      if (queue) {
        queue.hidden = true;
        queue.replaceChildren();
      }
      return;
    }

    const activeItems: ProductionItem[] = [];
    let structSig = '';
    for (let i = 0; i < len; i++) {
      const item = items[i];
      if (!item.pending) {
        activeItems.push(item);
        structSig += `A:${item.producer}:${item.kind ?? ''}:${item.name}:${item.icon ?? ''}:${item.blocked ? 1 : 0}:${item.count ?? ''}|`;
      }
    }
    const pendingItems = condensePendingProductionItems(items);
    for (let i = 0; i < pendingItems.length; i++) {
      const item = pendingItems[i];
      structSig += `P:${item.producer}:${item.kind ?? ''}:${item.name}:${item.icon ?? ''}:${item.blocked ? 1 : 0}:${item.count ?? ''}|`;
    }

    // Fast path: when only active progress fractions advanced, update the
    // existing progress bars & tooltips in place without rebuilding the DOM.
    if (structSig === this.lastProductionStructure
      && this.prodProgressEls && this.prodButtonEls && this.prodLastFractions
      && this.prodProgressEls.length === activeItems.length) {
      for (let i = 0; i < activeItems.length; i++) {
        const clamped = Math.max(0, Math.min(1, activeItems[i].fraction));
        if (this.prodLastFractions[i] !== clamped) {
          this.prodLastFractions[i] = clamped;
          this.prodProgressEls[i].style.height = `${clamped * 100}%`;
          this.prodButtonEls[i].title = formatGlobalQueueTitle(activeItems[i]);
        }
      }
      return;
    }

    this.lastProductionStructure = structSig;
    this.productionSignature = structSig;
    const queue = (this.prodQueueEl ??= this.root.querySelector<HTMLElement>('#global-production'))!;
    queue.hidden = false;
    queue.replaceChildren();
    const progressEls: HTMLElement[] = [];
    const buttonEls: HTMLButtonElement[] = [];
    const lastFractions: number[] = [];
    for (const [pending, rowItems] of [[false, activeItems], [true, pendingItems]] as const) {
      const row = document.createElement('div'); row.className = 'production-row';
      for (const item of rowItems) {
        const button = document.createElement('button');
        button.dataset.producer = String(item.producer);
        if (item.kind) button.dataset.kind = item.kind;
        button.title = formatGlobalQueueTitle(item);
        button.setAttribute('aria-label', item.name);
        button.className = `production-item${item.blocked ? ' blocked' : ''}${pending ? ' pending' : ''}`;
        if (item.icon) button.style.backgroundImage = item.icon;
        else button.textContent = item.name;
        const progress = document.createElement('span'); progress.className = 'production-progress';
        const clamped = Math.max(0, Math.min(1, item.fraction));
        progress.style.height = `${clamped * 100}%`;
        button.append(progress);
        if (!pending) {
          progressEls.push(progress);
          buttonEls.push(button);
          lastFractions.push(clamped);
        }
        if (item.count !== undefined) {
          const count = document.createElement('span'); count.className = 'production-count'; count.textContent = String(item.count); button.append(count);
        }
        row.append(button);
      }
      queue.append(row);
    }
    this.prodProgressEls = progressEls;
    this.prodButtonEls = buttonEls;
    this.prodLastFractions = lastFractions;
  }

  /**
   * One of the reference's action icons, by the index its own files use:
   * `buttons.json` says the town bell is 49 and the gather-point flag 45,
   * and the sheet agrees. 0 is the red cross, 3 the open palm, 30 and 31
   * the economic and military hammers, 12 and 13 pack and unpack, 70 and 71
   * the farm-reseed toggle lit and unlit.
   */
  actionIcon(index: number): string | undefined {
    const url = materialUrl(this.ui, `IconAction${String(index).padStart(3, '0')}`);
    return url ? `url('${url}')` : undefined;
  }

  materialIcon(name: string): string | undefined {
    const url = materialUrl(this.ui, name);
    return url ? `url('${url}')` : undefined;
  }

  /**
   * A portrait, worn in its owner's colour where the reference's material
   * says so (issue #77): the grid's train and research buttons are the
   * human's, a selected unit's is its owner's.
   */
  get clockVisible(): boolean {
    return this.clockShown;
  }

  /** Mounted `#perf-overlay` badge container tucked below the top-right menu bar (#459). */
  get perfOverlayElement(): HTMLElement | null {
    return this.root.querySelector<HTMLElement>('#perf-overlay');
  }

  /** Toggle (or explicitly set) the F11 match clock + speed HUD under the top-right menu bar. */
  toggleClock(show?: boolean): boolean {
    this.clockShown = show ?? !this.clockShown;
    const panel = this.root.querySelector<HTMLElement>('#match-clock');
    if (panel) panel.hidden = !this.clockShown;
    return this.clockShown;
  }

  /** Refresh the F11 match clock, speed multiplier, and age/population summary. */
  updateMatchClock(snapshot: MatchClockSnapshot): void {
    const panel = this.root.querySelector<HTMLElement>('#match-clock');
    if (!panel) return;
    if (panel.hidden !== !this.clockShown) panel.hidden = !this.clockShown;
    if (!this.clockShown) return;
    const display = formatMatchClockDisplay(snapshot);
    const sig = `${display.line}|${snapshot.paused ? 1 : 0}`;
    if (sig === this.lastClockSignature) return;
    this.lastClockSignature = sig;
    panel.title = display.title;
    panel.classList.toggle('paused', snapshot.paused);
    const timeEl = panel.querySelector<HTMLElement>('[data-clock-time]');
    const speedEl = panel.querySelector<HTMLElement>('[data-clock-speed]');
    const detailEl = panel.querySelector<HTMLElement>('[data-clock-detail]');
    if (timeEl) timeEl.textContent = display.time;
    if (speedEl) speedEl.textContent = display.speed;
    if (detailEl) detailEl.textContent = display.detail;
  }

  /** Show or hide the unmistakable top-center Pause Banner (`F3`). */
  updatePauseBanner(paused: boolean, shared = false, matchEnded = false): void {
    const banner = this.root.querySelector<HTMLElement>('#pause-banner');
    if (!banner) return;
    const state = formatPauseBanner(paused, shared, matchEnded);
    const sig = `${state.visible ? 1 : 0}|${state.text}`;
    if (sig === this.lastPauseSignature) return;
    this.lastPauseSignature = sig;
    banner.hidden = !state.visible;
    const textEl = banner.querySelector<HTMLElement>('[data-pause-text]');
    if (textEl && state.text) textEl.textContent = state.text;
  }

  updateEventFeed(entries: readonly MilestoneEvent[]): void {
    const container = this.root.querySelector<HTMLElement>('#event-feed');
    if (!container) return;
    const signature = entries.map(e => `${e.id}:${e.text}`).join('\n');
    if (signature === this.lastEventFeedSignature) return;
    this.lastEventFeedSignature = signature;
    renderEventFeed(container, entries);
  }

  iconFor(category: 'Units' | 'Buildings' | 'Techs', index: number | undefined, owner?: number): string | undefined {
    if (index === undefined) return undefined;
    const url = owner === undefined
      ? iconUrl(this.ui, category, index)
      : ownedIconUrl(this.ui, this.playerColors, category, index, owner);
    return url ? `url('${url}')` : undefined;
  }
}

/** Compact dirty-check key for `#selection-content` innerHTML + listeners. */
function selectionContentSignature(info: SelectionInfo, placed: boolean): string {
  if (info.members && info.members.length > 1) {
    const totalCount = Math.max(info.members.length, info.totalCount ?? info.members.length);
    let sig = `${placed ? 'G1' : 'G0'}|${totalCount}|`;
    for (let i = 0; i < info.members.length; i++) {
      const m = info.members[i];
      sig += `${m.id}:${m.name}:${m.icon ?? ''}:${m.hp}:${m.maxHp}:${m.hpColor ?? ''}:${m.controlGroup ?? ''}|`;
    }
    return sig;
  }
  let sig = `${placed ? 'S1' : 'S0'}|${info.name}|${info.icon ?? ''}|${info.hp ?? ''}/${info.maxHp ?? ''}|${info.hpColor ?? ''}|${info.ownerLabel ?? ''}|${info.ownerColor ?? ''}|${info.controlGroup ?? ''}|${info.details.join('\x1f')}`;
  if (info.stats?.length) {
    sig += '|st:';
    for (let i = 0; i < info.stats.length; i++) {
      const s = info.stats[i];
      sig += `${s.icon}:${s.value}:${s.title};`;
    }
  }
  if (info.progress) {
    sig += `|pr:${info.progress.label}:${info.progress.name ?? ''}:${(info.progress.fraction * 100).toFixed(1)}`;
  }
  return sig;
}

/**
 * Condense pending row-2 entries of the global production queue (#411) into one
 * tile per distinct queued unit kind in order of first appearance, summing
 * counts while leaving active row-1 items untouched (matching AoE2:DE).
 */
export function condensePendingProductionItems(items: readonly ProductionItem[]): ProductionItem[] {
  const groups = new Map<string, ProductionItem>();
  for (const item of items) {
    if (!item.pending) continue;
    const key = item.kind ?? `${item.name}\0${item.icon ?? ''}`;
    const count = item.count ?? 1;
    const existing = groups.get(key);
    if (existing) {
      existing.count = (existing.count ?? 1) + count;
    } else {
      groups.set(key, { ...item, count });
    }
  }
  return [...groups.values()];
}

/**
 * Resolve the top-right `#menu-panel` tech-tree crest material for `civilizationName`:
 * prefers `IconsMenuTechtree<Civ>` when imported, then `<Civ>Icon` (e.g. `IncasIcon`),
 * falling back to `'IconsMenuTechtreeBritons'`.
 */
export function menuTechtreeMaterial(ui: UiAssets | undefined, civilizationName: string): string {
  const shield = `IconsMenuTechtree${civilizationName}`;
  if (materialUrl(ui, shield)) return shield;
  const crest = `${civilizationName}Icon`;
  if (materialUrl(ui, crest)) return crest;
  return 'IconsMenuTechtreeBritons';
}

/**
 * Resolve the inner diamond viewport inside `Civ*MapPanel`'s bevelled wooden/bronze
 * frame (`860x413`). `mappanel.json`'s `MapView` (`112,16,720x400`, centre `472,216`)
 * is the outer widget box whose tips extend 20-23 reference px over the four clasps
 * and wooden bevels; the black interior diamond across all shipped `Civ*MapPanel`
 * textures (`WEST` `133..826 x 33..408`, `ANDE` `132..828 x 35..409`) and native DE
 * captures (`islands-coast` `132.3..825.4 x 36.7..409.2`) spans `690x372` centred
 * at `(479.5, 222.0)` (`left: 134.5, top: 36`), leaving 0 bezel pixels covered.
 */
export function minimapDiamondBox(
  mapViewBox: { left: number; top: number; width: number; height: number } | undefined,
): { left: number; top: number; width: number; height: number } | undefined {
  if (!mapViewBox || mapViewBox.width <= 0 || mapViewBox.height <= 0) return mapViewBox;
  return {
    left: mapViewBox.left + (22.5 / 720) * mapViewBox.width,
    top: mapViewBox.top + (20 / 400) * mapViewBox.height,
    width: (690 / 720) * mapViewBox.width,
    height: (372 / 400) * mapViewBox.height,
  };
}

/**
 * Resolve the dark circular badge box on the resource panel's `Idle` button
 * (`textures/ingame/icons/idle-villager_*.png`, 50x50 drawn into the 70x70
 * `Idle` widget box; `#412`). In the shipped texture the black circular cutout
 * spans x=[29,45], y=[27,43] -> (56.5/70, 49/70) of the 70x70 icon with a
 * 24x24 interior box, whereas `resourcepanel.json`'s `IdleWorkers` TopRight
 * label box at (1044,56,60x32) sits below the cutout when bottom-aligned.
 */
export function idleBadgeBox(
  idleBox: { left: number; top: number; width: number; height: number } | undefined,
  fallbackBox?: { left: number; top: number; width: number; height: number },
): { left: number; top: number; width: number; height: number } | undefined {
  if (!idleBox || idleBox.width <= 0 || idleBox.height <= 0) return fallbackBox;
  const width = (24 / 70) * idleBox.width;
  const height = (24 / 70) * idleBox.height;
  return {
    left: idleBox.left + (39.5 / 70) * idleBox.width,
    top: idleBox.top + (37 / 70) * idleBox.height,
    width,
    height,
  };
}
