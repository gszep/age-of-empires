import * as THREE from 'three/webgpu';
import { formatOwnerCultureLabel, selectionStatsForEntity } from './view/hud';
import './view/style.css';
import { exampleAiCommands } from './sim/ai';
import { garrisonCount } from './sim/garrison';
import { observe } from './sim/observe';
import { FARM_RESEED_QUEUE_LIMIT, TRAINING_QUEUE_LIMIT, activeProductionKind, applyCommand as applyLocalCommand, buildingFootprint, canAttackMove, canAutoScout, canRamBoardUnit, civHas, gameTimeSeconds, isCarcass, isLivingHerdable, isRamCarrier, isRepairable, placementLegal, queuedCount, shortfall, stepGame, trainableUnitsAt, rulesForPlayer, offersFarmReseed } from './sim/game';
import { trySoloLaunch } from './launch-game';
import { createArmyGame } from './sim/army-scenario';
import { buildCoopSeats, soloArmyAiCommands } from './view/setup-screen';
import { launchBattleAccount, stepCampaignAiCommands } from './view/campaign-picker';
import type { CoopAiRole } from './sim/ai-roles';
import type { CampaignDifficulty, HistoricalScenarioId } from './sim/historical-scenarios';
import { connectSharedMatch } from './shared/client';
import type { RestartCampaignMessage } from './shared/protocol';
import { AGE_NAMES, FALLBACK_RULES, TICK_SECONDS, isAnimal, isBuilding, isUnit, rulesFromManifest, type ContentManifest, type Cost, type GameRules, type TechKey, type UnitRules } from './sim/data';
import { isOpenWater, MAPS, TERRAIN_SHALLOWS } from './sim/mapgen';
import { getSpatialEntities, isTileVisible, type RememberedEntity } from './sim/visibility';
import { checksumState } from './sim/checksum';
import { createReplayGame, validRecordedMapgen } from './sim/replay';
import type { MatchRecord } from './protocol/types';
import type { BuildingKind, Entity, GameState, PlayerId, Point, ResourceKind, UnitKind } from './sim/types';
import { hasSeat, hostileTarget, occupiedSeats, playerFor, teamOfSeat, visibilityFor } from './sim/army-teams';
import { isGateKind, isWallKind } from './sim/buildings';
import { buildMenu, type BuildPage } from './view/build-menu';
import { contextTargets, marqueeBoxStyle, marqueeSelectInScreenRect, pickTarget, rallyFlagPosition, spriteHitBoxes, type ClickTarget } from './view/selection';
import { RallyOverlay, buildTownBellButton, buildUngarrisonTooltip } from './view/rally-overlay';
import {
  doubleClickSelectIds,
  evaluateDoubleClick,
  singleClickSelectIds,
  type ClickMemory,
} from './view/unit-selection';
import {
  cycleIdleMilitary,
  cycleOwnedBuilding,
  matchBuildingHotkey,
  matchGotoTownCenterHotkey,
  matchIdleMilitaryHotkey,
  selectAllOwnedBuildings,
} from './view/building-cycle';
import { clearSession, loadSession, loadSessionSetup, saveSession } from './dev-session';
import { launchSeed, restartSetup, loadMapPreference, saveMapPreference, mapChoices, validMatchSetup, validRecordedMode, MAX_MAP_SEED, type MatchSetup } from './match-setup';
import { matchOver, TREASON_GOLD } from './sim/regicide';
import { IdleSpritePrewarmer, loadAudioAssets, loadContentAssets, loadUiAssets, materialUrl } from './view/assets';
import { worldToIso, isoToWorld, snapPlacement, wallLine, TILE_W, TILE_H } from './view/iso';
import { buildingLimitReached, buildingRulesFor, buildingRulesForEntity, populationLimitFor, trainingAt, unitRulesFor, unitRulesForEntity, withRulesCache } from './sim/rules';
import { researchSecondsFor } from './sim/technologies';
import { COMMODITIES, marketQuote, tributeFee, resolveTributeTransfers, type Commodity } from './sim/market';
import { buildMarketCommandButtons, formatMarketRatesSummary } from './view/market-panel';
import { diplomacyModel, formatTributeNotice } from './view/diplomacy';
import { SEAT_DOT_COLORS } from './view/minimap';
import {
  ReplayControls,
  advanceReplayTicks,
  firstOccupiedReplaySeat,
  occupiedReplaySeats,
  type ReplayPov,
} from './view/replay-controls';
import {
  MINIMAP_FILTER_LABELS,
  matchMinimapHotkey,
} from './view/minimap-modes';
import { techTreeModel } from './view/techtree';
import { buildObjectivesBriefing } from './view/objectives-dialog';
import { civilizationRules } from './sim/civilizations';
import { profileArtKey, renderShotPosition } from './view/sprites';
import {
  authoritativeSoundPose,
  computeViewportIsoBounds,
  expandViewportIsoBounds,
  isWorldPointInViewport,
  LocalOrderFeedbackDeduper,
  orderFeedbackKey,
  probeWebGpuAdapter,
  projectileFlightMetrics,
  sharedMotionTime,
  SoloInterpolation,
  soloInterpolationAlpha,
  soloMotionTime,
  VIEWPORT_CULL_HYSTERESIS,
  worldPointElevatedIsoY,
  type ViewportIsoBounds,
  type WebGpuLike,
} from './view/unit-motion';
import {
  MILL_ADD_FARM_ACTION,
  MILL_AUTO_RESEED_ACTION,
  attackMoveButton,
  dedupeBindingHotkeys,
  farmReseedButtons,
  farmReseedIcon,
  gateLockButton,
  gateLockToggle,
  gridKey,
  patrolButton,
  placeCommands,
  ramGarrisonButton,
  ramUngarrisonChoice,
  resolveCommandBinding,
  unitStopSlotButton,
} from './view/command-grid';
import { isMilitaryStanceUnit, stanceCommandButtons, stanceForCommandId, type MilitaryStance } from './view/stance-hud';
import {
  ControlGroups,
  controlGroupDigit,
  cycleEntities,
  cycleTownCenters,
  isIdleMilitary,
  isIdleVillager,
} from './view/control-groups';
import {
  REPAIR_ARMED_NOTICE,
  SafeDeleteGuard,
  buildDeleteCommandButton,
  buildRepairCommandButtons,
  formatSafeDeleteWarning,
  isCriticalCompletedBuilding,
} from './view/safe-delete';
import {
  buildingHelpStats,
  costEntriesFor,
  describeBuildingPrerequisites,
  evaluateBuildCommand,
  evaluateResearchCommand,
  gateLockTooltip,
  matchEnabledCommandHotkey,
  parseHelpMarkup,
  researchCommandsForSelection,
  unitHelpStats,
} from './view/command-help';
import { formatUnitBonusSummary } from './view/unit-bonuses';
import type { ConfirmationResult, ProductionItem, ResourceStatus, ScoreRow } from './view/hud';
import { downloadReplayRecord } from './view/replay-export';
import { formatQueueItemStatus } from './view/queue-progress';
import { costLabel, displayName as nameFrom, plainHelp } from './view/names';
import { contextCursor, cursorCss } from './view/cursors';
import { artKey, attachGroundShadowDirtyGate, chooseAnimation, createEntityView, refreshEntityTextures, dimFogSnapshot, gatherTargetResource, playerColorHex, portraitIconId, createFlagView, createProjectileView, updateEntityView, updateFlagView, updateProjectileView, updateOcclusion, entityKey, gateBoxKey, importedEntityFor, packingProgress, styleGhostPatch, type EntityView } from './view/sprites';
import { createBattlefieldScene, createGround, createFog, createFootprint, updateFootprint, createSelectionOutline, updateSelectionOutline, createSelectionRing, updateSelectionRing, resolveSelectionMarker, elevatedWorldToIso, elevatedIsoToWorld, interpolatedElevationAt, ELEVATION_PIXELS, ATTACK_MOVE_RING_COLOR, PATROL_RING_COLOR, groundRingPulseSample } from './view/world';
import { evaluatePlacementGhost, evaluateWallDragPreview } from './view/build-ghost';
import { createScatter, fillScatter, hasScatterPendingReady, type ScatterBatchData } from './view/scatter';
import { createStaticResources, STATIC_RESOURCE_MIN_COUNT } from './view/static-resources';
import { buildingShadowPass } from './view/building-shadows';
import { PROJECTILE_CULL_MARGINS, ProjectileViewPool, viewAffectsGroundShadows } from './view/projectile-pool';
import { createCueWatcher, createWorldAlertWatcher, defeatedSeats, formatWorldAlert, matchOutcome, pollCues, pollWorldAlerts, scannerSpatialIndex } from './view/cues';
import { MatchEventFeedTracker } from './view/event-feed';
import { ConstructionCues } from './view/construction-cues';
import { buildingDamageTier, buildingDamageTierLabel, constructionStage } from './view/damage-fx';
import { AudioPlayer } from './view/audio';
import { MusicPlayer } from './view/music';
import { collectBuildingAmbientEffects } from './view/building-ambient-fx';
import { EffectPlayer, type PackingDustAnchor } from './view/effects';
import { HerdableCues, resolveHerdableCollectionCue } from './view/herdable-cues';
import {
  SPECTATOR_READ_ONLY_REASON,
  buildSpectatorHeaderModel,
  parseSpectatorPerspective,
  perspectiveForViewer,
  resolveSpectatorPerspective,
  type SpectatorPerspective,
} from './view/spectator';
import { isAmbientTileAudible, isEntityAudible, resolveUnitSoundAlias, resolveWorldSoundAlias, worldSoundVolume, WorldSounds, type SoundPose } from './view/world-sounds';
import { carryStatForSelection, formatCarryReadout } from './view/carry-display';
import { resolveOrderFlashIntent, TargetFlashTracker } from './view/target-flash';
import { createBuildMenuController } from './view/build-menu';
import { resolveBuildCancel, resolveBuildPlacement, shouldQueueBuildOrder } from './view/build-placement';
import { dispatchPointerOrders, type PointerOrderMode } from './view/move-feedback';
import {
  eligibleProducersForUnit,
  pickBalancedProducer,
  planMultiBuildingRallyCommands,
} from './view/multi-produce';
import { createArmedIntentController, handleBuildModeRightClick, minimapOrderTarget } from './view/map-input';
import { cameraBoundsForMap, clampCameraCenter, dragPanCamera, stepKeyboardPan, zoomCameraAtCursor } from './view/camera-controls';
import { createEffectTriggerCache } from './view/effect-triggers';
import { loadPreferences, normalizePreferences, savePreferences, type Preferences } from './view/preferences';
import { clampSpeedIndex, parseSpeedDelta, stepGameSpeed } from './view/speed-controls';
import { hotkeyLabel, matchesHotkey } from './view/hotkeys';
import { FallowFarmTracker, fallowFarmEntity, isDepletedFarm } from './view/fallow-farms';
import { BATCH_TRAIN_COUNT, planTrainBatch } from './view/shift-train';
import { resolveGlobalQueueCancel } from './view/global-queue';
import { WaypointOverlay } from './view/waypoint-flags';
import { StatusBarOverlay } from './view/hpbar-garrison';
import { Hud, civilizationSelection, matchScoreRows, type CommandButton, type SelectionInfo } from './view/hud';
import { applySelectionMemberClick, countResourceWorkers } from './view/eco-counters';
import { MatchStatsTracker, buildPostGameSummary } from './view/post-game';
import { attachScoreBreakdownTooltips } from './view/score-breakdown';
import type { ChatDraft } from './view/chat';
import { buildMentionTargets } from './shared/chat';
import { StartScreen, quitToStartAvailable, startScreenBoot } from './view/start-screen';
import { PerfOverlay, PerfTelemetry, formatPerfReport, parseFpsUrlParam } from './view/perf-telemetry';

/**
 * Mutable presentation bindings so Vite can hot-swap rendering, animation, and
 * HUD code into a running match (see the `import.meta.hot` block at the end of
 * this file). `src/sim` is deliberately excluded: patching tick logic into an
 * already-ticked GameState can silently diverge live state from what a
 * deterministic replay would produce, so simulation edits force a full reload.
 */
const view = {
  pollCues,
  createGround, createFog, createFootprint, updateFootprint, createSelectionOutline, updateSelectionOutline, createSelectionRing, updateSelectionRing, resolveSelectionMarker,
  createEntityView, updateEntityView, refreshEntityTextures, dimFogSnapshot, createProjectileView, updateProjectileView,
  createFlagView, updateFlagView, updateOcclusion, entityKey, gateBoxKey, portraitIconId, styleGhostPatch, Hud,
};

const app = document.querySelector<HTMLDivElement>('#app')!;
const loading = document.createElement('div');
loading.id = 'game-message';
loading.className = 'show';
loading.textContent = 'Loading artwork…';
app.appendChild(loading);

// Warm up navigator.gpu with a bounded retry so cold Linux Chrome 162 Vulkan
// GPU-process startup doesn't transiently return null and fall back to WebGL2,
// while unlocking hardware texture/workgroup limits when available (#438).
const webgpuProbe = await probeWebGpuAdapter(
  typeof navigator !== 'undefined' ? (navigator as Navigator & { gpu?: WebGpuLike }).gpu : undefined,
);
const renderer = new THREE.WebGPURenderer({
  antialias: false,
  powerPreference: 'high-performance',
  ...(webgpuProbe.requiredLimits ? { requiredLimits: webgpuProbe.requiredLimits } : {}),
});
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.setSize(innerWidth, innerHeight);
renderer.domElement.classList.add('battlefield');
app.appendChild(renderer.domElement);
await renderer.init();

const perfTelemetry = new PerfTelemetry();
const rendererBackend = (renderer.backend as { isWebGPUBackend?: boolean } | undefined)?.isWebGPUBackend === true
  ? 'webgpu'
  : 'webgl2';
perfTelemetry.setBackend(rendererBackend, webgpuProbe.adapterDesc ?? '', Boolean(webgpuProbe.isFallbackAdapter));
const perfOverlay = new PerfOverlay({ visible: parseFpsUrlParam(location.search) });
Object.assign(globalThis, {
  __empiresPerf: () => perfTelemetry.snapshot(),
  __empiresPerfReport: () => formatPerfReport(perfTelemetry.snapshot()),
});

let [assets, uiAssets, audioAssets] = await Promise.all([
  loadContentAssets(renderer), loadUiAssets(), loadAudioAssets(),
]);
let preferences = loadPreferences();
const requestedPalette = new URLSearchParams(location.search).get('uiPalette');
if (requestedPalette) preferences = normalizePreferences({ ...preferences, palette: requestedPalette });
if (!uiAssets?.hotkeyProfiles?.[preferences.hotkeys]) preferences.hotkeys = 'definitive';
if (preferences.palette !== 'default' && !uiAssets?.colorPalettes?.[preferences.palette]) preferences.palette = 'default';
const selectedHotkeys = () => uiAssets?.hotkeyProfiles?.[preferences.hotkeys];
let rules: GameRules = FALLBACK_RULES;
/** The reference's own words for a refused order, from its strings file (issue #70). */
let messages: Record<string, string> = {};
try {
  const response = await fetch('/imported/aoe2/manifest.json');
  if (response.ok) {
    const manifest = await response.json() as ContentManifest & { strings?: Record<string, string> };
    rules = rulesFromManifest(manifest);
    messages = manifest.strings ?? {};
  }
} catch { /* open fallback rules */ }

// Which map type the page deals: ?map=black-forest, ?map=senlac,
// ?map=windsor, ?map=painted-proof, or nothing for arabia. An unknown name falls back
// rather than killing the page, and asking for a map explicitly means a
// fresh board of it -- not whatever match a dev-session snapshot resumes.
const pageParams = new URLSearchParams(location.search);
const mapPreference = loadMapPreference();
const mapParam = pageParams.get('map');
const mapType = mapParam === null ? (mapPreference?.map ?? 'arabia') : Object.hasOwn(MAPS, mapParam) ? mapParam : 'arabia';
if (mapParam !== null && mapType !== mapParam) {
  console.warn(`[map] unknown map type '${mapParam}', dealing arabia`);
}
// A URL pin names the board, including on Restart. The last launch seed is
// useful for reproduction but isn't a pin for a new match.
const seedParam = Number(pageParams.get('seed'));
const seedFixed = Number.isInteger(seedParam) && seedParam > 0 && seedParam <= MAX_MAP_SEED ? seedParam : undefined;
const initialSetup: MatchSetup = { map: mapType, ...launchSeed(seedFixed) };
if (mapPreference?.populationLimit !== undefined) initialSetup.populationLimit = mapPreference.populationLimit;
if (mapPreference?.wonderVictory) initialSetup.wonderVictory = true;
if (pageParams.get('mode') === 'regicide' || (!pageParams.has('mode') && mapPreference?.mode === 'regicide')) initialSetup.mode = 'regicide';
if (mapPreference?.civilizations && [1, 2].every(player => civilizationRules(rules, mapPreference.civilizations![player as 1 | 2]))) {
  initialSetup.civilizations = mapPreference.civilizations;
}

const restored = mapParam === null && seedFixed === undefined && !pageParams.has('mode') ? loadSession(rules) : undefined;
const savedSetup = loadSessionSetup(rules);
let launchFailure: string | undefined;
function initialState(seats: readonly PlayerId[] = [1]) {
  if (restored) return restored;
  const next = trySoloLaunch(initialSetup, rules, message => { launchFailure = message; }, seats);
  // connectSharedMatch serializes this setup alongside the returned state.
  if (next) initialSetup.seed = next.setup.seed;
  return next?.state;
}
loading.textContent = 'Connecting to shared match…';
const shared = await connectSharedMatch(
  initialState,
  notice => { loading.textContent = notice; },
  restored ? savedSetup : initialSetup,
);
async function bootSolo(): Promise<GameState> {
  for (;;) {
    const state = initialState();
    if (state) return state;
    // No game to return to on a direct link. Don't silently replace a pin.
    app.append(loading); // keep the retry control above the renderer canvas
    loading.textContent = `${launchFailure} `;
    const retry = document.createElement('button');
    retry.textContent = 'Start with a random seed';
    retry.style.pointerEvents = 'auto';
    loading.append(retry);
    await new Promise<void>(resolve => { retry.onclick = () => resolve(); });
    Object.assign(initialSetup, launchSeed());
    const url = new URL(location.href);
    url.searchParams.delete('seed');
    history.replaceState(null, '', url);
  }
}
let game = shared?.state ?? await bootSolo();
loading.remove();
let localPlayer: PlayerId = shared?.player ?? 1;
const initialPerspective = parseSpectatorPerspective(pageParams.get('perspective'))
  ?? (shared?.spectator ? 'all' : 1);
let spectatorPerspective: SpectatorPerspective = initialPerspective;
if (shared) rules = shared.state.rules;
if (shared?.spectator) {
  const resolved = resolveSpectatorPerspective(spectatorPerspective, localPlayer);
  localPlayer = resolved.viewer;
}
visibilityFor(game, localPlayer);
const playerRules = (owner: Entity['owner'] = localPlayer): GameRules => rulesForPlayer(game, owner);
const civilizationForOwner = (owner: number) => hasSeat(game.players, owner) ? playerFor(game, owner).civilization : undefined;
const importedEntity = (key: string, owner: number = localPlayer) => {
  const civ = civilizationForOwner(owner);
  return assets?.entities[`civilizations/${civ}/${key}`] ?? assets?.entities[key];
};
if (assets) assets.civilizationForOwner = civilizationForOwner;
let activeSetup: MatchSetup = shared?.setup ?? (restored ? savedSetup : undefined) ?? initialSetup;
let setupKnown = shared ? shared.setup !== undefined : !restored || savedSetup !== undefined;
// Read the last drawn anchor. Picking, rings and HUD must not integrate motion
// again, or feed a smoothed position back as the next interpolation target.
const renderPosition = (entity: Entity): Point => {
  const motion = isUnit(entity.kind) ? views.get(`e${entity.id}`)?.motion : undefined;
  return motion?.state === game ? motion.position : entity.position;
};
const renderEntity = (entity: Entity): Entity => {
  const position = renderPosition(entity);
  return position === entity.position ? entity : { ...entity, position };
};
// Solo-mode sub-tick position interpolation buffer and continuous presentation
// clock (#465). Authoritative gameplay and audio cues remain tick-anchored.
const soloInterpolation = new SoloInterpolation();
let motionTime = gameTimeSeconds(game);
let presentationRebuilds = 0;
let cursorStamp = '';
const isSpectatorMode = (): boolean => Boolean(replay || shared?.spectator);
const canControlMatchSettings = (): boolean => !shared || !shared.spectator || shared.canControlPlayback;
let recordedCommands: { tick: number; command: Parameters<typeof applyLocalCommand>[1] }[] = [];
let recordedChecksums: { tick: number; hash: string }[] = [{ tick: game.tick, hash: checksumState(game) }];
const applyCommand: typeof applyLocalCommand = (state, command) => {
  if (isSpectatorMode()) return { ok: false, reason: SPECTATOR_READ_ONLY_REASON };
  const localTribute = !shared && (command.kind === 'tribute' || command.kind === 'tribute-batch')
    ? resolveTributeTransfers(state, command)
    : undefined;
  const result = shared ? shared.command(command) : applyLocalCommand(state, command);
  if (result.ok && localTribute?.ok) {
    matchStats.recordTribute(localTribute.sender, localTribute.recipient, localTribute.transfers);
    const notice = formatTributeNotice(localTribute, localPlayer, seatNames(scoreRows()));
    if (notice) hud.showMessage(notice);
  }
  if (result.ok && !shared) {
    effectCache.invalidate();
    lastVisResTick = -1;
    lastStaticSyncTick = -1;
    lastAmbientTick = -1;
    if (!replay) recordedCommands.push({ tick: state.tick, command });
  }
  cursorStamp = ''; // commands may change hover meaning even while paused
  return result;
};
if (restored) console.info(`[dev] resumed match at tick ${restored.tick}; menu restart starts a new one`);
let selectedIds: number[] = [];
const controlGroups = new ControlGroups();
const unitStanceState = new Map<number, MilitaryStance>();
let buildMode: BuildingKind | undefined;
let buildChainCount = 0;
const buildMenuState = createBuildMenuController({
  getPage: () => buildPage,
  setPage: next => { buildPage = next; },
  getMode: () => buildMode,
  setMode: next => { buildMode = next; },
});
function selectEntities(ids: number[]): void {
  selectedIds = ids;
  garrisonActors = [];
  wallStart = undefined;
  buildChainCount = 0;
  safeDeleteGuard.reset();
  buildMenuState.onSelectionChanged();
}
/** The villager's Repair button is down: the next click names what to mend. */
let repairMode = false;
const safeDeleteGuard = new SafeDeleteGuard();
let groundAttackers: number[] = [];
let attackMoveMode: 'attack-move' | 'patrol' | undefined;
let attackMoveActors: number[] = [];
let unloadShips: number[] = [];
/** The HUD Garrison button is down: the next map click names a friendly ram. */
let garrisonActors: number[] = [];
let garrisonSelection = '';
let gatherPointBuildings: number[] = [];
let gatherPointSelection = '';
let paused = false;
/**
 * Debug: draw the whole board as if seen. Strictly a view-side override --
 * the simulation's visibility, the observation and every checksum are
 * untouched, so a revealed match replays identically to a fogged one.
 */
let revealMap = shared?.spectator ? resolveSpectatorPerspective(spectatorPerspective, localPlayer).revealAll : false;
/**
 * How many game seconds pass per real second. The simulation's tick length is
 * fixed — determinism depends on it — so speed multiplies how much time the
 * frame loop hands the accumulator, and the game runs the same ticks, sooner.
 * Every DAT duration — a 25-second villager, a 130-second Feudal Age, a
 * villager's 0.31 food a second — is quoted in game seconds, so the multiplier
 * is the whole difference between the reference's pace and a slideshow.
 *
 * Match labels13101/13126/13102/13103 are Slow/Casual/Normal/Fast.
 * Native185872's clock explicitly displays1.0/1.5/1.7/2.0 respectively.
 * The previously used20033..20036 names belong to REPLAY_SPEED_* bindings,
 * not the match menu. Stored indices keep their pace; new sessions use Normal.
 */
/**
 * Indices into the reference's action-icon sheet (`IconAction###`), which its
 * own `buttons.json` numbers -- the town bell is 49, the gather-point flag 45
 * -- and which laying the imported `ui/textures/ingame/actions/` sheet out
 * with its numbers confirms: the red cross, the open palm, the economic and
 * military hammers, the packed wagon and the set-up engine, and the
 * farm-reseed ring lit and unlit.
 */
const ACTION_ICON = {
  attackGround: 60, autoScout: 75,
  cancel: 0, ungarrison: 2, stop: 3, patrol: 6, patrolActive: 55,
  stanceAggressive: 9, stanceDefensive: 10, stanceStandGround: 11, stanceNoAttack: 50,
  stanceStandGroundActive: 51, stanceDefensiveActive: 52, stanceAggressiveActive: 53, stanceNoAttackActive: 54,
  pack: 12, unpack: 13, buildEconomic: 30, buildMilitary: 31, repair: 33,
  attackMove: 41, unlockGate: 47, lockGate: 48, delete: 59, garrison: 69,
  reseedOn: 70, reseedOff: 71,
} as const;

const GAME_SPEEDS: { label: string; multiplier: number }[] = [
  { label: messages.gameSpeedSlow ?? 'Slow', multiplier: 1 },
  { label: messages.gameSpeedCasual ?? 'Casual', multiplier: 1.5 },
  { label: messages.gameSpeedNormal ?? 'Normal', multiplier: 1.7 },
  { label: messages.gameSpeedFast ?? 'Fast', multiplier: 2 },
  // Past the original's own settings: fast-forward, for watching a match out
  // or for an automated pass. Not a claim about AoE2.
  { label: 'Fast-forward 5x', multiplier: 5 },
  { label: 'Fast-forward 10x', multiplier: 10 },
];
let speedIndex = clampSpeedIndex(preferences.speed, GAME_SPEEDS.length);
let replaySpeedMultiplier: number | undefined;
const gameSpeed = (): number =>
  replay && replaySpeedMultiplier !== undefined
    ? replaySpeedMultiplier
    : GAME_SPEEDS[clampSpeedIndex(speedIndex, GAME_SPEEDS.length)].multiplier;
let aiClock = 0;

interface ReplayState {
  record: MatchRecord;
  commands: MatchRecord['commands'];
  checksums: Map<number, string>;
  lastTick: number;
  verified: number;
  failed: boolean;
}
let replay: ReplayState | undefined;

function startReplay(raw: unknown): boolean {
  if (shared) { hud.showPopup('Open a standalone game to watch a replay'); return false; }
  const record = raw as MatchRecord;
  if (!record || !validRecordedMode(record.version, record.mode) || !validRecordedMapgen(record)
    || !Array.isArray(record.commands) || !Array.isArray(record.checksums)
    || (record.version === 1 && (record.populationLimit !== undefined || record.wonderVictory !== undefined))
    || !validMatchSetup({ map: record.map ?? 'arabia', seed: record.seed, mode: record.mode, populationLimit: record.populationLimit, wonderVictory: record.wonderVictory })) {
    hud.showPopup('Not a valid replay file');
    return false;
  }
  if (record.rulesOrigin !== rules.origin) {
    hud.showPopup(`Replay was recorded with ${record.rulesOrigin} rules; local rules are ${rules.origin}`);
    return false;
  }
  // Construct before touching the current match or its snapshot: a rejected
  // replay must leave the setup surface and the resumable match intact.
  let next: GameState;
  try { next = createReplayGame(record, rules); }
  catch { hud.showPopup(`Could not recreate replay seed ${record.seed}.`); return false; }
  const replayChecksums = new Map(record.checksums.map(entry => [entry.tick, entry.hash]));
  // A replay drives its own command stream; snapshotting it would resume a
  // spectated match as if it were played.
  clearSession();
  // A record from before civilisations were written down replays as whatever
  // the content is for, which is what it was played as.
  game = next;
  localPlayer = firstOccupiedReplaySeat(game);
  revealMap = false;
  replaySpeedMultiplier = undefined;
  resetFeedbackEffects();
  activeSetup = { map: record.map ?? 'arabia', seed: record.seed, mode: record.mode, civilizations: record.civilizations,
    ...(record.populationLimit !== undefined ? { populationLimit: record.populationLimit } : {}),
    ...(record.wonderVictory ? { wonderVictory: true } : {}) };
  setupKnown = true;
  cameraCenter = homeCamera(game);
  controlGroups.clear();
  unitStanceState.clear();
  selectEntities([]);
  repairMode = false;
  groundAttackers = [];
  attackMoveMode = undefined;
  attackMoveActors = [];
  unloadShips = [];
  garrisonActors = [];
  paused = false;
  hud.hideEnd();
  for (const entityView of views.values()) {
    if (entityView.isProjectile) projectilePool.release(entityView);
    else retireEntityView(entityView);
  }
  views.clear();
  replay = {
    record,
    commands: [...record.commands],
    checksums: replayChecksums,
    lastTick: Math.max(record.checksums.at(-1)?.tick ?? 0, record.commands.at(-1)?.tick ?? 0),
    verified: 0,
    failed: false,
  };
  spectatorPerspective = perspectiveForViewer(localPlayer, revealMap);
  matchEngaged = true;
  resetMatchView();
  hud.showMessage(`Replaying seed ${record.seed}`);
  return true;
}

const scene = createBattlefieldScene();
const camera = new THREE.OrthographicCamera(-innerWidth / 2, innerWidth / 2, innerHeight / 2, -innerHeight / 2, -1000, 1000);
camera.position.z = 10;
/**
 * Where a match opens: on the player's own town center, as the reference
 * does, and where the `H` key returns to. Tile (8, 9) was the top corner of
 * the board, which on a full-size map is fog and the map's edge with nothing
 * of the player's in sight (issue #62). A restored dev session opens there
 * too; the camera is a view preference and the snapshot holds game state.
 */
function homeCamera(state: GameState): Point {
  const tc = state.entities.find(e => e.owner === localPlayer && e.kind === 'town-center' && !e.dead);
  return elevatedWorldToIso(state, tc?.position.x ?? state.width / 2, tc?.position.y ?? state.height / 2);
}
let cameraCenter = homeCamera(game);
// The reference's default zoom draws the 2x assets at 0.80 (docs/status.md,
// "The reference's default zoom"), so a match opens at the same tile.
let zoom = 0.8;

let ground = view.createGround(game, assets);
const buildingShadows = assets?.shadows?.profile === 'Default' && assets.shadows.strength === 1
  && assets.shadows.color.every(c => c === 0) ? buildingShadowPass(scene, camera) : undefined;
const groundShadowGate = buildingShadows ? attachGroundShadowDirtyGate(scene, camera) : undefined;
buildingShadows?.setGround(ground);
scene.add(ground);
// The aesthetic scatter: picture only, placed by the view from the board.
let scatter = createScatter(game, assets);
buildingShadows?.includeScatter(scatter);
scene.add(scatter);
// Phase 2A GPU-instanced standing static Gaia resources (trees, gold, stone, berries).
let staticResources = createStaticResources(game, assets, { minCount: STATIC_RESOURCE_MIN_COUNT });
buildingShadows?.includeScatter(staticResources.group);
scene.add(staticResources.group);
let fog = view.createFog(game, localPlayer);
scene.add(fog.mesh);

const WATER_CHUNK_SHIFT = 3;
/** Calm water ripples slowly (~0.125 texels/s); refresh the cached ground+shadow
 * render target at 5 Hz when ONLY water is animating so forested bases with
 * a corner pond still achieve >90% shadow-pass skip rate (#455). */
const WATER_SHADOW_REFRESH_MS = 200;
interface WaterChunkIndex {
  readonly hasWater: boolean;
  readonly mapW: number;
  readonly mapH: number;
  readonly cols: number;
  readonly rows: number;
  readonly chunks: Uint8Array;
  readonly waterTiles: Uint8Array;
}
function buildWaterChunkIndex(state: GameState, content: typeof assets): WaterChunkIndex {
  const mapW = state.width;
  const mapH = state.height;
  const cols = (mapW + 7) >> WATER_CHUNK_SHIFT;
  const rows = (mapH + 7) >> WATER_CHUNK_SHIFT;
  const chunks = new Uint8Array(cols * rows);
  const waterTiles = new Uint8Array(mapW * mapH);
  if (!content?.water) return { hasWater: false, mapW, mapH, cols, rows, chunks, waterTiles };
  let hasWater = false;
  const terrain = state.terrain;
  for (let ty = 0; ty < mapH; ty++) {
    const rowBase = ty * mapW;
    const chunkRow = (ty >> WATER_CHUNK_SHIFT) * cols;
    for (let tx = 0; tx < mapW; tx++) {
      const id = terrain[rowBase + tx];
      if (isOpenWater(id) || id === TERRAIN_SHALLOWS) {
        chunks[chunkRow + (tx >> WATER_CHUNK_SHIFT)] = 1;
        waterTiles[rowBase + tx] = 1;
        hasWater = true;
      }
    }
  }
  return { hasWater, mapW, mapH, cols, rows, chunks, waterTiles };
}
let waterChunkIndex = buildWaterChunkIndex(game, assets);
function hasAnimatedWaterInView(
  index: WaterChunkIndex,
  center: Point,
  currentZoom: number,
  viewportW: number,
  viewportH: number,
  explored: readonly number[] | undefined,
  reveal: boolean,
): boolean {
  if (!index.hasWater) return false;
  const safeZoom = currentZoom > 1e-6 ? currentZoom : 1;
  const halfW = (viewportW * 0.5) / safeZoom;
  const halfH = (viewportH * 0.5) / safeZoom;
  const minSx = center.x - halfW - TILE_W * 0.5;
  const maxSx = center.x + halfW + TILE_W * 0.5;
  const minSy = center.y - halfH - TILE_H;
  const maxSy = center.y + halfH + TILE_H;
  // Convert the 4 orthographic viewport corners to coarse world bounds, then
  // verify actual screen-space iso overlap and fog exploration per chunk/tile
  // so off-screen ponds in the diamond corners never force shadow re-renders (#455).
  const x0 = -minSx / TILE_W - minSy / TILE_H;
  const y0 = minSx / TILE_W - minSy / TILE_H;
  const x1 = -maxSx / TILE_W - minSy / TILE_H;
  const y1 = maxSx / TILE_W - minSy / TILE_H;
  const x2 = -minSx / TILE_W - maxSy / TILE_H;
  const y2 = minSx / TILE_W - maxSy / TILE_H;
  const x3 = -maxSx / TILE_W - maxSy / TILE_H;
  const y3 = maxSx / TILE_W - maxSy / TILE_H;
  const minTx = Math.max(0, Math.floor(Math.min(x0, x1, x2, x3)));
  const maxTx = Math.min(index.mapW - 1, Math.ceil(Math.max(x0, x1, x2, x3)));
  const minTy = Math.max(0, Math.floor(Math.min(y0, y1, y2, y3)));
  const maxTy = Math.min(index.mapH - 1, Math.ceil(Math.max(y0, y1, y2, y3)));
  if (minTx > maxTx || minTy > maxTy) return false;
  const c0 = minTx >> WATER_CHUNK_SHIFT;
  const c1 = maxTx >> WATER_CHUNK_SHIFT;
  const r0 = minTy >> WATER_CHUNK_SHIFT;
  const r1 = maxTy >> WATER_CHUNK_SHIFT;
  const { cols, chunks, waterTiles, mapW, mapH } = index;
  const halfTileW = TILE_W * 0.5;
  const halfTileH = TILE_H * 0.5;
  for (let r = r0; r <= r1; r++) {
    const rowBase = r * cols;
    const ty0 = r << WATER_CHUNK_SHIFT;
    const ty1 = Math.min(mapH - 1, ty0 + 7);
    for (let c = c0; c <= c1; c++) {
      if (chunks[rowBase + c] !== 1) continue;
      const tx0 = c << WATER_CHUNK_SHIFT;
      const tx1 = Math.min(mapW - 1, tx0 + 7);
      // Fast chunk screen-space AABB reject.
      const cMinSx = (ty0 - tx1 - 1) * halfTileW;
      const cMaxSx = (ty1 + 1 - tx0) * halfTileW;
      const cMinSy = -(tx1 + ty1 + 2) * halfTileH;
      const cMaxSy = -(tx0 + ty0) * halfTileH;
      if (cMaxSx < minSx || cMinSx > maxSx || cMaxSy < minSy || cMinSy > maxSy) continue;
      for (let ty = ty0; ty <= ty1; ty++) {
        const tileRow = ty * mapW;
        for (let tx = tx0; tx <= tx1; tx++) {
          const idx = tileRow + tx;
          if (waterTiles[idx] !== 1) continue;
          if (!reveal && explored && explored[idx] !== 1) continue;
          const sx = (ty - tx) * halfTileW;
          const sy = -(tx + ty + 1) * halfTileH;
          if (sx >= minSx && sx <= maxSx && sy >= minSy && sy <= maxSy) return true;
        }
      }
    }
  }
  return false;
}

let groundShadowVersion = 1;
let lastWaterShadowRefreshMs = -Infinity;
let lastShadowGround: THREE.Group | undefined;
let lastShadowGroundVisible = true;
let lastShadowScatter: THREE.Group | undefined;
let lastShadowScatterVisible = true;
let lastShadowStatic: typeof staticResources | undefined;
let lastShadowStaticVisible = true;
let lastShadowStaticVersion = -1;
const scatterShadowSnap: unknown[] = [];

function noteViewShadowChange(entityView: EntityView): void {
  if (entityView.dynamicShadow) return;
  const sv = entityView.shadowVersion ?? 0;
  const vis = entityView.group.visible;
  if (entityView.syncedShadowVersion !== sv || entityView.syncedGroupVisible !== vis) {
    entityView.syncedShadowVersion = sv;
    entityView.syncedGroupVisible = vis;
    groundShadowVersion++;
  }
}

function syncGroundShadowGate(): void {
  if (!groundShadowGate) return;
  if (ground !== lastShadowGround || ground.visible !== lastShadowGroundVisible) {
    lastShadowGround = ground;
    lastShadowGroundVisible = ground.visible;
    groundShadowVersion++;
  }
  if (scatter !== lastShadowScatter || scatter.visible !== lastShadowScatterVisible) {
    lastShadowScatter = scatter;
    lastShadowScatterVisible = scatter.visible;
    scatterShadowSnap.length = 0;
    groundShadowVersion++;
  }
  // Check the ~2-10 shadow children in `scatter` directly so async trailing
  // `fillScatter` updates and direct visibility toggles are always observed.
  let snapIdx = 0;
  let scatterChanged = false;
  const children = scatter.children;
  for (let i = 0, len = children.length; i < len; i++) {
    const child = children[i];
    if (!child.userData.shadow) continue;
    const batch = child.userData.scatterBatch as ScatterBatchData | undefined;
    const mesh = child as THREE.InstancedMesh;
    const vis = mesh.visible;
    const count = batch ? mesh.count : (vis ? 1 : 0);
    const shadeVer = batch ? batch.shadeAttr.version : 0;
    const tex = batch ? batch.mapNode.value : (mesh.material as THREE.MeshBasicMaterial).map;
    const op = (mesh.material as THREE.MeshBasicMaterial).opacity;
    if (scatterShadowSnap[snapIdx] !== vis
      || scatterShadowSnap[snapIdx + 1] !== count
      || scatterShadowSnap[snapIdx + 2] !== shadeVer
      || scatterShadowSnap[snapIdx + 3] !== tex
      || scatterShadowSnap[snapIdx + 4] !== op) {
      scatterShadowSnap[snapIdx] = vis;
      scatterShadowSnap[snapIdx + 1] = count;
      scatterShadowSnap[snapIdx + 2] = shadeVer;
      scatterShadowSnap[snapIdx + 3] = tex;
      scatterShadowSnap[snapIdx + 4] = op;
      scatterChanged = true;
    }
    snapIdx += 5;
  }
  if (scatterShadowSnap.length !== snapIdx) {
    scatterShadowSnap.length = snapIdx;
    scatterChanged = true;
  }
  if (scatterChanged) groundShadowVersion++;

  const staticVer = staticResources.shadowVersion;
  if (staticResources !== lastShadowStatic
    || staticResources.group.visible !== lastShadowStaticVisible
    || staticVer !== lastShadowStaticVersion) {
    lastShadowStatic = staticResources;
    lastShadowStaticVisible = staticResources.group.visible;
    lastShadowStaticVersion = staticVer;
    groundShadowVersion++;
  }

  const vpW = Math.max(1, camera.right - camera.left);
  const vpH = Math.max(1, camera.top - camera.bottom);
  const explored = visibilityFor(game, localPlayer).explored;
  const animatedWater = !paused && ground.visible
    && hasAnimatedWaterInView(waterChunkIndex, cameraCenter, zoom, vpW, vpH, explored, revealMap);
  if (animatedWater) {
    const nowMs = performance.now();
    if (nowMs - lastWaterShadowRefreshMs >= WATER_SHADOW_REFRESH_MS) {
      lastWaterShadowRefreshMs = nowMs;
      groundShadowVersion++;
    }
  }
  groundShadowGate.setState(groundShadowVersion, false);
}

const spritePrewarmer = new IdleSpritePrewarmer();
let lastPrewarmGame: GameState | undefined;
let lastPrewarmPlayer: PlayerId | undefined;
let matchPrewarmCivs: string[] = [];
function prewarmCivsForMatch(): readonly string[] {
  if (lastPrewarmGame === game && lastPrewarmPlayer === localPlayer) return matchPrewarmCivs;
  lastPrewarmGame = game;
  lastPrewarmPlayer = localPlayer;
  const others: string[] = [];
  let ownCiv: string | undefined;
  for (const [idStr, player] of Object.entries(game.players)) {
    const civ = player?.civilization;
    if (!civ) continue;
    if (Number(idStr) === localPlayer) ownCiv = civ;
    else if (!others.includes(civ)) others.push(civ);
  }
  if (ownCiv && !others.includes(ownCiv)) others.push(ownCiv);
  matchPrewarmCivs = others;
  return matchPrewarmCivs;
}

// View-only transient effects (cosmetic feedback, never touches game state)
const effectPlayer = new EffectPlayer(game.seed, assets);
scene.add(effectPlayer.group);
const waypointOverlay = new WaypointOverlay();
scene.add(waypointOverlay.group);
const statusBarOverlay = new StatusBarOverlay();
let statusBarViewer: PlayerId | undefined;
scene.add(statusBarOverlay.group);
const rallyOverlay = new RallyOverlay();
scene.add(rallyOverlay.group);
const effectCache = createEffectTriggerCache();
const orderFeedbackDeduper = new LocalOrderFeedbackDeduper();
function resetFeedbackEffects(): void {
  effectCache.reset();
  orderFeedbackDeduper.reset();
  effectPlayer.reset(game.seed);
  lastAmbientTick = -1;
  rallyOverlay.clear();
}

const views = new Map<string, EntityView>();
const projectilePool = new ProjectileViewPool(scene, {
  create: () => view.createProjectileView(),
});
const ringPool: THREE.Mesh[] = [];
const outlinePool: THREE.Mesh[] = [];
// The group must keep the default renderOrder: a Group's renderOrder becomes
// the sort's groupOrder, which outranks every child's renderOrder, and the
// entity sprites live in groups at 0. Only with the markers also at group
// order 0 does their meshes' 950 put them above shadows (500+) but under
// bodies (1000+), so a building covers the back of its own ground outline.
const selectionRings = new THREE.Group();
scene.add(selectionRings);
const groundOrderRingsGroup = new THREE.Group();
scene.add(groundOrderRingsGroup);
interface GroundOrderRing {
  kind: 'attack-move' | 'patrol';
  point: Point;
  startedAt: number;
  mesh: THREE.Mesh;
}
let groundOrderRings: GroundOrderRing[] = [];
function clearGroundOrderRings(): void {
  for (const ring of groundOrderRings) {
    groundOrderRingsGroup.remove(ring.mesh);
    ring.mesh.geometry.dispose();
    (ring.mesh.material as THREE.Material).dispose();
  }
  groundOrderRings = [];
}
function spawnGroundOrderRing(kind: 'attack-move' | 'patrol', point: Point): void {
  if (groundOrderRings.length >= 12) {
    const oldest = groundOrderRings.shift()!;
    groundOrderRingsGroup.remove(oldest.mesh);
    oldest.mesh.geometry.dispose();
    (oldest.mesh.material as THREE.Material).dispose();
  }
  const mesh = view.createSelectionRing(kind === 'attack-move' ? ATTACK_MOVE_RING_COLOR : PATROL_RING_COLOR);
  mesh.renderOrder = 955;
  groundOrderRingsGroup.add(mesh);
  groundOrderRings.push({ kind, point: { ...point }, startedAt: performance.now() / 1000, mesh });
}
const SELECTION_COLOR = 0xf5f0dc;

/**
 * What a selection draws under an entity, as the DAT's obstruction shape has
 * it: the round outline under a unit, the outline box on the ground under a
 * building or resource. Both shapes use the manifest's own `outline_size` —
 * often different from the collision radius — falling back to the sim
 * footprint or radius for the open-content skin. A gate is two DAT units, one
 * per axis, so the turned one carries the swapped box.
 *
 * A carcass takes the shape of the DAT's own corpse unit rather than the live
 * animal's: `BOARX_D` obstructs nothing where `BOARX` obstructs like a unit, so
 * what was a ring around an animal becomes a flat box over what is left of it.
 */
function selectionMarker(entity: Entity): { shape: 'round' | 'square'; half: { x: number; y: number } } {
  const key = isGateKind(entity.kind) ? view.gateBoxKey(entity) : view.entityKey(entity);
  return view.resolveSelectionMarker(entity, importedEntity(key, entity.owner)?.selection);
}

/**
 * An enemy told to expect company flashes its own marker: the confirmation of
 * which of them a group was just sent at, which is the one case a player
 * cannot read off the board for themselves. Gaia and your own things do not —
 * a tree, a bush or your own mill blinking on every right-click is noise over
 * the question this exists to answer. That it happens is the reference; the
 * cadence and colour are not in
 * the owned files (the DAT's `unit_selection_color_1/2` exist but hold unused
 * palette index 0, and widgetui names no such widget — the behaviour lives in
 * the closed runtime), so both are approximated and recorded in
 * `docs/ledger.md`. Timed on the game clock like every other view animation.
 */
const targetFlashes = new TargetFlashTracker();
/** Real-time clock in shared multiplayer so target/move confirmation rings
 * animate immediately on pointerdown without waiting for tick drain; continuous
 * presentation clock in solo mode (frozen while paused for deterministic probes). */
const flashClock = (): number => (shared ? performance.now() / 1000 : motionTime);

/**
 * Placement preview: the building's own art where it will stand, over the tile
 * square it will occupy. Rebuilt whenever the chosen building changes, since
 * footprint size and sprite both depend on it.
 */
let ghostKind: BuildingKind | undefined;
/** The pending footprint, so a gate turning rebuilds the preview mesh. */
let ghostShape: string | undefined;
let ghostFootprint: THREE.Mesh | undefined;
let ghostView: EntityView | undefined;
let pointerWorld: Point = { x: 16, y: 9 };

const audioPlayer = new AudioPlayer(() => audioAssets, () => game.matchSeed ?? 0);
const musicPlayer = new MusicPlayer(() => audioAssets);
audioPlayer.setVolume(preferences.sound / 100);
musicPlayer.setVolume(preferences.music / 100);
const unlockAudio = (): void => { audioPlayer.unlock(); musicPlayer.unlock(); };
addEventListener('pointerdown', unlockAudio, { capture: true });
addEventListener('keydown', unlockAudio, { capture: true });
addEventListener('pagehide', () => { audioPlayer.stop(); musicPlayer.reset(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { audioPlayer.stop(); musicPlayer.update(false); }
});
function playSound(alias: string): void {
  audioPlayer.play(alias);
}

/** Selection and order voices have separate DAT event IDs. */
function playUnitSound(unit: Entity, cue: 'select' | 'train' | 'move' | 'attack' | 'construction'): void {
  // Her own voice: the skin that draws a villager speaks for her too.
  const variant = cue === 'train' ? unit.kind : chooseAnimation(game, unit).key;
  const variantKey = artKey(assets, unit, variant, game.matchSeed ?? 0);
  const baseKey = artKey(assets, unit, unit.kind, game.matchSeed ?? 0);
  const resolved = resolveUnitSoundAlias(audioAssets, variantKey, baseKey, unit.kind, cue);
  if (resolved) audioPlayer.play(resolved, cue === 'construction' ? 'ui' : 'voice');
}

/** One voice for a selection or an order, from the first owned unit in it. */
function acknowledge(cue: 'select' | 'move' | 'attack' = 'select'): void {
  const selected = ownSelected();
  const unit = selected.find(e => isUnit(e.kind)) ?? (cue === 'select' ? selected[0] : undefined);
  if (unit) playUnitSound(unit, cue);
}

/** A stand-in entity so the preview reuses the normal building rendering. */
function ghostEntity(kind: BuildingKind, at: Point): Entity {
  const rules = playerRules();
  return {
    id: 0, kind, owner: localPlayer, position: at,
    hp: 1, maxHp: 1, radius: rules.buildings[kind].radius,
    activity: 'idle', order: { kind: 'idle' },
    ...(rules.buildings[kind].footprint
      ? { footprint: buildingFootprint(game, kind, orientationOf(kind, at), localPlayer) }
      : {}),
  };
}

function disposeGhost(): void {
  if (ghostFootprint) {
    scene.remove(ghostFootprint);
    ghostFootprint.geometry.dispose();
    (ghostFootprint.material as THREE.Material).dispose();
    ghostFootprint = undefined;
  }
  if (ghostView) {
    retireEntityView(ghostView);
    ghostView = undefined;
  }
  ghostKind = undefined;
  ghostShape = undefined;
}

/** A rejected command, reported and sounded the way the game does. */
/**
 * Say why an order was refused. The simulation's reasons are its own words;
 * where the reference has a line for the same refusal -- "Not enough wood."
 * -- that line is shown instead (issue #70).
 */
function reject(reason: string): void {
  const short = /^not enough (food|wood|stone|gold)$/.exec(reason)?.[1];
  const said = short
    ? messages[`notEnough${short[0].toUpperCase()}${short.slice(1)}`]
    : undefined;
  hud.showMessage(said ?? reason);
  playSound('error');
}

/** Active pulsing battlefield flare rings (local and allied, 4s lifetime). */
const BATTLEFIELD_FLARE_MS = 4000;
const battlefieldFlares: { x: number; y: number; at: number; owner: PlayerId; ring: THREE.Mesh }[] = [];

/** The flare's pulse and sound at a world spot: the one signal both the
 * minimap and the map canvas drop (#389), relayed to same-team allies over shared play. */
function dropFlare(world: Point, owner: PlayerId = localPlayer, relay = true): void {
  hud.minimap.flare(world.x, world.y, owner);
  const ringColor = new THREE.Color(playerColorHex(assets, owner) ?? SEAT_DOT_COLORS[owner] ?? '#ffffff').getHex();
  const ring = view.createSelectionRing(ringColor);
  ring.renderOrder = 6100;
  scene.add(ring);
  battlefieldFlares.push({ x: world.x, y: world.y, at: performance.now(), owner, ring });
  playSound('flare');
  if (relay && shared) shared.flare(world.x, world.y);
}

function setSpectatorPerspective(next: SpectatorPerspective): void {
  if (!isSpectatorMode()) return;
  spectatorPerspective = next;
  const prevPlayer = localPlayer;
  const resolved = resolveSpectatorPerspective(next, localPlayer);
  if (hasSeat(game.players, resolved.viewer)) localPlayer = resolved.viewer;
  revealMap = resolved.revealAll;
  visibilityFor(game, localPlayer);
  hud.minimap.player = localPlayer;
  if (prevPlayer !== localPlayer) {
    scene.remove(fog.mesh);
    disposeObject(fog.mesh);
    fog.dispose();
    fog = view.createFog(game, localPlayer);
    scene.add(fog.mesh);
    fog.update(game);
    shownAge = playerFor(game, localPlayer).age;
    knownOwnUnits = new Set();
    lastAnnouncedNextId = game.nextId;
    cueWatcher = createCueWatcher();
    constructionCues = new ConstructionCues();
    herdableCues = new HerdableCues();
    armedInputs.clear(true);
  }
  cursorStamp = '';
  const rows = scoreRows();
  hud.updateResources(game, localPlayer, resourceStatus());
  hud.updateProduction(productionItems());
  hud.updateScore(rows);
  hud.setCommands(currentCommands());
  hud.setSelection(selectionInfo());
  updateSpectatorHud(rows);
}

function updateSpectatorHud(rows: ScoreRow[] = scoreRows()): void {
  if (!isSpectatorMode()) {
    hud.updateSpectator(undefined);
    return;
  }
  hud.updateSpectator(buildSpectatorHeaderModel(
    game,
    rows,
    spectatorPerspective,
    replay ? 'Replay' : 'Spectator',
    shared?.liveSeats,
  ));
}

function createHud(): Hud {
  const created = new view.Hud(app, uiAssets, {
    onOptions: () => hud.options.show({ preferences: { ...preferences, speed: speedIndex },
      speeds: GAME_SPEEDS.map(speed => speed.label), profiles: Object.keys(uiAssets?.hotkeyProfiles ?? { definitive: {} }),
      palettes: ['default', ...Object.keys(uiAssets?.colorPalettes ?? {})],
      showFps: perfOverlay.visible }),
    onShowFps: show => { perfOverlay.setVisible(show, perfTelemetry, performance.now()); },
    onPreferences: applyPreferences,
    onCommand: (id, shift) => runUiCommand(id, shift),
    onSpectatorPerspective: perspective => setSpectatorPerspective(perspective),
    onCancelCommand: (id, shift) => {
      if (id === 'reseed-farm') runUiCommand('cancel-reseed-farm', shift);
    },
    // Enter'd chat (#318): the relay echoes to the sender too, so the line
    // shows once, from the host, for every delivered seat.
    onChatSend: draft => sendChat(draft),
    onTribute: (amounts, recipient) => {
      if (isSpectatorMode() || matchOver(game)) return { ok: false, reason: 'read-only' };
      return applyCommand(game, { kind: 'tribute-batch', player: localPlayer, recipient, amounts });
    },
    onMinimapNavigate: canvasPoint => {
      const world = hud.minimap.fromCanvas(game, canvasPoint.x, canvasPoint.y);
      cameraCenter = clampCameraCenter(elevatedWorldToIso(game, world.x, world.y), cameraBoundsForMap(game.width, game.height));
    },
    // A right press on the minimap is one ground order for the selected owned
    // units (#391): never an entity pick, building order or camera move.
    onMinimapOrder: (canvasPoint, queue) => {
      if (isSpectatorMode()) return;
      if (garrisonActors.length) { garrisonActors = []; return; }
      const world = hud.minimap.fromCanvas(game, canvasPoint.x, canvasPoint.y);
      if (minimapOrderTarget(game, world)) contextOrder(world, { queue, groundOnly: true });
    },
    onFlare: canvasPoint => {
      if (isSpectatorMode()) { hud.consumeFlare(); return; }
      const world = hud.minimap.fromCanvas(game, canvasPoint.x, canvasPoint.y);
      // The same on-map guard as movement: an off-board press keeps the
      // flare armed for the next valid click, with no pulse or sound (#389).
      if (!minimapOrderTarget(game, world)) return;
      hud.consumeFlare();
      dropFlare(world);
    },
    // Arming the flare is the newest armed intent: it clears the armed
    // command modes so only one intent is ever armed (#391 review).
    onFlareArmed: armed => armedInputs.onFlareArmed(armed),
    onSelectIdleVillager: () => selectIdleVillager(),
    onConfirmDeleteKey: shiftKey => {
      if (shiftKey || safeDeleteGuard.confirmWithinWindow(performance.now())) return true;
      const critical = ownSelected().filter(isCriticalCompletedBuilding);
      if (!critical.length) return true;
      hud.showMessage(formatSafeDeleteWarning(critical, displayName));
      return false;
    },
    onUngarrisonUnit: (buildingId, unitId) => {
      if (replay) return;
      const result = applyCommand(game, { kind: 'ungarrison', player: localPlayer, buildingId, unitId });
      if (!result.ok) reject(result.reason);
      hud.setSelection(selectionInfo());
    },
    onWonderFocus: id => {
      const e = game.entities.find(e => e.id === id && e.kind === 'wonder' && !e.dead);
      if (e) cameraCenter = elevatedWorldToIso(game, e.position.x, e.position.y);
    },
    onSelectMember: (id, modifiers) => {
      const next = applySelectionMemberClick(selectedIds, game.entities, id, modifiers);
      selectEntities(next);
      hud.setSelection(selectionInfo());
    },
    onFocusProducer: id => {
      const producer = game.entities.find(e => e.id === id && !e.dead);
      if (!producer) return;
      selectEntities([producer.id]);
      cameraCenter = elevatedWorldToIso(game, producer.position.x, producer.position.y);
      hud.setSelection(selectionInfo());
    },
    onCancelGlobalProduction: (producerId, kind) => {
      if (replay) return;
      const command = resolveGlobalQueueCancel(game, localPlayer, producerId, kind);
      if (!command) return;
      const result = applyCommand(game, command);
      if (!result.ok) reject(result.reason);
      hud.setSelection(selectionInfo());
      hud.updateProduction(productionItems());
    },
    onCancelTraining: (buildingId, index) => {
      if (isSpectatorMode()) return;
      applyCommand(game, { kind: 'cancel-train', player: localPlayer, buildingId, index });
      hud.setSelection(selectionInfo());
    },
    onCancelResearch: (buildingId, index) => {
      if (isSpectatorMode()) return;
      const result = applyCommand(game, { kind: 'cancel-research', player: localPlayer, buildingId, index });
      if (!result.ok) reject(result.reason);
      hud.setSelection(selectionInfo());
    },
    onCancelReseed: (buildingId, shift) => {
      if (replay) return;
      const result = applyCommand(game, {
        kind: 'cancel-reseed', player: localPlayer, buildingId, count: shift ? BATCH_TRAIN_COUNT : 1,
      });
      if (!result.ok) reject(result.reason);
      hud.setCommands(currentCommands());
      hud.setSelection(selectionInfo());
    },
    onMenu: action => {
      if (action === 'pause') setPaused(!paused);
      if (action === 'resume') setPaused(false);
      if (action === 'restart') {
        if (setupKnown) restart();
        else { hud.hideEnd(); hud.openLab(); }
      }
      if (action === 'quit') {
        // A real destination, not a reload (#349 stage 2): the match stays
        // behind the start screen, paused, and the screen can return to it.
        if (!shared) setPaused(true);
        heldKeys.clear();
        dragStart = undefined;
        wallStart = undefined;
        selectionBox.style.display = 'none';
        startScreen.open({ liveMatch: true });
      }
      if (action === 'resign') {
        if (shared || replay || matchOver(game) || ended) return;
        setPaused(true);
        ended = true;
        hud.setResignEnabled(false, 'the match has already ended');
        hud.showMessage('You have resigned.');
        hud.showEnd('defeat', !!game.armies, postGameSummary('defeat'));
      }
    },
    onExportReplay: () => {
      if (game.armies || shared || replay) {
        hud.showMessage('Replay export is only available in 2-seat solo matches.');
        return;
      }
      const exported = downloadReplayRecord({
        seed: activeSetup.seed,
        map: activeSetup.map,
        state: game,
        commands: recordedCommands,
        checksums: recordedChecksums,
        rulesOrigin: assets ? 'imported' : 'fallback',
      });
      hud.showMessage(`Saved replay: ${exported.filename}`);
    },
    onResumePause: () => { if (paused) setPaused(false); },
    onReplayFile: record => {
      // Review finding 2: a replay loaded from the start screen's setup
      // surface must take over the page — successful loads leave the start
      // screen; rejected or cancelled loads leave the setup surface up.
      if (startReplay(record)) {
        hud.toggleMenu(false);
        startScreen.close();
      }
    },
    onSound: alias => playSound(alias),
    onLaunchCampaign: (entry, difficulty, options) => {
      const usedSeed = options?.seed ?? entry.account.defaultSeed;
      const populationLimit = options?.populationLimit;
      if (shared) {
        if (localPlayer !== 1 || shared.spectator) {
          hud.showMessage('Only Player 1 (host) can launch a shared co-op match');
          return false;
        }
        if (shared.liveSeats[1] || shared.liveSeats[2]) {
          hud.showMessage('Live-agent hosts stay 1v1; use the household host for multi-seat co-op matches');
          return false;
        }
        const message: RestartCampaignMessage = {
          type: 'restart-campaign',
          account: entry.account,
          difficulty,
          seed: usedSeed,
          ...(populationLimit !== undefined ? { populationLimit } : {}),
        };
        if (!shared.send(message)) {
          hud.showMessage('Disconnected from shared host');
          return false;
        }
        activeCampaign = entry.scenarioId ? { scenarioId: entry.scenarioId, roles: new Map(), difficulty } : undefined;
        hud.toggleMenu(false);
        startScreen.close();
        hud.showMessage(`Launching shared ${entry.account.title} (${difficulty})…`);
        return true;
      }
      try {
        const launched = launchBattleAccount(entry.account, {
          difficulty,
          rules,
          scenarioId: entry.scenarioId,
          seed: usedSeed,
          ...(populationLimit !== undefined ? { populationLimit } : {}),
        });
        replay = undefined;
        clearSession();
        activeCampaign = { scenarioId: launched.scenarioId, roles: launched.roles, difficulty };
        activeSetup = {
          map: launched.account.map,
          seed: usedSeed,
          ...(populationLimit !== undefined ? { populationLimit } : {}),
        };
        setupKnown = true;
        matchEngaged = true;
        game = launched.state;
        paused = false;
        const url = new URL(location.href);
        url.searchParams.delete('map'); url.searchParams.delete('seed'); url.searchParams.delete('mode');
        url.searchParams.delete('menu');
        history.replaceState(null, '', url);
        resetMatchView();
        startScreen.close();
        return true;
      } catch (error) {
        hud.showPopup(error instanceof Error ? error.message : String(error));
        return false;
      }
    },
    onStartMatch: setup => {
      if (!restart(setup, true)) return false;
      // The menu now owns setup. Keep solo/player flags, and let ordinary
      // reloads resume the saved match instead of re-dealing an old URL map.
      // Starting a game also leaves the startup flow, so a reload after it
      // resumes the match rather than reopening the start screen.
      const url = new URL(location.href);
      url.searchParams.delete('map'); url.searchParams.delete('seed'); url.searchParams.delete('mode');
      url.searchParams.delete('menu');
      history.replaceState(null, '', url);
      startScreen.close();
      return true;
    },
  }, messages);
  created.playerColors = assets?.playerColors;
  created.setPalette(preferences.palette);
  created.minimap.player = localPlayer;
  configureMapMenu(created);
  // #349 stage 2: Quit Current Game needs a working start destination on an
  // standalone page, pinned or not; the state is re-applied whenever the HUD is
  // rebuilt on hot reload.
  created.setQuitToStart(quitToStartAvailable(shared !== undefined),
    'the shared match keeps running for the other player');
  const hasLiveAiMind = Boolean(
    shared?.liveSeat?.mind || Object.values(shared?.liveSeats ?? {}).some(seat => seat?.mind),
  );
  created.setLiveAiEnabled(hasLiveAiMind);
  created.techtree.onSelectCiv = civKey => {
    const tree = uiAssets?.techTrees?.[civKey];
    if (tree && uiAssets?.techTreeLayout) {
      created.techtree.show(techTreeModel(tree, game, localPlayer, uiAssets.techTreeStrings, civKey, Object.keys(uiAssets.techTrees!)));
    }
  };
  created.setResignEnabled(!shared && !replay && !matchOver(game) && !ended,
    shared ? 'shared multiplayer resign is not yet available' : 'resign is unavailable in this mode');
  created.setExportReplayEnabled(!game.armies && !shared && !replay);
  perfOverlay.attach(created.perfOverlayElement, perfTelemetry, performance.now());
  return created;
}

function configureMapMenu(target: Hud): void {
  const canConfigure = !shared ? true : shared.spectator ? shared.canControlPlayback : localPlayer === 1;
  target.configureMapMenu(mapChoices(messages), { ...activeSetup, mode: game.mode ?? 'random-map',
    populationLimit: game.populationLimit ?? rules.populationLimit, wonderVictory: game.wonderVictory }, canConfigure, messages, setupKnown && matchEngaged, shared !== undefined);
  const profiles = [rules, ...Object.values(rules.civilizations ?? {}).filter(profile => profile.civilization.enabled !== false)];
  const civChoices = profiles.map(profile => ({
    id: profile.civilization.key,
    label: profile.civilization.displayName ?? profile.civilization.name,
  }));
  // #374: an army roster deals its own sparse seats, so `civilizationSelection`
  // intentionally returns `undefined` while the HUD skin still applies; the
  // additive `configureLobbyRoster` call below populates the 5-seat Unranked
  // Lobby table with the active match's exact occupied seats, teams, and civs.
  const selections = civilizationSelection(game);
  target.configureCivilizations(civChoices, selections, canConfigure,
    messages.civilization ?? 'Civilization', playerRules().civilization.internalName, playerRules().civilization.hudStyle);
  const activeSeats = occupiedSeats(game).map(seat => ({
    id: seat,
    team: (game.armies ? (teamOfSeat(game, seat) === 2 ? 2 : 1) : (seat === 2 ? 2 : 1)) as 1 | 2,
    civ: playerFor(game, seat).civilization,
  }));
  const lobbyLiveSeats: Partial<Record<PlayerId, { modelID: string; providerID?: string; strategy?: string }>> = {};
  for (const seat of [1, 2, 3, 4, 5] as const) {
    const info = shared?.liveSeats?.[seat];
    if (info?.modelID) {
      lobbyLiveSeats[seat] = {
        modelID: info.modelID,
        ...(info.providerID ? { providerID: info.providerID } : {}),
        ...(info.strategy ? { strategy: info.strategy } : {}),
      };
    }
  }
  target.configureLobbyRoster({
    choices: civChoices,
    seats: activeSeats,
    enabled: canConfigure,
    shared: shared !== undefined,
    activeScenarioId: activeCampaign?.scenarioId,
    activeDifficulty: activeCampaign?.difficulty,
    ...(Object.keys(lobbyLiveSeats).length > 0 ? { liveSeats: lobbyLiveSeats } : {}),
  });
  if (game.armies) target.setRestartUnavailable('army matches deal fixed rosters');
}

// #349 stage 2: the start screen — the pre-match destination for start ->
// Single Player -> match setup -> Start Game, separate from the pause menu.
// A normal fresh standalone launch (including ?solo=1) starts here; ?menu=0, explicit
// ?map=/?seed=/?mode= boards, restored sessions and shared connections all
// keep going straight to their match, and ?menu=1 forces the screen for
// solo sessions only (the deterministic QA entry). The hidden placeholder
// board is paused while the screen is up so it cannot end or progress
// unseen — and it is never a real match: until something engages a match
// (Start Game, a replay, or returning to a restored board), the session
// snapshot must not save the placeholder as if the player had one.
const startBoot = startScreenBoot(pageParams, restored !== undefined, shared !== undefined);
let matchEngaged = !startBoot.show || startBoot.liveMatch;
if (matchEngaged && setupKnown && !shared && !restored) saveMapPreference(activeSetup);
let ended = false;
let activeCampaign: { scenarioId?: HistoricalScenarioId; roles: Map<PlayerId, CoopAiRole>; difficulty?: CampaignDifficulty } | undefined;
/** Chat lines wear their sender's score-panel name and colour (#318), and
 * `@mention` Tab-completion tracks occupied seats & team mode (#462). */
function wireHudChat(): void {
  hud.chat.presence = seat => {
    const presence = seatPresence(seat as PlayerId);
    return { name: presence.name, color: presence.color };
  };
  hud.chat.mentionTargets = () => buildMentionTargets(
    occupiedSeats(game).map(seat => {
      const presence = seatPresence(seat);
      return { seat, name: presence.name, color: presence.color };
    }),
    game.armies !== undefined,
  );
}

let hud = createHud();
wireHudChat();
const startScreen = new StartScreen(app, uiAssets, {
  onSinglePlayer: () => hud.openLab(),
  onReturnToMatch: () => {
    startScreen.close();
    matchEngaged = true;
    if (matchOver(game)) presentMatchProgress(scoreRows(), true);
    else if (!shared && paused && !matchOver(game)) hud.showMessage('Match paused — press F3 to resume');
  },
  onSound: alias => playSound(alias),
});
if (startBoot.show) {
  if (!shared) paused = true;
  startScreen.open({ liveMatch: startBoot.liveMatch });
}

function syncReplayControls(): void {
  if (!replay) {
    replayControls.reset();
    return;
  }
  replayControls.update({
    active: true,
    blocked: startScreen.shown || hud.menuOpen || hud.modalOpen,
    paused,
    speed: gameSpeed(),
    tick: game.tick,
    totalTicks: replay.lastTick,
    pov: revealMap ? 'all' : localPlayer,
    seats: occupiedReplaySeats(game, seat => playerColorHex(assets, seat) ?? SEAT_DOT_COLORS[seat]),
    verified: replay.verified,
    totalChecksums: replay.checksums.size,
    failed: replay.failed,
  });
}

function setReplayPov(pov: ReplayPov): void {
  if (!replay) return;
  if (pov === 'all') {
    revealMap = true;
    fog.mesh.visible = false;
  } else if (hasSeat(game.players, pov)) {
    revealMap = false;
    if (localPlayer !== pov) {
      localPlayer = pov;
      visibilityFor(game, localPlayer);
      hud.minimap.player = localPlayer;
      scene.remove(fog.mesh);
      disposeObject(fog.mesh);
      fog.dispose();
      fog = view.createFog(game, localPlayer);
      scene.add(fog.mesh);
      shownAge = playerFor(game, localPlayer).age;
      knownOwnUnits = new Set();
      fallowFarms.reset();
      cueWatcher = createCueWatcher();
      constructionCues = new ConstructionCues();
      worldSounds = new WorldSounds();
      herdableCues = new HerdableCues();
      selectEntities([]);
    }
    fog.mesh.visible = true;
    fog.update(game);
  }
  hud.updateResources(game, localPlayer, resourceStatus());
  hud.setCommands(currentCommands());
  hud.setSelection(selectionInfo());
  syncReplayControls();
}

const replayControls = new ReplayControls(app, {
  onTogglePause: () => {
    if (!replay) return;
    setPaused(!paused);
    syncReplayControls();
  },
  onSetSpeed: multiplier => {
    if (!replay) return;
    replaySpeedMultiplier = multiplier;
    syncReplayControls();
  },
  onStepForward: ticks => {
    if (!replay) return;
    const outcome = advanceReplayTicks({
      game,
      commands: replay.commands,
      checksums: replay.checksums,
      lastTick: replay.lastTick,
      steps: ticks,
      verified: replay.verified,
      failed: replay.failed,
      apply: applyLocalCommand,
      step: stepGame,
      checksum: checksumState,
      isOver: matchOver,
    });
    replay.verified = outcome.verified;
    replay.failed = outcome.failed;
    if (outcome.desyncTick !== undefined) hud.showMessage(`Replay desync at tick ${outcome.desyncTick}`);
    if (outcome.completedJustNow) hud.showMessage(`Replay verified: ${replay.verified} checksums match`);
    soloInterpolation.clear();
    accumulator = 0;
    motionTime = gameTimeSeconds(game);
    hudClock = 1;
    syncReplayControls();
  },
  onSelectPov: pov => setReplayPov(pov),
  onLoadReplayRecord: record => {
    if (startReplay(record)) {
      hud.toggleMenu(false);
      startScreen.close();
      syncReplayControls();
    }
  },
  onError: message => hud.showPopup(message),
  onSound: alias => playSound(alias),
});

function setPreferredSpeed(speed: number): void {
  if (!canControlMatchSettings()) { hud.showMessage('Spectators cannot change match settings'); return; }
  preferences = { ...preferences, speed };
  savePreferences(preferences);
  if (shared) shared.send({ type: 'settings', speed });
  else speedIndex = speed;
  syncClockAndPauseHud();
}

function applyPreferences(value: Preferences): void {
  const next = normalizePreferences(value);
  if (next.speed !== speedIndex) setPreferredSpeed(next.speed);
  preferences = next;
  savePreferences(preferences);
  audioPlayer.setVolume(preferences.sound / 100);
  musicPlayer.setVolume(preferences.music / 100);
  musicPlayer.update(preferences.music > 0 && !paused && !matchOver(game) && !document.hidden);
  hud.setPalette(preferences.palette);
  hud.setCommands(currentCommands());
  hud.setSelection(selectionInfo());
  hud.updateScore(scoreRows());
}

function matchClockSnapshot() {
  const player = playerFor(game, localPlayer);
  const setting = GAME_SPEEDS[speedIndex] ?? GAME_SPEEDS[0];
  return {
    elapsedSeconds: gameTimeSeconds(game),
    speedMultiplier: setting.multiplier,
    speedLabel: setting.label,
    ageLabel: AGE_NAMES[player?.age ?? 0] ?? 'Dark Age',
    population: player?.population ?? 0,
    populationCap: player?.populationCap ?? 0,
    paused,
    shared: !!shared,
  };
}

function syncClockAndPauseHud(): void {
  hud.updatePauseBanner(paused, !!shared, matchOver(game));
  hud.updateMatchClock(matchClockSnapshot());
}

function setPaused(value: boolean): void {
  if (!canControlMatchSettings()) { hud.showMessage('Spectators cannot change match settings'); return; }
  if (shared) shared.send({ type: 'settings', paused: value });
  else paused = value;
  syncClockAndPauseHud();
}

/** One composed chat line (#318). On the shared host the relay decides
 * delivery and echoes it back, so nothing is added locally; solo and
 * replays have no audience and the line echoes on the spot, like the
 * reference's own local-only chat. */
function sendChat(draft: ChatDraft): void {
  if (shared) {
    if (!shared.chat(draft.audience, draft.text, draft.to as PlayerId | undefined)) {
      hud.showMessage('Chat was not sent — reconnecting to the host…');
    }
    return;
  }
  hud.chat.show({
    from: localPlayer,
    audience: draft.audience,
    ...(draft.to !== undefined ? { to: draft.to } : {}),
    text: draft.text,
  });
}

if (shared) {
  paused = shared.settings.paused;
  speedIndex = shared.settings.speed;
  syncClockAndPauseHud();
  shared.onSettings = settings => {
    paused = settings.paused;
    speedIndex = settings.speed;
    syncClockAndPauseHud();
  };
  shared.onNotice = notice => hud.showMessage(notice);
  shared.onTributeApplied = tribute => {
    matchStats.recordTribute(tribute.sender, tribute.recipient, tribute.transfers);
    const notice = formatTributeNotice(tribute, localPlayer, seatNames(scoreRows()));
    if (notice) hud.showMessage(notice);
  };
  shared.onLiveSeats = () => {
    const rows = scoreRows();
    hud.updateScore(rows);
    updateSpectatorHud(rows);
  };
  shared.onFlare = ({ player, x, y }) => {
    if (player !== localPlayer) dropFlare({ x, y }, player, false);
  };
  shared.onChat = chat => hud.chat.show(chat);
  shared.onSnapshot = (state, changedMap) => {
    visibilityFor(state, localPlayer);
    game = state;
    soloInterpolation.clear();
    motionTime = gameTimeSeconds(game);
    resetFeedbackEffects(); // Includes same-map recovery/resync.
    invalidateFrameCaches();
    rules = state.rules;
    if (shared.setup) {
      const different = !setupKnown || activeSetup.map !== shared.setup.map || activeSetup.seed !== shared.setup.seed
        || (activeSetup.mode ?? 'random-map') !== (shared.setup.mode ?? 'random-map');
      activeSetup = shared.setup;
      setupKnown = true;
      saveMapPreference(activeSetup);
      if (different && !changedMap) configureMapMenu(hud);
    }
    if (changedMap) {
      resetMatchView();
    }
    // Same-map recovery replaces authoritative data only. syncScene reconciles
    // entity ids on the next frame; terrain, HUD, camera and textures survive.
  };
  const roleSummary = shared.spectator ? 'spectator' : `player ${localPlayer}`;
  hud.showMessage(`Shared match — ${roleSummary}${paused ? ' — paused (F3 to resume)' : ''}`);
  if (launchFailure) hud.showPopup(launchFailure);
}

// Text-based debug protocol for the dev server's /__debug endpoint. Loaded
// dynamically so none of it reaches a production bundle.
async function installDevelopmentDebug(): Promise<void> {
  const { installDebug } = await import('./dev-debug');
  const debugViews = new Proxy(views, {
    get(target, prop) {
      if (prop === 'get') {
        return (key: string) => target.get(key) ?? staticResources.debugView(key);
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  installDebug({
    game: () => game,
    connection: () => ({ player: localPlayer, connected: shared?.connected ?? false, paused,
      speed: speedIndex, pendingTicks: shared?.pendingTicks ?? 0, synchronization: shared?.stats, presentationRebuilds,
      setup: setupKnown ? activeSetup : undefined }),
    renderPosition,
    resync: () => shared?.requestResync(),
    cameraCenter: () => cameraCenter,
    zoom: () => zoom,
    selectedIds: () => selectedIds,
    flashTarget: () => targetFlashes.latestEntityId(),
    apply: command => applyCommand(game, command),
    select: ids => { selectEntities(ids); hud.setSelection(selectionInfo()); hud.setCommands(currentCommands()); },
    lookAt: point => {
      cameraCenter = elevatedWorldToIso(game, point.x, point.y);
      camera.position.set(cameraCenter.x, cameraCenter.y, 10);
      camera.zoom = zoom;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld();
      syncScene(motionTime);
    },
    renderer,
    adapterInfo: webgpuProbe.adapterDesc !== undefined || webgpuProbe.isFallbackAdapter !== undefined
      ? { adapterDesc: webgpuProbe.adapterDesc, isFallbackAdapter: webgpuProbe.isFallbackAdapter }
      : undefined,
    perf: () => perfTelemetry.snapshot(),
    scene,
    camera,
    views: debugViews,
    // A getter: asset hot replacement reassigns `assets` (see import.meta.hot below).
    get assets() { return assets; },
  });
}

function restart(
  setup: MatchSetup | undefined = setupKnown ? restartSetup(activeSetup) : undefined,
  explicitStart = false,
): boolean {
  // #374: an implicit pause-menu restart re-deals exactly seats 1 and 2; an
  // army roster keeps the seats its scenario dealt, so keep implicit restart
  // refused while allowing explicit new-match launches from the Unranked Lobby.
  if (game.armies && !explicitStart) { hud.showMessage('Restart is unavailable for army matches'); return false; }
  if (!validMatchSetup(setup)) return false;
  if (setup.civilizations && ![1, 2].every(player => civilizationRules(rules, setup.civilizations![player as 1 | 2]))) return false;
  if (shared) {
    if (shared.spectator ? !shared.canControlPlayback : localPlayer !== 1) {
      hud.showMessage('Ysgramor starts a new match');
      return false;
    }
    return shared.send({ ...setup, type: 'restart' });
  }
  const sides = setup.civilizations ?? { 1: playerFor(game, 1).civilization, 2: playerFor(game, 2).civilization };
  if (setup.preset === '2v1' || setup.preset === '2v2') {
    const seats = buildCoopSeats(setup.preset, sides[1], sides[2]);
    let nextState: GameState;
    try {
      nextState = createArmyGame(setup.seed, rules, seats, {
        map: setup.map,
        populationLimit: setup.populationLimit,
        mode: setup.mode,
        wonderVictory: setup.wonderVictory,
      });
    } catch (error) {
      hud.showPopup(error instanceof Error ? error.message : String(error));
      return false;
    }
    playerFor(nextState, 1).autoReseedFarms = true;
    replay = undefined;
    activeCampaign = undefined;
    clearSession();
    activeSetup = { ...setup, civilizations: sides };
    setupKnown = true;
    matchEngaged = true;
    game = nextState;
    paused = false;
    resetMatchView();
    return true;
  }
  const next = trySoloLaunch({ ...setup, civilizations: sides }, rules, message => hud.showPopup(message));
  if (!next) return false;
  const wasReplay = replay !== undefined;
  replay = undefined;
  if (wasReplay) {
    localPlayer = 1;
    revealMap = false;
    spectatorPerspective = 1;
    replaySpeedMultiplier = undefined;
  }
  activeCampaign = undefined;
  clearSession();
  activeSetup = next.setup;
  setupKnown = true;
  matchEngaged = true;
  game = next.state;
  saveMapPreference(activeSetup);
  saveSession(game, activeSetup);
  paused = false;
  resetMatchView();
  return true;
}

function resetMatchView(): void {
  resetFeedbackEffects();
  hud.toggleMenu(false);
  hud.minimap.clearAlerts();
  waypointOverlay.clear();
  statusBarOverlay.clear();
  cameraCenter = homeCamera(game);
  controlGroups.clear();
  unitStanceState.clear();
  selectEntities([]);
  armedInputs.clear(true);
  clearGroundOrderRings();
  targetFlashes.reset();
  aiClock = 0;
  accumulator = 0;
  soloInterpolation.clear();
  motionTime = gameTimeSeconds(game);
  ended = false;
  recordedCommands = [];
  recordedChecksums = [{ tick: game.tick, hash: checksumState(game) }];
  hud.setResignEnabled(!shared && !replay,
    shared ? 'shared multiplayer resign is not yet available' : 'resign is unavailable in this mode');
  hud.setExportReplayEnabled(!game.armies && !shared && !replay);
  announcedDefeats = new Set(defeatedSeats(game));
  shownAge = playerFor(game, localPlayer).age;
  knownOwnUnits = new Set();
  fallowFarms.reset();
  cueWatcher = createCueWatcher();
  worldAlertWatcher = createWorldAlertWatcher();
  eventFeed.reset();
  matchStats.reset();
  hud.updateEventFeed([]);
  constructionCues = new ConstructionCues();
  worldSounds = new WorldSounds();
  herdableCues = new HerdableCues();
  audioPlayer.reset();
  musicPlayer.reset();
  replayControls.reset();
  spritePrewarmer.reset();
  lastPrewarmGame = undefined;
  rebuildPresentation();
  syncReplayControls();
}

const ownSelected = (): Entity[] => {
  if (selectedIds.length === 0) return [];
  const nonRes = getSpatialEntities(game).nonResRefs;
  const out: Entity[] = [];
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const e = nonRes[i];
    if (e.owner === localPlayer && !e.dead && selectedIds.includes(e.id)) out.push(e);
  }
  return out;
};

const hasOwnSelectedVillager = (): boolean => {
  if (selectedIds.length === 0) return false;
  const nonRes = getSpatialEntities(game).nonResRefs;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const e = nonRes[i];
    if (e.kind === 'villager' && e.owner === localPlayer && !e.dead && selectedIds.includes(e.id)) return true;
  }
  return false;
};

const loadedTransport = (e: Entity): boolean =>
  !!e.garrison?.length && isUnit(e.kind) && !!unitRulesForEntity(game, e).transportCapacity;

function selectIdleVillager(selectAll = false): void {
  const idle = game.entities.filter(e => isIdleVillager(e, localPlayer));
  const result = cycleEntities(idle, selectedIds, selectAll);
  if (!result) { hud.showMessage('No idle villagers'); return; }
  selectEntities(result.ids);
  const position = renderPosition(result.focus);
  cameraCenter = elevatedWorldToIso(game, position.x, position.y);
  // Spawn idle pointer effect above the villager (if manifest has it)
  if (!selectAll && assets?.particles?.['idlepointer']) {
    effectPlayer.spawn('idlepointer', position, motionTime, performance.now() / 1000,
      { entityId: result.focus.id, once: true, offsetY: 60 });
  }
}

function selectIdleMilitary(selectAll = false): void {
  const idle = game.entities.filter(e => isIdleMilitary(e, localPlayer));
  const result = cycleEntities(idle, selectedIds, selectAll);
  if (!result) { hud.showMessage('No idle military'); return; }
  selectEntities(result.ids);
  const position = renderPosition(result.focus);
  cameraCenter = elevatedWorldToIso(game, position.x, position.y);
}

const armedInputs = createArmedIntentController({
  clearCommands: () => {
    buildMenuState.clearMode();
    buildChainCount = 0;
    wallStart = undefined;
    repairMode = false;
    groundAttackers = [];
    attackMoveMode = undefined;
    attackMoveActors = [];
    gatherPointBuildings = [];
    unloadShips = [];
    garrisonActors = [];
  },
  hasCommand: () => groundAttackers.length > 0 || attackMoveMode !== undefined
    || gatherPointBuildings.length > 0
    || unloadShips.length > 0 || garrisonActors.length > 0 || buildMode !== undefined || repairMode,
  isFlareArmed: () => hud.flareArmed,
  consumeFlare: () => { hud.consumeFlare(); },
});

function runUiCommand(id: string, shift = false): void {
  if (id === 'chat') {
    // The menu-panel chat button (#318): the same box Enter opens, to everyone.
    hud.chat.open(shift ? 'team' : 'all');
    return;
  }
  if (id === 'objectives') {
    hud.objectives.show(buildObjectivesBriefing(game, localPlayer, {
      map: activeSetup.map, scenarioId: activeCampaign?.scenarioId, strings: uiAssets?.objectivesStrings, names: seatNames(scoreRows()),
    }));
    return;
  }
  if (id === 'techtree') {
    const ownCiv = playerFor(game, localPlayer).civilization;
    const tree = uiAssets?.techTrees?.[ownCiv];
    if (tree && uiAssets?.techTreeLayout) {
      hud.techtree.show(techTreeModel(tree, game, localPlayer, uiAssets.techTreeStrings, ownCiv, Object.keys(uiAssets.techTrees!)));
    }
    return;
  }
  if (id === 'market-tribute' || id === 'diplomacy') {
    hud.diplomacy.show(diplomacyModel(game, localPlayer, scoreRows(), isSpectatorMode()));
    return;
  }
  if (isSpectatorMode()) return;
  if (id === 'treason') {
    const castle = ownSelected().find(e => e.kind === 'castle' && e.buildProgress === undefined);
    if (castle) { const result = applyCommand(game, { kind: 'treason', player: localPlayer, castleId: castle.id }); if (!result.ok) reject(result.reason); }
    return;
  }
  if (id.startsWith('exchange-')) {
    const [, side, resource] = id.split('-');
    const market = ownSelected().find(e => e.kind === 'market' && e.buildProgress === undefined);
    if (market) {
      const result = applyCommand(game, { kind: 'exchange', player: localPlayer, marketId: market.id,
        side: side as 'buy' | 'sell', resource: resource as Commodity, amount: shift ? 500 : 100 });
      if (!result.ok) {
        reject(result.reason);
      } else {
        hud.updateResources(game, localPlayer, resourceStatus());
        hud.setCommands(currentCommands());
        hud.setSelection(selectionInfo());
      }
    }
    return;
  }
  const rules = playerRules();
  if (replay) return;
  const selection = ownSelected();
  if (id === 'set-gather-point') {
    const buildings = selection.filter(e => isBuilding(e.kind) && e.buildProgress === undefined
      && trainableAt(e.kind as BuildingKind).length > 0).map(e => e.id);
    armedInputs.armCommand(() => {
      gatherPointBuildings = buildings;
      gatherPointSelection = selectedIds.join(',');
    });
    return;
  }
  if (id.startsWith('build-')) {
    const kind = id.slice('build-'.length) as BuildingKind;
    const missingPrereqs = describeBuildingPrerequisites(game, localPlayer, kind, displayName);
    if (missingPrereqs.length) { reject(missingPrereqs[0]); return; }
    // The reference lets the press through and says what is short rather
    // than greying the button (issue #70); nothing is placed until it is paid.
    const short = shortfall(game, localPlayer, buildingRulesFor(game, localPlayer, kind).cost);
    if (short) { reject(`not enough ${short}`); return; }
    if (kind === buildMode && rules.buildings[kind].footprint) {
      gateOrientation = gateOrientation === 'x' ? 'y' : 'x';
    }
    armedInputs.armCommand(() => { buildMenuState.armBuild(kind); });
    return;
  }
  if (id === 'stop') {
    if (selection.length) applyCommand(game, { kind: 'stop', player: localPlayer, entityIds: selection.map(e => e.id) });
    return;
  }
  if (id === 'auto-scout') {
    const scouts = selection.filter(e => canAutoScout(game, e));
    if (!scouts.length) return;
    const result = applyCommand(game, { kind: 'auto-scout', player: localPlayer, entityIds: scouts.map(e => e.id) });
    if (!result.ok) { reject(result.reason); return; }
    if (!shared && !scouts.some(e => e.order.kind === 'auto-scout')) {
      hud.showMessage('Nothing left to explore');
    } else {
      acknowledge('move');
    }
    return;
  }
  if (id.startsWith('train-')) {
    const unit = id.slice('train-'.length) as UnitKind;
    // Shift asks for five, or as many of the five as the queue and the price
    // allow (issue #76), balanced across all selected eligible buildings: each
    // goes through the same standard `train` command, and pre-checking prevents
    // error spam in both solo and shared multiplayer.
    const plan = planTrainBatch(game, localPlayer, selection, unit, shift ? BATCH_TRAIN_COUNT : 1);
    if (!plan.commands.length) {
      if (plan.refusal) reject(plan.refusal);
      return;
    }
    for (let queued = 0; queued < plan.commands.length; queued++) {
      const result = applyCommand(game, plan.commands[queued]);
      if (!result.ok) {
        if (queued === 0) reject(result.reason);
        return;
      }
    }
    return;
  }
  if (id === 'garrison') {
    const actors = selection.filter(e => canRamBoardUnit(game, e)).map(e => e.id);
    if (!actors.length) return;
    armedInputs.armCommand(() => { garrisonActors = actors; garrisonSelection = selectedIds.join(','); });
    return;
  }
  if (id === 'ungarrison') {
    const ships = selection.filter(loadedTransport).map(e => e.id);
    if (ships.length) {
      armedInputs.armCommand(() => { unloadShips = ships; });
      hud.showMessage(messages.unloadWhere ?? 'Click where you want the transport to unload.');
      return;
    }
    unloadShips = [];
    for (const building of selection.filter(e => e.garrison?.length || e.relics?.length)) {
      const result = applyCommand(game, { kind: 'ungarrison', player: localPlayer, buildingId: building.id });
      if (!result.ok) reject(result.reason);
    }
    return;
  }
  if (id === 'town-bell') {
    const centers = selection.filter(e => e.kind === 'town-center' && e.buildProgress === undefined);
    const enabled = centers.some(e => !e.townBell);
    let accepted = false;
    for (const tc of centers) {
      const result = applyCommand(game, { kind: 'town-bell', player: localPlayer, buildingId: tc.id, enabled });
      if (!result.ok) reject(result.reason);
      else accepted = true;
    }
    if (accepted) playSound(enabled ? 'townbell_start' : 'townbell_stop');
    return;
  }
  if (id === 'lock-gate') {
    const gates = selection.filter(e => isGateKind(e.kind) && e.buildProgress === undefined);
    const toggle = gateLockToggle(gates, localPlayer,
      { lockHelp: messages.lockGateHelp, unlockHelp: messages.unlockGateHelp });
    if (!toggle) return;
    for (const gate of gates) {
      const result = applyCommand(game, { kind: 'lock-gate', player: localPlayer, buildingId: gate.id, locked: toggle.locked });
      if (!result.ok) reject(result.reason);
    }
    return;
  }
  if (id === 'cancel-train') {
    const producer = ownSelected().find(e => isBuilding(e.kind) && (e.training || e.trainingQueue?.length));
    if (!producer) return;
    applyCommand(game, { kind: 'cancel-train', player: localPlayer, buildingId: producer.id });
    return;
  }
  if (id === 'pack' || id === 'unpack') {
    const engines = ownSelected().filter(e => isUnit(e.kind)
      && rules.units[e.kind as UnitKind].unpacked !== undefined);
    if (!engines.length) return;
    applyCommand(game, {
      kind: 'pack', player: localPlayer, entityIds: engines.map(e => e.id), unpacked: id === 'unpack',
    });
    return;
  }
  if (id === 'attack-ground') {
    const attackers = selection.filter(e => isUnit(e.kind) && !!((unitRulesForEntity(game, e).abilityFlags ?? 0) & 8)).map(e => e.id);
    armedInputs.armCommand(() => { groundAttackers = attackers; });
    return;
  }
  if (id === 'reseed-farm' || id === 'cancel-reseed-farm') {
    const venue = selection.find(e => offersFarmReseed(e.kind, game) && e.buildProgress === undefined);
    if (!venue) return;
    const result = applyCommand(game, {
      kind: id === 'reseed-farm' ? 'queue-reseed' : 'cancel-reseed',
      player: localPlayer,
      buildingId: venue.id,
      count: shift ? BATCH_TRAIN_COUNT : 1,
    });
    if (!result.ok) reject(result.reason);
    return;
  }
  if (id === 'attack-move' || id === 'patrol') {
    const actors = selection.filter(e => canAttackMove(game, e)).map(e => e.id);
    if (!actors.length) return;
    armedInputs.armCommand(() => {
      attackMoveMode = id;
      attackMoveActors = actors;
    });
    return;
  }
  if (id === 'reseed') {
    const venue = selection.find(e => offersFarmReseed(e.kind, game) && e.buildProgress === undefined);
    if (!venue) return;
    applyCommand(game, {
      kind: 'reseed', player: localPlayer, buildingId: venue.id,
      enabled: !(playerFor(game, localPlayer).autoReseedFarms === true),
    });
    return;
  }
  if (id.startsWith('research-')) {
    const tech = id.slice('research-'.length);
    const check = evaluateResearchCommand(game, localPlayer, selection, tech, displayName);
    if (!check.canResearch || !check.building) return;
    const result = applyCommand(game, { kind: 'research', player: localPlayer, buildingId: check.building.id, tech });
    if (!result.ok) reject(result.reason);
    return;
  }
  if (id === 'page-economic') { buildMenuState.openPage('economic'); return; }
  if (id === 'page-military') { buildMenuState.openPage('military'); return; }
  if (id === 'page-back') { buildMenuState.closePage(); return; }
  const stanceChoice = stanceForCommandId(id);
  if (stanceChoice) {
    if (replay) return;
    for (const unit of ownSelected()) {
      if (!unit.dead && isMilitaryStanceUnit(unit.kind)) {
        unitStanceState.set(unit.id, stanceChoice.stance);
      }
    }
    hud.setCommands(currentCommands());
    return;
  }
  if (id === 'cancel') {
    const cancellingBuild = buildMode !== undefined;
    armedInputs.clear(true);
    if (cancellingBuild) buildMenuState.cancelBuildMode();
  }
  if (id === 'repair') {
    if (repairMode) {
      armedInputs.clear(true);
      hud.setCommands(currentCommands());
      hud.setSelection(selectionInfo());
      return;
    }
    armedInputs.armCommand(() => { repairMode = true; });
    hud.showMessage(REPAIR_ARMED_NOTICE);
    hud.setCommands(currentCommands());
    hud.setSelection(selectionInfo());
    return;
  }
  if (id === 'delete') {
    const decision = safeDeleteGuard.evaluate(selection, localPlayer, {
      shiftKey: shift,
      nowMs: performance.now(),
      nameOf: displayName,
    });
    if (decision.action === 'arm') {
      hud.showMessage(decision.warning);
      hud.setCommands(currentCommands());
      return;
    }
    if (decision.action === 'execute' && decision.entityIds.length) {
      applyCommand(game, { kind: 'delete', player: localPlayer, entityIds: decision.entityIds });
      selectedIds = selectedIds.filter(sel => !decision.entityIds.includes(sel));
      buildMenuState.onSelectionPruned(ownSelected().some(e => e.kind === 'villager'));
      hud.setCommands(currentCommands());
      hud.setSelection(selectionInfo());
    }
    return;
  }
}

/** Screen pixel -> world tile point under the current camera. */
/** Whether a world point is inside the visible canvas, for "on screen" rules. */
function isOnScreen(point: Point): boolean {
  const rect = renderer.domElement.getBoundingClientRect();
  const iso = elevatedWorldToIso(game, point.x, point.y);
  const sx = (iso.x - cameraCenter.x) * zoom + rect.width / 2;
  const sy = -(iso.y - cameraCenter.y) * zoom + rect.height / 2;
  return sx >= 0 && sx <= rect.width && sy >= 0 && sy <= rect.height;
}

/**
 * A double-click takes everything of that kind that can be seen, which is
 * AoE2's own rule and the reason it says "on screen" rather than "on the map"
 * (issue #6): it is a selection you could have made with a drag.
 */
function screenToWorld(clientX: number, clientY: number): Point {
  const rect = renderer.domElement.getBoundingClientRect();
  const sx = (clientX - rect.left - rect.width / 2) / zoom + cameraCenter.x;
  const sy = -((clientY - rect.top - rect.height / 2) / zoom) + cameraCenter.y;
  return elevatedIsoToWorld(game, sx, sy);
}

function pickEntity(point: Point, intent: 'selection' | 'context' = 'context'): Entity | undefined {
  const screen = {
    iso: elevatedWorldToIso(game, point.x, point.y),
    bounds: ({ entity, remembered }: ClickTarget) => {
      const entityView = views.get(remembered ? `m${entity.id}` : `e${entity.id}`);
      if (entityView) return spriteHitBoxes(entityView);
      return staticResources.hitBoxesFor(entity.id, assets, remembered);
    },
  };
  return pickTarget(contextTargets(game, localPlayer, revealMap), point, intent,
    entity => renderPosition(entity as Entity), screen) as Entity | undefined;
}

// ---------------------------------------------------------------------------
// Pointer input: left select / drag box, right context order, edge scrolling.
const selectionBox = document.createElement('div');
selectionBox.id = 'selection-box';
app.appendChild(selectionBox);
let dragStart: { x: number; y: number } | undefined;

renderer.domElement.addEventListener('contextmenu', event => event.preventDefault());

/**
 * How long after clicking a thing clicking it again is a double click. Read
 * from the pointer events this app already handles rather than from the
 * browser's own `dblclick`, which a canvas that captures the pointer does not
 * reliably produce.
 */
let lastClick: ClickMemory | undefined;
/** A building placed one tile at a time along a dragged line, as AoE2 walls are. */
const isWall = isWallKind;
let wallStart: Point | undefined;

/**
 * Which way the pending gate lies. AoE2 turns a gate to the wall it is going
 * into, so the run under the cursor decides it; picking the gate again while it
 * is already pending turns it by hand, for a gate with no wall to follow yet.
 */
let gateOrientation: 'x' | 'y' = 'x';

function orientationOf(kind: BuildingKind, at: Point): 'x' | 'y' {
  if (!playerRules().buildings[kind].footprint) return 'x';
  const joins = (dx: number, dy: number) => game.entities.some(e => !e.dead && e.owner === localPlayer
    && isWallKind(e.kind)
    && Math.abs(e.position.x - (at.x + dx)) < 0.6 && Math.abs(e.position.y - (at.y + dy)) < 0.6);
  const reach = Math.max(...Object.values(playerRules().buildings[kind].footprint!)) + 0.5;
  if (joins(-reach, 0) || joins(reach, 0)) return 'x';
  if (joins(0, -reach) || joins(0, reach)) return 'y';
  return gateOrientation;
}

function placeBuilding(kind: BuildingKind, targets: Point[], queue = false): boolean {
  if (shared && matchOver(game)) { reject('Match is already over'); return false; }
  const builders = ownSelected().filter(e => e.kind === (playerRules().buildings[kind].builderKind ?? 'villager')).map(e => e.id);
  if (!builders.length) { reject('Select a villager first'); return false; }
  let failure: string | undefined;
  let accepted = false;
  const acceptedTargets: Point[] = [];
  for (let i = 0; i < targets.length; i++) {
    const target = targets[i];
    const orientation = orientationOf(kind, target);
    // Pre-check legality locally so shared-mode clicks on an illegal site also
    // surface the concrete refusal toast instead of silently firing an attack ack.
    const check = evaluatePlacementGhost(game, localPlayer, kind, target, orientation, displayName);
    if (!check.legal && i === 0) {
      failure ??= check.reason;
      continue;
    }
    const result = applyCommand(game, {
      kind: 'build', player: localPlayer, builderIds: builders, building: kind, target,
      orientation,
      // Shift-placing falls in behind what the builders are already doing
      // (#406); every later segment of one wall drag queues behind the first.
      ...((queue || i > 0) ? { queue: true } : {}),
    });
    if (!result.ok) failure ??= result.reason;
    else {
      accepted = true;
      acceptedTargets.push(target);
    }
  }
  if (failure) reject(failure);
  if (accepted) {
    const nowMs = performance.now();
    const firstTarget = acceptedTargets[0];
    const buildKey = orderFeedbackKey({ kind: 'build', actorIds: builders, point: firstTarget, tag: kind });
    if (orderFeedbackDeduper.recordLocal(buildKey, nowMs)) {
      acknowledge('attack');
      if (firstTarget) {
        targetFlashes.trigger({ orderKind: 'build', point: firstTarget, startedAt: flashClock() });
      }
      if (shared) {
        const fx = importedEntity(kind)?.constructionEffect;
        if (fx) {
          const gameNow = motionTime;
          const realNow = nowMs / 1000;
          for (let i = 0; i < acceptedTargets.length; i++) {
            const pt = acceptedTargets[i];
            if (orderFeedbackDeduper.recordLocal(orderFeedbackKey({ kind: 'build', tag: fx, point: pt }), nowMs)) {
              effectPlayer.spawn(fx, pt, gameNow, realNow);
            }
          }
        }
      }
    }
  }
  return accepted;
}

let middlePanLast: Point | undefined;
renderer.domElement.addEventListener('pointerdown', event => {
  if (event.button === 1) {
    event.preventDefault();
    middlePanLast = { x: event.clientX, y: event.clientY };
    return;
  }
  // An armed flare takes the next left click on the map too, not only the
  // minimap (#389) — and never also selects, drags or orders. An off-board
  // click does nothing and keeps it armed for the next valid click.
  if (event.button === 0 && hud.flareArmed) {
    if (isSpectatorMode()) { hud.consumeFlare(); return; }
    const world = screenToWorld(event.clientX, event.clientY);
    if (minimapOrderTarget(game, world)) {
      hud.consumeFlare();
      dropFlare(world);
    }
    return;
  }
  const point = screenToWorld(event.clientX, event.clientY);
  if (garrisonActors.length) {
    const armed = garrisonSelection === selectedIds.join(',');
    garrisonActors = [];
    // A right press cancels; a left press is the same forced intent as Alt-right.
    if (!isSpectatorMode() && armed && event.button === 0) contextOrder(point, { queue: event.shiftKey, boardRam: true });
    return;
  }
  if (attackMoveMode && !isSpectatorMode()) {
    const mode = attackMoveMode;
    const actors = attackMoveActors.filter(id => ownSelected().some(e => e.id === id));
    if (event.button === 0 && actors.length) {
      const result = applyCommand(game, {
        kind: mode, player: localPlayer, entityIds: actors, target: point,
        ...(event.shiftKey ? { queue: true } : {}),
      });
      if (!result.ok) reject(result.reason);
      else {
        acknowledge('attack');
        spawnGroundOrderRing(mode, point);
      }
      if (!event.shiftKey) {
        attackMoveMode = undefined;
        attackMoveActors = [];
      }
    } else {
      attackMoveMode = undefined;
      attackMoveActors = [];
    }
    return;
  }
  if (groundAttackers.length && !isSpectatorMode()) {
    if (event.button === 0) {
      const result = applyCommand(game, { kind: 'attack-ground', player: localPlayer,
        entityIds: groundAttackers.filter(id => ownSelected().some(e => e.id === id)), target: point });
      if (!result.ok) reject(result.reason);
      else {
        acknowledge('attack');
        targetFlashes.trigger({ orderKind: 'attack-ground', point, startedAt: flashClock() });
      }
    }
    groundAttackers = []; return;
  }
  if (gatherPointBuildings.length && !isSpectatorMode()) {
    const ids = gatherPointBuildings;
    gatherPointBuildings = [];
    if (event.button === 0) {
      const target = pickEntity(point);
      let accepted = false;
      for (const buildingId of ids) {
        if (!ownSelected().some(e => e.id === buildingId)) continue;
        const result = applyCommand(game, { kind: 'rally', player: localPlayer, buildingId,
          target: target ? { ...target.position } : point, ...(target ? { targetId: target.id } : {}) });
        if (!result.ok) reject(result.reason);
        else accepted = true;
      }
      if (accepted) {
        playSound('gatherpoint_set');
        const rallyPoint = target ? target.position : point;
        const gatherRally = target !== undefined && (target.kind === 'resource' || target.kind === 'farm');
        targetFlashes.trigger({ orderKind: gatherRally ? 'gather' : 'move', point: rallyPoint, startedAt: flashClock() });
      }
    }
    return;
  }
  if (event.button === 0) {
    if (unloadShips.length && !isSpectatorMode()) {
      let unloaded = false;
      for (const id of unloadShips) {
        const result = applyCommand(game, { kind: 'ungarrison', player: localPlayer, buildingId: id, target: point });
        if (!result.ok) reject(result.reason);
        else unloaded = true;
      }
      if (unloaded) targetFlashes.trigger({ orderKind: 'unload', point, startedAt: flashClock() });
      unloadShips = [];
      return;
    }
    if (buildMode && isWall(buildMode) && !isSpectatorMode()) {
      // A wall is dragged: the first press only anchors the line.
      wallStart = snapPlacement(point, playerRules().buildings[buildMode].radius);
      return;
    }
    if (buildMode && !isSpectatorMode()) {
      // Commit exactly where the preview showed it, not the raw cursor point.
      const queue = shouldQueueBuildOrder(event.shiftKey, buildChainCount);
      const accepted = placeBuilding(buildMode, [placementTarget()], queue);
      const canPlaceAnother = !buildingLimitReached(game, localPlayer, buildMode);
      const next = resolveBuildPlacement(
        { mode: buildMode, page: buildPage, chainCount: buildChainCount },
        { accepted, shiftKey: event.shiftKey, canPlaceAnother },
      );
      buildMode = next.mode;
      buildPage = next.page;
      buildChainCount = next.chainCount;
      return;
    }
    if (repairMode && !isSpectatorMode()) {
      repairMode = false;
      contextOrder(point, { queue: event.shiftKey, repair: true });
      return;
    }
    dragStart = { x: event.clientX, y: event.clientY };
  } else if (event.button === 2) {
    // While a placement is armed, a right-click cancels it first (#406):
    // through the build menu controller, so the sub-page resets to root as
    // #409's cancel contract requires. Shift also queues the context order
    // behind whatever the builders are already doing.
    if (!isSpectatorMode() && handleBuildModeRightClick(event.shiftKey, {
      isBuildArmed: () => buildMode !== undefined,
      cancelBuildMode: () => {
        const cancelled = resolveBuildCancel();
        buildMode = cancelled.mode;
        buildPage = cancelled.page;
        buildChainCount = cancelled.chainCount;
        wallStart = undefined;
        hud.setCommands(currentCommands());
      },
      issueQueuedContextOrder: () => contextOrder(point, { queue: true, boardRam: event.altKey }),
    })) return;
    contextOrder(point, { queue: event.shiftKey, boardRam: event.altKey });
  }
});
let pointerOnCanvas = false;
let cursorPoint = { x: 0, y: 0 };
let cursorGame: GameState | undefined;
renderer.domElement.addEventListener('pointerenter', () => { pointerOnCanvas = true; cursorStamp = ''; });
renderer.domElement.addEventListener('pointerleave', () => { pointerOnCanvas = false; cursorStamp = ''; });
addEventListener('pointermove', event => {
  cursorPoint = { x: event.clientX, y: event.clientY };
  if (middlePanLast) {
    const next = { x: event.clientX, y: event.clientY };
    cameraCenter = dragPanCamera(cameraCenter, middlePanLast, next, zoom, cameraBoundsForMap(game.width, game.height));
    middlePanLast = next;
    return;
  }
  if (event.target === renderer.domElement || dragStart) {
    pointerWorld = screenToWorld(event.clientX, event.clientY);
  }
  if (!dragStart) return;
  selectionBox.style.display = 'block';
  const canvasRect = renderer.domElement.getBoundingClientRect();
  const offsetParentRect = selectionBox.offsetParent instanceof Element
    ? selectionBox.offsetParent.getBoundingClientRect()
    : { left: 0, top: 0 };
  const box = marqueeBoxStyle(dragStart, { x: event.clientX, y: event.clientY }, canvasRect, offsetParentRect);
  selectionBox.style.left = `${box.left}px`;
  selectionBox.style.top = `${box.top}px`;
  selectionBox.style.width = `${box.width}px`;
  selectionBox.style.height = `${box.height}px`;
});
addEventListener('pointerup', event => {
  if (event.button === 0 && wallStart && buildMode) {
    const end = screenToWorld(event.clientX, event.clientY);
    const queue = shouldQueueBuildOrder(event.shiftKey, buildChainCount);
    const accepted = placeBuilding(buildMode, wallLine(wallStart, end, playerRules().buildings[buildMode].radius), queue);
    wallStart = undefined;
    const canPlaceAnother = !buildingLimitReached(game, localPlayer, buildMode);
    const next = resolveBuildPlacement(
      { mode: buildMode, page: buildPage, chainCount: buildChainCount },
      { accepted, shiftKey: event.shiftKey, canPlaceAnother },
    );
    buildMode = next.mode;
    buildPage = next.page;
    buildChainCount = next.chainCount;
    return;
  }
  if (event.button !== 0 || !dragStart) return;
  selectionBox.style.display = 'none';
  const wasDrag = Math.abs(event.clientX - dragStart.x) + Math.abs(event.clientY - dragStart.y) > 8;
  if (wasDrag) {
    const canvasRect = renderer.domElement.getBoundingClientRect();
    const ids = marqueeSelectInScreenRect(
      game,
      game.entities,
      localPlayer,
      dragStart,
      { x: event.clientX, y: event.clientY },
      {
        cameraCenter,
        zoom,
        canvasRect,
        livePosition: e => renderPosition(e),
        spriteBoxes: e => {
          const entityView = views.get(liveKeyFor(e.id));
          return entityView ? spriteHitBoxes(entityView) : undefined;
        },
      },
      {
        altKey: event.altKey,
        ctrlKey: event.ctrlKey || event.metaKey,
        shiftKey: event.shiftKey,
        currentIds: selectedIds,
      },
    );
    if (ids.length) selectEntities(ids);
  } else {
    const target = pickEntity(screenToWorld(event.clientX, event.clientY), 'selection');
    // The same unit (or same logical unit class under the cursor) clicked twice
    // quickly takes every on-screen owned living unit of that class, unifying
    // male/female/task villagers and packed/unpacked siege, supporting Shift
    // additive selection without mixing buildings, and capping at 60 closest-first.
    const rulesLookup = (owner: PlayerId | 0) => (owner === 0 ? game.rules : playerRules(owner));
    const clickState = evaluateDoubleClick(
      lastClick,
      target,
      localPlayer,
      performance.now(),
      event.clientX,
      event.clientY,
      rulesLookup,
    );
    lastClick = clickState.nextLastClick;
    if (target && clickState.isDoubleClick) {
      selectEntities(doubleClickSelectIds({
        entities: game.entities,
        target,
        player: localPlayer,
        onScreen: point => isOnScreen(point),
        positionOf: entity => renderPosition(entity as Entity),
        rulesForOwner: rulesLookup,
        shiftKey: event.shiftKey,
        currentSelectedIds: selectedIds,
      }));
    } else {
      const nextSelection = singleClickSelectIds({
        entities: game.entities,
        target,
        player: localPlayer,
        rulesForOwner: rulesLookup,
        shiftKey: event.shiftKey,
        currentSelectedIds: selectedIds,
      });
      if (nextSelection !== undefined) selectEntities(nextSelection);
    }
  }
  dragStart = undefined;
  acknowledge();
});

function contextOrder(point: Point, mode: PointerOrderMode = {}): void {
  if (isSpectatorMode()) return; // spectating: inputs must not perturb the command stream
  if (shared && matchOver(game)) { reject('Match is already over'); return; }
  const selection = ownSelected();
  // A minimap right press (#391) never picks an entity or inherits Alt.
  const target = mode.groundOnly ? undefined : pickEntity(point);
  const nowMs = performance.now();
  const multiRallies = planMultiBuildingRallyCommands(game, localPlayer, selectedIds, point, target, mode);
  if (multiRallies.length) {
    for (const cmd of multiRallies) {
      const result = applyCommand(game, cmd);
      if (!result.ok) { reject(result.reason); return; }
    }
    const rallyPoint = target ? target.position : point;
    const rallyKey = orderFeedbackKey({
      kind: 'rally', actorIds: selectedIds, targetId: target?.id, point: rallyPoint,
    });
    if (orderFeedbackDeduper.recordLocal(rallyKey, nowMs)) {
      hud.showMessage('Rally point set');
      playSound('gatherpoint_set');
      const gatherRally = target !== undefined && (target.kind === 'resource' || target.kind === 'farm');
      targetFlashes.trigger({ orderKind: gatherRally ? 'gather' : 'move', point: rallyPoint, startedAt: flashClock() });
    }
    return;
  }
  const flashIntent = resolveOrderFlashIntent(game, localPlayer, selection, point, target, mode);
  const outcomes = dispatchPointerOrders(game, localPlayer, selection, point, target, mode, applyCommand);
  if (!outcomes.length) {
    if (mode.repair) reject('nothing to repair there');
    else if (mode.boardRam) reject('select a foot unit and a friendly ram');
    return;
  }
  for (const { result } of outcomes) if (!result.ok) { reject(result.reason); return; }
  const [{ command, groundMove }] = outcomes;
  if (command.kind === 'rally') {
    const rallyPoint = target ? target.position : point;
    const rallyKey = orderFeedbackKey({
      kind: 'rally', actorIds: [command.buildingId], targetId: target?.id, point: rallyPoint,
    });
    if (orderFeedbackDeduper.recordLocal(rallyKey, nowMs)) {
      hud.showMessage('Rally point set');
      playSound('gatherpoint_set');
      const gatherRally = target !== undefined && (target.kind === 'resource' || target.kind === 'farm');
      targetFlashes.trigger({ orderKind: gatherRally ? 'gather' : 'move', point: rallyPoint, startedAt: flashClock() });
    }
    return;
  }
  const hostile = target !== undefined && hostileTarget(game, localPlayer, target.owner)
    && !isLivingHerdable(game, target);
  const isMove = !hostile && ((command.kind === 'order' && command.boardRam === true)
    || !target || (target.kind !== 'resource' && target.kind !== 'farm'
    && target.buildProgress === undefined && !selection.some(e => isRepairable(game, e, target))));
  const feedbackKind = hostile ? 'attack'
    : (target && (target.kind === 'resource' || target.kind === 'farm')) ? 'gather'
    : isMove ? 'move' : 'attack';
  const feedbackKey = orderFeedbackKey({
    kind: feedbackKind,
    actorIds: command.kind === 'order' ? command.entityIds : selectedIds,
    targetId: target?.id,
    point: target ? target.position : point,
  });
  if (!orderFeedbackDeduper.recordLocal(feedbackKey, nowMs)) return;
  if (selection.some(e => isUnit(e.kind))) acknowledge(isMove ? 'move' : 'attack');
  else hud.showMessage(hostile ? 'Target set' : 'Target cleared');
  if (flashIntent) {
    targetFlashes.trigger({ ...flashIntent, startedAt: flashClock() });
  }
  // Spawn move marker for successful move orders (cosmetic feedback only)
  if (groundMove) {
    effectPlayer.spawn('move', point, motionTime, nowMs / 1000);
  }
}

function updateContextCursor(): void {
  if (groundAttackers.length && groundAttackers.some(id => !ownSelected().some(e => e.id === id))) groundAttackers = [];
  if (attackMoveMode && attackMoveActors.some(id => !ownSelected().some(e => e.id === id))) {
    attackMoveMode = undefined;
    attackMoveActors = [];
  }
  const selJoin = selectedIds.length ? selectedIds.join(',') : '';
  if (gatherPointBuildings.length && (gatherPointSelection !== selJoin
    || gatherPointBuildings.some(id => !ownSelected().some(e => e.id === id && e.buildProgress === undefined)))) gatherPointBuildings = [];
  if (garrisonActors.length) {
    const selected = new Set(ownSelected().map(e => e.id));
    if (isSpectatorMode() || garrisonSelection !== selJoin || garrisonActors.some(id => !selected.has(id))) garrisonActors = [];
  }
  // Held state drives hover only. Orders use the actual canvas gesture's Alt.
  const boardRam = garrisonActors.length > 0 || heldKeys.has('Alt');
  const readOnly = isSpectatorMode();
  const stamp = `${pointerOnCanvas}/${game.tick}/${selJoin}/${buildMode}/${repairMode}/${groundAttackers.length ? groundAttackers.join(',') : ''}/${attackMoveMode ?? ''}/${unloadShips.length}/${boardRam}/${gatherPointBuildings.length ? gatherPointBuildings.join(',') : ''}/${readOnly}/${cursorPoint.x}/${cursorPoint.y}/${cameraCenter.x}/${cameraCenter.y}/${zoom}`;
  if (game === cursorGame && stamp === cursorStamp) return;
  cursorGame = game; cursorStamp = stamp;
  const point = screenToWorld(cursorPoint.x, cursorPoint.y);
  const selection = pointerOnCanvas ? ownSelected() : [];
  const target = pointerOnCanvas && selection.length ? pickEntity(point) : undefined;
  const name = pointerOnCanvas && (groundAttackers.length || attackMoveMode !== undefined) ? 'attack' : pointerOnCanvas ? contextCursor(game, localPlayer, selection, point, target,
    { build: !!buildMode, repair: repairMode, unload: !!unloadShips.length,
      rally: !!gatherPointBuildings.length, replay: readOnly, boardRam,
      attackGround: groundAttackers.length > 0 }) : 'default';
  const css = cursorCss(uiAssets, name);
  if (renderer.domElement.style.cursor !== css) renderer.domElement.style.cursor = css;
}

/**
 * Units this player has that were not there a frame ago. Owned units are
 * always visible, so a new id is one that finished training.
 */
const fallowFarms = new FallowFarmTracker();
let cueWatcher = createCueWatcher();
let worldAlertWatcher = createWorldAlertWatcher();
let worldAlertViewer: PlayerId | undefined;
const eventFeed = new MatchEventFeedTracker();
const matchStats = new MatchStatsTracker();
let constructionCues = new ConstructionCues();
let worldSounds = new WorldSounds();
let knownOwnUnits = new Set<number>();
let nextOwnUnits = new Set<number>();
let lastAnnouncedGame: GameState | undefined;
let lastAnnouncedTick = -1;
let lastAnnouncedPlayer: PlayerId | undefined;
let lastAnnouncedLen = -1;
let lastAnnouncedNextId = game.nextId;
let herdableCues = new HerdableCues();
function announceTrained(nonResRefs: readonly Entity[] = getSpatialEntities(game).nonResRefs): void {
  if (lastAnnouncedGame === game && lastAnnouncedTick === game.tick
    && lastAnnouncedPlayer === localPlayer && lastAnnouncedLen === nonResRefs.length
    && lastAnnouncedNextId === game.nextId) {
    return;
  }
  lastAnnouncedGame = game;
  lastAnnouncedTick = game.tick;
  lastAnnouncedPlayer = localPlayer;
  lastAnnouncedLen = nonResRefs.length;
  const current = nextOwnUnits;
  current.clear();
  for (let i = 0, len = nonResRefs.length; i < len; i++) {
    const entity = nonResRefs[i];
    if (entity.dead || entity.owner !== localPlayer || !isUnit(entity.kind)) continue;
    current.add(entity.id);
    if (knownOwnUnits.size && !knownOwnUnits.has(entity.id)) playUnitSound(entity, 'train');
    if (entity.id >= lastAnnouncedNextId) {
      hud.showMessage((messages.unitCreated ?? '--%s Created--').replace('%s', () => displayName(entity.kind)));
    }
  }
  nextOwnUnits = knownOwnUnits;
  knownOwnUnits = current;
  lastAnnouncedNextId = game.nextId;
}

// Keyboard: camera, hotkeys, menu.
const heldKeys = new Set<string>();
addEventListener('keydown', event => {
  if (hud.modalOpen || startScreen.shown) {
    if (hud.techtree.open && event.key === 'Escape') {
      hud.techtree.close();
      event.preventDefault();
    }
    return;
  }
  const key = event.key;
  if (hud.menuOpen) {
    // While the modal pause menu is open, only Escape/F10 dismiss it; never
    // leak Delete, F3/F4, camera arrows, or unit hotkeys to the battlefield (#349).
    if (key === 'Escape' || key === 'F10') {
      hud.toggleMenu(false);
      event.preventDefault();
    }
    return;
  }
  if (event.target instanceof HTMLElement && event.target.closest('input, select, textarea, [contenteditable="true"]')) {
    if (key === 'Escape' || key === 'F10') {
      hud.toggleMenu(false); event.target.blur(); event.preventDefault();
    }
    return;
  }
  if (key.startsWith('Arrow')) { heldKeys.add(key); event.preventDefault(); return; }
  if (key === 'Alt') heldKeys.add(key);
  if (key === 'Escape') {
    if (buildMode !== undefined) {
      const cancelled = resolveBuildCancel();
      buildMode = cancelled.mode;
      buildPage = cancelled.page;
      buildChainCount = cancelled.chainCount;
      wallStart = undefined;
      event.preventDefault();
      return;
    }
    // Escape clears every armed intent at once — the command modes and the
    // flare — so no hidden armed command survives to take the next click
    // (#391 review); with nothing armed it keeps managing the menu.
    if (armedInputs.escape()) { event.preventDefault(); return; }
    if (hud.resignConfirmOpen) { hud.cancelResignConfirm(); event.preventDefault(); return; }
    if (hud.menuOpen) hud.toggleMenu(false);
    else hud.toggleMenu(true);
    return;
  }
  if (key === 'F1') {
    hud.hotkeyGuide.toggle();
    event.preventDefault();
    return;
  }
  if (key === 'F2') {
    const ownCiv = playerFor(game, localPlayer).civilization;
    const tree = uiAssets?.techTrees?.[ownCiv];
    if (tree && uiAssets?.techTreeLayout) {
      hud.techtree.show(techTreeModel(tree, game, localPlayer, uiAssets.techTreeStrings, ownCiv, Object.keys(uiAssets.techTrees!)));
      event.preventDefault();
    }
    return;
  }
  if (key === 'F3') { setPaused(!paused); event.preventDefault(); return; }
  if (key === 'F4') {
    revealMap = !revealMap;
    if (isSpectatorMode()) {
      spectatorPerspective = perspectiveForViewer(localPlayer, revealMap);
      updateSpectatorHud();
    }
    hud.showMessage(`Reveal map (debug): ${revealMap ? 'on' : 'off'}`);
    event.preventDefault();
    return;
  }
  // Every AoE2 F-key and Alt+R are bound, so the testing cheat takes Ctrl+Alt+R.
  if (event.ctrlKey && event.altKey && event.code === 'KeyR') {
    event.preventDefault();
    if (isSpectatorMode()) { hud.showMessage('Resource cheat (debug): not available in spectator mode'); return; }
    if (shared) { hud.showMessage('Resource cheat (debug): not available in shared play'); return; }
    const result = applyCommand(game, { kind: 'cheat-resources', player: localPlayer });
    hud.showMessage(result.ok ? 'Resource cheat (debug): +1000 food, wood, gold and stone' : `Resource cheat refused: ${result.reason}`);
    return;
  }
  const minimapHotkey = matchMinimapHotkey(event, selectedHotkeys());
  if (minimapHotkey) {
    if (minimapHotkey.kind === 'set-filter') {
      const next = hud.setMinimapFilter(minimapHotkey.filter);
      playSound('button_ui');
      hud.showMessage(`Mini-map mode: ${MINIMAP_FILTER_LABELS[next]}`);
    } else if (minimapHotkey.kind === 'cycle-filter') {
      const next = hud.cycleMinimapFilter(minimapHotkey.reverse);
      playSound('button_ui');
      hud.showMessage(`Mini-map mode: ${MINIMAP_FILTER_LABELS[next]}`);
    } else {
      const armed = hud.toggleFlare();
      armedInputs.onFlareArmed(armed);
      playSound('button_ui');
    }
    event.preventDefault();
    return;
  }
  // AoE2's own speed keys (`+`/`=`/`NumpadAdd`, `-`/`_`/`NumpadSubtract`).
  // Ctrl, Cmd, and Alt are left alone so browser zoom stays intact.
  const speedDelta = parseSpeedDelta(event);
  if (speedDelta !== 0) {
    const stepped = stepGameSpeed(speedIndex, speedDelta, GAME_SPEEDS, {
      sharedLocked: shared !== undefined && localPlayer !== 1,
    });
    if (stepped.changed) setPreferredSpeed(stepped.nextIndex);
    hud.showMessage(stepped.message);
    event.preventDefault();
    return;
  }
  if (key === 'F10') { hud.toggleMenu(); event.preventDefault(); return; }
  if (key === 'F11') {
    if (event.shiftKey) {
      perfOverlay.toggle(perfTelemetry, performance.now());
    } else {
      const nextVisible = hud.toggleClock();
      perfOverlay.setVisible(nextVisible, perfTelemetry, performance.now());
      syncClockAndPauseHud();
    }
    event.preventDefault();
    return;
  }
  if ((!event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey && key === 'F7')
    || matchesHotkey(event, selectedHotkeys()?.names.DIPLOMACY)) {
    runUiCommand('diplomacy');
    event.preventDefault();
    return;
  }
  // Enter opens the chat box to everyone; Shift+Enter to allies (#318),
  // the reference's own audience split. A focused control keeps its Enter.
  if (key === 'Enter' && !event.ctrlKey && !event.altKey && !event.metaKey) {
    const focused = document.activeElement instanceof HTMLElement
      && document.activeElement.closest('button, input, select, textarea, [contenteditable="true"]');
    if (!focused) { hud.chat.open(event.shiftKey ? 'team' : 'all'); event.preventDefault(); }
    return;
  }
  if (key === 'Delete') {
    if (isSpectatorMode()) { event.preventDefault(); return; }
    // The reference's Delete: destroy what you have selected, of your own.
    // Completed critical buildings (Town Center, Castle, Wonder) require a
    // second Delete press within 2.5s (or Shift+Delete immediate bypass);
    // unfinished foundations and ordinary units/buildings delete on one press.
    const mine = game.entities.filter(e =>
      selectedIds.includes(e.id) && e.owner === localPlayer && !e.dead);
    const asked = mine.filter(e =>
      isBuilding(e.kind)
        ? e.buildProgress === undefined && buildingRulesForEntity(game, e).confirmDelete
        : isUnit(e.kind) && unitRulesForEntity(game, e).confirmDelete);
    const decision = safeDeleteGuard.evaluate(mine, localPlayer, {
      shiftKey: event.shiftKey,
      nowMs: performance.now(),
      nameOf: displayName,
    });
    const match = game;
    const player = localPlayer;
    const remove = (result: ConfirmationResult): void => {
      safeDeleteGuard.reset();
      if (result === 'aborted' || game !== match || localPlayer !== player) return;
      const doomed = result === 'yes' ? mine : mine.filter(e => !asked.includes(e));
      if (doomed.length) {
        applyCommand(game, { kind: 'delete', player, entityIds: doomed.map(e => e.id) });
        selectedIds = selectedIds.filter(id => !doomed.some(e => e.id === id));
        buildMenuState.onSelectionPruned(ownSelected().some(e => e.kind === 'villager'));
      }
      hud.setCommands(currentCommands());
      hud.setSelection(selectionInfo());
    };
    if (event.shiftKey || (decision.action === 'execute' && decision.reason === 'confirmed')) {
      remove('yes');
    } else if (asked.length) {
      if (decision.action === 'arm') hud.showMessage(decision.warning);
      heldKeys.clear();
      const question = asked.length === 1
        ? messages.confirmDelete ?? 'Are you sure you want to delete this unit?'
        : messages.confirmDeleteMany ?? 'Are you sure you want to delete these units?';
      void hud.confirmDelete(question,
        messages.yes, messages.no).then(remove);
    } else {
      remove('yes');
    }
    event.preventDefault();
    return;
  }
  // Space: "Go to Last Notification" (jump camera to the last attack/farm alert).
  // Only consumed when there is an alert to jump to, so Space still reaches a
  // focused command button otherwise.
  if (!hud.menuOpen && !paused && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey
    && (event.code === 'Space' || key === ' ') && cueWatcher.lastAlert) {
    cameraCenter = elevatedWorldToIso(game, cueWatcher.lastAlert.x, cueWatcher.lastAlert.y);
    event.preventDefault();
    return;
  }
  // Control groups (1..9): Ctrl+N assign, Shift+N append, N select, double-tap N center camera.
  const groupDigit = controlGroupDigit(event);
  if (groupDigit !== undefined) {
    event.preventDefault();
    if (event.ctrlKey || event.metaKey) {
      const members = controlGroups.assign(groupDigit, ownSelected().map(e => e.id), game.entities, localPlayer);
      hud.showMessage(members.length
        ? `Control group ${groupDigit} assigned (${members.length})`
        : `Control group ${groupDigit} cleared`);
      return;
    }
    if (event.shiftKey) {
      const members = controlGroups.append(groupDigit, ownSelected().map(e => e.id), game.entities, localPlayer);
      if (members.length) hud.showMessage(`Control group ${groupDigit} (${members.length})`);
      return;
    }
    const recalled = controlGroups.recall(groupDigit, game.entities, localPlayer, performance.now(), renderPosition);
    if (recalled.ids.length) {
      selectEntities(recalled.ids);
      if (recalled.center && recalled.centroid) {
        cameraCenter = elevatedWorldToIso(game, recalled.centroid.x, recalled.centroid.y);
      }
    }
    return;
  }
  if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey
    && (event.code === 'Period' || key === '.' || key === '>')) {
    event.preventDefault();
    selectIdleVillager(true);
    return;
  }
  if (matchesHotkey(event, selectedHotkeys()?.names.NEXT_IDLE_VILLAGER ?? { key: '.' })) {
    event.preventDefault();
    selectIdleVillager(false);
    return;
  }
  const idleMilitaryMatch = matchIdleMilitaryHotkey(event, selectedHotkeys());
  if (idleMilitaryMatch) {
    const target = cycleIdleMilitary(game, localPlayer, selectedIds, {
      selectAll: idleMilitaryMatch.selectAll,
      positionOf: entity => renderPosition(entity as Entity),
    });
    if (!target) {
      hud.showMessage('No idle military units');
    } else {
      selectEntities(target.ids);
      if (!idleMilitaryMatch.selectAll) {
        cameraCenter = elevatedWorldToIso(game, target.position.x, target.position.y);
        if (assets?.particles?.['idlepointer']) {
          effectPlayer.spawn('idlepointer', target.position, motionTime, performance.now() / 1000,
            { entityId: target.id, once: true, offsetY: 60 });
        }
      }
    }
    event.preventDefault();
    return;
  }
  // Ctrl+<key> walks the buildings of a kind one at a time (and centers);
  // Ctrl+Shift+<key> selects all completed buildings of that kind without moving
  // the camera. Uses imported hotkeys.json when present, with DE fallbacks in
  // open-content mode.
  {
    const bindings = selectedHotkeys() ?? uiAssets?.hotkeys;
    const matched = matchBuildingHotkey(event, bindings);
    if (matched) {
      if (matched.selectAll) {
        const ids = selectAllOwnedBuildings(game, localPlayer, matched.kind);
        if (ids.length) selectEntities(ids);
        else reject(`no ${displayName(matched.kind)} of yours`);
      } else {
        const next = cycleOwnedBuilding(game, localPlayer, matched.kind, selectedIds);
        if (next) {
          selectEntities([next.id]);
          cameraCenter = elevatedWorldToIso(game, next.position.x, next.position.y);
        } else {
          reject(`no ${displayName(matched.kind)} of yours`);
        }
      }
      event.preventDefault();
      return;
    }
  }
  if (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && (key === 'h' || key === 'H')) {
    const result = cycleTownCenters(game.entities, localPlayer, selectedIds, true);
    if (result) {
      selectEntities(result.ids);
      cameraCenter = elevatedWorldToIso(game, result.focus.position.x, result.focus.position.y);
    }
    event.preventDefault();
    return;
  }
  const commands = currentCommands();
  const match = matchEnabledCommandHotkey(commands, event);
  if (match) { event.preventDefault(); runUiCommand(match.id, event.shiftKey); return; }
  if (matchGotoTownCenterHotkey(event, selectedHotkeys())) {
    const nextTc = cycleOwnedBuilding(game, localPlayer, 'town-center', selectedIds);
    if (nextTc) {
      selectEntities([nextTc.id]);
      cameraCenter = elevatedWorldToIso(game, nextTc.position.x, nextTc.position.y);
    } else {
      reject(`no ${displayName('town-center')} of yours`);
    }
    event.preventDefault();
  }
});
addEventListener('keyup', event => heldKeys.delete(event.key));
// A keyup that never arrives is a camera that never stops: alt-tabbing or
// clicking away mid-scroll takes the release to another window, and the map
// then pans on its own until the same arrow is pressed again (issue #31).
// Losing focus releases everything held.
addEventListener('blur', () => { heldKeys.clear(); middlePanLast = undefined; });
addEventListener('pointercancel', () => { middlePanLast = undefined; });
addEventListener('pointerup', event => {
  if (event.button === 1) middlePanLast = undefined;
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { heldKeys.clear(); middlePanLast = undefined; }
});
addEventListener('wheel', event => {
  // #349 stage 2: the start screen owns the wheel while it is up — its own
  // scrolling — and must not zoom the covered match (review finding 3). The
  // setup dialog inside #hud keeps its existing exclusion.
  if (startScreen.shown || hud.modalOpen || (event.target as HTMLElement).closest('#hud, #start-screen')) return;
  const next = zoomCameraAtCursor(
    cameraCenter,
    zoom,
    event.deltaY,
    { x: event.clientX, y: event.clientY },
    { width: innerWidth, height: innerHeight },
    cameraBoundsForMap(game.width, game.height),
  );
  cameraCenter = next.center;
  zoom = next.zoom;
}, { passive: true });

function panCamera(dt: number): void {
  // Keys held before opening an overlay must not keep moving its background.
  if (startScreen.shown || hud.modalOpen) { heldKeys.clear(); return; }
  cameraCenter = stepKeyboardPan(cameraCenter, heldKeys, dt, zoom, cameraBoundsForMap(game.width, game.height));
}

// ---------------------------------------------------------------------------
// Command grid derived from the current selection and player resources.
function currentCommands(): CommandButton[] {
  if (isSpectatorMode()) return [];
  const rules = playerRules();
  const selection = ownSelected();
  const player = playerFor(game, localPlayer);
  const buttons: CommandButton[] = [];
  let ungarrisonActionId: number | undefined;
  const selectedMarket = selection.find(e => e.kind === 'market' && e.buildProgress === undefined);
  if (garrisonActors.length) {
    return [{ id: 'cancel', label: 'Cancel garrison', hotkey: 'escape', enabled: true,
      tooltip: { title: 'Cancel Garrison', body: ['Exit garrison targeting mode without issuing an order.'] },
      active: true, icon: hud.actionIcon(ACTION_ICON.cancel), slot: GRID_SLOT.cancel }];
  }
  if (gatherPointBuildings.length || groundAttackers.length || attackMoveMode !== undefined) {
    const cancelTitle = messages.cancel ?? 'Cancel';
    return [{ id: 'cancel', label: cancelTitle, hotkey: 'escape', enabled: true,
      tooltip: { title: cancelTitle, body: ['Exit the active targeting mode without issuing an order.'] },
      active: true, icon: hud.actionIcon(ACTION_ICON.cancel), slot: GRID_SLOT.cancel }];
  }
  if (buildMode) {
    return [{
      id: 'cancel', label: 'Cancel placement', hotkey: 'escape', enabled: true, active: true,
      tooltip: { title: 'Cancel Placement', body: ['Cancel the pending building placement.'] },
      icon: hud.actionIcon(ACTION_ICON.cancel), slot: GRID_SLOT.cancel,
    }];
  }
  if (repairMode) {
    return buildRepairCommandButtons(game, localPlayer, selection, true, {
      repairSlot: GRID_SLOT.repair,
      cancelSlot: GRID_SLOT.cancel,
      repairIcon: hud.actionIcon(ACTION_ICON.repair),
      cancelIcon: hud.actionIcon(ACTION_ICON.cancel),
    });
  }
  if (selection.some(e => e.kind === 'villager')) {
    if (!buildPage) {
      // AoE2 gives a villager two build buttons and opens neither until one is
      // clicked, which is what selecting a villager shows (issue #25).
      buttons.push({
        id: 'page-economic', label: 'Build economic buildings', icon: hud.actionIcon(ACTION_ICON.buildEconomic),
        tooltip: { title: 'Economic Buildings', body: ['Open the construction menu for houses, farms, and resource drop-off buildings.'] },
        slot: GRID_SLOT.buildEconomic, enabled: true,
      });
      buttons.push({
        id: 'page-military', label: 'Build military buildings', icon: hud.actionIcon(ACTION_ICON.buildMilitary),
        tooltip: { title: 'Military Buildings', body: ['Open the construction menu for military production and defensive buildings.'] },
        slot: GRID_SLOT.buildMilitary, enabled: true,
      });
      // The reference's third cell (issue #74): the next click names what
      // to mend, as a right-click on it would.
      buttons.push(...buildRepairCommandButtons(game, localPlayer, selection, false, {
        repairSlot: GRID_SLOT.repair,
        repairIcon: hud.actionIcon(ACTION_ICON.repair),
      }));
    } else {
      for (const kind of buildMenu(rules, player.age, buildPage, player.researched)) {
        const building = buildingRulesFor(game, localPlayer, kind);
        if (!civHas(game, localPlayer, 'buildings', building.availabilityId ?? building.datId)) continue;
        if (buildingLimitReached(game, localPlayer, kind)) continue;
        const title = createLabel(kind, 'Build');
        const parsed = parseHelpMarkup(importedEntity(kind)?.text?.help, title, building.cost, building.popSupport);
        const evaluation = evaluateBuildCommand(game, localPlayer, kind, displayName);
        buttons.push({
          id: `build-${kind}`,
          label: `${title} (${costLabel(building.cost)})`,
          help: helpFor(kind, building.cost),
          tooltip: {
            title,
            costs: costEntriesFor(building.cost, player),
            statusTone: evaluation.statusTone,
            statusLines: evaluation.statusLines,
            body: parsed.body.length ? parsed.body : undefined,
            upgrades: parsed.upgrades.length ? parsed.upgrades : undefined,
            stats: buildingHelpStats(building),
          },
          slot: building.buildButton,
          enabled: evaluation.enabled,
          statusKind: evaluation.statusKind,
          icon: hud.iconFor('Buildings', importedEntity(kind)?.iconId, localPlayer),
        });
      }
      buttons.push({
        id: 'page-back', label: 'Back', hotkey: 'escape', enabled: true, icon: hud.actionIcon(ACTION_ICON.cancel),
        tooltip: { title: 'Back', body: ['Return to the villager command page.'] },
        slot: GRID_SLOT.cancel,
      });
    }
  }
  const stopOrScout = unitStopSlotButton(
    selection.filter(e => isUnit(e.kind)),
    e => canAutoScout(game, e),
    {
      slot: GRID_SLOT.stop,
      stopIcon: hud.actionIcon(ACTION_ICON.stop),
      autoScoutIcon: hud.actionIcon(ACTION_ICON.autoScout),
      autoScoutLabel: messages.autoScout,
    },
  );
  if (stopOrScout) buttons.push(stopOrScout);
  const militarySelected = !(buildPage && selection.some(e => e.kind === 'villager'))
    && selection.some(e => canAttackMove(game, e));
  const patrolBtn = patrolButton(militarySelected, {
    icon: hud.actionIcon(attackMoveMode === 'patrol' ? ACTION_ICON.patrolActive : ACTION_ICON.patrol),
  });
  if (patrolBtn) buttons.push(patrolBtn);
  const attackMoveBtn = attackMoveButton(militarySelected, {
    icon: hud.actionIcon(ACTION_ICON.attackMove),
  });
  if (attackMoveBtn) buttons.push(attackMoveBtn);
  if (selection.some(e => isUnit(e.kind) && !!((unitRulesForEntity(game, e).abilityFlags ?? 0) & 8))) {
    const title = messages.attackGround ?? 'Attack Ground';
    const parsed = parseHelpMarkup(messages.attackGroundHelp, title);
    buttons.push({ id: 'attack-ground', label: title,
      help: messages.attackGroundHelp ? plainHelp(messages.attackGroundHelp) : undefined,
      tooltip: { title, body: parsed.body.length ? parsed.body : undefined },
      icon: hud.actionIcon(ACTION_ICON.attackGround), slot: 5, enabled: true });
  }
  // Armed Garrison action for foot units that can board a friendly ram; the
  // villager build pages keep their own cells while one is open.
  const garrison = ramGarrisonButton(!(buildPage && selection.some(e => e.kind === 'villager'))
    && selection.some(e => canRamBoardUnit(game, e)), {
    icon: hud.actionIcon(ACTION_ICON.garrison),
  });
  if (garrison) buttons.push(garrison);
  if (selection.some(e => e.kind === 'fishing-ship') && player.age >= (rules.buildings['fish-trap'].age ?? 0)) {
    const trap = buildingRulesFor(game, localPlayer, 'fish-trap');
    const title = createLabel('fish-trap', 'Build');
    const parsed = parseHelpMarkup(importedEntity('fish-trap')?.text?.help, title, trap.cost);
    buttons.push({ id: 'build-fish-trap', label: `${title} (${costLabel(trap.cost)})`,
      help: helpFor('fish-trap', trap.cost),
      tooltip: {
        title,
        costs: costEntriesFor(trap.cost, player),
        body: parsed.body.length ? parsed.body : undefined,
        upgrades: parsed.upgrades.length ? parsed.upgrades : undefined,
        stats: buildingHelpStats(trap),
      },
      slot: trap.buildButton, enabled: true,
      icon: hud.iconFor('Buildings', importedEntity('fish-trap')?.iconId, localPlayer) });
  }
  // A siege engine that has to be set up before it can shoot.
  const engines = selection.filter(e => isUnit(e.kind)
    && rules.units[e.kind as UnitKind].unpacked !== undefined);
  if (engines.length) {
    const packing = engines.some(e => e.packingTicks !== undefined);
    const anyPacked = engines.some(e => !e.unpacked);
    const title = anyPacked ? 'Unpack' : 'Pack';
    const body = anyPacked
      ? 'Set up the siege engine to fire at long range.'
      : 'Fold up the siege engine so it can move.';
    buttons.push({
      id: anyPacked ? 'unpack' : 'pack',
      label: anyPacked ? 'Unpack (set up to shoot)' : 'Pack (fold up to move)',
      tooltip: anyPacked
        ? { title: 'Unpack Trebuchet', body: ['Assemble the Trebuchet so it can fire at long-range targets.'] }
        : { title: 'Pack Trebuchet', body: ['Pack the Trebuchet into a mobile wagon so it can move.'] },
      icon: hud.actionIcon(anyPacked ? ACTION_ICON.unpack : ACTION_ICON.pack),
      slot: anyPacked ? GRID_SLOT.unpack : GRID_SLOT.pack,
      hotkey: 'p',
      enabled: !packing,
    });
  }
  const bellCenters = selection.filter(e => e.kind === 'town-center' && e.buildProgress === undefined);
  const townBellActive = bellCenters.some(e => Boolean(e.townBell));
  // A building with somebody inside offers the reference's "Ungarrison All
  // Units" (`buttons.json`: action78, zero-based sequence9, icon2).
  if (selection.some(e => e.garrison?.length || e.relics?.length)) {
    const buildingGarrison = selection.some(e => isBuilding(e.kind) && (e.garrison?.length || e.relics?.length));
    const hasRam = selection.some(e => !!e.garrison?.length && isRamCarrier(game, e));
    const hasTransport = selection.some(loadedTransport);
    const hasMonk = selection.some(e => e.kind === 'monk' && !!e.relics?.length);
    const native = uiAssets?.commandButtons?.['78'];
    const choice = ramUngarrisonChoice({
      ram: hasRam,
      transport: hasTransport,
      monk: hasMonk,
      buildingGarrison,
      carrier: selection.some(e => isUnit(e.kind) && !!e.garrison?.length),
    }, { nativeSlot: native?.slot, nativeName: native?.name, unloadLabel: messages.unload });
    if (choice) {
      ungarrisonActionId = choice.actionId;
      const ungarrisonTip = buildUngarrisonTooltip(choice, {
        transport: hasTransport,
        monk: hasMonk,
        ram: hasRam,
        townBellActive,
      });
      buttons.push({
        id: 'ungarrison', label: choice.label,
        help: ungarrisonTip.body?.join(' '),
        tooltip: ungarrisonTip,
        icon: hud.actionIcon(choice.building ? native?.iconId ?? ACTION_ICON.ungarrison : ACTION_ICON.ungarrison),
        slot: choice.slot, enabled: true,
      });
    }
  }
  if (bellCenters.length) {
    const allRinging = bellCenters.every(e => Boolean(e.townBell));
    const native = uiAssets?.commandButtons?.[allRinging ? '165' : '163'];
    buttons.push(buildTownBellButton(bellCenters, {
      slot: native?.slot ?? 15,
      icon: hud.actionIcon(native?.iconId ?? (allRinging ? 61 : 49)),
      messages,
    }));
  }
  // An owned completed gate offers the reference's own Lock/Unlock toggle
  // (`LOCK_UNLOCK_GATE`): a locked gate stays shut and stops allied units too,
  // which the tooltip says outright rather than leaving a teammate to find it
  // at the wall.
  const gateToggle = gateLockToggle(selection, localPlayer, {
    lockLabel: messages.lockGate, unlockLabel: messages.unlockGate,
    lockHelp: messages.lockGateHelp, unlockHelp: messages.unlockGateHelp,
  });
  if (gateToggle) {
    buttons.push({
      ...gateLockButton(gateToggle, {
        slot: GRID_SLOT.gateLock,
        icon: hud.actionIcon(gateToggle.locked ? ACTION_ICON.lockGate : ACTION_ICON.unlockGate),
      }),
      tooltip: gateLockTooltip(gateToggle),
    });
  }
  // Every completed production building offers the units the rules train there.
  const producer = selection.find(e => isBuilding(e.kind) && e.buildProgress === undefined
    && trainableAt(e.kind as BuildingKind).length > 0);
  if (producer) {
    const gather = uiAssets?.commandButtons?.['51'];
    const gatherTitle = messages.setGatherPoint ?? gather?.name ?? 'Set Gather Point';
    const gatherParsed = parseHelpMarkup(messages.setGatherPointHelp, gatherTitle);
    buttons.push({ id: 'set-gather-point', label: gatherTitle,
      help: messages.setGatherPointHelp ? plainHelp(messages.setGatherPointHelp) : undefined,
      tooltip: { title: gatherTitle, body: gatherParsed.body.length ? gatherParsed.body : undefined },
      slot: gather?.slot ?? 5, icon: hud.actionIcon(gather?.iconId ?? 45), enabled: true });
    for (const kind of trainableAt(producer.kind as BuildingKind)) {
      const unitRules = unitRulesFor(game, localPlayer, kind);
      const title = createLabel(kind, 'Train');
      const parsed = parseHelpMarkup(importedEntity(kind)?.text?.help, title, unitRules.cost);
      const canQueue = pickBalancedProducer(game, localPlayer, selectedIds, kind) !== undefined;
      buttons.push({
        id: `train-${kind}`,
        label: `${title} (${costLabel(unitRules.cost)})`,
        help: helpFor(kind, unitRules.cost),
        tooltip: {
          title,
          costs: costEntriesFor(unitRules.cost, player),
          statusTone: canQueue ? undefined : 'locked',
          statusLines: canQueue ? undefined : ['Training queue is full'],
          body: parsed.body.length ? parsed.body : undefined,
          upgrades: parsed.upgrades.length ? parsed.upgrades : undefined,
          bonuses: formatUnitBonusSummary(unitRules),
          stats: unitHelpStats(unitRules),
        },
        slot: trainingAt(unitRules, producer.kind)?.button,
        // Not "is it already training" -- that is what the queue is for
        // (issue #7). Nor the price or the housing: the reference lets the
        // press through and says what is short (issue #70).
        enabled: canQueue,
        icon: hud.iconFor('Units', importedEntity(kind)?.iconId, localPlayer),
      });
    }
  }
  // Anything queued can be taken back, which is what makes a queue safe to
  // fill: the last one asked for is refunded (issue #7).
  const producing = selection.find(e => isBuilding(e.kind) && (e.training || e.trainingQueue?.length));
  if (producing) {
    const waiting = producing.trainingQueue?.length ?? 0;
    const cancelLabel = waiting
      ? `Cancel last of ${waiting + 1} queued (refund)`
      : `Cancel ${displayName(producing.training!.kind)} (refund)`;
    buttons.push({
      id: 'cancel-train',
      label: cancelLabel,
      tooltip: {
        title: waiting ? 'Cancel Queued Unit' : `Cancel ${displayName(producing.training!.kind)}`,
        body: ['Stop training the last queued unit at this building and refund its full resource cost.'],
      },
      hotkey: 'escape',
      slot: GRID_SLOT.cancel,
      enabled: true,
    });
  }
  if (selectedMarket) {
    buttons.push(...buildMarketCommandButtons(game, localPlayer, {
      messages,
      resourceIcon: resource => hud.materialIcon(`Resource${resource[0].toUpperCase()}${resource[0] ? resource.slice(1) : ''}`),
      tributeIcon: hud.materialIcon('TributeGold'),
    }));
  }
  // Technologies the selected building researches, in the DAT's own order.
  if (game.mode === 'regicide' && selection.some(e => e.kind === 'castle' && e.buildProgress === undefined)) {
    const source = Object.values(rules.technologies).find(t => t.techId === 408);
    const treasonCost: Cost = { food: 0, wood: 0, gold: TREASON_GOLD, stone: 0 };
    const rawHelp = messages.treasonHelp ?? 'Temporarily reveal enemy Kings on the minimap.';
    const parsed = parseHelpMarkup(rawHelp, 'Research Treason', treasonCost);
    buttons.push({ id: 'treason', slot: source?.button ?? 14, enabled: true,
      label: plainHelp(messages.treason ?? `Research Treason (${TREASON_GOLD} gold)`),
      help: messages.treasonHelp ? plainHelp(messages.treasonHelp) : 'Temporarily reveal enemy Kings on the minimap.',
      tooltip: {
        title: 'Research Treason',
        costs: costEntriesFor(treasonCost, player),
        body: parsed.body.length ? parsed.body : undefined,
      },
      icon: hud.iconFor('Techs', source?.iconId, localPlayer) });
  }
  for (const descriptor of researchCommandsForSelection(game, localPlayer, selection, displayName)) {
    buttons.push({
      id: descriptor.id,
      label: descriptor.label,
      help: descriptor.help,
      tooltip: descriptor.tooltip,
      statusKind: descriptor.statusKind,
      slot: descriptor.slot,
      enabled: descriptor.enabled,
      icon: hud.iconFor('Techs', descriptor.iconId, localPlayer),
    });
  }
  // Mill and Inca Settlement offer the pre-paid farm reseed queue (+1 / Shift +5,
  // action 173) right beside the player-wide auto-reseed toggle (action 184) (#321, #345).
  const venue = selection.find(e => offersFarmReseed(e.kind, game) && e.buildProgress === undefined);
  if (venue) {
    const on = player.autoReseedFarms === true;
    const farmCost = buildingRulesFor(game, localPlayer, 'farm').cost;
    const farmIcon = hud.iconFor('Buildings', importedEntity('farm', localPlayer)?.iconId, localPlayer)
      ?? farmReseedIcon();
    buttons.push(...farmReseedButtons({
      autoReseed: on,
      queued: player.reseedQueue ?? 0,
      queueLimit: FARM_RESEED_QUEUE_LIMIT,
      costText: costLabel(farmCost),
      costs: costEntriesFor(farmCost, player),
      addIcon: farmIcon,
      toggleIcon: hud.actionIcon(on ? ACTION_ICON.reseedOn : ACTION_ICON.reseedOff),
    }));
  }
  // Military stance buttons (slots 11..14) with real DE active-green & inactive icons (#425).
  if (!buildPage) {
    const stanceIcons: Record<MilitaryStance, number> = {
      aggressive: ACTION_ICON.stanceAggressive,
      defensive: ACTION_ICON.stanceDefensive,
      'stand-ground': ACTION_ICON.stanceStandGround,
      'no-attack': ACTION_ICON.stanceNoAttack,
    };
    const stanceActiveIcons: Record<MilitaryStance, number> = {
      aggressive: ACTION_ICON.stanceAggressiveActive,
      defensive: ACTION_ICON.stanceDefensiveActive,
      'stand-ground': ACTION_ICON.stanceStandGroundActive,
      'no-attack': ACTION_ICON.stanceNoAttackActive,
    };
    buttons.push(...stanceCommandButtons(selection, {
      overrides: unitStanceState,
      enabled: !replay,
      iconFor: (stance, active) => hud.actionIcon(active ? stanceActiveIcons[stance] : stanceIcons[stance]),
    }));
  }
  if (!replay && !buildPage && selection.length) {
    const deleteBtn = buildDeleteCommandButton(selection, localPlayer, {
      armed: safeDeleteGuard.isArmedFor(selection, localPlayer, performance.now()),
      icon: hud.actionIcon(ACTION_ICON.delete),
      nameOf: displayName,
    });
    if (deleteBtn) buttons.push(deleteBtn);
  }
  // Keep native/DAT cells while resolving the active profile's binding.
  // Only unmapped Definitive extension commands fall back to grid letters;
  // an explicitly unbound native entry never borrows another profile's key.
  const resolved = placeCommands(buttons).flatMap((button, index) => {
    if (!button) return [];
    const actions: Record<string, number> = { 'page-economic': 116, 'page-military': 115, repair: 31,
      stop: 5, 'auto-scout': 213, pack: 110, unpack: 111, 'attack-ground': 23, 'set-gather-point': 51, 'town-bell': 163,
      ungarrison: ungarrisonActionId ?? 78,
      'lock-gate': 157,
      'reseed-farm': MILL_ADD_FARM_ACTION, reseed: MILL_AUTO_RESEED_ACTION };
    const profile = selectedHotkeys();
    const training = producer && button.id.startsWith('train-')
      ? trainingAt(unitRulesFor(game, localPlayer, button.id.slice(6) as UnitKind), producer.kind) : undefined;
    const hotkeyCommand = training?.index ? `${button.id}@${training.index}` : button.id;
    const binding = resolveCommandBinding(profile, playerFor(game, localPlayer).civilization, hotkeyCommand,
      button.hotkey ?? (preferences.hotkeys === 'definitive' ? gridKey(index + 1) : undefined),
      actions[button.id],
      button.id.startsWith('exchange-') ? `MARKET_${button.id.slice(9).replaceAll('-', '_').toUpperCase()}`
        : button.id === 'treason' ? 'CASTLE_TREASON'
          : button.id === 'garrison' ? 'GARRISON'
            : button.id === 'lock-gate' ? 'LOCK_UNLOCK_GATE'
            : button.id === 'reseed-farm' ? 'MILL_ADD_FARM'
              : button.id === 'reseed' ? 'MILL_AUTO_QUEUE_SEEDS' : undefined);
    const hotkey = binding ? hotkeyLabel(binding) : undefined;
    return [{
      ...button,
      slot: index + 1,
      binding,
      hotkey,
      tooltip: button.tooltip ? { ...button.tooltip, hotkey } : undefined,
    }];
  });
  return dedupeBindingHotkeys(resolved);
}

/**
 * Cells for the buttons the DAT does not place, from the reference's own grid
 * layout in `hotkeys.json` (the second of its four): the two build pages at
 * Q and W, Stop at G, Unpack at Q and Pack at W. Cancel and Back have no
 * letter of their own there (they are Escape) and take the last cell.
 */
const GRID_SLOT = { buildEconomic: 1, buildMilitary: 2, repair: 3, stop: 10, unpack: 1, pack: 2, cancel: 15, gateLock: 1 } as const;

/**
 * Which page of the villager's build menu is open, or none: selecting a
 * villager opens neither, and offers the two buttons that choose. The pages
 * themselves are laid out from the DAT's own build slots -- see
 * `src/view/build-menu.ts`.
 */
let buildPage: BuildPage | undefined;

const trainableAt = (building: BuildingKind): UnitKind[] => {
  return trainableUnitsAt(game, localPlayer, building);
};

/**
 * What the reference calls this entity key: its own string where the manifest
 * carries one (issue #48), the slug spelled out otherwise.
 */
/**
 * What the resource panel shows beside the stockpiles (issue #65): how many
 * villagers work each resource -- what they are gathering or carrying, a
 * hunter and a shepherd counted as food -- how many stand idle, and the age
 * with its shield and how far the next one has come.
 */
function resourceStatus(): ResourceStatus {
  const rules = playerRules();
  const { workers, villagers, idle } = countResourceWorkers(game, localPlayer);
  const age = playerFor(game, localPlayer).age;
  const imported = assets?.ages[age];
  // `eras.json` names the shield `ShieldDarkAge`; the material table spells
  // the button's normal state `ButtonsShieldDark-AgeNormal`.
  const shield = (imported?.shield ?? `Shield${['Dark', 'Feudal', 'Castle', 'Imperial'][age] ?? 'Dark'}Age`)
    .replace(/^Shield(.*)Age$/, 'ButtonsShield$1-AgeNormal');
  let ageProgress = 0;
  const nonRes = getSpatialEntities(game).nonResRefs;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const entity = nonRes[i];
    if (entity.owner !== localPlayer || !entity.researching || activeProductionKind(entity) !== 'research') continue;
    const tech = rules.technologies[entity.researching.tech as TechKey];
    if (tech?.grantsAge === undefined) continue;
    const total = tech.researchSeconds / TICK_SECONDS;
    ageProgress = total > 0 ? 1 - entity.researching.remainingTicks / total : 0;
  }
  return { workers, villagers, idle, ageName: imported?.name ?? AGE_NAMES[age], ageShield: shield, ageProgress };
}

/**
 * The stat row beside the portrait, as the reference shows it. Read through the
 * owner's research, so a Briton's age range and paid upgrades show as they are
 * now; the one shared implementation lives beside the panel that draws it.
 */
function selectionStats(entity: Entity): SelectionInfo['stats'] {
  return selectionStatsForEntity(game, entity, localPlayer);
}

/** The reference's name for a player's colour ("Blue", "Red"), as `UIColors.json` keys it. */
function playerColorName(player: PlayerId): string | undefined {
  const name = assets?.playerColors?.players?.[player]?.name;
  return name === 'teal' ? 'Aqua' : name ? name[0].toUpperCase() + name.slice(1) : undefined;
}

/** Solo's computer keeps its civilization-specific, seed-selected name (#67).
 * The same presence names the score panel and chat lines (#318). */
function seatPresence(player: PlayerId) {
  const civ = playerRules(player).civilization;
  const icon = civ.internalName ?? civ.displayName;
  const fallback = playerColorHex(assets, player) ?? SEAT_DOT_COLORS[player];
  // The shared client has labels for two humans, not controller identities.
  let name = `Player ${player}`;
  const liveSeat = shared?.liveSeats?.[player];
  if (liveSeat) {
    name = (player === 1 || player === 2)
      ? `${liveSeat.providerID}/${liveSeat.modelID}`
      : `P${player} · ${liveSeat.modelID}`;
  } else if (shared && player === 1) name = 'Ysgramor';
  else if (shared && player === 2) name = 'Artemis';
  else if (!game.armies && player === 2) {
    const names = civ.computerNames ?? [];
    name = names.length ? names[(game.matchSeed ?? 0) % names.length] : 'Computer';
  }
  return {
    name,
    color: hud.uiColor(playerColorName(player), 'Icons', fallback)!,
    textColor: hud.textColor(playerColorName(player), fallback),
    civIcon: assets && icon ? `${icon}Icon` : undefined,
    ...(game.armies ? { civilization: civ.displayName ?? civ.name } : {}),
  };
}

function scoreRows(): ScoreRow[] {
  return attachScoreBreakdownTooltips(game, localPlayer, matchScoreRows(game, localPlayer, seatPresence), {
    revealAll: Boolean(replay && revealMap),
    defeatedTemplate: messages.playerDefeated,
  });
}

function seatNames(rows: ScoreRow[]) {
  return Object.fromEntries(rows.map(row => [row.number, row.name]));
}

function productionItems(): ProductionItem[] {
  const items: ProductionItem[] = [];
  const self = playerFor(game, localPlayer);
  const nonRes = getSpatialEntities(game).nonResRefs;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const entity = nonRes[i];
    if (entity.owner !== localPlayer || entity.dead) continue;
    const activeKind = activeProductionKind(entity);
    if (entity.researching) {
      const researchKeys = [entity.researching.tech, ...(entity.researchQueue ?? [])];
      for (const [index, key] of researchKeys.entries()) {
        const tech = playerRules(localPlayer).technologies[key as TechKey];
        if (!tech) continue;
        const isActive = index === 0 && activeKind === 'research';
        items.push({
          producer: entity.id,
          name: tech.name,
          icon: hud.iconFor('Techs', tech.iconId, localPlayer),
          fraction: isActive ? Math.floor(100 * (1 - entity.researching.remainingTicks * TICK_SECONDS
            / Math.max(TICK_SECONDS, researchSecondsFor(game, localPlayer, entity.researching.tech)))) / 100 : 0,
          blocked: false,
          ...(isActive ? {} : { pending: true }),
        });
      }
    }
    if (!entity.training) continue;
    for (const [index, kind] of [entity.training.kind, ...(entity.trainingQueue ?? [])].entries()) {
      const unit = unitRulesFor(game, localPlayer, kind);
      const isActive = index === 0 && activeKind === 'train';
      items.push({ producer: entity.id, kind, name: displayName(kind), icon: hud.iconFor('Units', importedEntity(kind)?.iconId, localPlayer),
        fraction: isActive ? Math.floor(100 * (1 - entity.training.remainingTicks * TICK_SECONDS
          / (trainingAt(unit, entity.kind)?.seconds ?? unit.trainSeconds))) / 100 : 0,
        blocked: isActive && entity.training.remainingTicks <= 0 && self.population + unit.popCost > self.populationCap,
        pending: !isActive, count: 1 });
    }
  }
  return items;
}

function displayName(key: string): string {
  return nameFrom(key, importedEntity(key)?.text?.name);
}

/**
 * What the panel calls this entity right now. The reference names a villager
 * by its task -- "Lumberjack", "Forager", "Hunter" -- and the art already
 * picks that variant, so the name follows the same choice.
 */
function nameOf(entity: Entity): string {
  const variant = chooseAnimation(game, entity).key;
  const text = importedEntity(variant, entity.owner)?.text?.name ?? importedEntity(entityKey(entity), entity.owner)?.text?.name;
  return nameFrom(entityKey(entity), text);
}

/** The reference's button text ("Create Villager", "Build Mill"), or ours. */
function createLabel(key: string, verb: 'Build' | 'Train'): string {
  return importedEntity(key)?.text?.create ?? `${verb} ${displayName(key)}`;
}

/** The reference's tooltip for a build or train button, as plain text. */
function helpFor(key: string, cost: Cost): string | undefined {
  const help = importedEntity(key)?.text?.help;
  return help ? plainHelp(help, cost) : undefined;
}

function selectionInfo(): SelectionInfo | undefined {
  if (selectedIds.length === 0) return undefined;
  const selection = ownSelected().length
    ? ownSelected()
    : [...contextTargets(game, localPlayer, revealMap)].map(candidate => candidate.entity as Entity)
      .filter(e => selectedIds.includes(e.id) && (!e.dead || isCarcass(e)));
  const entity = selection[0];
  if (!entity) return undefined;
  const rules = playerRules(entity.owner);
  // Without the imported strings, the few names the slug cannot spell.
  const names: Record<string, string> = {
    berries: 'Forage Bush', gold: 'Gold Mine', stone: 'Stone Mine', 'tree-oak': 'Tree', boar: 'Wild Boar',
  };
  const fallbackName = (member: Entity) => names[entityKey(member)] ?? displayName(entityKey(member));
  const name = assets ? nameOf(entity) : fallbackName(entity);
  const details: string[] = [];
  if (selection.length > 1) details.push(`${selection.length} selected`);
  const members = selection.length > 1
    ? selection.map(member => ({
      id: member.id,
      name: assets ? nameOf(member) : fallbackName(member),
      icon: hud.iconFor(isUnit(member.kind) ? 'Units' : 'Buildings',
        view.portraitIconId(assets, game, member), member.owner),
      hp: member.hp,
      maxHp: member.maxHp,
      hpColor: preferences.palette !== 'default' && member.owner !== 0
        ? hud.uiColor(playerColorName(member.owner), 'HealthBar') : undefined,
      controlGroup: member.owner === localPlayer ? controlGroups.groupOf(member.id) : undefined,
    }))
    : undefined;
  if (entity.amount !== undefined) details.push(`${Math.floor(entity.amount)} ${entity.resourceKind}`);
  if (entity.owner === localPlayer && entity.garrison?.length) {
    const carrier = isUnit(entity.kind) ? unitRulesForEntity(game, entity) : undefined;
    const capacity = carrier
      ? carrier.transportCapacity ?? carrier.infantryCapacity
      : buildingRulesForEntity(game, entity)?.garrison?.capacity;
    details.push(`${garrisonCount(entity)}${capacity ? `/${capacity}` : ''} garrisoned`);
  }
  const carryDetail = formatCarryReadout(game, entity, localPlayer, {
    revealAll: Boolean(replay && revealMap),
  });
  if (carryDetail) details.push(carryDetail);
  if (entity.owner === localPlayer && selection.length === 1 && entity.kind === 'market' && entity.buildProgress === undefined) {
    details.push(formatMarketRatesSummary(game, localPlayer));
  }
  if (entity.owner === localPlayer && entity.kind === 'town-center' && entity.townBell) {
    details.push('Town Bell active');
  }
  if (repairMode && entity.owner === localPlayer && selection.some(e => e.kind === 'villager')) {
    details.push('Repair mode armed');
  }
  if (entity.owner === localPlayer && entity.order.kind === 'auto-scout') details.push('Auto-scouting');
  if (entity.owner === localPlayer && isBuilding(entity.kind) && entity.relics?.length) details.push(`Relics: ${entity.relics.length}`);
  if (entity.owner === localPlayer && entity.kind === 'monk') details.push(`Faith: ${Math.floor(entity.faith ?? 100)}%`);
  if (entity.owner === localPlayer && isUnit(entity.kind)) {
    const unit = unitRulesForEntity(game, entity);
    const charge = unit.alternateAttack ?? (unit.fireCharge?.type === 6 ? unit.fireCharge : undefined);
    if (charge && charge.maximum > 0) details.push(`Charge: ${Math.floor(100 * (entity.charge ?? charge.maximum) / charge.maximum)}%`);
  }
  const damageDetail = buildingDamageTierLabel(buildingDamageTier(entity));
  if (damageDetail) details.push(damageDetail);
  const ownerRow = entity.owner !== 0 ? scoreRows().find(row => row.number === entity.owner) : undefined;
  const ownerLabel = formatOwnerCultureLabel(ownerRow?.name, rules.civilization.displayName ?? rules.civilization.name);
  const ownerColor = ownerRow?.textColor;
  const activeKind = entity.owner === localPlayer ? activeProductionKind(entity) : undefined;
  let progress: SelectionInfo['progress'];
  if (entity.buildProgress !== undefined) {
    const stage = constructionStage(entity.buildProgress);
    progress = { label: stage.hudLabel, fraction: stage.fraction };
  } else if (activeKind === 'research' && entity.researching) {
    const tech = rules.technologies[entity.researching.tech as TechKey];
    const totalSeconds = researchSecondsFor(game, entity.owner as PlayerId, entity.researching.tech);
    const status = formatQueueItemStatus(entity.researching, totalSeconds);
    progress = {
      label: `${messages.researching ?? 'Researching'} ${status.label}`,
      name: tech.name,
      fraction: status.fraction,
    };
  } else if (activeKind === 'train' && entity.training) {
    const unit = unitRulesFor(game, entity.owner, entity.training.kind);
    const totalSeconds = trainingAt(unit, entity.kind)?.seconds ?? unit.trainSeconds;
    const status = formatQueueItemStatus(entity.training, totalSeconds);
    progress = {
      label: entity.training.remainingTicks <= 0
        ? playerFor(game, localPlayer).population >= populationLimitFor(game, localPlayer)
          ? messages.productionHoused ?? 'Population limit reached.'
          : messages.needMoreHouses ?? 'You need to build more houses.'
        : `${messages.creating ?? 'Creating'} ${status.label}`,
      name: displayName(entity.training.kind),
      fraction: status.fraction,
    };
  }
  const reseedQueued = entity.owner === localPlayer && entity.buildProgress === undefined
    && offersFarmReseed(entity.kind, game) ? (playerFor(game, localPlayer).reseedQueue ?? 0) : 0;
  const iconIndex = view.portraitIconId(assets, game, entity);
  const category = isUnit(entity.kind) ? 'Units' : 'Buildings';
  return {
    members,
    trainingQueue: !isSpectatorMode() && entity.owner === localPlayer && (entity.training || entity.researching || reseedQueued > 0) && selection.length === 1 ? {
      buildingId: entity.id,
      cancelLabel: messages.stopCreating ?? 'Click to stop creating this unit.',
      ...(activeKind ? { activeKind } : {}),
      ...(entity.productionQueue?.length ? { order: [...entity.productionQueue] } : {}),
      entries: (entity.training ? [entity.training.kind, ...(entity.trainingQueue ?? [])] : []).map(kind => ({
        kind,
        name: displayName(kind),
        icon: hud.iconFor('Units', importedEntity(kind, entity.owner)?.iconId, entity.owner),
      })),
      ...(entity.researching ? { research: [entity.researching.tech, ...(entity.researchQueue ?? [])].map(key => {
        const tech = rules.technologies[key as TechKey];
        return {
          name: tech.name,
          icon: hud.iconFor('Techs', tech.iconId, entity.owner),
          cancelLabel: messages.stopResearching ?? 'Click to stop researching this item.',
        };
      }) } : {}),
      ...(reseedQueued > 0 ? { reseed: {
        count: reseedQueued,
        name: displayName('farm'),
        icon: hud.iconFor('Buildings', importedEntity('farm', entity.owner)?.iconId, entity.owner) ?? farmReseedIcon(),
        cancelLabel: 'Click to subtract from the queue of farms to reseed.',
      } } : {}),
    } : undefined,
    name,
    hpColor: preferences.palette !== 'default' && entity.owner !== 0
      ? hud.uiColor(playerColorName(entity.owner), 'HealthBar') : undefined,
    stats: selectionStats(entity),
    icon: entity.kind !== 'resource' ? hud.iconFor(category, iconIndex, entity.owner) : undefined,
    controlGroup: entity.owner === localPlayer ? controlGroups.groupOf(entity.id) : undefined,
    // A carcass shows no health: the DAT's corpse unit has none, and what a
    // player wants off it is the food still on it, which `details` carries.
    ...(isCarcass(entity) ? {} : { hp: entity.hp, maxHp: entity.maxHp }),
    ownerLabel,
    ownerColor,
    details,
    progress,
    garrison: entity.owner === localPlayer && selection.length === 1 && entity.garrison?.length ? {
      buildingId: entity.id,
      ungarrisonLabel: messages.ungarrisonUnit ?? 'Click to ungarrison this unit.',
      units: entity.garrison.map(passenger => ({
        id: passenger.id,
        kind: entityKey(passenger),
        name: assets ? nameOf(passenger) : fallbackName(passenger),
        icon: hud.iconFor('Units', view.portraitIconId(assets, game, passenger), passenger.owner),
        hp: passenger.hp,
        maxHp: passenger.maxHp,
        hpColor: preferences.palette !== 'default' && passenger.owner !== 0
          ? hud.uiColor(playerColorName(passenger.owner), 'HealthBar') : undefined,
      })),
    } : undefined,
  };
}

// ---------------------------------------------------------------------------
// Scene sync.
function entityVisible(entity: Entity): boolean {
  if (revealMap || entity.owner === localPlayer) return true;
  return isTileVisible(game, localPlayer, entity.position.x, entity.position.y);
}

let lastFogTick = -1;
let lastFogGame: GameState | undefined;
let lastFogPlayer: PlayerId | undefined;
let lastFogReveal = false;
let lastScatterTick = -1;
let lastScatterGame: GameState | undefined;
let lastScatterPlayer: PlayerId | undefined;
let lastScatterReveal = false;
let lastScatterFallowCount = -1;
let scatterPendingTextures = true;
let lastStaticSyncGame: GameState | undefined;
let lastStaticSyncTick = -1;
let lastStaticSyncPlayer: PlayerId | undefined;
let lastStaticSyncReveal = false;
let lastStaticSyncAssets: typeof assets;
let lastStaticSyncBounds: ViewportIsoBounds | undefined;
let lastStaticSyncResidencyAt = -Infinity;
let lastStaticSyncEvictions = -1;
let lastVisResTick = -1;
let lastVisResGame: GameState | undefined;
let lastVisResPlayer: PlayerId | undefined;
let lastVisResReveal = false;
let lastVisResLen = -1;
let lastVisMemoryRef: Record<number, RememberedEntity> | undefined;
let lastAmbientTick = -1;
let lastAmbientGame: GameState | undefined;
let lastAmbientPlayer: PlayerId | undefined;
let lastAmbientReveal = false;
let lastAmbientLen = -1;
let lastAmbientAssets: typeof assets;
let cachedNonResRefs: Entity[] = [];
let cachedVisibleResources: Entity[] = [];
let cachedVisResIsoX = new Float32Array(0);
let cachedVisResIsoY = new Float32Array(0);
let cachedFogMemory: RememberedEntity[] = [];
let cachedFogMemIsoX = new Float32Array(0);
let cachedFogMemIsoY = new Float32Array(0);
const wantedViews = new Set<string>();
const visibleLiveEntities: Entity[] = [];
const syncSoundPoses = new Map<number, SoundPose>();
const liveEntityKeyCache: (string | undefined)[] = new Array(65536);
const memEntityKeyCache: (string | undefined)[] = new Array(65536);
const liveKeyFor = (id: number): string =>
  id >= 0 && id < 65536 && (id | 0) === id ? (liveEntityKeyCache[id] ??= `e${id}`) : `e${id}`;
const memKeyFor = (id: number): string =>
  id >= 0 && id < 65536 && (id | 0) === id ? (memEntityKeyCache[id] ??= `m${id}`) : `m${id}`;

const STATIC_RESOURCE_CULL_MARGINS = { x: 32, top: 32, bottom: 32 } as const;
let cachedVpCamX = NaN;
let cachedVpCamY = NaN;
let cachedVpZoom = NaN;
let cachedVpWidth = -1;
let cachedVpHeight = -1;
let cachedViewportBounds: ViewportIsoBounds = computeViewportIsoBounds(cameraCenter, zoom, 1, 1);
let cachedKeepBounds: ViewportIsoBounds = expandViewportIsoBounds(cachedViewportBounds, VIEWPORT_CULL_HYSTERESIS);
let cachedStaticResourceBounds: ViewportIsoBounds = computeViewportIsoBounds(cameraCenter, zoom, 1, 1, STATIC_RESOURCE_CULL_MARGINS);
let cachedProjectileBounds: ViewportIsoBounds = computeViewportIsoBounds(cameraCenter, zoom, 1, 1, PROJECTILE_CULL_MARGINS);
let cachedProjectileKeepBounds: ViewportIsoBounds = expandViewportIsoBounds(cachedProjectileBounds, VIEWPORT_CULL_HYSTERESIS);
const nonResById = new Map<number, Entity>();
let lastNonResMapGame: GameState | undefined;
let lastNonResMapRef: readonly Entity[] | undefined;
let lastNonResMapTick = -1;
let lastNonResMapLen = -1;
let lastNonResMapNextId = -1;

let terrainSoundAssets: typeof assets;
const terrainSoundById = new Map<number, number>();
function terrainSoundFor(terrainId: number): number | undefined {
  if (terrainSoundAssets !== assets) {
    terrainSoundAssets = assets;
    terrainSoundById.clear();
    if (assets?.terrain) {
      for (const slot of Object.values(assets.terrain)) {
        if (slot.soundEvent !== undefined) terrainSoundById.set(slot.terrainId, slot.soundEvent);
      }
    }
  }
  return terrainSoundById.get(terrainId);
}

// Hoisted per-frame syncScene scratch state and callbacks (zero per-frame closures).
let syncVisTiles: readonly number[] = [];
let syncMapW = 0;
let syncMapH = 0;
let syncTime = 0;
let syncRingsUsed = 0;
let syncOutlinesUsed = 0;

function syncTileSeenFast(x: number, y: number): boolean {
  const tx = Math.floor(x), ty = Math.floor(y);
  return tx >= 0 && ty >= 0 && tx < syncMapW && ty < syncMapH && syncVisTiles[ty * syncMapW + tx] === 1;
}
function syncEntityVisibleFast(entity: Entity): boolean {
  return revealMap || entity.owner === localPlayer || syncTileSeenFast(entity.position.x, entity.position.y);
}
const syncEffectMetaResolver = (e: Entity) => ({
  imported: importedEntityFor(assets, e),
  visible: syncEntityVisibleFast(e),
});
const syncAmbientResolver = (entity: Parameters<typeof importedEntityFor>[1]) => importedEntityFor(assets, entity);
const renderEntityPos = (target: unknown): Point => renderPosition(target as Entity);
const rallyPlayerColor = (owner: PlayerId): string | undefined =>
  hud.uiColor(playerColorName(owner), 'Icons', playerColorHex(assets, owner) ?? SEAT_DOT_COLORS[owner]);
const rallyOverlayOptions = {
  assets: undefined as typeof assets,
  reveal: false,
  livePosition: renderEntityPos,
  playerColor: rallyPlayerColor,
};
const targetFlashSampleOptions = {
  revealAll: false,
  positionOf: renderEntityPos,
};
const elevatedRaiseAt = (point: Point): number => interpolatedElevationAt(game, point.x, point.y) * ELEVATION_PIXELS;

function syncLiveEntity(
  entity: Entity,
  sample: Point = shared ? shared.renderPosition(entity) : soloInterpolation.renderPosition(entity),
): void {
  visibleLiveEntities.push(entity);
  const key = liveKeyFor(entity.id);
  wantedViews.add(key);
  let entityView = views.get(key);
  // A herdable changes hands, and its player colour is bound into the view's
  // material when the view is built: a captured sheep needs a new one.
  if (entityView && entityView.owner !== entity.owner) {
    retireEntityView(entityView);
    entityView = undefined;
  }
  if (!entityView) {
    entityView = view.createEntityView(assets, entity);
    views.set(key, entityView);
    scene.add(entityView.group);
    if (!entityView.dynamicShadow) groundShadowVersion++;
  }
  view.updateEntityView(entityView, assets, game, entity, syncTime, undefined, sample, motionTime);
  buildingShadows?.includeEntity(entityView);
  noteViewShadowChange(entityView);
  if (entityView.soundPose && isOnScreen(entityView.motion?.position ?? sample)
    && isEntityAudible(game, localPlayer, entity)) {
    syncSoundPoses.set(entity.id, authoritativeSoundPose(game, entity, entityView.soundPose));
  }
}

function drawSyncGroundRing(iso: Point, radiusTiles: number, color: number, opacity: number): void {
  if (syncRingsUsed === ringPool.length) {
    const ring = view.createSelectionRing(SELECTION_COLOR);
    ring.renderOrder = 950;
    ringPool.push(ring);
    selectionRings.add(ring);
  }
  const ring = ringPool[syncRingsUsed++];
  ring.visible = true;
  const mat = ring.material as THREE.MeshBasicMaterial;
  mat.color.setHex(color);
  mat.opacity = opacity;
  view.updateSelectionRing(ring, radiusTiles);
  ring.position.set(iso.x, iso.y, 0);
}

function drawSyncMarker(entity: Entity, color = SELECTION_COLOR, opacity = 1, radiusScale = 1): void {
  const marker = selectionMarker(entity);
  const position = renderPosition(entity);
  const iso = elevatedWorldToIso(game, position.x, position.y);
  if (marker.shape === 'round') {
    drawSyncGroundRing(iso, Math.max(marker.half.x, marker.half.y) * radiusScale, color, opacity);
  } else {
    if (syncOutlinesUsed === outlinePool.length) {
      const outline = view.createSelectionOutline(SELECTION_COLOR);
      outline.renderOrder = 950;
      outlinePool.push(outline);
      selectionRings.add(outline);
    }
    const outline = outlinePool[syncOutlinesUsed++];
    outline.visible = true;
    const mat = outline.material as THREE.MeshBasicMaterial;
    mat.color.setHex(color);
    mat.opacity = opacity;
    const scaledHalf = radiusScale === 1
      ? marker.half
      : { x: marker.half.x * radiusScale, y: marker.half.y * radiusScale };
    view.updateSelectionOutline(outline, scaledHalf, entity.kind === 'farm' ? { state: game, position } : undefined);
    if (entity.kind !== 'farm') outline.position.set(iso.x, iso.y, 0);
  }
}

const wantedSelSet = new Set<number>();
const liveSelSet = new Set<number>();
let lastSelPruneGame: GameState | undefined;
let lastSelPruneTick = -1;
let lastSelPruneLen = -1;
let lastSelPruneIds: number[] | undefined;

function invalidateFrameCaches(): void {
  effectCache.invalidate();
  lastFogTick = -1;
  lastFogGame = undefined;
  lastScatterTick = -1;
  lastScatterGame = undefined;
  scatterPendingTextures = true;
  lastStaticSyncGame = undefined;
  lastStaticSyncTick = -1;
  lastStaticSyncBounds = undefined;
  lastStaticSyncResidencyAt = -Infinity;
  lastStaticSyncEvictions = -1;
  lastVisResTick = -1;
  lastVisResGame = undefined;
  lastVisMemoryRef = undefined;
  lastAmbientTick = -1;
  lastAmbientGame = undefined;
  lastAnnouncedGame = undefined;
  lastSelPruneGame = undefined;
  lastNonResMapGame = undefined;
  lastNonResMapRef = undefined;
  staticResources.invalidate();
  groundShadowVersion++;
  groundShadowGate?.markDirty();
}

function syncScene(time: number): void {
  withRulesCache(() => syncSceneBody(time));
}

function syncSceneBody(time: number): void {
  musicPlayer.update(preferences.music > 0 && !paused && !matchOver(game) && !document.hidden);

  const localVis = visibilityFor(game, localPlayer);
  syncVisTiles = localVis.visible;
  syncMapW = game.width;
  syncMapH = game.height;
  syncTime = time;
  const tickTime = gameTimeSeconds(game);
  const mapW = syncMapW;
  const mapH = syncMapH;
  const elevation = game.elevation;

  // Padded camera viewport bounds in iso/world space (+ hysteresis band for
  // already-mounted views) so offscreen entities across large maps never
  // consume scene graph / shadow-pass / main-pass traversal.
  const viewportWidth = Math.max(1, camera.right - camera.left);
  const viewportHeight = Math.max(1, camera.top - camera.bottom);
  if (cameraCenter.x !== cachedVpCamX || cameraCenter.y !== cachedVpCamY
    || zoom !== cachedVpZoom || viewportWidth !== cachedVpWidth || viewportHeight !== cachedVpHeight) {
    cachedVpCamX = cameraCenter.x;
    cachedVpCamY = cameraCenter.y;
    cachedVpZoom = zoom;
    cachedVpWidth = viewportWidth;
    cachedVpHeight = viewportHeight;
    cachedViewportBounds = computeViewportIsoBounds(cameraCenter, zoom, viewportWidth, viewportHeight);
    cachedKeepBounds = expandViewportIsoBounds(cachedViewportBounds, VIEWPORT_CULL_HYSTERESIS);
    cachedStaticResourceBounds = computeViewportIsoBounds(
      cameraCenter, zoom, viewportWidth, viewportHeight, STATIC_RESOURCE_CULL_MARGINS,
    );
    cachedProjectileBounds = computeViewportIsoBounds(
      cameraCenter, zoom, viewportWidth, viewportHeight, PROJECTILE_CULL_MARGINS,
    );
    cachedProjectileKeepBounds = expandViewportIsoBounds(cachedProjectileBounds, VIEWPORT_CULL_HYSTERESIS);
  }
  const viewportBounds = cachedViewportBounds;
  const keepBounds = cachedKeepBounds;
  const vpMinX = viewportBounds.minX, vpMaxX = viewportBounds.maxX;
  const vpMinY = viewportBounds.minY, vpMaxY = viewportBounds.maxY;
  const keepMinX = keepBounds.minX, keepMaxX = keepBounds.maxX;
  const keepMinY = keepBounds.minY, keepMaxY = keepBounds.maxY;

  // Detect effect triggers only when simulation state, viewer, reveal, or local commands change (#423, #426).
  const effects = effectCache.poll(game, localPlayer, revealMap, syncEffectMetaResolver);
  const nowMs = performance.now();
  const nowSec = nowMs / 1000;
  for (let i = 0; i < effects.length; i++) {
    const req = effects[i];
    if (req.type === 'spawn') {
      if (shared && !orderFeedbackDeduper.consumeAuthoritative(
        orderFeedbackKey({ kind: 'build', tag: req.name, point: req.position }),
        nowMs,
      )) continue;
      effectPlayer.spawn(req.name, req.position, time, nowSec, { entityId: req.entityId });
    } else if (req.type === 'start') {
      effectPlayer.start(req.entityId, req.name, req.position, time, nowSec);
    } else if (req.type === 'stop') {
      effectPlayer.stop(req.entityId, time, nowSec);
    }
  }

  wantedViews.clear();
  const wanted = wantedViews;
  visibleLiveEntities.length = 0;
  syncSoundPoses.clear();
  const memory = localVis.memory;

  // GPU-instanced static resources (standing trees, gold, stone, berries):
  // gate sync on tick, viewer, reveal, camera bounds, pending texture arrival,
  // or residency touch interval so steady/paused frames skip 100% (#455).
  const residency = assets?.spriteResidency;
  const residencyEvictions = residency?.evictionCount ?? 0;
  const residencyNow = residency ? residency.currentTime() : 0;
  const staticSyncNeeded = lastStaticSyncGame !== game
    || lastStaticSyncTick !== game.tick
    || lastStaticSyncPlayer !== localPlayer
    || lastStaticSyncReveal !== revealMap
    || lastStaticSyncAssets !== assets
    || lastStaticSyncBounds !== cachedStaticResourceBounds
    || lastStaticSyncEvictions !== residencyEvictions
    || staticResources.hasPendingTextureReady(assets)
    || (residency !== undefined && residencyNow - lastStaticSyncResidencyAt >= residency.touchIntervalMs);
  if (staticSyncNeeded) {
    lastStaticSyncGame = game;
    lastStaticSyncTick = game.tick;
    lastStaticSyncPlayer = localPlayer;
    lastStaticSyncReveal = revealMap;
    lastStaticSyncAssets = assets;
    lastStaticSyncBounds = cachedStaticResourceBounds;
    lastStaticSyncEvictions = residencyEvictions;
    lastStaticSyncResidencyAt = residencyNow;
    staticResources.sync(game, assets, localPlayer, revealMap, cachedStaticResourceBounds);
  }

  const visMetaDirty = lastVisResGame !== game || lastVisResTick !== game.tick
    || lastVisResPlayer !== localPlayer || lastVisResReveal !== revealMap
    || lastVisResLen !== game.entities.length || lastVisMemoryRef !== memory;
  if (visMetaDirty || (staticSyncNeeded && staticResources.size > 0)) {
    const halfTileW = TILE_W * 0.5;
    if (visMetaDirty) {
      cachedNonResRefs = scannerSpatialIndex(game).nonResRefs;
    }
    cachedVisibleResources.length = 0;
    if (staticResources.size > 0) {
      // Static resources cover standing trees/gold/stone/berries in GPU batches;
      // only scan the tiny unmanaged list (e.g. fish) + in-viewport felled trees!
      const unmanaged = staticResources.getUnmanagedResources(game);
      for (let i = 0, len = unmanaged.length; i < len; i++) {
        const entity = unmanaged[i];
        if (entity.dead && (entity.decayTicks ?? 0) <= 0 && (entity.amount ?? 0) <= 0) continue;
        if (revealMap || syncTileSeenFast(entity.position.x, entity.position.y)) {
          cachedVisibleResources.push(entity);
        }
      }
      const fallbackLive = staticResources.viewportFallbackLive;
      for (let i = 0, len = fallbackLive.length; i < len; i++) {
        cachedVisibleResources.push(fallbackLive[i]);
      }
    } else {
      const resRefs = scannerSpatialIndex(game).resRefs;
      for (let i = 0, len = resRefs.length; i < len; i++) {
        const entity = resRefs[i];
        if (entity.dead && (entity.decayTicks ?? 0) <= 0 && (entity.amount ?? 0) <= 0) continue;
        if (revealMap || syncTileSeenFast(entity.position.x, entity.position.y)) {
          cachedVisibleResources.push(entity);
        }
      }
    }
    const resLen = cachedVisibleResources.length;
    if (cachedVisResIsoX.length < resLen) {
      cachedVisResIsoX = new Float32Array(resLen);
      cachedVisResIsoY = new Float32Array(resLen);
    }
    for (let i = 0; i < resLen; i++) {
      const pos = cachedVisibleResources[i].position;
      cachedVisResIsoX[i] = (pos.y - pos.x) * halfTileW;
      cachedVisResIsoY[i] = worldPointElevatedIsoY(pos.x, pos.y, elevation, mapW, mapH);
    }
    if (visMetaDirty) {
      lastVisResGame = game;
      lastVisResTick = game.tick;
      lastVisResPlayer = localPlayer;
      lastVisResReveal = revealMap;
      lastVisResLen = game.entities.length;
      lastVisMemoryRef = memory;
      cachedFogMemory.length = 0;
      if (!revealMap) {
        const hasStatic = staticResources.size > 0;
        const treeFullAmount = game.rules.nodes.tree.amount;
        for (const memKey in memory) {
          const remembered = memory[memKey as unknown as number];
          if (!remembered) continue;
          if (hasStatic && remembered.kind === 'resource' && remembered.owner === 0
            && (remembered.amount === undefined || remembered.amount > 0)
            && (remembered.resource !== 'wood' || (remembered.amount ?? 0) >= treeFullAmount)
            && staticResources.has(remembered.id)) {
            continue;
          }
          const tx = Math.floor(remembered.x);
          const ty = Math.floor(remembered.y);
          if (tx >= 0 && ty >= 0 && tx < mapW && ty < mapH && syncVisTiles[ty * mapW + tx] === 1) continue;
          if (hasStatic && staticResources.handlesRemembered(game, remembered)) continue;
          cachedFogMemory.push(remembered);
        }
        const memLen = cachedFogMemory.length;
        if (cachedFogMemIsoX.length < memLen) {
          cachedFogMemIsoX = new Float32Array(memLen);
          cachedFogMemIsoY = new Float32Array(memLen);
        }
        for (let i = 0; i < memLen; i++) {
          const r = cachedFogMemory[i];
          cachedFogMemIsoX[i] = (r.y - r.x) * halfTileW;
          cachedFogMemIsoY[i] = worldPointElevatedIsoY(r.x, r.y, elevation, mapW, mapH);
        }
      }
    }
  }
  if (lastAmbientGame !== game || lastAmbientTick !== game.tick
    || lastAmbientPlayer !== localPlayer || lastAmbientReveal !== revealMap
    || lastAmbientLen !== game.entities.length || lastAmbientAssets !== assets) {
    lastAmbientGame = game;
    lastAmbientTick = game.tick;
    lastAmbientPlayer = localPlayer;
    lastAmbientReveal = revealMap;
    lastAmbientLen = game.entities.length;
    lastAmbientAssets = assets;
    const ambient = collectBuildingAmbientEffects(
      game,
      localPlayer,
      syncAmbientResolver,
      { revealAll: revealMap, allowOpenFallback: !assets },
    );
    effectPlayer.syncAmbient(ambient);
    const packingAnchors: PackingDustAnchor[] = [];
    for (let i = 0, len = cachedNonResRefs.length; i < len; i++) {
      const entity = cachedNonResRefs[i];
      if (entity.dead || entity.packingTicks === undefined || entity.packingTicks <= 0) continue;
      if (!syncEntityVisibleFast(entity)) continue;
      const packing = packingProgress(game, entity);
      if (packing) {
        packingAnchors.push({ entityId: entity.id, position: entity.position, progress: packing.progress });
      }
    }
    effectPlayer.syncPackingDust(packingAnchors);
  }
  const nonResRefs = cachedNonResRefs;
  for (let i = 0, len = nonResRefs.length; i < len; i++) {
    const entity = nonResRefs[i];
    if (!syncEntityVisibleFast(entity)) continue;
    if (isDepletedFarm(entity)) continue;
    if (entity.kind === 'resource' && entity.dead && (entity.decayTicks ?? 0) <= 0 && (entity.amount ?? 0) <= 0) continue;
    const sample = shared ? shared.renderPosition(entity) : soloInterpolation.renderPosition(entity);
    const key = liveKeyFor(entity.id);
    const existing = views.get(key);
    const bounds = existing ? keepBounds : viewportBounds;
    let inView = isWorldPointInViewport(sample.x, sample.y, bounds, elevation, mapW, mapH);
    if (!inView && existing?.motion && existing.motion.state === game) {
      inView = isWorldPointInViewport(existing.motion.position.x, existing.motion.position.y, bounds, elevation, mapW, mapH);
    }
    if (!inView) continue;
    syncLiveEntity(entity, sample);
  }
  for (let i = 0, len = cachedVisibleResources.length; i < len; i++) {
    const ix = cachedVisResIsoX[i];
    if (ix < keepMinX || ix > keepMaxX) continue;
    const iy = cachedVisResIsoY[i];
    if (iy < keepMinY || iy > keepMaxY) continue;
    const entity = cachedVisibleResources[i];
    if ((ix < vpMinX || ix > vpMaxX || iy < vpMinY || iy > vpMaxY) && !views.has(liveKeyFor(entity.id))) continue;
    syncLiveEntity(entity, entity.position);
  }
  for (const cue of worldSounds.poll(syncSoundPoses)) {
    const pose = syncSoundPoses.get(cue.id)!;
    const resolved = resolveWorldSoundAlias(audioAssets, pose.key, cue.event);
    if (resolved) audioPlayer.play(resolved, 'world', worldSoundVolume(pose));
  }
  const centerX = -cameraCenter.x / TILE_W - cameraCenter.y / TILE_H;
  const centerY = cameraCenter.x / TILE_W - cameraCenter.y / TILE_H;
  const terrainId = game.terrain[Math.floor(centerY) * game.width + Math.floor(centerX)];
  const ambientEvent = terrainSoundFor(terrainId);
  audioPlayer.ambient(!paused && !document.hidden && ambientEvent
    && isAmbientTileAudible(game, localPlayer, centerX, centerY) ? `terrain/${ambientEvent}` : undefined,
  nowSec);
  // Remembered entities render as whole, dimmed static snapshots. Ground fog
  // sits beneath bodies, so it cannot cut through their crowns and roofs.
  // A revealed board draws the real entities, so the snapshots stand down.
  if (!revealMap) {
    for (let i = 0, len = cachedFogMemory.length; i < len; i++) {
      const ix = cachedFogMemIsoX[i];
      if (ix < keepMinX || ix > keepMaxX) continue;
      const iy = cachedFogMemIsoY[i];
      if (iy < keepMinY || iy > keepMaxY) continue;
      const remembered = cachedFogMemory[i];
      const key = memKeyFor(remembered.id);
      let entityView = views.get(key);
      if (!entityView && (ix < vpMinX || ix > vpMaxX || iy < vpMinY || iy > vpMaxY)) continue;
      wanted.add(key);
      if (!entityView) {
        const fake: Entity = {
          id: remembered.id, kind: remembered.kind, owner: remembered.owner,
          position: { x: remembered.x, y: remembered.y },
          hp: remembered.hp, maxHp: remembered.maxHp, radius: 0.5,
          activity: 'idle', order: { kind: 'idle' },
          resourceKind: remembered.resource, node: remembered.node, amount: remembered.amount,
        };
        entityView = view.createEntityView(assets, fake);
        view.updateEntityView(entityView, assets, game, fake, 0, !!remembered.hasGarrison);
        buildingShadows?.include(entityView);
        view.dimFogSnapshot(entityView);
        views.set(key, entityView);
        scene.add(entityView.group);
        groundShadowVersion++;
      }
      view.refreshEntityTextures(entityView, assets);
      noteViewShadowChange(entityView);
    }
  }
  // Gather-point flags: AoE2 shows one where a selected building sends what it
  // trains, and only while that building is selected.
  if (selectedIds.length > 0) {
    for (let i = 0, len = nonResRefs.length; i < len; i++) {
      const entity = nonResRefs[i];
      if (entity.dead || !entity.rally || entity.owner !== localPlayer) continue;
      if (!selectedIds.includes(entity.id)) continue;
      const flagPoint = rallyFlagPosition(game, localPlayer, entity, revealMap, renderEntityPos);
      if (!flagPoint) continue;
      const key = `f${entity.id}`;
      wanted.add(key);
      let flagView = views.get(key);
      if (!flagView) {
        flagView = view.createFlagView(assets, entity.owner);
        views.set(key, flagView);
        scene.add(flagView.group);
        groundShadowVersion++;
      }
      view.updateFlagView(flagView, assets, entity.owner, flagPoint, time, interpolatedElevationAt(
        game, flagPoint.x, flagPoint.y,
      ) * ELEVATION_PIXELS);
      buildingShadows?.include(flagView);
      noteViewShadowChange(flagView);
    }
  }
  waypointOverlay.update(game, localPlayer, selectedIds, renderPosition, revealMap);
  rallyOverlayOptions.assets = assets;
  rallyOverlayOptions.reveal = revealMap;
  rallyOverlay.update(game, localPlayer, selectedIds, rallyOverlayOptions);

  // O(1) non-resource entity lookup shared by projectiles, construction cues,
  // selection markers, and target flashes (#455).
  if (lastNonResMapRef !== nonResRefs || lastNonResMapGame !== game
    || lastNonResMapTick !== game.tick || lastNonResMapLen !== nonResRefs.length
    || lastNonResMapNextId !== game.nextId) {
    lastNonResMapRef = nonResRefs;
    lastNonResMapGame = game;
    lastNonResMapTick = game.tick;
    lastNonResMapLen = nonResRefs.length;
    lastNonResMapNextId = game.nextId;
    nonResById.clear();
    for (let i = 0, len = nonResRefs.length; i < len; i++) {
      const entity = nonResRefs[i];
      nonResById.set(entity.id, entity);
    }
  }

  // Keep simulation timing/progress separate from the visual launch anchor.
  // Shared playback can drain at 2x. Finish the launch within its shortest
  // tick, before a new contact can be reported. Solo uses the full tick.
  const launchFraction = shared ? 2 * (motionTime - tickTime + TICK_SECONDS) / TICK_SECONDS
    : (motionTime - tickTime) / TICK_SECONDS;
  const projectileBounds = cachedProjectileBounds;
  const projectileKeepBounds = cachedProjectileKeepBounds;
  for (let pIdx = 0, pLen = game.projectiles.length; pIdx < pLen; pIdx++) {
    const projectile = game.projectiles[pIdx];
    if (!revealMap && !syncTileSeenFast(projectile.position.x, projectile.position.y)) continue;
    const sample = shared ? shared.renderProjectile(projectile) : soloInterpolation.renderProjectile(projectile);
    const key = `p${projectile.id}`;
    let entityView = views.get(key);
    const bounds = entityView ? projectileKeepBounds : projectileBounds;
    if (!isWorldPointInViewport(sample.x, sample.y, bounds, elevation, mapW, mapH)) continue;
    wanted.add(key);
    if (!entityView) {
      entityView = projectilePool.acquire();
      views.set(key, entityView);
    }
    const shooter = nonResById.get(projectile.shooterId);
    const position = renderShotPosition(entityView, projectile, sample,
      shooter && game.attackMotionVersion && syncEntityVisibleFast(shooter) ? renderPosition(shooter) : undefined,
      launchFraction);
    const { heading, span, progress } = projectileFlightMetrics(projectile, sample);
    // The rules name each shooter's shot (the DAT's own projectile unit):
    // the trebuchet throws its rock, the mangonel its stone, everything else
    // an arrow (issue #30 -- the rock's art existed and was never drawn).
    const shooterRules = shooter
      ? (playerRules(shooter.owner).units as Partial<Record<string, UnitRules>>)[shooter.kind]
      : undefined;
    const art = projectile.art ?? shooterRules?.unpacked?.projectileArt ?? shooterRules?.projectileArt ?? 'arrow';
    view.updateProjectileView(
      entityView, assets, position, heading, progress, span, projectile.launchHeight,
      profileArtKey(assets, projectile.owner, art), time, interpolatedElevationAt(game, position.x, position.y) * ELEVATION_PIXELS,
      projectile.impact?.effect,
    );
  }

  // Spent/fallow farm plots: view-only ground patches kept past the 3 s dead
  // entity window and cleared immediately when replaced by a visible building.
  const activeFallow = fallowFarms.sync(game, localPlayer, revealMap, tickTime);
  for (const plot of activeFallow) {
    const key = `fallow-${plot.id}`;
    let entityView = views.get(key);
    const bounds = entityView ? keepBounds : viewportBounds;
    if (!isWorldPointInViewport(plot.x, plot.y, bounds, elevation, mapW, mapH)) continue;
    wanted.add(key);
    const synthetic = fallowFarmEntity(plot);
    if (!entityView) {
      entityView = view.createEntityView(assets, synthetic);
      views.set(key, entityView);
      scene.add(entityView.group);
      groundShadowVersion++;
    }
    view.updateEntityView(entityView, assets, game, synthetic, time);
    buildingShadows?.include(entityView);
    noteViewShadowChange(entityView);
  }

  if (views.size !== wanted.size) {
    for (const [key, entityView] of views) {
      if (!wanted.has(key)) {
        if (entityView.isProjectile) projectilePool.release(entityView);
        else retireEntityView(entityView);
        views.delete(key);
      }
    }
  }

  announceTrained(nonResRefs);
  for (const id of constructionCues.poll(game, localPlayer)) {
    const building = nonResById.get(id);
    if (building) playUnitSound(building, 'construction');
  }
  const herdableCue = resolveHerdableCollectionCue(herdableCues.poll(game, localPlayer, tickTime), game, assets, audioAssets);
  if (herdableCue) audioPlayer.play(herdableCue.alias, herdableCue.channel);
  // Alerts and feedback, read out of what the view can already see. The
  // simulation never raises them: it does not know about sound.
  const researchedBefore = cueWatcher.researched;
  const cuesStarted = cueWatcher.started;
  for (const cue of view.pollCues(cueWatcher, game, localPlayer, tickTime)) {
    playSound(cue);
    if (cue === 'under_attack') hud.showMessage('Your units are under attack!');
    if (cue === 'under_attack_town') hud.showMessage('Your town is under attack!');
    if (cue === 'farm_depleted') hud.showMessage('Farm depleted.');
  }
  for (const alert of cueWatcher.pendingAlerts) {
    if (alert.kind === 'under_attack' || alert.kind === 'under_attack_town') {
      hud.minimap.alert(alert.x, alert.y, alert.kind === 'under_attack_town');
    }
  }
  // A perspective switch must not turn the previous viewer's buildings into "lost" ones.
  if (worldAlertViewer !== localPlayer) { worldAlertWatcher = createWorldAlertWatcher(); worldAlertViewer = localPlayer; }
  for (const alert of pollWorldAlerts(worldAlertWatcher, game, localPlayer, tickTime)) {
    hud.showMessage(formatWorldAlert(alert, displayName));
  }
  if (cuesStarted) {
    for (const key of playerFor(game, localPlayer).researched.slice(researchedBefore)) {
      const tech = playerRules(localPlayer).technologies[key as TechKey];
      if (!tech) continue;
      const name = tech.name;
      hud.showMessage((messages.researchComplete ?? '--%s Research Complete--').replace('%s', name));
    }
  }

  // Contours for units something else is drawing in front of, once every
  // piece this frame has been placed.
  view.updateOcclusion(views, game, visibleLiveEntities, nonResRefs, staticResources.visitWoodOccluders);
  const scatterInputsDirty = lastScatterGame !== game || lastScatterTick !== game.tick
    || lastScatterPlayer !== localPlayer || lastScatterReveal !== revealMap
    || lastScatterFallowCount !== activeFallow.length;
  if (scatterInputsDirty || (scatterPendingTextures && hasScatterPendingReady(scatter, assets))) {
    lastScatterGame = game;
    lastScatterTick = game.tick;
    lastScatterPlayer = localPlayer;
    lastScatterReveal = revealMap;
    lastScatterFallowCount = activeFallow.length;
    scatterPendingTextures = fillScatter(scatter, assets, game, localPlayer, revealMap, activeFallow, nonResRefs);
  }

  // Selection markers from reusable pools: rings under units, footprint
  // outlines on the ground under buildings and resources (`selectionMarker`).
  syncRingsUsed = 0;
  syncOutlinesUsed = 0;
  if (selectedIds.length > 0) {
    for (let s = 0; s < selectedIds.length; s++) {
      const id = selectedIds[s];
      let entity = nonResById.get(id);
      if (entity && entity.dead && !isCarcass(entity)) entity = undefined;
      if (!entity) {
        entity = game.entities.find(e => e.id === id && (!e.dead || isCarcass(e)));
      }
      if (entity) drawSyncMarker(entity);
    }
  }
  // Animate red-tinted pulsing ground rings for Attack-Move and Patrol clicks.
  if (groundOrderRings.length) {
    const nowSeconds = performance.now() / 1000;
    const kept: GroundOrderRing[] = [];
    for (const ring of groundOrderRings) {
      const sample = groundRingPulseSample(nowSeconds - ring.startedAt);
      if (sample.done) {
        groundOrderRingsGroup.remove(ring.mesh);
        ring.mesh.geometry.dispose();
        (ring.mesh.material as THREE.Material).dispose();
        continue;
      }
      const iso = elevatedWorldToIso(game, ring.point.x, ring.point.y);
      view.updateSelectionRing(ring.mesh, sample.radiusTiles);
      ring.mesh.position.set(iso.x, iso.y, 0);
      (ring.mesh.material as THREE.MeshBasicMaterial).opacity = sample.opacity;
      kept.push(ring);
    }
    groundOrderRings = kept;
  }

  // AoE2:DE color-coded target-order confirmation pulses (Attack crimson,
  // Gather/Drop gold, Garrison/Repair cyan, Move green shrinking ring).
  targetFlashSampleOptions.revealAll = revealMap;
  for (const flash of targetFlashes.sample(game, localPlayer, flashClock(), targetFlashSampleOptions)) {
    if (!flash.visible) continue;
    if (flash.entityId !== undefined) {
      let entity = nonResById.get(flash.entityId);
      if (!entity) entity = game.entities.find(e => e.id === flash.entityId);
      if (entity) drawSyncMarker(entity, flash.color, flash.opacity, flash.radiusScale);
    } else {
      drawSyncGroundRing(flash.iso, flash.radiusTiles, flash.color, flash.opacity);
    }
  }
  for (let index = syncRingsUsed; index < ringPool.length; index++) ringPool[index].visible = false;
  for (let index = syncOutlinesUsed; index < outlinePool.length; index++) outlinePool[index].visible = false;

  // Pulsing battlefield flare rings (local & allied).
  const flareNow = performance.now();
  for (let i = battlefieldFlares.length - 1; i >= 0; i--) {
    const flare = battlefieldFlares[i];
    const age = (flareNow - flare.at) / BATTLEFIELD_FLARE_MS;
    if (age >= 1) {
      scene.remove(flare.ring);
      flare.ring.geometry.dispose();
      (flare.ring.material as THREE.Material).dispose();
      battlefieldFlares.splice(i, 1);
      continue;
    }
    const iso = elevatedWorldToIso(game, flare.x, flare.y);
    const radius = 0.65 + 0.85 * (0.5 + 0.5 * Math.sin(age * Math.PI * 8));
    view.updateSelectionRing(flare.ring, radius);
    flare.ring.position.set(iso.x, iso.y, 0);
    flare.ring.visible = true;
  }

  // Placement preview.
  if (buildMode) {
    const shape = buildingFootprint(game, buildMode, orientationOf(buildMode, placementTarget()), localPlayer);
    if (ghostKind !== buildMode || ghostShape !== `${shape.x},${shape.y}`) {
      disposeGhost();
      ghostKind = buildMode;
      ghostShape = `${shape.x},${shape.y}`;
      ghostFootprint = view.createFootprint(shape);
      scene.add(ghostFootprint);
      ghostView = view.createEntityView(assets, ghostEntity(buildMode, pointerWorld));
      ghostView.group.renderOrder = 6000;
      scene.add(ghostView.group);
    }
    const target = placementTarget();
    const { tint } = evaluatePlacementGhost(game, localPlayer, buildMode, target, orientationOf(buildMode, target), displayName);
    ghostFootprint!.visible = true;
    // One draping helper for every ghost: vertices carry the terrain relief (#345 farm, #406 all).
    view.updateFootprint(ghostFootprint!, shape, { state: game, position: target });
    (ghostFootprint!.material as THREE.MeshBasicMaterial).color.set(tint);

    // Draw the real building translucent and tinted, so its silhouette shows
    // exactly what will appear and whether the spot is legal.
    const preview = ghostEntity(buildMode, target);
    view.updateEntityView(ghostView!, assets, game, preview, time);
    ghostView!.group.visible = true;
    const ghostShadows = [
      ghostView!.shadow,
      ...(ghostView!.annexShadows ?? []),
      ...(ghostView!.layerShadows ?? []),
    ];
    for (const mesh of ghostShadows.map(piece => piece.mesh)) {
      const material = mesh.material as THREE.MeshBasicMaterial;
      material.opacity = 0.55;
      material.color.set(tint);
      mesh.renderOrder = 5999;
    }
    const ghostPieces = [
      ghostView!.body, ghostView!.color,
      ...ghostView!.annexes, ...ghostView!.annexColors,
    ];
    for (const mesh of ghostPieces.map(piece => piece.mesh)) {
      const material = mesh.material as THREE.MeshBasicMaterial;
      material.opacity = 0.55;
      material.color.set(tint);
      mesh.renderOrder = 6000;
    }
    if (ghostView!.patch) {
      view.styleGhostPatch(ghostView!.patch, tint, 0.55, 5950);
    }
  } else if (ghostKind) {
    disposeGhost();
  }
  updateWallPreview();
  // A perspective switch (spectator P1/P2/Reveal All) must not carry the previous
  // viewer's bars or garrison pips across.
  if (statusBarViewer !== localPlayer) { statusBarOverlay.clear(); statusBarViewer = localPlayer; }
  statusBarOverlay.update(game, localPlayer, selectedIds, renderPosition, revealMap);
  updateContextCursor();
}

/**
 * The tiles a wall drag would fill, each tinted by whether it could stand
 * there. A single ghost would say nothing about the length of the line.
 */
const wallGhosts: THREE.Mesh[] = [];
function updateWallPreview(): void {
  const rules = playerRules();
  const tiles = buildMode && wallStart && isWall(buildMode)
    ? wallLine(wallStart, pointerWorld, rules.buildings[buildMode].radius)
    : [];
  while (wallGhosts.length < tiles.length) {
    const mesh = view.createFootprint(rules.buildings['palisade-wall'].radius);
    mesh.renderOrder = 5900;
    wallGhosts.push(mesh);
    scene.add(mesh);
  }
  const statuses = buildMode && tiles.length
    ? evaluateWallDragPreview(game, localPlayer, buildMode, tiles)
    : [];
  for (const [index, mesh] of wallGhosts.entries()) {
    const entry = statuses[index];
    mesh.visible = entry !== undefined;
    if (!entry) continue;
    view.updateFootprint(mesh, rules.buildings['palisade-wall'].radius, { state: game, position: entry.tile });
    (mesh.material as THREE.MeshBasicMaterial).color.set(entry.tint);
  }
}

/** Where the pending building would actually land, snapped to the tile grid. */
function placementTarget(): Point {
  if (!buildMode) return pointerWorld;
  const rough = snapPlacement(pointerWorld, playerRules().buildings[buildMode].radius);
  return snapPlacement(pointerWorld, buildingFootprint(game, buildMode, orientationOf(buildMode, rough), localPlayer));
}

function resize(): void {
  camera.left = -innerWidth / 2;
  camera.right = innerWidth / 2;
  camera.top = innerHeight / 2;
  camera.bottom = -innerHeight / 2;
  camera.updateProjectionMatrix();
  renderer.setSize(innerWidth, innerHeight);
  groundShadowGate?.markDirty();
}
addEventListener('resize', resize);
resize();

// Snapshot the live match so a full reload (a simulation edit, or any change
// HMR cannot accept) resumes instead of restarting. Reloads fire pagehide;
// visibilitychange also covers a tab being backgrounded and discarded. A
// never-started placeholder board behind the start screen is not a match and
// must not be saved as one (review finding 5).
const snapshot = (): void => { if (!replay && !shared && matchEngaged) saveSession(game, setupKnown ? activeSetup : undefined); };
addEventListener('pagehide', snapshot);
addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    snapshot();
    perfTelemetry.resetFrameAnchor();
  }
});

let previous = performance.now();
let accumulator = 0;
let hudClock = 0;
let prevSharedStepMs = shared?.stats.totalStepMs ?? 0;
let prevSharedHashMs = shared?.stats.totalHashMs ?? 0;
let cachedPerfUnitGame: GameState | undefined;
let cachedPerfUnitTick = -1;
let cachedPerfUnitCount = 0;
function liveUnitCount(): number {
  if (cachedPerfUnitGame === game && cachedPerfUnitTick === game.tick) return cachedPerfUnitCount;
  const nonRes = getSpatialEntities(game).nonResRefs;
  let count = 0;
  for (let i = 0, len = nonRes.length; i < len; i++) {
    const e = nonRes[i];
    if (!e.dead && isUnit(e.kind)) count++;
  }
  cachedPerfUnitGame = game;
  cachedPerfUnitTick = game.tick;
  cachedPerfUnitCount = count;
  return count;
}
let announcedDefeats = new Set(defeatedSeats(game));
let shownAge = playerFor(game, localPlayer).age;

function postGameSummary(outcome: 'victory' | 'defeat' | 'draw') {
  return buildPostGameSummary(game, activeSetup, {
    tracker: matchStats,
    outcome,
    present: seat => {
      const info = seatPresence(seat);
      const civIconUrl = info.civIcon ? materialUrl(uiAssets, info.civIcon) : undefined;
      return { name: info.name, color: info.color, civIconUrl };
    },
  });
}

/** One owner for the match result, including start-screen return and HUD
 * rebuilds. Same-map recovery replaces the snapshot, not the match. */
function presentMatchProgress(rows: ScoreRow[], reopen = false): void {
  if (startScreen.shown) return;
  for (const row of rows) {
    if (!row.defeated || announcedDefeats.has(row.number)) continue;
    announcedDefeats.add(row.number);
    hud.showDefeat(row);
  }
  const outcome = matchOutcome(game, localPlayer);
  if (!outcome) { ended = false; return; }
  if (ended && !reopen) return;
  hud.diplomacy.close();
  hud.techtree.close();
  hud.objectives.close();
  hud.hotkeyGuide.close();
  if (!game.armies && outcome === 'draw') {
    hud.showPopup(`${(messages.gameOver ?? 'Game over.').split('.')[0]}.\n${game.wonderDraw ? 'Draw: both Wonder countdowns expired together.' : 'Draw: both Kings were lost in the same tick.'}`);
  } else {
    if (!ended && game.winner) hud.showDefeat(rows.find(row => row.number !== game.winner)!);
    hud.showEnd(outcome, !!game.armies, postGameSummary(outcome));
  }
  ended = true;
}

if (shared) {
  motionTime = gameTimeSeconds(game);
  syncScene(motionTime);
  shared.markReady();
}

renderer.setAnimationLoop(now => {
  const rawFrameMs = perfTelemetry.stepRafDelta(now);
  shared?.beginRender(performance.now());
  const elapsed = Math.min(0.1, (now - previous) / 1000);
  previous = now;
  panCamera(elapsed);

  if (playerFor(game, localPlayer).age !== shownAge) {
    shownAge = playerFor(game, localPlayer).age;
    hud.showMessage(`Advancing to the ${AGE_NAMES[shownAge]}`);
  }

  let frameSimMs = 0;
  let frameHashMs = 0;
  const replayEnded = Boolean(replay && game.tick >= replay.lastTick);
  if (shared) {
    const stepTotal = shared.stats.totalStepMs;
    const hashTotal = shared.stats.totalHashMs;
    frameSimMs = Math.max(0, stepTotal - prevSharedStepMs);
    frameHashMs = Math.max(0, hashTotal - prevSharedHashMs);
    prevSharedStepMs = stepTotal;
    prevSharedHashMs = hashTotal;
  } else if (paused || matchOver(game) || replayEnded) {
    if (replayEnded) accumulator = 0;
    soloInterpolation.clear();
  } else {
    const simStart = performance.now();
    // `elapsed` is already capped at 0.1s, so a frame runs at most the fastest
    // setting's multiplier over `TICK_SECONDS` ticks: a machine that cannot
    // keep up falls behind real time rather than spiralling.
    accumulator += elapsed * gameSpeed();
    while (accumulator >= TICK_SECONDS) {
      if (replay) {
        if (game.tick >= replay.lastTick) { accumulator = 0; break; }
        // Replay playback applies recorded commands directly: it must bypass
        // the spectator read-only guard in applyCommand (replay IS spectator
        // mode) and must not record commands for a new replay.
        const outcome = advanceReplayTicks({
          game,
          commands: replay.commands,
          checksums: replay.checksums,
          lastTick: replay.lastTick,
          steps: 1,
          verified: replay.verified,
          failed: replay.failed,
          apply: applyLocalCommand,
          step: state => {
            soloInterpolation.snapshot(state);
            stepGame(state);
          },
          checksum: checksumState,
          isOver: matchOver,
        });
        replay.verified = outcome.verified;
        replay.failed = outcome.failed;
        if (outcome.desyncTick !== undefined) hud.showMessage(`Replay desync at tick ${outcome.desyncTick}`);
        if (outcome.completedJustNow) hud.showMessage(`Replay verified: ${replay.verified} checksums match`);
      } else {
        soloInterpolation.snapshot(game);
        stepGame(game);
        aiClock += TICK_SECONDS;
        if (aiClock >= 0.5) {
          if (activeCampaign) {
            for (const command of stepCampaignAiCommands(game, localPlayer, activeCampaign.roles)) applyCommand(game, command);
          } else if (game.armies) {
            for (const command of soloArmyAiCommands(game, localPlayer)) applyCommand(game, command);
          } else {
            for (const command of exampleAiCommands(observe(game, 2))) applyCommand(game, command);
          }
          aiClock = 0;
        }
      }
      accumulator -= TICK_SECONDS;
    }
    frameSimMs = performance.now() - simStart;
  }

  const viewsStart = performance.now();
  // A selection outlives its entity's death only while there is still food on
  // it: the carcass a player clicked stays selected until it is eaten or rots.
  if (selectedIds.length > 0 && (lastSelPruneGame !== game || lastSelPruneTick !== game.tick
    || lastSelPruneLen !== game.entities.length || lastSelPruneIds !== selectedIds)) {
    wantedSelSet.clear();
    liveSelSet.clear();
    for (let i = 0; i < selectedIds.length; i++) wantedSelSet.add(selectedIds[i]);
    const nonRes = scannerSpatialIndex(game).nonResRefs;
    for (let i = 0, len = nonRes.length; i < len; i++) {
      const e = nonRes[i];
      if (wantedSelSet.has(e.id) && (!e.dead || isCarcass(e))) liveSelSet.add(e.id);
    }
    if (liveSelSet.size < wantedSelSet.size) {
      const entities = game.entities;
      for (let i = 0, len = entities.length; i < len; i++) {
        const e = entities[i];
        if (wantedSelSet.has(e.id) && (!e.dead || isCarcass(e))) liveSelSet.add(e.id);
      }
    }
    if (liveSelSet.size !== selectedIds.length) {
      selectedIds = selectedIds.filter(id => liveSelSet.has(id));
    }
    lastSelPruneGame = game;
    lastSelPruneTick = game.tick;
    lastSelPruneLen = game.entities.length;
    lastSelPruneIds = selectedIds;
  }
  buildMenuState.onSelectionPruned(hasOwnSelectedVillager());
  // Continuous presentation clock for 60/120+ Hz sprite & particle playback (#465).
  // Solo freezes cleanly while paused, ended, or at replay end; shared tracks its
  // playback window. Authoritative audio cues remain anchored to simulation ticks.
  const postStepReplayEnded = Boolean(replay && game.tick >= replay.lastTick);
  const postStepFrozen = paused || matchOver(game) || postStepReplayEnded;
  if (!shared) {
    if (postStepFrozen) {
      if (postStepReplayEnded) accumulator = 0;
      soloInterpolation.clear();
    }
    soloInterpolation.setAlpha(soloInterpolationAlpha(accumulator, postStepFrozen));
    motionTime = soloMotionTime(motionTime, game.tick, accumulator, postStepFrozen);
  } else {
    motionTime = sharedMotionTime(motionTime, game.tick, paused || matchOver(game) ? 0 : elapsed * gameSpeed());
  }
  syncScene(motionTime);
  effectPlayer.update(motionTime, now / 1000, effectCache.snapshot?.visibleIds, elevatedRaiseAt);
  fog.mesh.visible = !revealMap;
  if (!revealMap && (lastFogGame !== game || lastFogTick !== game.tick
    || lastFogPlayer !== localPlayer || lastFogReveal !== revealMap)) {
    lastFogGame = game;
    lastFogTick = game.tick;
    lastFogPlayer = localPlayer;
    lastFogReveal = revealMap;
    fog.update(game);
  } else if (revealMap) {
    lastFogReveal = true;
  }

  camera.position.set(cameraCenter.x, cameraCenter.y, 10);
  camera.zoom = zoom;
  camera.updateProjectionMatrix();
  const frameViewsMs = performance.now() - viewsStart;

  let frameHudMs = 0;
  hudClock += elapsed;
  if (hudClock > 0.15) {
    const hudStart = performance.now();
    hudClock = 0;
    hud.updateResources(game, localPlayer, resourceStatus());
    const rows = scoreRows();
    const names = seatNames(rows);
    if (hud.diplomacy.open) hud.diplomacy.update(diplomacyModel(game, localPlayer, rows, isSpectatorMode()));
    const ownCiv = playerFor(game, localPlayer).civilization;
    const viewedCiv = hud.techtree.open && hud.techtree.viewedCiv ? hud.techtree.viewedCiv : ownCiv;
    const tree = uiAssets?.techTrees?.[viewedCiv] ?? uiAssets?.techTrees?.[ownCiv];
    const treeEnabled = Boolean(uiAssets?.techTrees?.[ownCiv] && uiAssets?.techTreeLayout);
    hud.setMenuButtonEnabled('techtree', treeEnabled,
      treeEnabled ? 'Technology Tree (F2)' : 'Technology tree — requires imported owned tech-tree data');
    if (hud.techtree.open && tree) {
      hud.techtree.update(techTreeModel(tree, game, localPlayer, uiAssets?.techTreeStrings, viewedCiv, Object.keys(uiAssets!.techTrees!)));
    }
    // The objectives modal composes its own strings (#316 briefing, fog-safe
    // countdowns), so it no longer needs imported definitions to be usable.
    hud.setMenuButtonEnabled('objectives', true,
      uiAssets?.objectivesStrings?.['10910'] ?? 'Objectives');
    if (hud.objectives.open) {
      hud.objectives.update(buildObjectivesBriefing(game, localPlayer, {
        map: activeSetup.map, scenarioId: activeCampaign?.scenarioId, strings: uiAssets?.objectivesStrings, names,
      }));
    }
    hud.updateProduction(productionItems());
    hud.updateScore(rows);
    updateSpectatorHud(rows);
    syncClockAndPauseHud();
    hud.updateEventFeed(eventFeed.poll(game, localPlayer, now, names));
    if (!matchOver(game)) matchStats.observe(game);
    hud.wonders.update(game, localPlayer, names);
    hud.setCommands(currentCommands());
    hud.setSelection(selectionInfo());
    hud.minimap.draw(game, isoToWorld(cameraCenter.x, cameraCenter.y), {
      w: innerWidth / zoom / TILE_W * 1.2,
      h: innerHeight / zoom / TILE_H * 0.9,
    }, assets, revealMap);
    syncReplayControls();
    presentMatchProgress(rows);
    frameHudMs = performance.now() - hudStart;
  }

  const renderStart = performance.now();
  assets?.spriteResidency?.sweep();
  syncGroundShadowGate();
  groundShadowGate?.beginOnScreenRender();
  try {
    renderer.render(scene, camera);
  } finally {
    groundShadowGate?.endOnScreenRender();
  }
  const frameRenderMs = performance.now() - renderStart;

  const renderInfo = renderer.info?.render as { drawCalls?: number; calls?: number; triangles?: number } | undefined;
  perfTelemetry.updateCounters(
    renderInfo?.drawCalls ?? renderInfo?.calls ?? 0,
    Math.round(renderInfo?.triangles ?? 0),
    views.size,
    liveUnitCount(),
    game.projectiles.length,
    shared?.pendingTicks ?? 0,
    shared?.stats.resyncs ?? 0,
    game.tick,
  );
  if (rawFrameMs !== null) {
    perfTelemetry.recordFrame(now, rawFrameMs, frameSimMs, frameHashMs, frameViewsMs, frameRenderMs, frameHudMs);
  }
  perfOverlay.maybeUpdate(now, perfTelemetry);

  if (!startScreen.shown && !paused && !matchOver(game) && !document.hidden && elapsed < 0.04) {
    spritePrewarmer.step(assets, prewarmCivsForMatch(), true);
  }
});

// ---------------------------------------------------------------------------
// Hot module replacement for the presentation layer.
//
// Rendering, animation, and HUD code is rebuilt from the live GameState so a
// visual fix lands in the match being played instead of restarting it. Edits to
// `src/sim`, `src/protocol`, `./view/iso`, or this file are not accepted here
// and fall through to Vite's default full reload: those either own or reshape
// authoritative state, and hot-patching them risks a silent divergence from
// what a deterministic replay of the same seed would produce.
// Defer the debug import until all per-match view state has been initialized.
if (import.meta.hot) void installDevelopmentDebug();

function disposeObject(object: THREE.Object3D): void {
  object.traverse(child => {
    if (!(child instanceof THREE.Mesh)) return;
    child.geometry.dispose();
    const material = child.material;
    if (Array.isArray(material)) material.forEach(entry => entry.dispose());
    else material.dispose();
  });
}

/** Geometry/materials belong to this view; atlas and palette textures belong
 * to ContentAssets and must survive for the next view using them (#164). */
function retireEntityView(entityView: EntityView): void {
  scene.remove(entityView.group);
  disposeObject(entityView.group);
  if (viewAffectsGroundShadows(entityView)) groundShadowVersion++;
}

/** Recreate every view-owned object from the current simulation state. */
function rebuildPresentation(): void {
  presentationRebuilds++;
  scene.remove(ground);
  disposeObject(ground);
  ground = view.createGround(game, assets);
  waterChunkIndex = buildWaterChunkIndex(game, assets);
  buildingShadows?.setGround(ground);
  scene.add(ground);
  scene.remove(scatter);
  disposeObject(scatter);
  scatter = createScatter(game, assets);
  buildingShadows?.includeScatter(scatter);
  scene.add(scatter);
  scene.remove(staticResources.group);
  staticResources.dispose();
  staticResources = createStaticResources(game, assets, { minCount: STATIC_RESOURCE_MIN_COUNT });
  buildingShadows?.includeScatter(staticResources.group);
  scene.add(staticResources.group);
  spritePrewarmer.reset();
  groundShadowGate?.markDirty();

  scene.remove(fog.mesh);
  disposeObject(fog.mesh);
  fog.dispose();
  fog = view.createFog(game, localPlayer);
  scene.add(fog.mesh);
  fog.update(game);
  invalidateFrameCaches();

  for (const entityView of views.values()) {
    if (!entityView.isProjectile) retireEntityView(entityView);
  }
  views.clear();
  projectilePool.disposeAll();
  disposeGhost();

  const menuWasOpen = hud.menuOpen;
  const endWasOpen = hud.endOpen;
  const clockWasOpen = hud.clockVisible;
  hud.destroy();
  hud = createHud();
  wireHudChat();
  if (menuWasOpen) hud.toggleMenu(true);
  if (clockWasOpen) { hud.toggleClock(true); syncClockAndPauseHud(); }
  hud.updateResources(game, localPlayer, resourceStatus());
  hud.updateProduction(productionItems());
  const rows = scoreRows();
  hud.updateScore(rows);
  updateSpectatorHud(rows);
  hud.setCommands(currentCommands());
  hud.setSelection(selectionInfo());
  if (endWasOpen) presentMatchProgress(rows, true);

  syncScene(motionTime);
}

if (import.meta.hot) {
  import.meta.hot.accept(
    ['./view/world', './view/sprites', './view/hud', './view/assets'],
    async ([world, sprites, hudModule, assetsModule]) => {
      if (assetsModule) {
        [assets, uiAssets, audioAssets] = await Promise.all([
          assetsModule.loadContentAssets(renderer),
          assetsModule.loadUiAssets(),
          assetsModule.loadAudioAssets(),
        ]);
        if (assets) assets.civilizationForOwner = civilizationForOwner;
        effectPlayer.setAssets(assets);
        resetFeedbackEffects();
      }
      if (world) {
        view.createGround = world.createGround;
        view.createFog = world.createFog;
        view.createFootprint = world.createFootprint;
        view.updateFootprint = world.updateFootprint;
      }
      if (sprites) {
        view.createEntityView = sprites.createEntityView;
        view.updateEntityView = sprites.updateEntityView;
        view.refreshEntityTextures = sprites.refreshEntityTextures;
        view.dimFogSnapshot = sprites.dimFogSnapshot;
        view.createProjectileView = sprites.createProjectileView;
        view.updateProjectileView = sprites.updateProjectileView;
        view.createFlagView = sprites.createFlagView;
        view.updateFlagView = sprites.updateFlagView;
        view.updateOcclusion = sprites.updateOcclusion;
        view.entityKey = sprites.entityKey;
        view.portraitIconId = sprites.portraitIconId;
        view.styleGhostPatch = sprites.styleGhostPatch;
      }
      if (sprites) view.pollCues = (await import('./view/cues')).pollCues;
      if (hudModule) view.Hud = hudModule.Hud;
      rebuildPresentation();
      const swapped = [
        assetsModule && 'assets', world && 'world', sprites && 'sprites', hudModule && 'hud',
      ].filter(Boolean).join(', ');
      console.info(`[hmr] rebuilt presentation (${swapped}) at tick ${game.tick}`);
    },
  );
}
