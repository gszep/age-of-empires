import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOTKEY_GUIDE_SECTIONS, HotkeyGuideDialog } from './hotkey-guide';

class GuideNode extends EventTarget {
  tag: string;
  id = '';
  className = '';
  type = '';
  textContent = '';
  open = false;
  isConnected = true;
  dataset: Record<string, string> = {};
  attrs = new Map<string, string>();
  children: GuideNode[] = [];
  focus = vi.fn();

  constructor(tag: string) {
    super();
    this.tag = tag;
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === 'id') this.id = value;
  }

  append(...nodes: GuideNode[]): void {
    this.children.push(...nodes);
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
  }

  find(pred: (n: GuideNode) => boolean): GuideNode | undefined {
    for (const child of this.children) {
      if (pred(child)) return child;
      const nested = child.find(pred);
      if (nested) return nested;
    }
    return undefined;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AoE2:DE Quick Controls & Hotkeys Reference Modal (F1)', () => {
  it('organizes AoE2 controls into Selection & Groups, Commands, and Interface sections', () => {
    expect(HOTKEY_GUIDE_SECTIONS.map(s => s.title)).toEqual([
      'Selection & Groups',
      'Commands',
      'Interface',
    ]);
    const allText = HOTKEY_GUIDE_SECTIONS
      .flatMap(s => s.entries.map(e => `${e.keys} ${e.action}`))
      .join('\n');
    for (const expected of ['Ctrl + 1–9', 'Shift + 1–9', 'Double-Click', 'Attack-Move', 'Patrol', 'F1', 'F2', 'F3', 'F7', 'F10', 'F11', 'Space']) {
      expect(allText).toContain(expected);
    }
  });

  it('starts closed, toggles on F1, closes on Escape/F1/Close/backdrop, and restores focus', () => {
    const previousFocus = new GuideNode('button');
    const parent = new GuideNode('div');
    vi.stubGlobal('document', {
      activeElement: previousFocus,
      createElement: (tag: string) => new GuideNode(tag),
    });

    const sound = vi.fn();
    const guide = new HotkeyGuideDialog(parent as unknown as HTMLElement, sound);
    const dialog = guide.element as unknown as GuideNode;

    // Never auto-opens on construction / page load.
    expect(guide.open).toBe(false);

    // Toggle open -> showModal.
    expect(guide.toggle()).toBe(true);
    expect(guide.open).toBe(true);

    // Escape (`cancel` event) closes and restores focus.
    const cancel = new Event('cancel', { cancelable: true });
    dialog.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(guide.open).toBe(false);
    expect(previousFocus.focus).toHaveBeenCalledTimes(1);

    // Open again, press F1 inside dialog -> closes without leaking key.
    guide.show();
    expect(guide.open).toBe(true);
    const f1 = new Event('keydown', { cancelable: true }) as Event & { key: string; stopPropagation: () => void };
    f1.key = 'F1';
    const stop = vi.fn();
    f1.stopPropagation = stop;
    dialog.dispatchEvent(f1);
    expect(f1.defaultPrevented).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    expect(guide.open).toBe(false);

    // Open again, click Close button -> closes cleanly.
    guide.show();
    const closeBtn = dialog.find(n => 'hotkeyGuideClose' in n.dataset)!;
    closeBtn.dispatchEvent(new Event('click'));
    expect(guide.open).toBe(false);

    // Open again, click backdrop (event.target === dialog) -> closes cleanly.
    guide.show();
    const backdropClick = new Event('click');
    Object.defineProperty(backdropClick, 'target', { value: dialog });
    dialog.dispatchEvent(backdropClick);
    expect(guide.open).toBe(false);
    expect(sound).toHaveBeenCalledTimes(3);
  });
});
