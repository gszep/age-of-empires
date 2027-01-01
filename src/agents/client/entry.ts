/**
 * `?agents=2` spectator entry (#352).
 *
 * A standalone read-only page: real model selectors populated from the
 * sanitized catalogue, an explicit capability-gated Start/Stop, live status,
 * per-player thinking/usage, typed failure surfacing, and the match rebuilt
 * and rendered live by the shared simulation through MatchView. The finished
 * or aborted match's canonical record is retained in-page and downloadable;
 * the board keeps showing the final state.
 *
 * It never initializes the interactive game, submits no gameplay commands,
 * and holds no OpenCode credentials: everything it learns comes from the
 * local agents wire, already sanitized.
 */
import './agents.css';
import { AgentsClient, AgentsClientError, type AgentsStartRequest } from './agents-client';
import { MatchView, type MatchViewSummary } from './match-view';
import { spectatorStats } from './scoreboard';
import { drawTacticalBoard, type TacticalPerspective } from './tactical-board';
import { launchSeed, mapChoices, MAX_MAP_SEED } from '../../match-setup';
import type { OpenCodeModelSummary } from '../protocol';

const app = document.querySelector('#agents-app') as HTMLElement;
app.replaceChildren();

const collectedErrors: string[] = [];
window.addEventListener('error', event => { collectedErrors.push(String(event.message)); });
window.addEventListener('unhandledrejection', event => { collectedErrors.push(String(event.reason)); });

interface RetainedReplay {
  matchId: string;
  status: string;
  commands: number;
  record: unknown;
}

const ui = {
  models: [] as OpenCodeModelSummary[],
  capability: undefined as string | undefined,
  requestError: undefined as string | undefined,
  busy: false,
  perspective: 'all' as TacticalPerspective,
  retained: [] as RetainedReplay[],
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// --- page skeleton ---------------------------------------------------------

const header = el('header', 'agents-header');
const title = el('h1', undefined, 'Match observer');
const rulesBadge = el('span', 'agents-badge', 'connecting…');
rulesBadge.id = 'agents-rules';
header.append(el('span', 'agents-brand', 'Open Empires Lab'), title, rulesBadge);

const controls = el('section', 'agents-controls');
const modelWrap1 = el('label', 'agents-field');
const modelWrap2 = el('label', 'agents-field');
const model1 = el('select', 'agents-select'); model1.id = 'agents-model-1';
const model2 = el('select', 'agents-select'); model2.id = 'agents-model-2';
model1.disabled = true; model2.disabled = true;
modelWrap1.append(el('span', undefined, 'Player 1 model'), model1);
modelWrap2.append(el('span', undefined, 'Player 2 model'), model2);
const maps = mapChoices({});
const mapWrap = el('label', 'agents-field agents-setup');
const map = el('select', 'agents-select'); map.id = 'agents-map';
for (const { id, label } of maps) map.add(new Option(label, id));
map.value = 'arabia';
mapWrap.append(el('span', undefined, 'Next map'), map);
const seedWrap = el('label', 'agents-field agents-setup');
const seed = el('input', 'agents-select'); seed.id = 'agents-seed';
seed.type = 'number'; seed.min = '1'; seed.max = String(MAX_MAP_SEED); seed.placeholder = 'Random';
seedWrap.append(el('span', undefined, 'Next seed'), seed);
const start = el('button', 'agents-button agents-start', 'Start match'); start.id = 'agents-start';
const stop = el('button', 'agents-button agents-stop', 'Stop match'); stop.id = 'agents-stop';
const retryModels = el('button', 'agents-button', 'Reload models'); retryModels.id = 'agents-retry';
start.disabled = true; stop.disabled = true;
controls.append(modelWrap1, modelWrap2, mapWrap, seedWrap, start, stop, retryModels);

const catalogue = el('div', 'agents-catalogue'); catalogue.id = 'agents-catalogue';
const status = el('div', 'agents-status', 'Idle — no match started'); status.id = 'agents-status';
const players = el('div', 'agents-players');
const clock = el('strong', 'agents-clock', '00:00');
const context = el('span', 'agents-context');
const ticker = el('div', 'agents-ticker');
ticker.append(status, clock, context);

const liveHeader = el('div', 'agents-live-bar');
liveHeader.id = 'agents-live-bar';
const liveSummary = el('span', 'agents-live-summary', 'Spectator · Read-only');
liveSummary.id = 'agents-live-summary';
const perspectiveGroup = el('div', 'agents-perspectives');
perspectiveGroup.setAttribute('role', 'group');
perspectiveGroup.setAttribute('aria-label', 'Spectator perspective');
const perspectiveButtons = new Map<TacticalPerspective, HTMLButtonElement>();
for (const [choice, label] of [[1, 'P1'], [2, 'P2'], ['all', 'Reveal All']] as const) {
  const button = el('button', 'agents-button agents-perspective', label);
  button.type = 'button';
  button.id = `agents-perspective-${choice}`;
  button.dataset.perspective = String(choice);
  const active = choice === ui.perspective;
  button.classList.toggle('active', active);
  button.setAttribute('aria-pressed', String(active));
  button.addEventListener('click', () => {
    ui.perspective = choice;
    for (const [key, node] of perspectiveButtons) {
      const selected = key === choice;
      node.classList.toggle('active', selected);
      node.setAttribute('aria-pressed', String(selected));
    }
    const labelText = choice === 'all' ? 'Revealed map' : `Player ${choice} perspective`;
    board.setAttribute('aria-label', `${labelText}. Player 1 is blue, player 2 is red.`);
    boardNote.textContent = `${labelText} · Read-only spectator view. Players see only their own view. Lab scores are estimates, not native DE points. Orders include rejections.`;
    markDirty();
  });
  perspectiveButtons.set(choice, button);
  perspectiveGroup.append(button);
}
liveHeader.append(liveSummary, perspectiveGroup);

function playerCard(player: 1 | 2) {
  const card = el('section', 'agents-player');
  card.id = `agents-player-${player}`;
  const name = el('strong', 'agents-model', 'Awaiting match');
  const age = el('span', 'agents-age', '—');
  const heading = el('div', 'agents-seat');
  heading.append(el('b', undefined, `P${player}`), age);
  const values = el('dl');
  const stat = (label: string) => {
    const number = el('dd', undefined, '—');
    values.append(el('dt', undefined, label), number);
    return number;
  };
  const score = stat('Lab score'), population = stat('Population');
  const villagers = stat('Villagers'), military = stat('Military');
  const food = stat('Food'), wood = stat('Wood'), gold = stat('Gold'), stone = stat('Stone');
  const decisions = stat('Decisions'), commands = stat('Orders');
  const activity = el('span', 'agents-activity');
  card.append(heading, name, values, activity);
  function update(summary: MatchViewSummary) {
    const info = summary.players[player];
    const s = view.gameState && !summary.viewError && summary.reconstructionOk !== false
      ? spectatorStats(view.gameState, player) : undefined;
    name.textContent = info.model || 'Awaiting match';
    age.textContent = s?.age ?? '—';
    score.textContent = String(s?.score ?? '—');
    population.textContent = s ? `${s.population} / ${s.cap}` : '—';
    villagers.textContent = String(s?.villagers ?? '—');
    military.textContent = String(s?.military ?? '—');
    food.textContent = String(s?.food ?? '—');
    wood.textContent = String(s?.wood ?? '—');
    gold.textContent = String(s?.gold ?? '—');
    stone.textContent = String(s?.stone ?? '—');
    decisions.textContent = String(info.usage);
    commands.textContent = String(info.commands);
    activity.textContent = info.thinking ? 'Thinking…' : info.last === 'failed' ? 'Last decision failed' : '';
  }
  return { card, update };
}
const player1 = playerCard(1), player2 = playerCard(2);
const failure = el('div', 'agents-failure agents-hidden'); failure.id = 'agents-failure';
const board = document.createElement('canvas'); board.id = 'agents-board'; board.className = 'agents-board';
board.setAttribute('aria-label', 'Revealed tactical map. Player 1 is blue, player 2 is red.');
const arena = el('div', 'agents-arena');
const empty = el('div', 'agents-empty');
const legend = el('div', 'agents-legend', '■ Buildings　● Villagers & livestock　◆ Other units');
arena.append(board, empty, legend);
players.append(player1.card, arena, player2.card);
const boardNote = el('div', 'agents-board-note',
  'Revealed map · Players see only their own view. Lab scores are estimates, not native DE points. Orders include rejections.');
const footer = el('footer', 'agents-footer');
const result = el('div', 'agents-result'); result.id = 'agents-result';
const replays = el('div', 'agents-replays'); replays.id = 'agents-replays';
footer.append(result, replays);

app.append(header, controls, catalogue, failure, ticker, liveHeader, players, boardNote, footer);

// --- live view -------------------------------------------------------------

const view = new MatchView();
const client = new AgentsClient();
let painted = 0;

view.onChange(summary => { renderSummary(summary); markDirty(); });

const ctx = board.getContext('2d') as CanvasRenderingContext2D;
const boardScale = () => Math.min(window.devicePixelRatio || 1, 2);
let paintedScale = 0;
function paint(): void {
  painted += 1;
  const summary = view.summary();
  player1.update(summary);
  player2.update(summary);
  const state = view.gameState;
  const width = Math.max(1, board.clientWidth), height = Math.max(1, board.clientHeight);
  const ratio = boardScale();
  paintedScale = ratio;
  if (board.width !== Math.round(width * ratio)) board.width = Math.round(width * ratio);
  if (board.height !== Math.round(height * ratio)) board.height = Math.round(height * ratio);
  ctx.setTransform(board.width / width, 0, 0, board.height / height, 0, 0);
  if (!state || summary.viewError || summary.reconstructionOk === false) {
    ctx.clearRect(0, 0, width, height);
    empty.hidden = false;
    empty.textContent = summary.matchId ? 'Map unavailable: reconstruction failed.' : 'Start a match to see the map.';
    return;
  }
  empty.hidden = true;
  drawTacticalBoard(ctx, state, width, height, ui.perspective);
}

let dirty = false;
let frame = 0;
function markDirty(): void {
  if (dirty) return;
  dirty = true;
  frame = requestAnimationFrame(() => { dirty = false; paint(); });
}

new ResizeObserver(() => markDirty()).observe(board);
// Chromium can change DPR without a resize or media-query event. Even a
// stopped match should stay sharp; don't redraw when the scale is unchanged.
window.setInterval(() => {
  if (!document.hidden && paintedScale !== boardScale()) markDirty();
}, 1000);

// --- rendering -------------------------------------------------------------

function renderSummary(summary: MatchViewSummary): void {
  rulesBadge.textContent = `Rules: ${summary.rulesOrigin ?? 'fallback'}`;
  rulesBadge.title = summary.initialChecksum ? `initial checksum: ${summary.initialChecksum}` : '';
  const running = summary.status === 'running';
  const mapName = maps.find(({ id }) => id === summary.map)?.label ?? summary.map;
  status.textContent = summary.matchId ? `${running ? 'Live' : summary.status} · ${mapName} · ${summary.matchId}` : 'No match started';
  const seconds = Math.floor(summary.timeSeconds);
  clock.textContent = `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  context.textContent = summary.seed !== undefined ? `Seed ${summary.seed} · Tick ${summary.tick}` : '';
  const validBoard = view.gameState && !summary.viewError && summary.reconstructionOk !== false;
  const s1 = validBoard ? spectatorStats(view.gameState!, 1) : undefined;
  const s2 = validBoard ? spectatorStats(view.gameState!, 2) : undefined;
  const aiState = (player: 1 | 2) => {
    const info = summary.players[player];
    const phase = info.thinking ? 'Thinking' : info.last === 'failed' ? 'Failed' : summary.matchId ? 'Ready' : 'Idle';
    return `P${player}${info.model ? ` ${info.model}` : ''}: ${s1 && player === 1 ? s1.score : s2 && player === 2 ? s2.score : '—'} (${phase}, ${info.usage} req)`;
  };
  liveSummary.textContent = summary.matchId
    ? `Spectator · Read-only · ${aiState(1)} vs ${aiState(2)}`
    : 'Spectator · Read-only — awaiting match';
  const problems: string[] = [];
  if (ui.requestError) problems.push(ui.requestError);
  if (summary.failure) problems.push(`match failed (${summary.failure.code}): ${summary.failure.message}`);
  if (summary.viewError) problems.push(`view: ${summary.viewErrorMessage}`);
  if (summary.reconstructionOk === false) problems.push(`reconstruction failed ${summary.reconstructionFailures} check(s) of commands, terminal progress or hashes — board may be wrong`);
  if (problems.length) {
    failure.classList.remove('agents-hidden');
    failure.textContent = problems.join(' · ');
  } else {
    failure.classList.add('agents-hidden');
  }
  start.disabled = ui.busy || running || !ui.capability || ui.models.length === 0;
  stop.disabled = !running;
  if (summary.record && summary.status && summary.matchId && !ui.retained.some(entry => entry.matchId === summary.matchId)) {
    ui.retained.unshift({ matchId: summary.matchId, status: summary.status, commands: summary.record.commands.length, record: summary.record });
    ui.retained.length = Math.min(ui.retained.length, 8);
    renderRetained();
  }
  if (summary.result) {
    const winner = summary.result.winner !== undefined ? `Player ${summary.result.winner} wins` : summary.result.draw ? 'Draw' : 'No winner';
    result.textContent = `${winner} at ${summary.result.timeSeconds}s${summary.reconstructionOk ? ' · Replay verified' : ''}`;
  } else if (running) {
    result.textContent = 'Result: match not finished.';
  } else {
    result.textContent = '';
  }
}

function renderRetained(): void {
  replays.replaceChildren();
  const heading = el('div', 'agents-replays-heading', ui.retained.length ? 'Retained replays:' : 'No retained replays yet.');
  replays.append(heading);
  for (const entry of ui.retained) {
    const row = el('div', 'agents-replay-row');
    const label = el('span', undefined, `${entry.matchId} (${entry.status}, ${entry.commands} commands)`);
    const download = el('button', 'agents-button', 'Download replay');
    download.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(entry.record, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = el('a'); link.href = url; link.download = `agents-replay-${entry.matchId}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 5_000);
    });
    row.append(label, download);
    replays.append(row);
  }
}

// --- wire ------------------------------------------------------------------

const subscribe = () => client.subscribe(
  event => view.apply(event),
  reason => { status.textContent = `Reconnecting after ${reason}… (resubscribing for a fresh snapshot)`; },
);
let unsubscribe = subscribe();
window.addEventListener('pagehide', () => {
  unsubscribe();
  cancelAnimationFrame(frame);
  dirty = false;
});
window.addEventListener('pageshow', event => {
  if (!event.persisted) return;
  unsubscribe = subscribe();
  markDirty();
});

async function loadModels(): Promise<void> {
  ui.models = [];
  ui.capability = undefined;
  start.disabled = retryModels.disabled = true;
  model1.disabled = true; model2.disabled = true;
  catalogue.textContent = 'Loading model catalogue…';
  try {
    const [models, capability] = await Promise.all([client.models(), client.capability()]);
    ui.capability = capability;
    ui.models = models;
    for (const select of [model1, model2]) {
      select.replaceChildren();
      for (const model of models) {
        const option = el('option', undefined, `${model.providerID} — ${model.name}`);
        option.value = `${model.providerID}/${model.id}`;
        select.append(option);
      }
    }
    if (model2.options.length > 1) model2.selectedIndex = 1;
    model1.disabled = models.length === 0;
    model2.disabled = models.length === 0;
    catalogue.textContent = models.length
      ? `${models.length} models available. Starting a match uses provider quota and may incur charges.`
      : 'Model catalogue is empty — start an OpenCode service and retry.';
  } catch (error) {
    const message = error instanceof AgentsClientError
      ? `${error.code}: ${error.message}` : 'could not reach the local agents backend';
    catalogue.textContent = `Match setup unavailable — ${message}`;
  }
  retryModels.disabled = false;
  renderSummary(view.summary());
}

start.addEventListener('click', () => {
  const provider = (select: HTMLSelectElement): { id: string; providerID: string } | undefined => {
    const model = ui.models[select.selectedIndex];
    return model ? { id: model.id, providerID: model.providerID } : undefined;
  };
  const first = provider(model1);
  const second = provider(model2);
  if (!first || !second || !seed.reportValidity()) return;
  const choice = launchSeed(seed.value === '' ? undefined : seed.valueAsNumber);
  const spec: AgentsStartRequest = { ...choice, map: map.value, models: { 1: first, 2: second } };
  void (async () => {
    ui.busy = true;
    ui.requestError = undefined;
    start.disabled = true;
    try {
      const matchId = await client.start(spec, ui.capability ??= await client.capability());
      status.textContent = `Started ${matchId}…`;
    } catch (error) {
      ui.requestError = error instanceof AgentsClientError
        ? `start failed (${error.code}): ${error.message}`
        : 'start failed (unknown)';
      if (error instanceof AgentsClientError && (error.code === 'forbidden' || error.code === 'network')) {
        ui.capability = undefined;
        void loadModels();
      }
    } finally {
      ui.busy = false;
      renderSummary(view.summary());
    }
  })();
});

stop.addEventListener('click', () => {
  void (async () => {
    stop.disabled = true;
    ui.requestError = undefined;
    try {
      await client.stop(ui.capability ??= await client.capability());
    } catch (error) {
      ui.requestError = error instanceof AgentsClientError
        ? `stop failed (${error.code}): ${error.message}`
        : 'stop failed (unknown)';
    } finally {
      renderSummary(view.summary());
    }
  })();
});

retryModels.addEventListener('click', () => { void loadModels(); });

void (async () => {
  try {
    const reply = await client.status();
    rulesBadge.textContent = `rules: ${reply.rulesOrigin} (${reply.rulesMode})`;
    rulesBadge.title = reply.rulesNote;
  } catch { /* the catalogue line below reports connection problems */ }
  await loadModels();
})();

// --- development probe hook (never present in a production build) ----------

if (import.meta.env.DEV) {
  const hook = async (query: unknown): Promise<unknown> => {
    const q = query as { type?: string };
    if (q?.type === 'view') {
      const summary = view.summary();
      return { ...summary, perspective: ui.perspective, painted, boardWidth: board.width };
    }
    if (q?.type === 'page') {
      return {
        models: ui.models.length,
        selected: [model1.value, model2.value],
        perspective: ui.perspective,
        seed: seed.value,
        startDisabled: start.disabled,
        stopDisabled: stop.disabled,
        statusText: status.textContent,
        catalogueText: catalogue.textContent,
        failureText: failure.classList.contains('agents-hidden') ? '' : failure.textContent,
        rulesText: rulesBadge.textContent,
        resultText: result.textContent,
        retained: ui.retained.map(entry => ({ matchId: entry.matchId, status: entry.status, commands: entry.commands })),
        errors: collectedErrors,
      };
    }
    if (q?.type === 'errors') return collectedErrors;
    return undefined;
  };
  (window as unknown as Record<string, unknown>).__agentsDebug = hook;
}
