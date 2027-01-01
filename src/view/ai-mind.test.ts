import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiMindDrawer, type AiMindTransport } from './ai-mind';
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
  querySelector(selector: string): StubElement | null {
    return this.all().slice(1).find(n => selector.startsWith('.')
      ? n.className.split(/\s+/).includes(selector.slice(1))
      : selector.startsWith('#') ? n.id === selector.slice(1)
      : n.tagName.toLowerCase() === selector.toLowerCase()) ?? null;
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
});
