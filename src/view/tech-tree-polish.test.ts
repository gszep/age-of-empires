import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGame } from '../sim/game';
import { FALLBACK_RULES } from '../sim/data';
import {
  civTechTreeSummary,
  techTreeModel,
  TechTreeDialog,
  type TechTreeData,
  type TechTreeNode,
} from './techtree';
import type { UiAssets } from './assets';
import { playerFor } from '../sim/army-teams';

const node = (values: Partial<TechTreeNode>): TechTreeNode => ({
  nodeId: 22,
  buildingId: 109,
  useType: 'Tech',
  nodeType: 'Research',
  nodeStatus: 'ResearchedCompleted',
  ageId: 1,
  iconId: 6,
  nameStringId: 17022,
  helpStringId: 107022,
  name: 'Loom',
  help: 'Original help',
  prerequisites: [],
  ...values,
});

function fixture() {
  const rules = structuredClone(FALLBACK_RULES);
  rules.units.archer.datId = 4;
  rules.buildings['archery-range'].datId = 87;
  const britons = structuredClone(rules);
  britons.civilization = { ...britons.civilization, key: 'britons', name: 'Britons', displayName: 'Britons' };
  const inca = structuredClone(rules);
  inca.civilization = { ...inca.civilization, key: 'inca', name: 'Inca', displayName: 'Inca' };
  rules.civilizations = { britons, inca };
  return createGame(138, rules, { 1: 'britons', 2: 'inca' });
}

class DomStub extends EventTarget {
  open = false;
  isConnected = true;
  id = '';
  className = '';
  type = '';
  textContent = '';
  scope = '';
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  children: DomStub[] = [];
  attrs = new Map<string, string>();
  focus = vi.fn();
  setAttribute(k: string, v: string) { this.attrs.set(k, v); if (k === 'id') this.id = v; }
  append(...children: DomStub[]) { this.children.push(...children); }
  replaceChildren(...children: DomStub[]) { this.children = [...children]; }
  querySelector(selector: string): DomStub | null {
    const match = (el: DomStub): boolean => {
      if (selector.startsWith('.')) return el.className.split(/\s+/).includes(selector.slice(1));
      if (selector.startsWith('[')) return el.attrs.has(selector.slice(1, -1));
      return el.id === selector || el.attrs.get('__tag') === selector;
    };
    for (const child of this.children) {
      if (match(child)) return child;
      const deep = child.querySelector(selector);
      if (deep) return deep;
    }
    return null;
  }
  showModal() { this.open = true; }
  close() { this.open = false; }
}

afterEach(() => vi.unstubAllGlobals());

describe('AoE2:DE tech tree polish (live highlights, civ comparison, Britons & Inca summaries, F2)', () => {
  it('provides accurate Britons & Inca bonuses, team bonus, unique units, and unique techs', () => {
    const state = fixture();
    const britons = civTechTreeSummary('britons', state, 1);
    expect(britons.uniqueUnits).toEqual(['Longbowman']);
    expect(britons.uniqueTechs.join(' ')).toContain('Yeomen');
    expect(britons.uniqueTechs.join(' ')).toContain('Warwolf');
    expect(britons.teamBonus).toContain('Archery Ranges');

    const inca = civTechTreeSummary('inca', state, 1);
    expect(inca.uniqueUnits).toEqual(['Kamayuk', 'Slinger']);
    expect(inca.uniqueTechs.join(' ')).toContain('Andean Sling');
    expect(inca.uniqueTechs.join(' ')).toContain('Fabric Shields');
    expect(inca.bonuses.join(' ')).toContain('Llama');
  });

  it('keeps static civ comparison strictly fog-safe (never leaking enemy research or age)', () => {
    const state = fixture();
    playerFor(state, 1).civilization = 'britons';
    playerFor(state, 2).civilization = 'inca';
    playerFor(state, 1).age = 1;
    playerFor(state, 1).researched.push('loom');
    playerFor(state, 2).age = 3;
    playerFor(state, 2).researched.push('loom');

    const treeData: TechTreeData = { civId: 'INCA', nodes: [node({})] };
    // Own civ view shows live researched + currentAge = 1.
    const ownModel = techTreeModel(treeData, state, 1, {}, 'britons', ['britons', 'inca']);
    expect(ownModel.comparing).toBe(false);
    expect(ownModel.currentAge).toBe(1);
    expect(ownModel.nodes[0].status).toBe('researched');

    // Comparing Inca (enemy civ) NEVER leaks player 2's researched status or age.
    const compareModel = techTreeModel(treeData, state, 1, {}, 'inca', ['britons', 'inca']);
    expect(compareModel.comparing).toBe(true);
    expect(compareModel.currentAge).toBeUndefined();
    expect(compareModel.nodes[0].status).toBe('available');
    expect(compareModel.availableCivs).toEqual([
      { key: 'britons', label: 'Britons', isOwn: true },
      { key: 'inca', label: 'Inca', isOwn: false },
    ]);
  });

  it('marks unlocked/current age rows, switches civ tabs, and closes cleanly on F2 without leaking keys', () => {
    const focus = new DomStub();
    const root = new DomStub();
    vi.stubGlobal('document', {
      activeElement: focus,
      createElement: (tag: string) => {
        const el = new DomStub();
        el.setAttribute('__tag', tag);
        return el;
      },
    });
    const ui = {
      techTreeLayout: {
        width: 3840,
        height: 2160,
        ageWidth: 256,
        ages: [
          { name: 'Dark Age', height: 380 },
          { name: 'Feudal Age', height: 380 },
          { name: 'Castle Age', height: 380 },
        ],
        title: 'Technology Tree',
        close: 'Back',
      },
    } as UiAssets;
    const dialog = new TechTreeDialog(root as unknown as HTMLElement, ui, () => undefined);
    const switched: string[] = [];
    dialog.onSelectCiv = civ => switched.push(civ);

    const state = fixture();
    playerFor(state, 1).civilization = 'britons';
    playerFor(state, 1).age = 1; // Feudal Age
    const treeData: TechTreeData = { civId: 'BRITONS', nodes: [node({})] };
    dialog.show(techTreeModel(treeData, state, 1, {}, 'britons', ['britons', 'inca']));
    expect(dialog.open).toBe(true);

    const tbody = (dialog.element as unknown as DomStub).querySelector('tbody')!;
    expect(tbody.children[0].dataset.ageUnlocked).toBe('true');
    expect(tbody.children[0].dataset.ageCurrent).toBe('false');
    expect(tbody.children[1].dataset.ageUnlocked).toBe('true');
    expect(tbody.children[1].dataset.ageCurrent).toBe('true');
    expect(tbody.children[2].dataset.ageUnlocked).toBe('false');

    // Clicking Inca tab notifies onSelectCiv('inca').
    const switcher = (dialog.element as unknown as DomStub).querySelector('.techtree-civ-switcher')!;
    const incaTab = switcher.children.find(c => c.dataset.civTab === 'inca')!;
    incaTab.dispatchEvent(new Event('click'));
    expect(switched).toEqual(['inca']);

    // Pressing F2 inside the open dialog closes it cleanly and stops propagation.
    const f2 = new Event('keydown', { cancelable: true }) as Event & { key: string; stopPropagation: () => void };
    f2.key = 'F2';
    const stop = vi.fn();
    f2.stopPropagation = stop;
    dialog.element.dispatchEvent(f2);
    expect(dialog.open).toBe(false);
    expect(stop).toHaveBeenCalledOnce();
    expect(focus.focus).toHaveBeenCalledOnce();
  });
});
