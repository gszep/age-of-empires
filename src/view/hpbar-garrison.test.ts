import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import type { Entity } from '../sim/types';
import {
  clamp01,
  computeStatusBar,
  HP_COLOR_HIGH,
  HP_COLOR_LOW,
  HP_COLOR_MID,
  StatusBarOverlay,
  TALL_ENTITY_MIN_OFFSET_Y,
  UNPACKED_TREBUCHET_MIN_OFFSET_Y,
} from './hpbar-garrison';

describe('battlefield health bars, build progress and garrison indicator pips', () => {
  it('hides bars on full-HP unselected entities and shows on selected, hovered, damaged or incomplete', () => {
    const state = createGame(61);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;

    // Full HP, unselected, unhovered -> hidden
    expect(computeStatusBar(villager, false, false, false)).toBeUndefined();

    // Selected -> visible, green, full fraction
    const selected = computeStatusBar(villager, true, false, false)!;
    expect(selected.showBar).toBe(true);
    expect(selected.hpFraction).toBe(1);
    expect(selected.hpColor).toBe(HP_COLOR_HIGH);

    // Hovered -> visible
    expect(computeStatusBar(villager, false, true, false)?.showBar).toBe(true);

    // Show-all toggle -> visible
    expect(computeStatusBar(villager, false, false, true)?.showBar).toBe(true);

    // Damaged -> visible with appropriate color thresholds
    villager.hp = villager.maxHp * 0.4;
    const mid = computeStatusBar(villager, false, false, false)!;
    expect(mid.showBar).toBe(true);
    expect(mid.hpColor).toBe(HP_COLOR_MID);

    villager.hp = villager.maxHp * 0.2;
    const low = computeStatusBar(villager, false, false, false)!;
    expect(low.hpColor).toBe(HP_COLOR_LOW);

    // Incomplete foundation -> visible with clamped buildProgress
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    tc.buildProgress = 0.65;
    const foundation = computeStatusBar(tc, false, false, false)!;
    expect(foundation.showBar).toBe(true);
    expect(foundation.buildProgress).toBeCloseTo(0.65, 5);
  });

  it('guarantees zero NaN, negative or >1 overflow widths on malformed HP/progress values', () => {
    expect(clamp01(NaN)).toBe(0);
    expect(clamp01(-10)).toBe(0);
    expect(clamp01(2.5)).toBe(1);

    const base: Entity = {
      id: 999,
      kind: 'militia',
      owner: 1,
      position: { x: 10, y: 10 },
      hp: -25,
      maxHp: 45,
      radius: 0.3,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const neg = computeStatusBar(base, true)!;
    expect(neg.hpFraction).toBe(0);
    expect(neg.width).toBeGreaterThan(0);

    const over = computeStatusBar({ ...base, hp: 9999, buildProgress: 3.2 }, true)!;
    expect(over.hpFraction).toBe(1);
    expect(over.buildProgress).toBe(1);

    const nanHp = computeStatusBar({ ...base, hp: Number.NaN }, true)!;
    expect(nanHp.hpFraction).toBe(0);
    expect(Number.isFinite(nanHp.width)).toBe(true);

    expect(computeStatusBar({ ...base, maxHp: 0 }, true)).toBeUndefined();
    expect(computeStatusBar({ ...base, dead: true }, true)).toBeUndefined();
  });

  it('renders garrison pip indicators on occupied TCs and rams even when full-HP and unselected', () => {
    const state = createGame(62);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    tc.garrison = [villager];

    // Full HP, unselected, occupied TC -> shows garrison pip without cluttering HP bar
    const spec = computeStatusBar(tc, false, false, false)!;
    expect(spec.showGarrisonPip).toBe(true);
    expect(spec.showBar).toBe(false);
    expect(spec.garrisonCount).toBe(1);

    // Overlay renders and clears cleanly in Node
    const overlay = new StatusBarOverlay();
    overlay.update(state, 1, [], e => e.position, false);
    expect(overlay.activeCount()).toBe(1);
    overlay.clear();
    expect(overlay.activeCount()).toBe(0);
    overlay.dispose();
  });

  it('gives tall towers, castles, and unpacked trebuchets vertical HP-bar clearance above their sprites (P2-4, #466)', () => {
    const state = createGame(466);
    const make = (kind: Entity['kind'], radius: number, extra: Partial<Entity> = {}): Entity => ({
      id: state.nextId++, kind, owner: 1, position: { x: 20, y: 20 },
      hp: 500, maxHp: 1000, radius, activity: 'idle', order: { kind: 'idle' },
      ...extra,
    });

    // Completed towers & castle clear both Britons and Inca sprite heights (no clipping across door/wall!).
    for (const [kind, radius] of [
      ['watch-tower', 0.5],
      ['guard-tower', 0.5],
      ['keep', 0.5],
      ['bombard-tower', 0.5],
      ['outpost', 0.5],
      ['castle', 2.0],
    ] as const) {
      const standing = computeStatusBar(make(kind, radius), true)!;
      expect(standing.offsetY, kind).toBeGreaterThanOrEqual(TALL_ENTITY_MIN_OFFSET_Y[kind]!);
      // Foundations stay low near scaffolding until completed.
      const foundation = computeStatusBar(make(kind, radius, { buildProgress: 0.3 }), true)!;
      expect(foundation.offsetY, `${kind} foundation`).toBeLessThan(TALL_ENTITY_MIN_OFFSET_Y[kind]!);
    }

    // Unpacked trebuchet clears its 110px A-frame, while packed trebuchet keeps compact unit offset.
    const packed = computeStatusBar(make('trebuchet', 0.5, { unpacked: false }), true)!;
    const unpacked = computeStatusBar(make('trebuchet', 0.5, { unpacked: true }), true)!;
    expect(packed.offsetY).toBe(34);
    expect(unpacked.offsetY).toBe(UNPACKED_TREBUCHET_MIN_OFFSET_Y);
    expect(unpacked.offsetY).toBeGreaterThan(110);

    // Optional measured spriteTopY lifts further when taller and safely ignores invalid values.
    const tower = make('watch-tower', 0.5);
    expect(computeStatusBar(tower, true, false, false, 240)!.offsetY).toBe(248);
    expect(computeStatusBar(tower, true, false, false, Number.NaN)!.offsetY).toBe(TALL_ENTITY_MIN_OFFSET_Y['watch-tower']);
    expect(computeStatusBar(tower, true, false, false, -50)!.offsetY).toBe(TALL_ENTITY_MIN_OFFSET_Y['watch-tower']);

    // StatusBarOverlay honors optional spriteTopOf callback on positioned bar group.
    state.entities = [tower];
    const overlay = new StatusBarOverlay();
    overlay.update(state, 1, [tower.id], e => e.position, true, undefined, false, () => 260);
    expect(overlay.activeCount()).toBe(1);
    const barGroup = overlay.group.children[0]!;
    const liftedY = barGroup.position.y;
    overlay.update(state, 1, [tower.id], e => e.position, true);
    const defaultY = barGroup.position.y;
    expect(liftedY - defaultY).toBe((260 + 8) - TALL_ENTITY_MIN_OFFSET_Y['watch-tower']!);
    overlay.dispose();
  });
});
