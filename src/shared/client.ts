import { applyCommand, stepGame, type CommandResult } from '../sim/game';
import { resolveTributeTransfers, type TributeTransfer } from '../sim/market';
import { synchronizationHash } from './checksum';
import { isAnimal, isUnit, type GameRules } from '../sim/data';
import { getSpatialEntities } from '../sim/visibility';
import type { Command, Entity, GameState, PlayerId, Point, Projectile } from '../sim/types';
import {
  ACK_INTERVAL_TICKS,
  maxClientLeadTicks,
  rulesTagOf,
  SHARED_VERSION,
  unpackBitArray,
  type HostMessage,
  type MatchSettings,
  type SharedLiveSeatStatus,
} from './protocol';
import type { ChatAudience, ChatWire } from './chat';
import { humanSeatsForLive } from '../launch-game';
import { TickPlayback } from './playback';
import { validGameMode, validMatchSetup, type MatchSetup } from '../match-setup';
import { validPopulationLimit } from '../sim/population';
import { validWonderVictory } from '../sim/wonder';
import { assertSeatInvariant } from '../sim/army-teams';

const RECONNECT_DELAY_MS = 1500;

/** One local diagnostic, outside authoritative state and replay hashes. Keep
 * its original match context when a recovery snapshot replaces the world. */
interface ChecksumMismatch {
  version: number;
  player: PlayerId;
  generation: number;
  matchSeed: number;
  setup?: MatchSetup;
  hostTick: number;
  localTick: number;
  receivedTick: number;
  pendingTicks: number;
  expectedHash: string;
  actualHash: string;
}

export interface SharedLiveSeatInfo {
  /** True when the host opted in to the AI Mind endpoints. */
  mind?: boolean;
  providerID?: string;
  modelID?: string;
  strategy?: string;
  phase?: string;
  requestsUsed?: number;
  requestLimit?: number;
}

interface SharedConfigReply {
  version: number;
  player: PlayerId;
  spectator?: boolean;
  agents?: number;
  liveSeat?: SharedLiveSeatStatus;
  liveSeats?: Partial<Record<PlayerId, SharedLiveSeatStatus>>;
}

function extractLiveSeats(config: Partial<SharedConfigReply> | undefined): Partial<Record<PlayerId, SharedLiveSeatStatus>> {
  const out: Partial<Record<PlayerId, SharedLiveSeatStatus>> = {};
  for (const seat of [1, 2, 3, 4, 5] as const) {
    const status = config?.liveSeats?.[seat];
    if (status) out[seat] = status;
  }
  if (!out[2] && config?.liveSeat) out[2] = config.liveSeat;
  return out;
}

/** Absence of a shared endpoint is a standalone host; failure of one is not.
 * Keep startup pending until discovery recovers, just like socket reconnects. */
async function sharedConfiguration(notice?: (text: string) => void): Promise<SharedConfigReply | undefined> {
  for (;;) {
    try {
      const response = await fetch('/__match/config', { cache: 'no-store' });
      if (response.status === 404) return;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const type = response.headers.get('content-type')?.toLowerCase() ?? '';
      // Static/Vite hosts may serve index.html for an unknown path.
      if (type.includes('text/html')) return;
      if (!type.includes('application/json')) throw new Error('Invalid shared configuration content type');
      const config = await response.json();
      if (config?.enabled === false) return;
      if (config?.enabled !== true || !Number.isInteger(config.version) || ![1, 2].includes(config.player)) {
        throw new Error('Invalid shared configuration');
      }
      return config;
    } catch (error) {
      notice?.(`Shared match unavailable — reconnecting… (${error instanceof Error ? error.message : String(error)})`);
      await new Promise(resolve => setTimeout(resolve, RECONNECT_DELAY_MS));
    }
  }
}

export class SharedClient {
  state!: GameState;
  settings!: MatchSettings;
  setup?: MatchSetup;
  connected = false;
  liveSeats: Partial<Record<PlayerId, SharedLiveSeatStatus>> = {};
  /** True when this client is a dual-agent (`agents=2`) spectator host viewer that may pause/restart. */
  readonly canControlPlayback: boolean;
  onSnapshot?: (state: GameState, changedMap: boolean) => void;
  onSettings?: (settings: MatchSettings) => void;
  onNotice?: (notice: string) => void;
  /** Out-of-band chat lines as the relay routed them (#318). */
  onChat?: (chat: ChatWire) => void;
  onLiveSeats?: (seats: Partial<Record<PlayerId, SharedLiveSeatStatus>>) => void;
  onTributeApplied?: (tribute: { sender: PlayerId; recipient: PlayerId; transfers: readonly TributeTransfer[] }) => void;
  onFlare?: (flare: { player: PlayerId; x: number; y: number }) => void;
  private socket?: WebSocket;
  private liveStatusTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private syncing = true;
  private playback = new TickPlayback();
  private timer?: ReturnType<typeof setTimeout>;
  private immediate = new MessageChannel();
  private scheduled = false;
  private scheduleEpoch = 0;
  private receivedTick = 0;
  private lastAckedTick = 0;
  private readyForInitialTicks = false;
  private pendingReady = false;
  private cachedRules?: GameRules;
  private cachedRulesTag?: string;
  private previousEntities = new Map<number, Point>();
  private previousProjectiles = new Map<number, Point>();
  private renderAlpha = 1;
  readonly stats = {
    checks: 0, resyncs: 0, snapshots: 0, catchups: 0, lastReason: '',
    lastChecksumMismatch: undefined as ChecksumMismatch | undefined,
    maxQueuedTicks: 0, maxStepMs: 0, maxHashMs: 0,
    ticksApplied: 0, totalStepMs: 0, totalHashMs: 0,
  };
  constructor(
    readonly player: PlayerId,
    readonly spectator = false,
    canControlPlayback?: boolean,
    readonly liveSeat?: SharedLiveSeatInfo,
    readonly flowControl = false,
  ) {
    this.canControlPlayback = canControlPlayback ?? !spectator;
    this.immediate.port1.onmessage = event => {
      if (event.data === this.scheduleEpoch) this.pump();
    };
  }

  /** Signal that initial presentation setup finished and the host may start streaming ticks (#375). */
  markReady(): void {
    this.readyForInitialTicks = true;
    if (!this.pendingReady) return;
    this.pendingReady = false;
    if (this.connected && !this.syncing && this.socket?.readyState === WebSocket.OPEN) {
      this.lastAckedTick = this.state.tick;
      this.socket.send(JSON.stringify({ type: 'ready', tick: this.state.tick }));
    }
  }

  get pendingTicks(): number { return this.playback.pendingTicks; }

  /** Current adaptive jitter buffer delay target in milliseconds. */
  get playbackDelayMs(): number { return this.playback.targetDelayMs; }

  beginRender(now: number): void { this.renderAlpha = this.playback.alpha(now); }

  renderPosition(entity: Entity): Point {
    return this.interpolate(this.previousEntities.get(entity.id), entity.position);
  }

  renderProjectile(projectile: Projectile): Point {
    return this.interpolate(this.previousProjectiles.get(projectile.id), projectile.position);
  }

  private interpolate(previous: Point | undefined, current: Point): Point {
    if (!previous || this.renderAlpha === 1 || (previous.x === current.x && previous.y === current.y)) return current;
    return { x: previous.x + (current.x - previous.x) * this.renderAlpha, y: previous.y + (current.y - previous.y) * this.renderAlpha };
  }

  private clearPlayback(): void {
    clearTimeout(this.timer); this.timer = undefined;
    this.scheduleEpoch++; this.scheduled = false;
    this.playback.clear();
    this.previousEntities.clear(); this.previousProjectiles.clear();
    this.renderAlpha = 1;
  }

  private schedulePump(delay: number): void {
    if (this.scheduled) return;
    this.scheduled = true;
    if (delay > 0) this.timer = setTimeout(this.pump, delay);
    // A MessageChannel yields a task without the nested setTimeout(0) 4 ms
    // clamp, which otherwise limits catch-up at 200 simulation ticks/second.
    else this.immediate.port2.postMessage(this.scheduleEpoch);
  }

  private pump = (): void => {
    this.timer = undefined; this.scheduled = false;
    const delay = this.playback.drain(() => performance.now(), message => {
      if (message.type === 'tick') {
        const started = performance.now();
        this.previousEntities.clear(); this.previousProjectiles.clear();
        // Living units and Gaia/owned animals are never `kind === 'resource'`,
        // so `nonResRefs` covers 100% of interpolated actors without sweeping
        // tens of thousands of static trees/mines every tick (#455).
        const nonRes = getSpatialEntities(this.state).nonResRefs;
        for (let i = 0, len = nonRes.length; i < len; i++) {
          const entity = nonRes[i];
          if (!entity.dead && (isUnit(entity.kind) || isAnimal(entity.kind))) {
            this.previousEntities.set(entity.id, { x: entity.position.x, y: entity.position.y });
          }
        }
        for (const projectile of this.state.projectiles) this.previousProjectiles.set(projectile.id, { ...projectile.position });
        for (const command of message.commands) {
          const resolvedTribute = (command.kind === 'tribute' || command.kind === 'tribute-batch')
            ? resolveTributeTransfers(this.state, command)
            : undefined;
          if (!applyCommand(this.state, command).ok) { this.resync('command rejected'); return; }
          if (resolvedTribute?.ok) this.onTributeApplied?.(resolvedTribute);
        }
        stepGame(this.state);
        const stepMs = performance.now() - started;
        this.stats.ticksApplied++;
        this.stats.totalStepMs += stepMs;
        this.stats.maxStepMs = Math.max(this.stats.maxStepMs, stepMs);
        if (message.hash) {
          const startHash = performance.now();
          const hash = synchronizationHash(this.state);
          const hashMs = performance.now() - startHash;
          this.stats.totalHashMs += hashMs;
          this.stats.maxHashMs = Math.max(this.stats.maxHashMs, hashMs);
          this.stats.checks++;
          if (hash !== message.hash) {
            this.stats.lastChecksumMismatch = {
              version: SHARED_VERSION, player: this.player,
              generation: message.settings.generation, matchSeed: this.state.matchSeed,
              ...(this.setup ? { setup: structuredClone(this.setup) } : {}),
              hostTick: message.tick, localTick: this.state.tick, receivedTick: this.receivedTick,
              pendingTicks: this.pendingTicks, expectedHash: message.hash, actualHash: hash,
            };
            this.resync(`checksum at tick ${message.tick}`);
            return;
          }
        }
      }
      this.settings = message.settings;
      this.onSettings?.(this.settings);
    });
    if (this.flowControl && this.connected && !this.syncing && this.socket?.readyState === WebSocket.OPEN) {
      const ackStep = Math.max(ACK_INTERVAL_TICKS, Math.floor(maxClientLeadTicks(this.settings.speed) / 4));
      const ahead = this.state.tick - this.lastAckedTick;
      if (ahead >= ackStep || (this.pendingTicks === 0 && ahead > 0)) {
        this.lastAckedTick = this.state.tick;
        this.socket.send(JSON.stringify({ type: 'ack', tick: this.state.tick }));
      }
    }
    if (delay !== undefined && !this.syncing) this.schedulePump(delay);
  };

  private scheduleLiveStatusRefresh(): void {
    clearTimeout(this.liveStatusTimer);
    this.liveStatusTimer = undefined;
    if (this.closed || (!this.liveSeats[1] && !this.liveSeats[2])) return;
    this.liveStatusTimer = setTimeout(() => { void this.refreshLiveSeats(); }, RECONNECT_DELAY_MS);
  }

  async refreshLiveSeats(): Promise<void> {
    if (this.closed) return;
    try {
      const response = await fetch('/__match/config', { cache: 'no-store' });
      if (response.ok && (response.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
        const next = extractLiveSeats(await response.json());
        this.liveSeats = next;
        this.onLiveSeats?.(next);
      }
    } catch { /* advisory HUD telemetry only */ }
    if (this.connected && !this.closed) this.scheduleLiveStatusRefresh();
  }

  async connect(resume?: GameState, setup?: MatchSetup): Promise<void> {
    if (resume?.rules) {
      this.cachedRules = resume.rules;
      this.cachedRulesTag = rulesTagOf(resume.rules);
    }
    return new Promise(resolve => {
      const open = () => {
        if (this.closed) return;
        const url = new URL('/__match/socket', location.href);
        url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
        if (this.spectator) url.searchParams.set('spectator', '1');
        else url.searchParams.set('player', String(this.player));
        const socket = this.socket = new WebSocket(url);
        socket.onopen = () => {
          const resumeFrom = this.state && this.settings ? {
            tick: this.state.tick,
            generation: this.settings.generation,
            matchSeed: this.state.matchSeed,
            width: this.state.width,
            height: this.state.height,
          } : undefined;
          const payload = this.spectator
            ? {
                type: 'join',
                version: SHARED_VERSION,
                lean: true,
                ...(this.cachedRulesTag ? { rulesTag: this.cachedRulesTag } : {}),
                ...(resumeFrom ? { resumeFrom } : {}),
              }
            : {
                type: 'join',
                version: SHARED_VERSION,
                lean: true,
                ...(this.flowControl ? { flowControl: true } : {}),
                ...(this.cachedRulesTag ? { rulesTag: this.cachedRulesTag } : {}),
                ...(resumeFrom ? { resumeFrom } : {}),
                resume,
                setup,
              };
          socket.send(JSON.stringify(payload));
          resume = undefined;
        };
        socket.onmessage = event => {
          const message = JSON.parse(event.data) as HostMessage;
          if (message.type === 'snapshot') {
            if (message.rulesOmitted) {
              if (!this.cachedRules) { this.resync('missing local rules', { forceFull: true }); return; }
              message.state.rules = this.cachedRules;
            }
            if (message.staticMapOmitted) {
              if (!this.state || this.state.width !== message.state.width || this.state.height !== message.state.height
                || this.state.matchSeed !== message.state.matchSeed) {
                this.resync('missing local map', { forceFull: true });
                return;
              }
              message.state.terrain = this.state.terrain;
              message.state.elevation = this.state.elevation;
              if (this.state.landIds !== undefined) message.state.landIds = this.state.landIds;
            }
            if (message.packedVisibility) {
              const vis = message.state.visibility as Record<string, Record<string, unknown> | undefined>;
              for (const [seat, packed] of Object.entries(message.packedVisibility)) {
                const pv = vis?.[seat];
                if (!pv || !Number.isInteger(packed.length) || packed.length < 0) {
                  this.onNotice?.('Invalid packed visibility in snapshot');
                  socket.close();
                  return;
                }
                const restored: Record<string, unknown> = {};
                if (packed.explored !== undefined) restored.explored = unpackBitArray(packed.explored, packed.length);
                if (packed.visible !== undefined) restored.visible = unpackBitArray(packed.visible, packed.length);
                for (const key of Object.keys(pv)) {
                  if (key !== 'explored' && key !== 'visible') restored[key] = pv[key];
                }
                vis[seat] = restored;
              }
            }
            try { assertSeatInvariant(message.state, false); }
            catch { this.onNotice?.('Invalid seat reference in snapshot'); socket.close(); return; }
            if (!validGameMode(message.state.mode)) { this.onNotice?.('Invalid game mode in snapshot'); socket.close(); return; }
            if (!validPopulationLimit(message.state.populationLimit)) { this.onNotice?.('Invalid population limit in snapshot'); socket.close(); return; }
            if (!validWonderVictory(message.state.wonderVictory)) { this.onNotice?.('Invalid Wonder victory setting in snapshot'); socket.close(); return; }
            if (validMatchSetup(message.setup) && ((message.setup.mode ?? 'random-map') !== (message.state.mode ?? 'random-map')
              || message.setup.populationLimit !== message.state.populationLimit || !!message.setup.wonderVictory !== !!message.state.wonderVictory)) {
              this.onNotice?.('Inconsistent game setup metadata'); socket.close(); return;
            }
            const changedMap = !this.state || !this.settings || this.settings.generation !== message.settings.generation
              || this.state.width !== message.state.width || this.state.height !== message.state.height
              || this.state.matchSeed !== message.state.matchSeed
              || (this.state.mode ?? 'random-map') !== (message.state.mode ?? 'random-map')
              || (!message.staticMapOmitted && (
                this.state.terrain.some((tile, index) => tile !== message.state.terrain[index])
                || this.state.elevation.some((level, index) => level !== message.state.elevation[index])
              ));
            this.clearPlayback();
            this.state = message.state;
            this.cachedRules = message.state.rules;
            if (message.rulesTag) this.cachedRulesTag = message.rulesTag;
            this.setup = validMatchSetup(message.setup) ? message.setup : undefined;
            this.receivedTick = this.state.tick;
            this.lastAckedTick = this.state.tick;
            this.settings = message.settings;
            this.connected = true; this.syncing = false;
            this.stats.snapshots++;
            if (!this.flowControl) {
              socket.send(JSON.stringify({ type: 'ready' }));
              this.onSnapshot?.(this.state, changedMap);
            } else if (this.readyForInitialTicks) {
              this.onSnapshot?.(this.state, changedMap);
              if (this.connected && !this.syncing && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ type: 'ready', tick: this.state.tick }));
              }
            } else {
              this.pendingReady = true;
              this.onSnapshot?.(this.state, changedMap);
            }
            this.onSettings?.(this.settings);
            const roleLabel = this.spectator ? 'spectator' : `player ${this.player}`;
            this.onNotice?.(`Connected as ${roleLabel}${this.settings.paused ? ' — match paused (F3)' : ''}`);
            this.scheduleLiveStatusRefresh();
            resolve();
          } else if (message.type === 'catchup') {
            if (!this.state || !this.settings || message.generation !== this.settings.generation
              || message.fromTick !== this.state.tick || !Array.isArray(message.ticks)) {
              this.resync('catchup mismatch', { forceFull: true });
              return;
            }
            let expected = this.state.tick;
            for (const entry of message.ticks) {
              if (entry.type !== 'tick' || entry.tick !== expected + 1 || entry.settings.generation !== message.generation) {
                this.resync('invalid catchup sequence', { forceFull: true });
                return;
              }
              expected = entry.tick;
            }
            this.clearPlayback();
            this.receivedTick = this.state.tick;
            this.lastAckedTick = this.state.tick;
            const now = performance.now();
            for (const entry of message.ticks) {
              this.receivedTick = entry.tick;
              this.playback.enqueue(entry, now);
            }
            this.stats.maxQueuedTicks = Math.max(this.stats.maxQueuedTicks, this.pendingTicks);
            this.settings = message.settings;
            this.connected = true;
            this.syncing = false;
            this.stats.catchups++;
            if (!this.flowControl) {
              socket.send(JSON.stringify({ type: 'ready' }));
            } else if (this.readyForInitialTicks) {
              socket.send(JSON.stringify({ type: 'ready', tick: this.state.tick }));
            } else {
              this.pendingReady = true;
            }
            this.onSettings?.(this.settings);
            if (message.ticks.length > 0) this.schedulePump(0);
            const roleLabel = this.spectator ? 'spectator' : `player ${this.player}`;
            this.onNotice?.(`Connected as ${roleLabel}${this.settings.paused ? ' — match paused (F3)' : ''}`);
            this.scheduleLiveStatusRefresh();
            resolve();
          } else if ((message.type === 'tick' || message.type === 'settings') && !this.syncing) {
            if (message.type === 'tick') {
              if (message.tick !== this.receivedTick + 1 || message.settings.generation !== this.settings.generation) {
                this.resync('tick gap', { allowCatchup: message.settings.generation === this.settings.generation });
                return;
              }
              this.receivedTick = message.tick;
            }
            this.playback.enqueue(message, performance.now());
            this.stats.maxQueuedTicks = Math.max(this.stats.maxQueuedTicks, this.pendingTicks);
            if (this.pendingTicks > 2000) { this.resync('client tick backlog'); return; }
            this.schedulePump(0);
          } else if (message.type === 'flare') {
            this.onFlare?.({ player: message.player, x: message.x, y: message.y });
          } else if (message.type === 'chat') {
            // Chat rides outside the tick stream, so it is delivered even
            // while a snapshot resync is in flight (#318).
            this.onChat?.(message.chat);
          } else if (message.type === 'error') this.onNotice?.(message.reason);
        };
        socket.onclose = () => {
          this.connected = false; this.syncing = true; this.pendingReady = false;
          clearTimeout(this.liveStatusTimer); this.liveStatusTimer = undefined;
          this.clearPlayback();
          if (this.closed) return;
          this.onNotice?.('Disconnected — reconnecting to Ysgramor…');
          setTimeout(open, RECONNECT_DELAY_MS);
        };
        socket.onerror = () => socket.close();
      };
      open();
    });
  }

  private resync(reason: string, options?: { allowCatchup?: boolean; forceFull?: boolean }): void {
    this.syncing = true;
    this.clearPlayback();
    this.stats.resyncs++;
    this.stats.lastReason = reason;
    console.warn(`[shared] resync: ${reason}`);
    this.onNotice?.('Synchronizing match…');
    const payload: Record<string, unknown> = { type: 'resync' };
    if (options?.forceFull) {
      payload.forceFull = true;
    } else if (options?.allowCatchup && this.state && this.settings) {
      payload.fromTick = this.state.tick;
      payload.generation = this.settings.generation;
    }
    this.socket?.send(JSON.stringify(payload));
  }

  requestResync(): void {
    if (this.connected && !this.syncing) this.resync('diagnostic request');
  }

  send(message: object): boolean {
    if (!this.connected || this.syncing || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  command(command: Command): CommandResult {
    if (this.spectator) return { ok: false, reason: 'Spectator mode is read-only' };
    return this.send({ type: 'command', command }) ? { ok: true } : { ok: false, reason: 'Disconnected from host' };
  }

  flare(x: number, y: number): boolean {
    return this.send({ type: 'flare', x, y });
  }

  /** Send one chat line. Needs no tick sync: the host relays it to every
   * seat the audience covers, this one included (#318, #462). */
  chat(audience: ChatAudience, text: string, to?: PlayerId): boolean {
    if (!this.connected || this.socket?.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify({
      type: 'chat',
      audience,
      text,
      ...(to !== undefined ? { to } : {}),
    }));
    return true;
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.liveStatusTimer);
    this.liveStatusTimer = undefined;
    this.clearPlayback();
    this.socket?.close();
  }
}

export async function connectSharedMatch(
  initialState?: (seats: readonly PlayerId[]) => GameState | undefined,
  notice?: (text: string) => void,
  setup?: MatchSetup,
): Promise<SharedClient | undefined> {
  const params = new URLSearchParams(location.search);
  // An independent browser match for solo play and QA, even on the shared host.
  if (params.get('solo') === '1') return;
  const config = await sharedConfiguration(notice);
  if (!config) return;
  if (config.version !== SHARED_VERSION) {
    const message = 'Host/client version mismatch; reload the game';
    notice?.(message);
    throw new Error(message);
  }
  const liveSeats = extractLiveSeats(config);
  const spectator = Boolean(config.spectator) || params.get('spectator') === '1';
  if (spectator) {
    const client = new SharedClient(1, true, Boolean(config.spectator));
    client.liveSeats = liveSeats;
    client.onNotice = notice;
    await client.connect();
    return client;
  }
  const requested = params.get('player');
  const player: PlayerId = requested === '2' ? 2 : requested === '1' ? 1 : config.player;
  const client = new SharedClient(player, false, true, config.liveSeat, true);
  client.liveSeats = liveSeats;
  client.onNotice = notice;
  const controlled = ([1, 2] as const).filter(seat => Boolean(liveSeats[seat]));
  const seats = humanSeatsForLive(controlled);
  await client.connect(player === 1 ? initialState?.(seats) : undefined, player === 1 ? setup : undefined);
  return client;
}
