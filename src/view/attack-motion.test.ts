import { expect, it } from 'vitest';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { createEntityView, updateEntityView } from './sprites';
import { fakeAssets, atlas, addTextures } from './test-helpers/sprite-assets';

function fixture() {
  const state = createGame(91), assets = fakeAssets();
  const animation = { frames: 20, directions: 1, frameSeconds: .1, mirroringMode: 0 };
  assets.entities['scout-cavalry'] = { category: 'unit',
    animations: { idle: animation, walk: animation, attack: animation },
    atlases: Object.fromEntries(['idle', 'walk', 'attack'].map(name => [name, atlas(name)])) };
  addTextures(assets.textures, ['idle', 'walk', 'attack']);
  const attacker = state.entities.find(e => e.owner === 2 && e.kind === 'scout-cavalry')!;
  const prey = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
  attacker.position = { x: 59.5, y: 60.5 };
  prey.position = { x: 60.5, y: 60.5 };
  const view = createEntityView(assets, attacker);
  return { state, assets, attacker, prey, view };
}

it('never translates an attack pose across pursuit/strike transitions and interpolated frames', () => {
  const { state, assets, attacker, prey, view } = fixture();
  applyCommand(state, { kind: 'order', player: 1, entityIds: [prey.id], target: { x: 100.5, y: 60.5 } });
  applyCommand(state, { kind: 'order', player: 2, entityIds: [attacker.id], target: prey.position, targetId: prey.id });
  updateEntityView(view, assets, state, attacker, 0);
  let attacks = 0, walks = 0;
  for (let i = 0; i < 120; i++) {
    const previous = { ...attacker.position };
    stepGame(state);
    // The shared client supplies current activity with previous->current
    // position interpolation. Deliberately omit alpha=1 before the next tick.
    for (const alpha of [0, .25, .75]) {
      const position = { x: previous.x + (attacker.position.x - previous.x) * alpha,
        y: previous.y + (attacker.position.y - previous.y) * alpha };
      const before = view.body.mesh.position.clone();
      updateEntityView(view, assets, state, { ...attacker, position }, (i + alpha) / 20);
      if (view.body.textureImage === 'attack') {
        attacks++;
        expect(view.body.mesh.position, `tick ${state.tick}, alpha ${alpha}`).toEqual(before);
      }
      if (view.body.textureImage === 'walk') walks++;
    }
  }
  expect(attacks).toBeGreaterThan(0);
  expect(walks).toBeGreaterThan(0);
});

it('retains a cold attack pose at its anchor, not sliding it while walk pages load', () => {
  const { state, assets, attacker, view } = fixture();
  attacker.activity = 'attacking';
  attacker.attackWindup = 7;
  updateEntityView(view, assets, state, attacker, 0);
  expect(view.body.textureImage).toBe('attack');
  const anchor = view.body.mesh.position.clone();
  const walk = assets.textures.get('walk')!;
  assets.textures.delete('walk');
  attacker.activity = 'moving';
  for (let i = 1; i <= 3; i++) {
    attacker.position.x += .06;
    updateEntityView(view, assets, state, attacker, i / 20);
    expect(view.body.mesh.visible).toBe(true);
    expect(view.body.textureImage).toBe('attack');
    expect(view.body.mesh.position).toEqual(anchor);
    expect(view.soundPose).toBeUndefined();
  }
  // Simulation may reach its next strike before the requested walk arrives.
  // Do not jump the retained attack directly to that new anchor either.
  attacker.activity = 'attacking';
  updateEntityView(view, assets, state, attacker, .19);
  expect(view.body.mesh.position).toEqual(anchor);
  expect(view.soundPose).toBeUndefined();
  assets.textures.set('walk', walk);
  updateEntityView(view, assets, state, attacker, .2);
  expect(view.body.textureImage).toBe('walk');
  expect(view.body.mesh.position).not.toEqual(anchor);
  updateEntityView(view, assets, state, attacker, .21);
  expect(view.body.textureImage).toBe('attack');
});

it('keeps legacy presentation unchanged for an old moving attack snapshot', () => {
  const { state, assets, attacker, view } = fixture();
  delete state.attackMotionVersion;
  attacker.activity = 'attacking';
  attacker.attackWindup = 7;
  updateEntityView(view, assets, state, attacker, 0);
  attacker.position.x += .06;
  updateEntityView(view, assets, state, attacker, .05);
  expect(view.body.textureImage).toBe('attack');
});
