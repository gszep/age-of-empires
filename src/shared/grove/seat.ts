import { OpenCodeError } from '../../headless/opencode-client';
import { MAX_OPENCODE_PROMPT_BYTES } from '../../headless/opencode-strategy';
import type { Strategy } from '../../headless/runner';
import type { PlayerObservation, StrategyInputMessage } from '../../protocol/types';
import { TICKS_PER_SECOND } from '../../sim/data';
import { MAX_LIVE_COMMANDS, type LiveControllerOptions, type ReviewResult } from '../live-controller';
import { prepareOpenCodeLive, type OpenCodeLiveOptions } from '../opencode-live';
import { createPolicy } from './executor';
import { opposition } from './opposition';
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

// All eight fields are scalars. Never pick a candidate from multiple objects,
// unwrap an array or nested envelope, or repair anything inside the order.
function liveOrder(text: string) {
  const match = /^[^{}[\]]*(\{[^{}[\]]*\})[^{}[\]]*$/.exec(text);
  if (!match) throw new Error('Expected one flat order');
  return parseStrategy(JSON.parse(match[1]));
}

function createSeat(grant: Grant, timeoutMs: number, frozen: boolean, onReview?: (result: ReviewResult) => void) {
  const execute = createPolicy(), promptFor = createPrompt(frozen);
  const refusals = new Map<string, number>();
  let previous = -1, previousHP = 0, threat = false, highWaterWorkers = 0;
  let lastReview = -Infinity, lastLoss = -Infinity;
  let plan: Plan | null = null, ready: Plan | undefined;
  let epoch = 0, failure: OpenCodeError | undefined;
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
    if (o.player !== 2 || o.civilization !== 'britons' || !Number.isFinite(o.time) || o.time <= previous) {
      throw new Error('Grove requires increasing observations for the Britons live seat');
    }
    previous = o.time;
    if (o.winner || o.draw) return;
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
    // A spent cap stops reviews, not the current local order. A new seat
    // still requires a fresh grant with budget; frozen runs remain strict.
    if (review || (!frozen && !grant.remaining) || (elapsed < 120 && !interrupt)) return;
    const event = reason ?? (interrupt ? 'Recent losses or threat' : 'Scheduled review');
    const prompt = promptFor(o, plan) +
      `\n${event}. Town Center HP ${hp}. Own rejections since review: ${JSON.stringify(Object.fromEntries(refusals))}. ` +
      'The new order replaces the previous one. No points win at timeout.';
    if (Buffer.byteLength(prompt, 'utf8') > MAX_OPENCODE_PROMPT_BYTES) {
      throw new OpenCodeError('invalid-request', 'Grove prompt too large');
    }
    grant.claimRequest();
    lastReview = o.time;
    highWaterWorkers = workers;
    refusals.clear();
    const token = epoch;
    review = grant.client.generateText(prompt, {
      signal: grant.match.signal, model: grant.model, timeoutMs,
      onTransportStart(settlement) { transport = settlement; },
    }).then(text => {
      if (token !== epoch) return;
      try { ready = frozen ? parseStrategy(JSON.parse(text)) : liveOrder(text); }
      catch { throw new OpenCodeError('malformed-reply', 'Invalid Grove strategic order'); }
      onReview?.('accepted');
    }).catch(error => {
      if (token !== epoch) return;
      if (!frozen && error instanceof OpenCodeError && error.code === 'malformed-reply') {
        onReview?.('rejected');
        return;
      }
      epoch++;
      failure = error instanceof OpenCodeError ? error : new OpenCodeError('unknown', 'Grove review failed');
      grant.end();
      onReview?.(failure);
    }).finally(() => { review = undefined; });
    return review;
  }

  function routine(o: PlayerObservation) {
    if (o.winner || o.draw) return [];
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
  const { timeoutMs = 24_000, decisionIntervalMs = 100, onStatus } = options;
  const open = await prepareOpenCodeLive(options);
  return {
    timeoutMs, decisionIntervalMs, decisionIntervalTicks: 3 * TICKS_PER_SECOND, onStatus,
    createStrategy(onReview) {
      const seat = createSeat(open(), timeoutMs, false, onReview);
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
  const open = await prepareOpenCodeLive(options);
  const seat = createSeat(open(), timeoutMs, true);
  return {
    async decide(input) {
      await seat.begin(input);
      seat.adopt();
      return seat.routine(input.observation);
    },
    stop: seat.stop, drain: seat.drain,
  };
}
