/**
 * Opt-in browser smoke for the private live lobby (#380). Not part of any
 * default route or verification stage:
 *
 *   OPEN_CONTENT_ONLY=1 npx tsx tools/lobby_live_smoke.mts
 *
 * Part 1 uses the launcher's own setup (`startLobbyLive`, fixture mode) in
 * this process: a private Vite server with open content and a private lobby
 * host on loopback, a host and a guest in two separate Chrome profiles, and
 * only real input: Ready, Start, select and right-click to move (host and
 * guest), Train villager, reload and reclaim (host and guest), then both
 * players delete their town centre so the match ends and the result is shown,
 * kept across a reload, and late orders are refused.
 *
 * Part 2 runs the launcher itself as a child process, in fixture mode and in
 * the all-human default, opens its private link, stops it with a signal, and
 * checks the link file, its permissions, the console output and that no
 * listener or file is left.
 *
 *   OPEN_CONTENT_ONLY=1 npx tsx tools/lobby_live_smoke.mts --iso
 * adds `&view=iso` to both part-1 lobby links and uses the seated isometric
 * view's projection for the same real click/move/Train/reload/result steps.
 * Also measures both clients' rendered roof and tunic pixels before moving.
 *
 * Settings: FALLBACK_RULES (open content, one civilisation), Arabia, random
 * seed, population 200, shared default speed, headless Chrome on SwiftShader.
 * The three model seats are idle test fixtures: no provider, no model call.
 * Credentials are never printed: they are only counted where they must not be.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Browser, Page } from 'puppeteer';
import { DEFAULT_PORT, root, startLobbyLive } from './lobby_live.mts';
import { blockImported, launchBrowser, newPage } from './smoke-harness.mjs';

const VITE_PORT = Number(process.env.LOBBY_LIVE_SMOKE_PORT ?? 5484);
const ISO = process.argv.includes('--iso');
const withIso = (url: string) => {
  if (!ISO) return url;
  const [base, hash] = url.split('#');
  return `${base}${base.includes('?') ? '&' : '?'}view=iso${hash ? `#${hash}` : ''}`;
};
const evidence = process.env.LOBBY_LIVE_EVIDENCE;

interface Probe {
  phase: string; viewMode: string; painted: boolean; seat: number; tick: number; selected?: number; zoom: number; stored: boolean; fragment: number;
  food: number; population: number; result?: string; trainEnabled: boolean; deleteEnabled: boolean; bar: string; outcome: string;
  colors: Record<string, number>; enemiesSeen: number;
  own: { id: number; kind: string; x: number; y: number; sx: number; sy: number; training?: string }[];
}
const readProbe = (page: Page) => page.evaluate(() => (window as unknown as { __lobbyLive: () => unknown }).__lobbyLive()) as Promise<Probe>;
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function requireMode(state: Probe) {
  const expected = ISO ? 'iso' : 'board';
  check(state.viewMode === expected, `seat ${state.seat}: expected ${expected}, got ${state.viewMode}`);
  return state;
}
const probe = async (page: Page) => requireMode(await readProbe(page));
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const began = Date.now();
/** Progress marker on stderr, so a stalled run shows where it stopped. Never a credential. */
const step = (name: string) => console.error(`[lobby-live smoke +${((Date.now() - began) / 1000).toFixed(1)}s] ${name}`);
/** A bounded request: a listener that accepts but never answers is a failure, not a hang. */
const get = (url: string) => fetch(url, { signal: AbortSignal.timeout(15_000) });
/** Poll the page's own view until it satisfies `test`. */
async function waitProbe(page: Page, what: string, test: (state: Probe) => boolean, timeout = 60_000): Promise<Probe> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const state = await readProbe(page).catch(() => undefined); // a reloading page has no probe yet
    if (state && test(requireMode(state))) return state;
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await delay(100);
  }
}
const live = (page: Page, afterTick = 0) =>
  waitProbe(page, `live view after tick ${afterTick}`, state =>
    state.phase === 'live' && state.painted && state.tick > afterTick && state.own.length > 0);
const count = (texts: string[], secrets: string[]) => texts.filter(text => secrets.some(secret => text.includes(secret))).length;
const noteOf = (page: Page) => page.$eval('#note', element => element.textContent ?? '');

/** Use the composited viewport screenshot, not WebGL's transient drawing
 * buffer or an actor count. Compare sRGB pixels with this seat's badge. */
async function measureOpening(page: Page, state: Probe) {
  const centre = state.own.find(entity => entity.kind === 'town-center');
  const unit = state.own.find(entity => entity.kind === 'villager');
  check(centre && unit, 'missing opening subjects');
  const png = await page.screenshot({ type: 'png', encoding: 'base64',
    ...(evidence ? { path: join(evidence, `lobby-live-iso-opening-${state.seat}.png`) } : {}) });
  const pixels = await page.evaluate(async (data, seat, zoom, crops) => {
    const badge = document.querySelector<HTMLElement>('#seated-scores .own .score-badge');
    if (!badge || badge.textContent !== String(seat)) throw new Error('missing own public scoreboard row');
    const rgb = getComputedStyle(badge).backgroundColor.match(/\d+/g)?.map(Number);
    if (!rgb || rgb.length !== 3) throw new Error('missing seat colour');
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(image, 0, 0);
    const counts = [];
    for (const [sx, sy, lift, width, height] of crops) {
      const x = sx, y = sy - lift * zoom;
      if (document.elementFromPoint(x, y)?.id !== 'seated-board') throw new Error('subject is off the ISO canvas');
      const { data } = ctx.getImageData(x - width * zoom / 2, y - height * zoom / 2, width * zoom, height * zoom);
      let count = 0;
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i] - rgb[0]) <= 3 && Math.abs(data[i + 1] - rgb[1]) <= 3 && Math.abs(data[i + 2] - rgb[2]) <= 3) count++;
      }
      counts.push(count);
    }
    return { rgb, roof: counts[0], tunic: counts[1] };
  }, png, state.seat, state.zoom, [[centre.sx, centre.sy, 55, 100, 48], [unit.sx, unit.sy, 16, 20, 14]]);
  step(`seat ${state.seat} opening sRGB owner pixels ${JSON.stringify(pixels)}`);
  check(pixels.roof >= 600 * state.zoom ** 2 && pixels.tunic >= 45 * state.zoom ** 2,
    `seat ${state.seat}: roof or villager is not visibly owner-coloured`);
  return pixels;
}

/** Reacquire viewport coordinates after any button scroll. Refuse to click
 * outside the actual canvas, including when the wrong view is on screen. */
async function onBoard(page: Page) {
  await page.$eval(ISO ? '#seated-board' : '#board', canvas => canvas.scrollIntoView({ block: 'nearest' }));
  return probe(page);
}
async function boardClick(page: Page, x: number, y: number, button: 'left' | 'right' = 'left') {
  const hit = await page.evaluate((x, y) => document.elementFromPoint(x, y)?.id, x, y);
  check(hit === (ISO ? 'seated-board' : 'board'), `${button} click off board at ${x},${y}`);
  await page.mouse.click(x, y, { button });
}

/** Select an own villager with a left click and send it away with a right click. */
async function moveVillager(page: Page) {
  const before = await onBoard(page);
  const unit = before.own.find(entity => entity.kind === 'villager');
  const centre = before.own.find(entity => entity.kind === 'town-center');
  check(unit && centre, 'the view shows no own villager and town centre');
  await boardClick(page, unit.sx, unit.sy - (ISO ? 16 * before.zoom : 0));
  check((await probe(page)).selected === unit.id, 'clicking the villager did not select it');
  let dx = unit.x - centre.x, dy = unit.y - centre.y;
  if (!dx && !dy) dx = 1;
  const length = Math.hypot(dx, dy);
  let stepX: number, stepY: number;
  if (before.viewMode === 'iso') {
    // The seated view reports zoom in screen pixels per isometric pixel; map
    // the TILE_W/TILE_H axes like iso.ts so the click lands ~4 tiles away.
    const tx = dx / length * 4, ty = dy / length * 4;
    stepX = (ty - tx) * 48 * before.zoom;
    stepY = (tx + ty) * 24 * before.zoom;
  } else {
    stepX = dx / length * 5 * before.zoom;
    stepY = dy / length * 5 * before.zoom;
  }
  await boardClick(page, unit.sx + stepX, unit.sy + stepY, 'right');
  step(`seat ${before.seat}: villager selected and ordered at tick ${before.tick}`);
  const after = await waitProbe(page, `villager ${unit.id} moving`, state => {
    const now = state.own.find(entity => entity.id === unit.id);
    return !!now && Math.hypot(now.x - unit.x, now.y - unit.y) > 2;
  });
  const moved = after.own.find(entity => entity.id === unit.id)!;
  check(!(await noteOf(page)), 'the move order was refused');
  return { id: unit.id, from: [unit.x, unit.y], to: [moved.x, moved.y], tickAtOrder: before.tick, tickMoved: after.tick };
}

/** Reload the tab and reclaim the same seat, tick and unit from the tab session. */
async function reloadAndReclaim(page: Page, seat: number, unit: { id: number; from: number[] }) {
  const tickBefore = (await probe(page)).tick;
  step(`seat ${seat}: reloading at tick ${tickBefore}`);
  await page.reload();
  const after = await live(page, tickBefore);
  const same = after.own.find(entity => entity.id === unit.id);
  check(after.seat === seat && after.stored && after.fragment === 0, `the reload did not reclaim seat ${seat} from the tab session`);
  check(same && Math.hypot(same.x - unit.from[0], same.y - unit.from[1]) > 2, 'the reloaded view lost the moved villager');
  check(after.selected === undefined, 'reloading retained a selection');
  step(`seat ${seat}: reclaimed at tick ${after.tick}`);
  return { seat: after.seat, tickBefore, tickAfter: after.tick, unit: unit.id, at: [same.x, same.y] };
}

async function selectTownCentre(page: Page) {
  const state = await onBoard(page);
  const centre = state.own.find(entity => entity.kind === 'town-center');
  check(centre, 'the view shows no own town centre');
  step(`seat ${state.seat}: selecting town centre at tick ${state.tick}`);
  await boardClick(page, centre.sx, centre.sy - (ISO ? 55 * state.zoom : 0));
  check((await probe(page)).selected === centre.id, 'clicking the town centre did not select it');
  step(`seat ${state.seat}: town centre selected`);
  return centre.id;
}

/** Run the launcher as its own process, use its link, stop it, check cleanup. */
async function exerciseLauncher(browser: Browser, args: string[], signal: NodeJS.Signals, port: number, expectReady: number) {
  const child = spawn(process.execPath, ['--import', 'tsx', join(root, 'tools/lobby_live.mts'), ...args, '--port', String(port)],
    { cwd: root, env: { ...process.env, TMPDIR: '/tmp/opencode', OPEN_CONTENT_ONLY: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += String(data); });
  child.stderr.on('data', data => { output += String(data); });
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  try {
    const deadline = Date.now() + 90_000;
    let path: string | undefined;
    while (!(path = /Private(?: seat join)? links[^\n]*: (\/\S+)/.exec(output)?.[1])) {
      check(child.exitCode === null && Date.now() < deadline, 'the launcher did not print its link file path');
      await delay(100);
    }
    step(`launcher ${args.join(' ') || 'default'}: link file written`);
    const text = readFileSync(path, 'utf8');
    const hostLink = /(http:\/\/127\.0\.0\.1:(\d+)\/lobby-live\.html\?port=(\d+)&room=[0-9a-f]{16})#host=([0-9a-f]{64})$/m.exec(text);
    const inviteLink = /http:\/\/127\.0\.0\.1:\d+\/lobby-live\.html\?port=\d+&room=[0-9a-f]{16}#invite=([0-9a-f]{64})$/m.exec(text);
    check(hostLink && inviteLink, 'the link file does not hold a host link and an invitation');
    const secrets = [hostLink[4], inviteLink[1]];
    const lobbyUrl = `http://127.0.0.1:${hostLink[3]}/`;
    const facts = {
      mode: args.includes('--fixture') ? 'fixture' : 'all-human',
      fileMode: (statSync(path).mode & 0o777).toString(8),
      directoryMode: (statSync(dirname(path)).mode & 0o777).toString(8),
      outsideRepository: !path.startsWith(root),
      vitePort: Number(hostLink[2]),
      consoleCredentialLines: count(output.split('\n'), secrets) + output.split('\n').filter(line => /#(host|invite)=/.test(line)).length,
      labelled: args.includes('--fixture') ? /TEST FIXTURES/.test(output) && /not live models/.test(output) : /(?:five|5) humans/i.test(output),
      saysMemoryOnly: /nothing is saved to disk/i.test(output),
      pageStatus: (await get(hostLink[1])).status,
      lobbyStatus: (await get(lobbyUrl)).status,
    };
    const { page, errors } = await newPage(browser);
    await blockImported(page);
    await page.goto(hostLink[0]);
    await page.waitForSelector('#ready-1:not(:disabled)');
    const readyBoxes = await page.$$eval('[id^="ready-"]', elements => elements.length);
    const strippedFragment = await page.evaluate(() => location.hash === '');
    await page.close();
    step(`launcher: link opened in a browser, sending ${signal}`);
    child.kill(signal);
    const exitCode = await Promise.race([exited, delay(30_000).then(() => 'timeout' as const)]);
    const refused = (url: string) => get(url).then(() => false, error => (error as Error).name !== 'TimeoutError');
    const result = { ...facts, readyBoxes, strippedFragment, pageErrors: errors.length, signal, exitCode,
      fileRemoved: !existsSync(path), directoryRemoved: !existsSync(dirname(path)),
      viteListenerClosed: await refused(hostLink[1]), lobbyListenerClosed: await refused(lobbyUrl) };
    check(result.fileMode === '600' && result.directoryMode === '700' && result.outsideRepository, 'the link file is not owner-only outside the repository');
    check(result.consoleCredentialLines === 0, 'the launcher printed a link or credential');
    check(result.labelled && result.saysMemoryOnly, 'the launcher output does not state its seats and persistence');
    check(result.pageStatus === 200 && result.lobbyStatus === 404, 'the launcher services did not answer as expected');
    check(readyBoxes === expectReady && strippedFragment && !errors.length, `expected ${expectReady} human seats from the launcher link`);
    check(exitCode === 0, `the launcher exited with ${String(exitCode)} on ${signal}, expected 0`);
    check(result.fileRemoved && result.directoryRemoved, 'the launcher left its link file behind');
    check(result.viteListenerClosed && result.lobbyListenerClosed, 'the launcher left a listener behind');
    return result;
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
}

const session = await startLobbyLive({ fixture: true, port: VITE_PORT });
const { lobby } = session;
const served: string[] = [];
session.server.httpServer?.on('request', request => served.push(request.url ?? ''));
mkdirSync('/tmp/opencode', { recursive: true });
const profiles = ['host', 'guest'].map(name => mkdtempSync(join('/tmp/opencode', `lobby-live-${name}-`)));
const browsers = await Promise.all(profiles.map(userDataDir => launchBrowser({ userDataDir, protocolTimeout: 60_000 })));
step('services and two Chrome profiles started');
const secrets = [lobby.hostToken, lobby.inviteToken];
let failed = false;
try {
  const pages = [];
  for (const browser of browsers) {
    const { page, errors } = await newPage(browser);
    await blockImported(page);
    const requested: string[] = [], consoles: string[] = [], received: string[] = [];
    page.on('request', request => requested.push(request.url()));
    page.on('console', message => consoles.push(message.text()));
    const cdp = await page.createCDPSession();
    await cdp.send('Network.enable');
    cdp.on('Network.webSocketFrameReceived', event => received.push(event.response.payloadData));
    pages.push({ page, errors, requested, consoles, received });
  }
  const [host, guest] = pages;
  await host.page.goto(withIso(session.hostLink));
  await host.page.waitForSelector('#ready-1:not(:disabled)');
  await guest.page.goto(withIso(session.inviteLink));
  await guest.page.waitForSelector('#ready-2:not(:disabled)');
  check(lobby.status().tick === undefined && !lobby.status().running, 'the host ticked before launch');
  for (const { page } of pages) {
    check(await page.evaluate(() => location.hash === '' && !location.href.includes('#')), 'the fragment was not stripped');
  }
  // A guest cannot edit or start: its controls are disabled by the lobby screen.
  check(await guest.page.$eval('#start', element => (element as HTMLButtonElement).disabled), 'guest Start is enabled');
  check(await guest.page.$eval('#location', element => (element as HTMLSelectElement).disabled), 'guest map is editable');
  check(await guest.page.$eval('#ready-1', element => (element as HTMLInputElement).disabled), 'guest can ready the host seat');

  step('both tabs joined the lobby');
  await host.page.click('#ready-1');
  await guest.page.click('#ready-2');
  await host.page.waitForSelector('#start:not(:disabled)');
  await host.page.click('#start');
  const hostStart = await live(host.page);
  const guestStart = await live(guest.page);
  check(lobby.status().launches === 1 && lobby.status().phase === 'launched', 'the room did not launch exactly once');
  check(hostStart.seat === 1 && guestStart.seat === 2, 'seats are not host 1 and guest 2');
  check(hostStart.enemiesSeen === 0 && guestStart.enemiesSeen === 0, 'an enemy is visible through the opening fog');
  check(!hostStart.result && !guestStart.result, 'a fresh match shows a result');

  step(`launched: host ${hostStart.viewMode}, guest ${guestStart.viewMode}`);
  const opening = ISO ? [await measureOpening(host.page, hostStart), await measureOpening(guest.page, guestStart)] : undefined;
  // Real orders from both players.
  const hostMove = await moveVillager(host.page);
  step('host moved a villager');
  const guestMove = await moveVillager(guest.page);

  step('host and guest moved a villager');
  // Train villager with the real button: queue, cost and the new unit.
  const centreId = await selectTownCentre(host.page);
  const beforeTrain = await probe(host.page);
  check(beforeTrain.trainEnabled, 'Train villager is disabled with the town centre selected');
  const villagersBefore = beforeTrain.own.filter(entity => entity.kind === 'villager').length;
  step(`Train enabled, clicking with ${beforeTrain.food} food`);
  await host.page.click('#train');
  step('Train clicked, checking queue and payment');
  let sawQueue = false, sawPayment = false;
  const queued = await waitProbe(host.page, 'the town centre queueing a villager', state => {
    const training = state.own.find(entity => entity.id === centreId)?.training === 'villager';
    const paid = state.food < beforeTrain.food;
    if (!sawQueue && training) { sawQueue = true; step(`queued at tick ${state.tick}`); }
    if (!sawPayment && paid) { sawPayment = true; step(`food ${beforeTrain.food} -> ${state.food} at tick ${state.tick}`); }
    return training && paid;
  });
  check(queued.bar.includes('Training villager'), 'the board does not show the training queue');
  step('queue visible in status bar; waiting for villager');
  const trained = await waitProbe(host.page, 'the trained villager appearing',
    state => state.own.filter(entity => entity.kind === 'villager').length > villagersBefore, 120_000);
  check(!(await noteOf(host.page)), 'the train order was refused');
  step(`villager appeared at tick ${trained.tick}`);
  if (evidence) await host.page.screenshot({ path: join(evidence, 'lobby-live-host.png') });

  step('villager trained');
  // Reload both tabs: no fragment, same per-tab session, same running game.
  const hostReload = await reloadAndReclaim(host.page, 1, hostMove);
  const guestReload = await reloadAndReclaim(guest.page, 2, guestMove);
  check(lobby.status().launches === 1 && !lobby.status().ended, 'a reload launched or ended the match');
  check((await probe(host.page)).own.filter(entity => entity.kind === 'villager').length > villagersBefore, 'the reload lost the trained villager');
  if (evidence) await guest.page.screenshot({ path: join(evidence, 'lobby-live-guest.png') });

  // The reconnect token never leaves the guest tab; read it only to count it.
  const guestToken = await guest.page.evaluate(
    key => (JSON.parse(sessionStorage.getItem(key) ?? '{}') as { token?: string }).token ?? '', `lobby-live:${lobby.roomId}`);
  check(/^[0-9a-f]{64}$/.test(guestToken), 'the guest tab holds no reconnect token');
  secrets.push(guestToken);

  step('both tabs reloaded and reclaimed');
  // End the match with real input: both humans delete their town centre.
  await selectTownCentre(host.page);
  check((await probe(host.page)).deleteEnabled, 'Delete is disabled with the town centre selected');
  await host.page.click('#delete');
  step('host Delete clicked');
  await waitProbe(host.page, 'the host town centre being deleted', state => !state.own.some(entity => entity.kind === 'town-center'));
  check(!lobby.status().ended && !(await probe(guest.page)).result, 'the match ended while an ally still stood');
  await selectTownCentre(guest.page);
  await guest.page.click('#delete');
  step('guest Delete clicked, checking both results');
  const hostEnd = await waitProbe(host.page, 'the result on the host tab', state => state.result === 'team-victory');
  const guestEnd = await waitProbe(guest.page, 'the result on the guest tab', state => state.result === 'team-victory');
  const status = lobby.status();
  check(status.ended && !status.running && status.launches === 1, 'the host did not end the match once');
  check(hostEnd.outcome.includes('Team 2 wins') && guestEnd.outcome.includes('Team 2 wins'), 'the tabs do not announce the winner');
  check(hostEnd.outcome.includes('Nothing was saved'), 'the result claims more than memory-only play');
  check(!hostEnd.trainEnabled && !hostEnd.deleteEnabled, 'controls stay enabled after the result');
  // A late order with real input is refused by the host.
  step(`both results confirmed at tick ${status.tick}, checking late order`);
  const finalBoard = await onBoard(host.page);
  const survivor = finalBoard.own.find(entity => entity.kind === 'villager');
  check(survivor, 'the host tab shows no surviving villager to order');
  await boardClick(host.page, survivor.sx, survivor.sy - (ISO ? 16 * finalBoard.zoom : 0));
  check((await probe(host.page)).selected === survivor.id, 'surviving villager not selected');
  const beforeLate = host.received.length;
  const late = hostEnd.viewMode === 'iso'
    ? { x: 48 * hostEnd.zoom, y: 24 * hostEnd.zoom }
    : { x: 40, y: 40 };
  await boardClick(host.page, survivor.sx + late.x, survivor.sy + late.y, 'right');
  await host.page.waitForFunction(() => document.querySelector('#note')?.textContent?.includes('The match is over.'), { timeout: 30_000 });
  const lateOrder = await noteOf(host.page);
  check(host.received.slice(beforeLate).some(frame => {
    try {
      const reply = JSON.parse(frame);
      return reply.type === 'rejected' && reply.reason === 'The match is over.';
    } catch { return false; }
  }), 'the late refusal was not received from the host');
  step('match ended, late order refused');
  // The terminal state survives a reload and nothing restarts.
  await host.page.reload();
  const afterEnd = await waitProbe(host.page, 'the result after a reload', state =>
    state.phase === 'live' && state.painted && state.result === 'team-victory');
  await delay(300);
  check(lobby.status().tick === status.tick && !lobby.status().running && lobby.status().launches === 1, 'the ended match ran again after a reload');
  if (evidence) await host.page.screenshot({ path: join(evidence, 'lobby-live-ended.png') });
  const recording = lobby.recording();
  check(recording && recording.result?.outcome === 'team-victory' && recording.batches.length === status.tick, 'the in-memory record is incomplete');

  step('terminal state kept across a reload');
  // Measured leaks. A URL fragment is never sent to a server, so every count
  // below is over what actually left a tab or reached another seat.
  const html = await Promise.all(pages.map(({ page }) => page.evaluate(() => document.documentElement.outerHTML)));
  const urls = await Promise.all(pages.map(({ page }) => page.evaluate(() => location.href)));
  const stored = await guest.page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]));
  const leaks = {
    viteRequestUrls: count(served, secrets),
    browserRequestUrls: count(pages.flatMap(entry => entry.requested).map(url => url.split('#')[0]), secrets),
    consoleLines: count(pages.flatMap(entry => entry.consoles), secrets),
    pageMarkup: count(html, secrets),
    addressBars: count(urls, secrets),
    framesToHostWithOtherCredentials: count(host.received, [lobby.inviteToken, guestToken]),
    framesToGuestWithOtherCredentials: count(guest.received, [lobby.hostToken, lobby.inviteToken]),
    invitationKeptInGuestStorage: count([stored], [lobby.inviteToken]),
  };
  const ownReconnectDeliveries = count(guest.received, [guestToken]);
  check(Object.values(leaks).every(value => value === 0), `credential leak counts: ${JSON.stringify(leaks)}`);
  check(ownReconnectDeliveries === 1, 'the reconnect token was not delivered exactly once to its own tab');
  check(served.length > 0 && host.received.length > 0 && guest.received.length > 0, 'the leak measurement saw no traffic');
  const errors = pages.flatMap(entry => entry.errors);
  check(!errors.length, `page errors: ${errors.join(' | ')}`);

  step('leaks measured');
  // Part 2: the launcher as a user runs it, in both modes, stopped by a signal.
  const launcher = [
    await exerciseLauncher(browsers[0], ['--fixture'], 'SIGINT', VITE_PORT + 1, 2),
    await exerciseLauncher(browsers[0], [], 'SIGTERM', VITE_PORT + 2, 5),
  ];

  console.log(JSON.stringify({
    ok: true, viewMode: hostStart.viewMode, opening, vitePort: VITE_PORT,
    launcherDefaultPort: DEFAULT_PORT, lobbyPortIsPrivate: lobby.port !== VITE_PORT,
    launches: lobby.status().launches, colors: afterEnd.colors,
    host: { move: hostMove, reload: hostReload,
      train: { foodBefore: beforeTrain.food, foodQueued: queued.food, villagersBefore,
        villagersAfter: trained.own.filter(entity => entity.kind === 'villager').length, population: trained.population } },
    guest: { move: guestMove, reload: guestReload },
    ended: { result: status.result, tick: status.tick, tickAfterReload: lobby.status().tick, running: lobby.status().running,
      hostBanner: afterEnd.outcome, lateOrder,
      recording: { batches: recording.batches.length, hashLength: recording.hash?.length ?? 0,
        commands: recording.batches.reduce((total, batch) => total + batch.commands.length, 0) } },
    leaks, ownReconnectDeliveries,
    measuredOver: { viteRequests: served.length, hostFrames: host.received.length, guestFrames: guest.received.length },
    pageErrors: errors.length, launcher,
  }));
} catch (error) {
  failed = true;
  const text = String(error instanceof Error ? error.stack ?? error.message : error);
  console.error(secrets.reduce((line, secret) => line.split(secret).join('[redacted]'), text));
} finally {
  await Promise.all(browsers.map(browser => browser.close().catch(() => undefined)));
  await session.close();
  for (const profile of profiles) rmSync(profile, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
