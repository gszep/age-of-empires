import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiMindDrawer,
  QUICK_COACHING_ACTIONS,
  formatSeatTabLabel,
  type AiMindTransport,
  type ExtendedLiveAiMindSnapshot,
} from './ai-mind';
import type { LiveAiMindSnapshot } from '../shared/live-mind';

class StubElement extends EventTarget {
  id = '';
  className = '';
  type = '';
  value = '';
  placeholder = '';
  autocomplete = '';
  maxLength = 0;
  hidden = false;
  disabled = false;
  scrollTop = 0;
  scrollHeight = 100;
  clientHeight = 100;
  blurred = false;
  private _text = '';
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  children: StubElement[] = [];
  parentElement: StubElement | null = null;

  constructor(readonly tagName: string) { super(); }

  get textContent(): string {
    return this.children.length ? this.children.map(c => c.textContent).join('') : this._text;
  }
  set textContent(v: string) {
    this._text = v;
    for (const c of this.children) c.parentElement = null;
    this.children = [];
  }
  append(...nodes: StubElement[]): void {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
    }
  }
  appendChild(node: StubElement): StubElement { this.append(node); return node; }
  remove(): void {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    this.parentElement = null;
  }
  setAttribute(k: string, v: string): void { this.attributes[k] = v; }
  getAttribute(k: string): string | null { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; }
  blur(): void { this.blurred = true; }
  all(): StubElement[] { return [this, ...this.children.flatMap(c => c.all())]; }
  querySelectorAll(selector: string): StubElement[] {
    return this.all().slice(1).filter(n => selector.startsWith('.')
      ? n.className.split(/\s+/).includes(selector.slice(1))
      : selector.startsWith('#') ? n.id === selector.slice(1)
      : n.tagName.toLowerCase() === selector.toLowerCase());
  }
  querySelector(selector: string): StubElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

function stubDom() {
  const root = new StubElement('div');
  vi.stubGlobal('document', { createElement: (tag: string) => new StubElement(tag) });
  vi.stubGlobal('window', {
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms) as unknown as number,
    clearTimeout: (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
  });
  return root;
}

function makeSnapshot(overrides: Partial<LiveAiMindSnapshot> = {}): LiveAiMindSnapshot {
  return {
    active: true,
    strategy: 'grove',
    providerID: 'openai',
    modelID: 'astra-live',
    phase: 'received',
    reviewInFlight: false,
    requestsUsed: 2,
    requestLimit: 64,
    reviewsAccepted: 2,
    reviewsRejected: 0,
    currentPlan: { stance: 'raid', development: 'pressure', formation: 'focus', workerCap: 26, wave: 6, scout: 'forward', investSmith: true, gatherStone: false },
    pendingDirectives: [],
    entries: [
      {
        id: 1,
        at: 1000,
        gameTime: 120,
        kind: 'review-result',
        event: 'Scheduled review',
        summary: 'stance=raid · dev=pressure',
        thinking: 'Enemy exposed on woodline; raid with archers.',
        durationMs: 1400,
      },
    ],
    failureReason: null,
    ...overrides,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('AiMindDrawer HUD component (#402)', () => {
  it('stays hidden until live AI is active and toggles expanded/collapsed state', async () => {
    vi.useFakeTimers();
    const root = stubDom();
    const transport: AiMindTransport = {
      fetchStatus: vi.fn(async () => makeSnapshot()),
      sendPrompt: vi.fn(async () => ({ ok: true })),
    };
    const sound = vi.fn();
    const drawer = new AiMindDrawer(root as unknown as HTMLElement, transport, sound);

    expect(drawer.element.hidden).toBe(true);
    expect(drawer.isActive).toBe(false);
    expect(drawer.isExpanded).toBe(false);

    drawer.setActive(true);
    await Promise.resolve();
    expect(drawer.element.hidden).toBe(false);
    expect(drawer.isActive).toBe(true);
    expect(transport.fetchStatus).toHaveBeenCalledTimes(1);

    // Unread badge appears while collapsed
    const badge = (drawer.element as unknown as StubElement).querySelector('.ai-mind-badge')!;
    expect(badge.hidden).toBe(false);
    expect(badge.textContent).toBe('1');

    // Expand via toggle button
    const toggle = (drawer.element as unknown as StubElement).querySelector('.ai-mind-toggle')!;
    toggle.dispatchEvent(new Event('click'));
    expect(drawer.isExpanded).toBe(true);
    expect(sound).toHaveBeenCalledTimes(1);
    expect(badge.hidden).toBe(true);

    // Plan strip and thinking text are rendered
    const plan = (drawer.element as unknown as StubElement).querySelector('.ai-mind-plan')!;
    expect(plan.hidden).toBe(false);
    expect(plan.textContent).toContain('Stance: raid');
    expect(plan.textContent).toContain('Smith');

    const thinking = (drawer.element as unknown as StubElement).querySelector('.ai-mind-thinking')!;
    expect(thinking.textContent).toContain('Enemy exposed on woodline');

    // Collapse via close button
    const close = (drawer.element as unknown as StubElement).querySelector('.ai-mind-close')!;
    close.dispatchEvent(new Event('click'));
    expect(drawer.isExpanded).toBe(false);

    drawer.destroy();
  });

  it('submits player prompts, refreshes status, handles errors, and isolates keyboard events', async () => {
    vi.useFakeTimers();
    const root = stubDom();
    let failNext = false;
    const snap = makeSnapshot();
    const transport: AiMindTransport = {
      fetchStatus: vi.fn(async () => snap),
      sendPrompt: vi.fn(async (text: string) => {
        if (failNext) return { ok: false, reason: 'Queue full' };
        snap.pendingDirectives.push({ id: 1, at: Date.now(), text, sender: 'Player 1' });
        return { ok: true };
      }),
    };
    const drawer = new AiMindDrawer(root as unknown as HTMLElement, transport);
    drawer.setActive(true);
    drawer.setExpanded(true);
    await Promise.resolve();

    const input = (drawer.element as unknown as StubElement).querySelector('.ai-mind-input')!;
    const feedback = (drawer.element as unknown as StubElement).querySelector('.ai-mind-feedback')!;
    const pending = (drawer.element as unknown as StubElement).querySelector('.ai-mind-pending')!;

    // Verify keydown propagation is stopped so game hotkeys don't fire while typing
    const keyEvent = new Event('keydown', { bubbles: true, cancelable: true }) as Event & { key?: string };
    keyEvent.key = 'h';
    const stopSpy = vi.spyOn(keyEvent, 'stopPropagation');
    input.dispatchEvent(keyEvent);
    expect(stopSpy).toHaveBeenCalled();

    // Escape blurs input cleanly
    const escEvent = new Event('keydown', { bubbles: true, cancelable: true }) as Event & { key?: string };
    escEvent.key = 'Escape';
    input.dispatchEvent(escEvent);
    expect(input.blurred).toBe(true);

    // Submit valid directive
    input.value = 'Boom to Imperial Age';
    expect(await drawer.submitPrompt()).toBe(true);
    expect(transport.sendPrompt).toHaveBeenCalledWith('Boom to Imperial Age');
    expect(input.value).toBe('');
    expect(feedback.textContent).toContain('Queued');
    expect(pending.hidden).toBe(false);
    expect(pending.textContent).toContain('Boom to Imperial Age');

    // Handle server rejection
    failNext = true;
    input.value = 'Another directive';
    expect(await drawer.submitPrompt()).toBe(false);
    expect(feedback.dataset.error).toBe('true');
    expect(feedback.textContent).toBe('Queue full');

    drawer.destroy();
  });

  it('renders multi-seat switcher tabs, routes per-seat fetch/prompts, and hides tabs for a single seat (#457)', async () => {
    vi.useFakeTimers();
    const root = stubDom();

    const seat3 = {
      ...makeSnapshot({
        strategy: 'custom',
        modelID: 'gemini-2.5-pro',
        entries: [{ id: 10, at: 1000, gameTime: 185, kind: 'review-result', event: 'Skill review', summary: 'Holding ridge with Longbowmen.' }],
      }),
      seat: 3 as const,
      civ: 'britons',
      ally: true,
      activeSkills: [
        { id: 'longbow-kite-ridge', name: 'longbow-kite-ridge', version: 2, author: 'llm' as const, invocations: 42, avgMs: 0.9, errors: 0, description: 'Focus-fire and kite cavalry from elevation.' },
        { id: 'eco-wood-balance', name: 'eco-wood-balance', version: 1, author: 'builtin' as const, invocations: 180, avgMs: 0.3, errors: 0 },
      ],
      skillEvents: [
        { gameTime: 140, action: 'author_skill' as const, skillId: 'longbow-kite-ridge', version: 1, summary: 'Authored initial ridge kiting skill (headless verified).' },
        { gameTime: 180, action: 'improve_skill' as const, skillId: 'longbow-kite-ridge', version: 2, summary: 'Upgraded kite retreat threshold against Kamayuks.' },
      ],
    };
    const seat4 = {
      ...makeSnapshot({
        strategy: 'grove',
        modelID: 'astra-live',
        entries: [{ id: 20, at: 1000, gameTime: 190, kind: 'review-result', event: 'Grove review', summary: 'Fast Castle boom.' }],
      }),
      seat: 4 as const,
      civ: 'britons',
    };
    const seat5 = {
      ...makeSnapshot({
        strategy: 'custom',
        modelID: 'claude-sonnet-4',
        entries: [{ id: 30, at: 1000, gameTime: 195, kind: 'review-result', event: 'Inca review', summary: 'Massing Eagles + Slingers on north flank.' }],
      }),
      seat: 5 as const,
      civ: 'inca',
      activeSkills: [
        { id: 'eagle-raider-pack', name: 'eagle-raider-pack', version: 3, author: 'llm' as const, invocations: 64, avgMs: 1.4, errors: 1 },
      ],
      skillEvents: [
        { gameTime: 165, action: 'verify_failed' as const, skillId: 'eagle-raider-pack', version: 2, summary: 'Sandbox timeout on path loop; reverted.' },
        { gameTime: 190, action: 'compose' as const, skillId: 'eagle-raider-pack', version: 3, summary: 'Composed Eagle raid + Slinger counter stack.' },
      ],
    };

    const multiSnapshot: ExtendedLiveAiMindSnapshot = {
      ...seat3,
      activeSeat: 3,
      seats: { 3: seat3, 4: seat4, 5: seat5 },
    };

    const transport: AiMindTransport = {
      fetchStatus: vi.fn(async () => multiSnapshot),
      sendPrompt: vi.fn(async () => ({ ok: true })),
    };

    const drawer = new AiMindDrawer(root as unknown as HTMLElement, transport);
    drawer.setActive(true);
    drawer.setExpanded(true);
    await Promise.resolve();

    expect(formatSeatTabLabel(3, seat3)).toBe('Seat 3 · Britons · Ally');
    expect(formatSeatTabLabel(4, seat4)).toBe('Seat 4 · Britons');
    expect(formatSeatTabLabel(5, seat5)).toBe('Seat 5 · Inca');

    const el = drawer.element as unknown as StubElement;
    const seatTabsStrip = el.querySelector('.ai-mind-seats')!;
    expect(seatTabsStrip.hidden).toBe(false);

    const tabs = el.querySelectorAll('.ai-mind-seat-tab');
    expect(tabs.map(t => t.textContent)).toEqual([
      'Seat 3 · Britons · Ally',
      'Seat 4 · Britons1',
      'Seat 5 · Inca1',
    ]);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(drawer.selectedSeatId).toBe(3);
    expect(el.querySelector('.ai-mind-feed')!.textContent).toContain('Holding ridge with Longbowmen');

    // Switch to Seat 5 (Inca)
    tabs[2].dispatchEvent(new Event('click'));
    await Promise.resolve();
    expect(drawer.selectedSeatId).toBe(5);
    expect(transport.fetchStatus).toHaveBeenCalledWith(5);
    expect(el.querySelector('.ai-mind-feed')!.textContent).toContain('Massing Eagles + Slingers');
    expect(el.querySelector('.ai-mind-skill-chips')!.textContent).toContain('eagle-raider-pack');
    expect(el.querySelector('.ai-mind-skill-chips')!.textContent).toContain('⚠ 1 err');

    // Prompt submits specifically to Seat 5
    const input = el.querySelector('.ai-mind-input')!;
    input.value = 'Focus enemy siege workshops';
    expect(await drawer.submitPrompt()).toBe(true);
    expect(transport.sendPrompt).toHaveBeenCalledWith('Focus enemy siege workshops', 5);

    // Collapsing back to a single-seat payload hides seat switcher tabs cleanly
    drawer.applySnapshot(makeSnapshot());
    expect(seatTabsStrip.hidden).toBe(true);
    expect(drawer.selectedSeatId).toBeUndefined();
    expect(el.querySelector('.ai-mind-skills')!.hidden).toBe(true);

    drawer.destroy();
  });

  it('displays active JS skill chips, collapsible skill evolution log, and one-click quick coaching buttons (#457)', async () => {
    vi.useFakeTimers();
    const root = stubDom();
    const snap: ExtendedLiveAiMindSnapshot = {
      ...makeSnapshot({ strategy: 'custom', modelID: 'gemini-2.5-pro' }),
      seat: 3 as const,
      civ: 'britons',
      ally: true,
      activeSkills: [
        { id: 'longbow-kite-ridge', name: 'longbow-kite-ridge', version: 2, author: 'llm', invocations: 38, avgMs: 0.8, errors: 0, description: 'Hold high ground and focus-fire melee.' },
        { id: 'villager-shelter', name: 'villager-shelter', version: 1, author: 'builtin', invocations: 112, avgMs: 0.2, errors: 0 },
        { id: 'siege-snipe', name: 'siege-snipe', version: 1, author: 'llm', invocations: 5, avgMs: 2.6, errors: 2 },
      ],
      skillEvents: [
        { gameTime: 95, action: 'compose', skillId: 'villager-shelter', version: 1, summary: 'Composed baseline garrison defense.' },
        { gameTime: 160, action: 'author_skill', skillId: 'longbow-kite-ridge', version: 1, summary: 'Authored ridge kiting micro script.' },
        { gameTime: 215, action: 'improve_skill', skillId: 'longbow-kite-ridge', version: 2, summary: 'Verified v2 against Mangonel volleys.' },
      ],
    };

    const transport: AiMindTransport = {
      fetchStatus: vi.fn(async () => snap),
      sendPrompt: vi.fn(async () => ({ ok: true })),
    };

    const drawer = new AiMindDrawer(root as unknown as HTMLElement, transport);
    drawer.setActive(true);
    drawer.setExpanded(true);
    await Promise.resolve();

    const el = drawer.element as unknown as StubElement;
    const skillsSection = el.querySelector('.ai-mind-skills')!;
    expect(skillsSection.hidden).toBe(false);

    const chips = el.querySelectorAll('.ai-mind-skill-chip');
    expect(chips).toHaveLength(3);
    expect(chips[0].dataset.author).toBe('llm');
    expect(chips[0].textContent).toContain('longbow-kite-ridge');
    expect(chips[0].textContent).toContain('v2');
    expect(chips[0].textContent).toContain('LLM-Authored');
    expect(chips[0].textContent).toContain('0.8ms');
    expect(chips[0].textContent).toContain('38×');
    expect(chips[0].textContent).toContain('0 err');

    expect(chips[1].dataset.author).toBe('builtin');
    expect(chips[1].textContent).toContain('Core');

    expect(chips[2].dataset.hasErrors).toBe('true');
    expect(chips[2].textContent).toContain('⚠ 2 err');

    // Skill Evolution Log renders newest-first and collapses/expands on toggle
    const evList = el.querySelector('.ai-mind-evolution-list')!;
    const evToggle = el.querySelector('.ai-mind-evolution-toggle')!;
    const evRows = el.querySelectorAll('.ai-mind-skill-event');
    expect(evList.hidden).toBe(false);
    expect(evRows).toHaveLength(3);
    expect(evRows[0].dataset.action).toBe('improve_skill');
    expect(evRows[0].textContent).toContain('Improved');
    expect(evRows[0].textContent).toContain('longbow-kite-ridge v2');
    expect(evRows[1].dataset.action).toBe('author_skill');
    expect(evRows[1].textContent).toContain('Authored');

    evToggle.dispatchEvent(new Event('click'));
    expect(drawer.isEvolutionExpanded).toBe(false);
    expect(evList.hidden).toBe(true);
    expect(evToggle.getAttribute('aria-expanded')).toBe('false');

    evToggle.dispatchEvent(new Event('click'));
    expect(drawer.isEvolutionExpanded).toBe(true);
    expect(evList.hidden).toBe(false);

    // One-click quick coaching buttons send cleanly through the coaching input
    const quickButtons = el.querySelectorAll('.ai-mind-quick-btn');
    expect(quickButtons.map(b => b.textContent)).toEqual([
      'Defend My Base',
      'Push Flare',
      'Send Wood',
      'Author Counter Skill',
    ]);
    quickButtons[3].dispatchEvent(new Event('click'));
    await Promise.resolve();
    expect(transport.sendPrompt).toHaveBeenCalledWith(QUICK_COACHING_ACTIONS[3].prompt);

    drawer.destroy();
  });
});
