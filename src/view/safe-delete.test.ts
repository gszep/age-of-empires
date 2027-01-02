import { afterEach, describe, expect, it, vi } from 'vitest';
import { FALLBACK_RULES } from '../sim/data';
import { applyCommand, createGame } from '../sim/game';
import type { BuildingKind, Entity, GameState, PlayerId } from '../sim/types';
import { placeCommands } from './command-grid';
import { matchEnabledCommandHotkey } from './command-help';
import { Hud } from './hud';
import {
  REPAIR_ARMED_NOTICE,
  SAFE_DELETE_WINDOW_MS,
  SafeDeleteGuard,
  buildDeleteCommandButton,
  buildRepairCommandButtons,
  isCriticalCompletedBuilding,
} from './safe-delete';

/** Pure DOM element stub with zero innerHTML and zero external runtime dependencies. */
class GuardDomStub extends EventTarget {
  id = '';
  className = '';
  innerHTML = '';
  private _text = '';
  title = '';
  type = '';
  disabled = false;
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  children: GuardDomStub[] = [];
  parentElement: GuardDomStub | null = null;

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

  constructor(readonly tagName: string) { super(); }

  get textContent(): string {
    return this.children.length ? this.children.map(c => c.textContent).join('') : this._text;
  }

  set textContent(value: string) {
    this._text = value;
    for (const child of this.children) child.parentElement = null;
    this.children = [];
  }

  get childElementCount(): number { return this.children.length; }

  append(...nodes: GuardDomStub[]): void {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
  }

  appendChild(node: GuardDomStub): GuardDomStub {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes: GuardDomStub[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parentElement) return;
    this.parentElement.children = this.parentElement.children.filter(c => c !== this);
    this.parentElement = null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name === 'title') this.title = value;
  }

  getAttribute(name: string): string | null {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
    if (name === 'title') this.title = '';
  }

  matches(selector: string): boolean {
    if (selector.startsWith('.')) return this.classList.contains(selector.slice(1));
    if (selector.startsWith('#')) return this.id === selector.slice(1);
    const attr = selector.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attr) {
      const [, key, val] = attr;
      const actual = key.startsWith('data-')
        ? this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())]
        : this.getAttribute(key) ?? undefined;
      return val === undefined ? actual !== undefined : actual === val;
    }
    return this.tagName.toLowerCase() === selector.toLowerCase();
  }

  all(): GuardDomStub[] {
    return [this, ...this.children.flatMap(c => c.all())];
  }

  querySelector(selector: string): GuardDomStub | null {
    return this.all().slice(1).find(n => n.matches(selector)) ?? null;
  }
}

function makeBuilding(
  state: GameState,
  kind: BuildingKind,
  owner: PlayerId = 1,
  buildProgress?: number,
): Entity {
  const rule = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x: 25, y: 25 },
    hp: rule.hp,
    maxHp: rule.hp,
    radius: rule.radius,
    activity: 'idle',
    order: { kind: 'idle' },
    ...(buildProgress !== undefined ? { buildProgress } : {}),
  };
  state.entities.push(entity);
  return entity;
}

function mountGridHud() {
  vi.stubGlobal('document', { createElement: (tag: string) => new GuardDomStub(tag) });
  const root = new GuardDomStub('div');
  root.id = 'hud';
  const commandGrid = new GuardDomStub('div');
  commandGrid.id = 'command-grid';
  root.append(commandGrid);
  const hud = Object.create(Hud.prototype) as Hud;
  Object.assign(hud as unknown as Record<string, unknown>, {
    root,
    ui: undefined,
    commandGrid,
    buttons: new Map<string, GuardDomStub>(),
    lastCommandSignature: '',
    lastCommandLayout: '',
    commandTooltip: {
      activeCommandId: undefined,
      showFor: () => {},
      hide: () => {},
      sync: () => {},
    },
  });
  return { hud, commandGrid };
}

afterEach(() => vi.unstubAllGlobals());

describe('SafeDeleteGuard for completed Town Center, Castle, and Wonder', () => {
  it('requires a second press within 2.5s on completed TC/Castle/Wonder, re-arms after expiry, and supports Shift+Delete immediate bypass', () => {
    const state = createGame(138, structuredClone(FALLBACK_RULES));
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const castle = makeBuilding(state, 'castle', 1);
    const wonder = makeBuilding(state, 'wonder', 1);
    const guard = new SafeDeleteGuard();

    for (const [building, expectedName] of [
      [tc, 'Town Center'],
      [castle, 'Castle'],
      [wonder, 'Wonder'],
    ] as const) {
      expect(isCriticalCompletedBuilding(building)).toBe(true);

      // 1st press at t = 1000ms -> arms guard for 2.5s and emits exact HUD warning without deleting.
      const first = guard.evaluate([building], 1, { nowMs: 1000 });
      expect(first).toEqual({
        action: 'arm',
        entityIds: [building.id],
        criticalIds: [building.id],
        warning: `Press Delete again to confirm deleting ${expectedName} (or Shift+Delete)`,
        expiresAt: 1000 + SAFE_DELETE_WINDOW_MS,
      });
      expect(guard.isArmedFor([building], 1, 2000)).toBe(true);
      expect(guard.isArmedFor([building], 1, 1000 + SAFE_DELETE_WINDOW_MS + 1)).toBe(false);

      // Expired 2nd press at t = 3501ms (> 2.5s) -> re-arms instead of deleting!
      const expired = guard.evaluate([building], 1, { nowMs: 1000 + SAFE_DELETE_WINDOW_MS + 1 });
      expect(expired.action).toBe('arm');

      // Timely 2nd press within 2.5s -> confirms and executes delete!
      const second = guard.evaluate([building], 1, { nowMs: 1000 + SAFE_DELETE_WINDOW_MS + 1200 });
      expect(second).toEqual({
        action: 'execute',
        entityIds: [building.id],
        criticalIds: [building.id],
        reason: 'confirmed',
      });
      expect(guard.isArmedFor([building], 1, 1000 + SAFE_DELETE_WINDOW_MS + 1300)).toBe(false);
    }

    // Shift+Delete bypasses the 2.5s guard immediately on the first press.
    const shiftBypass = guard.evaluate([tc], 1, { shiftKey: true, nowMs: 9000 });
    expect(shiftBypass).toEqual({
      action: 'execute',
      entityIds: [tc.id],
      criticalIds: [tc.id],
      reason: 'shift-bypass',
    });
    expect(applyCommand(state, { kind: 'delete', player: 1, entityIds: shiftBypass.entityIds }).ok).toBe(true);
    expect(tc.dead).toBe(true);
  });

  it('deletes normal units, unfinished TC/Castle/Wonder foundations, walls, houses, farms, and eco/military buildings immediately on one press', () => {
    const state = createGame(138, structuredClone(FALLBACK_RULES));
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const tcFoundation = makeBuilding(state, 'town-center', 1, 0.25);
    const castleFoundation = makeBuilding(state, 'castle', 1, 0.5);
    const wonderFoundation = makeBuilding(state, 'wonder', 1, 0.1);
    const house = makeBuilding(state, 'house', 1);
    const farm = makeBuilding(state, 'farm', 1);
    const wall = makeBuilding(state, 'palisade-wall', 1);
    const barracks = makeBuilding(state, 'barracks', 1);
    const mill = makeBuilding(state, 'mill', 1);

    const guard = new SafeDeleteGuard();
    for (const entity of [villager, tcFoundation, castleFoundation, wonderFoundation, house, farm, wall, barracks, mill]) {
      expect(isCriticalCompletedBuilding(entity)).toBe(false);
      const decision = guard.evaluate([entity], 1, { nowMs: 500 });
      expect(decision).toEqual({
        action: 'execute',
        entityIds: [entity.id],
        criticalIds: [],
        reason: 'normal',
      });
    }

    // Foreign/enemy selections are ignored cleanly.
    const enemyTc = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    expect(guard.evaluate([enemyTc], 1, { nowMs: 500 })).toEqual({
      action: 'noop',
      entityIds: [],
      criticalIds: [],
    });
  });

  it('keeps Delete command button bound strictly to Delete (never stealing grid letters) and renders pure-DOM CONFIRM badge when armed', () => {
    const state = createGame(138, structuredClone(FALLBACK_RULES));
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;

    const unarmed = buildDeleteCommandButton([tc], 1, { armed: false })!;
    expect(unarmed.slot).toBe(15);
    expect(unarmed.hotkey).toBe('delete');
    expect(unarmed.active).toBe(false);
    expect(unarmed.guardBadge).toBeUndefined();

    // Pressing 'v' (grid cell 14 letter) never triggers Delete; only 'Delete' key matches!
    const placed = placeCommands([unarmed]).flatMap(b => (b ? [b] : []));
    expect(matchEnabledCommandHotkey(placed, {
      key: 'v', code: 'KeyV', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    })).toBeUndefined();
    expect(matchEnabledCommandHotkey(placed, {
      key: 'Delete', code: 'Delete', ctrlKey: false, altKey: false, shiftKey: false, metaKey: false,
    })?.id).toBe('delete');

    const armed = buildDeleteCommandButton([tc], 1, { armed: true })!;
    expect(armed.active).toBe(true);
    expect(armed.guardBadge).toBe('CONFIRM');
    expect(armed.tooltip!.statusLines![0]).toBe('Press Delete again to confirm deleting Town Center (or Shift+Delete)');

    const { hud, commandGrid } = mountGridHud();
    hud.setCommands([armed]);
    const domBtn = commandGrid.querySelector('[data-command="delete"]')!;
    expect(domBtn.innerHTML).toBe('');
    expect(domBtn.classList.contains('active')).toBe(true);
    expect(domBtn.dataset.guardBadge).toBe('confirm');
    expect(domBtn.querySelector('.command-guard-badge')!.textContent).toBe('CONFIRM');

    // Unfinished building foundations show Cancel Construction with pro-rata refund copy (#446).
    const foundation = makeBuilding(state, 'barracks', 1, 0.3);
    const cancelBtn = buildDeleteCommandButton([foundation], 1, { armed: false })!;
    expect(cancelBtn.id).toBe('delete');
    expect(cancelBtn.label).toBe('Cancel Construction');
    expect(cancelBtn.tooltip!.title).toBe('Cancel Construction');
    expect(cancelBtn.tooltip!.body!.join(' ')).toContain('refund resources pro-rata');

    // Mixed selection of a completed TC + unfinished foundation preserves critical guard & mentions both behaviors.
    const mixedBtn = buildDeleteCommandButton([tc, foundation], 1, { armed: false })!;
    expect(mixedBtn.label).toBe('Delete Selected');
    expect(mixedBtn.tooltip!.body!.join(' ')).toContain('unfinished foundations refund resources pro-rata');
  });
});

describe('Repair tooltip cost/speed details and armed-mode HUD badge', () => {
  it('explains DAT 50% repair resource cost, multi-villager additive speed scaling, and renders pure-DOM ARMED state', () => {
    const state = createGame(138, structuredClone(FALLBACK_RULES));
    const villagers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    expect(villagers.length).toBeGreaterThanOrEqual(2);
    expect(REPAIR_ARMED_NOTICE).toContain('Repair armed');

    // Single villager selected (unarmed).
    const [singleBtn] = buildRepairCommandButtons(state, 1, [villagers[0]], false);
    expect(singleBtn.id).toBe('repair');
    expect(singleBtn.slot).toBe(3);
    expect(singleBtn.active).toBe(false);
    expect(singleBtn.guardBadge).toBeUndefined();
    expect(singleBtn.tooltip!.body!.join(' ')).toContain('50% of original build cost');
    expect(singleBtn.tooltip!.body!.join(' ')).toContain('scales repair speed additively');

    // Three villagers selected + armed -> shows combined HP/s scaling, ARMED badge on slot 3, and Cancel on slot 15.
    const armedBtns = buildRepairCommandButtons(state, 1, villagers.slice(0, 3), true);
    expect(armedBtns.map(b => [b.id, b.slot, b.active, b.guardBadge])).toEqual([
      ['repair', 3, true, 'ARMED'],
      ['cancel', 15, true, undefined],
    ]);
    expect(armedBtns[0].tooltip!.title).toBe('Repair (Armed)');
    expect(armedBtns[0].tooltip!.statusTone).toBe('active');
    expect(armedBtns[0].tooltip!.body![2]).toContain('3 villagers selected');

    const { hud, commandGrid } = mountGridHud();
    hud.setCommands(armedBtns);
    const repairEl = commandGrid.querySelector('[data-command="repair"]')!;
    expect(repairEl.innerHTML).toBe('');
    expect(repairEl.classList.contains('active')).toBe(true);
    expect(repairEl.dataset.guardBadge).toBe('armed');
    expect(repairEl.querySelector('.command-guard-badge')!.textContent).toBe('ARMED');
  });
});
