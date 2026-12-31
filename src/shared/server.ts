import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import type { Plugin } from 'vite';
import { FALLBACK_RULES, rulesFromManifest, TICK_SECONDS } from '../sim/data';
import { launchHumanGame, LaunchError } from '../launch-game';
import { launchSeed, validGameMode, validMatchSetup } from '../match-setup';
import { validPopulationLimit } from '../sim/population';
import { validWonderVictory } from '../sim/wonder';
import { matchOver } from '../sim/regicide';
import { assertSeatInvariant } from '../sim/army-teams';
import { validateCommand } from '../protocol/validate';
import { observe, describeObservation } from '../sim/observe';
import type { PlayerId } from '../sim/types';
import { SharedMatch } from './match';
import { SHARED_CHECKPOINT_VERSION, SHARED_SPEEDS, SHARED_VERSION, type HostMessage } from './protocol';
import { compatibleArabiaTerrainExtension } from './checkpoint-compat';
import { SNAPSHOT_COMPRESSION } from './snapshot-compression';
import { LiveController, type LiveControllerOptions, type LiveControllerStatus } from './live-controller';

/** EX_CONFIG: retrying cannot repair a saved match; leave it for its owner. */
export class SharedCheckpointError extends Error {
  readonly exitCode = 78;
  constructor(path: string, reason: string) {
    super(`Shared checkpoint ${JSON.stringify(path)} ${reason}. Saved match preserved. Restore matching game rules/version, or move this checkpoint aside to start a new match, then start open-empires-shared.service.`);
    this.name = 'SharedCheckpointError';
  }
}

export interface SharedLiveOptions extends LiveControllerOptions {
  seat?: { providerID: string; modelID: string; requestLimit: number; requestsUsed(): number; civilization?: string };
}

export function sharedMatchPlugin(root: string, checkpointPath = resolve(root, '.local/shared-match.json'), liveControllerOptions?: SharedLiveOptions): Plugin {
  let cleanup: (() => void) | undefined;
  return {
    name: 'household-match',
    closeBundle() { cleanup?.(); cleanup = undefined; },
    configureServer(server) {
      const manifest = resolve(root, 'public/imported/aoe2/manifest.json');
      const rules = existsSync(manifest) ? rulesFromManifest(JSON.parse(readFileSync(manifest, 'utf8'))) : FALLBACK_RULES;
      const rulesHash = createHash('sha256').update(JSON.stringify(rules)).digest('hex');
      const checkpoint = checkpointPath;
      let phase: LiveControllerStatus['phase'] | 'idle' = 'idle';
      const liveController = liveControllerOptions ? new LiveController({
        ...liveControllerOptions,
        onStatus(status) {
          // A discarded review warns the player, but the routine stays active.
          const warning = status.phase === 'discarded' && status.reason === 'reply-invalid';
          if (!warning) phase = status.phase === 'discarded' ? 'idle' : status.phase;
          if (status.phase === 'failed' || warning) {
            broadcast({ type: 'error', reason: `Live player 2: ${status.reason}` });
          }
          liveControllerOptions.onStatus?.(status);
        },
      }) : undefined;
      let match: SharedMatch;
      const profile = liveControllerOptions?.seat?.civilization;
      let pristine = !existsSync(checkpoint);
      if (pristine) {
        // Fallback for a guest joining before player one. A saved host
        // never depends on the success of an unrelated random launch.
        const civilizations = profile ? { 1: rules.civilization.key, 2: profile } : undefined;
        const initial = launchHumanGame(
          { map: 'arabia', ...launchSeed(), ...(civilizations ? { civilizations } : {}) },
          rules,
          liveController ? [1] : [1, 2],
        );
        match = new SharedMatch(initial.state, initial.setup, liveController);
      } else {
        let saved;
        try { saved = JSON.parse(readFileSync(checkpoint, 'utf8')); }
        catch (error) {
          if (error instanceof SyntaxError) throw new SharedCheckpointError(checkpoint, 'is not valid JSON');
          throw error;
        }
        if (!saved || ![4, SHARED_CHECKPOINT_VERSION].includes(saved.version)
          || (saved.rulesHash !== rulesHash && !compatibleArabiaTerrainExtension(saved, rules)) || !validGameMode(saved.state?.mode)
          || !validPopulationLimit(saved.state?.populationLimit) || !validWonderVictory(saved.state?.wonderVictory)) {
          throw new SharedCheckpointError(checkpoint, 'uses different rules/version');
        }
        try { assertSeatInvariant(saved.state, true); }
        catch { throw new SharedCheckpointError(checkpoint, 'has an invalid seat reference'); }
        match = new SharedMatch({ ...saved.state, rules }, undefined, liveController);
        if (profile && match.state.players[2].civilization !== profile) {
          throw new SharedCheckpointError(checkpoint, 'uses an incompatible live player 2 civilization');
        }
        match.settings = saved.settings;
        match.humanTwo = liveController ? false : saved.humanTwo;
        match.setup = validMatchSetup(saved.setup) ? saved.setup : undefined;
        if (match.setup && ((match.setup.mode ?? 'random-map') !== (match.state.mode ?? 'random-map')
          || match.setup.populationLimit !== match.state.populationLimit || !!match.setup.wonderVictory !== !!match.state.wonderVictory)) {
          throw new SharedCheckpointError(checkpoint, 'has inconsistent game setup metadata');
        }
      }
      const sockets = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024,
        perMessageDeflate: SNAPSHOT_COMPRESSION });
      const players = new Map<WebSocket, PlayerId>();
      const updateLiveActivity = () => liveController?.setActive(players.size > 0 && !match.settings.paused && !matchOver(match.state));
      updateLiveActivity();
      const snapshotBytes = new Map<WebSocket, number>();
      const send = (socket: WebSocket, message: HostMessage) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        const data = JSON.stringify(message);
        // A surveyed-map snapshot can exceed the ordinary tick-backlog budget.
        // Keep its allowance until the browser acknowledges receiving it.
        if (message.type === 'snapshot') snapshotBytes.set(socket, Buffer.byteLength(data));
        socket.send(data, { compress: message.type === 'snapshot' });
      };
      const broadcast = (message: HostMessage) => {
        if (message.type === 'snapshot') {
          for (const socket of players.keys()) send(socket, message);
          return;
        }
        const data = JSON.stringify(message);
        for (const socket of players.keys()) {
          // A suspended browser reconnects from a snapshot instead of retaining an unbounded tick backlog.
          if (socket.bufferedAmount > (snapshotBytes.get(socket) ?? 0) + 1024 * 1024) socket.terminate();
          else if (socket.readyState === WebSocket.OPEN) socket.send(data, { compress: false });
        }
      };
      const sendLiveFailure = (socket: WebSocket) => {
        const reason = liveController?.failureReason;
        if (reason) send(socket, { type: 'error', reason: `Live player 2: ${reason}` });
      };
      const save = () => {
        // Merely starting the service must not prevent the first host browser
        // from handing over its current game (or its requested map and seed).
        if (pristine) return;
        mkdirSync(resolve(root, '.local'), { recursive: true });
        const { rules: _rules, ...state } = match.state;
        writeFileSync(checkpoint + '.tmp', JSON.stringify({ version: SHARED_CHECKPOINT_VERSION, rulesHash, state, settings: match.settings, humanTwo: match.humanTwo, setup: match.setup }));
        renameSync(checkpoint + '.tmp', checkpoint);
      };
      server.middlewares.use('/__match/config', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        const seat = liveControllerOptions?.seat;
        const liveSeat = seat && {
          providerID: seat.providerID, modelID: seat.modelID,
          phase: liveController?.failureReason ? 'failed' : phase,
          ...liveController?.reviewStatus,
          requestsUsed: seat.requestsUsed(), requestLimit: seat.requestLimit,
        };
        res.end(JSON.stringify({ enabled: true, player: 1, version: SHARED_VERSION, liveSeat }));
      });
      const upgrade = (req: import('node:http').IncomingMessage, socket: import('node:stream').Duplex, head: Buffer) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        if (url.pathname !== '/__match/socket') return;
        sockets.handleUpgrade(req, socket, head, ws => {
          const player: PlayerId = url.searchParams.get('player') === '2' ? 2 : 1;
          ws.on('message', bytes => {
            const error = (reason: string) => send(ws, { type: 'error', reason });
            try {
              const message = JSON.parse(bytes.toString());
              if (player === 2 && liveController && (message.type === 'join' || message.type === 'command')) {
                error('Player 2 is controlled by a live agent'); return;
              }
              if (message.type === 'join' && !players.has(ws)) {
                if (message.version !== SHARED_VERSION) { error('Match protocol version mismatch'); ws.close(); return; }
                const resume = message.resume;
                if (resume && !validGameMode(resume.mode)) { error('Invalid game mode'); return; }
                if (resume && !validPopulationLimit(resume.populationLimit)) { error('Invalid population limit'); return; }
                if (resume && !validWonderVictory(resume.wonderVictory)) { error('Invalid Wonder victory setting'); return; }
                if (resume && validMatchSetup(message.setup)
                  && ((message.setup.mode ?? 'random-map') !== (resume.mode ?? 'random-map')
                    || message.setup.populationLimit !== resume.populationLimit || !!message.setup.wonderVictory !== !!resume.wonderVictory)) { error('Inconsistent game setup metadata'); return; }
                if (pristine && player === 1 && profile && resume && resume.players?.[2]?.civilization !== profile) {
                  error('Live player 2 requires Britons'); return;
                }
                if (pristine && player === 1 && resume && Number.isInteger(resume.tick)
                  && Array.isArray(resume.entities) && resume.players && resume.visibility
                  && createHash('sha256').update(JSON.stringify(resume.rules)).digest('hex') === rulesHash) {
                  try { assertSeatInvariant(resume, true); }
                  catch { error('Invalid seat reference in resume'); return; }
                  match.state = { ...resume, rules };
                  match.setup = validMatchSetup(message.setup) ? message.setup : undefined;
                }
                pristine = false;
                players.set(ws, player);
                if (player === 2) match.humanTwo = true;
                updateLiveActivity();
                send(ws, match.snapshot());
                sendLiveFailure(ws);
                save();
                return;
              }
              if (!players.has(ws)) return;
              if (message.type === 'ready') { snapshotBytes.delete(ws); return; }
              if (message.type === 'resync') { send(ws, match.snapshot()); sendLiveFailure(ws); return; }
              if (message.type === 'command') {
                if (!validateCommand(message.command)) { error('Invalid command'); return; }
                match.enqueue(player, message.command, error);
              } else if (message.type === 'settings') {
                if (typeof message.paused === 'boolean') match.settings.paused = message.paused;
                if (Number.isInteger(message.speed) && message.speed >= 0 && message.speed < SHARED_SPEEDS.length) match.settings.speed = message.speed;
                updateLiveActivity();
                broadcast({ type: 'settings', settings: match.settings });
                if (message.paused === false) sendLiveFailure(ws);
              } else if (message.type === 'restart' && player === 1) {
                if (!validMatchSetup(message)) { error('Invalid map or seed'); return; }
                if (profile && message.civilizations && message.civilizations[2] !== profile) {
                  error('Live player 2 requires Britons'); return;
                }
                match.restart(message.seed, message.map, message.civilizations, message.mode ?? 'random-map', message.populationLimit, message.wonderVictory, message.randomSeed);
                updateLiveActivity();
                broadcast(match.snapshot());
                save();
              }
            } catch (cause) { error(cause instanceof LaunchError ? cause.message : 'Invalid match message'); }
          });
          ws.on('close', () => {
            if (!players.has(ws)) return;
            players.delete(ws);
            snapshotBytes.delete(ws);
            if (![...players.values()].includes(player)) {
              match.settings.paused = true;
              updateLiveActivity();
              broadcast({ type: 'settings', settings: match.settings });
              save();
            }
          });
          ws.on('error', () => ws.terminate());
        });
      };
      server.httpServer!.on('upgrade', upgrade);
      let previous = performance.now();
      let accumulator = 0;
      const timer = setInterval(() => {
        const now = performance.now();
        const elapsed = Math.min(0.25, (now - previous) / 1000);
        previous = now;
        updateLiveActivity();
        if (!players.size || match.settings.paused || matchOver(match.state)) { accumulator = 0; return; }
        // Gate before observing/cloning. Model latency never blocks this timer.
        if (liveController?.canRequest(match.state.tick)) {
          const observation = observe(match.state, 2);
          void liveController.requestDecision({
            type: 'observation', observation, text: describeObservation(observation), rejected: [],
          }, match.state.tick, match.settings.generation);
        }
        accumulator += elapsed * SHARED_SPEEDS[match.settings.speed];
        while (accumulator >= TICK_SECONDS && !matchOver(match.state)) {
          broadcast(match.advance());
          accumulator -= TICK_SECONDS;
        }
        updateLiveActivity();
      }, 16);
      const saver = setInterval(save, 5000);
      cleanup = () => {
        clearInterval(timer);
        clearInterval(saver);
        if (liveController) liveController.stop();
        match.settings.paused = true;
        save();
        for (const socket of sockets.clients) socket.terminate();
        players.clear();
        snapshotBytes.clear();
        sockets.close();
        server.httpServer!.off('upgrade', upgrade);
      };
      server.httpServer!.on('close', () => { cleanup?.(); cleanup = undefined; });
    },
  };
}
