import { describe, expect, it } from 'vitest';
import * as THREE from 'three/webgpu';
import { createGame } from '../sim/game';
import type { Entity, GameState, Point } from '../sim/types';
import {
  contextTargets,
  entityInIsoMarquee,
  isoPointToScreen,
  marqueeBoxStyle,
  marqueeScreenRect,
  marqueeSelectEntities,
  marqueeSelectInScreenRect,
  pickTarget,
  sameKindOnScreen,
  screenRectToIsoRect,
  spriteHitBoxes,
} from './selection';
import { visibilityFor } from '../sim/army-teams';
import { elevatedWorldToIso, ELEVATION_PIXELS } from './world';
import { isoToWorld, worldToIso } from './iso';

/** A camera that can see a square of the map, so "on screen" is decidable. */
const window = (half: number, at: Point) => (point: Point) =>
  Math.abs(point.x - at.x) <= half && Math.abs(point.y - at.y) <= half;

const put = (state: GameState, kind: Entity['kind'], owner: Entity['owner'], at: Point): Entity => {
  const entity: Entity = {
    id: state.nextId++, kind, owner, position: { ...at },
    hp: 10, maxHp: 10, radius: 0.2, activity: 'idle', order: { kind: 'idle' },
  };
  state.entities.push(entity);
  return entity;
};

describe('clicking units on farms (#289)', () => {
  const fixture = () => {
    const state = createGame(289);
    state.entities = [];
    const farm = put(state, 'farm', 1, { x: 30.5, y: 30.5 });
    farm.radius = state.rules.buildings.farm.radius;
    const villager = put(state, 'villager', 1, farm.position);
    return { state, farm, villager };
  };
  it.each([false, true])('selects the unit over a farm but keeps context orders on the crop (reverse entity order: %s)', reverse => {
    const { state, farm, villager } = fixture();
    if (reverse) state.entities.reverse();
    const targets = () => contextTargets(state, 1);
    expect(pickTarget(targets(), villager.position, 'selection')?.id).toBe(villager.id);
    expect(pickTarget(targets(), villager.position, 'context')?.id).toBe(farm.id);
    // The exposed corner of the same field is still selectable.
    expect(pickTarget(targets(), { x: 31.7, y: 31.7 }, 'selection')?.id).toBe(farm.id);
    expect(pickTarget(targets(), { x: 40, y: 40 }, 'selection')).toBeUndefined();
  });

  it('uses interpolated positions, chooses the nearest overlapping unit, and covers foundations', () => {
    const { state, farm, villager } = fixture();
    farm.buildProgress = .5;
    const other = put(state, 'villager', 1, { x: 31, y: 30.5 });
    const drawn = { x: 30.6, y: 30.5 };
    villager.position = { x: 40, y: 40 };
    const position = (entity: { id: number; position: Point }) => entity.id === villager.id ? drawn : entity.position;
    expect(pickTarget(contextTargets(state, 1), farm.position, 'selection', position)?.id).toBe(villager.id);
    expect(pickTarget(contextTargets(state, 1), other.position, 'selection', position)?.id).toBe(other.id);
  });

  it('respects visibility and allows inspection of visible enemy units over farms', () => {
    const { state, farm, villager } = fixture();
    villager.owner = 2;
    visibilityFor(state, 1).visible.fill(0);
    expect(pickTarget(contextTargets(state, 1), farm.position, 'selection')?.id).toBe(farm.id);
    visibilityFor(state, 1).visible[30 * state.width + 30] = 1;
    expect(pickTarget(contextTargets(state, 1), farm.position, 'selection')?.id).toBe(villager.id);
    villager.dead = true;
    expect(pickTarget(contextTargets(state, 1), farm.position, 'selection')?.id).toBe(farm.id);
  });

  it('leaves carcasses accessible beneath workers and does not prefer units over ordinary buildings', () => {
    const { state, farm, villager } = fixture();
    farm.kind = 'sheep'; farm.owner = 0; farm.radius = .4;
    farm.dead = true; farm.amount = 50; farm.resourceKind = 'food';
    expect(pickTarget(contextTargets(state, 1, true), farm.position, 'selection')?.id).toBe(farm.id);
    expect(pickTarget(contextTargets(state, 1, true), farm.position, 'context')?.id).toBe(farm.id);
    farm.amount = 0;
    expect(pickTarget(contextTargets(state, 1, true), farm.position, 'selection')?.id).toBe(villager.id);
    farm.kind = 'town-center'; farm.dead = false; farm.radius = 2;
    expect(pickTarget(contextTargets(state, 1, true), farm.position, 'selection')?.id).toBe(farm.id);
  });

  it('uses the saved position for remembered resources rather than a hidden live interpolation', () => {
    const { farm } = fixture();
    farm.kind = 'resource'; farm.owner = 0;
    expect(pickTarget([{ entity: farm, remembered: true }], farm.position, 'selection',
      () => ({ x: 100, y: 100 }))?.id).toBe(farm.id);
  });
});

describe('what a double-click takes', () => {
  it('takes every one of that kind that can be seen, and none that cannot', () => {
    const state = createGame(150);
    state.entities = [];
    const here = put(state, 'militia', 1, { x: 50, y: 50 });
    put(state, 'militia', 1, { x: 52, y: 51 });
    const far = put(state, 'militia', 1, { x: 90, y: 90 });
    const other = put(state, 'archer', 1, { x: 51, y: 50 });
    const taken = sameKindOnScreen(state.entities, here, 1, window(10, { x: 50, y: 50 }));
    expect(taken).toHaveLength(2);
    expect(taken.map(e => e.id)).toContain(here.id);
    expect(taken.map(e => e.id)).not.toContain(far.id);
    expect(taken.map(e => e.id)).not.toContain(other.id);
  });

  it('leaves the dead out of it', () => {
    const state = createGame(151);
    state.entities = [];
    const here = put(state, 'militia', 1, { x: 50, y: 50 });
    const fallen = put(state, 'militia', 1, { x: 51, y: 50 });
    fallen.dead = true;
    expect(sameKindOnScreen(state.entities, here, 1, window(10, { x: 50, y: 50 })))
      .toEqual([here]);
  });

  it('does not group somebody else\'s units, or a building, or a tree', () => {
    const state = createGame(152);
    state.entities = [];
    const theirs = put(state, 'militia', 2, { x: 50, y: 50 });
    put(state, 'militia', 2, { x: 51, y: 50 });
    expect(sameKindOnScreen(state.entities, theirs, 1, window(10, { x: 50, y: 50 })))
      .toEqual([theirs]);

    const house = put(state, 'house', 1, { x: 60, y: 60 });
    put(state, 'house', 1, { x: 62, y: 60 });
    expect(sameKindOnScreen(state.entities, house, 1, window(10, { x: 60, y: 60 })))
      .toEqual([house]);

    const tree = put(state, 'resource', 0, { x: 70, y: 70 });
    expect(sameKindOnScreen(state.entities, tree, 1, window(10, { x: 70, y: 70 })))
      .toEqual([tree]);
  });

  it('always includes the one that was clicked', () => {
    // The camera can move between the click and the answer; the unit under the
    // pointer is in the selection whatever the window says.
    const state = createGame(153);
    state.entities = [];
    const here = put(state, 'militia', 1, { x: 50, y: 50 });
    put(state, 'militia', 1, { x: 51, y: 50 });
    const taken = sameKindOnScreen(state.entities, here, 1, window(10, { x: 200, y: 200 }));
    expect(taken.map(e => e.id)).toContain(here.id);
  });
});

describe('AoE2:DE marquee box-select priority and modifiers', () => {
  const allInBox = () => true;

  it('selects military only over mixed military + villagers + buildings, and villagers when no military are inside', () => {
    const state = createGame(160);
    state.entities = [];
    const militia = put(state, 'militia', 1, { x: 50, y: 50 });
    const archer = put(state, 'archer', 1, { x: 51, y: 50 });
    const villager = put(state, 'villager', 1, { x: 52, y: 50 });
    const house = put(state, 'house', 1, { x: 53, y: 50 });
    const enemy = put(state, 'militia', 2, { x: 54, y: 50 });

    // Mixed box -> military only (never pulls villagers, buildings, or enemies)
    expect(marqueeSelectEntities(state.entities, 1, allInBox)).toEqual([militia.id, archer.id]);

    // Eco-only box (excluding military) -> selects villager, still excludes building
    expect(marqueeSelectEntities(state.entities, 1, e => e.position.x >= 52)).toEqual([villager.id]);
    expect(house.id).not.toBe(villager.id);
    expect(enemy.owner).toBe(2);
  });

  it('supports Alt+box for economic units only and Ctrl+box for military units only', () => {
    const state = createGame(161);
    state.entities = [];
    const militia = put(state, 'militia', 1, { x: 50, y: 50 });
    const villager = put(state, 'villager', 1, { x: 51, y: 50 });
    const cart = put(state, 'trade-cart', 1, { x: 52, y: 50 });

    // Alt+box over mixed -> villagers + trade carts only
    expect(marqueeSelectEntities(state.entities, 1, allInBox, { altKey: true }))
      .toEqual([villager.id, cart.id]);

    // Alt+box over military only -> empty
    expect(marqueeSelectEntities(state.entities, 1, e => e.id === militia.id, { altKey: true }))
      .toEqual([]);

    // Ctrl+box over mixed -> military only
    expect(marqueeSelectEntities(state.entities, 1, allInBox, { ctrlKey: true }))
      .toEqual([militia.id]);

    // Ctrl+box over villagers only -> empty (does NOT fall back to villagers)
    expect(marqueeSelectEntities(state.entities, 1, e => e.id !== militia.id, { ctrlKey: true }))
      .toEqual([]);

    // Ctrl+Shift+box (Linux WM-safe alias for Alt+box) -> economic units only, does not append currentIds
    expect(marqueeSelectEntities(state.entities, 1, allInBox, {
      ctrlKey: true,
      shiftKey: true,
      currentIds: [militia.id],
    })).toEqual([villager.id, cart.id]);

    // Ctrl+Shift+box over military only -> empty (does not retain currentIds)
    expect(marqueeSelectEntities(state.entities, 1, e => e.id === militia.id, {
      ctrlKey: true,
      shiftKey: true,
      currentIds: [militia.id],
    })).toEqual([]);
  });

  it('Shift+box adds matched units to current unit selection without mixing buildings', () => {
    const state = createGame(162);
    state.entities = [];
    const m1 = put(state, 'militia', 1, { x: 40, y: 40 });
    const m2 = put(state, 'archer', 1, { x: 50, y: 50 });
    const tc = put(state, 'town-center', 1, { x: 30, y: 30 });

    // Adding m2 to existing unit selection [m1] -> [m1, m2]
    expect(marqueeSelectEntities(state.entities, 1, e => e.id === m2.id, {
      shiftKey: true,
      currentIds: [m1.id],
    })).toEqual([m1.id, m2.id]);

    // Adding m2 when a building [tc] was selected -> drops building, keeps mobile unit [m2]
    expect(marqueeSelectEntities(state.entities, 1, e => e.id === m2.id, {
      shiftKey: true,
      currentIds: [tc.id],
    })).toEqual([m2.id]);
  });
});

describe('exact screen-space marquee drag box (#434)', () => {
  const canvasRect = { left: 0, top: 0, width: 1280, height: 800 };

  it('rejects units outside the drawn screen rect that lie inside the 45-degree isometric world AABB diamond', () => {
    const state = createGame(434);
    state.entities = [];
    state.elevation.fill(0);

    const centerWorld = { x: 50, y: 50 };
    const cameraCenter = worldToIso(centerWorld.x, centerWorld.y);
    const zoom = 1.0;

    // Drawn screen box: 120x120 px centered on (640, 400) -> [580..700] x [340..460].
    const start = { x: 580, y: 340 };
    const end = { x: 700, y: 460 };

    // Compute what the buggy 4-corner world AABB used to accept, to prove our
    // outside test units genuinely live inside the old diamond!
    const screenCornerToWorld = (cx: number, cy: number) => isoToWorld(
      (cx - canvasRect.width / 2) / zoom + cameraCenter.x,
      -((cy - canvasRect.height / 2) / zoom) + cameraCenter.y,
    );
    const corners = [
      screenCornerToWorld(start.x, start.y),
      screenCornerToWorld(end.x, end.y),
      screenCornerToWorld(start.x, end.y),
      screenCornerToWorld(end.x, start.y),
    ];
    const oldMinX = Math.min(...corners.map(c => c.x));
    const oldMaxX = Math.max(...corners.map(c => c.x));
    const oldMinY = Math.min(...corners.map(c => c.y));
    const oldMaxY = Math.max(...corners.map(c => c.y));

    const insideCenter = put(state, 'militia', 1, { x: 50, y: 50 });
    const insideEdge = put(state, 'militia', 1, { x: 49.5, y: 50.5 }); // isoX = +48 (screen 688 <= 700)
    // Far to the RIGHT of the box (screen x ~ 813 > 700), yet strictly INSIDE old world AABB!
    const farRightInDiamond = put(state, 'militia', 1, { x: 48.2, y: 51.8 });
    // Far to the LEFT of the box (screen x ~ 467 < 580), yet strictly INSIDE old world AABB!
    const farLeftInDiamond = put(state, 'militia', 1, { x: 51.8, y: 48.2 });
    // Just ABOVE the top edge (screen y ~ 314 < 340), yet strictly INSIDE old world AABB!
    const aboveTopInDiamond = put(state, 'militia', 1, { x: 48.2, y: 48.2 });
    // Just BELOW the bottom edge (screen y ~ 486 > 460), yet strictly INSIDE old world AABB!
    const belowBottomInDiamond = put(state, 'militia', 1, { x: 51.8, y: 51.8 });

    for (const outsider of [farRightInDiamond, farLeftInDiamond, aboveTopInDiamond, belowBottomInDiamond]) {
      expect(outsider.position.x).toBeGreaterThanOrEqual(oldMinX);
      expect(outsider.position.x).toBeLessThanOrEqual(oldMaxX);
      expect(outsider.position.y).toBeGreaterThanOrEqual(oldMinY);
      expect(outsider.position.y).toBeLessThanOrEqual(oldMaxY);
    }

    // All 4 drag corner orderings produce the exact same screen-space selection.
    const dragPairs: [Point, Point][] = [
      [start, end],
      [end, start],
      [{ x: end.x, y: start.y }, { x: start.x, y: end.y }],
      [{ x: start.x, y: end.y }, { x: end.x, y: start.y }],
    ];
    for (const [p0, p1] of dragPairs) {
      const selected = marqueeSelectInScreenRect(state, state.entities, 1, p0, p1, {
        cameraCenter, zoom, canvasRect,
      });
      expect(selected).toEqual([insideCenter.id, insideEdge.id]);
      expect(selected).not.toContain(farRightInDiamond.id);
      expect(selected).not.toContain(farLeftInDiamond.id);
      expect(selected).not.toContain(aboveTopInDiamond.id);
      expect(selected).not.toContain(belowBottomInDiamond.id);
    }

    // Also test a tall narrow vertical strip across different zoom levels (0.8, 1.5),
    // where world-AABB inflation is even more extreme horizontally:
    // screen x in [630..650] excludes insideEdge (x~688), farRightInDiamond (x~813),
    // and farLeftInDiamond (x~467), while selecting only units actually in [630..650] x [260..540].
    for (const z of [0.8, 1.5]) {
      const narrowStart = { x: 630, y: 260 };
      const narrowEnd = { x: 650, y: 540 };
      const selected = marqueeSelectInScreenRect(state, state.entities, 1, narrowStart, narrowEnd, {
        cameraCenter, zoom: z, canvasRect,
      });
      expect(selected).toContain(insideCenter.id);
      expect(selected).not.toContain(insideEdge.id);
      expect(selected).not.toContain(farRightInDiamond.id);
      expect(selected).not.toContain(farLeftInDiamond.id);
      // At zoom 1.5, aboveTopInDiamond (isoY offset +86.4 -> screenY = 270.4) and
      // belowBottomInDiamond (screenY = 529.6) are inside [260..540] along center X;
      // tighten Y to [370..430] to verify only insideCenter remains.
      const tightSelected = marqueeSelectInScreenRect(
        state, state.entities, 1, { x: 630, y: 370 }, { x: 650, y: 430 },
        { cameraCenter, zoom: z, canvasRect },
      );
      expect(tightSelected).toEqual([insideCenter.id]);
    }
  });

  it('projects each candidate unit with its own terrain elevation so hilly units match visual screen position', () => {
    const state = createGame(435);
    state.entities = [];
    state.elevation.fill(0);

    // Raise a plateau around (52, 52) by +4 elevation tiles (+96 iso px upward on screen)
    // and around (48, 48) by +4 elevation tiles.
    for (let dy = -2; dy <= 2; dy++) {
      for (let dx = -2; dx <= 2; dx++) {
        state.elevation[(52 + dy) * state.width + (52 + dx)] = 4;
        state.elevation[(48 + dy) * state.width + (48 + dx)] = 4;
      }
    }

    const cameraCenter = worldToIso(50, 50);
    const zoom = 0.8;
    // Screen box tightly around screen center: [590..690] x [360..440]
    const start = { x: 590, y: 360 };
    const end = { x: 690, y: 440 };

    // Unit on hill at (52, 52):
    // Flat isoY = -(104)*24 = -2496 (96 px below cameraCenter.y = -2400 -> screenY = 476.8, OUTSIDE bottom 440).
    // Elevated isoY = -2496 + 4 * ELEVATION_PIXELS (24) = -2400 -> screenY = 400.0, DEAD CENTER inside [360..440]!
    const raisedIntoBox = put(state, 'archer', 1, { x: 52, y: 52 });
    const raisedScreen = isoPointToScreen(
      elevatedWorldToIso(state, raisedIntoBox.position.x, raisedIntoBox.position.y),
      cameraCenter, zoom, canvasRect.width, canvasRect.height,
    );
    expect(ELEVATION_PIXELS).toBe(24);
    expect(raisedScreen.y).toBeCloseTo(400, 4);

    // Unit on hill at (48, 48):
    // Flat isoY = -2304 (screenY = 323.2), elevated isoY = -2208 (screenY = 246.4 -> well ABOVE top 360!).
    const raisedAboveBox = put(state, 'archer', 1, { x: 48, y: 48 });
    // Unit on hill at (50, 50) flat = 400; raise (49.5, 49.5) by +4 so flat screenY = 380.8 (would be inside flat!),
    // but elevated screenY = 380.8 - 96 * 0.8 = 304.0 (strictly ABOVE top 360!).
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        state.elevation[(49 + dy) * state.width + (49 + dx)] = 4;
      }
    }
    const pushedOutByHill = put(state, 'archer', 1, { x: 49.5, y: 49.5 });
    const pushedScreen = isoPointToScreen(
      elevatedWorldToIso(state, pushedOutByHill.position.x, pushedOutByHill.position.y),
      cameraCenter, zoom, canvasRect.width, canvasRect.height,
    );
    expect(pushedScreen.y).toBeLessThan(360);

    const selected = marqueeSelectInScreenRect(state, state.entities, 1, start, end, {
      cameraCenter, zoom, canvasRect,
    });
    expect(selected).toEqual([raisedIntoBox.id]);
    expect(selected).not.toContain(raisedAboveBox.id);
    expect(selected).not.toContain(pushedOutByHill.id);
  });

  it('intersects sprite hit boxes accurately and aligns #selection-box coordinates with non-zero canvas & offset-parent origins', () => {
    const state = createGame(436);
    state.entities = [];
    state.elevation.fill(0);

    // Canvas offset inside an outer container at (120, 48).
    const offsetCanvas = { left: 120, top: 48, width: 1000, height: 700 };
    const offsetParent = { left: 20, top: 8 };
    const cameraCenter = worldToIso(50, 50);
    const zoom = 1.0;

    // Unit at (50, 50) projects to canvas-local (500, 350) -> client (620, 398).
    // Its body sprite is 20x40 extending upward from feet: iso center (0, -2380), top -2360, bottom -2400.
    const villager = put(state, 'villager', 1, { x: 50, y: 50 });
    const bodyMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial());
    bodyMesh.visible = true;
    bodyMesh.position.set(0, -2380, 0);
    bodyMesh.scale.set(20, 40, 1);
    const boxes = spriteHitBoxes({ body: { mesh: bodyMesh }, annexes: [] });

    // Drag across the villager's head/shoulders ONLY (client y 360..385 -> canvas y 312..337 -> isoY -2362..-2387),
    // stopping 13px above the villager's feet (canvas y 350)!
    const headStart = { x: 605, y: 360 };
    const headEnd = { x: 635, y: 385 };
    const style = marqueeBoxStyle(headStart, headEnd, offsetCanvas, offsetParent);
    expect(style.left).toBe(585); // client 605 - parent 20
    expect(style.top).toBe(352);  // client 360 - parent 8
    expect(style.width).toBe(30);
    expect(style.height).toBe(25);
    expect(style.screenRect).toEqual(marqueeScreenRect(headStart, headEnd, offsetCanvas));

    const hitByHead = marqueeSelectInScreenRect(state, state.entities, 1, headStart, headEnd, {
      cameraCenter,
      zoom,
      canvasRect: offsetCanvas,
      spriteBoxes: e => (e.id === villager.id ? boxes : undefined),
    });
    expect(hitByHead).toEqual([villager.id]);

    // Drag strictly to the right of the sprite box (sprite right edge is isoX = +10 -> client 630; drag 632..680).
    const missedRight = marqueeSelectInScreenRect(
      state, state.entities, 1, { x: 632, y: 350 }, { x: 680, y: 410 },
      {
        cameraCenter,
        zoom,
        canvasRect: offsetCanvas,
        spriteBoxes: e => (e.id === villager.id ? boxes : undefined),
      },
    );
    expect(missedRight).toEqual([]);

    // Direct iso rect sanity check: sprite box overlap vs miss.
    const isoRect = screenRectToIsoRect({ left: 495, right: 505, top: 315, bottom: 330 }, cameraCenter, zoom, 1000, 700);
    expect(entityInIsoMarquee({ x: 0, y: -2400 }, isoRect, boxes)).toBe(true);
    expect(entityInIsoMarquee({ x: 0, y: -2400 }, isoRect, undefined)).toBe(false);
  });

  it('preserves military-priority and Alt/Ctrl/Shift modifiers through marqueeSelectInScreenRect', () => {
    const state = createGame(437);
    state.entities = [];
    state.elevation.fill(0);
    const cameraCenter = worldToIso(50, 50);
    const militia = put(state, 'militia', 1, { x: 50, y: 50 });
    const villager = put(state, 'villager', 1, { x: 50.1, y: 50.1 });
    const outsideMilitia = put(state, 'militia', 1, { x: 48.2, y: 51.8 }); // inside old diamond, outside screen rect

    const ctx = { cameraCenter, zoom: 1.0, canvasRect };
    expect(marqueeSelectInScreenRect(state, state.entities, 1, { x: 580, y: 340 }, { x: 700, y: 460 }, ctx))
      .toEqual([militia.id]);
    expect(marqueeSelectInScreenRect(state, state.entities, 1, { x: 580, y: 340 }, { x: 700, y: 460 }, ctx, { altKey: true }))
      .toEqual([villager.id]);
    expect(marqueeSelectInScreenRect(state, state.entities, 1, { x: 580, y: 340 }, { x: 700, y: 460 }, ctx, {
      shiftKey: true, currentIds: [outsideMilitia.id],
    })).toEqual([outsideMilitia.id, militia.id]);
  });
});
