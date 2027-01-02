/**
 * Pure-DOM AoE2:DE Quick Controls & Hotkeys Reference Modal (`F1`).
 * Never auto-opens on page load; toggles on `F1`, closes cleanly on `Escape`,
 * `F1`, Close button, or backdrop click, and restores focus.
 *
 * 100% presentation-only; zero `innerHTML`, zero simulation/replay impact.
 */

export interface HotkeyEntry {
  keys: string;
  action: string;
}

export interface HotkeySection {
  title: string;
  entries: readonly HotkeyEntry[];
}

export const HOTKEY_GUIDE_SECTIONS: readonly HotkeySection[] = [
  {
    title: 'Selection & Groups',
    entries: [
      { keys: 'Ctrl + 1–9', action: 'Assign selection to control group' },
      { keys: 'Shift + 1–9', action: 'Append selection to control group' },
      { keys: '1–9 (×2)', action: 'Recall control group (double-tap centers camera)' },
      { keys: 'Double-Click', action: 'Select all on-screen units of same type' },
      { keys: '.', action: 'Cycle Idle Villager' },
      { keys: ',', action: 'Cycle Idle Military unit' },
      { keys: 'H', action: 'Cycle Town Center' },
      { keys: 'Ctrl + Shift + Key', action: 'Select all production buildings of type' },
    ],
  },
  {
    title: 'Commands',
    entries: [
      { keys: 'A', action: 'Attack-Move (engage enemies along path)' },
      { keys: 'Q', action: 'Patrol (Shift+Click to chain waypoints)' },
      { keys: 'Shift + Click', action: 'Chain buildings, batch-train ×5, or queue waypoints' },
      { keys: 'Right-Click / Esc', action: 'Cancel armed placement or command mode' },
      { keys: 'Del', action: 'Delete selected unit/building (safe confirm for key buildings)' },
    ],
  },
  {
    title: 'Interface',
    entries: [
      { keys: 'F1', action: 'Toggle Controls & Hotkeys guide' },
      { keys: 'F2', action: 'Toggle Technology Tree' },
      { keys: 'F3', action: 'Pause / Resume match' },
      { keys: 'F7', action: 'Diplomacy & Allied Resource Tribute' },
      { keys: 'F10', action: 'In-Game Menu (Restart, Resign, Save Replay)' },
      { keys: 'F11', action: 'Toggle Match Clock, Speed & FPS HUD (Shift+F11: FPS only)' },
      { keys: '+ / -', action: 'Increase / decrease game speed' },
      { keys: 'Alt + N / C / R / M', action: 'Minimap Normal / Combat / Economic / Cycle' },
      { keys: 'Space', action: 'Jump camera to last under-attack alert' },
    ],
  },
];

export class HotkeyGuideDialog {
  readonly element: HTMLDialogElement;
  private previousFocus?: HTMLElement;

  constructor(parent: HTMLElement, private sound: () => void = () => {}) {
    const dialog = document.createElement('dialog');
    this.element = dialog;
    dialog.id = 'hotkey-guide-dialog';
    dialog.setAttribute('aria-labelledby', 'hotkey-guide-title');

    const header = document.createElement('header');
    header.className = 'hotkey-guide-header';

    const title = document.createElement('h2');
    title.id = 'hotkey-guide-title';
    title.textContent = 'Controls & Hotkeys';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'hotkey-guide-close';
    closeBtn.dataset.hotkeyGuideClose = '';
    closeBtn.setAttribute('aria-label', 'Close Controls & Hotkeys');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
      this.sound();
      this.close();
    });
    header.append(title, closeBtn);

    const grid = document.createElement('div');
    grid.className = 'hotkey-guide-grid';
    for (const section of HOTKEY_GUIDE_SECTIONS) {
      const card = document.createElement('section');
      card.className = 'hotkey-guide-section';

      const heading = document.createElement('h3');
      heading.className = 'hotkey-guide-heading';
      heading.textContent = section.title;
      card.append(heading);

      const list = document.createElement('dl');
      list.className = 'hotkey-guide-list';
      for (const entry of section.entries) {
        const row = document.createElement('div');
        row.className = 'hotkey-guide-row';

        const dt = document.createElement('dt');
        const kbd = document.createElement('kbd');
        kbd.className = 'hotkey-guide-key';
        kbd.textContent = entry.keys;
        dt.append(kbd);

        const dd = document.createElement('dd');
        dd.className = 'hotkey-guide-action';
        dd.textContent = entry.action;

        row.append(dt, dd);
        list.append(row);
      }
      card.append(list);
      grid.append(card);
    }

    const footer = document.createElement('footer');
    footer.className = 'hotkey-guide-footer';
    footer.textContent = 'Press F1 or Escape to close';

    dialog.append(header, grid, footer);

    // Close cleanly on Escape (`cancel`), `F1`, or backdrop click.
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      this.close();
    });
    dialog.addEventListener('keydown', event => {
      if (!dialog.open) return;
      event.stopPropagation();
      if (event.key === 'F1') {
        event.preventDefault();
        this.sound();
        this.close();
      }
    });
    dialog.addEventListener('click', event => {
      if (event.target === dialog) {
        this.sound();
        this.close();
      }
    });

    parent.append(dialog);
  }

  get open(): boolean {
    return this.element.open;
  }

  show(): void {
    if (this.open) return;
    this.previousFocus = typeof document !== 'undefined'
      ? (document.activeElement as HTMLElement | null) ?? undefined
      : undefined;
    this.element.showModal();
  }

  toggle(): boolean {
    if (this.open) {
      this.close();
      return false;
    }
    this.show();
    return true;
  }

  close(): void {
    if (!this.open) return;
    this.element.close();
    if (this.previousFocus?.isConnected) this.previousFocus.focus();
  }
}
