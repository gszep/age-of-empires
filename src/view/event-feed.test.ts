import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGame } from '../sim/game';
import { FALLBACK_RULES } from '../sim/data';
import { playerFor } from '../sim/army-teams';
import {
  EVENT_FEED_MAX_ROWS,
  EVENT_FEED_TTL_MS,
  MatchEventFeedTracker,
  isInternalAutomaticTech,
  renderEventFeed,
} from './event-feed';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AoE2:DE match milestone event feed', () => {
  it('stays silent on tick-0 baseline and viewer switches without emitting historical toasts', () => {
    const state = createGame(42, FALLBACK_RULES);
    playerFor(state, 1).researched.push('loom');
    playerFor(state, 2).researched.push('loom');
    const feed = new MatchEventFeedTracker();

    // First poll establishes silent baseline.
    expect(feed.poll(state, 1, 1000)).toEqual([]);

    // Switching viewer to seat 2 resets baseline silently (no fake toasts).
    expect(feed.poll(state, 2, 1500)).toEqual([]);
  });

  it('emits public age-up, wonder, and defeat milestones while keeping research strictly own-player only', () => {
    const state = createGame(42, FALLBACK_RULES);
    const feed = new MatchEventFeedTracker();
    const names = { 1: 'Ysgramor', 2: 'Artemis' };

    // Baseline poll
    expect(feed.poll(state, 1, 1000, names)).toEqual([]);

    // Enemy researches loom -> MUST NOT leak into player 1's event feed!
    playerFor(state, 2).researched.push('loom');
    expect(feed.poll(state, 1, 1500, names)).toEqual([]);

    // Own player researches loom -> emitted.
    playerFor(state, 1).researched.push('loom');
    let entries = feed.poll(state, 1, 2000, names);
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe('research');
    expect(entries[0].text).toContain('Loom');

    // Enemy advances to Feudal Age -> public milestone emitted!
    playerFor(state, 2).age = 1;
    playerFor(state, 2).researched.push('feudal-age');
    entries = feed.poll(state, 1, 2500, names);
    expect(entries).toHaveLength(2);
    expect(entries[1].kind).toBe('age-up');
    expect(entries[1].text).toBe('Artemis advanced to the Feudal Age');

    // Enemy starts and completes a Wonder -> public milestones emitted!
    state.entities.push({
      id: 9001,
      kind: 'wonder',
      owner: 2,
      position: { x: 40, y: 40 },
      hp: 100,
      maxHp: 4800,
      radius: 2,
      buildProgress: 0.1,
      activity: 'idle',
      order: { kind: 'idle' },
    });
    entries = feed.poll(state, 1, 3000, names);
    expect(entries[entries.length - 1]).toMatchObject({
      kind: 'wonder',
      text: 'Artemis started constructing a Wonder',
    });

    const wonder = state.entities.find(e => e.id === 9001)!;
    delete wonder.buildProgress;
    entries = feed.poll(state, 1, 3500, names);
    expect(entries[entries.length - 1]).toMatchObject({
      kind: 'wonder',
      text: 'Artemis completed a Wonder!',
    });
  });

  it('caps visible rows at 4 and auto-fades entries after 5.5s', () => {
    const state = createGame(42, FALLBACK_RULES);
    const feed = new MatchEventFeedTracker();
    feed.poll(state, 1, 0);

    // Push 5 own research completions -> capped to latest 4.
    const techs = ['loom', 'wheelbarrow', 'fletching', 'forging', 'scale-mail-armor'];
    for (let i = 0; i < techs.length; i++) {
      playerFor(state, 1).researched.push(techs[i]);
      feed.poll(state, 1, 1000 + i * 100);
    }
    const afterFive = feed.visible(1500);
    expect(afterFive).toHaveLength(EVENT_FEED_MAX_ROWS);
    expect(afterFive[0].text).not.toContain('Loom');

    // After TTL (5.5s), all entries expire cleanly.
    expect(feed.visible(1500 + EVENT_FEED_TTL_MS)).toEqual([]);

    // Reset clears everything cleanly.
    feed.reset();
    expect(feed.visible(10000)).toEqual([]);
  });

  it('renders via pure DOM createElement/textContent with zero innerHTML', () => {
    const rows: { className: string; dataset: Record<string, string>; textContent: string }[] = [];
    vi.stubGlobal('document', {
      createElement: () => ({ className: '', dataset: {}, textContent: '' }),
    });
    const container = {
      hidden: true,
      replaceChildren: () => { rows.length = 0; },
      append: (el: { className: string; dataset: Record<string, string>; textContent: string }) => rows.push(el),
    } as unknown as HTMLElement;

    renderEventFeed(container, [
      { id: 1, kind: 'age-up', text: 'You advanced to the Feudal Age', createdAtMs: 0, expiresAtMs: 5500 },
    ]);
    expect(container.hidden).toBe(false);
    expect(rows).toHaveLength(1);
    expect(rows[0].className).toBe('event-feed-row event-feed-age-up');
    expect(rows[0].dataset.milestone).toBe('age-up');
    expect(rows[0].textContent).toBe('You advanced to the Feudal Age');

    renderEventFeed(container, []);
    expect(container.hidden).toBe(true);
    expect(rows).toHaveLength(0);
  });

  it('filters internal Automatic DAT technologies from Research complete toasts while keeping real technologies (#463)', () => {
    expect(isInternalAutomaticTech('automatic-138', 'Automatic 138', false, true)).toBe(true);
    expect(isInternalAutomaticTech('automatic--2', 'Automatic 2', false, true)).toBe(true);
    expect(isInternalAutomaticTech('dat-tech-425', 'Dat Tech 425', false, false)).toBe(true);
    expect(isInternalAutomaticTech('custom-auto', 'Automatic Bonus 7', true, false)).toBe(true);
    expect(isInternalAutomaticTech('loom', 'Loom', true, false)).toBe(false);
    expect(isInternalAutomaticTech('horse-collar', 'Horse Collar', true, true)).toBe(false);

    const state = createGame(463, FALLBACK_RULES);
    state.rules = {
      ...state.rules,
      civilizationBonuses: {
        treeEffectId: -1,
        teamEffectId: -1,
        nodes: {
          138: { key: 'automatic-138', automatic: true, requiredTechs: [], requiredTechCount: 0, effects: [] },
          999: { key: 'hidden-civ-grant', automatic: true, requiredTechs: [], requiredTechCount: 0, effects: [] },
        },
      },
    };
    const feed = new MatchEventFeedTracker();
    expect(feed.poll(state, 1, 1000)).toEqual([]);

    // Internal/automatic DAT bonus techs must NEVER surface as player research toasts.
    playerFor(state, 1).researched.push('automatic-138', 'automatic--2', 'dat-tech-138', 'hidden-civ-grant');
    expect(feed.poll(state, 1, 1500)).toEqual([]);

    // Real researched technologies still toast cleanly.
    playerFor(state, 1).researched.push('fletching');
    const entries = feed.poll(state, 1, 2000);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'research', text: 'Research complete: Fletching' });
  });
});
