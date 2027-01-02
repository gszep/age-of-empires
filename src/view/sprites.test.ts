import { existsSync, readFileSync } from 'node:fs';
import * as THREE from 'three/webgpu';
import { describe, expect, it } from 'vitest';
import { createGame } from '../sim/game';
import { rampLut, type ContentAssets } from './assets';
import { worldToIso } from './iso';
import { SpriteResidency } from './sprite-residency';
import {
  PLAYER_COLORS, chooseAnimation, createEntityView, packingFrameInDirection, packingProgress,
  playerColorHex, sceneryVariantIndex, updateEntityView, refreshEntityTextures, dimFogSnapshot,
  updateOcclusion, type EntityView,
} from './sprites';
import { addTextures, fakeAssets, annexedAssets } from './test-helpers/sprite-assets';
import { TICKS_PER_SECOND } from '../sim/data';
import type { Atlas, AnimationInfo } from './assets';
import type { Entity } from '../sim/types';
import { playerFor } from '../sim/army-teams';

describe('the colours a player is drawn in', () => {
  it('takes them from the imported palette, not the open-content pair', () => {
    // The minimap used to read the fallback (a soft `#1a6cff` and `#e02b2b`)
    // while the manifest carried each player's own `minimapColor`. The DAT's
    // are the pure primaries, which is what AoE2 draws.
    const path = 'public/imported/aoe2/manifest.json';
    if (!existsSync(path)) return;
    const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
      playerColors: { players: Record<string, { minimapColor: [number, number, number] }> };
    };
    const assets = { playerColors: manifest.playerColors } as unknown as ContentAssets;
    expect(playerColorHex(assets, 1)).toBe('#0000ff');
    expect(playerColorHex(assets, 2)).toBe('#ff0000');
    // ...and they really are different from what the fallback would give.
    expect(playerColorHex(assets, 1)).not.toBe(`#${PLAYER_COLORS[1].toString(16)}`);
    expect(playerColorHex(assets, 2)).not.toBe(`#${PLAYER_COLORS[2].toString(16)}`);
  });
});

describe('player colour through the imported ramp', () => {
  it('resolves a sprite grey to a shade of the player block', () => {
    // The grey player's block is an identity ramp; inverting it is what makes
    // every other player's shade land where the art's own shading put it.
    const identity = rampLut([[28, 28, 28], [145, 145, 145], [255, 255, 255]], [28, 145, 255]);
    for (const grey of [28, 90, 145, 200, 255]) {
      expect(identity[grey * 4]).toBe(grey);
    }
    // Below the palette's darkest shade there is nothing darker to reach for.
    expect(identity[0]).toBe(28);
    const blue = rampLut([[0, 0, 64], [0, 0, 160], [128, 128, 255]], [32, 128, 224]);
    expect([...blue.slice(128 * 4, 128 * 4 + 3)]).toEqual([0, 0, 160]);
    expect([...blue.slice(224 * 4, 224 * 4 + 3)]).toEqual([128, 128, 255]);
  });

  it('reports the DAT minimap colour rather than a hand-picked tint', () => {
    const assets = fakeAssets();
    expect(playerColorHex(assets, 1)).toBe('#0000ff');
    // Gaia owns no colour, and an unimported player falls back to the open set.
    expect(playerColorHex(assets, 0)).toBeUndefined();
    expect(playerColorHex(undefined, 1)).toBe(`#${PLAYER_COLORS[1].toString(16)}`);
  });

  it('draws the colour piece through the ramp shader, untinted', () => {
    const assets = fakeAssets();
    const state = createGame();
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const view = createEntityView(assets, villager);
    updateEntityView(view, assets, state, villager, 0);

    expect(view.color.mesh.visible).toBe(true);
    // The sheet reaches the shader as a bound node, not as material.map: a
    // stale node would silently keep drawing the previous animation's cloth.
    expect(view.color.mapNode?.value).toBe(assets.textures.get('villager/idle-playercolor.png'));
    const material = view.color.mesh.material as THREE.MeshBasicNodeMaterial;
    expect(material.colorNode).toBeDefined();
    // White: the ramp decides the colour, so any tint here would multiply it.
    expect(material.color.getHexString()).toBe('ffffff');
  });

  it('colours the annexes a building keeps its player colour in', () => {
    // The town center's own art carries no player-colour layer, so a renderer
    // that only masks the body draws it grey.
    const assets = annexedAssets();
    const state = createGame();
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const view = createEntityView(assets, tc);
    updateEntityView(view, assets, state, tc, 0);

    expect(view.color.mesh.visible).toBe(false);
    expect(view.annexColors).toHaveLength(1);
    expect(view.annexColors[0].mesh.visible).toBe(true);
    expect(view.annexColors[0].mapNode?.value)
      .toBe(assets.textures.get('tc/annex0-idle-playercolor.png'));
    // Over its own annex, and under the next annex in the display order.
    expect(view.annexColors[0].mesh.renderOrder).toBeGreaterThan(view.annexes[0].mesh.renderOrder);
  });

  it('draws no player colour on an aged annex whose own art has none (#294)', () => {
    const assets = annexedAssets();
    const annex = assets.entities['town-center'].annexes![0];
    annex.animations['annex0-idle-imperial'] = annex.animations['annex0-idle'];
    annex.atlases['annex0-idle-imperial'] = { ...annex.atlases['annex0-idle'], image: 'tc/annex0-idle-imperial.png' };
    assets.textures.set('tc/annex0-idle-imperial.png', assets.textures.get('tc/annex0-idle.png')!);
    const state = createGame();
    playerFor(state, 1).age = 4;
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const view = createEntityView(assets, tc);
    updateEntityView(view, assets, state, tc, 0);
    expect(view.annexes[0].textureImage).toBe('tc/annex0-idle-imperial.png');
    expect(view.annexColors[0].mesh.visible).toBe(false); // not the Dark Age mask
  });

  it('hides annex colour while a building is still going up', () => {
    const assets = annexedAssets();
    const state = createGame();
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const view = createEntityView(assets, tc);
    updateEntityView(view, assets, state, { ...tc, buildProgress: 0.5 }, 0);
    expect(view.annexes[0].mesh.visible).toBe(false);
    expect(view.annexColors[0].mesh.visible).toBe(false);
  });

  it('draws annex shadows when the annex atlas includes a shadow layer (#288)', () => {
    // The East-Asian variant TC's annexes have shadow atlases in the
    // manifest as annex${i}-${name}-shadow, which must be applied like the
    // body shadow: visible, black-tinted, and below all sprites.
    const assets = annexedAssets();
    const frames = [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }];
    const shadowTexture = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(128), 4, 4);
    shadowTexture.needsUpdate = true;
    assets.textures.set('tc/annex0-idle-shadow.png', shadowTexture);
    const annex = assets.entities['town-center'].annexes![0];
    annex.atlases['annex0-idle-shadow'] = {
      image: 'tc/annex0-idle-shadow.png',
      size: [4, 4],
      framesInFile: 1,
      frames,
    };
    assets.shadows = { profile: 'fixture', strength: 0.8, color: [0, 0, 0] };

    const state = createGame();
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const view = createEntityView(assets, tc);
    updateEntityView(view, assets, state, tc, 0);

    expect(view.annexShadows).toHaveLength(1);
    expect(view.annexShadows![0].mesh.visible).toBe(true);
    expect(view.annexShadows![0].mapNode?.value)
      .toBe(shadowTexture);
    expect(view.annexShadows![0].useRedUniform?.value).toBe(0);
    // Shadow renders below all bodies (ground layer), below annex body
    expect(view.annexShadows![0].mesh.renderOrder).toBeLessThan(view.annexes[0].mesh.renderOrder);
    // Shadow opacity matches configured shadow strength
    expect((view.annexShadows![0].mesh.material as THREE.MeshBasicMaterial).opacity).toBe(0.8);
  });

  it('binds a separately imported age cast-shadow to the main shadow piece (#288)', () => {
    const assets = annexedAssets();
    const imported = assets.entities['town-center'];
    imported.animations['idle-feudal'] = imported.animations.idle;
    imported.atlases['idle-feudal'] = imported.atlases.idle;
    // The converter replaces idle-feudal-shadow, not idle-feudal body art.
    const texture = new THREE.DataTexture(new Uint8Array(8 * 6 * 4).fill(128), 8, 6);
    texture.needsUpdate = true;
    assets.textures.set('cast-shadow.png', texture);
    imported.atlases['idle-feudal-shadow'] = {
      image: 'cast-shadow.png', size: [8, 6], scale: 2, framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 8, h: 6, cx: 5, cy: 4 }],
    };
    const annex = imported.annexes![0];
    annex.atlases['annex0-idle-shadow'] = annex.atlases['annex0-idle'];
    const state = createGame();
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const view = createEntityView(assets, tc);
    updateEntityView(view, assets, state, tc, 0);
    expect(view.shadow.mesh.visible).toBe(false); // no borrowing later-age shadow
    playerFor(state, 1).age = 1;
    updateEntityView(view, assets, state, tc, 1);
    const origin = worldToIso(tc.position.x, tc.position.y);
    expect(view.animationState).toBe('town-center/idle-feudal');
    expect(view.shadow.mesh.visible).toBe(true);
    expect(view.shadow.mapNode?.value).toBe(texture);
    expect(view.shadow.useRedUniform?.value).toBe(0);
    expect(view.shadow.mesh.scale.toArray()).toEqual([4, 3, 1]);
    expect(view.shadow.mesh.position.x).toBe(origin.x - 0.5);
    expect(view.shadow.mesh.position.y).toBe(origin.y + 0.5);
    expect(view.shadow.mesh.renderOrder).toBeLessThan(view.body.mesh.renderOrder);
    expect(view.body.textureImage).toBe('tc/idle.png');
    expect(view.annexShadows![0].mesh.visible).toBe(true);
    tc.buildProgress = 0.5;
    updateEntityView(view, assets, state, tc, 2);
    expect(view.shadow.mesh.visible).toBe(false);
    delete tc.buildProgress; tc.dead = true;
    updateEntityView(view, assets, state, tc, 3);
    expect(view.shadow.mesh.visible).toBe(false);
  });

  it('switches shadow/damage mask shader between BC4 red-channel and PNG alpha while preserving CustomBlending', () => {
    const assets = annexedAssets();
    const imported = assets.entities['town-center'];
    const bc4Shadow = new THREE.CompressedTexture(
      [{ data: new Uint8Array(32), width: 8, height: 8 }],
      8, 8, THREE.RED_RGTC1_Format, THREE.UnsignedByteType,
    );
    bc4Shadow.colorSpace = THREE.NoColorSpace;
    const pngShadow = new THREE.DataTexture(new Uint8Array(8 * 8 * 4).fill(128), 8, 8);
    const bc4Damage = new THREE.CompressedTexture(
      [{ data: new Uint8Array(32), width: 8, height: 8 }],
      8, 8, THREE.RED_RGTC1_Format, THREE.UnsignedByteType,
    );
    assets.textures.set('tc/idle-shadow.png', bc4Shadow);
    assets.textures.set('tc/idle-damage.png', bc4Damage);
    imported.atlases['idle-shadow'] = { image: 'tc/idle-shadow.png', size: [8, 8], framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 8, h: 8, cx: 4, cy: 4 }] };
    imported.atlases['idle-damage'] = { image: 'tc/idle-damage.png', size: [8, 8], framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 8, h: 8, cx: 4, cy: 4 }] };
    const state = createGame();
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    tc.hp = tc.maxHp / 2;
    const view = createEntityView(assets, tc);
    const shadowMaterial = view.shadow.mesh.material as THREE.MeshBasicNodeMaterial;
    shadowMaterial.blending = THREE.CustomBlending;
    shadowMaterial.blendSrc = shadowMaterial.blendSrcAlpha = THREE.ZeroFactor;
    shadowMaterial.blendDst = THREE.OneFactor;
    shadowMaterial.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;

    updateEntityView(view, assets, state, tc, 0);
    expect(view.shadow.mesh.material).toBe(shadowMaterial);
    expect(view.shadow.mapNode?.value).toBe(bc4Shadow);
    expect(view.shadow.useRedUniform?.value).toBe(1);
    expect(shadowMaterial.blending).toBe(THREE.CustomBlending);
    expect(shadowMaterial.blendDstAlpha).toBe(THREE.OneMinusSrcAlphaFactor);
    expect(view.damage?.mapNode?.value).toBe(bc4Damage);
    expect(view.damage?.useRedUniform?.value).toBe(1);

    // Switching the shadow page back to a PNG fallback flips useRed to 0 without replacing the material.
    assets.textures.set('tc/idle-shadow.png', pngShadow);
    updateEntityView(view, assets, state, tc, 1);
    expect(view.shadow.mesh.material).toBe(shadowMaterial);
    expect(view.shadow.mapNode?.value).toBe(pngShadow);
    expect(view.shadow.useRedUniform?.value).toBe(0);
    expect(shadowMaterial.blending).toBe(THREE.CustomBlending);
  });

  it('hides annex shadow when the annex has no shadow atlas', () => {
    // Fallback: if an annex lacks its own shadow layer in the manifest, do not show one.
    const assets = annexedAssets();
    // Deliberately omit the shadow atlas
    const state = createGame();
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const view = createEntityView(assets, tc);
    updateEntityView(view, assets, state, tc, 0);

    expect(view.annexShadows).toHaveLength(1);
    expect(view.annexShadows![0].mesh.visible).toBe(false);
  });

  it.each(['construction', 'death', 'missing-death', 'layers'] as const)('retires annex shadows on %s, including pending pages (#288)', transition => {
    const assets = annexedAssets();
    const imported = assets.entities['town-center'];
    const annex = imported.annexes![0];
    const image = 'tc/annex0-idle-shadow.png';
    annex.atlases['annex0-idle-shadow'] = { ...annex.atlases['annex0-idle'], image };
    const state = createGame();
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const view = createEntityView(assets, tc);
    updateEntityView(view, assets, state, tc, 0);
    expect(view.annexShadows![0].pendingTexture).toBe(image);
    if (transition === 'construction') tc.buildProgress = 0.5;
    if (transition === 'missing-death') tc.dead = true;
    if (transition === 'death') {
      tc.dead = true;
      imported.animations.death = imported.animations.idle;
      imported.atlases.death = imported.atlases.idle;
    }
    if (transition === 'layers') {
      delete imported.annexes; // replacement art no longer names TC annexes
      imported.animationLayers = { idle: [{ animation: 'idle', x: 0, y: 0 }] };
    }
    updateEntityView(view, assets, state, tc, 1);
    assets.textures.set(image, assets.textures.get('tc/idle.png')!);
    refreshEntityTextures(view, assets);
    expect(view.annexShadows![0].pendingTexture).toBeUndefined();
    expect(view.annexShadows![0].mesh.visible).toBe(false);
  });

  it('leaves all ground-shadow RGB unchanged in fog (#288)', () => {
    const assets = annexedAssets();
    const state = createGame();
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    const view = createEntityView(assets, tc);
    const shadows = [view.shadow, ...view.annexShadows!];
    // Nonblack catches double dimming that the owned Default black conceals.
    for (const p of shadows) (p.mesh.material as THREE.MeshBasicMaterial).color.setRGB(0.2, 0.3, 0.4);
    view.layerShadows = [view.annexShadows![0]];
    dimFogSnapshot(view);
    for (const p of shadows) expect((p.mesh.material as THREE.MeshBasicMaterial).color.toArray()).toEqual([0.2, 0.3, 0.4]);
  });

  it('shows a unit its contour only while something taller hides it', () => {
    const assets = fakeAssets();
    const frames = [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }];
    const texture = new THREE.DataTexture(new Uint8Array(4 * 4 * 4), 4, 4);
    texture.needsUpdate = true;
    assets.textures.set('villager/idle-outline.png', texture);
    assets.entities['villager'].atlases['idle-outline'] =
      { image: 'villager/idle-outline.png', size: [4, 4], framesInFile: 1, frames };

    const state = createGame();
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const house = state.entities.find(e => e.kind === 'town-center')!;
    const views = new Map<string, EntityView>();
    for (const entity of [villager, house]) {
      const view = createEntityView(assets, entity);
      updateEntityView(view, assets, state, entity, 0);
      views.set(`e${entity.id}`, view);
    }
    const villagerView = views.get(`e${villager.id}`)!;
    expect(villagerView.outline.mesh.visible).toBe(false);

    // Nothing covers it where it stands, and the town center sorts behind it.
    updateOcclusion(views, state);
    expect(villagerView.outline.mesh.visible).toBe(false);

    // Put a wide occluder in front of the villager, sorting later.
    const occluder = views.get(`e${house.id}`)!;
    occluder.body.mesh.visible = true;
    occluder.body.mesh.position.copy(villagerView.body.mesh.position);
    occluder.body.mesh.scale.set(400, 400, 1);
    house.position = { x: villager.position.x + 2, y: villager.position.y + 2 };
    updateOcclusion(views, state);
    expect(villagerView.outline.mesh.visible).toBe(true);
    expect((villagerView.outline.mesh.material as THREE.MeshBasicMaterial).color.getHex())
      .toBe(0x0000ff);

    // Switch to art with no contour, then let the old page expire (#172).
    let now = 0;
    assets.spriteResidency = new SpriteResidency(assets.textures, () => now);
    assets.spriteResidency.add('villager/idle-outline.png', texture);
    assets.entities.villager.animations.walk = assets.entities.villager.animations.idle;
    assets.entities.villager.atlases.walk = assets.entities.villager.atlases.idle;
    villager.activity = 'moving';
    updateEntityView(villagerView, assets, state, villager, 1);
    expect(villagerView.animationState).toBe('villager/walk');
    now = 121_000; assets.spriteResidency.sweep();
    expect(texture.image).toBeNull();
    updateOcclusion(views, state);
    expect(villagerView.outline.mesh.visible).toBe(false);

    // Returning to a valid animation waits for its page instead of reviving
    // the disposed binding. An intentionally empty frame stays hidden too.
    villager.activity = 'idle';
    updateEntityView(villagerView, assets, state, villager, 2);
    updateOcclusion(views, state);
    expect(villagerView.outline.pendingTexture).toBe('villager/idle-outline.png');
    expect(villagerView.outline.mesh.visible).toBe(false);
    assets.textures.set('villager/idle-outline.png', new THREE.DataTexture(new Uint8Array(64), 4, 4));
    updateEntityView(villagerView, assets, state, villager, 3);
    updateOcclusion(views, state);
    expect(villagerView.outline.mesh.visible).toBe(true);
    frames[0].w = 0;
    updateEntityView(villagerView, assets, state, villager, 4);
    updateOcclusion(views, state);
    expect(villagerView.outline.mesh.visible).toBe(false);
  });

  it('draws current composite contours, retiring missing, empty and pending masks through page expiry', () => {
    const assets = fakeAssets();
    const sail = { image: 'ship/sail.png', size: [4, 4] as [number, number], framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }] };
    const mask = { ...sail, image: 'ship/sail-outline.png', frames: sail.frames.map(f => ({ ...f })) };
    const texture = new THREE.DataTexture(new Uint8Array(64).fill(255), 4, 4);
    assets.textures.set(sail.image, new THREE.DataTexture(new Uint8Array(64).fill(255), 4, 4));
    assets.textures.set(mask.image, texture);
    assets.entities.galley = { ...assets.entities.villager,
      animations: { ...assets.entities.villager.animations, sail: { frames: 1, directions: 1, frameSeconds: 1, mirroringMode: 0 } },
      atlases: { ...assets.entities.villager.atlases, sail, 'sail-outline': mask },
      animationLayers: { idle: [{ animation: 'idle', x: 0, y: 0 }, { animation: 'sail', x: 5, y: -9 }] } };
    const state = createGame();
    const ship = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    ship.kind = 'galley';
    const house = state.entities.find(e => e.kind === 'town-center')!;
    house.position = { x: ship.position.x + 2, y: ship.position.y + 2 };
    const view = createEntityView(assets, ship), occluder = createEntityView(assets, house);
    updateEntityView(view, assets, state, ship, 0);
    occluder.body.mesh.visible = true;
    occluder.body.mesh.position.copy(view.body.mesh.position);
    occluder.body.mesh.scale.set(400, 400, 1);
    const views = new Map([[`e${ship.id}`, view], [`e${house.id}`, occluder]]);
    const contour = view.layerOutlines![0];
    updateOcclusion(views, state);
    expect(contour.mesh.visible).toBe(true);
    expect((contour.mesh.material as THREE.MeshBasicMaterial).color.getHex()).toBe(0x0000ff);
    expect(contour.mesh.renderOrder).toBeGreaterThan(occluder.body.mesh.renderOrder);
    expect(contour.mesh.position.x).toBe(view.annexes[0].mesh.position.x);
    expect(contour.mesh.position.y).toBe(view.annexes[0].mesh.position.y);
    occluder.body.mesh.visible = false;
    updateOcclusion(views, state);
    expect(contour.mesh.visible).toBe(false);
    occluder.body.mesh.visible = true;
    let now = 0;
    assets.spriteResidency = new SpriteResidency(assets.textures, () => now);
    assets.spriteResidency.add(mask.image, texture);
    delete assets.entities.galley.atlases['sail-outline'];
    updateEntityView(view, assets, state, ship, 1);
    now = 121_000; assets.spriteResidency.sweep();
    updateOcclusion(views, state);
    expect(contour.textureImage).toBeUndefined();
    expect(contour.mesh.visible).toBe(false);
    assets.entities.galley.atlases['sail-outline'] = mask;
    updateEntityView(view, assets, state, ship, 2);
    updateOcclusion(views, state);
    expect(contour.pendingTexture).toBe(mask.image);
    expect(contour.mesh.visible).toBe(false);
    assets.textures.set(mask.image, new THREE.DataTexture(new Uint8Array(64).fill(255), 4, 4));
    updateEntityView(view, assets, state, ship, 3);
    updateOcclusion(views, state);
    expect(contour.mesh.visible).toBe(true);
    mask.frames[0].w = 0;
    updateEntityView(view, assets, state, ship, 4);
    updateOcclusion(views, state);
    expect(contour.mesh.visible).toBe(false);
    mask.frames[0].w = 4;
    assets.entities.galley.animationLayers!.idle = [{ animation: 'idle', x: 0, y: 0 }];
    updateEntityView(view, assets, state, ship, 5);
    updateOcclusion(views, state);
    expect(contour.textureImage).toBeUndefined();
    expect(contour.mesh.visible).toBe(false);
  });

  it('applies occlusion hysteresis so borderline animation frame overlap does not strobe contours (#445)', () => {
    const assets = fakeAssets();
    const frames = [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }];
    assets.textures.set('villager/idle-outline.png', new THREE.DataTexture(new Uint8Array(64).fill(255), 4, 4));
    assets.entities.villager.atlases['idle-outline'] =
      { image: 'villager/idle-outline.png', size: [4, 4], framesInFile: 1, frames };

    const state = createGame();
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const occluderEntity = state.entities.find(e => e.kind === 'town-center')!;
    occluderEntity.position = { x: villager.position.x + 2, y: villager.position.y + 2 };

    const villagerView = createEntityView(assets, villager);
    const occluderView = createEntityView(assets, occluderEntity);
    updateEntityView(villagerView, assets, state, villager, 0);
    updateEntityView(occluderView, assets, state, occluderEntity, 0);
    const views = new Map<string, EntityView>([
      [`e${villager.id}`, villagerView],
      [`e${occluderEntity.id}`, occluderView],
    ]);

    // Unit body is a 100x100 box centered at (0, 0) -> area 10,000.
    // Occluder is a 100x100 box covering the right side of the unit horizontally.
    villagerView.body.mesh.position.set(0, 0, 0);
    villagerView.body.mesh.scale.set(100, 100, 1);
    occluderView.body.mesh.visible = true;
    occluderView.body.mesh.scale.set(100, 100, 1);
    const setHorizontalOverlap = (fraction: number) => {
      // Unit spans [-50, 50]; occluder spans [50 - 100*fraction, 150 - 100*fraction].
      occluderView.body.mesh.position.set(100 - 100 * fraction, 0, 0);
      updateOcclusion(views, state);
    };

    // Below 50% enter threshold -> contour stays off.
    setHorizontalOverlap(0.46);
    expect(villagerView.outline.mesh.visible).toBe(false);

    // Crossing >= 50% lights the contour.
    setHorizontalOverlap(0.52);
    expect(villagerView.outline.mesh.visible).toBe(true);

    // Frame-to-frame animation bbox jitter between 45% and 52% must NOT strobe it off.
    for (const frac of [0.45, 0.51, 0.44, 0.52, 0.46, 0.43]) {
      setHorizontalOverlap(frac);
      expect(villagerView.outline.mesh.visible).toBe(true);
    }

    // Dropping below 42% exit threshold cleanly turns the contour off.
    setHorizontalOverlap(0.38);
    expect(villagerView.outline.mesh.visible).toBe(false);

    // Re-entering the hysteresis band (46%) stays off until >= 50% is reached again.
    setHorizontalOverlap(0.46);
    expect(villagerView.outline.mesh.visible).toBe(false);
    setHorizontalOverlap(0.51);
    expect(villagerView.outline.mesh.visible).toBe(true);
  });

  it('records the owner so a view can be rebuilt when a sheep changes hands', () => {
    // The ramp is bound into the material when the view is built, so a
    // captured animal needs a new view rather than a repaint.
    const assets = fakeAssets();
    const state = createGame();
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    expect(createEntityView(assets, villager).owner).toBe(1);
    expect(createEntityView(assets, { ...villager, owner: 0 }).owner).toBe(0);
    expect(createEntityView(assets, { ...villager, owner: 0 }).color.mapNode).toBeUndefined();
  });

  it('falls back to the flat player colour when no ramp was imported', () => {
    const assets = { ...fakeAssets(), playerRamps: new Map<number, THREE.DataTexture>() };
    const state = createGame();
    const villager = state.entities.find(e => e.owner === 1 && e.kind === 'villager')!;
    const view = createEntityView(assets, villager);
    updateEntityView(view, assets, state, villager, 0);
    expect(view.color.mapNode).toBeUndefined();
    const material = view.color.mesh.material as THREE.MeshBasicMaterial;
    expect(material.color.getHex()).toBe(PLAYER_COLORS[1]);
  });

  it('breaks diagonal forest tree colour striping with a deterministic spatial hash (#424)', () => {
    const frames = 21;
    const width = 20;
    const grid: number[][] = [];
    let id = 100;
    for (let y = 0; y < 20; y++) {
      const row: number[] = [];
      for (let x = 0; x < width; x++) {
        const idx = sceneryVariantIndex(id++, x + 0.5, y + 0.5, 42, frames);
        expect(idx).toBeGreaterThanOrEqual(0);
        expect(idx).toBeLessThan(frames);
        // Deterministic across repeated queries for the same tree.
        expect(sceneryVariantIndex(id - 1, x + 0.5, y + 0.5, 42, frames)).toBe(idx);
        row.push(idx);
      }
      grid.push(row);
    }
    // Linear `id % 21` on a 20-wide row matches grid[y][x] === grid[y+1][x+1] on 100% of pairs;
    // the spatial hash must keep diagonal collisions near random chance (~1/21 = 4.8%).
    let diagMatches = 0;
    let totalPairs = 0;
    for (let y = 0; y < 19; y++) {
      for (let x = 0; x < width - 1; x++) {
        totalPairs++;
        if (grid[y][x] === grid[y + 1][x + 1]) diagMatches++;
      }
    }
    expect(diagMatches / totalPairs).toBeLessThan(0.15);
  });
});

describe('trebuchet unpack and repack animations (#442)', () => {
  function makeTrebuchetEntity(state: ReturnType<typeof createGame>, overrides: Partial<Entity> = {}): Entity {
    const rule = state.rules.units.trebuchet;
    const treb: Entity = {
      id: state.nextId++,
      kind: 'trebuchet',
      owner: 1,
      position: { x: 20, y: 20 },
      hp: rule.hp,
      maxHp: rule.hp,
      radius: rule.radius,
      activity: 'idle',
      order: { kind: 'idle' },
      ...overrides,
    };
    state.entities.push(treb);
    return treb;
  }

  function sheet(image: string, framesCount: number, w = 24, h = 24): Atlas {
    return {
      image,
      size: [framesCount * w, h],
      framesInFile: framesCount,
      frames: Array.from({ length: framesCount }, (_, i) => ({
        x: i * w, y: 0, w, h, cx: Math.floor(w / 2), cy: Math.floor(h * 0.75),
      })),
    };
  }

  function trebuchetAssets(withPack: boolean, directions = 1): ContentAssets {
    const assets = fakeAssets();
    const idleAnim: AnimationInfo = { frames: 1, directions, frameSeconds: 0, mirroringMode: 0 };
    const packAnim: AnimationInfo = { frames: 3, directions, frameSeconds: 0, mirroringMode: 0 };
    const images = [
      'treb/idle.png', 'treb/idle-playercolor.png', 'treb/idle-shadow.png',
      'treb-u/idle.png', 'treb-u/idle-playercolor.png', 'treb-u/idle-shadow.png',
      'treb/death.png', 'treb-u/death.png',
    ];
    if (withPack) images.push('treb/pack.png', 'treb/pack-playercolor.png', 'treb/pack-shadow.png');
    addTextures(assets.textures, images, Math.max(24, directions * 3 * 24), 24);
    const packAnims: Record<string, AnimationInfo> = withPack ? { pack: packAnim } : {};
    const packAtlases: Record<string, Atlas> = withPack ? {
      pack: sheet('treb/pack.png', directions * 3),
      'pack-playercolor': sheet('treb/pack-playercolor.png', directions * 3),
      'pack-shadow': sheet('treb/pack-shadow.png', directions * 3),
    } : {};
    assets.entities.trebuchet = {
      category: 'unit',
      animations: { idle: idleAnim, death: idleAnim, ...packAnims },
      atlases: {
        idle: sheet('treb/idle.png', directions, 24, 24),
        'idle-playercolor': sheet('treb/idle-playercolor.png', directions, 24, 24),
        'idle-shadow': sheet('treb/idle-shadow.png', directions, 24, 24),
        death: sheet('treb/death.png', directions, 24, 24),
        ...packAtlases,
      },
    };
    assets.entities['trebuchet-unpacked'] = {
      category: 'unit',
      animations: { idle: idleAnim, death: idleAnim, ...packAnims },
      atlases: {
        idle: sheet('treb-u/idle.png', directions, 32, 40),
        'idle-playercolor': sheet('treb-u/idle-playercolor.png', directions, 32, 40),
        'idle-shadow': sheet('treb-u/idle-shadow.png', directions, 32, 40),
        death: sheet('treb-u/death.png', directions, 32, 40),
        ...packAtlases,
      },
    };
    return assets;
  }

  it('maps unpack progress 0..1 to frames 0->1->2 and repack progress 0..1 to frames 2->1->0', () => {
    expect(packingFrameInDirection(0, true, 3)).toBe(0);
    expect(packingFrameInDirection(0.2, true, 3)).toBe(0);
    expect(packingFrameInDirection(0.5, true, 3)).toBe(1);
    expect(packingFrameInDirection(0.8, true, 3)).toBe(2);
    expect(packingFrameInDirection(1, true, 3)).toBe(2);

    expect(packingFrameInDirection(0, false, 3)).toBe(2);
    expect(packingFrameInDirection(0.2, false, 3)).toBe(2);
    expect(packingFrameInDirection(0.5, false, 3)).toBe(1);
    expect(packingFrameInDirection(0.8, false, 3)).toBe(0);
    expect(packingFrameInDirection(1, false, 3)).toBe(0);
  });

  it('drives manifest animations.pack frames 0->1->2 on unpack and 2->1->0 on repack across directions', () => {
    const state = createGame(442);
    const totalTicks = Math.round(state.rules.units.trebuchet.unpacked!.seconds * TICKS_PER_SECOND);
    const assets = trebuchetAssets(true, 32);
    const treb = makeTrebuchetEntity(state, { unpacked: false });
    const view = createEntityView(assets, treb);
    view.facing = Math.PI / 3; // non-zero direction to verify direction*3 + stage indexing

    // Unpacking: packingTicks counts down totalTicks -> 1 while unpacked === false.
    const unpackSamples: number[] = [];
    const unpackFrames: number[] = [];
    for (const frac of [0.05, 0.5, 0.9]) {
      treb.packingTicks = Math.max(1, Math.round(totalTicks * (1 - frac)));
      expect(chooseAnimation(state, treb)).toEqual({ key: 'trebuchet', name: 'pack' });
      const prog = packingProgress(state, treb)!;
      expect(prog.unpacking).toBe(true);
      expect(prog.progress).toBeCloseTo(frac, 1);
      updateEntityView(view, assets, state, treb, frac * 10);
      expect(view.animationState).toBe('trebuchet/pack');
      expect(view.body.textureImage).toBe('treb/pack.png');
      expect(view.color.textureImage).toBe('treb/pack-playercolor.png');
      expect(view.shadow.textureImage).toBe('treb/pack-shadow.png');
      expect(view.packGhost).toBeUndefined();
      unpackSamples.push(view.packStage!);
      unpackFrames.push(view.frameIndex! % 3);
    }
    expect(unpackSamples).toEqual([0, 1, 2]);
    expect(unpackFrames).toEqual([0, 1, 2]);
    // Same direction row across all three stages.
    const dirRow = Math.floor(view.frameIndex! / 3);
    expect(dirRow).toBeGreaterThanOrEqual(0);
    expect(dirRow).toBeLessThan(32);

    // Finish unpack -> returns cleanly to deployed idle.
    treb.packingTicks = undefined;
    treb.unpacked = true;
    updateEntityView(view, assets, state, treb, 11.5);
    expect(view.animationState).toBe('trebuchet-unpacked/idle');
    expect(view.packStage).toBeUndefined();

    // Repacking: packingTicks counts down totalTicks -> 1 while unpacked === true.
    const repackSamples: number[] = [];
    const repackFrames: number[] = [];
    for (const frac of [0.05, 0.5, 0.9]) {
      treb.packingTicks = Math.max(1, Math.round(totalTicks * (1 - frac)));
      expect(chooseAnimation(state, treb)).toEqual({ key: 'trebuchet-unpacked', name: 'pack' });
      const prog = packingProgress(state, treb)!;
      expect(prog.unpacking).toBe(false);
      updateEntityView(view, assets, state, treb, 12 + frac * 10);
      expect(view.animationState).toBe('trebuchet-unpacked/pack');
      expect(view.body.textureImage).toBe('treb/pack.png');
      repackSamples.push(view.packStage!);
      repackFrames.push(view.frameIndex! % 3);
    }
    expect(repackSamples).toEqual([2, 1, 0]);
    expect(repackFrames).toEqual([2, 1, 0]);

    // Dying mid-pack plays death, never pack.
    treb.dead = true;
    updateEntityView(view, assets, state, treb, 25);
    expect(view.animationState).toBe('trebuchet-unpacked/death');
    expect(view.packStage).toBeUndefined();
  });

  it('animates a progressive packed<->unpacked cross-fade fallback when animations.pack is absent', () => {
    const state = createGame(443);
    const totalTicks = Math.round(state.rules.units.trebuchet.unpacked!.seconds * TICKS_PER_SECOND);
    const assets = trebuchetAssets(false, 1); // pre-regen manifest: no animations.pack
    const treb = makeTrebuchetEntity(state, { unpacked: false });
    const view = createEntityView(assets, treb);

    // Unpacking: early progress shows packed primary + emerging unpacked ghost; late swaps to unpacked primary.
    treb.packingTicks = Math.round(totalTicks * 0.75); // p = 0.25 (stage 0)
    updateEntityView(view, assets, state, treb, 2.5);
    expect(view.animationState).toBe('trebuchet/pack-fallback');
    expect(view.packStage).toBe(0);
    expect(view.body.textureImage).toBe('treb/idle.png');
    expect(view.packGhost?.body.mesh.visible).toBe(true);
    expect(view.packGhost?.body.textureImage).toBe('treb-u/idle.png');
    const earlyGhostOpacity = (view.packGhost!.body.mesh.material as THREE.MeshBasicMaterial).opacity;
    expect(earlyGhostOpacity).toBeGreaterThan(0);

    treb.packingTicks = Math.round(totalTicks * 0.45); // p = 0.55 (stage 1)
    updateEntityView(view, assets, state, treb, 6.0);
    expect(view.packStage).toBe(1);
    expect(view.body.textureImage).toBe('treb-u/idle.png'); // midpoint swapped to target pose
    expect(view.packGhost?.body.textureImage).toBe('treb/idle.png');

    treb.packingTicks = Math.round(totalTicks * 0.15); // p = 0.85 (stage 2)
    updateEntityView(view, assets, state, treb, 9.5);
    expect(view.packStage).toBe(2);
    expect((view.body.mesh.material as THREE.MeshBasicMaterial).opacity).toBeGreaterThan(0.8);

    // Completing unpack hides packGhost and restores full deployed idle.
    treb.packingTicks = undefined;
    treb.unpacked = true;
    updateEntityView(view, assets, state, treb, 11.5);
    expect(view.animationState).toBe('trebuchet-unpacked/idle');
    expect(view.packStage).toBeUndefined();
    expect(view.packGhost?.body.mesh.visible).toBe(false);
    expect((view.body.mesh.material as THREE.MeshBasicMaterial).opacity).toBe(1);

    // Repacking reverses 2 -> 1 -> 0 and transitions unpacked -> packed.
    const repackStages: number[] = [];
    for (const frac of [0.1, 0.5, 0.9]) {
      treb.packingTicks = Math.max(1, Math.round(totalTicks * (1 - frac)));
      updateEntityView(view, assets, state, treb, 12 + frac * 10);
      expect(view.animationState).toBe('trebuchet-unpacked/pack-fallback');
      repackStages.push(view.packStage!);
    }
    expect(repackStages).toEqual([2, 1, 0]);
    expect(view.body.textureImage).toBe('treb/idle.png');
  });

  it('animates open-content fallback trebuchet scale and stage progression without imported assets', () => {
    const state = createGame(444);
    const totalTicks = Math.round(state.rules.units.trebuchet.unpacked!.seconds * TICKS_PER_SECOND);
    const treb = makeTrebuchetEntity(state, { unpacked: false });
    const view = createEntityView(undefined, treb);

    treb.packingTicks = Math.round(totalTicks * 0.9); // p = 0.1 (stage 0)
    updateEntityView(view, undefined, state, treb, 1);
    const earlyHeight = view.body.mesh.scale.y;
    expect(view.packStage).toBe(0);
    expect(view.frameIndex).toBe(0);

    treb.packingTicks = Math.round(totalTicks * 0.5); // p = 0.5 (stage 1)
    updateEntityView(view, undefined, state, treb, 5.5);
    const midHeight = view.body.mesh.scale.y;
    expect(view.packStage).toBe(1);

    treb.packingTicks = Math.round(totalTicks * 0.1); // p = 0.9 (stage 2)
    updateEntityView(view, undefined, state, treb, 10);
    const lateHeight = view.body.mesh.scale.y;
    expect(view.packStage).toBe(2);
    expect(lateHeight).toBeGreaterThan(midHeight);
    expect(midHeight).toBeGreaterThan(earlyHeight);

    // Repacking shrinks back down and steps stages 2 -> 1 -> 0.
    treb.unpacked = true;
    treb.packingTicks = Math.round(totalTicks * 0.9);
    updateEntityView(view, undefined, state, treb, 12);
    const repackStartH = view.body.mesh.scale.y;
    expect(view.packStage).toBe(2);
    treb.packingTicks = Math.round(totalTicks * 0.1);
    updateEntityView(view, undefined, state, treb, 21);
    expect(view.packStage).toBe(0);
    expect(view.body.mesh.scale.y).toBeLessThan(repackStartH);
  });

  it('tracks shadowVersion cleanly: burning flames do not falsely dirty shadows while texture loads and pose moves do', () => {
    const assets = annexedAssets();
    const tcArt = assets.entities['town-center'];
    tcArt.atlases['idle-shadow'] = {
      image: 'tc/idle-shadow.png', size: [4, 4], framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }],
    };
    tcArt.annexes![0].atlases['annex0-idle-shadow'] = {
      image: 'tc/annex0-idle-shadow.png', size: [4, 4], framesInFile: 1,
      frames: [{ x: 0, y: 0, w: 4, h: 4, cx: 2, cy: 2 }],
    };
    tcArt.damageStages = { idle: [{ percent: 25, flames: [{ effect: 'fire', offset: [0, -10] }] }] };
    assets.particles = {
      fire: {
        atlas: {
          image: 'fx/fire.png', size: [16, 4], framesInFile: 4,
          frames: [0, 1, 2, 3].map(i => ({ x: i * 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 })),
        },
        loop: true, cycleSeconds: [0.4, 0.4], fadeInSeconds: 0.2, fadeOutSeconds: 0.2,
      },
    };
    addTextures(assets.textures, ['tc/idle-shadow.png', 'tc/annex0-idle-shadow.png', 'fx/fire.png']);

    const state = createGame(452);
    const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
    tc.hp = Math.floor(tc.maxHp * 0.5); // lit flame stage!
    const view = createEntityView(assets, tc);
    updateEntityView(view, assets, state, tc, 0);
    const settledVer = view.shadowVersion ?? 0;
    expect(settledVer).toBeGreaterThan(0);

    // Flames advance across time on layer 0, while TC shadows on layer 1 remain unchanged.
    for (const t of [0.1, 0.2, 0.3, 0.4, 0.5]) {
      updateEntityView(view, assets, state, tc, t);
      expect(view.shadowVersion).toBe(settledVer);
    }

    // Destroying the building retires both main and annex shadows -> bumps shadowVersion!
    tc.dead = true;
    updateEntityView(view, assets, state, tc, 0.6);
    expect(view.shadowVersion).toBeGreaterThan(settledVer);
  });

  it('never bleeds behind-building occlusion silhouettes over foreground units around a large Castle (#463)', () => {
    const assets = fakeAssets();
    const outlineFrames = [{ x: 0, y: 0, w: 66, h: 56, cx: 28, cy: 52 }];
    const bodyFrames = [{ x: 0, y: 0, w: 66, h: 56, cx: 28, cy: 52 }];
    const castleFrames = [{ x: 0, y: 0, w: 364, h: 394, cx: 184, cy: 310 }];
    assets.entities.cavalier = {
      category: 'unit',
      animations: { idle: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 } },
      atlases: {
        idle: { image: 'cavalier/idle.png', size: [66, 56], framesInFile: 1, frames: bodyFrames },
        'idle-outline': { image: 'cavalier/idle-outline.png', size: [66, 56], framesInFile: 1, frames: outlineFrames },
      },
    };
    assets.entities.castle = {
      category: 'building',
      animations: { idle: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 } },
      atlases: {
        idle: { image: 'castle/idle.png', size: [364, 394], framesInFile: 1, frames: castleFrames },
        'idle-playercolor': { image: 'castle/idle-playercolor.png', size: [364, 394], framesInFile: 1, frames: castleFrames },
        'idle-damage': { image: 'castle/idle-damage.png', size: [364, 394], framesInFile: 1, frames: castleFrames },
      },
    };
    addTextures(assets.textures, [
      'cavalier/idle.png',
      'cavalier/idle-outline.png',
      'castle/idle.png',
      'castle/idle-playercolor.png',
      'castle/idle-damage.png',
    ]);

    const state = createGame(463);
    // Clear default entities and place a burning 4x4 Inca Castle at (20, 20) (radius 2).
    const castle: Entity = {
      id: state.nextId++,
      kind: 'castle',
      owner: 2,
      position: { x: 20, y: 20 },
      hp: 2000,
      maxHp: 4800,
      radius: 2,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const makeCav = (x: number, y: number): Entity => ({
      id: state.nextId++,
      kind: 'cavalier',
      owner: 1,
      position: { x, y },
      hp: 120,
      maxHp: 120,
      radius: 0.35,
      activity: 'idle',
      order: { kind: 'idle' },
    });

    // 1. Foreground Cavaliers standing in front of SW (+x) wall (doorway & West corner).
    const frontSwDoor = makeCav(22.35, 20.0);
    const frontSwCorner = makeCav(22.15, 17.75); // depth 39.9 < 40, yet strictly in front of +x wall!
    // 2. Foreground Cavalier standing in front of SE (+y) wall near East corner.
    const frontSeCorner = makeCav(17.75, 22.15); // depth 39.9 < 40, yet strictly in front of +y wall!
    // 3. Cavalier in open grass outside Castle's transparent left sprite corner.
    const openGrassLeft = makeCav(21.2, 16.5);
    // 4. Cavaliers genuinely behind the Castle (NW back wall & North corner).
    const behindNw = makeCav(20.0, 17.65);
    const behindNorth = makeCav(17.5, 17.5);

    state.entities = [castle, frontSwDoor, frontSwCorner, frontSeCorner, openGrassLeft, behindNw, behindNorth];
    const views = new Map<string, EntityView>();
    for (const e of state.entities) {
      const v = createEntityView(assets, e);
      updateEntityView(v, assets, state, e, 0);
      views.set(`e${e.id}`, v);
    }

    updateOcclusion(views, state);

    // Foreground & open-grass units MUST NOT light up behind-building silhouettes.
    expect(views.get(`e${frontSwDoor.id}`)!.outline.mesh.visible).toBe(false);
    expect(views.get(`e${frontSwCorner.id}`)!.outline.mesh.visible).toBe(false);
    expect(views.get(`e${frontSeCorner.id}`)!.outline.mesh.visible).toBe(false);
    expect(views.get(`e${openGrassLeft.id}`)!.outline.mesh.visible).toBe(false);

    // Genuinely behind-Castle units MUST show their silhouette cleanly ABOVE the
    // Castle's body/color/damage, yet STRICTLY UNDERNEATH foreground Cavaliers!
    const castleView = views.get(`e${castle.id}`)!;
    const frontDoorView = views.get(`e${frontSwDoor.id}`)!;
    for (const behind of [behindNw, behindNorth]) {
      const behindView = views.get(`e${behind.id}`)!;
      expect(behindView.outline.mesh.visible).toBe(true);
      expect(behindView.outline.mesh.renderOrder).toBeGreaterThan(castleView.body.mesh.renderOrder);
      expect(behindView.outline.mesh.renderOrder).toBeGreaterThan(castleView.color.mesh.renderOrder);
      expect(behindView.outline.mesh.renderOrder).toBeGreaterThan(castleView.damage!.mesh.renderOrder);
      expect(behindView.outline.mesh.renderOrder).toBeLessThan(frontDoorView.body.mesh.renderOrder);
    }
  });

  it('draws unpacked trebuchet idle instead of holding a stale packed pose while multi-page attack sheets load (#463)', () => {
    const assets = fakeAssets();
    const oneFrame = [{ x: 0, y: 0, w: 64, h: 64, cx: 32, cy: 48 }];
    assets.entities.trebuchet = {
      category: 'unit',
      animations: {
        idle: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 },
        pack: { frames: 3, directions: 1, frameSeconds: 0, mirroringMode: 0 },
      },
      atlases: {
        idle: { image: 'treb/packed-idle.png', size: [64, 64], framesInFile: 1, frames: oneFrame },
        pack: {
          image: 'treb/pack.png', size: [192, 64], framesInFile: 3,
          frames: [0, 1, 2].map(i => ({ x: i * 64, y: 0, w: 64, h: 64, cx: 32, cy: 48 })),
        },
      },
    };
    assets.entities['trebuchet-unpacked'] = {
      category: 'unit',
      animations: {
        idle: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 },
        attack: { frames: 22, directions: 1, frameSeconds: 0.1, mirroringMode: 0 },
      },
      atlases: {
        idle: { image: 'treb/unpacked-idle.png', size: [64, 64], framesInFile: 1, frames: oneFrame },
        attack: {
          image: 'treb/unpacked-attack.png', size: [1408, 64], framesInFile: 22,
          frames: Array.from({ length: 22 }, (_, i) => ({ x: i * 64, y: 0, w: 64, h: 64, cx: 32, cy: 48 })),
        },
      },
    };
    // Packed idle & unpacked idle are resident; multi-page unpacked attack is initially cold.
    addTextures(assets.textures, ['treb/packed-idle.png', 'treb/unpacked-idle.png']);
    const requested: string[] = [];
    assets.loadTexture = image => { requested.push(image); };

    const state = createGame(463);
    const treb: Entity = {
      id: state.nextId++,
      kind: 'trebuchet',
      owner: 1,
      position: { x: 25, y: 25 },
      hp: 150,
      maxHp: 150,
      radius: 0.5,
      unpacked: false,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(treb);

    const view = createEntityView(assets, treb);
    updateEntityView(view, assets, state, treb, 0);
    expect(view.body.textureImage).toBe('treb/packed-idle.png');

    // Now the trebuchet is unpacked and starts attacking while attack pages are cold:
    // it must immediately switch to unpacked-idle (never holding packed-idle while firing!)
    // and still request the cold attack sheet.
    treb.unpacked = true;
    treb.activity = 'attacking';
    treb.attackWindup = 10;
    updateEntityView(view, assets, state, treb, 1);
    expect(requested).toContain('treb/unpacked-attack.png');
    expect(view.body.textureImage).toBe('treb/unpacked-idle.png');

    // As soon as the attack sheet finishes loading, the very next frame advances to unpacked-attack!
    addTextures(assets.textures, ['treb/unpacked-attack.png']);
    updateEntityView(view, assets, state, treb, 1.05);
    expect(view.body.textureImage).toBe('treb/unpacked-attack.png');
  });

  it('sorts behind-building outlines above all visible animationLayers pieces on undamaged Stone Gates while staying below foreground units (#463)', () => {
    const assets = fakeAssets();
    const unitFrames = [{ x: 0, y: 0, w: 60, h: 56, cx: 30, cy: 50 }];
    const gateFrames = [{ x: 0, y: 0, w: 220, h: 180, cx: 110, cy: 140 }];
    assets.entities.cavalier = {
      category: 'unit',
      animations: { idle: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 } },
      atlases: {
        idle: { image: 'cavalier/idle.png', size: [60, 56], framesInFile: 1, frames: unitFrames },
        'idle-outline': { image: 'cavalier/idle-outline.png', size: [60, 56], framesInFile: 1, frames: unitFrames },
      },
    };
    assets.entities['stone-gate'] = {
      category: 'building',
      animations: {
        idle: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 },
        pillar: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 },
        wall: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 },
      },
      atlases: {
        idle: { image: 'gate/base.png', size: [220, 180], framesInFile: 1, frames: gateFrames },
        pillar: { image: 'gate/pillar.png', size: [220, 180], framesInFile: 1, frames: gateFrames },
        'pillar-playercolor': { image: 'gate/pillar-pc.png', size: [220, 180], framesInFile: 1, frames: gateFrames },
        wall: { image: 'gate/wall.png', size: [220, 180], framesInFile: 1, frames: gateFrames },
        'wall-playercolor': { image: 'gate/wall-pc.png', size: [220, 180], framesInFile: 1, frames: gateFrames },
      },
      animationLayers: {
        idle: [
          { animation: 'idle', x: 0, y: 0 },
          { animation: 'pillar', x: 0, y: 0 },
          { animation: 'wall', x: 0, y: 0 },
        ],
      },
    };
    addTextures(assets.textures, [
      'cavalier/idle.png', 'cavalier/idle-outline.png',
      'gate/base.png', 'gate/pillar.png', 'gate/pillar-pc.png', 'gate/wall.png', 'gate/wall-pc.png',
    ]);

    const state = createGame(463);
    const gate: Entity = {
      id: state.nextId++,
      kind: 'stone-gate',
      owner: 2,
      position: { x: 20, y: 20 },
      hp: 2750,
      maxHp: 2750, // undamaged!
      radius: 1.5,
      footprint: { x: 2, y: 0.5 },
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const behindUnit: Entity = {
      id: state.nextId++,
      kind: 'cavalier',
      owner: 1,
      position: { x: 19.5, y: 19.0 }, // behind gate (depth 38.5 < 40)
      hp: 120,
      maxHp: 120,
      radius: 0.35,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    const frontUnit: Entity = {
      id: state.nextId++,
      kind: 'cavalier',
      owner: 1,
      position: { x: 20.5, y: 20.9 }, // strictly in front of +y edge (20.5) -> depth 41.4 > 40
      hp: 120,
      maxHp: 120,
      radius: 0.35,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities = [gate, behindUnit, frontUnit];

    const views = new Map<string, EntityView>();
    for (const e of state.entities) {
      const v = createEntityView(assets, e);
      updateEntityView(v, assets, state, e, 0);
      views.set(`e${e.id}`, v);
    }

    updateOcclusion(views, state);

    const gateView = views.get(`e${gate.id}`)!;
    const behindView = views.get(`e${behindUnit.id}`)!;
    const frontView = views.get(`e${frontUnit.id}`)!;

    expect(frontView.outline.mesh.visible).toBe(false);
    expect(behindView.outline.mesh.visible).toBe(true);
    // Must sort strictly above the base AND every visible animationLayers annex & playercolor piece!
    expect(behindView.outline.mesh.renderOrder).toBeGreaterThan(gateView.body.mesh.renderOrder);
    for (let i = 0; i < gateView.annexes.length; i++) {
      expect(gateView.annexes[i].mesh.visible).toBe(true);
      expect(gateView.annexColors[i].mesh.visible).toBe(true);
      expect(behindView.outline.mesh.renderOrder).toBeGreaterThan(gateView.annexes[i].mesh.renderOrder);
      expect(behindView.outline.mesh.renderOrder).toBeGreaterThan(gateView.annexColors[i].mesh.renderOrder);
    }
    // Yet strictly underneath the foreground unit standing in front of the gate!
    expect(behindView.outline.mesh.renderOrder).toBeLessThan(frontView.body.mesh.renderOrder);
  });

  it('verifies opaque occluder pixels with 5-point sampling and 3/5 enter vs 2/5 exit hysteresis (DataTexture & BC1, #466)', () => {
    const assets = fakeAssets();
    const unitFrames = [{ x: 0, y: 0, w: 40, h: 40, cx: 20, cy: 20 }];
    const castleFrames = [{ x: 0, y: 0, w: 200, h: 200, cx: 100, cy: 100 }];
    assets.entities.cavalier = {
      category: 'unit',
      animations: { idle: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 } },
      atlases: {
        idle: { image: 'cavalier/idle.png', size: [40, 40], framesInFile: 1, frames: unitFrames },
        'idle-outline': { image: 'cavalier/idle-outline.png', size: [40, 40], framesInFile: 1, frames: unitFrames },
      },
    };
    assets.entities.castle = {
      category: 'building',
      animations: { idle: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 } },
      atlases: {
        idle: { image: 'castle/alpha-castle.png', size: [200, 200], framesInFile: 1, frames: castleFrames },
      },
    };
    addTextures(assets.textures, ['cavalier/idle.png', 'cavalier/idle-outline.png']);

    // Build a 200x200 castle texture whose center 100x100 ([50..150)) is opaque and outer 50px corners are transparent.
    const rgba = new Uint8Array(200 * 200 * 4);
    for (let y = 50; y < 150; y++) {
      for (let x = 50; x < 150; x++) {
        const off = (y * 200 + x) * 4;
        rgba[off] = 180; rgba[off + 1] = 170; rgba[off + 2] = 160; rgba[off + 3] = 255;
      }
    }
    const alphaTex = new THREE.DataTexture(rgba, 200, 200, THREE.RGBAFormat);
    alphaTex.flipY = true;
    alphaTex.needsUpdate = true;
    assets.textures.set('castle/alpha-castle.png', alphaTex);

    const state = createGame(466);
    const castle: Entity = {
      id: state.nextId++, kind: 'castle', owner: 2, position: { x: 20, y: 20 },
      hp: 4800, maxHp: 4800, radius: 2, activity: 'idle', order: { kind: 'idle' },
    };
    const cav: Entity = {
      id: state.nextId++, kind: 'cavalier', owner: 1, position: { x: 19, y: 19 },
      hp: 120, maxHp: 120, radius: 0.35, activity: 'idle', order: { kind: 'idle' },
    };
    state.entities = [castle, cav];

    const castleView = createEntityView(assets, castle);
    const cavView = createEntityView(assets, cav);
    updateEntityView(castleView, assets, state, castle, 0);
    updateEntityView(cavView, assets, state, cav, 0);

    // Anchor castle at screen (0, 0) (span [-100, 100], opaque stone core [-50, 50]).
    // Unit is 40x40 (halfW=20, halfH=20 -> 5 sample points at (cx, cy) and (cx±5, cy±5)).
    castleView.body.mesh.position.set(0, 0, 0);
    castleView.body.mesh.scale.set(200, 200, 1);
    cavView.body.mesh.scale.set(40, 40, 1);
    const views = new Map<string, EntityView>([[`e${castle.id}`, castleView], [`e${cav.id}`, cavView]]);

    // 1. Inside Castle's transparent top-left corner: 100% AABB overlap, 0/5 opaque hits -> NOT occluded!
    cavView.body.mesh.position.set(-75, 75, 0);
    updateOcclusion(views, state);
    expect(cavView.outline.mesh.visible).toBe(false);

    // 2. Straddling opaque edge with exactly 2/5 opaque hits ((-47, ±5) hit; (-52, 0) & (-57, ±5) miss):
    // below 3/5 enter threshold -> stays OFF.
    cavView.body.mesh.position.set(-52, 0, 0);
    updateOcclusion(views, state);
    expect(cavView.outline.mesh.visible).toBe(false);

    // 3. Stepping inward to (-48, 0) hits 3/5 opaque points ((-48, 0) & (-43, ±5)) -> ENTERS occlusion!
    cavView.body.mesh.position.set(-48, 0, 0);
    updateOcclusion(views, state);
    expect(cavView.outline.mesh.visible).toBe(true);

    // 4. Jittering back to (-52, 0) with 2/5 opaque hits -> hysteresis (>= 2/5) KEEPS contour on!
    cavView.body.mesh.position.set(-52, 0, 0);
    updateOcclusion(views, state);
    expect(cavView.outline.mesh.visible).toBe(true);

    // 5. Stepping into transparent border (-58, 0) -> 0/5 opaque hits cleanly exits occlusion.
    cavView.body.mesh.position.set(-58, 0, 0);
    updateOcclusion(views, state);
    expect(cavView.outline.mesh.visible).toBe(false);

    // 6. BC1 CompressedTexture punch-through alpha (8x8 = 2x2 blocks: left column transparent code=3, right opaque).
    const bc1Data = new Uint8Array(2 * 2 * 8);
    for (let by = 0; by < 2; by++) {
      // Left block (bx=0): c0=0, c1=0 (c0<=c1 -> punch-through), all 16 indices = 3 (0xff) -> transparent
      const leftOff = (by * 2 + 0) * 8;
      bc1Data[leftOff + 4] = 0xff; bc1Data[leftOff + 5] = 0xff;
      bc1Data[leftOff + 6] = 0xff; bc1Data[leftOff + 7] = 0xff;
      // Right block (bx=1): c0=0xffff > c1=0 -> opaque
      const rightOff = (by * 2 + 1) * 8;
      bc1Data[rightOff] = 0xff; bc1Data[rightOff + 1] = 0xff;
    }
    const bc1Tex = new THREE.CompressedTexture(
      [{ data: bc1Data, width: 8, height: 8 } as unknown as ImageData],
      8, 8, THREE.RGBA_S3TC_DXT1_Format,
    );
    bc1Tex.flipY = false;
    bc1Tex.needsUpdate = true;
    (castleView.body.mesh.material as THREE.MeshBasicMaterial).map = bc1Tex;

    // Left transparent half of BC1 castle -> 0/5 opaque hits -> NOT occluded.
    cavView.body.mesh.position.set(-50, 0, 0);
    updateOcclusion(views, state);
    expect(cavView.outline.mesh.visible).toBe(false);

    // Right opaque half of BC1 castle -> 5/5 opaque hits -> OCCLUDED.
    cavView.body.mesh.position.set(50, 0, 0);
    updateOcclusion(views, state);
    expect(cavView.outline.mesh.visible).toBe(true);
  });

  it('pre-warms all unique pages of the active direction on multi-page animations and during trebuchet unpacking with O(1) cache stability (#466)', () => {
    const assets = fakeAssets();
    const mkPages = (prefix: string) => [0, 1, 2, 3].map(i => ({ image: `${prefix}-p${i}.png`, size: [128, 128] as [number, number] }));
    const mkMultiFrames = (pageFor: (dir: number, f: number) => number) => {
      const frames: Atlas['frames'] = [];
      for (let d = 0; d < 16; d++) {
        for (let f = 0; f < 4; f++) {
          frames.push({ x: 0, y: 0, w: 32, h: 32, cx: 16, cy: 24, page: pageFor(d, f) });
        }
      }
      return frames;
    };
    // Dir 0 (East) spans pages p0 & p2; Dir 4 (South) spans pages p1 & p3.
    const attackFrames = mkMultiFrames((d, f) => (d === 0 ? (f < 2 ? 0 : 2) : (f < 2 ? 1 : 3)));
    const packFrames = Array.from({ length: 16 * 3 }, () => ({ x: 0, y: 0, w: 32, h: 32, cx: 16, cy: 24 }));
    const idleFrames = Array.from({ length: 16 }, () => ({ x: 0, y: 0, w: 32, h: 32, cx: 16, cy: 24 }));

    assets.entities.trebuchet = {
      category: 'unit',
      animations: {
        idle: { frames: 1, directions: 16, frameSeconds: 0, mirroringMode: 0 },
        pack: { frames: 3, directions: 16, frameSeconds: 0, mirroringMode: 0 },
      },
      atlases: {
        idle: { image: 'treb/packed-idle.png', size: [32, 32], framesInFile: 16, frames: idleFrames },
        pack: { image: 'treb/pack.png', size: [32, 32], framesInFile: 48, frames: packFrames },
      },
    };
    assets.entities['trebuchet-unpacked'] = {
      category: 'unit',
      animations: {
        idle: { frames: 1, directions: 16, frameSeconds: 0, mirroringMode: 0 },
        attack: { frames: 4, directions: 16, frameSeconds: 0.05, mirroringMode: 0 },
      },
      atlases: {
        idle: { image: 'treb/unpacked-idle.png', size: [32, 32], framesInFile: 16, frames: idleFrames },
        attack: { image: 'treb/atk-p0.png', size: [128, 128], framesInFile: 64, pages: mkPages('treb/atk'), frames: attackFrames },
        'attack-shadow': { image: 'treb/atk-sh-p0.png', size: [128, 128], framesInFile: 64, pages: mkPages('treb/atk-sh'), frames: attackFrames },
        'attack-playercolor': { image: 'treb/atk-pc-p0.png', size: [128, 128], framesInFile: 64, pages: mkPages('treb/atk-pc'), frames: attackFrames },
      },
    };
    addTextures(assets.textures, ['treb/packed-idle.png', 'treb/pack.png']);

    const requested: string[] = [];
    assets.loadTexture = image => { requested.push(image); };

    const state = createGame(466);
    const treb: Entity = {
      id: state.nextId++, kind: 'trebuchet', owner: 1, position: { x: 25, y: 25 },
      hp: 150, maxHp: 150, radius: 0.5, unpacked: false, packingTicks: 100,
      activity: 'idle', order: { kind: 'idle' },
    };
    state.entities.push(treb);

    const view = createEntityView(assets, treb);
    // Facing screen-East (dir 0 -> world angle 3*Math.PI/4): unpacking pre-warms unpacked idle + dir-0 attack pages (p0, p2) only!
    view.facing = (3 * Math.PI) / 4;
    updateEntityView(view, assets, state, treb, 0);
    expect(requested).toContain('treb/unpacked-idle.png');
    expect(requested).toContain('treb/atk-p0.png');
    expect(requested).toContain('treb/atk-p2.png');
    expect(requested).toContain('treb/atk-sh-p0.png');
    expect(requested).toContain('treb/atk-sh-p2.png');
    expect(requested).toContain('treb/atk-pc-p0.png');
    expect(requested).toContain('treb/atk-pc-p2.png');
    expect(requested).not.toContain('treb/atk-p1.png');
    expect(requested).not.toContain('treb/atk-p3.png');

    // Steady frames in the same direction hit the O(1) cache and issue ZERO extra requests.
    requested.length = 0;
    for (let i = 1; i <= 5; i++) {
      treb.packingTicks = 100 - i;
      updateEntityView(view, assets, state, treb, i * 0.05);
    }
    expect(requested).toEqual([]);

    // Turning to screen-West (dir 8 -> world angle -Math.PI/4) while unpacking pre-warms dir-8 pages (p1, p3)!
    view.facing = -Math.PI / 4;
    view.motion = undefined;
    treb.packingTicks = 90;
    updateEntityView(view, assets, state, treb, 0.5);
    expect(requested).toContain('treb/atk-p1.png');
    expect(requested).toContain('treb/atk-p3.png');
    expect(requested).toContain('treb/atk-sh-p1.png');
    expect(requested).toContain('treb/atk-sh-p3.png');
    expect(requested).toContain('treb/atk-pc-p1.png');
    expect(requested).toContain('treb/atk-pc-p3.png');

    // Active multi-page attack on a fresh unpacked trebuchet pre-warms all dir-0 pages on frame 0
    // even before the animation reaches frames on page 2.
    const treb2: Entity = {
      id: state.nextId++, kind: 'trebuchet', owner: 1, position: { x: 28, y: 28 },
      hp: 150, maxHp: 150, radius: 0.5, unpacked: true,
      activity: 'attacking', attackWindup: 20, order: { kind: 'idle' },
    };
    state.entities.push(treb2);
    addTextures(assets.textures, ['treb/unpacked-idle.png', 'treb/atk-p0.png', 'treb/atk-sh-p0.png', 'treb/atk-pc-p0.png']);
    const view2 = createEntityView(assets, treb2);
    view2.facing = (3 * Math.PI) / 4;
    requested.length = 0;
    updateEntityView(view2, assets, state, treb2, 0);
    expect(requested).toEqual(['treb/atk-p2.png', 'treb/atk-sh-p2.png', 'treb/atk-pc-p2.png']);
    requested.length = 0;
    updateEntityView(view2, assets, state, treb2, 0.02);
    expect(requested).toEqual([]);
  });

  it('advances high-FPS swing frames via sub-tick motionTime while keeping soundPose strictly on the authoritative tick clock (#466)', () => {
    const assets = fakeAssets();
    const frames = Array.from({ length: 60 }, (_, i) => ({ x: i * 4, y: 0, w: 4, h: 4, cx: 2, cy: 2 }));
    assets.entities.mangonel = {
      category: 'unit',
      animations: {
        idle: { frames: 1, directions: 1, frameSeconds: 0, mirroringMode: 0 },
        attack: { frames: 60, directions: 1, frameSeconds: 0.016, mirroringMode: 0 },
      },
      atlases: {
        idle: { image: 'mangonel/idle.png', size: [4, 4], framesInFile: 1, frames: [frames[0]] },
        attack: { image: 'mangonel/attack.png', size: [240, 4], framesInFile: 60, frames },
      },
    };
    addTextures(assets.textures, ['mangonel/idle.png', 'mangonel/attack.png']);

    const state = createGame(466);
    state.rules = structuredClone(state.rules);
    state.rules.units.mangonel.attackReleaseSeconds = 0.05;
    state.rules.units.mangonel.attackReloadSeconds = 6.0;
    state.tick = 20; // authoritative simTime = 1.000s

    const mangonel: Entity = {
      id: state.nextId++, kind: 'mangonel', owner: 1, position: { x: 25, y: 25 },
      hp: 50, maxHp: 50, radius: 0.5,
      activity: 'attacking', attackWindup: 1, order: { kind: 'idle' },
    };
    state.entities.push(mangonel);

    const view = createEntityView(assets, mangonel);
    // Tick 20 (simTime = 1.000, swing = 0.000): sub-tick motionTime advances frames 0 -> 1 -> 2 -> 3 smoothly!
    updateEntityView(view, assets, state, mangonel, 1.000);
    expect(view.frameIndex).toBe(0);
    expect(view.soundPose?.frame).toBe(0);
    const swingSoundKey = view.soundPose?.key;
    expect(swingSoundKey).toBe('mangonel/attack/20');

    // Same tick, +0.018s -> fast-path invalidates and draws visual frame 1, while soundPose stays pinned at frame 0 & same key!
    updateEntityView(view, assets, state, mangonel, 1.018);
    expect(view.frameIndex).toBe(1);
    expect(view.soundPose?.frame).toBe(0);
    expect(view.soundPose?.key).toBe(swingSoundKey);

    // Same tick, +0.034s -> crosses > half tick; soundPose key MUST NOT flip to /21!
    updateEntityView(view, assets, state, mangonel, 1.034);
    expect(view.frameIndex).toBe(2);
    expect(view.soundPose?.frame).toBe(0);
    expect(view.soundPose?.key).toBe(swingSoundKey);

    // Next authoritative tick 21 (simTime = 1.050, swing = 0.050s): soundPose advances to frame 3 with identical swing key.
    state.tick = 21;
    mangonel.attackWindup = undefined;
    mangonel.attackCooldown = 119;
    updateEntityView(view, assets, state, mangonel, 1.050);
    expect(view.frameIndex).toBe(3);
    expect(view.soundPose?.frame).toBe(3);
    expect(view.soundPose?.key).toBe(swingSoundKey);

    // Clamps excess sub-tick offset to TICK_SECONDS (0.05s -> 0.05 + 0.05 = 0.10s -> frame 6).
    updateEntityView(view, assets, state, mangonel, 1.050 + 0.08);
    expect(view.frameIndex).toBe(6);
    expect(view.soundPose?.frame).toBe(3);
    expect(view.soundPose?.key).toBe(swingSoundKey);
  });
});
