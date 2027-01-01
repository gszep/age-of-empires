import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateCommand, validateCommandForState } from '../protocol/validate';
import { ArmyMatch } from '../shared/army-match';
import { parseArmyRoster } from '../shared/army-roster';
import { matchScoreRows } from '../view/hud';
import { DiplomacyDialog, diplomacyModel, formatTributeNotice, type TributeDraft } from '../view/diplomacy';
import { createArmyGame } from './army-scenario';
import { checksumState } from './checksum';
import { FALLBACK_RULES, type GameRules } from './data';
import { applyCommand, createGame, stepGame } from './game';
import {
  DEFAULT_TRIBUTE_STEP,
  MAX_TRIBUTE_AMOUNT,
  SHIFT_TRIBUTE_STEP,
  maximumTribute,
  resolveTributeTransfers,
  tributeFee,
} from './market';
import type { BuildingKind, Command, Entity, GameState, PlayerId } from './types';
import { playerFor } from './army-teams';

function coopRules(): GameRules {
  const britons = structuredClone(FALLBACK_RULES);
  britons.civilization = { ...britons.civilization, key: 'britons', name: 'Britons', displayName: 'Britons' };
  const incas = structuredClone(FALLBACK_RULES);
  incas.civilization = { ...incas.civilization, key: 'incas', name: 'Incas', displayName: 'Incas' };
  britons.civilizations = { britons, incas };
  return britons;
}

function addBuilding(state: GameState, kind: BuildingKind, owner: PlayerId, x: number, y = 24, buildProgress?: number): Entity {
  const rule = state.rules.buildings[kind];
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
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

function finishResearch(state: GameState, player: PlayerId, buildingId: number, tech: string): void {
  expect(applyCommand(state, { kind: 'research', player, buildingId, tech }).ok).toBe(true);
  const ticks = Math.ceil(state.rules.technologies[tech].researchSeconds * 20) + 2;
  for (let i = 0; i < ticks; i++) stepGame(state);
  expect(playerFor(state, player).researched).toContain(tech);
}

/** Pure DOM element stub for testing DiplomacyDialog with zero innerHTML and zero browser globals. */
class DialogDomStub extends EventTarget {
  id = '';
  className = '';
  innerHTML = '';
  private _text = '';
  title = '';
  type = '';
  name = '';
  open = false;
  checked = false;
  disabled = false;
  hidden = false;
  isConnected = true;
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  style: Record<string, string> & { setProperty(k: string, v: string): void } = Object.assign(
    {} as Record<string, string>,
    {
      setProperty(this: Record<string, string>, k: string, v: string) {
        this[k] = v;
      },
    },
  );
  children: DialogDomStub[] = [];
  parentElement: DialogDomStub | null = null;
  focus = vi.fn();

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

  append(...nodes: DialogDomStub[]): void {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: DialogDomStub[]): void {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
    if (name === 'title') this.title = value;
  }

  getAttribute(name: string): string | null {
    return Object.hasOwn(this.attributes, name) ? this.attributes[name] : null;
  }

  showModal(): void { this.open = true; }
  close(): void { this.open = false; }

  matches(selector: string): boolean {
    const parts = selector.trim().split(/(?=[.#\[])/);
    for (const part of parts) {
      if (!part) continue;
      if (part.startsWith('.')) {
        if (!this.classList.contains(part.slice(1))) return false;
      } else if (part.startsWith('#')) {
        if (this.id !== part.slice(1)) return false;
      } else if (part.startsWith('[')) {
        const attr = part.match(/^\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
        if (!attr) return false;
        const [, key, val] = attr;
        const actual = key.startsWith('data-')
          ? this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())]
          : this.getAttribute(key) ?? undefined;
        if (val === undefined ? actual === undefined : actual !== val) return false;
      } else if (this.tagName.toLowerCase() !== part.toLowerCase()) {
        return false;
      }
    }
    return true;
  }

  closest(selector: string): DialogDomStub | null {
    let cursor: DialogDomStub | null = this;
    while (cursor) {
      if (cursor.matches(selector)) return cursor;
      cursor = cursor.parentElement;
    }
    return null;
  }

  all(): DialogDomStub[] {
    return [this, ...this.children.flatMap(c => c.all())];
  }

  querySelector(selector: string): DialogDomStub | null {
    return this.all().slice(1).find(n => n.matches(selector)) ?? null;
  }

  querySelectorAll(selector: string): DialogDomStub[] {
    return this.all().slice(1).filter(n => n.matches(selector));
  }
}

afterEach(() => vi.unstubAllGlobals());

describe('authoritative co-op tribute command and AoE2:DE tax rules', () => {
  it('enforces 30% base, 20% Coinage, and 0% Banking tax on { kind: "tribute", player, to, resource, amount } across multi-seat co-op', () => {
    const state = createArmyGame(380, coopRules(), [
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 1, civ: 'incas' },
      { id: 4, team: 2, civ: 'britons' },
    ]);
    Object.assign(playerFor(state, 1), { age: 3, food: 3000, wood: 3000, gold: 3000, stone: 3000 });

    // Without a completed owned Market, tribute is refused cleanly with zero state mutation.
    const foundation = addBuilding(state, 'market', 1, 30, 30, 0.75);
    const snapBefore = checksumState(state);
    expect(applyCommand(state, { kind: 'tribute', player: 1, to: 2, resource: 'food', amount: DEFAULT_TRIBUTE_STEP }))
      .toEqual({ ok: false, reason: 'tribute needs a completed market' });
    expect(checksumState(state)).toBe(snapBefore);

    // Complete the Market -> 30% base tax (100 -> 130 paid, 500 -> 650 paid; recipient receives exact 100 / 500).
    foundation.buildProgress = undefined;
    expect(tributeFee(state, 1, 100)).toBe(30);
    expect(tributeFee(state, 1, 500)).toBe(150);

    const p2Food0 = playerFor(state, 2).food;
    const p1Food0 = playerFor(state, 1).food;
    const resolvedBase = resolveTributeTransfers(state, {
      kind: 'tribute', player: 1, to: 2, resource: 'food', amount: SHIFT_TRIBUTE_STEP,
    });
    expect(resolvedBase).toEqual({
      ok: true,
      sender: 1,
      recipient: 2,
      transfers: [{ resource: 'food', amount: 500, fee: 150, total: 650 }],
    });
    expect(applyCommand(state, { kind: 'tribute', player: 1, to: 2, resource: 'food', amount: SHIFT_TRIBUTE_STEP }))
      .toEqual({ ok: true });
    expect(p1Food0 - playerFor(state, 1).food).toBe(650);
    expect(playerFor(state, 2).food - p2Food0).toBe(500);

    // Coinage reduces tax to 20% (100 -> 120 paid).
    finishResearch(state, 1, foundation.id, 'coinage');
    expect(tributeFee(state, 1, 100)).toBe(20);
    const p1Gold1 = playerFor(state, 1).gold;
    const p2Gold1 = playerFor(state, 2).gold;
    expect(applyCommand(state, { kind: 'tribute', player: 1, to: 2, resource: 'gold', amount: 100 }))
      .toEqual({ ok: true });
    expect(p1Gold1 - playerFor(state, 1).gold).toBe(120);
    expect(playerFor(state, 2).gold - p2Gold1).toBe(100);

    // Banking reduces tax to 0% (500 -> 500 paid) and stays deterministic across JSON replays.
    finishResearch(state, 1, foundation.id, 'banking');
    expect(tributeFee(state, 1, 500)).toBe(0);
    const clone = structuredClone(state);
    const cmd: Command = { kind: 'tribute', player: 1, to: 2, resource: 'stone', amount: 500 };
    const p1Stone = playerFor(state, 1).stone;
    const p2Stone = playerFor(state, 2).stone;
    expect(applyCommand(state, cmd)).toEqual({ ok: true });
    expect(applyCommand(clone, JSON.parse(JSON.stringify(cmd)))).toEqual({ ok: true });
    expect(p1Stone - playerFor(state, 1).stone).toBe(500);
    expect(playerFor(state, 2).stone - p2Stone).toBe(500);
    expect(checksumState(clone)).toBe(checksumState(state));
  });

  it('validates bounds (1..10000), sender affordability, living occupied recipients, and multi-seat protocol schemas', () => {
    const rules = coopRules();
    const state = createArmyGame(381, rules, [
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 1, civ: 'incas' },
      { id: 5, team: 2, civ: 'britons' },
    ]);
    addBuilding(state, 'market', 1, 30, 30);
    playerFor(state, 1).wood = 25_000;
    playerFor(state, 1).gold = 129; // 1 short of 100 + 30% tax

    // maximumTribute caps single transfers at MAX_TRIBUTE_AMOUNT (10,000) even with 25,000 banked.
    expect(maximumTribute(state, 1, 'wood')).toBe(MAX_TRIBUTE_AMOUNT);

    // 2-player wire schema accepts both `to` and `recipient` within 1..10000, rejecting 0, >10000, or both keys together.
    expect(validateCommand({ kind: 'tribute', player: 1, to: 2, resource: 'wood', amount: 100 })).toBe(true);
    expect(validateCommand({ kind: 'tribute', player: 1, recipient: 2, resource: 'wood', amount: MAX_TRIBUTE_AMOUNT })).toBe(true);
    expect(validateCommand({ kind: 'tribute', player: 1, to: 2, resource: 'wood', amount: 0 })).toBe(false);
    expect(validateCommand({ kind: 'tribute', player: 1, to: 2, resource: 'wood', amount: MAX_TRIBUTE_AMOUNT + 1 })).toBe(false);
    expect(validateCommand({ kind: 'tribute', player: 1, to: 2, recipient: 2, resource: 'wood', amount: 100 })).toBe(false);

    // State-aware army validator admits occupied seats (1, 2, 5) and rejects unoccupied seats (3, 4).
    expect(validateCommandForState(state, { kind: 'tribute', player: 1, to: 2, resource: 'wood', amount: 500 })).toBe(true);
    expect(validateCommandForState(state, { kind: 'tribute', player: 2, to: 5, resource: 'food', amount: 100 })).toBe(true);
    expect(validateCommandForState(state, { kind: 'tribute', player: 1, to: 3, resource: 'wood', amount: 100 })).toBe(false);

    // ArmyMatch human gate accepts valid `to` seat and refuses unknown `to` seat fail-closed.
    const modelRef = { id: 'fixture-sentinel', providerID: 'lab-fixture' };
    const validatedRoster = parseArmyRoster({
      seats: [
        { id: 1, team: 1, color: 1, civ: 'britons', controller: { kind: 'human' } },
        { id: 2, team: 1, color: 2, civ: 'incas', controller: { kind: 'human' } },
        { id: 5, team: 2, color: 5, civ: 'britons', controller: { kind: 'live-model', ...modelRef } },
      ],
    }, { availableCivs: ['britons', 'incas'], enabledModels: [modelRef] });
    expect(validatedRoster.ok).toBe(true);
    if (validatedRoster.ok) {
      const match = new ArmyMatch({ seed: 381, rules, roster: validatedRoster.roster, createStrategy: () => { throw new Error('unused'); } });
      const rejections: string[] = [];
      match.submitHuman(1, { kind: 'tribute', player: 1, to: 3 as PlayerId, resource: 'food', amount: 100 }, r => rejections.push(r));
      expect(rejections).toEqual(['unknown player']);
    }

    const before = checksumState(state);
    // Unaffordable once 30% fee is added (129 < 130).
    expect(applyCommand(state, { kind: 'tribute', player: 1, to: 2, resource: 'gold', amount: 100 }))
      .toEqual({ ok: false, reason: 'not enough gold' });
    // Self-tribute, unoccupied seat, out-of-range amounts.
    expect(applyCommand(state, { kind: 'tribute', player: 1, to: 1, resource: 'wood', amount: 100 }))
      .toEqual({ ok: false, reason: 'invalid tribute' });
    expect(applyCommand(state, { kind: 'tribute', player: 1, to: 4, resource: 'wood', amount: 100 }))
      .toEqual({ ok: false, reason: 'invalid tribute' });
    expect(applyCommand(state, { kind: 'tribute', player: 1, to: 2, resource: 'wood', amount: 0 }))
      .toEqual({ ok: false, reason: 'invalid tribute amount' });
    expect(applyCommand(state, { kind: 'tribute', player: 1, to: 2, resource: 'wood', amount: MAX_TRIBUTE_AMOUNT + 1 }))
      .toEqual({ ok: false, reason: 'invalid tribute amount' });
    expect(checksumState(state)).toBe(before);

    // Defeated recipient is rejected so allies cannot burn resources into an eliminated seat.
    state.armies!.seats[1].defeated = true; // seat 2 eliminated
    const defeatedSnap = checksumState(state);
    expect(applyCommand(state, { kind: 'tribute', player: 1, to: 2, resource: 'wood', amount: 100 }))
      .toEqual({ ok: false, reason: 'recipient is defeated' });
    expect(checksumState(state)).toBe(defeatedSnap);
  });

  it('formats sender and recipient UI notices while keeping opposing teams uninformed', () => {
    const names = { 1: 'Ysgramor', 2: 'Artemis', 3: 'Enemy AI' };
    const taxed = {
      sender: 1 as PlayerId,
      recipient: 2 as PlayerId,
      transfers: [
        { resource: 'food' as const, amount: 500, fee: 150, total: 650 },
        { resource: 'gold' as const, amount: 100, fee: 30, total: 130 },
      ],
    };
    expect(formatTributeNotice(taxed, 1, names)).toBe('You tributed 500 food, 100 gold to Artemis (tax: 180).');
    expect(formatTributeNotice(taxed, 2, names)).toBe('Ysgramor tributed 500 food, 100 gold to you.');
    expect(formatTributeNotice(taxed, 3, names)).toBeUndefined();

    const bankingFree = {
      sender: 2 as PlayerId,
      recipient: 1 as PlayerId,
      transfers: [{ resource: 'stone' as const, amount: 500, fee: 0, total: 500 }],
    };
    expect(formatTributeNotice(bankingFree, 2, names)).toBe('You tributed 500 stone to Ysgramor.');
    expect(formatTributeNotice(bankingFree, 1, names)).toBe('Artemis tributed 500 stone to you.');
  });
});

describe('zero-innerHTML Diplomacy & Tribute modal in 1v1 and 2v3 co-op', () => {
  function mountDiplomacy(onConfirm: (draft: TributeDraft, recipient: PlayerId) => { ok: boolean; reason?: string } = () => ({ ok: true })) {
    const opener = new DialogDomStub('button');
    const root = new DialogDomStub('div');
    vi.stubGlobal('document', {
      activeElement: opener,
      createElement: (tag: string) => new DialogDomStub(tag),
    });
    const sounds: number[] = [];
    const dialog = new DiplomacyDialog(root as unknown as HTMLElement, undefined, {}, onConfirm, () => sounds.push(1));
    const dialogEl = dialog.element as unknown as DialogDomStub;
    return { dialog, dialogEl, root, opener, sounds };
  }

  function clickNode(dialogEl: DialogDomStub, target: DialogDomStub, opts: { shiftKey?: boolean; ctrlKey?: boolean; right?: boolean } = {}) {
    const evt = Object.assign(new Event(opts.right ? 'contextmenu' : 'click', { bubbles: true, cancelable: true }), {
      shiftKey: !!opts.shiftKey,
      ctrlKey: !!opts.ctrlKey,
    });
    Object.defineProperty(evt, 'target', { value: target });
    dialogEl.dispatchEvent(evt);
  }

  it('builds with zero innerHTML, shows Market requirement when marketless, and enables +100 / Shift +500 buttons only for living allies in 2v3', () => {
    const state = createArmyGame(382, coopRules(), [
      { id: 1, team: 1, civ: 'britons' },
      { id: 2, team: 1, civ: 'incas' },
      { id: 3, team: 2, civ: 'britons' },
      { id: 4, team: 2, civ: 'incas' },
      { id: 5, team: 2, civ: 'britons' },
    ]);
    Object.assign(playerFor(state, 1), { food: 2000, wood: 1500, gold: 1000, stone: 800 });

    const confirmed: { draft: TributeDraft; recipient: PlayerId }[] = [];
    const { dialog, dialogEl, root, opener } = mountDiplomacy((draft, recipient) => {
      confirmed.push({ draft, recipient });
      return applyCommand(state, { kind: 'tribute-batch', player: 1, recipient, amounts: draft });
    });

    // Zero innerHTML on every node constructed by DiplomacyDialog.
    for (const el of dialogEl.all()) expect(el.innerHTML).toBe('');

    // Marketless state: clear Market requirement banner + all 20 tribute buttons disabled.
    const rows0 = matchScoreRows(state, 1, id => ({ name: id === 1 ? 'Ysgramor' : id === 2 ? 'Artemis' : `Foe ${id}` }));
    dialog.show(diplomacyModel(state, 1, rows0, false));
    expect(dialog.open).toBe(true);
    expect(dialogEl.querySelector('[data-diplomacy-market]')!.textContent).toBe('You need a Market to pay tribute.');
    const allButtons0 = dialogEl.querySelectorAll('[data-tribute-resource]');
    expect(allButtons0).toHaveLength(20);
    expect(allButtons0.every(b => b.disabled)).toBe(true);

    // Add completed Market for seat 1 -> only allied teammate seat 2's F/W/G/S buttons enable; self (1) and enemies (3, 4, 5) stay disabled!
    addBuilding(state, 'market', 1, 30, 30);
    dialog.update(diplomacyModel(state, 1, rows0, false));
    expect(dialogEl.querySelector('[data-diplomacy-market]')!.textContent).toBe('');

    const rowButtons = (seat: number) =>
      dialogEl.querySelector(`[data-player="${seat}"]`)!.querySelectorAll('[data-tribute-resource]');
    expect(rowButtons(1).every(b => b.disabled)).toBe(true);
    expect(rowButtons(2).every(b => !b.disabled)).toBe(true);
    for (const enemySeat of [3, 4, 5]) {
      expect(dialogEl.querySelector(`[data-player="${enemySeat}"]`)!.dataset.stance).toBe('enemy');
      expect(rowButtons(enemySeat).every(b => b.disabled)).toBe(true);
    }

    // Queue +100 wood (click) and +500 food (Shift+click) for allied seat 2, previewing 30% tax (+180).
    const p2WoodBtn = rowButtons(2).find(b => b.dataset.tributeResource === 'wood')!;
    const p2FoodBtn = rowButtons(2).find(b => b.dataset.tributeResource === 'food')!;
    clickNode(dialogEl, p2WoodBtn);
    clickNode(dialogEl, p2FoodBtn, { shiftKey: true });
    expect(p2WoodBtn.textContent).toBe('100');
    expect(p2FoodBtn.textContent).toBe('500');
    expect(dialogEl.querySelector('[data-diplomacy-summary]')!.textContent)
      .toBe('Pending tribute to Artemis: 100 wood, 500 food (tax 30%: +180)');

    // Confirm executes atomic transfer and closes dialog, restoring focus.
    const p2FoodBefore = playerFor(state, 2).food;
    const p2WoodBefore = playerFor(state, 2).wood;
    clickNode(dialogEl, dialogEl.querySelector('[data-diplomacy-confirm]')!);
    expect(dialog.open).toBe(false);
    expect(opener.focus).toHaveBeenCalledOnce();
    expect(confirmed).toEqual([{ draft: { wood: 100, food: 500 }, recipient: 2 }]);
    expect(playerFor(state, 2).wood - p2WoodBefore).toBe(100);
    expect(playerFor(state, 2).food - p2FoodBefore).toBe(500);
    expect(playerFor(state, 1).wood).toBe(1500 - 130);
    expect(playerFor(state, 1).food).toBe(2000 - 650);

    // Hotkey isolation + Escape / F7 close without paying uncommitted draft.
    const leaked: string[] = [];
    root.addEventListener('keydown', e => leaked.push((e as KeyboardEvent).key));
    root.addEventListener('keypress', e => leaked.push((e as KeyboardEvent).key));
    dialog.show(diplomacyModel(state, 1, rows0, false));
    clickNode(dialogEl, rowButtons(2).find(b => b.dataset.tributeResource === 'gold')!);
    expect(rowButtons(2).find(b => b.dataset.tributeResource === 'gold')!.textContent).toBe('100');

    for (const key of ['Delete', '.', 'F3', 'q', ' ']) {
      dialog.element.dispatchEvent(Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key }));
      dialog.element.dispatchEvent(Object.assign(new Event('keypress', { bubbles: true, cancelable: true }), { key }));
    }
    expect(leaked).toEqual([]);
    expect(dialog.open).toBe(true);

    const goldBeforeEsc = playerFor(state, 1).gold;
    const esc = Object.assign(new Event('keydown', { bubbles: true, cancelable: true }), { key: 'Escape' });
    dialog.element.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(dialog.open).toBe(false);
    expect(playerFor(state, 1).gold).toBe(goldBeforeEsc);
    expect(leaked).toEqual([]);
  });
});
