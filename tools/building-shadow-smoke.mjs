import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from './smoke-harness.mjs';

// Private server only. Stage after the input checks, without a second launch
// or a new command in the game/debug protocol.
export const shadowFixture = {
  name: 'building-shadow-fixture', enforce: 'pre',
  transform(code, id) {
    if (!id.endsWith('/src/main.ts')) return;
    return code + `
      globalThis.stageShadows = () => {
        paused = revealMap = true;
        zoom = 1;
        const seed = 379;
        let failure;
        const launch = trySoloLaunch({
          seed, map: 'arabia', civilizations: { 1: 'britons', 2: 'teutons' },
        }, rules, message => { failure = message; });
        if (!launch) throw new Error(failure);
        game = launch.state;
        game.terrain.fill(0);
        game.elevation.fill(0);
        game.players[2].age = 1;
        const tc = game.entities.find(e => e.owner === 1 && e.kind === 'town-center');
        tc.position = { x: 50, y: 50 };
        const tower = playerRules(2).buildings['watch-tower'];
        const towers = [54.5, 55.5].map(y => ({
          ...tc, id: game.nextId++, position: {x: 45.5, y}, owner: 2, kind: 'watch-tower',
          hp: tower.hp, maxHp: tower.hp, radius: tower.radius,
        }));
        const tree = game.entities.find(e => e.resourceKind === 'wood');
        tree.position = { x: 55.5, y: 44.5 };
        const worker = game.entities.find(e => e.owner === 1 && e.kind === 'villager');
        worker.position = { x: 53.5, y: 46.5 };
        game.entities = [tc, ...towers, tree, worker];
        resetMatchView();
        scatter.visible = false;
        globalThis.shadowScene = { game, seed, views, camera, assets, renderer, cameraCenter };
      };`;
  },
};

export async function captureShadows(page, publicDir, out = join(root, '.local/379/smoke')) {
  const start = performance.now();
  mkdirSync(out, { recursive: true });
  const manifest = join(publicDir, 'imported/aoe2/manifest.json');
  const info = {
    commit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    manifest: createHash('sha256').update(readFileSync(manifest)).digest('hex'),
    rect: [32, 170, 1216, 320],
  };
  const save = () => writeFileSync(join(out, 'metrics.json'), JSON.stringify(info, null, 2));
  save();
  await page.evaluate(() => globalThis.stageShadows());
  await page.waitForFunction(() => {
    const { game, views, camera } = globalThis.shadowScene;
    return camera.zoom === 1 && game.entities.every((e, i) => {
      const v = views.get('e' + e.id);
      return v && [v.body, v.shadow, ...v.annexes, ...(v.annexShadows ?? []), v.color, ...v.annexColors]
        .every(p => !p.pendingTexture) && v.body.mesh.visible && v.shadow.mesh.visible
        && (i !== 0 || (v.annexes.filter(p => p.mesh.visible).length === 3
          && v.annexShadows?.filter(p => p.mesh.visible).length === 3));
    });
  }, { timeout: 30_000 });
  Object.assign(info, await page.evaluate(async rect => {
    const { game, views, camera, cameraCenter, assets, renderer } = globalThis.shadowScene;
    await renderer.setAnimationLoop(null);
    const pieces = game.entities.map(e => {
      const v = views.get('e' + e.id);
      return { group: v.group, shadows: [v.shadow, ...(v.annexShadows ?? [])], body: v.body };
    });
    globalThis.shadowScene.pieces = pieces;
    const atlas = assets.entities['town-center'].annexes[0].atlases['annex0-idle-shadow'];
    if (!assets.textures.has(assets.terrain.ground.image)) throw Error('Owned grass texture unavailable');
    return {
      seed: globalThis.shadowScene.seed, matchSeed: game.matchSeed, tick: game.tick, origin: game.rules.origin, zoom: camera.zoom, cameraCenter,
      scale: atlas.scale ?? 1, cast: atlas.image,
      colorSpace: (await window.__empiresDebug({ type: 'pixels', rect })).colorSpace,
      profile: assets.shadows, grass: assets.terrain.ground.image,
      entities: game.entities.map(({ id, owner, kind, position }, i) => ({
        id, owner, kind, position, civ: game.players[owner]?.civilization, age: game.players[owner]?.age,
        body: pieces[i].body.textureImage, bodyOrder: pieces[i].body.mesh.renderOrder,
        shadows: pieces[i].shadows.map(({ mesh, textureImage }) => ({
          textureImage, x: mesh.position.x - cameraCenter.x, y: cameraCenter.y - mesh.position.y,
          width: mesh.scale.x, height: mesh.scale.y, order: mesh.renderOrder, visible: mesh.visible,
          opacity: mesh.material.opacity, color: mesh.material.color.toArray(),
          premultipliedAlpha: mesh.material.premultipliedAlpha, blending: mesh.material.blending,
        })),
      })),
    };
  }, info.rect));
  save();
  assert.equal(info.colorSpace, 'srgb');
  assert.equal(info.origin, 'imported');
  assert.equal(info.seed, 379);
  assert.equal(info.tick, 0);
  assert.equal(info.zoom, 1);
  assert.deepEqual(info.cameraCenter, { x: 0, y: -2400 });
  assert.deepEqual(info.profile, { profile: 'Default', color: [0, 0, 0], strength: 1 });
  assert.equal(info.grass, 'terrain/g_grs.png');
  assert.equal(info.entities[0].shadows[1].textureImage, info.cast);
  assert.match(info.cast, /town-center\/annex0-idle-shadow\.png$/);
  assert([1, 2].includes(info.scale));
  assert.deepEqual(info.entities.slice(0, 3).map(e => [e.civ, e.age]), [['britons', 0], ['teutons', 1], ['teutons', 1]]);
  const capture = async (name, enabled = [0, 1, 2, 3, 4], masks = [0, 1, 2, 3]) => {
    const shot = await page.evaluate(async ({ name, rect, enabled, masks }) => {
      const { pieces } = globalThis.shadowScene;
      pieces.forEach(({ group, shadows }, i) => {
        group.visible = enabled.includes(i);
        shadows.forEach(({ mesh }, k) => { mesh.material.visible = masks.includes(k); });
      });
      // Both shelters are on ONE atlas. Clip one half of the actual quad
      // (position and UV together), without moving the other half.
      const cast = pieces[0].shadows[1].mesh;
      const original = cast.geometry, x = cast.position.x;
      if (name === 'noLeft' || name === 'noRight') {
        cast.geometry = original.clone();
        const { position, uv } = cast.geometry.attributes;
        for (let i = 0; i < position.count; i++) {
          if ((position.getX(i) < 0) === (name === 'noLeft')) {
            position.setX(i, 0);
            uv.setX(i, (original.attributes.uv.getX(0) + original.attributes.uv.getX(1)) / 2);
          }
        }
      }
      if (name === 'shift') cast.position.x += 24;
      const shot = await window.__empiresDebug({ type: 'pixels', png: true, rect });
      if (cast.geometry !== original) cast.geometry.dispose();
      cast.geometry = original;
      cast.position.x = x;
      const image = new Image();
      image.src = 'data:image/png;base64,' + shot.png;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      (globalThis.shadowScene.frames ??= {})[name] = ctx.getImageData(0, 0, image.width, image.height).data;
      return shot;
    }, { name, rect: info.rect, enabled, masks });
    assert.equal(shot.width, info.rect[2]);
    assert.equal(shot.height, info.rect[3]);
    writeFileSync(join(out, name + '.png'), Buffer.from(shot.png, 'base64'));
  };
  await capture('full');
  await capture('bare', []);
  await capture('off', undefined, []);
  await capture('towerA', [1]);
  await capture('towerB', [2]);
  if (process.env.SHADOW_LAYERS === '1') {
    for (let i = 0; i < 4; i++) await capture('tc-' + i, [0], [i]);
  }
  for (const name of ['noLeft', 'noRight', 'shift']) await capture(name);
  info.measurements = await page.evaluate(measureShadows, info.rect);
  info.ms = Math.round(performance.now() - start);
  info.failures = shadowFailures(info.measurements);
  save();
  console.log(`Building shadows (${info.ms}ms, sRGB, ${out}):`, info.measurements.full, info.measurements.towers);
  assert.deepEqual(info.failures, [], 'Building shadow calibration: ' + info.failures.join('; '));
}

// Coordinates relative to the TC hotspot, at 96×48 px/tile. The two windows
// contain the exposed lobes of graphic 435; the inner boxes are on its broad
// alpha-89 plateau. Never select samples based on how dark the result looks.
function measureShadows([left, top, width]) {
  const { frames } = globalThis.shadowScene;
  const { bare, off } = frames;
  const index = (x, y) => 4 * ((400 + y - top) * width + 640 + x - left);
  const clear = i => [0, 1, 2].every(c => off[i + c] === bare[i + c]) && bare[i + 1] > 0;
  const ratio = (shot, i) => shot[i + 1] / bare[i + 1];
  const shelter = (shot, [x0, y0, x1, y1], [l, t, r, b]) => {
    const core = [];
    let area = 0, sx = 0, sy = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = index(x, y);
      if (!clear(i)) continue;
      const g = ratio(shot, i);
      if (x >= l && x < r && y >= t && y < b) core.push(g);
      if (g < 0.38) { area++; sx += x; sy += y; }
    }
    core.sort((a, b) => a - b);
    return { samples: core.length, median: core[Math.floor(core.length / 2)], area,
      cx: area && sx / area, cy: area && sy / area };
  };
  const result = {};
  for (const name of ['full', 'off', 'noLeft', 'noRight', 'shift']) {
    result[name] = [
      shelter(frames[name], [-200, -20, -80, 40], [-166, -10, -148, 10]),
      shelter(frames[name], [30, -18, 185, 55], [63, 13, 86, 28]),
    ];
  }
  result.towers = [[-63, -12], [-53, -12], [-63, -2], [-53, -2]].map(([x, y]) => {
    const i = index(432 + x, y);
    if (!clear(i)) throw Error('Tower reference covered by artwork');
    return ['towerA', 'towerB', 'full'].map(name => ratio(frames[name], i));
  });
  return result;
}

function shadowFailures(measurements) {
  const failures = [];
  // Source x1/x2 silhouettes (alpha >= 80, non-body) at their own hotspots:
  // ~1.75k and ~2.2k pixels. Allow boundary filtering and post occlusion.
  // 1 - 2×89/255 = .302, 1 - 2×80/255 = .373, ceiling gives .25.
  for (const [index, side, area, x, y] of [[0, 'Left', 1750, -144, -4], [1, 'Right', 2200, 101, 13]]) {
    for (const name of ['full', 'off', 'noLeft', 'noRight', 'shift']) {
      const m = measurements[name][index];
      const ok = m.samples >= 300 && m.median >= 0.24 && m.median <= 0.38
        && Math.abs(m.area - area) < area * 0.15 && Math.abs(m.cx - x) < 6 && Math.abs(m.cy - y) < 6;
      const broken = name === 'off' || name === 'no' + side || name === 'shift';
      if (ok === broken) failures.push(`${name}/${side}: ${broken ? 'missed negative control' : 'attenuation, coverage or offset'} ${JSON.stringify(m)}`);
    }
  }
  // docs/shadow-overlap-calibration.md. Allow x1 → x2 sampling, plus up
  // to .045 from the .25 ceiling in the native graded overlap.
  const native = [[59, 119, 47, 175], [54, 99, 46, 177], [85, 107, 51, 173], [69, 88, 48, 168]];
  measurements.towers.forEach(([a, b, both], i) => {
    const [A, B, AB, grass] = native[i];
    if (!(Math.max(Math.abs(a - A / grass), Math.abs(b - B / grass), Math.abs(both - AB / grass)) < 0.06
      && both < Math.min(a, b))) failures.push(`tower sample ${i}: ${a}/${b}/${both}`);
  });
  return failures;
}
