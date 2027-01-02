import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { createServer } from 'vite';
import { DEFAULT_MAX_THINKING_CHARS, LiveAiMindStore, formatPlanSummary, type LiveAiReviewEntry } from './live-mind';
import { sharedMatchPlugin } from './server';
import { SHARED_CHECKPOINT_VERSION } from './protocol';
import { createGame } from '../sim/game';
import { observe, describeObservation } from '../sim/observe';
import { OpenCodeClient } from '../headless/opencode-client';
import { groveLiveFactory } from './grove/seat';
import { OPENING } from './grove/plan';
import { FALLBACK_RULES, TICKS_PER_SECOND } from '../sim/data';
import type { StrategyInputMessage } from '../protocol/types';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('LiveAiMindStore ring buffer & directive queue (#402)', () => {
  it('enforces ring buffer cap and supports ?since incremental filtering', () => {
    let t = 1000;
    const store = new LiveAiMindStore({ maxEntries: 3, now: () => ++t });
    for (let i = 1; i <= 5; i++) {
      const id = store.onReviewStart({ gameTime: i * 10, event: `Review ${i}` });
      store.onReviewComplete({ reviewId: id, gameTime: i * 10, status: 'accepted', durationMs: 250, summary: `Done ${i}` });
    }
    const all = store.snapshot({ phase: 'received', reviewsAccepted: 5 });
    expect(all.entries).toHaveLength(3);
    expect(all.entries.map(e => e.id)).toEqual([8, 9, 10]);

    const incremental = store.snapshot({ phase: 'received', reviewsAccepted: 5 }, 8);
    expect(incremental.entries.map(e => e.id)).toEqual([9, 10]);
  });

  it('validates, sanitizes, queues, and atomically consumes player directives', () => {
    const store = new LiveAiMindStore({ maxPendingDirectives: 2, maxDirectiveLength: 40 });
    expect(store.enqueueDirective('')).toMatchObject({ ok: false, code: 'invalid' });
    expect(store.enqueueDirective('   \u0007  ')).toMatchObject({ ok: false, code: 'invalid' });
    expect(store.enqueueDirective(123)).toMatchObject({ ok: false, code: 'invalid' });
    expect(store.enqueueDirective('a'.repeat(41))).toMatchObject({ ok: false, code: 'too-long' });

    const first = store.enqueueDirective('  Play aggressive\u0000 archers!  ', 'Player 1');
    expect(first).toMatchObject({ ok: true, pendingCount: 1 });
    expect(store.hasPendingDirectives()).toBe(true);

    const second = store.enqueueDirective('Hold until Castle Age');
    expect(second).toMatchObject({ ok: true, pendingCount: 2 });

    const overflow = store.enqueueDirective('One too many');
    expect(overflow).toMatchObject({ ok: false, code: 'queue-full' });

    const consumed = store.consumeDirectives();
    expect(consumed).toEqual(['Play aggressive archers!', 'Hold until Castle Age']);
    expect(store.hasPendingDirectives()).toBe(false);
    expect(store.consumeDirectives()).toEqual([]);
  });

  it('records accepted plan, truncates thinking, and clears pending prompts on match reset', () => {
    const store = new LiveAiMindStore({ maxThinkingChars: 80, strategy: 'grove', providerID: 'openai', modelID: 'astra' });
    store.enqueueDirective('Rush scouts');
    const reviewId = store.onReviewStart({ gameTime: 45, event: 'Player directive', directives: ['Rush scouts'] });
    expect(store.snapshot({ phase: 'requesting' }).reviewInFlight).toBe(true);

    store.onReviewComplete({
      reviewId,
      gameTime: 45,
      status: 'accepted',
      durationMs: 1234,
      thinking: 'x'.repeat(200),
      plan: { ...OPENING, stance: 'raid', development: 'pressure' },
    });

    const snap = store.snapshot({ phase: 'received', reviewsAccepted: 1 });
    expect(snap.reviewInFlight).toBe(false);
    expect(snap.currentPlan).toMatchObject({ stance: 'raid', development: 'pressure' });
    const resultEntry = snap.entries.find(e => e.kind === 'review-result')!;
    expect(resultEntry.thinking).toHaveLength(80);
    expect(resultEntry.thinking?.endsWith('…')).toBe(true);
    expect(resultEntry.summary).toBe(formatPlanSummary({ ...OPENING, stance: 'raid', development: 'pressure' }));

    store.enqueueDirective('Old match prompt');
    store.resetMatch();
    const afterReset = store.snapshot({ phase: 'idle' });
    expect(afterReset.pendingDirectives).toEqual([]);
    expect(afterReset.currentPlan).toBeNull();
  });
});

describe('Grove live seat prompt forwarding & reasoning capture (#402)', () => {
  it('triggers an early review for queued player directives and captures model reasoning', async () => {
    const prompts: string[] = [];
    let requestsUsed = 0;
    const model = { id: 'astra-live', providerID: 'openai' };
    const client = OpenCodeClient.withTransport({
      listModels: async () => ({ data: [{ id: model.id, providerID: model.providerID, name: 'Astra', type: 'chat', enabled: true }] }),
      generateText: async ({ prompt }) => {
        prompts.push(prompt);
        const order = prompts.length === 1
          ? { ...OPENING, stance: 'hold' }
          : { ...OPENING, stance: 'raid', development: 'pressure' };
        return {
          data: {
            text: JSON.stringify(order),
            reasoning: prompts.length === 1 ? 'Opening economy safely.' : 'Player asked for pressure; switching to raid.',
          },
        };
      },
    });
    const mind = new LiveAiMindStore({
      strategy: 'grove',
      providerID: model.providerID,
      modelID: model.id,
      requestLimit: 10,
      requestsUsed: () => requestsUsed,
    });
    const options = await groveLiveFactory({
      client,
      model,
      authorize: true,
      lifetimeRequestCap: 10,
      timeoutMs: 5000,
      onRequest: used => { requestsUsed = used; },
      mind,
    });
    const reviews: unknown[] = [];
    const strategy = options.createStrategy(r => reviews.push(r));
    const state = createGame(402, FALLBACK_RULES);

    const obsAt = (seconds: number): StrategyInputMessage => {
      state.tick = Math.round(seconds * TICKS_PER_SECOND);
      const observation = { ...observe(state, 2), civilization: 'britons' };
      return { type: 'observation', observation, text: describeObservation(observation), rejected: [] };
    };

    // Initial scheduled review at t=0
    strategy.decide(obsAt(0));
    await strategy.drain?.();
    expect(prompts).toHaveLength(1);
    expect(reviews).toEqual(['accepted']);
    expect(mind.snapshot({ phase: 'received' }).entries.some(e => e.thinking === 'Opening economy safely.')).toBe(true);

    // Queue a mid-game player directive and advance only 10s (well under 120s scheduled interval)
    mind.enqueueDirective('Switch to aggressive raiding now');
    strategy.decide(obsAt(10));
    await strategy.drain?.();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Player directive');
    expect(prompts[1]).toContain('Switch to aggressive raiding now');
    expect(mind.hasPendingDirectives()).toBe(false);

    const snap = mind.snapshot({ phase: 'received', reviewsAccepted: 2 });
    expect(snap.currentPlan).toMatchObject({ stance: 'raid', development: 'pressure' });
    const latestResult = [...snap.entries].reverse().find(e => e.kind === 'review-result')!;
    expect(latestResult.thinking).toBe('Player asked for pressure; switching to raid.');

    await strategy.stop?.();
  });
});

describe('sharedMatchPlugin /__match/ai/* HTTP endpoints (#402)', () => {
  async function startHost(withLive: boolean, liveMind = withLive) {
    mkdirSync('/tmp/opencode', { recursive: true });
    const root = mkdtempSync('/tmp/opencode/empires-ai-mind-');
    const checkpoint = resolve(root, 'match.json');
    const initial = createGame(402);
    const { rules, ...state } = initial;
    writeFileSync(checkpoint, JSON.stringify({
      version: SHARED_CHECKPOINT_VERSION,
      rulesHash: createHash('sha256').update(JSON.stringify(rules)).digest('hex'),
      state,
      settings: { paused: true, speed: 2, generation: 0 },
      humanTwo: !withLive,
      setup: { map: 'arabia', seed: 402 },
    }));
    const mind = withLive ? new LiveAiMindStore({ strategy: 'grove', providerID: 'openai', modelID: 'astra', requestLimit: 32 }) : undefined;
    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [sharedMatchPlugin(root, checkpoint, withLive ? {
        createStrategy: () => ({ decide: () => [] }),
        seat: { providerID: 'openai', modelID: 'astra', requestLimit: 32, requestsUsed: () => 1 },
        mind,
        liveMind,
      } : undefined)],
    });
    cleanups.push(async () => {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('Missing port');
    return { base: `http://127.0.0.1:${address.port}`, mind };
  }

  it('returns 404 on /__match/ai/* when no live AI is active', async () => {
    const { base } = await startHost(false);
    const statusRes = await fetch(`${base}/__match/ai/status`);
    expect(statusRes.status).toBe(404);
    const promptRes = await fetch(`${base}/__match/ai/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }),
    });
    expect(promptRes.status).toBe(404);
  });

  it('exposes status, queues prompts via POST, and enforces validation & method checks when live AI is active', async () => {
    const { base, mind } = await startHost(true);
    const statusRes = await fetch(`${base}/__match/ai/status`);
    expect(statusRes.status).toBe(200);
    const snap = await statusRes.json();
    expect(snap).toMatchObject({ active: true, strategy: 'grove', providerID: 'openai', modelID: 'astra', requestLimit: 32 });

    // Reject GET on prompt endpoint
    expect((await fetch(`${base}/__match/ai/prompt`)).status).toBe(405);

    // Reject empty directive
    const bad = await fetch(`${base}/__match/ai/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: '   ' }),
    });
    expect(bad.status).toBe(400);

    // Accept valid directive
    const ok = await fetch(`${base}/__match/ai/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Defend gold miners!', sender: 'Player 1' }),
    });
    expect(ok.status).toBe(200);
    const queued = await ok.json();
    expect(queued).toMatchObject({ ok: true, pendingCount: 1 });

    // Verify status reflects queued directive and log entry
    const updated = await (await fetch(`${base}/__match/ai/status`)).json();
    expect(updated.pendingDirectives).toHaveLength(1);
    expect(updated.pendingDirectives[0].text).toBe('Defend gold miners!');
    expect(updated.entries.some((e: { kind: string; summary?: string }) => e.kind === 'directive-queued' && e.summary === 'Defend gold miners!')).toBe(true);
    expect(mind!.hasPendingDirectives()).toBe(true);
  });

  it('stays 404 unless the host explicitly opts in, even with a live seat', async () => {
    const { base } = await startHost(true, false);
    expect((await fetch(`${base}/__match/ai/status`)).status).toBe(404);
    const res = await fetch(`${base}/__match/ai/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hi' }),
    });
    expect(res.status).toBe(404);
    const config = await (await fetch(`${base}/__match/config`)).json();
    expect(config.liveSeat.mind).toBe(false);
  });

  it('refuses non-JSON and cross-origin prompts, accepts same-origin JSON', async () => {
    const { base, mind } = await startHost(true);
    const config = await (await fetch(`${base}/__match/config`)).json();
    expect(config.liveSeat.mind).toBe(true);
    const text = await fetch(`${base}/__match/ai/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ text: 'hi' }),
    });
    expect(text.status).toBe(415);
    const cross = await fetch(`${base}/__match/ai/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(cross.status).toBe(403);
    const same = await fetch(`${base}/__match/ai/prompt`, {
      method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8', Origin: base },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(same.status).toBe(200);
    expect(mind!.snapshot({ phase: 'idle' }).pendingDirectives).toHaveLength(1);
  });
});

describe('LiveAiMindStore failure handling (#402)', () => {
  it('re-queues drained directives at the front and reports any that no longer fit', () => {
    const store = new LiveAiMindStore({ maxPendingDirectives: 2 });
    store.enqueueDirective('first');
    const id = store.onReviewStart({ event: 'Player directive', directives: store.consumeDirectives() });
    store.enqueueDirective('newer');
    store.requeueDirectives(['first', 'second'], id);
    const snap = store.snapshot({ phase: 'idle' });
    expect(snap.pendingDirectives.map(d => d.text)).toEqual(['first', 'newer']);
    expect(snap.entries.some(e => e.kind === 'directive-requeued')).toBe(true);
    expect(snap.entries.some(e => e.kind === 'directive-lost')).toBe(true);
  });

  it('ignores reviews and re-queues from before a match reset', () => {
    const store = new LiveAiMindStore();
    store.enqueueDirective('stale');
    const directives = store.consumeDirectives();
    const id = store.onReviewStart({ event: 'Player directive', directives });
    store.resetMatch();
    store.onReviewComplete({ reviewId: id, status: 'accepted', durationMs: 5, plan: { stance: 'attack' }, summary: 'old' });
    store.requeueDirectives(directives, id);
    const snap = store.snapshot({ phase: 'idle' });
    expect(snap.currentPlan).toBeNull();
    expect(snap.pendingDirectives).toHaveLength(0);
    expect(snap.entries.some(e => e.summary === 'old')).toBe(false);
    // A review started after the reset still completes normally.
    const fresh = store.onReviewStart({ event: 'Scheduled review' });
    store.onReviewComplete({ reviewId: fresh, status: 'accepted', durationMs: 5, plan: { stance: 'defend' } });
    expect(store.snapshot({ phase: 'idle' }).currentPlan).toEqual({ stance: 'defend' });
  });
});

describe('multi-seat LiveAiMindStore, skill telemetry & /api/live-mind endpoints (#457)', () => {
  it('tracks skill telemetry and exposes per-seat /api/live-mind?seat=N and multi-seat summary map', async () => {
    mkdirSync('/tmp/opencode', { recursive: true });
    const root = mkdtempSync('/tmp/opencode/empires-ai-mind-multi-');
    const checkpoint = resolve(root, 'match.json');

    const mind3 = new LiveAiMindStore({ seat: 3, strategy: 'skills', providerID: 'openai', modelID: 'gpt-5', requestLimit: 24 });
    const mind5 = new LiveAiMindStore({ seat: 5, strategy: 'grove', providerID: 'anthropic', modelID: 'claude-4', requestLimit: 24 });
    mind3.updateSkills({
      activeSkills: [{ id: 'escort_flare', name: 'Escort Flare', version: 2, author: 'llm', invocations: 9, avgMs: 0.7, errors: 0 }],
      skillLibraryCount: 11,
      lastSkillEvent: 'Improved escort_flare to v2',
      skillEvent: { gameTime: 185, action: 'improve_skill', skillId: 'escort_flare', version: 2, summary: 'Improved escort_flare to v2' },
    });

    const server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { host: '127.0.0.1', port: 0 },
      plugins: [sharedMatchPlugin(root, checkpoint, {
        createStrategy: () => ({ decide: () => [] }),
        seats: {
          3: {
            createStrategy: () => ({ decide: () => [] }),
            seat: { providerID: 'openai', modelID: 'gpt-5', strategy: 'skills', requestLimit: 24, requestsUsed: () => 2 },
            mind: mind3,
            liveMind: true,
          },
          5: {
            createStrategy: () => ({ decide: () => [] }),
            seat: { providerID: 'anthropic', modelID: 'claude-4', strategy: 'grove', requestLimit: 24, requestsUsed: () => 1 },
            mind: mind5,
            liveMind: true,
          },
        },
      })],
    });
    cleanups.push(async () => {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    });
    await server.listen();
    const address = server.httpServer!.address();
    if (!address || typeof address === 'string') throw new Error('Missing port');
    const base = `http://127.0.0.1:${address.port}`;

    // Config exposes additive strategy + activeSkills on liveSeats without breaking schema.
    const cfg = await (await fetch(`${base}/__match/config`)).json();
    expect(cfg.liveSeats[3]).toMatchObject({
      mind: true,
      providerID: 'openai',
      modelID: 'gpt-5',
      strategy: 'skills',
      activeSkills: ['Escort Flare'],
    });
    expect(cfg.liveSeats[5]).toMatchObject({
      mind: true,
      providerID: 'anthropic',
      modelID: 'claude-4',
      strategy: 'grove',
    });

    // Default GET /api/live-mind returns first active seat (3) plus multi-seat `seats` summary map.
    const summary = await (await fetch(`${base}/api/live-mind`)).json();
    expect(summary).toMatchObject({
      active: true,
      seat: 3,
      strategy: 'skills',
      skillLibraryCount: 11,
      lastSkillEvent: 'Improved escort_flare to v2',
    });
    expect(summary.activeSkills).toEqual([
      { id: 'escort_flare', name: 'Escort Flare', version: 2, author: 'llm', invocations: 9, avgMs: 0.7, errors: 0 },
    ]);
    expect(Object.keys(summary.seats).sort()).toEqual(['3', '5']);
    expect(summary.seats['5']).toMatchObject({ seat: 5, strategy: 'grove', modelID: 'claude-4' });

    // Per-seat queries work on both /api/live-mind?seat=N and /__match/ai/status?seat=N; absent seat returns 404.
    const seat5 = await (await fetch(`${base}/api/live-mind?seat=5`)).json();
    expect(seat5).toMatchObject({ active: true, seat: 5, modelID: 'claude-4', strategy: 'grove' });
    expect(seat5.seats).toBeUndefined();
    const seat3Alt = await (await fetch(`${base}/__match/ai/status?seat=3`)).json();
    expect(seat3Alt).toMatchObject({ active: true, seat: 3, modelID: 'gpt-5', skillLibraryCount: 11 });
    expect((await fetch(`${base}/api/live-mind?seat=4`)).status).toBe(404);

    // Targeted POST prompt routes strictly to the named seat.
    const postRes = await fetch(`${base}/__match/ai/prompt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ seat: 5, text: 'Boom on Inca Settlements' }),
    });
    expect(postRes.status).toBe(200);
    expect(mind5.hasPendingDirectives()).toBe(true);
    expect(mind3.hasPendingDirectives()).toBe(false);
    expect(mind5.consumeDirectives()).toEqual(['Boom on Inca Settlements']);
  });
});

describe('LiveAiMindStore onEntry listener, 16k thinking cap & discarded status (#462)', () => {
  it('defaults thinking cap to 16000 chars and streams every entry to onEntry listeners with skillEvents', () => {
    expect(DEFAULT_MAX_THINKING_CHARS).toBe(16000);
    const seen: LiveAiReviewEntry[] = [];
    const seenViaMethod: LiveAiReviewEntry[] = [];
    let t = 5000;
    const store = new LiveAiMindStore({
      seat: 3,
      strategy: 'skills',
      now: () => (t += 100),
      onEntry: entry => seen.push(entry),
    });
    const unsub = store.onEntry(entry => seenViaMethod.push(entry));
    // A throwing listener must never break recording or sibling listeners.
    store.onEntry(() => { throw new Error('observer boom'); });

    const longThinking = 'T'.repeat(12000);
    const reviewId = store.onReviewStart({ tick: 200, gameTime: 10, event: 'Scheduled review' });
    store.updateSkills({
      skillEvent: { gameTime: 10, action: 'compose', summary: 'Selected eco_vils + archers' },
    });
    store.onReviewComplete({
      reviewId,
      tick: 210,
      gameTime: 10.5,
      status: 'accepted',
      durationMs: 320,
      prompt: 'Full prompt text',
      thinking: longThinking,
      rawReply: '{"action":"compose"}',
      summary: 'Composed eco + archers',
    });

    expect(seen).toHaveLength(2);
    expect(seenViaMethod).toHaveLength(2);
    expect(seen[1]).toMatchObject({
      kind: 'review-result',
      prompt: 'Full prompt text',
      thinking: longThinking,
      rawReply: '{"action":"compose"}',
      summary: 'Composed eco + archers',
      skillEvents: [{ gameTime: 10, action: 'compose', summary: 'Selected eco_vils + archers' }],
    });
    expect(store.recentReviewSummaries()).toEqual(['Composed eco + archers']);

    // Discarded reply-invalid records cleanly in AI Mind without duplicating recent review-rejected entries.
    unsub();
    store.recordControllerStatus({ phase: 'discarded', reason: 'reply-invalid' });
    expect(seen).toHaveLength(3);
    expect(seenViaMethod).toHaveLength(2); // unsubscribed
    expect(seen[2]).toMatchObject({ kind: 'review-rejected', status: 'rejected', errorCode: 'reply-invalid' });
    // Calling again immediately deduplicates against the just-logged review-rejected entry.
    store.recordControllerStatus({ phase: 'discarded', reason: 'reply-invalid' });
    expect(seen).toHaveLength(3);
  });
});
