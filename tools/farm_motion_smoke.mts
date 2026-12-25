/** #350. Real input and production renderer; step the solo clock deterministically.
 * Set OWNED_PUBLIC to an existing publication, never a depot or writable symlink.
 * REPORT_BASELINE=1 records the old behavior without claiming an acceptance pass. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { launchBrowser, newPage, root, startServer } from './smoke-harness.mjs';
import { immutableWatch } from './vite-watch.ts';
import { createGame } from '../src/sim/game.ts';
import { rulesFromManifest } from '../src/sim/data.ts';
import { updateVisibility } from '../src/sim/visibility.ts';
import { SNAPSHOT_VERSION } from '../src/dev-session.ts';

const publicDir = resolve(process.env.OWNED_PUBLIC ?? join(root, 'public'));
const rules = rulesFromManifest(JSON.parse(readFileSync(join(publicDir, 'imported/aoe2/manifest.json'), 'utf8')));
const base = process.env.REPORT_BASELINE === '1';
mkdirSync(join(root, '.local'), { recursive: true });
const out = mkdtempSync(join(root, '.local', `motion350-${base ? 'before' : 'after'}-`));
const state = createGame(350, rules);
state.entities = state.entities.filter(e => e.kind === 'town-center' || e.kind === 'villager');
state.terrain.fill(0); state.elevation.fill(0);
const home = state.entities.find(e => e.kind === 'town-center' && e.owner === 1)!;
const worker = state.entities.find(e => e.kind === 'villager' && e.owner === 1)!;
const position = { x: home.position.x + 7.5, y: home.position.y + 0.5 };
const id = state.nextId++;
const { hp, radius } = rules.buildings.farm;
state.entities.push({ id, kind: 'farm', owner: 1, position, hp, maxHp: hp, radius,
  amount: 100, resourceKind: 'food', activity: 'idle', order: { kind: 'idle' } });
worker.position = { x: position.x - 3, y: position.y };
updateVisibility(state);
const { rules: ignored, ...saved } = state;
const port = 5371;
const server = await startServer({ root, publicDir, port, plugins: [{
  name: 'farm-motion-clock', enforce: 'pre',
  // The publication is a read-only input, not a tree of hot-reload sources.
  config: () => ({ server: { watch: immutableWatch } }),
  transform(code, file) {
    if (!file.endsWith('/src/main.ts')) return;
    const anchor = 'renderer.setAnimationLoop(now => {';
    assert(code.includes('let paused = false;') && code.includes(anchor));
    return code.replace('let paused = false;', 'let paused = true;').replace(anchor,
      `window.__farmStep = () => { if (!paused || shared) throw Error('not paused solo');
         stepGame(game); stepGame(game); };\n${anchor}`);
  },
}] });
try {
  const browser = await launchBrowser();
  try {
    const { page, errors } = await newPage(browser);
    await page.evaluateOnNewDocument(data => sessionStorage.setItem('open-empires-lab:dev-session', JSON.stringify(data)),
      { version: SNAPSHOT_VERSION, rulesOrigin: rules.origin, state: saved });
    await page.goto(`http://127.0.0.1:${port}/?solo=1`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof (window as any).__farmStep === 'function' &&
      typeof (window as any).__empiresDebug === 'function', { timeout: 120_000, polling: 100 });
    const query = (q: object): Promise<any> => page.evaluate(q => (window as any).__empiresDebug(q), q);
    assert.equal((await query({ type: 'sim' })).tick, 0);
    const farm = (await query({ type: 'snapshot' })).entities.find((e: any) => e.id === id);
    assert.equal(farm.kind, 'farm'); assert.deepEqual(farm.position, position);
    await query({ type: 'look', entity: id });
    await query({ type: 'select', ids: [worker.id] });
    const { screen } = (await query({ type: 'entities', id })).entities[0];
    await page.mouse.click(screen.x, screen.y, { button: 'right' });
    await page.mouse.move(20, 20);
    const assigned = (await query({ type: 'snapshot' })).entities.find((e: any) => e.id === worker.id);
    assert.equal(assigned.order.kind, 'gather'); assert.equal(assigned.order.targetId, id);
    const rows: Array<{ tick: number; stock: number; activity: string; pos: { x: number; y: number };
      frame?: number; animation?: string; visible: boolean }> = [];
    for (let i = 0; i < 600; i++) {
      const sample = await page.evaluate(async ({ unit, farm }) => {
        const w = window as any;
        w.__farmStep();
        await new Promise(requestAnimationFrame); await new Promise(requestAnimationFrame);
        const s = await w.__empiresDebug({ type: 'snapshot' });
        const view = (await w.__empiresDebug({ type: 'entities', id: unit })).entities[0];
        const actor = s.entities.find((e: any) => e.id === unit);
        return { tick: s.tick, stock: s.players[1].food, left: s.entities.find((e: any) => e.id === farm).amount,
          activity: view.activity, pos: actor.position, screen: view.screen, animation: view.animation,
          frame: view.frame, visible: view.bodyVisible, load: actor.carrying?.amount ?? 0 };
      }, { unit: worker.id, farm: id });
      assert.equal(sample.tick, (i + 1) * 2);
      rows.push(sample);
      if (process.env.RECORD_FRAMES === '1' && sample.activity !== 'carrying') {
        await page.screenshot({ path: join(out, `frame-${String(i).padStart(4, '0')}.jpg`) as `${string}.jpg`,
          quality: 90, clip: { x: screen.x - 240, y: screen.y - 160, width: 480, height: 280 } });
      }
      if (sample.stock > state.players[1].food) break;
    }
    const start = rows.findIndex(row => row.activity === 'gathering');
    const end = rows.findIndex(row => row.activity === 'carrying');
    const harvest = rows.slice(start, end);
    const walk = harvest.filter(row => row.activity === 'moving' && row.visible && row.animation?.includes('walk'));
    const work = harvest.filter(row => row.activity === 'gathering' && row.visible && row.animation?.includes('work'));
    const distinct = (samples: typeof rows) => new Set(samples.flatMap(row => row.frame == null ? [] : [row.frame])).size;
    const travel = harvest.reduce((d, r, i) => i ? d + Math.hypot(r.pos.x - harvest[i-1].pos.x, r.pos.y - harvest[i-1].pos.y) : d, 0);
    const summary = { seed: 350, worker: worker.id, farm: id, firstWork: rows[start]?.tick, firstReturn: rows[end]?.tick,
      finalTick: rows.at(-1)?.tick, foodDeposited: rows.at(-1)!.stock - state.players[1].food,
      travel, walkFrames: distinct(walk), workFrames: distinct(work), walkSamples: walk.length,
      animations: [...new Set(rows.map(row => row.animation))], errors };
    writeFileSync(join(out, 'samples.json'), JSON.stringify({ summary, rows }));
    console.log(out, summary);
    assert.deepEqual(errors, []); assert(start >= 0 && end > start && summary.foodDeposited > 0);
    assert(summary.workFrames > 1);
    assert.equal(summary.foodDeposited, 10);
    if (!base) {
      assert(travel > 0 && summary.walkFrames > 1);
      assert(walk.some((row, i) => i && walk[i-1].tick + 2 === row.tick && row.frame !== walk[i-1].frame
        && (row.pos.x !== walk[i-1].pos.x || row.pos.y !== walk[i-1].pos.y)), 'consecutive moving samples must animate');
      assert(work.some(row => row.tick > walk[0].tick), 'resumes work before banking');
    }
  } finally { await browser.close(); }
} finally { await server.close(); }
