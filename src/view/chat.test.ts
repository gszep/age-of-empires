import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CHAT_TEXT_MAX } from '../shared/chat';
import {
  CHAT_FEED_LINES, CHAT_LINE_LINGER_MS, CHAT_OPEN_LINES,
  ChatFeed, ChatOverlay, type ChatDraft, type ChatLine,
} from './chat';

describe('chat feed model (#318)', () => {
  it('accepts a routed line and shows it within its linger window', () => {
    const feed = new ChatFeed();
    const line = feed.append({ from: 2, audience: 'all', text: 'gg', at: 1_000 });
    expect(line).toMatchObject({ from: 2, audience: 'all', text: 'gg', at: 1_000 });
    expect(feed.visible(1_000)).toHaveLength(1);
    expect(feed.visible(1_000 + CHAT_LINE_LINGER_MS - 1)).toHaveLength(1);
    expect(feed.visible(1_000 + CHAT_LINE_LINGER_MS)).toHaveLength(0);
  });

  it('refuses unusable lines instead of half-showing them', () => {
    const feed = new ChatFeed();
    expect(feed.append({ from: 2, audience: 'all', text: '   ', at: 0 })).toBeUndefined();
    expect(feed.append({ from: 2, audience: 'all', text: 42 as unknown as string, at: 0 })).toBeUndefined();
    expect(feed.append({ from: 2, audience: 'spectators' as never, text: 'hi', at: 0 })).toBeUndefined();
    // The same sanitization as the relays: control characters never render.
    expect(feed.append({ from: 2, audience: 'all', text: 'a\u0000b', at: 0 })!.text).toBe('ab');
    expect(feed.visible(0)).toHaveLength(1);
  });

  it('assigns each line a fresh sequence and keeps only the retained tail', () => {
    const feed = new ChatFeed();
    for (let index = 0; index < CHAT_FEED_LINES + 5; index++) {
      feed.append({ from: 1, audience: 'all', text: `line ${index}`, at: index });
    }
    const visible = feed.visible(CHAT_FEED_LINES + 5);
    expect(visible).toHaveLength(CHAT_FEED_LINES);
    expect(visible[0].text).toBe('line 5'); // the oldest five fell out
    const sequences = visible.map(line => line.seq);
    expect([...new Set(sequences)]).toHaveLength(CHAT_FEED_LINES); // keys stay unique
  });

  it('shows recent history over the open input, even past its linger', () => {
    const feed = new ChatFeed();
    for (let index = 0; index < CHAT_OPEN_LINES + 4; index++) {
      feed.append({ from: 1, audience: 'all', text: `old ${index}`, at: index });
    }
    const wayLater = CHAT_OPEN_LINES + 4 + 10 * CHAT_LINE_LINGER_MS;
    expect(feed.visible(wayLater)).toHaveLength(0); // all expired on their own
    feed.openInput('team');
    const visible = feed.visible(wayLater);
    expect(visible).toHaveLength(CHAT_OPEN_LINES); // the retained tail, capped
    expect(visible[visible.length - 1].text).toBe(`old ${CHAT_OPEN_LINES + 3}`);
    feed.close();
    expect(feed.visible(wayLater)).toHaveLength(0); // closing drops the expired history again
  });

  it('composes for an audience and keeps a typed draft while switching', () => {
    const feed = new ChatFeed();
    feed.openInput('all');
    expect(feed.open).toBe(true);
    expect(feed.audience).toBe('all');
    expect(feed.draft).toBe('');
    feed.setDraft('attack at dawn');
    feed.openInput('team'); // switching audience mid-composition keeps the text
    expect(feed.audience).toBe('team');
    expect(feed.draft).toBe('attack at dawn');
    feed.close();
    expect(feed.open).toBe(false);
    expect(feed.draft).toBe(''); // a discarded draft does not come back
    feed.setDraft('survives?');
    expect(feed.draft).toBe(''); // setDraft is ignored while closed
  });

  it('caps the live draft by code points exactly like the wire', () => {
    const feed = new ChatFeed();
    feed.openInput('all');
    feed.setDraft(`${'q'.repeat(CHAT_TEXT_MAX + 5)} tail`);
    expect(feed.draft).toHaveLength(CHAT_TEXT_MAX);
    feed.setDraft('🏹'.repeat(CHAT_TEXT_MAX + 5));
    expect(feed.draft).toHaveLength(CHAT_TEXT_MAX * 2); // whole emoji kept
  });

  it('sends a valid draft once and closes; empty just closes', () => {
    const feed = new ChatFeed();
    expect(feed.send()).toBeUndefined(); // nothing composing
    feed.openInput('team');
    feed.setDraft('  rush the gold  ');
    const draft: ChatDraft | undefined = feed.send();
    expect(draft).toEqual({ audience: 'team', text: 'rush the gold' });
    expect(feed.open).toBe(false);
    expect(feed.send()).toBeUndefined(); // Enter again sends nothing
    feed.openInput('all');
    feed.setDraft('   ');
    expect(feed.send()).toBeUndefined(); // whitespace-only is a dismiss
    expect(feed.open).toBe(false);
  });

  it('sanitizes the draft on send, not only on arrival', () => {
    const feed = new ChatFeed();
    feed.openInput('all');
    feed.setDraft('line\nbreak and\u0000a null');
    expect(feed.send()!.text).toBe('linebreak anda null');
  });
});

/** Minimal DOM stub: enough node for the overlay, no Node fs or IO. */
class StubNode extends EventTarget {
  id = '';
  className = '';
  hidden = false;
  focused = false;
  value = '';
  maxLength = -1;
  autocomplete = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  children: StubNode[] = [];
  parent: StubNode | null = null;
  private text = '';
  constructor(readonly tag: string) { super(); }
  get textContent() { return this.text; }
  set textContent(value: string) { this.text = value; }
  get childElementCount() { return this.children.length; }
  get firstElementChild() { return this.children[0] ?? null; }
  setAttribute(name: string, value: string) { this.attributes[name] = value; }
  append(...nodes: StubNode[]) {
    for (const node of nodes) {
      // Real DOM semantics: appending an attached node moves it, not copies it.
      if (node.parent) node.remove();
      node.parent = this;
      this.children.push(node);
    }
  }
  remove() {
    const at = this.parent?.children.indexOf(this) ?? -1;
    if (at >= 0) this.parent!.children.splice(at, 1);
    this.parent = null;
  }
  focus() { this.focused = true; }
  blur() { this.focused = false; }
}

const keydown = (key: string, shift = false) => {
  const event = new Event('keydown') as Event & { key: string; shiftKey: boolean; stopped: boolean };
  event.key = key;
  event.shiftKey = shift;
  const stopped = vi.fn();
  const prevented = vi.fn();
  Object.defineProperty(event, 'stopPropagation', { value: stopped });
  Object.defineProperty(event, 'preventDefault', { value: prevented });
  return { event, stopped, prevented };
};

describe('chat overlay widget (#318)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('document', { createElement: (tag: string) => new StubNode(tag) });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function overlay(sent: ChatDraft[] = []) {
    const parent = new StubNode('div');
    let clock = 1_000; // the widget's injectable clock, advanced by hand
    const widget = new ChatOverlay(parent as unknown as HTMLElement, draft => sent.push(draft), () => clock);
    const list = parent.children.find(node => node.id === 'chat-feed') as StubNode;
    const entry = parent.children.find(node => node.id === 'chat-entry') as StubNode;
    const input = entry.children.find(node => node.id === 'chat-input') as StubNode;
    const label = entry.children.find(node => node.id === 'chat-audience') as StubNode;
    const advance = (ms: number) => { clock += ms; vi.advanceTimersByTime(ms); };
    return { parent, widget, list, entry, input, label, sent, advance, clock: () => clock };
  }

  it('renders routed lines with the sender\'s name and colour, never markup', () => {
    const { widget, list } = overlay();
    widget.presence = seat => ({ name: `Seat ${seat}`, color: '#668dff' });
    widget.show({ from: 2, audience: 'all', text: 'gl <img src=x onerror=alert(1)>' });
    const line = list.children[0] as StubNode;
    expect(line.className).toBe('chat-line');
    expect(line.dataset.audience).toBe('all');
    const [name, text] = line.children;
    expect(name.textContent).toBe('Seat 2:'); // textContent, so the payload is text
    expect(name.style.color).toBe('#668dff');
    expect(text.textContent).toContain('<img src=x onerror=alert(1)>');
    // A team line marks itself with the sender's colour as its left bar.
    widget.show({ from: 3, audience: 'team', text: 'push mid' });
    const teamLine = list.children[1] as StubNode;
    expect(teamLine.dataset.audience).toBe('team');
    expect(teamLine.style.borderLeftColor).toBe('#668dff');
  });

  it('opens the composition box for an audience and labels it', () => {
    const { widget, entry, label, input } = overlay();
    expect(entry.hidden).toBe(true);
    widget.open('all');
    expect(entry.hidden).toBe(false);
    expect(label.textContent).toBe('To everyone:');
    expect(input.focused).toBe(true);
    expect(input.maxLength).toBe(CHAT_TEXT_MAX);
    widget.open('team');
    expect(label.textContent).toBe('To allies:');
  });

  it('keeps the composition keys away from the game and sends on Enter', () => {
    const { widget, input, entry, sent } = overlay();
    widget.open('team');
    const typing = keydown('a');
    input.dispatchEvent(typing.event);
    expect(typing.stopped).toHaveBeenCalled(); // no hotkey while composing
    const inputEvent = new Event('input');
    input.value = 'hold the wood line';
    input.dispatchEvent(inputEvent);
    const enter = keydown('Enter');
    input.dispatchEvent(enter.event);
    expect(enter.stopped).toHaveBeenCalled();
    expect(enter.prevented).toHaveBeenCalled();
    expect(sent).toEqual([{ audience: 'team', text: 'hold the wood line' }]);
    expect(entry.hidden).toBe(true); // sending closes the box
  });

  it('Enter on an empty box just closes it; Escape discards the draft', () => {
    const { widget, input, sent } = overlay();
    widget.open('all');
    input.value = '  ';
    const inputEvent = new Event('input');
    input.dispatchEvent(inputEvent);
    const enter = keydown('Enter');
    input.dispatchEvent(enter.event);
    expect(sent).toEqual([]); // whitespace-only is a dismiss, not a send
    const escape = keydown('Escape');
    widget.open('all');
    input.value = 'typed then abandoned';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(escape.event);
    expect(escape.prevented).toHaveBeenCalled();
    expect(sent).toEqual([]);
    expect(widget.composing).toBe(false);
  });

  it('closes on blur, so a half-typed line never outlives its box', () => {
    const { widget, input } = overlay();
    widget.open('all');
    input.value = 'half typed';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new Event('blur'));
    expect(widget.composing).toBe(false);
    const fresh = keydown('Enter');
    input.dispatchEvent(fresh.event); // nothing composing: Enter sends nothing
    expect(fresh.stopped).toHaveBeenCalled();
  });

  it('removes an expired line when its timer fires', () => {
    const { widget, list, advance } = overlay();
    widget.show({ from: 1, audience: 'all', text: 'fleeting' });
    expect(list.children).toHaveLength(1);
    advance(CHAT_LINE_LINGER_MS + 5);
    expect(list.children).toHaveLength(0);
  });

  it('keeps history lines up while composing, then lets them expire after close', () => {
    const { widget, list, entry, clock, advance } = overlay();
    widget.show({ from: 1, audience: 'all', text: 'history', at: clock() - CHAT_LINE_LINGER_MS - 5 });
    expect(list.children).toHaveLength(0); // already expired on arrival: not shown
    widget.show({ from: 1, audience: 'all', text: 'fresh' });
    expect(list.children).toHaveLength(1);
    widget.open('all');
    advance(CHAT_LINE_LINGER_MS + 5);
    expect(list.children).toHaveLength(2); // composing pins the retained history back up
    expect((list.children[0] as StubNode).children[1].textContent).toBe('history'); // feed order, not render order
    expect((list.children[1] as StubNode).children[1].textContent).toBe('fresh');
    expect(entry.hidden).toBe(false);
    widget.close();
    advance(CHAT_LINE_LINGER_MS + 5);
    expect(list.children).toHaveLength(0);
    expect(entry.hidden).toBe(true);
  });
});

/** Compile-time companion: a ChatLine stays assignable to the wire shape. */
const line: ChatLine = { seq: 1, from: 1, audience: 'all', text: 'x', at: 0 };
void line;
