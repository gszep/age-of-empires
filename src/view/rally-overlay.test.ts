import { afterEach, describe, expect, it, vi } from 'vitest';
import { createArmyGame } from '../sim/army-scenario';
import { FALLBACK_RULES } from '../sim/data';
import { createGame } from '../sim/game';
import { updateVisibility } from '../sim/visibility';
import type { BuildingKind, Entity, GameState, PlayerId } from '../sim/types';
import { ramUngarrisonChoice } from './command-grid';
import { Hud } from './hud';
import { SEAT_DOT_COLORS } from './minimap';
import {
  RALLY_GARRISON_HIGHLIGHT_HEX,
  RALLY_GATHER_HIGHLIGHT_HEX,
  RALLY_PRODUCER_KINDS,
  RallyOverlay,
  buildTownBellButton,
  buildUngarrisonTooltip,
  collectRallyOverlays,
  parseCssHexColor,
  sampleElevatedRallyDashes,
} from './rally-overlay';
import { ELEVATION_PIXELS, elevatedWorldToIso } from './world';

/** Pure DOM stub with zero innerHTML and zero external runtime dependencies. */
class HudBtnStub extends EventTarget {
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
  children: HudBtnStub[] = [];
  parentElement: HudBtnStub | null = null;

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

  append(...nodes: HudBtnStub[]): void {
    for (const node of nodes) {
      node.parentElement = this;
      this.children.push(node);
    }
  }

  appendChild(node: HudBtnStub): HudBtnStub {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes: HudBtnStub[]): void {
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

  all(): HudBtnStub[] {
    return [this, ...this.children.flatMap(c => c.all())];
  }

  querySelector(selector: string): HudBtnStub | null {
    return this.all().slice(1).find(n => n.matches(selector)) ?? null;
  }
}

function addBuilding(
  state: GameState,
  kind: BuildingKind,
  owner: PlayerId,
  x: number,
  y: number,
  buildProgress?: number,
): Entity {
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

afterEach(() => vi.unstubAllGlobals());

describe('AoE2:DE building rally-point connectors, target highlights, and enemy privacy', () => {
  it('distinguishes ground move, resource gather, and garrison-building rallies across all 8 production buildings with player color tinting', () => {
    const state = createArmyGame(388, FALLBACK_RULES, [
      { id: 1, team: 1, civ: FALLBACK_RULES.civilization.key },
      { id: 2, team: 1, civ: FALLBACK_RULES.civilization.key },
      { id: 3, team: 2, civ: FALLBACK_RULES.civilization.key },
    ]);

    // Verify all 8 production building kinds are supported when owned & selected.
    const producerKinds: BuildingKind[] = [
      'town-center', 'barracks', 'archery-range', 'stable',
      'siege-workshop', 'castle', 'dock', 'monastery',
    ];
    expect([...RALLY_PRODUCER_KINDS]).toEqual(producerKinds);

    const created = producerKinds.map((kind, idx) => {
      const b = addBuilding(state, kind, 2, 18 + idx * 3, 20);
      b.rally = { target: { x: 22 + idx * 3, y: 26 } };
      return b;
    });

    // Gold mine for gather rally, Castle for external garrison rally, and Barracks self-garrison rally.
    const gold: Entity = {
      id: state.nextId++,
      kind: 'resource',
      resourceKind: 'gold',
      node: 'gold',
      amount: 800,
      owner: 0,
      position: { x: 24, y: 24 },
      hp: 1,
      maxHp: 1,
      radius: 0.5,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(gold);
    updateVisibility(state);

    created[0].rally = { target: gold.position, targetId: gold.id }; // TC -> gather gold
    created[1].rally = { target: created[5].position, targetId: created[5].id }; // Barracks -> garrison into Castle
    created[2].rally = { target: created[2].position, targetId: created[2].id }; // Archery Range -> self-garrison

    const overlays = collectRallyOverlays(state, 2, created.map(b => b.id), { reveal: true });
    expect(overlays).toHaveLength(8);

    const expectedSeatHex = parseCssHexColor(SEAT_DOT_COLORS[2]);
    // 1. TC gather rally -> harvest gold ring, player-colored dashed connector.
    expect(overlays[0].destinationKind).toBe('gather');
    expect(overlays[0].connectorColor).toBe(expectedSeatHex);
    expect(overlays[0].ringColor).toBe(RALLY_GATHER_HIGHLIGHT_HEX);
    expect(overlays[0].dashes.length).toBeGreaterThan(2);
    expect(overlays[0].showFlag).toBe(true);

    // 2. Barracks garrison rally into Castle -> cyan garrison ring + dashed connector.
    expect(overlays[1].destinationKind).toBe('garrison');
    expect(overlays[1].selfGarrison).toBe(false);
    expect(overlays[1].ringColor).toBe(RALLY_GARRISON_HIGHLIGHT_HEX);
    expect(overlays[1].dashes.length).toBeGreaterThan(2);

    // 3. Archery Range self-garrison rally -> cyan garrison ring around building, 0 connector dashes, no redundant flag.
    expect(overlays[2].destinationKind).toBe('garrison');
    expect(overlays[2].selfGarrison).toBe(true);
    expect(overlays[2].dashes).toEqual([]);
    expect(overlays[2].showFlag).toBe(false);

    // 4. Remaining production buildings -> ground move rally tinted in owner's player color.
    for (const groundItem of overlays.slice(3)) {
      expect(groundItem.destinationKind).toBe('ground');
      expect(groundItem.ringColor).toBe(expectedSeatHex);
      expect(groundItem.connectorColor).toBe(expectedSeatHex);
      expect(groundItem.dashes.length).toBeGreaterThan(0);
    }
  });

  it('strictly hides enemy, allied, foundation, and unselected rallies even when map is revealed', () => {
    const state = createArmyGame(389, FALLBACK_RULES, [
      { id: 1, team: 1, civ: FALLBACK_RULES.civilization.key },
      { id: 2, team: 1, civ: FALLBACK_RULES.civilization.key },
      { id: 3, team: 2, civ: FALLBACK_RULES.civilization.key },
    ]);
    const ownBarracks = addBuilding(state, 'barracks', 1, 20, 20);
    const ownUnselected = addBuilding(state, 'stable', 1, 25, 20);
    const ownFoundation = addBuilding(state, 'archery-range', 1, 30, 20, 0.5);
    const allyBarracks = addBuilding(state, 'barracks', 2, 35, 20);
    const enemyBarracks = addBuilding(state, 'barracks', 3, 40, 20);
    for (const b of [ownBarracks, ownUnselected, ownFoundation, allyBarracks, enemyBarracks]) {
      b.rally = { target: { x: b.position.x + 4, y: b.position.y + 4 } };
    }

    // Selecting enemy, allied, foundation, and one owned completed building ONLY returns the viewer's own completed building!
    const overlays = collectRallyOverlays(
      state,
      1,
      [ownBarracks.id, ownFoundation.id, allyBarracks.id, enemyBarracks.id],
      { reveal: true },
    );
    expect(overlays.map(o => o.buildingId)).toEqual([ownBarracks.id]);
  });

  it('drapes dashed connector segments onto elevated hill terrain and pools Three.js meshes cleanly', () => {
    const state = createGame(138, FALLBACK_RULES);
    // Raise a steep level-4 ridge across the middle of the rally path (x = 22..26, y = 18..26).
    for (let y = 18; y <= 26; y++) {
      for (let x = 22; x <= 26; x++) {
        state.elevation[y * state.width + x] = 4;
      }
    }
    const flatCopy = structuredClone(state);
    flatCopy.elevation.fill(0);

    const from = { x: 19.5, y: 22.5 };
    const to = { x: 29.5, y: 22.5 };
    const elevatedDashes = sampleElevatedRallyDashes(state, from, to);
    const flatDashes = sampleElevatedRallyDashes(flatCopy, from, to);
    expect(elevatedDashes.length).toBe(flatDashes.length);
    expect(elevatedDashes.length).toBeGreaterThan(5);

    // Mid-ridge dashes rise by ~4 * ELEVATION_PIXELS relative to flat terrain and match elevatedWorldToIso exactly.
    let maxLift = 0;
    for (let i = 0; i < elevatedDashes.length; i++) {
      const d = elevatedDashes[i];
      expect(d.fromIso).toEqual(elevatedWorldToIso(state, d.fromWorld.x, d.fromWorld.y));
      expect(d.toIso).toEqual(elevatedWorldToIso(state, d.toWorld.x, d.toWorld.y));
      maxLift = Math.max(maxLift, d.fromIso.y - flatDashes[i].fromIso.y);
    }
    expect(maxLift).toBeGreaterThanOrEqual(3.5 * ELEVATION_PIXELS);

    // Verify RallyOverlay pools and hides meshes on deselection/clear.
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    tc.rally = { target: to };
    const overlay = new RallyOverlay();
    expect(overlay.group.renderOrder).toBe(0);
    overlay.update(state, 1, [tc.id]);
    const visibleCount = overlay.group.children.filter(c => c.visible).length;
    expect(visibleCount).toBeGreaterThan(3);

    overlay.update(state, 1, []);
    expect(overlay.group.children.every(c => !c.visible)).toBe(true);
    overlay.dispose();
    expect(overlay.group.children).toHaveLength(0);
  });
});

describe('Town Bell pure-DOM active indicator badge and Back-to-Work vs Ungarrison All tooltips', () => {
  function mountCommandGrid() {
    vi.stubGlobal('document', { createElement: (tag: string) => new HudBtnStub(tag) });
    const root = new HudBtnStub('div');
    root.id = 'hud';
    const commandGrid = new HudBtnStub('div');
    commandGrid.id = 'command-grid';
    root.append(commandGrid);
    const hud = Object.create(Hud.prototype) as Hud;
    Object.assign(hud as unknown as Record<string, unknown>, {
      root,
      ui: undefined,
      commandGrid,
      buttons: new Map<string, HudBtnStub>(),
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

  it('toggles pure-DOM RINGING badge + active class on Town Bell and clearly contrasts Back to Work vs Ungarrison All', () => {
    const { hud, commandGrid } = mountCommandGrid();

    // 1. Quiet Town Center -> inactive Town Bell button, no RINGING badge.
    const quietBtn = buildTownBellButton([{ townBell: false, garrison: undefined }]);
    expect(quietBtn.active).toBe(false);
    expect(quietBtn.bellActive).toBe(false);
    expect(quietBtn.tooltip!.title).toBe('Town Bell');

    hud.setCommands([quietBtn]);
    const domBtn = commandGrid.querySelector('[data-command="town-bell"]')!;
    expect(domBtn.innerHTML).toBe('');
    expect(domBtn.classList.contains('active')).toBe(false);
    expect(domBtn.dataset.bellActive).toBeUndefined();
    expect(domBtn.querySelector('.town-bell-badge')).toBeNull();

    // 2. Ringing Town Center with 4 garrisoned villagers -> active state + pure-DOM RINGING badge + Back to Work tooltip.
    const fakeVillagers = Array.from({ length: 4 }, (_, i) => ({ id: i + 1 } as Entity));
    const ringingBtn = buildTownBellButton([{ townBell: true, garrison: fakeVillagers }]);
    expect(ringingBtn.active).toBe(true);
    expect(ringingBtn.bellActive).toBe(true);
    expect(ringingBtn.tooltip!.title).toBe('Back to Work');
    expect(ringingBtn.tooltip!.statusTone).toBe('active');
    expect(ringingBtn.tooltip!.statusLines![0]).toContain('4 garrisoned');
    expect(ringingBtn.tooltip!.body!.join(' ')).toContain('Unlike Ungarrison All');

    // Ungarrison All tooltip warns that it ejects everyone idle and clears Town Bell job memory.
    const ungarrisonChoice = ramUngarrisonChoice({
      ram: false, transport: false, monk: false, buildingGarrison: true, carrier: false,
    })!;
    const ungarrisonTip = buildUngarrisonTooltip(ungarrisonChoice, { townBellActive: true });
    expect(ungarrisonTip.statusTone).toBe('active');
    expect(ungarrisonTip.body!.join(' ')).toContain('Back to Work');

    hud.setCommands([ringingBtn]);
    expect(domBtn.innerHTML).toBe('');
    expect(domBtn.classList.contains('active')).toBe(true);
    expect(domBtn.dataset.bellActive).toBe('true');
    expect(domBtn.querySelector('.town-bell-badge')!.textContent).toBe('RINGING');

    // 3. Silencing Town Bell removes the badge cleanly in-place.
    hud.setCommands([quietBtn]);
    expect(domBtn.classList.contains('active')).toBe(false);
    expect(domBtn.dataset.bellActive).toBeUndefined();
    expect(domBtn.querySelector('.town-bell-badge')).toBeNull();
  });
});
