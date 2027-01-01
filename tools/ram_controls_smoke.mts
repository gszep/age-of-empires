/** #418: HUD Garrison click (Escape/cancel), normal right-click, Alt-right, real selection clicks and Ungarrison. */
import assert from 'node:assert/strict';
import { startServer, portOf, launchBrowser, newPage, blockImported } from './smoke-harness.mjs';
import { createGame } from '../src/sim/game.ts';
import { FALLBACK_RULES } from '../src/sim/data.ts';
import { SNAPSHOT_VERSION } from '../src/dev-session.ts';
import type { Entity, UnitKind } from '../src/sim/types.ts';

const state = createGame(418, FALLBACK_RULES);
state.entities = state.entities.filter(e => e.owner !== 0);
state.terrain.fill(0);
state.elevation.fill(0); // Debug screen coordinates are flat world projections.
const tc = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
const put = (kind: UnitKind, dx: number, dy: number): Entity => {
  const rule = FALLBACK_RULES.units[kind];
  const e: Entity = { id: state.nextId++, kind, owner: 1, position: { x: tc.position.x + dx, y: tc.position.y + dy },
    hp: rule.hp, maxHp: rule.hp, radius: rule.radius, activity: 'idle', order: { kind: 'idle' } };
  state.entities.push(e); return e;
};
const ram = put('battering-ram', 10, -4);
const damagedRam = put('capped-ram', 13, -4);
damagedRam.hp = 100;
const archer = put('archer', 8, -3);
const infantry = put('militia', 8, -2);
const worker = put('villager', 8, -1);
const { rules: ignored, ...saved } = state;
const server = await startServer({ port: 0 });
const port = portOf(server);
let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined;
try {
  browser = await launchBrowser();
  const { page, errors } = await newPage(browser, { viewport: { width: 1600, height: 1000 } });
  await blockImported(page);
  await page.evaluateOnNewDocument(snapshot => sessionStorage.setItem('open-empires-lab:dev-session', JSON.stringify(snapshot)),
    { version: SNAPSHOT_VERSION, rulesOrigin: FALLBACK_RULES.origin, state: saved });
  await page.goto(`http://127.0.0.1:${port}/?solo=1`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => typeof (window as any).__empiresDebug === 'function', { timeout: 120_000, polling: 100 });
  const query = (q: object): Promise<any> => page.evaluate(q => (window as any).__empiresDebug(q), q);
  const orderOf = async (id: number) => (await query({ type: 'snapshot' })).entities.find((e: Entity) => e.id === id).order;
  const screenOf = async (id: number) => {
    await query({ type: 'look', entity: id });
    const { screen } = (await query({ type: 'entities', id })).entities[0];
    assert(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.matches('canvas.battlefield'), screen));
    return screen;
  };
  const select = async (id: number) => {
    const at = await screenOf(id);
    await page.mouse.click(at.x, at.y);
    assert.deepEqual((await query({ type: 'sim' })).selected, [id], `selection click selected ${id}`);
  };
  const clickButton = async (command: string) => {
    const selector = `#command-grid button[data-command="${command}"]:enabled`;
    await page.waitForSelector(selector, { visible: true });
    const at = await page.$eval(selector, el => { const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
    await page.mouse.click(at.x, at.y);
  };
  const boardAndUnload = async (unit: Entity, carrier: Entity) => {
    assert.deepEqual(await orderOf(unit.id), { kind: 'garrison', targetId: carrier.id, boardRam: true });
    await page.keyboard.press('F3');
    await page.waitForFunction(async (unitId, carrierId) => {
      const { entities } = await (window as any).__empiresDebug({ type: 'snapshot' });
      const cargo = entities.find((e: Entity) => e.id === carrierId)?.garrison;
      return cargo?.length === 1 && cargo[0].id === unitId && !entities.some((e: Entity) => e.id === unitId);
    }, { timeout: 60_000, polling: 100 }, unit.id, carrier.id);
    await page.keyboard.press('F3');
    await select(carrier.id);
    await page.waitForSelector('[data-command="ungarrison"]');
    assert.equal(await page.$eval('[data-command="ungarrison"]', el => [...el.parentElement!.children].indexOf(el) + 1), 5);
    await clickButton('ungarrison');
    await page.waitForFunction(async (unitId, carrierId) => {
      const { entities } = await (window as any).__empiresDebug({ type: 'snapshot' });
      return entities.some((e: Entity) => e.id === unitId) && !entities.find((e: Entity) => e.id === carrierId)?.garrison?.length;
    }, { timeout: 60_000, polling: 100 }, unit.id, carrier.id);
  };
  await page.keyboard.press('F3');
  assert.equal((await query({ type: 'sim' })).connection.paused, true);
  assert((await query({ type: 'snapshot' })).entities.some((e: Entity) => e.id === ram.id && e.kind === ram.kind), 'fixture resumed');
  // Real selection click on the archer, HUD Garrison action, Escape/cancel.
  await select(archer.id);
  await page.waitForSelector('[data-command="garrison"]');
  assert.equal(await page.$eval('[data-command="garrison"]', el => [...el.parentElement!.children].indexOf(el) + 1), 4);
  assert((await page.$eval('[data-command="garrison"]', el => getComputedStyle(el).backgroundImage)).includes('data:image/svg+xml'));
  await clickButton('garrison');
  await page.waitForSelector('[data-command="cancel"]');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('[data-command="cancel"]'));
  await clickButton('garrison');
  await page.waitForSelector('[data-command="cancel"]');
  await clickButton('cancel');
  await page.waitForFunction(() => !document.querySelector('[data-command="cancel"]'));
  await page.keyboard.press('r'); // fallback grid cell four
  await page.waitForSelector('[data-command="cancel"]');
  const ramScreen = await screenOf(ram.id);
  await page.mouse.click(ramScreen.x, ramScreen.y, { button: 'right' });
  await page.waitForFunction(() => !document.querySelector('[data-command="cancel"]'));
  assert.equal((await orderOf(archer.id)).kind, 'idle');
  // Alt on the minimap still orders a fresh move, not a ram target.
  await page.keyboard.down('Alt');
  await page.click('#minimap-canvas', { button: 'right' });
  await page.keyboard.up('Alt');
  assert.equal((await orderOf(archer.id)).kind, 'move');
  await clickButton('garrison');
  await page.mouse.click(ramScreen.x, ramScreen.y);
  await boardAndUnload(archer, ram);
  // Actual infantry boarding through the HUD Garrison action and a real left click.
  await select(infantry.id);
  await clickButton('garrison');
  const ramScreen2 = await screenOf(ram.id);
  await page.mouse.click(ramScreen2.x, ramScreen2.y);
  await boardAndUnload(infantry, ram);
  // Normal right-click of a foot archer onto the healthy own ram.
  await select(archer.id);
  const ramScreen3 = await screenOf(ram.id);
  await page.mouse.click(ramScreen3.x, ramScreen3.y, { button: 'right' });
  await boardAndUnload(archer, ram);
  // Alt cannot hijack explicit repair; Alt-right overrides it on the canvas.
  await select(worker.id);
  await clickButton('repair');
  const damagedScreen = await screenOf(damagedRam.id);
  await page.keyboard.down('Alt');
  await page.mouse.click(damagedScreen.x, damagedScreen.y);
  assert.deepEqual(await orderOf(worker.id), { kind: 'repair', targetId: damagedRam.id });
  await page.mouse.click(damagedScreen.x, damagedScreen.y, { button: 'right' });
  await page.keyboard.up('Alt');
  await boardAndUnload(worker, damagedRam);
  assert.deepEqual(errors, []);
  console.log('RAM CONTROLS SMOKE GREEN: HUD Garrison/Cancel, Escape, hotkey, right cancel, minimap, infantry+archer boarding, repair, Alt-right, Ungarrison');
} finally {
  try { await browser?.close(); } finally { await server.close(); }
}
