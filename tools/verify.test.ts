import { afterEach, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { IMPORT_MIN_CPUS, IMPORT_MIN_FREE, SHARED_IMPORT_OVERRIDES, importWaveDecision } from './verify.mjs';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

// Fixture knobs: FAIL_SCRIPT fails one stage, SYNC_WAVE holds the concurrent
// wave scripts until the expected number started (so overlap assertions never
// depend on machine speed), HOLD_SCRIPT bounds stages for interruption and
// EMPTY_IMPORT prints a zero-test unittest summary.
type Options = {
  fail?: string; owned?: boolean; stale?: boolean; schedule?: '0' | '1';
  hold?: string; emptyImport?: boolean; syncWave?: number; signal?: 'SIGINT'; env?: Record<string, string>;
};

function fixtureEnv(parent: NodeJS.ProcessEnv, root: string, options: Options) {
  const { fail = '', hold = '', emptyImport, syncWave, schedule } = options;
  // A real checkpoint can have shared export paths set. Only the fixture may
  // opt its child into that serial schedule, never the surrounding test run.
  const env = { ...parent };
  for (const name of SHARED_IMPORT_OVERRIDES) delete env[name];
  if (schedule) env.EMPIRES_VERIFY_IMPORT_PARALLEL = schedule; else delete env.EMPIRES_VERIFY_IMPORT_PARALLEL;
  return { ...env, PATH: `${join(root, 'bin')}:${parent.PATH}`,
    FAIL_SCRIPT: fail, HOLD_SCRIPT: hold, EMPTY_IMPORT: emptyImport ? '1' : '', SYNC_WAVE: syncWave ? String(syncWave) : '', ...options.env };
}

async function run(options: Options = {}) {
  const { owned = false, stale = false, hold = '', signal } = options;
  mkdirSync('/tmp/opencode', { recursive: true });
  const root = mkdtempSync('/tmp/opencode/verify-'); roots.push(root);
  mkdirSync(join(root, '.local'));
  writeFileSync(join(root, '.local/checkpoint.latest.json'), JSON.stringify({ status: 'green', started: 1, log: 'old' }));
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'public/imported/aoe2'), { recursive: true });
  writeFileSync(join(root, 'public/imported/aoe2/manifest.json'), JSON.stringify(stale ? {} : {
    playerAttributes: {}, strings: {}, water: {}, civilizations: {},
  }));
  // A local npm fixture executes no tests/builds: exercise status aggregation and receipts.
  const npm = join(root, 'bin/npm');
  writeFileSync(npm, `#!/usr/bin/env node
const fs=require('node:fs');
const script=process.argv[3];
if(script==='test:import')console.log(process.env.EMPTY_IMPORT?'Ran 0 tests in 0.001s\\nOK':'Ran 1 test');
fs.appendFileSync('events.jsonl',JSON.stringify({script,event:'start',at:Date.now(),open:process.env.OPEN_CONTENT_ONLY,args:process.argv.slice(4)})+'\\n');
const end=()=>{fs.appendFileSync('events.jsonl',JSON.stringify({script,event:'end',at:Date.now()})+'\\n');process.exit(script===process.env.FAIL_SCRIPT?1:0);};
if((process.env.HOLD_SCRIPT||'').split(',').includes(script))setTimeout(end,10000);
else if(process.env.SYNC_WAVE&&['test','build:public','test:import'].includes(script)){
  let waited=0;
  const check=()=>{
    let distinct=0;
    try{
      distinct=new Set(fs.readFileSync('events.jsonl','utf8').split('\\n').filter(Boolean).map(line=>JSON.parse(line))
        .filter(event=>event.event==='start'&&['test','build:public','test:import'].includes(event.script)).map(event=>event.script)).size;
    }catch{}
    if(distinct>=Number(process.env.SYNC_WAVE)){setTimeout(end,100);return;}
    if((waited+=10)>=10000){end();return;}
    setTimeout(check,10);
  };
  check();
}
else setTimeout(end,100);
`);
  chmodSync(npm, 0o755);
  const env = fixtureEnv(process.env, root, options);
  const code = await new Promise<number | null>((done, reject) => {
    const child = spawn(process.execPath, [resolve('tools/verify.mjs'), '--full', ...(owned ? ['--owned'] : [])], {
      cwd: root, env, stdio: 'ignore',
    });
    child.once('error', reject); child.once('close', done);
    if (signal) {
      const held = hold.split(',').filter(Boolean);
      waitFor(root, events => held.every(script => events.some((event: { script: string; event: string }) =>
        event.script === script && event.event === 'start')))
        .then(signalled => { if (signalled) child.kill(signal); });
    }
  });
  return { root, code, events: readEvents(root) };
}

function readEvents(root: string) {
  const path = join(root, 'events.jsonl');
  return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
}

async function waitFor(root: string, ready: (events: any[]) => boolean, timeoutMs = 20000): Promise<boolean> {
  for (let waited = 0; waited < timeoutMs; waited += 20) {
    if (ready(readEvents(root))) return true;
    await new Promise(done => setTimeout(done, 20));
  }
  return ready(readEvents(root));
}

function receiptOf(root: string, file: string) {
  const base = join(root, '.local/verification');
  for (const entry of readdirSync(base)) {
    if (existsSync(join(base, entry, file))) return JSON.parse(readFileSync(join(base, entry, file), 'utf8'));
  }
  throw new Error(`missing ${file} under ${base}`);
}

const at = (events: any[], script: string, event: string) =>
  events.find(item => item.script === script && item.event === event)!.at;
const startedScripts = (events: any[]) => new Set(events.filter(item => item.event === 'start').map(item => item.script));

/** No false green: failing or interrupted runs write no stamp, keep every collected stage log. */
function expectFailedClosed(root: string, code: number | null) {
  expect(code).toBe(1);
  expect(existsSync(join(root, '.local/verify.ok.json'))).toBe(false);
  expect(existsSync(join(root, '.local/checkpoint.ok'))).toBe(false);
  const receipt = receiptOf(root, 'result.json');
  expect(receipt.passed).toBe(false);
  for (const timing of receipt.timings) expect(existsSync(timing.log)).toBe(true);
  return receipt;
}

/** Green owned runs stamp the checkpoint at start time and keep a log per stage. */
function expectStampsHold(root: string, receipt: any) {
  const stamp = join(root, '.local/checkpoint.ok');
  expect(existsSync(stamp)).toBe(true);
  expect(Math.abs(statSync(stamp).mtimeMs - receipt.started)).toBeLessThan(5);
  for (const timing of receipt.timings) expect(existsSync(timing.log)).toBe(true);
}

it('schedules the importer wave from capacity or an explicit pin', () => {
  const roomy = { coreCount: IMPORT_MIN_CPUS, freeBytes: IMPORT_MIN_FREE };
  expect(importWaveDecision({ owned: true, ...roomy, setting: undefined })).toMatchObject({ concurrent: true });
  expect(importWaveDecision({ owned: true, coreCount: IMPORT_MIN_CPUS - 1, freeBytes: IMPORT_MIN_FREE, setting: undefined }).concurrent).toBe(false);
  expect(importWaveDecision({ owned: true, coreCount: IMPORT_MIN_CPUS, freeBytes: IMPORT_MIN_FREE - 1, setting: undefined }).concurrent).toBe(false);
  // Unknown capacity reports zero cores/memory and must fall back to serial.
  expect(importWaveDecision({ owned: true, coreCount: 0, freeBytes: 0, setting: undefined }))
    .toEqual({ concurrent: false, reason: 'auto: unknown capacity stays serial' });
  // The explicit pin overrides capacity in both directions for comparable timings.
  expect(importWaveDecision({ owned: true, coreCount: 0, freeBytes: 0, setting: '1' }))
    .toEqual({ concurrent: true, reason: 'pinned parallel by EMPIRES_VERIFY_IMPORT_PARALLEL=1' });
  expect(importWaveDecision({ owned: true, ...roomy, setting: '0' }))
    .toEqual({ concurrent: false, reason: 'pinned serial by EMPIRES_VERIFY_IMPORT_PARALLEL=0' });
  // Without owned importer tests there is nothing to schedule.
  expect(importWaveDecision({ owned: false, ...roomy, setting: '1' }))
    .toEqual({ concurrent: false, reason: 'no owned importer tests in this run' });
  expect(() => importWaveDecision({ owned: true, ...roomy, setting: 'maybe' })).toThrow('EMPIRES_VERIFY_IMPORT_PARALLEL must be 0 or 1');
  // A configured shared override forces serial even when pinned parallel.
  for (const name of SHARED_IMPORT_OVERRIDES) {
    const forced = importWaveDecision({ owned: true, ...roomy, setting: '1', sharedOverrides: [name] });
    expect(forced.concurrent).toBe(false);
    expect(forced.reason).toContain(name);
  }
  const both = importWaveDecision({ owned: true, ...roomy, setting: '1', sharedOverrides: SHARED_IMPORT_OVERRIDES });
  expect(both.reason).toContain('CIV_BONUS_EXTRACT');
  expect(both.reason).toContain('CIV_BUILDING_CONTENT');
});

it('isolates child settings without changing the parent environment', () => {
  const parent = Object.freeze({
    PATH: '/usr/bin', CIV_BONUS_EXTRACT: 'parent-bonus.json', CIV_BUILDING_CONTENT: 'parent-buildings.json',
    EMPIRES_VERIFY_IMPORT_PARALLEL: '0', FAIL_SCRIPT: 'test', HOLD_SCRIPT: 'test', EMPTY_IMPORT: '1', SYNC_WAVE: '3',
  });
  const child = fixtureEnv(parent, '/fixture', {});
  expect(child).toEqual({ PATH: '/fixture/bin:/usr/bin', FAIL_SCRIPT: '', HOLD_SCRIPT: '', EMPTY_IMPORT: '', SYNC_WAVE: '' });
  const explicit = fixtureEnv(parent, '/fixture', { schedule: '1', env: { CIV_BUILDING_CONTENT: 'child.json' } });
  expect(explicit).toEqual({ ...child, EMPIRES_VERIFY_IMPORT_PARALLEL: '1', CIV_BUILDING_CONTENT: 'child.json' });
});

it('guards the known importer and JS test pairs that share export paths', () => {
  for (const [name, writer, reader] of [
    ['CIV_BONUS_EXTRACT', 'tools/test_civilization_bonuses.py', 'src/sim/civilization-bonuses.test.ts'],
    ['CIV_BUILDING_CONTENT', 'tools/test_building_roster.py', 'src/sim/buildings.test.ts'],
  ] as const) {
    expect(SHARED_IMPORT_OVERRIDES).toContain(name);
    expect(readFileSync(writer, 'utf8')).toMatch(new RegExp(`os\\.environ\\.get\\(\\s*['"]${name}['"]`));
    expect(readFileSync(reader, 'utf8')).toContain(`process.env.${name}`);
  }
});

it('runs test/build concurrently and records each successful outcome', async () => {
  const { root, code, events } = await run({ syncWave: 2 });
  expect(code).toBe(0);
  const receipt = JSON.parse(readFileSync(join(root, '.local/verify.ok.json'), 'utf8'));
  expect(receipt.timings.map((step: { script: string }) => step.script).sort()).toEqual(['build:public', 'test', 'test:serial']);
  expect(receipt.importWave.concurrent).toBe(false);
  expect(events.slice(0, 2).map(event => event.event)).toEqual(['start', 'start']);
  // Near-timeout simulations run alone after the parallel stage (#307), not dropped.
  const parallel = events.find(event => event.script === 'test' && event.event === 'start');
  const serial = events.find(event => event.script === 'test:serial' && event.event === 'start');
  expect(parallel.args).toEqual(['--', '--exclude', 'src/sim/ai-herding-seeds.test.ts', '--exclude', 'src/sim/ai-herding.test.ts']);
  expect(serial.args).toEqual(['--', 'src/sim/ai-herding-seeds.test.ts', 'src/sim/ai-herding.test.ts']);
  expect(serial.at).toBeGreaterThanOrEqual(Math.max(...events.filter(event => event.event === 'end' && event.script !== 'test:serial').map(event => event.at)));
  expect(existsSync(join(root, '.local/checkpoint.ok'))).toBe(false);
});

it('keeps the previous serial order when the schedule is pinned down', async () => {
  const { root, code, events } = await run({ owned: true, schedule: '0', syncWave: 2 });
  expect(code).toBe(0);
  const receipt = JSON.parse(readFileSync(join(root, '.local/verify.ok.json'), 'utf8'));
  expect(receipt.importWave).toMatchObject({ concurrent: false, setting: '0' });
  expect(receipt.importWave.reason).toContain('EMPIRES_VERIFY_IMPORT_PARALLEL=0');
  expect(events.filter(event => event.event === 'start').map(event => [event.script, event.open]).sort()).toEqual([
    ['build:public', '1'], ['debug:smoke', '0'], ['test', '0'], ['test:import', '0'], ['test:serial', '0'],
  ]);
  // Old order: herding alone after the wave, importer tests after herding, browser last.
  expect(at(events, 'test:serial', 'start')).toBeGreaterThanOrEqual(Math.max(at(events, 'test', 'end'), at(events, 'build:public', 'end')));
  expect(at(events, 'test:import', 'start')).toBeGreaterThanOrEqual(at(events, 'test:serial', 'end'));
  expect(at(events, 'debug:smoke', 'start')).toBeGreaterThanOrEqual(at(events, 'test:import', 'end'));
  expect(events.filter(event => event.event === 'end').map(event => event.script).slice(-2)).toEqual(['test:import', 'debug:smoke']);
  expectStampsHold(root, receipt);
});

it('overlaps importer tests with the wave, then herds alone and browses last', async () => {
  const { root, code, events } = await run({ owned: true, schedule: '1', syncWave: 3 });
  expect(code).toBe(0);
  const receipt = JSON.parse(readFileSync(join(root, '.local/verify.ok.json'), 'utf8'));
  expect(receipt.importWave).toMatchObject({ concurrent: true, setting: '1' });
  expect(receipt.importWave.reason).toContain('EMPIRES_VERIFY_IMPORT_PARALLEL=1');
  expect(receipt.timings.map((step: { script: string }) => step.script).sort()).toEqual(
    ['build:public', 'debug:smoke', 'test', 'test:import', 'test:serial']);
  const wave = ['test', 'build:public', 'test:import'];
  // The fixture barrier guarantees every wave stage started before any ended: real overlap.
  expect(Math.max(...wave.map(script => at(events, script, 'start')))).toBeLessThan(Math.min(...wave.map(script => at(events, script, 'end'))));
  // Herding still runs alone after the whole wave; the browser stage is last on full success.
  expect(at(events, 'test:serial', 'start')).toBeGreaterThanOrEqual(Math.max(...wave.map(script => at(events, script, 'end'))));
  expect(at(events, 'debug:smoke', 'start')).toBeGreaterThanOrEqual(at(events, 'test:serial', 'end'));
  expect(events.filter(event => event.event === 'end').map(event => event.script).slice(-1)).toEqual(['debug:smoke']);
  expectStampsHold(root, receipt);
});

it.each([
  ['CIV_BONUS_EXTRACT', 'civ-bonus-extract.json'],
  ['CIV_BUILDING_CONTENT', 'civ-building-content.json'],
])('forces the serial schedule while %s is configured, even pinned parallel', async (name, file) => {
  const { root, code, events } = await run({ owned: true, schedule: '1', syncWave: 2, env: { [name]: file } });
  expect(code).toBe(0);
  const receipt = JSON.parse(readFileSync(join(root, '.local/verify.ok.json'), 'utf8'));
  expect(receipt.importWave).toMatchObject({ concurrent: false, setting: '1', overrides: [name] });
  expect(receipt.importWave.reason).toContain(name);
  // The importer tests start only after herding ended: the writer never overlaps the JS reader.
  expect(at(events, 'test:import', 'start')).toBeGreaterThanOrEqual(at(events, 'test:serial', 'end'));
  expect(at(events, 'debug:smoke', 'start')).toBeGreaterThanOrEqual(at(events, 'test:import', 'end'));
  expectStampsHold(root, receipt);
});

it.each(['test', 'build:public', 'test:serial', 'test:import', 'debug:smoke'])('never stamps a pass when %s fails serially', async fail => {
  const { root, code, events } = await run({ fail, owned: true, schedule: '0', syncWave: 2 });
  const receipt = expectFailedClosed(root, code);
  const started = startedScripts(events);
  for (const timing of receipt.timings) expect(started.has(timing.script)).toBe(true);
  if (fail === 'test' || fail === 'build:public') expect(events.some(event => event.script === 'test:serial' || event.script === 'test:import')).toBe(false);
  if (fail === 'test:serial') expect(events.some(event => event.script === 'test:import')).toBe(false);
  if (fail === 'test:import') expect(events.some(event => event.script === 'debug:smoke')).toBe(false);
});

it.each(['test', 'build:public', 'test:import'])('collects every concurrent stage when %s fails in the wave', async fail => {
  const { root, code, events } = await run({ fail, owned: true, schedule: '1', syncWave: 3 });
  const receipt = expectFailedClosed(root, code);
  expect(receipt.timings.map((step: { script: string }) => step.script).sort()).toEqual(['build:public', 'test', 'test:import']);
  expect([...startedScripts(events)].sort()).toEqual(['build:public', 'test', 'test:import']);
  // A wave failure must not start the herding or browser stages.
  expect(events.some(event => event.script === 'test:serial' || event.script === 'debug:smoke')).toBe(false);
  for (const script of ['test', 'build:public', 'test:import'].filter(item => item !== fail)) {
    expect(events.some(event => event.script === script && event.event === 'end')).toBe(true);
  }
  expect(JSON.parse(readFileSync(join(root, '.local/checkpoint.latest.json'), 'utf8')).status).toBe('failed: npm verification');
});

it('fails closed when interrupted mid-wave, keeping every started stage and log', async () => {
  const { root, code, events } = await run({ owned: true, schedule: '1', hold: 'test,build:public,test:import', signal: 'SIGINT' });
  const receipt = expectFailedClosed(root, code);
  expect([...startedScripts(events)].sort()).toEqual(['build:public', 'test', 'test:import']);
  // All three concurrent stages were running when the interrupt landed and all are collected.
  for (const script of ['test', 'build:public', 'test:import']) {
    expect(events.some(event => event.script === script && event.event === 'start')).toBe(true);
    expect(receipt.timings.some((timing: { script: string }) => timing.script === script)).toBe(true);
  }
  expect(events.some(event => event.event === 'end')).toBe(false);
  expect(events.some(event => event.script === 'test:serial' || event.script === 'debug:smoke')).toBe(false);
  for (const timing of receipt.timings) expect(timing.code).not.toBe(0);
  expect(JSON.parse(readFileSync(join(root, '.local/checkpoint.latest.json'), 'utf8')).status).toBe('failed: npm verification');
});

it.each([{ schedule: '0', syncWave: 2 }, { schedule: '1', syncWave: 3 }])('fails when importer tests collect nothing under either schedule', async ({ schedule, syncWave }) => {
  const { root, code, events } = await run({ owned: true, schedule, syncWave, emptyImport: true });
  const receipt = expectFailedClosed(root, code);
  expect(receipt.timings.find((step: { script: string }) => step.script === 'test:import').code).not.toBe(0);
  expect(events.some(event => event.script === 'test:import' && event.event === 'start')).toBe(true);
  expect(events.some(event => event.script === 'debug:smoke' && event.event === 'start')).toBe(false);
});

it('rejects a stale owned manifest before starting expensive checks', async () => {
  const { root, code, events } = await run({ owned: true, stale: true });
  expect(code).toBe(1);
  expect(events).toEqual([]);
  expect(existsSync(join(root, '.local/checkpoint.ok'))).toBe(false);
  const latest = JSON.parse(readFileSync(join(root, '.local/checkpoint.latest.json'), 'utf8'));
  expect(latest.status).toBe('failed: owned manifest preflight');
  expect(latest.started).toBeGreaterThan(1);
});
