import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { applyCommand, createGame, planContextCommand, stepGame } from '../sim/game';
import { run, inFeudal, villagerOf, parkScouts, freeSpot } from '../sim/test-helpers/economy';
import type { Entity, GameState, Point } from '../sim/types';
import { worldToIso, isoDepth } from './iso';
import { ELEVATION_PIXELS, elevatedIsoToWorld, elevatedWorldToIso, interpolatedElevationAt } from './world';
import { applyFrame, makePiece } from './sprites';
import { fakeAssets } from './test-helpers/sprite-assets';
import type { Atlas, ContentAssets } from './assets';
import type { DeepReadonly } from '../sim/types';
import { contextTargets, pickTarget, spriteHitBoxes, type SpriteHitBox } from './selection';
import { playerFor } from '../sim/army-teams';

/** The click `contextOrder` makes: the same contextTargets stream, the same
 * render-position rule, and the same sprite-box bounds `pickEntity` builds
 * (src/main.ts). Everything here is the DOM-free twin of that path. */
function pickLikeMain(
  state: GameState,
  point: Point,
  boxesFor: (entity: Entity) => SpriteHitBox[] | undefined,
  renderPosition: (entity: DeepReadonly<Entity>) => Point = e => e.position,
): Entity | undefined {
  return pickTarget(contextTargets(state, 1), point, 'context', renderPosition, {
    iso: elevatedWorldToIso(state, point.x, point.y),
    bounds: ({ entity }) => boxesFor(entity as Entity),
  }) as Entity | undefined;
}

function frameMesh(state: GameState, at: Point, frame: { w: number; h: number; cx: number; cy: number }) {
  const piece = makePiece();
  const atlas: Atlas = {
    image: 'tower-pick/idle.png', size: [frame.w, frame.h], scale: 1, framesInFile: 1,
    frames: [{ x: 0, y: 0, w: frame.w, h: frame.h, cx: frame.cx, cy: frame.cy }],
  };
  const assets = fakeAssets();
  assets.textures.set(atlas.image, new THREE.Texture());
  const raise = interpolatedElevationAt(state, at.x, at.y) * ELEVATION_PIXELS;
  applyFrame(piece, assets, atlas, 0, at, 0xffffff, raise);
  return piece;
}

describe('directing a selected defensive building by right-click (#419)', () => {
  it('picks the raider standing at the tower base over the tower sprite, then the plan directs the fire', () => {
    const state = createGame(424);
    inFeudal(state);
    playerFor(state, 1).stone = 5000;
    playerFor(state, 1).wood = 5000;
    const builder = villagerOf(state);
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [builder.id], building: 'watch-tower',
      target: freeSpot(state, 'watch-tower', builder.position),
    })).toEqual({ ok: true });
    const tower = state.entities.find(e => e.kind === 'watch-tower')!;
    tower.buildProgress = undefined;
    parkScouts(state);
    const enemy = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    // A raider stands right at the tower's base, on the camera-facing side.
    enemy.position = { x: tower.position.x + 0.8, y: tower.position.y + 0.9 };

    const towerMesh = frameMesh(state, tower.position, { w: 62, h: 96, cx: 31, cy: 90 });
    const enemyMesh = frameMesh(state, enemy.position, { w: 48, h: 48, cx: 24, cy: 42 });
    const boxesFor = (entity: Entity): SpriteHitBox[] | undefined =>
      entity.id === tower.id ? spriteHitBoxes({ body: towerMesh, annexes: [] })
        : entity.id === enemy.id ? spriteHitBoxes({ body: enemyMesh, annexes: [] })
        : undefined;

    const clickIso = worldToIso(enemy.position.x, enemy.position.y);
    const clickWorld = elevatedIsoToWorld(state, clickIso.x, clickIso.y);
    // The tower's tall sprite box also spans this point; the raider is in
    // front (greater painter depth), so the click is the raider's.
    expect(isoDepth(enemy.position.x, enemy.position.y)).toBeGreaterThan(isoDepth(tower.position.x, tower.position.y));
    const picked = pickLikeMain(state, clickWorld, boxesFor);
    expect(picked?.id, 'the clicked raider, not the tower behind it').toBe(enemy.id);

    // The very same plan the click dispatches aims the tower's fire there.
    const command = planContextCommand(state, 1, [tower], clickWorld, picked);
    expect(command?.kind).toBe('order');
    expect(command && 'targetId' in command ? command.targetId : undefined).toBe(enemy.id);
    expect(applyCommand(state, command!)).toEqual({ ok: true });
    expect(tower.order).toEqual({ kind: 'attack', targetId: enemy.id });
    const before = enemy.hp;
    run(state, 100);
    expect(enemy.hp).toBeLessThan(before);
  });

  it('releases the fire when the click lands on the tower itself, and still rallies a producer on ground', () => {
    const state = createGame(425);
    inFeudal(state);
    playerFor(state, 1).stone = 5000;
    playerFor(state, 1).wood = 5000;
    const builder = villagerOf(state);
    expect(applyCommand(state, {
      kind: 'build', player: 1, builderIds: [builder.id], building: 'watch-tower',
      target: freeSpot(state, 'watch-tower', builder.position),
    })).toEqual({ ok: true });
    const tower = state.entities.find(e => e.kind === 'watch-tower')!;
    tower.buildProgress = undefined;
    parkScouts(state);
    const enemy = state.entities.find(e => e.owner === 2 && e.kind === 'villager')!;
    enemy.position = { x: tower.position.x + 5, y: tower.position.y };
    const towerMesh = frameMesh(state, tower.position, { w: 62, h: 96, cx: 31, cy: 90 });
    const boxesFor = (entity: Entity): SpriteHitBox[] | undefined =>
      entity.id === tower.id ? spriteHitBoxes({ body: towerMesh, annexes: [] }) : undefined;

    // Click the tower's own sprite: the plan has no hostile target and
    // releases the tower back to picking its own (issue abeb80c's rule).
    const towerIso = worldToIso(tower.position.x, tower.position.y);
    const towerClick = elevatedIsoToWorld(state, towerIso.x, towerIso.y + 30);
    const picked = pickLikeMain(state, towerClick, boxesFor);
    expect(picked?.id).toBe(tower.id);
    const release = planContextCommand(state, 1, [tower], towerClick, picked);
    expect(applyCommand(state, release!)).toEqual({ ok: true });
    expect(tower.order).toEqual({ kind: 'idle' });

    // ...and a producer right-clicking ground still rallies rather than ordering.
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    expect(planContextCommand(state, 1, [tc], { x: tc.position.x + 8, y: tc.position.y })?.kind).toBe('rally');
  });
});
