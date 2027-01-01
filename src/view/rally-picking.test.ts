import * as THREE from 'three/webgpu';
import { describe, expect, it, vi } from 'vitest';
import { addNode, applyCommand, createGame } from '../sim/game';
import { updateVisibility } from '../sim/visibility';
import type { Entity, GameState, Point } from '../sim/types';
import { worldToIso } from './iso';
import { ELEVATION_PIXELS, elevatedIsoToWorld, elevatedWorldToIso, interpolatedElevationAt } from './world';
import { applyFrame, createFlagView, makePiece, updateFlagView } from './sprites';
import { fakeAssets } from './test-helpers/sprite-assets';
import type { Atlas, ContentAssets } from './assets';
import {
  contextTargets, meshOpaqueAt, pickTarget, rallyFlagPosition, spriteHitBoxes,
  type ClickTarget, type SpriteHitBox,
} from './selection';
import { visibilityFor } from '../sim/army-teams';

function addSheep(state: GameState, owner: Entity['owner'], at: Point): Entity {
  const rule = state.rules.units.sheep;
  const sheep: Entity = {
    id: state.nextId++, kind: 'sheep', owner, position: { ...at },
    hp: rule.hp, maxHp: rule.hp, radius: rule.radius,
    activity: 'idle', order: { kind: 'idle' },
    resourceKind: 'food', amount: rule.foodAmount,
  };
  state.entities.push(sheep);
  return sheep;
}

function makeSolidAssets(image: string, texture?: THREE.Texture): ContentAssets {
  const assets = fakeAssets();
  assets.textures.set(image, texture ?? new THREE.Texture());
  return assets;
}

function makeTreeMesh(state: GameState, tree: Entity, texture?: THREE.Texture): THREE.Mesh {
  const piece = makePiece();
  const atlas: Atlas = {
    image: 'tree-oak/idle.png',
    size: [256, 300],
    scale: 2,
    framesInFile: 1,
    frames: [{ x: 0, y: 0, w: 248, h: 296, cx: 120, cy: 284 }],
  };
  const assets = makeSolidAssets(atlas.image, texture);
  const raise = interpolatedElevationAt(state, tree.position.x, tree.position.y) * ELEVATION_PIXELS;
  applyFrame(piece, assets, atlas, 0, tree.position, 0xffffff, raise);
  return piece.mesh;
}

describe('painted sprite picking and off-centre clicks (#388)', () => {
  it('picks a tree from its trunk (+3px x, +67px iso y) even when ground distance misses or another object sits behind', () => {
    const state = createGame(388);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const frontTree = addNode(state, 'tree', { x: tc.position.x + 4, y: tc.position.y + 4 });
    // Place another tree right under where the trunk click projects onto the ground!
    const backTree = addNode(state, 'tree', { x: frontTree.position.x - 1.4, y: frontTree.position.y - 1.4 });
    updateVisibility(state);

    const anchor = elevatedWorldToIso(state, frontTree.position.x, frontTree.position.y);
    // Exact issue #388 trunk offset: +3px CSS x, -67px CSS y => +3px iso x, +67px iso y.
    const trunkIso = { x: anchor.x + 3, y: anchor.y + 67 };
    const trunkGround = elevatedIsoToWorld(state, trunkIso.x, trunkIso.y);

    // Without sprite boxes, ground picking misses frontTree (and hits backTree instead).
    expect(pickTarget(contextTargets(state, 1), trunkGround, 'context')?.id).toBe(backTree.id);

    const frontMesh = makeTreeMesh(state, frontTree);
    const backMesh = makeTreeMesh(state, backTree);
    const bounds = ({ entity }: ClickTarget): SpriteHitBox[] | undefined => {
      if (entity.id === frontTree.id) return spriteHitBoxes({ body: { mesh: frontMesh }, annexes: [] });
      if (entity.id === backTree.id) return spriteHitBoxes({ body: { mesh: backMesh }, annexes: [] });
      return undefined;
    };

    expect(pickTarget(contextTargets(state, 1), trunkGround, 'context', e => e.position, { iso: trunkIso, bounds })?.id)
      .toBe(frontTree.id);
    expect(pickTarget(contextTargets(state, 1), trunkGround, 'selection', e => e.position, { iso: trunkIso, bounds })?.id)
      .toBe(frontTree.id);
  });

  it('picks off-centre rendered bodies for moving sheep, berries, gold, stone, and TC roof annexes', () => {
    const state = createGame(389);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const berries = addNode(state, 'berries', { x: tc.position.x + 5, y: tc.position.y });
    const gold = addNode(state, 'gold', { x: tc.position.x, y: tc.position.y + 5 });
    const stone = addNode(state, 'stone', { x: tc.position.x - 5, y: tc.position.y });
    const sheep = addSheep(state, 1, { x: tc.position.x, y: tc.position.y - 4 });
    updateVisibility(state);

    const drawnSheepPos = { x: sheep.position.x + 0.35, y: sheep.position.y - 0.25 };
    const renderPos = (e: { id: number; position: Point }) => e.id === sheep.id ? drawnSheepPos : e.position;

    const specs: [Entity, { w: number; h: number; cx: number; cy: number }, Point][] = [
      [berries, { w: 86, h: 56, cx: 46, cy: 40 }, { x: 18, y: 30 }],
      [gold, { w: 84, h: 46, cx: 46, cy: 26 }, { x: -20, y: 20 }],
      [stone, { w: 86, h: 38, cx: 46, cy: 22 }, { x: 22, y: 16 }],
      [sheep, { w: 40, h: 26, cx: 16, cy: 22 }, { x: 8, y: 18 }],
    ];
    for (const [entity, frame, clickOffset] of specs) {
      const pos = renderPos(entity);
      const isoAnchor = worldToIso(pos.x, pos.y);
      const clickIso = { x: isoAnchor.x + clickOffset.x, y: isoAnchor.y + clickOffset.y };
      const clickWorld = elevatedIsoToWorld(state, clickIso.x, clickIso.y);
      const box: SpriteHitBox = {
        x: isoAnchor.x + frame.w / 2 - frame.cx,
        y: isoAnchor.y - frame.h / 2 + frame.cy,
        width: frame.w,
        height: frame.h,
      };
      const picked = pickTarget(contextTargets(state, 1), clickWorld, 'context', renderPos, {
        iso: clickIso,
        bounds: ({ entity: candidate }) => candidate.id === entity.id ? [box] : undefined,
      });
      expect(picked?.id, `failed to pick ${entity.kind} (${entity.node ?? ''})`).toBe(entity.id);
    }

    // Town Center roof annex (tall annex0 rising 178px above TC center).
    const tcIso = worldToIso(tc.position.x, tc.position.y);
    const roofClickIso = { x: tcIso.x + 12, y: tcIso.y + 155 };
    const roofClickWorld = elevatedIsoToWorld(state, roofClickIso.x, roofClickIso.y);
    const annexPiece = makePiece();
    annexPiece.mesh.visible = true;
    annexPiece.mesh.scale.set(188, 196, 1);
    annexPiece.mesh.position.set(tcIso.x, tcIso.y + 80, 0);
    const bodyPiece = makePiece();
    bodyPiece.mesh.visible = true;
    bodyPiece.mesh.scale.set(380, 76, 1);
    bodyPiece.mesh.position.set(tcIso.x, tcIso.y + 26, 0);
    const tcBoxes = spriteHitBoxes({ body: bodyPiece, annexes: [annexPiece] });
    expect(pickTarget(contextTargets(state, 1), roofClickWorld, 'context', e => e.position, {
      iso: roofClickIso,
      bounds: ({ entity: candidate }) => candidate.id === tc.id ? tcBoxes : undefined,
    })?.id).toBe(tc.id);
  });

  it('respects transparent bounding-box corners, bridges small internal leaf gaps, and decodes BC1 alpha accurately', () => {
    const state = createGame(390);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tree = addNode(state, 'tree', { x: tc.position.x + 4, y: tc.position.y + 4 });
    // Sheep stands behind the tree's empty lower-right bounding-box corner (+19.2px x, +14.4px y).
    const sheep = addSheep(state, 1, { x: tree.position.x - 0.5, y: tree.position.y - 0.1 });
    updateVisibility(state);

    // 1. RGBA DataTexture (flipY = true, top-down): opaque trunk in center (x: 28..36, y: 0..64),
    // with a 2px transparent gap at (32, 16) surrounded by opaque leaves.
    const w = 64, h = 64;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 28; x <= 36; x++) {
        if (x === 32 && y === 16) continue; // 1px internal leaf gap
        const idx = (y * w + x) * 4;
        rgba[idx] = 255; rgba[idx + 1] = 255; rgba[idx + 2] = 255; rgba[idx + 3] = 255;
      }
    }
    const dataTex = new THREE.DataTexture(rgba, w, h, THREE.RGBAFormat);
    dataTex.flipY = true;
    const treePiece = makePiece();
    const treeAtlas: Atlas = {
      image: 'tree-alpha.png', size: [w, h], scale: 1, framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 64, h: 64, cx: 32, cy: 60 }],
    };
    applyFrame(treePiece, makeSolidAssets(treeAtlas.image, dataTex), treeAtlas, 0, tree.position, 0xffffff, 0);

    const treeIso = worldToIso(tree.position.x, tree.position.y);
    const sheepIso = worldToIso(sheep.position.x, sheep.position.y);
    const sheepPiece = makePiece();
    sheepPiece.mesh.visible = true;
    sheepPiece.mesh.scale.set(24, 20, 1);
    sheepPiece.mesh.position.set(sheepIso.x, sheepIso.y + 8, 0);

    const bounds = ({ entity }: ClickTarget) => entity.id === tree.id
      ? spriteHitBoxes({ body: treePiece, annexes: [] })
      : entity.id === sheep.id ? spriteHitBoxes({ body: sheepPiece, annexes: [] }) : undefined;

    // Clicking the opaque trunk picks the tree.
    const trunkClick = { x: treeIso.x, y: treeIso.y + 30 };
    expect(pickTarget(contextTargets(state, 1), elevatedIsoToWorld(state, trunkClick.x, trunkClick.y), 'context',
      e => e.position, { iso: trunkClick, bounds })?.id).toBe(tree.id);

    // Clicking the 1px gap inside the opaque canopy still picks the tree via neighbor check.
    const gapClick = { x: treeIso.x + 0.5, y: treeIso.y + 43.5 };
    expect(meshOpaqueAt(treePiece.mesh, gapClick.x, gapClick.y)).toBe(false);
    expect(pickTarget(contextTargets(state, 1), elevatedIsoToWorld(state, gapClick.x, gapClick.y), 'context',
      e => e.position, { iso: gapClick, bounds })?.id).toBe(tree.id);

    // Clicking transparent corner of the tree's box over the sheep behind it picks the sheep, NOT the tree!
    const sheepClick = { x: sheepIso.x, y: sheepIso.y + 10 };
    expect(Math.abs(sheepClick.x - treePiece.mesh.position.x)).toBeLessThan(treePiece.mesh.scale.x / 2);
    expect(Math.abs(sheepClick.y - treePiece.mesh.position.y)).toBeLessThan(treePiece.mesh.scale.y / 2);
    expect(meshOpaqueAt(treePiece.mesh, sheepClick.x, sheepClick.y)).toBe(false);
    expect(pickTarget(contextTargets(state, 1), elevatedIsoToWorld(state, sheepClick.x, sheepClick.y), 'context',
      e => e.position, { iso: sheepClick, bounds })?.id).toBe(sheep.id);

    // 2. BC1 CompressedTexture (8x8 = 2x2 blocks, top-down with repeat.y=-1, offset.y=1 as in bc-pages.ts).
    // Block (0,0) top-left: c0=0xffff > c1=0x0000 => all opaque.
    // Block (1,0) top-right: c0=0x0000 <= c1=0xffff, indices=0xffffffff (all code 3) => all transparent.
    // Block (0,1) bottom-left: c0=0x0000 <= c1=0xffff, pixel (0,0) code 0 (opaque), pixel (1,0) code 3 (transparent).
    // Block (1,1) bottom-right: all transparent.
    const bc1 = new Uint8Array(4 * 8);
    const writeBlock = (bi: number, c0: number, c1: number, indices: number) => {
      const o = bi * 8;
      bc1[o] = c0 & 0xff; bc1[o + 1] = c0 >> 8;
      bc1[o + 2] = c1 & 0xff; bc1[o + 3] = c1 >> 8;
      bc1[o + 4] = indices & 0xff; bc1[o + 5] = (indices >>> 8) & 0xff;
      bc1[o + 6] = (indices >>> 16) & 0xff; bc1[o + 7] = (indices >>> 24) & 0xff;
    };
    writeBlock(0, 0xffff, 0x0000, 0x00000000);
    writeBlock(1, 0x0000, 0xffff, 0xffffffff);
    writeBlock(2, 0x0000, 0xffff, 0xfffffffc); // lx=0,ly=0 => code 0 (opaque); lx=1,ly=0 => code 3 (transparent)
    writeBlock(3, 0x0000, 0xffff, 0xffffffff);
    const bcTex = new THREE.CompressedTexture(
      [{ data: bc1, width: 8, height: 8 }], 8, 8, THREE.RGBA_S3TC_DXT1_Format, THREE.UnsignedByteType,
    );
    bcTex.repeat.y = -1;
    bcTex.offset.y = 1;
    const bcPiece = makePiece();
    const bcAtlas: Atlas = {
      image: 'test.bc1', size: [8, 8], scale: 1, framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 8, h: 8, cx: 4, cy: 8 }],
    };
    applyFrame(bcPiece, makeSolidAssets(bcAtlas.image, bcTex), bcAtlas, 0, { x: 0, y: 0 }, 0xffffff, 0);
    // Mesh spans x: [-4, 4], y: [0, 8]. Top-left is (-3, 7), top-right is (+2, 7), bottom-left px(0,4) is (-3.5, 3.5).
    expect(meshOpaqueAt(bcPiece.mesh, -2.5, 6.5)).toBe(true);
    expect(meshOpaqueAt(bcPiece.mesh, 2.5, 6.5)).toBe(false);
    expect(meshOpaqueAt(bcPiece.mesh, -3.5, 3.5)).toBe(true);
    expect(meshOpaqueAt(bcPiece.mesh, -2.5, 3.5)).toBe(false);
  });

  it('picks a remembered Gaia tree trunk in fog through its memory view without leaking hidden live entities', () => {
    const state = createGame(391);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    const tree = addNode(state, 'tree', { x: 90.5, y: 90.5 });
    const hiddenGold = addNode(state, 'gold', { x: 95.5, y: 95.5 });
    visibilityFor(state, 1).visible.fill(0);
    visibilityFor(state, 1).memory = {
      [tree.id]: {
        id: tree.id, kind: 'resource', owner: 0,
        x: 90.5, y: 90.5, hp: 0, maxHp: 0, resource: 'wood', node: 'tree', amount: 100, lastSeenAt: 0,
      },
    };
    // Live tree vanished out of sight, while its remembered snapshot still draws at (90.5, 90.5).
    const fakeTree = { ...tree };
    state.entities = state.entities.filter(e => e.id !== tree.id);

    const memoryMesh = makeTreeMesh(state, fakeTree);
    const anchor = elevatedWorldToIso(state, 90.5, 90.5);
    const trunkIso = { x: anchor.x + 3, y: anchor.y + 67 };
    const trunkWorld = elevatedIsoToWorld(state, trunkIso.x, trunkIso.y);

    const bounds = vi.fn(({ entity, remembered }: ClickTarget) => {
      if (remembered && entity.id === tree.id) return spriteHitBoxes({ body: { mesh: memoryMesh }, annexes: [] });
      return undefined;
    });
    const picked = pickTarget(contextTargets(state, 1), trunkWorld, 'context', e => e.position, { iso: trunkIso, bounds });
    expect(picked?.id).toBe(tree.id);
    expect(picked?.position).toEqual({ x: 90.5, y: 90.5 });

    // Unexplored hidden gold mine is never yielded or picked.
    const hiddenIso = elevatedWorldToIso(state, hiddenGold.position.x, hiddenGold.position.y);
    expect(pickTarget(contextTargets(state, 1), hiddenGold.position, 'context', e => e.position, {
      iso: hiddenIso,
      bounds: ({ entity }) => entity.id === hiddenGold.id
        ? [{ x: hiddenIso.x, y: hiddenIso.y, width: 100, height: 100 }] : undefined,
    })).toBeUndefined();
  });

  it('keeps elevated slope tree trunks pickable and handles pendingTexture views without sampling stale textures', () => {
    const state = createGame(392);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(3);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tree = addNode(state, 'tree', { x: tc.position.x + 4, y: tc.position.y + 4 });
    updateVisibility(state);

    const treeMesh = makeTreeMesh(state, tree);
    const anchor = elevatedWorldToIso(state, tree.position.x, tree.position.y);
    const trunkIso = { x: anchor.x + 3, y: anchor.y + 67 };
    const trunkWorld = elevatedIsoToWorld(state, trunkIso.x, trunkIso.y);

    // Simulate a pending page load where mesh.visible is false and material.map is stale transparent data.
    const transparentTex = new THREE.DataTexture(new Uint8Array(16), 2, 2, THREE.RGBAFormat);
    (treeMesh.material as THREE.MeshBasicMaterial).map = transparentTex;
    treeMesh.visible = false;
    const boxes = spriteHitBoxes({ body: { mesh: treeMesh, pendingTexture: 'tree-oak/idle.png' }, annexes: [] });
    expect(boxes).toHaveLength(1);
    expect(boxes[0].opaqueAt).toBeUndefined();

    expect(pickTarget(contextTargets(state, 1), trunkWorld, 'context', e => e.position, {
      iso: elevatedWorldToIso(state, trunkWorld.x, trunkWorld.y),
      bounds: ({ entity }) => entity.id === tree.id ? boxes : undefined,
    })?.id).toBe(tree.id);

    // Even a tall canopy near the north corner (world ray outside [0, width]) round-trips iso coordinates exactly.
    const rimTree = addNode(state, 'tree', { x: 0.5, y: 0.5 });
    visibilityFor(state, 1).visible[0] = 1;
    const rimMesh = makeTreeMesh(state, rimTree);
    const rimAnchor = elevatedWorldToIso(state, rimTree.position.x, rimTree.position.y);
    const rimCanopyIso = { x: rimAnchor.x + 4, y: rimAnchor.y + 120 };
    const rimWorld = elevatedIsoToWorld(state, rimCanopyIso.x, rimCanopyIso.y);
    const recoveredIso = elevatedWorldToIso(state, rimWorld.x, rimWorld.y);
    expect(recoveredIso.x).toBeCloseTo(rimCanopyIso.x, 8);
    expect(recoveredIso.y).toBeCloseTo(rimCanopyIso.y, 8);
    const rimBoxes = spriteHitBoxes({ body: { mesh: rimMesh }, annexes: [] });
    expect(pickTarget(contextTargets(state, 1), rimWorld, 'context', e => e.position, {
      iso: recoveredIso,
      bounds: ({ entity }) => entity.id === rimTree.id ? rimBoxes : undefined,
    })?.id).toBe(rimTree.id);
  });
});

describe('rallyFlagPosition snapping, moving-sheep tracking, and fog safety (#388)', () => {
  function flagAssets(): ContentAssets {
    const assets = makeSolidAssets('rally-flag/idle.png');
    assets.textures.set('rally-flag/idle-playercolor.png', new THREE.Texture());
    const atlas = (image: string): Atlas => ({
      image, size: [8, 4], framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }],
    });
    assets.entities['rally-flag'] = {
      category: 'effect',
      animations: { idle: { frames: 1, directions: 1, frameSeconds: 0.1, mirroringMode: 0 } },
      atlases: { idle: atlas('rally-flag/idle.png'), 'idle-playercolor': atlas('rally-flag/idle-playercolor.png') },
    };
    return assets;
  }

  it('snaps the rendered flag to visible resources, tracks a moving sheep, stays on its carcass, and falls back when vanished', () => {
    const state = createGame(393);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const tree = addNode(state, 'tree', { x: tc.position.x + 4, y: tc.position.y + 1 });
    const sheep = addSheep(state, 1, { x: tc.position.x + 5, y: tc.position.y });
    updateVisibility(state);

    // Static tree: snaps even if legacy state had an off-centre stored rally.target.
    tc.rally = { target: { x: tree.position.x - 1.2, y: tree.position.y - 1.1 }, targetId: tree.id };
    expect(rallyFlagPosition(state, 1, tc)).toEqual(tree.position);

    // Moving owned sheep: flag tracks interpolated renderPosition and moves the Three.js flag mesh.
    const storedSpot = { ...sheep.position };
    expect(applyCommand(state, { kind: 'rally', player: 1, buildingId: tc.id, target: storedSpot, targetId: sheep.id })).toEqual({ ok: true });
    sheep.position = { x: tc.position.x - 3, y: tc.position.y + 2 };
    const interpolated = { x: tc.position.x - 2.8, y: tc.position.y + 1.9 };
    const flagPoint = rallyFlagPosition(state, 1, tc, false, e => e.id === sheep.id ? interpolated : e.position)!;
    expect(flagPoint).toEqual(interpolated);

    const assets = flagAssets();
    const flagView = createFlagView(assets, 1);
    updateFlagView(flagView, assets, 1, flagPoint, 0, 0);
    const expectedIso = worldToIso(interpolated.x, interpolated.y);
    expect(flagView.body.mesh.position.x).toBeCloseTo(expectedIso.x, 5);
    expect(flagView.body.mesh.position.y).toBeCloseTo(expectedIso.y, 5);

    // Sheep slaughtered into carcass with food left -> flag stays on carcass!
    sheep.dead = true;
    sheep.hp = 0;
    sheep.amount = 50;
    expect(rallyFlagPosition(state, 1, tc)).toEqual(sheep.position);

    // Sheep carcass emptied -> safely falls back to stored rally ground point.
    sheep.amount = 0;
    expect(rallyFlagPosition(state, 1, tc)).toEqual(storedSpot);

    // Ordinary ground rally without targetId stays on stored ground coordinate.
    const ground = { x: tc.position.x + 8, y: tc.position.y + 3 };
    tc.rally = { target: ground };
    expect(rallyFlagPosition(state, 1, tc)).toEqual(ground);
  });

  it('never leaks hidden moving entity coordinates through fog, and preserves remembered Gaia snapshots', () => {
    const state = createGame(394);
    state.entities = state.entities.filter(e => e.kind === 'town-center');
    state.terrain.fill(0);
    state.elevation.fill(0);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const rememberedSpot = { x: tc.position.x + 15, y: tc.position.y + 15 };
    const sheep = addSheep(state, 0, rememberedSpot);
    visibilityFor(state, 1).visible.fill(0);
    visibilityFor(state, 1).memory[sheep.id] = {
      id: sheep.id, kind: 'sheep', owner: 0,
      x: rememberedSpot.x, y: rememberedSpot.y,
      hp: sheep.hp, maxHp: sheep.maxHp, resource: 'food', amount: 100, lastSeenAt: 0,
    };
    const fallbackGround = { x: tc.position.x + 14.5, y: tc.position.y + 14.5 };
    tc.rally = { target: fallbackGround, targetId: sheep.id };

    // Enemy steals sheep and walks it far across the fogged map.
    sheep.owner = 2;
    sheep.position = { x: tc.position.x - 30, y: tc.position.y - 30 };
    const livePos = vi.fn((e: { position: Point }) => e.position);

    // While the old tile is still fogged, flag stays on the remembered snapshot and NEVER reads hidden live coords.
    expect(rallyFlagPosition(state, 1, tc, false, livePos)).toEqual(rememberedSpot);
    expect(livePos).not.toHaveBeenCalled();

    // Once the old tile is scouted empty (memory dropped or tile visible), flag falls back to stored ground point.
    delete visibilityFor(state, 1).memory[sheep.id];
    expect(rallyFlagPosition(state, 1, tc, false, livePos)).toEqual(fallbackGround);
    expect(livePos).not.toHaveBeenCalled();

    // Debug revealMap=true shows the live target position explicitly.
    expect(rallyFlagPosition(state, 1, tc, true, livePos)).toEqual(sheep.position);
  });
});
