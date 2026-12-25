/** #294: an Imperial Japanese town center draws player colour only where its own art has a mask. */
import assert from 'node:assert/strict';
import { ownedManifest, startServer, launchBrowser, newPage } from './smoke-harness.mjs';
import { createGame } from '../src/sim/game.ts';
import { rulesFromManifest } from '../src/sim/data.ts';
import { SNAPSHOT_VERSION } from '../src/dev-session.ts';
import { updateVisibility } from '../src/sim/visibility.ts';

const manifest = ownedManifest();
assert(manifest.civilizations?.japanese, 'owned import publishes the Japanese profile');
const rules = rulesFromManifest(manifest), state = createGame(294, rules, { 1: 'japanese', 2: 'britons' });
state.entities = state.entities.filter(e => e.kind === 'town-center');
state.terrain.fill(0); state.elevation.fill(0);
state.players[1].age = 3;
const tc = state.entities.find(e => e.owner === 1)!;
updateVisibility(state);
const { rules: ignored, ...saved } = state;
const server = await startServer({ plugins: [{
  name: 'tc-annex-fixture', enforce: 'pre', transform(code, id) {
    if (!id.endsWith('/src/main.ts')) return;
    assert(code.includes('renderer.render(scene, camera);') && code.includes('let paused = false;'));
    return code.replace('let paused = false;', 'let paused = true;').replace('renderer.render(scene, camera);',
      'Object.assign(globalThis, { __tc: { views } }); renderer.render(scene, camera);');
  },
}], port: 5272 });
const browser = await launchBrowser();
try {
  const { page, errors } = await newPage(browser);
  await page.evaluateOnNewDocument('globalThis.__name = f => f');
  await page.evaluateOnNewDocument(snapshot => sessionStorage.setItem('open-empires-lab:dev-session', JSON.stringify(snapshot)),
    { version: SNAPSHOT_VERSION, rulesOrigin: rules.origin, state: saved });
  await page.goto('http://127.0.0.1:5272/?solo=1', { waitUntil: 'networkidle0', timeout: 120_000 });
  const query = (q: object): Promise<any> => page.evaluate(q => (window as any).__empiresDebug(q), q);
  assert((await query({ type: 'snapshot' })).entities.some((e: any) => e.id === tc.id), 'fixture resumed');
  await query({ type: 'look', entity: tc.id });
  await page.waitForNetworkIdle({ idleTime: 500, timeout: 30_000 });
  const pieces = await page.evaluate(id => {
    const view = (globalThis as any).__tc.views.get(`e${id}`);
    return view.annexes.map((piece: any, index: number) => ({
      art: piece.textureImage, color: view.annexColors[index].mesh.visible ? view.annexColors[index].textureImage : null,
    }));
  }, tc.id);
  console.log(JSON.stringify(pieces));
  const art = (stem: string) => pieces.find((p: any) => p.art?.includes(stem));
  assert(art('annex0-idle-imperial')?.color?.includes('annex0-idle-imperial-playercolor'), 'main piece keeps its own mask');
  assert(art('annex2-idle-imperial'), 'front piece draws Imperial art');
  assert.equal(art('annex2-idle-imperial').color, null, 'front piece borrows no other age’s mask');
  for (const piece of pieces) {
    if (piece.color) assert(piece.color.startsWith(piece.art.replace(/\.png$/, '').replace(/-p\d+$/, '')), `${piece.art} colour ${piece.color}`);
  }
  // #288: test actual pixels, not just whether a material was attached.
  const hash = (await query({type:'sim'})).synchronizationHash;
  const shadow = await page.evaluate(async id => {
    const v = (window as any).__tc.views.get(`e${id}`);
    const masks = [v.shadow,...v.annexShadows,...(v.layerShadows ?? [])].filter(p=>p.mesh.visible);
    const capture = async () => {
      const result = await (window as any).__empiresDebug({type:'pixels',png:true,rect:[350,170,580,410]});
      const image = new Image(); image.src = `data:image/png;base64,${result.png}`; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width=image.width; canvas.height=image.height;
      const ctx=canvas.getContext('2d')!; ctx.drawImage(image,0,0);
      return ctx.getImageData(0,0,image.width,image.height).data;
    };
    const before=await capture();
    for (const p of masks) p.mesh.material.visible=false;
    let bare;
    try { bare=await capture(); } finally { for (const p of masks) p.mesh.material.visible=true; }
    let darkened=0,lightened=0;
    for (let i=0;i<bare.length;i+=4) {
      const diff=bare[i]+bare[i+1]+bare[i+2]-before[i]-before[i+1]-before[i+2];
      if (diff>3) darkened++; else if (diff< -3) lightened++;
    }
    return {darkened,lightened,visible:masks.map(p=>p.textureImage)};
  },tc.id);
  console.log('TC shadow A/B',shadow);
  assert(shadow.visible.some((key:string)=>key.includes('annex')), 'variant TC must draw its annex shadows');
  assert(shadow.darkened>0 && !shadow.lightened, 'TC masks must darken the ground');
  assert.equal((await query({type:'sim'})).synchronizationHash,hash);
  if (process.env.SCREENSHOT) await page.screenshot({ path: process.env.SCREENSHOT });
  assert.deepEqual(errors, []);
  console.log('TC ANNEX COLOUR GREEN: every visible annex colour mask matches its own art');
} finally { await browser.close(); await server.close(); }
