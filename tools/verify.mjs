/** npm-owned verification; selector uncertainty runs everything, never nothing. */
import { spawn } from 'node:child_process';
import { createWriteStream, mkdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { cpus, freemem } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectTests, getChangedFiles } from './test-selection.mjs';

// The owned importer tests are one more independent CPU stage (#378): they may
// join the parallel test/build wave only while the host is known to have spare
// CPUs and memory for them. Otherwise the previous serial order runs unchanged
// so timings stay comparable; EMPIRES_VERIFY_IMPORT_PARALLEL=1|0 pins a schedule.
export const IMPORT_MIN_CPUS = 16;
export const IMPORT_MIN_FREE = 24 * 1024 ** 3;

// Shared overrides let the importer tests publish JSON that JS tests read while
// loading (tools/test_building_roster.py writes CIV_BUILDING_CONTENT for
// src/sim/buildings.test.ts; tools/test_civilization_bonuses.py writes
// CIV_BONUS_EXTRACT for src/sim/civilization-bonuses.test.ts). While any is
// configured the writer and reader must never overlap: these force the previous
// serial schedule even when EMPIRES_VERIFY_IMPORT_PARALLEL=1.
export const SHARED_IMPORT_OVERRIDES = ['CIV_BONUS_EXTRACT', 'CIV_BUILDING_CONTENT'];

/** Pure wave decision; shared overrides, unknown (zero) or constrained capacity stay serial. */
export function importWaveDecision({ owned, coreCount, freeBytes, setting, sharedOverrides = [] }) {
  if (setting !== undefined && setting !== '0' && setting !== '1') {
    throw new Error(`EMPIRES_VERIFY_IMPORT_PARALLEL must be 0 or 1, got: ${setting}`);
  }
  if (!owned) return { concurrent: false, reason: 'no owned importer tests in this run' };
  if (sharedOverrides.length) {
    return { concurrent: false, reason: `serial: importer tests write ${sharedOverrides.join(' and ')} while JS tests read them at load` };
  }
  const concurrent = setting === undefined
    ? coreCount >= IMPORT_MIN_CPUS && freeBytes >= IMPORT_MIN_FREE
    : setting === '1';
  const freeGiB = (freeBytes / 1024 ** 3).toFixed(1);
  const reason = concurrent
    ? (setting === '1' ? 'pinned parallel by EMPIRES_VERIFY_IMPORT_PARALLEL=1'
      : `auto: ${coreCount} CPUs and ${freeGiB} GiB free meet the wave thresholds`)
    : (setting === '0' ? 'pinned serial by EMPIRES_VERIFY_IMPORT_PARALLEL=0'
      : setting === undefined && !(coreCount > 0 && freeBytes > 0) ? 'auto: unknown capacity stays serial'
      : `auto: ${coreCount} CPUs and ${freeGiB} GiB free below the wave thresholds`);
  return { concurrent, reason };
}

async function main() {
  const args = process.argv.slice(2);
  const full = args.includes('--full');
  const owned = args.includes('--owned');
  const testsOnly = args.includes('--tests-only');
  const baseIndex = args.indexOf('--base');
  const base = baseIndex < 0 ? 'origin/main' : args[baseIndex + 1];
  const known = new Set(['--full', '--owned', '--tests-only', '--base']);
  for (let i = 0; i < args.length; i++) {
    if (!known.has(args[i])) throw new Error(`Unknown verification option: ${args[i]}`);
    if (args[i] === '--base') {
      if (!args[++i] || args[i].startsWith('--')) throw new Error('--base requires a revision');
    }
  }
  if (owned && testsOnly) throw new Error('--owned includes build/import/browser checks; cannot combine with --tests-only');
  let coreCount = 0;
  let freeBytes = 0;
  try {
    coreCount = cpus().length;
    freeBytes = freemem();
  } catch {
    // A failed capacity probe is unknown capacity: fall back to serial, never crash the gate.
  }
  const setting = process.env.EMPIRES_VERIFY_IMPORT_PARALLEL;
  const sharedOverrides = SHARED_IMPORT_OVERRIDES.filter(name => process.env[name]);
  const { concurrent: importConcurrent, reason: importReason } =
    importWaveDecision({ owned, coreCount, freeBytes, setting, sharedOverrides });
  const started = Date.now();
  const directory = resolve('.local/verification', `${started}-${process.pid}`);
  mkdirSync(directory, { recursive: true });
  rmSync('.local/verify.ok.json', { force: true });
  if (owned) {
    rmSync('.local/checkpoint.ok', { force: true });
    const record = status => writeFileSync('.local/checkpoint.latest.json', JSON.stringify({ status, pid: process.pid,
      started: started / 1000, updated: Date.now() / 1000, log: resolve(directory, 'result.json') }));
    record('running');
    // Fail before long simulations when this checkout has an incomplete old import.
    try {
      const manifest = JSON.parse(readFileSync('public/imported/aoe2/manifest.json', 'utf8'));
      for (const key of ['playerAttributes', 'strings', 'water', 'civilizations']) {
        if (!manifest[key]) throw new Error(`Owned import lacks ${key}; restore a complete compatible import before verification`);
      }
    } catch (error) {
      record('failed: owned manifest preflight');
      writeFileSync(resolve(directory, 'result.json'), JSON.stringify({ passed: false, started, error: error.message }));
      throw error;
    }
  }
  let selection = { full: true, reason: 'explicit full suite', tests: [] };
  if (!full && !owned) {
    try { selection = await selectTests({ root: process.cwd(), changed: getChangedFiles(process.cwd(), base) }); }
    catch (error) { selection.reason = `uncertain selection: ${error.message}`; }
  }
  writeFileSync(resolve(directory, 'selection.json'), JSON.stringify(selection, null, 2));
  console.log(`Verification: ${selection.reason}; ${selection.full ? 'all tests' : `${selection.tests.length} test files`}`);
  if (owned) console.log(`Importer tests: ${importConcurrent ? 'in the parallel wave' : 'serial after herding'} (${importReason})`);
  const children = new Set();
  const timings = [];
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    for (const child of children) {
      try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGTERM'); } catch {}
    }
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);

  async function step(script, extra = []) {
    const log = resolve(directory, `${script.replaceAll(':', '-')}.log`);
    const output = createWriteStream(log);
    const at = Date.now();
    console.log(`START npm run ${script}; ${log}`);
    const code = await new Promise(done => {
      const child = spawn('npm', ['run', script, ...(extra.length ? ['--', ...extra] : [])], {
        env: { ...process.env, OPEN_CONTENT_ONLY: script === 'build:public' ? '1' : '0' }, stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
      children.add(child);
      child.stdout.pipe(output, { end: false });
      child.stderr.pipe(output, { end: false });
      child.once('error', error => { output.write(String(error)); done(1); });
      child.once('close', code => { children.delete(child); done(code ?? 1); });
    });
    await new Promise(done => output.end(done));
    const seconds = (Date.now() - at) / 1000;
    timings.push({ script, seconds, code, log });
    console.log(`${code === 0 ? 'PASS' : 'FAIL'} ${script}: ${seconds.toFixed(1)}s`);
    if (code !== 0) console.error(readFileSync(log, 'utf8').split('\n').slice(-35).join('\n'));
    if (script === 'test:import' && code === 0 && !/Ran [1-9][0-9]* tests?/.test(readFileSync(log, 'utf8'))) {
      console.error('Import verification collected no tests.');
      timings.at(-1).code = 1;
      return false;
    }
    return code === 0;
  }

  // Long fixed-window simulations near the 30 s test clock run alone after the
  // parallel stage, with unchanged assertions and timeout (#307, #299): under the
  // full suite's worker contention they took ~31 s versus ~17 s unloaded.
  const SERIAL_TESTS = ['src/sim/ai-herding-seeds.test.ts', 'src/sim/ai-herding.test.ts'];
  const serial = selection.full ? SERIAL_TESTS : selection.tests.filter(file => SERIAL_TESTS.includes(file));
  const parallel = selection.full ? SERIAL_TESTS.flatMap(file => ['--exclude', file])
    : selection.tests.filter(file => !SERIAL_TESTS.includes(file));

  // Independent CPU work runs together; each status is retained and must pass.
  // The importer tests only join when the wave decision allowed it (#378).
  const checks = [];
  if (selection.full || parallel.length) checks.push(step('test', parallel));
  if (!testsOnly) checks.push(step('build:public'));
  if (importConcurrent) checks.push(step('test:import'));
  let passed = (await Promise.all(checks)).every(Boolean) && !interrupted;
  if (passed && serial.length) passed = await step('test:serial', serial);
  if (owned && passed && !importConcurrent) passed = await step('test:import');
  if (owned && passed) passed = await step('debug:smoke');
  passed &&= !interrupted;
  const seconds = (Date.now() - started) / 1000;
  const receipt = { passed, started, seconds, full: selection.full, owned, base, selection, timings,
    importWave: { concurrent: importConcurrent, cores: coreCount, freeGiB: +(freeBytes / 1024 ** 3).toFixed(1), setting: setting ?? null,
      reason: importReason, overrides: sharedOverrides } };
  writeFileSync(resolve(directory, 'result.json'), JSON.stringify(receipt, null, 2));
  if (passed) writeFileSync('.local/verify.ok.json', JSON.stringify(receipt, null, 2));
  if (owned) {
    writeFileSync('.local/checkpoint.latest.json', JSON.stringify({ status: passed ? 'green' : 'failed: npm verification',
      pid: process.pid, started: started / 1000, updated: Date.now() / 1000, log: resolve(directory, 'result.json') }));
    if (passed) {
      writeFileSync('.local/checkpoint.ok', '');
      utimesSync('.local/checkpoint.ok', started / 1000, started / 1000);
    }
  }
  console.log(`VERIFICATION ${passed ? 'GREEN' : 'FAILED'}: ${seconds.toFixed(1)}s elapsed; ${directory}`);
  process.removeListener('SIGINT', interrupt);
  process.removeListener('SIGTERM', interrupt);
  process.exitCode = passed ? 0 : 1;
}

// Execute only as `node tools/verify.mjs ...`; importing the module (unit tests)
// must never start a verification run.
const invokedAsScript = (() => {
  try {
    return Boolean(process.argv[1])
      && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch { return false; }
})();
if (invokedAsScript) await main();
