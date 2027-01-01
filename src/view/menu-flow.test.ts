import { afterEach, describe, expect, it, vi } from 'vitest';
import { StartScreen } from './start-screen';
import { SetupScreen } from './setup-screen';
import { Hud } from './hud';

class StubElement extends EventTarget {
  id = '';
  className = '';
  type = '';
  hidden = false;
  disabled = false;
  open = false;
  title = '';
  isConnected = true;
  offsetParent: object | null = {};
  private _text = '';
  private _innerHTML = '';
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  style = {
    props: {} as Record<string, string>,
    setProperty(k: string, v: string) { this.props[k] = v; },
  };
  children: StubElement[] = [];
  parentElement: StubElement | null = null;
  classList = {
    add: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.add(n);
      this.className = [...set].join(' ');
    },
    remove: (...names: string[]) => {
      const set = new Set(this.className.split(/\s+/).filter(Boolean));
      for (const n of names) set.delete(n);
      this.className = [...set].join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const has = this.classList.contains(name);
      const want = force ?? !has;
      if (want) this.classList.add(name); else this.classList.remove(name);
      return want;
    },
    contains: (name: string) => this.className.split(/\s+/).includes(name),
  };

  constructor(readonly tagName: string, private readonly doc: StubDocument) { super(); }

  get textContent(): string {
    return this.children.length ? this.children.map(c => c.textContent).join('') : this._text;
  }
  set textContent(v: string) {
    this._text = v;
    for (const c of this.children) c.parentElement = null;
    this.children = [];
  }
  value = '';
  name = '';
  get innerHTML(): string { return this._innerHTML; }
  set innerHTML(v: string) {
    this._innerHTML = v;
    // Populate minimal child hooks needed by SetupScreen constructor.
    if (v.includes('setup-actions')) {
      const playersPanel = new StubElement('div', this.doc);
      const slots = new StubElement('div', this.doc);
      slots.id = 'setup-slots';
      playersPanel.append(slots);
      const mapPanel = new StubElement('div', this.doc);
      const mapLabel = new StubElement('label', this.doc);
      mapLabel.dataset.mapLabel = 'mapType';
      const mapChoice = new StubElement('select', this.doc);
      mapChoice.id = 'map-choice';
      const regicide = new StubElement('input', this.doc);
      regicide.id = 'regicide-mode';
      const wonder = new StubElement('input', this.doc);
      wonder.id = 'wonder-victory';
      mapPanel.append(mapLabel, mapChoice, regicide, wonder);
      const actions = new StubElement('div', this.doc);
      actions.className = 'setup-actions';
      const close = new StubElement('button', this.doc);
      close.dataset.labClose = '';
      this.append(playersPanel, mapPanel, actions, close);
    }
  }
  append(...nodes: StubElement[]): void {
    for (const n of nodes) {
      n.parentElement = this;
      this.children.push(n);
    }
  }
  insertBefore(node: StubElement, ref: StubElement | null): StubElement {
    node.parentElement = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, node);
    else this.children.push(node);
    return node;
  }
  insertAdjacentElement(position: string, node: StubElement): StubElement | null {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    if (idx < 0) return null;
    node.parentElement = this.parentElement;
    this.parentElement.children.splice(position === 'afterend' ? idx + 1 : idx, 0, node);
    return node;
  }
  appendChild(node: StubElement): StubElement { this.append(node); return node; }
  remove(): void {
    this.isConnected = false;
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    this.parentElement = null;
  }
  setAttribute(k: string, v: string): void { this.attributes[k] = v; }
  getAttribute(k: string): string | null { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; }
  contains(node: unknown): boolean {
    return node === this || this.children.some(c => c.contains(node));
  }
  focus(): void { this.doc.activeElement = this; }
  blur(): void { if (this.doc.activeElement === this) this.doc.activeElement = this.doc.body; }
  showModal(): void { this.open = true; }
  close(): void { this.open = false; }

  private matchesSimple(sel: string): boolean {
    let rest = sel.trim();
    const notDisabled = rest.includes(':not(:disabled)');
    if (notDisabled) rest = rest.replace(':not(:disabled)', '');
    const notHidden = rest.includes(':not([hidden])');
    if (notHidden) rest = rest.replace(':not([hidden])', '');
    if (notDisabled && this.disabled) return false;
    if (notHidden && this.hidden) return false;
    if (!rest) return true;
    if (rest.startsWith('.')) return this.classList.contains(rest.slice(1));
    if (rest.startsWith('#')) return this.id === rest.slice(1);
    const attr = /^\[([a-z-]+)(?:="([^"]*)")?\]$/.exec(rest);
    if (attr) {
      const [, key, val] = attr;
      const actual = key.startsWith('data-')
        ? this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())]
        : this.getAttribute(key) ?? undefined;
      return val === undefined ? actual !== undefined : actual === val;
    }
    return this.tagName.toLowerCase() === rest.toLowerCase();
  }

  all(): StubElement[] { return [this, ...this.children.flatMap(c => c.all())]; }
  querySelector(selector: string): StubElement | null {
    return this.all().slice(1).find(n => n.matchesSimple(selector)) ?? null;
  }
  querySelectorAll(selector: string): StubElement[] {
    return this.all().slice(1).filter(n => n.matchesSimple(selector));
  }
}

class StubDocument {
  body: StubElement;
  activeElement: StubElement;
  constructor() {
    this.body = new StubElement('body', this);
    this.activeElement = this.body;
  }
  createElement(tag: string): StubElement {
    return new StubElement(tag, this);
  }
}

function setupDom() {
  const doc = new StubDocument();
  vi.stubGlobal('document', doc);
  vi.stubGlobal('innerWidth', 1920);
  vi.stubGlobal('innerHeight', 1080);
  vi.stubGlobal('addEventListener', vi.fn());
  vi.stubGlobal('removeEventListener', vi.fn());
  return doc;
}

afterEach(() => vi.unstubAllGlobals());

describe('StartScreen keyboard & live-match transitions (#349)', () => {
  it('handles Escape to return to a live match, and ignores Escape when no match is behind the screen', () => {
    const doc = setupDom();
    const onSinglePlayer = vi.fn();
    const onReturnToMatch = vi.fn();
    const onSound = vi.fn();
    const screen = new StartScreen(doc.body as unknown as HTMLElement, undefined, {
      onSinglePlayer, onReturnToMatch, onSound,
    });

    // Fresh start (no live match): Escape is a no-op.
    screen.open({ liveMatch: false });
    const escNoMatch = new Event('keydown', { cancelable: true }) as Event & { key?: string };
    escNoMatch.key = 'Escape';
    screen.element.dispatchEvent(escNoMatch);
    expect(onReturnToMatch).not.toHaveBeenCalled();

    // Quit Current Game / live match behind screen: Escape returns to match.
    screen.open({ liveMatch: true });
    const escLive = new Event('keydown', { cancelable: true }) as Event & { key?: string };
    escLive.key = 'Escape';
    screen.element.dispatchEvent(escLive);
    expect(onReturnToMatch).toHaveBeenCalledTimes(1);
    expect(onSound).toHaveBeenCalledWith('button_ui');
    expect(escLive.defaultPrevented).toBe(true);

    screen.destroy();
  });

  it('traps Tab focus across enabled start-screen entries', () => {
    const doc = setupDom();
    const screen = new StartScreen(doc.body as unknown as HTMLElement, undefined, {
      onSinglePlayer: vi.fn(), onReturnToMatch: vi.fn(), onSound: vi.fn(),
    });
    screen.open({ liveMatch: true });
    const sp = (screen.element as unknown as StubElement).querySelector('[data-start="single-player"]')!;
    const ret = (screen.element as unknown as StubElement).querySelector('[data-start="return"]')!;
    expect(doc.activeElement).toBe(sp);

    // Shift+Tab from first wraps to last enabled button (Return to Match).
    const shiftTab = new Event('keydown', { cancelable: true }) as Event & { key?: string; shiftKey?: boolean };
    shiftTab.key = 'Tab';
    shiftTab.shiftKey = true;
    screen.element.dispatchEvent(shiftTab);
    expect(doc.activeElement).toBe(ret);
    expect(shiftTab.defaultPrevented).toBe(true);

    // Tab from last wraps back to first (Single Player).
    const tab = new Event('keydown', { cancelable: true }) as Event & { key?: string; shiftKey?: boolean };
    tab.key = 'Tab';
    tab.shiftKey = false;
    screen.element.dispatchEvent(tab);
    expect(doc.activeElement).toBe(sp);
    expect(tab.defaultPrevented).toBe(true);

    screen.destroy();
  });
});

describe('SetupScreen focus restoration & F10/cancel handling (#349)', () => {
  it('restores previous focus on close and dismisses cleanly on F10', () => {
    const doc = setupDom();
    const trigger = doc.createElement('button');
    doc.body.append(trigger);
    trigger.focus();

    const sound = vi.fn();
    const setup = new SetupScreen(doc.body as unknown as HTMLElement, sound);
    setup.open();
    expect(setup.shown).toBe(true);
    expect(doc.activeElement).not.toBe(trigger);

    // F10 closes the dialog, plays UI sound, and restores focus to the trigger.
    const f10 = new Event('keydown', { cancelable: true }) as Event & { key?: string };
    f10.key = 'F10';
    setup.element.dispatchEvent(f10);
    expect(setup.shown).toBe(false);
    expect(sound).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(trigger);
    expect(f10.defaultPrevented).toBe(true);

    // Cancel event from a dismissed file picker does not close the dialog.
    setup.open();
    setup.pickerOpen = true;
    setup.element.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(setup.shown).toBe(true);
    expect(setup.pickerOpen).toBe(false);

    // Next cancel closes the dialog and restores focus.
    setup.element.dispatchEvent(new Event('cancel', { cancelable: true }));
    expect(setup.shown).toBe(false);
    expect(doc.activeElement).toBe(trigger);
  });
});

describe('Pause menu focus management & accessible disabled labels (#349)', () => {
  it('moves focus into #menu-dialog on open, restores focus on close, and sets aria-label on disabled Restart', () => {
    const doc = setupDom();
    const root = doc.createElement('div');
    const menuTrigger = doc.createElement('button');
    const menuDialog = doc.createElement('div');
    menuDialog.id = 'menu-dialog';
    menuDialog.className = 'dialog hidden';
    const restart = doc.createElement('button');
    restart.dataset.menu = 'restart';
    restart.textContent = 'Restart';
    const cancel = doc.createElement('button');
    cancel.dataset.menu = 'cancel';
    cancel.textContent = 'Cancel';
    menuDialog.append(restart, cancel);
    root.append(menuTrigger, menuDialog);
    doc.body.append(root);

    const fakeHud = Object.create(Hud.prototype) as Hud;
    const closeLab = vi.fn();
    Object.assign(fakeHud as unknown as Record<string, unknown>, {
      root,
      menuDialog,
      closeLab,
    });

    // Disabled Restart includes accessible policy aria-label matching Quit/pause entries.
    fakeHud.setRestartUnavailable('army matches deal fixed rosters');
    expect(restart.disabled).toBe(true);
    expect(restart.title).toContain('army matches deal fixed rosters');
    expect(restart.getAttribute('aria-label')).toContain('Restart:');
    expect(restart.getAttribute('aria-label')).toContain('army matches deal fixed rosters');

    // Opening pause menu moves focus to Cancel and closing restores focus to trigger + closes lab.
    menuTrigger.focus();
    fakeHud.toggleMenu(true);
    expect(fakeHud.menuOpen).toBe(true);
    expect(doc.activeElement).toBe(cancel);

    fakeHud.toggleMenu(false);
    expect(fakeHud.menuOpen).toBe(false);
    expect(closeLab).toHaveBeenCalledTimes(1);
    expect(doc.activeElement).toBe(menuTrigger);
  });
});
