import { describe, expect, it } from 'vitest';
import { applyCommand, createGame } from '../sim/game';
import { elevatedWorldToIso, ELEVATION_PIXELS, interpolatedElevationAt } from './world';
import { worldToIso } from './iso';
import { collectQueuedWaypoints } from './waypoint-flags';

describe('Shift-queued waypoint flags and elevated rally-point alignment', () => {
  it('stays empty for idle or single-order units without a queued route', () => {
    const state = createGame(41);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    expect(collectQueuedWaypoints(state, 1, [villager.id])).toEqual({ markers: [], segments: [] });

    applyCommand(state, { kind: 'order', player: 1, entityIds: [villager.id], target: { x: 20, y: 20 } });
    expect(collectQueuedWaypoints(state, 1, [villager.id])).toEqual({ markers: [], segments: [] });
  });

  it('extracts active order + queued waypoints in order and clears when deselected or stopped', () => {
    const state = createGame(42);
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const p1 = { x: villager.position.x + 4, y: villager.position.y };
    const p2 = { x: villager.position.x + 8, y: villager.position.y + 2 };
    const p3 = { x: villager.position.x + 12, y: villager.position.y + 4 };

    applyCommand(state, { kind: 'order', player: 1, entityIds: [villager.id], target: p1 });
    applyCommand(state, { kind: 'order', player: 1, entityIds: [villager.id], target: p2, queue: true });
    applyCommand(state, { kind: 'order', player: 1, entityIds: [villager.id], target: p3, queue: true });

    const plan = collectQueuedWaypoints(state, 1, [villager.id]);
    expect(plan.markers).toEqual([
      { point: p1, index: 0, build: false },
      { point: p2, index: 1, build: false },
      { point: p3, index: 2, build: false },
    ]);
    expect(plan.segments).toEqual([
      { from: villager.position, to: p1 },
      { from: p1, to: p2 },
      { from: p2, to: p3 },
    ]);

    // Clearing selection immediately hides all markers
    expect(collectQueuedWaypoints(state, 1, [])).toEqual({ markers: [], segments: [] });

    // Stopping the unit clears its queue and markers
    applyCommand(state, { kind: 'stop', player: 1, entityIds: [villager.id] });
    expect(collectQueuedWaypoints(state, 1, [villager.id])).toEqual({ markers: [], segments: [] });
  });

  it('deduplicates shared waypoint flags across multi-selected units and preserves build tags', () => {
    const state = createGame(43);
    const villagers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager').slice(0, 2);
    const targetA = { x: villagers[0].position.x + 5, y: villagers[0].position.y };
    const targetB = { x: villagers[0].position.x + 9, y: villagers[0].position.y + 3 };

    applyCommand(state, { kind: 'order', player: 1, entityIds: villagers.map(v => v.id), target: targetA });
    applyCommand(state, { kind: 'order', player: 1, entityIds: villagers.map(v => v.id), target: targetB, queue: true });
    // Mark second queued entry as a Shift-placed build site
    for (const v of villagers) {
      v.orderQueue!.push({ target: { x: targetB.x + 2, y: targetB.y }, build: true });
    }

    const plan = collectQueuedWaypoints(state, 1, villagers.map(v => v.id));
    // Shared flags deduplicated to 3 unique markers, while both units contribute 3 segments each (6 total)
    expect(plan.markers).toHaveLength(3);
    expect(plan.markers[2].build).toBe(true);
    expect(plan.segments).toHaveLength(6);
  });

  it('lifts both waypoint flags and rally flags identically onto elevated hill tiles', () => {
    const state = createGame(44);
    const hx = 30;
    const hy = 30;
    // Create a flat 3x3 plateau at elevation 2 around (30, 30)
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        state.elevation[(hy + dy) * state.width + (hx + dx)] = 2;
      }
    }
    const flat = worldToIso(hx + 0.5, hy + 0.5);
    const elevated = elevatedWorldToIso(state, hx + 0.5, hy + 0.5);
    const rallyHeight = interpolatedElevationAt(state, hx + 0.5, hy + 0.5) * ELEVATION_PIXELS;
    expect(rallyHeight).toBeCloseTo(2 * ELEVATION_PIXELS, 5);
    expect(elevated.x).toBeCloseTo(flat.x, 5);
    expect(elevated.y).toBeCloseTo(flat.y + rallyHeight, 5);
  });
});
