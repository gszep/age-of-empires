import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGame } from '../sim/game';
import type { Entity } from '../sim/types';
import {
  CONTROL_GROUP_DOUBLE_TAP_MS,
  ControlGroups,
  attachControlGroupBadge,
  controlGroupDigit,
  cycleEntities,
  cycleTownCenters,
  isIdleMilitary,
  isIdleVillager,
} from './control-groups';

function addEntity(state: ReturnType<typeof createGame>, kind: Entity['kind'], owner: 1 | 2, x: number, y: number): Entity {
  const entity: Entity = {
    id: state.nextId++,
    kind,
    owner,
    position: { x, y },
    hp: 50,
    maxHp: 50,
    radius: 0.3,
    activity: 'idle',
    order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
}

describe('control groups and selection cycling ergonomics', () => {
  it('assigns, appends, recalls, prunes dead/enemy members, and centers on double-tap', () => {
    const state = createGame(11);
    const groups = new ControlGroups();
    const v1 = addEntity(state, 'villager', 1, 10, 20);
    const v2 = addEntity(state, 'villager', 1, 20, 40);
    const enemy = addEntity(state, 'villager', 2, 50, 50);

    expect(groups.assign(1, [v1.id, enemy.id], state.entities, 1)).toEqual([v1.id]);
    expect(groups.append(1, [v2.id], state.entities, 1)).toEqual([v1.id, v2.id]);

    const first = groups.recall(1, state.entities, 1, 1000);
    expect(first.ids).toEqual([v1.id, v2.id]);
    expect(first.center).toBe(false);
    expect(first.centroid).toEqual({ x: 15, y: 30 });

    // Second tap within 400ms centers camera on centroid
    const second = groups.recall(1, state.entities, 1, 1200);
    expect(second.ids).toEqual([v1.id, v2.id]);
    expect(second.center).toBe(true);
    expect(second.centroid).toEqual({ x: 15, y: 30 });

    // Tap after window does not center
    const late = groups.recall(1, state.entities, 1, 2000);
    expect(late.center).toBe(false);

    // Dead member is pruned automatically on recall
    v1.dead = true;
    const pruned = groups.recall(1, state.entities, 1, 2100);
    expect(pruned.ids).toEqual([v2.id]);
    expect(pruned.center).toBe(true);
    expect(pruned.centroid).toEqual({ x: 20, y: 40 });

    // Clear resets all groups
    groups.clear();
    expect(groups.recall(1, state.entities, 1, 2200)).toEqual({ ids: [], center: false });
  });

  it('parses digits 1..9 even under Shift symbols and ignores Alt or 0', () => {
    expect(controlGroupDigit({ key: '1', code: 'Digit1', altKey: false })).toBe(1);
    expect(controlGroupDigit({ key: '!', code: 'Digit1', altKey: false })).toBe(1);
    expect(controlGroupDigit({ key: '9', code: 'Digit9', altKey: false })).toBe(9);
    expect(controlGroupDigit({ key: '0', code: 'Digit0', altKey: false })).toBeUndefined();
    expect(controlGroupDigit({ key: '1', code: 'Digit1', altKey: true })).toBeUndefined();
  });

  it('cycles idle villagers and supports Shift+. select-all', () => {
    const state = createGame(12);
    const idleVils = state.entities.filter(e => isIdleVillager(e, 1));
    expect(idleVils.length).toBeGreaterThanOrEqual(3);

    const first = cycleEntities(idleVils, [], false)!;
    expect(first.ids).toEqual([idleVils[0].id]);
    const second = cycleEntities(idleVils, first.ids, false)!;
    expect(second.ids).toEqual([idleVils[1].id]);
    const all = cycleEntities(idleVils, [], true)!;
    expect(all.ids).toEqual(idleVils.map(e => e.id));
  });

  it('cycles idle military excluding villagers, trade, fishing ships, kings and animals', () => {
    const state = createGame(13);
    const militia = addEntity(state, 'militia', 1, 12, 12);
    const archer = addEntity(state, 'archer', 1, 14, 14);
    const busyKnight = addEntity(state, 'knight', 1, 16, 16);
    busyKnight.order = { kind: 'move', target: { x: 20, y: 20 } };
    addEntity(state, 'trade-cart', 1, 18, 18);
    addEntity(state, 'fishing-ship', 1, 20, 20);
    addEntity(state, 'king', 1, 22, 22);
    addEntity(state, 'sheep', 1, 24, 24);

    const idleMil = state.entities.filter(e => isIdleMilitary(e, 1));
    // Starting scout-cavalry + militia + archer
    expect(idleMil.map(e => e.kind)).toContain('scout-cavalry');
    expect(idleMil.map(e => e.id)).toContain(militia.id);
    expect(idleMil.map(e => e.id)).toContain(archer.id);
    expect(idleMil.map(e => e.id)).not.toContain(busyKnight.id);
    expect(idleMil.every(e => !['villager', 'trade-cart', 'fishing-ship', 'king', 'sheep'].includes(e.kind))).toBe(true);

    const step1 = cycleEntities(idleMil, [], false)!;
    const step2 = cycleEntities(idleMil, step1.ids, false)!;
    expect(step2.ids[0]).not.toBe(step1.ids[0]);
    const all = cycleEntities(idleMil, [], true)!;
    expect(all.ids).toEqual(idleMil.map(e => e.id));
  });

  it('cycles multiple Town Centers on H and selects all on Shift+H', () => {
    const state = createGame(14);
    const tc1 = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tc2 = addEntity(state, 'town-center', 1, 40, 40);

    const first = cycleTownCenters(state.entities, 1, [], false)!;
    expect(first.ids).toEqual([tc1.id]);
    const second = cycleTownCenters(state.entities, 1, first.ids, false)!;
    expect(second.ids).toEqual([tc2.id]);
    const wrap = cycleTownCenters(state.entities, 1, second.ids, false)!;
    expect(wrap.ids).toEqual([tc1.id]);

    const all = cycleTownCenters(state.entities, 1, [], true)!;
    expect(all.ids).toEqual([tc1.id, tc2.id]);
  });
});

describe('control group badges, append rules and pruning', () => {
  const ent = (id: number, kind: Entity['kind'], x: number, y: number, owner = 1, dead = false) =>
    ({ id, kind, position: { x, y }, owner, dead });

  afterEach(() => { vi.unstubAllGlobals(); });

  it('appends without duplicates and never mixes buildings with units', () => {
    const groups = new ControlGroups();
    const entities = [
      ent(1, 'archer', 10, 10), ent(2, 'archer', 12, 10), ent(3, 'knight', 14, 10),
      ent(40, 'barracks', 20, 20), ent(41, 'archery-range', 25, 20),
    ];
    groups.assign(2, [1, 2], entities, 1);
    expect(groups.append(2, [2, 3, 40], entities, 1)).toEqual([1, 2, 3]);
    groups.assign(4, [40], entities, 1);
    expect(groups.append(4, [40, 41, 1], entities, 1)).toEqual([40, 41]);
  });

  it('reports the lowest group for portrait badges and prunes dead members', () => {
    const groups = new ControlGroups();
    const entities = [ent(7, 'villager', 5, 5), ent(8, 'villager', 6, 5)];
    groups.assign(5, [7, 8], entities, 1);
    groups.assign(2, [7], entities, 1);
    expect(groups.groupOf(7)).toBe(2);
    expect(groups.groupOf(8)).toBe(5);
    entities[1].dead = true;
    groups.prune(entities, 1);
    expect(groups.groupOf(8)).toBeUndefined();
    expect(groups.membersOf(5)).toEqual([7]);
  });

  it('centres only on a double-tap inside the window, using a fresh window afterwards', () => {
    const groups = new ControlGroups();
    const entities = [ent(1, 'knight', 10, 20), ent(2, 'knight', 30, 40), ent(3, 'knight', 99, 99, 1, true)];
    groups.assign(3, [1, 2, 3], entities, 1);
    expect(groups.recall(3, entities, 1, 1000).center).toBe(false);
    const second = groups.recall(3, entities, 1, 1000 + CONTROL_GROUP_DOUBLE_TAP_MS - 50);
    expect(second).toEqual({ ids: [1, 2], center: true, centroid: { x: 20, y: 30 } });
    expect(groups.recall(3, entities, 1, 2000).center).toBe(false);
    expect(groups.recall(3, entities, 1, 2000 + CONTROL_GROUP_DOUBLE_TAP_MS + 10).center).toBe(false);
  });

  it('builds the portrait badge with DOM text only and ignores out-of-range groups', () => {
    const appended: unknown[] = [];
    const attrs = new Map<string, string>();
    const created: { className: string; textContent: string }[] = [];
    vi.stubGlobal('document', {
      createElement: () => {
        const node = { className: '', textContent: '', setAttribute: (k: string, v: string) => { attrs.set(k, v); } };
        created.push(node);
        return node;
      },
    });
    const container = { appendChild: (node: unknown) => { appended.push(node); } } as unknown as Element;
    expect(attachControlGroupBadge(container, 2)).toBeDefined();
    expect(created[0]).toMatchObject({ className: 'control-group-badge', textContent: '2' });
    expect(attrs.get('aria-label')).toBe('Control group 2');
    expect(attachControlGroupBadge(container, undefined)).toBeUndefined();
    expect(attachControlGroupBadge(container, 0)).toBeUndefined();
    expect(attachControlGroupBadge(container, 10)).toBeUndefined();
    expect(appended).toHaveLength(1);
  });
});
