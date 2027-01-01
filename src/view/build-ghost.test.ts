import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { createGame } from '../sim/game';
import { createFootprint, ELEVATION_PIXELS, updateFootprint } from './world';
import { worldToIso } from './iso';
import { playerFor } from '../sim/army-teams';
import {
  evaluatePlacementGhost,
  evaluateWallDragPreview,
  GHOST_ILLEGAL_TINT,
  GHOST_LEGAL_TINT,
} from './build-ghost';

describe('building placement ghost, wall-drag affordability and sloped draping', () => {
  it('reports concrete refusal reasons for missing prerequisites, steep hills, and insufficient wood', () => {
    const state = createGame(51);
    state.entities = state.entities.filter(e => e.owner !== 0);
    state.terrain.fill(0);
    state.elevation.fill(0);
    playerFor(state, 1).wood = 500;
    const clear = { x: 40.5, y: 40.5 };

    // Farm requires a Mill (#405)
    const noMill = evaluatePlacementGhost(state, 1, 'farm', clear);
    expect(noMill.legal).toBe(false);
    expect(noMill.tint).toBe(GHOST_ILLEGAL_TINT);
    expect(noMill.reason).toMatch(/Mill/i);

    // Steep hill (elevation jump 0 -> 2) rejects Barracks with elevation reason
    for (let y = 53; y <= 55; y++) state.elevation[y * state.width + 33] = 2;
    const steep = evaluatePlacementGhost(state, 1, 'barracks', { x: 34.5, y: 54.5 });
    expect(steep.legal).toBe(false);
    expect(steep.tint).toBe(GHOST_ILLEGAL_TINT);
    expect(steep.reason).toBe('placement is on unsuitable elevation');

    // Legal clear ground with sufficient wood -> green
    const ok = evaluatePlacementGhost(state, 1, 'house', clear);
    expect(ok).toEqual({ legal: true, tint: GHOST_LEGAL_TINT });

    // Zero wood -> red with resource notice
    playerFor(state, 1).wood = 0;
    const broke = evaluatePlacementGhost(state, 1, 'house', clear);
    expect(broke.legal).toBe(false);
    expect(broke.tint).toBe(GHOST_ILLEGAL_TINT);
    expect(broke.reason).toBe('not enough wood');
  });

  it('tints wall-drag preview tiles red once cumulative wood cost exceeds stock', () => {
    const state = createGame(52);
    state.entities = state.entities.filter(e => e.owner !== 0);
    state.terrain.fill(0);
    state.elevation.fill(0);
    // Set wood to afford exactly 3 palisade wall segments
    const wallCost = state.rules.buildings['palisade-wall'].cost.wood;
    playerFor(state, 1).wood = wallCost * 3;
    const tiles = [
      { x: 40.5, y: 40.5 },
      { x: 41.5, y: 40.5 },
      { x: 42.5, y: 40.5 },
      { x: 43.5, y: 40.5 },
      { x: 44.5, y: 40.5 },
    ];
    const preview = evaluateWallDragPreview(state, 1, 'palisade-wall', tiles);
    expect(preview.map(p => p.affordable)).toEqual([true, true, true, false, false]);
    expect(preview.map(p => p.tint)).toEqual([
      GHOST_LEGAL_TINT, GHOST_LEGAL_TINT, GHOST_LEGAL_TINT, GHOST_ILLEGAL_TINT, GHOST_ILLEGAL_TINT,
    ]);
    expect(preview[3].reason).toBe('not enough wood');
  });

  it('drapes ghost footprint vertices onto sloped terrain elevation relative to center', () => {
    const state = createGame(53);
    state.elevation.fill(0);
    // Elevate the +x half (x >= 31) to elevation 1, creating a gentle slope across x = 30.5
    for (let y = 25; y <= 35; y++) {
      for (let x = 31; x <= 35; x++) {
        state.elevation[y * state.width + x] = 1;
      }
    }
    const target = { x: 30.5, y: 30.5 };
    const half = { x: 1.5, y: 1.5 };
    const mesh = createFootprint(half);

    updateFootprint(mesh, half, { state, position: target });
    const slopedPos = (mesh.geometry.getAttribute('position') as THREE.BufferAttribute).array;
    const vertices: { x: number; y: number }[] = [];
    for (let i = 0; i < slopedPos.length; i += 3) vertices.push({ x: slopedPos[i], y: slopedPos[i + 1] });
    const has = (flat: { x: number; y: number }, lift: number) =>
      vertices.some(v => Math.abs(v.x - flat.x) < 1e-3 && Math.abs(v.y - (flat.y + lift)) < 0.05);

    // Corner (+x, -y) and (+x, +y) sit on elevation 1 (x >= 31); (-x, ...) stay on 0. The
    // draped vertices must carry exactly the hill lift relative to the flat footprint.
    expect(has(worldToIso(1.5, -1.5), ELEVATION_PIXELS)).toBe(true);
    expect(has(worldToIso(1.5, 1.5), ELEVATION_PIXELS)).toBe(true);
    expect(has(worldToIso(-1.5, -1.5), 0)).toBe(true);
    expect(has(worldToIso(-1.5, 1.5), 0)).toBe(true);
  });
});
