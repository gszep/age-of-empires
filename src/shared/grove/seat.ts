import { OpenCodeError } from '../../headless/opencode-client';
import { MAX_OPENCODE_PROMPT_BYTES } from '../../headless/opencode-strategy';
import type { Strategy } from '../../headless/runner';
import type { PlayerObservation, StrategyInputMessage } from '../../protocol/types';
import { TICKS_PER_SECOND } from '../../sim/data';
import { isSeat } from '../../sim/army-teams';
import type { PlayerId } from '../../sim/types';
import { isTerminalLiveError, MAX_LIVE_COMMANDS, type LiveControllerOptions, type ReviewResult } from '../live-controller';
import { formatPlanSummary, type LiveAiMindHooks } from '../live-mind';
import { prepareOpenCodeLive, type OpenCodeLiveOptions } from '../opencode-live';
import { createPolicy } from './executor';
import { isSupportedGroveCivilization, opposition, type GroveObservation } from './opposition';
import { OPENING, parseStrategy, type Strategy as Plan } from './plan';
import { createPrompt } from './prompt';

type Grant = ReturnType<Awaited<ReturnType<typeof prepareOpenCodeLive>>>;

// Only a current sighting interrupts a review. Opponent orders are private.
function raidWarning(o: PlayerObservation) {
  const { enemy } = opposition(o);
  const home = o.entities.find(e => e.owner === o.player && e.kind === 'town-center');
  return o.entities.some(e => enemy(e) && !e.livestock && e.kind !== 'villager' &&
    ((home && Math.hypot(e.x - home.x, e.y - home.y) < 14) ||
      (e.kind === 'scout-cavalry' && o.entities.some(w => w.owner === o.player && w.kind === 'villager' &&
        w.hp > 0 && Math.hypot(e.x - w.x, e.y - w.y) <= 4))));
}

// All eight fields are scalars. Allow bracketed notes or markdown outside the
// JSON object (e.g. `[Plan] {...}` or fenced blocks), while still refusing
// multiple objects, array wrappers (`[{...}]`), and nested envelopes.
export function liveOrder(text: string) {
  const match = /^([^{}]*)(\{[^{}[\]]*\})([^{}]*)$/.exec(text);
  if (!match) throw new Error('Expected one flat order');
  const [, before, body, after] = match;
  if (/\[\s*$/.test(before) && /^\s*\]/.test(after)) {
    throw new Error('Expected one flat order');
  }
  return parseStrategy(JSON.parse(body));
}

function createSeat(
  grant: Grant,
  timeoutMs: number,
  frozen: boolean,
  onReview?: (result: ReviewResult) => void,
  expectedPlayer: PlayerId = 2,
  mind?: LiveAiMindHooks,
) {
  const execute = createPolicy(), promptFor = createPrompt(frozen);
  const refusals = new Map<string, number>();
  let previous = -1, previousHP = 0, threat = false, highWaterWorkers = 0;
  let lastReview = -Infinity, lastLoss = -Infinity;
  let plan: Plan | null = null, ready: Plan | undefined;
  let epoch = 0, failure: OpenCodeError | undefined;
  let consecutiveTransientErrors = 0;
  let pendingTransientRetry = false;
  let retryNotBeforeGameTime = -Infinity;
  let review: Promise<void> | undefined, transport: Promise<void> | undefined;

  function checkActive() {
    if (failure) throw failure;
    if (!grant.match.live) throw new OpenCodeError('aborted', 'Grove seat stopped');
  }

  function adopt() {
    checkActive();
    if (ready) { plan = ready; ready = undefined; }
  }

  function begin({ observation: o, rejected }: StrategyInputMessage) {
    adopt();
    if (o.player !== expectedPlayer || !isSupportedGroveCivilization(o.civilization) || !Number.isFinite(o.time) || o.time <= previous) {
      throw new Error('Grove requires increasing observations for a supported Britons or Inca live seat');
    }
    previous = o.time;
    if (o.winner || o.draw || (o as GroveObservation).teamVictory) return;
    for (const r of rejected) {
      if (r.player !== o.player) throw new Error('Foreign rejection');
      refusals.set(r.reason, (refusals.get(r.reason) ?? 0) + 1);
    }
    const mine = o.entities.filter(e => e.owner === o.player);
    const hp = mine.find(e => e.kind === 'town-center')?.hp ?? 0;
    const workers = mine.filter(e => e.kind === 'villager').length;
    highWaterWorkers = Math.max(highWaterWorkers, workers);
    const invaders = raidWarning(o);
    const reason = hp < previousHP ? 'Town Center damage' : invaders && !threat ? 'New threat near home or workers'
      : workers + 2 <= highWaterWorkers ? 'Worker count down' : null;
    if (reason) lastLoss = o.time;
    threat = invaders;
    previousHP = hp;

    // A slow review cannot starve the routine or erase intervening losses.
    // Both clocks start at the observation submitted, not at network receipt.
    const elapsed = o.time - lastReview;
    const interrupt = lastLoss > lastReview && elapsed >= 30;
    const hasDirective = !frozen && !!mind?.hasPendingDirectives();
    const directiveInterrupt = hasDirective && (lastReview === -Infinity || elapsed >= 5);
    // Respect transient-error retry backoff without starving local execution.
    if (!frozen && pendingTransientRetry && o.time < retryNotBeforeGameTime) return;
    const retryDue = !frozen && pendingTransientRetry && o.time >= retryNotBeforeGameTime;
    // A spent cap stops reviews, not the current local order. A new seat
    // still requires a fresh grant with budget; frozen runs remain strict.
    if (review || (!frozen && !grant.remaining) || (!retryDue && elapsed < 120 && !interrupt && !directiveInterrupt)) return;
    pendingTransientRetry = false;
    const directives = !frozen && mind ? mind.consumeDirectives() : [];
    const hasAllySignal = directives.some(d => d.startsWith('[Ally Chat') || d.startsWith('[Ally Flare'));
    const event = directives.length
      ? (hasAllySignal ? 'Allied chat/flare directive' : 'Player directive')
      : (reason ?? (interrupt ? 'Recent losses or threat' : (retryDue ? 'Retry after transient error' : 'Scheduled review')));
    const directiveClause = directives.length
      ? (hasAllySignal
        ? `\nAllied teammate chat / map flare / coaching directive (coordinate with your ally; still return ONLY the valid eight-field JSON object): ${directives.map(d => JSON.stringify(d)).join('; ')}`
        : `\nPlayer message / coaching directive (optional mid-game guidance; still return ONLY the valid eight-field JSON object): ${directives.map(d => JSON.stringify(d)).join('; ')}`)
      : '';
    const prompt = promptFor(o, plan) +
      `\n${event}. Town Center HP ${hp}. Own rejections since review: ${JSON.stringify(Object.fromEntries(refusals))}. ` +
      'The new order replaces the previous one. No points win at timeout.' +
      directiveClause;
    if (Buffer.byteLength(prompt, 'utf8') > MAX_OPENCODE_PROMPT_BYTES) {
      mind?.requeueDirectives(directives);
      throw new OpenCodeError('invalid-request', 'Grove prompt too large');
    }
    try { grant.claimRequest(); } catch (error) { mind?.requeueDirectives(directives); throw error; }
    lastReview = o.time;
    highWaterWorkers = workers;
    refusals.clear();
    const token = epoch;
    const startedAt = Date.now();
    const reviewId = mind?.onReviewStart({
      gameTime: o.time,
      event,
      ...(directives.length ? { directives } : {}),
    });
    let reasoningText: string | undefined;
    review = grant.client.generateText(prompt, {
      signal: grant.match.signal, model: grant.model, timeoutMs,
      onTransportStart(settlement) { transport = settlement; },
      onReasoning: mind ? (text) => { reasoningText = text; } : undefined,
    }).then(text => {
      if (token !== epoch) return;
      try { ready = frozen ? parseStrategy(JSON.parse(text)) : liveOrder(text); }
      catch { throw new OpenCodeError('malformed-reply', 'Invalid Grove strategic order'); }
      consecutiveTransientErrors = 0;
      pendingTransientRetry = false;
      retryNotBeforeGameTime = -Infinity;
      if (reviewId !== undefined) {
        const planRecord = ready as unknown as Record<string, unknown>;
        mind?.onReviewComplete({
          reviewId,
          gameTime: o.time,
          status: 'accepted',
          durationMs: Date.now() - startedAt,
          thinking: reasoningText,
          plan: planRecord,
          summary: formatPlanSummary(planRecord),
        });
      }
      onReview?.('accepted');
    }).catch(error => {
      if (token !== epoch) return;
      const err = error instanceof OpenCodeError ? error : new OpenCodeError('unknown', 'Grove review failed');
      if (!frozen && err.code === 'malformed-reply') {
        mind?.requeueDirectives(directives, reviewId);
        if (reviewId !== undefined) {
          mind?.onReviewComplete({
            reviewId,
            gameTime: o.time,
            status: 'rejected',
            durationMs: Date.now() - startedAt,
            thinking: reasoningText,
            errorCode: 'malformed-reply',
          });
        }
        onReview?.('rejected');
        return;
      }
      if (!frozen && !isTerminalLiveError(err.code)) {
        // Non-fatal transient LLM/transport error: keep local Grove routine alive
        // and automatically retry on a later tick with exponential backoff (#461).
        consecutiveTransientErrors++;
        const backoffSec = Math.min(60, 10 * (2 ** Math.min(3, consecutiveTransientErrors - 1)));
        pendingTransientRetry = true;
        retryNotBeforeGameTime = o.time + backoffSec;
        mind?.requeueDirectives(directives, reviewId);
        if (reviewId !== undefined) {
          mind?.onReviewComplete({
            reviewId,
            gameTime: o.time,
            status: 'failed',
            durationMs: Date.now() - startedAt,
            thinking: reasoningText,
            errorCode: err.code,
          });
        }
        onReview?.(err);
        return;
      }
      epoch++;
      failure = err;
      mind?.requeueDirectives(directives, reviewId);
      if (reviewId !== undefined) {
        mind?.onReviewComplete({
          reviewId,
          gameTime: o.time,
          status: 'failed',
          durationMs: Date.now() - startedAt,
          thinking: reasoningText,
          errorCode: failure.code,
        });
      }
      grant.end();
      onReview?.(failure);
    }).finally(() => { review = undefined; });
    return review;
  }

  function routine(o: PlayerObservation) {
    if (o.winner || o.draw || (o as GroveObservation).teamVictory) return [];
    return execute(o, plan ?? OPENING, lastReview).slice(0, MAX_LIVE_COMMANDS);
  }

  async function drain() {
    // Abort/timeout can settle generateText before the raw wire. On success
    // or a malformed reply the wire has already settled.
    await Promise.all([review, transport]);
  }
  function stop() {
    epoch++;
    ready = undefined;
    grant.end();
    return drain();
  }
  return { begin, adopt, routine, stop, drain };
}

/** Server-only. Pass these options directly to sharedMatchPlugin/LiveController. */
export async function groveLiveFactory(options: OpenCodeLiveOptions): Promise<LiveControllerOptions> {
  const { timeoutMs = 24_000, decisionIntervalMs = 100, onStatus, mind } = options;
  const player: PlayerId = options.seat ?? options.player ?? 2;
  if (!isSeat(player)) throw new OpenCodeError('invalid-request', 'Invalid live player seat');
  const open = await prepareOpenCodeLive({ ...options, player, seat: player });
  return {
    commandSeat: player,
    ...(options.validateCommand ? { validateCommand: options.validateCommand } : {}),
    timeoutMs, decisionIntervalMs, decisionIntervalTicks: 3 * TICKS_PER_SECOND, onStatus,
    onReset: () => { open.resetBudget(); },
    createStrategy(onReview) {
      const seat = createSeat(open(), timeoutMs, false, onReview, player, mind);
      return {
        backgroundReviews: true,
        decide(input) {
          seat.begin(input);
          return seat.routine(input.observation);
        },
        stop: seat.stop, drain: seat.drain,
      };
    },
  };
}

/** Headless preservation only. Never install a blocking review in the host. */
export async function groveLockstep(options: OpenCodeLiveOptions): Promise<Strategy> {
  const { timeoutMs = 24_000 } = options;
  const player: PlayerId = options.seat ?? options.player ?? 2;
  if (!isSeat(player)) throw new OpenCodeError('invalid-request', 'Invalid live player seat');
  const open = await prepareOpenCodeLive({ ...options, player, seat: player });
  const seat = createSeat(open(), timeoutMs, true, undefined, player);
  return {
    async decide(input) {
      await seat.begin(input);
      seat.adopt();
      return seat.routine(input.observation);
    },
    stop: seat.stop, drain: seat.drain,
  };
}
