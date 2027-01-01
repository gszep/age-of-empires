#!/usr/bin/env node
// run_private_probe.mjs - safe orchestrator for PRIVATE SINGLE-PLAYER ONLY
// Steam AoE2:DE XS telemetry probes (issues #272/#349 families).
//
// It stages a probe spec (OEL349Probe.xs, OEL272Combat.xs,
// OEL349ArabiaProbe.xs, OEL349GatherProbe.xs, ...) from this folder into
// the game's USER-PROFILE VFS OVERLAY directory and back out again:
//
//   install (never written)      user-profile VFS overlay (only write target)
//   .../steamapps/common/        <games-root>/<profileId>/resources/_common/
//     AoE2DE/                     xs/<probe>.xs            (probe source)
//       resources/_common/xs/      random-map-scripts/<probe>Host.rms
//                                  (auto-generated private single-player host)
//
// On this machine the overlay lives under
//   <steam>/steamapps/compatdata/813780/pfx/drive_c/users/<user>/
//     Games/Age of Empires 2 DE/<profileId>/
// which the engine mounts over the install's resources tree; the same
// script works against a native Windows layout with explicit
// --games-root/--profile arguments.
//
// Hard safety invariants (all fail-closed, all covered by the unit tests
// in run_private_probe.test.ts against a mocked fs/proc - those tests
// NEVER launch real Steam or the real game):
//   1. NEVER write inside steamapps/common/AoE2DE. Every write target is
//      guarded twice: it may not lie inside the resolved install root,
//      and no target may contain a steamapps/common/AoE2DE path segment
//      at all. Receipts are also refused inside the install or overlay.
//   2. ALWAYS restore/remove staged overlay files, in a finally block
//      that runs even on launcher crash, wait timeout or tool error:
//      a pre-existing file is restored byte-for-byte, a newly staged one
//      is removed, and the receipt records per-file verification.
//   3. Refuse the run entirely if an AoE2DE_s.exe process is already
//      running (checked in dry-run too: a plan made against a live game
//      is invalid), and refuse any multiplayer/ranked request flag
//      (--mp, --multiplayer, --ranked, --quickplay, --online,
//      --matchmaking, --ladder, --battle-royale, --spectate).
//      Process matching is strict: only the process's own name, its
//      argv[0], a true argv element naming the exe, or an argv token
//      whose path ends in the exe count. A command line that merely
//      mentions "AoE2DE_s.exe" (an editor, a grep, or this tool's own
//      supervising prompt) is not a running game.
//   4. Emit a deterministic JSON receipt under .local/native-telemetry/
//      archiving the probe hash, run timestamps, cleanup confirmation and
//      the parsed/archived .xsdat path. Deterministic means fixed key
//      order and content derived only from inputs plus a single injected
//      clock; identical inputs produce byte-identical receipts.
//
// Dry-run is the default. --execute is the only way anything is staged
// or launched, and even then the tool only launches its own private
// session (steam -applaunch 813780 by default, or --launch-cmd none to
// wait for a human-launched game) and terminates it on timeout.
//
// What this does NOT do: no multiplayer, no ranked, no per-player AI
// install, no writes to game files, no Steam API calls, no network. The
// tool does not claim the probe ran correctly - it archives the .xsdat
// next to the receipt and, for the OEL349Probe canary format, attaches
// the validate_canary.mjs verdict; humans corroborate the rest.
//
// No dependencies; node builtins only.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFile, mkdir, readdir, readFile, realpath, rmdir, stat, unlink, writeFile,
} from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCanaryBuffer } from './validate_canary.mjs';

export const TOOL = 'run_private_probe';
export const RECEIPT_VERSION = 1;
export const GAME_EXE = 'AoE2DE_s.exe';
export const STEAM_APP_ID = 813780;
export const POLL_INTERVAL_MS = 2000;
export const TERMINATE_GRACE_MS = 10000;
export const CANARY_STEM = 'OEL349Probe';
export const DEFAULT_LAUNCH_CMD = 'steam -applaunch 813780';
export const DEFAULT_TIMEOUT_SEC = 3600;
export const DEFAULT_START_TIMEOUT_SEC = 600;
export const XSDAT_WALK_DEPTH = 6;
export const MP_FLAGS = [
  '--mp', '--multiplayer', '--ranked', '--quickplay', '--online',
  '--matchmaking', '--ladder', '--battle-royale', '--spectate',
];

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_RECEIPTS_DIR = resolve(HERE, '../../.local/native-telemetry');

const iso = (ms) => new Date(ms).toISOString();
const compactIso = (ms) => iso(ms).replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// True when `child` is `parent` itself or anywhere below it.
export function isInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${'/'}`) && !isAbsolute(rel));
}

// The fail-closed write guard. Returns null when writing is allowed, or a
// refusal reason. Guards twice: inside the install root, and any
// steamapps/common/AoE2DE segment at all (defense in depth).
export function guardWriteRefusal(installRoot, target) {
  const t = resolve(target);
  if (installRoot && isInside(resolve(installRoot), t)) return 'install-overlap';
  if (/(?:^|[\\/])steamapps[\\/]common[\\/]AoE2DE(?:[\\/]|$)/i.test(t)) {
    return 'steamapps-common-target';
  }
  return null;
}

// A game process is the AoE2DE_s executable running as an actual process:
// its own name (comm / image name), its argv[0], a true argv element that is
// the bare exe (wine loader style), or any argv token that is a path ending
// in the executable. A prose mention of "AoE2DE_s.exe" inside a long command
// line (an editor, a grep, or this tool's own supervising prompt) is NOT a
// process and must not match. Deliberately does not match the
// "AoE2DE_s.exe:4" NTFS alternate-data-stream artifact seen in installs.
const GAME_NAME_RE = /^AoE2DE_s(?:\.exe)?$/i;
const GAME_PATH_SUFFIX_RE = /[\/\\]AoE2DE_s(?:\.exe)?$/i;

export function isGameProcess(proc) {
  const name = (proc.name ?? '').trim().replace(/^["']|["']$/g, '');
  if (name && (GAME_NAME_RE.test(name) || GAME_PATH_SUFFIX_RE.test(name))) return true;
  const raw = proc.cmd ?? '';
  if (!raw) return false;
  // Real /proc cmdlines keep NUL-separated argv; test doubles pass plain
  // strings. Bare-name equality only counts for a true argv element, so a
  // word inside a long argument can never trigger a refusal.
  const hasNul = raw.includes('\0');
  const tokens = hasNul ? raw.replace(/\0$/, '').split('\0') : raw.trim().split(/\s+/);
  return tokens.some((token) => {
    const t = token.trim().replace(/^["']|["']$/g, '');
    if (!t) return false;
    if (hasNul && GAME_NAME_RE.test(t)) return true;
    return GAME_PATH_SUFFIX_RE.test(t);
  });
}

// The private single-player host map that pulls the probe in. The
// #includeXS line must precede <PLAYER_SETUP> per the probe header.
export function buildHostRms(stem, baseText) {
  const header = [
    `// ${stem}Host.rms - auto-generated PRIVATE SINGLE-PLAYER host map for the`,
    `// ${stem} telemetry probe. Written by tools/native-telemetry/run_private_probe.mjs.`,
    '// This map is removed again when the run ends. Never distribute, never',
    '// use it for a multiplayer or ranked match.',
    `#includeXS ${stem}.xs`,
    '',
  ].join('\n');
  if (baseText) return `${header}${baseText}`;
  return `${header}<PLAYER_SETUP>
<LAND_GENERATION>
base_terrain GRASS
create_land {
  terrain_type GRASS
  land_percent 100
}
</LAND_GENERATION>
<ELEVATION_GENERATION>
</ELEVATION_GENERATION>
<TERRAIN_GENERATION>
base_terrain GRASS
</TERRAIN_GENERATION>
<CONNECTION_GENERATION>
</CONNECTION_GENERATION>
<OBJECTS_GENERATION>
</OBJECTS_GENERATION>
`;
}

export function parseArgs(argv) {
  const valueFlags = new Set([
    '--install-root', '--games-root', '--profile', '--probes-dir',
    '--receipts-dir', '--host-rms', '--launch-cmd', '--timeout-sec',
    '--start-timeout-sec',
  ]);
  const config = {
    mode: 'dry-run',
    stem: null,
    installRoot: null,
    gamesRoot: null,
    profile: null,
    probesDir: null,
    receiptsDir: null,
    hostRms: null,
    launchCmd: DEFAULT_LAUNCH_CMD,
    timeoutSec: DEFAULT_TIMEOUT_SEC,
    startTimeoutSec: DEFAULT_START_TIMEOUT_SEC,
    json: false,
    help: false,
    dryRunFlag: false,
    executeFlag: false,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (MP_FLAGS.includes(arg)) {
      return {
        ok: false,
        kind: 'refusal',
        error: `refused: ${arg} requests a multiplayer or ranked session; this tool stages private single-player probes only and will not run one`,
      };
    }
    if (arg === '--help' || arg === '-h') { config.help = true; continue; }
    if (arg === '--execute') { config.mode = 'execute'; config.executeFlag = true; continue; }
    if (arg === '--dry-run') { config.mode = 'dry-run'; config.dryRunFlag = true; continue; }
    if (arg === '--json') { config.json = true; continue; }
    if (valueFlags.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        return { ok: false, kind: 'usage', error: `${arg} requires a value` };
      }
      i += 1;
      if (arg === '--install-root') config.installRoot = value;
      else if (arg === '--games-root') config.gamesRoot = value;
      else if (arg === '--profile') config.profile = value;
      else if (arg === '--probes-dir') config.probesDir = value;
      else if (arg === '--receipts-dir') config.receiptsDir = value;
      else if (arg === '--host-rms') config.hostRms = value;
      else if (arg === '--launch-cmd') config.launchCmd = value;
      else if (arg === '--timeout-sec' || arg === '--start-timeout-sec') {
        const n = Number(value);
        if (!Number.isInteger(n) || n <= 0) {
          return { ok: false, kind: 'usage', error: `${arg} requires a positive integer, got ${value}` };
        }
        if (arg === '--timeout-sec') config.timeoutSec = n;
        else config.startTimeoutSec = n;
      }
      continue;
    }
    if (arg.startsWith('--')) {
      return { ok: false, kind: 'usage', error: `unknown flag ${arg}` };
    }
    positional.push(arg);
  }
  if (config.help) {
    // Help is answered without requiring a probe stem.
    return { ok: true, config };
  }
  if (config.executeFlag && config.dryRunFlag) {
    return { ok: false, kind: 'usage', error: '--dry-run and --execute are mutually exclusive; --execute alone opts in' };
  }
  if (positional.length !== 1) {
    return { ok: false, kind: 'usage', error: `exactly one probe stem is required (e.g. OEL349Probe), got ${positional.length}` };
  }
  let stem = positional[0];
  if (stem.endsWith('.xs')) stem = stem.slice(0, -3);
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(stem)) {
    return {
      ok: false,
      kind: 'usage',
      error: `probe stem must be a simple file name like OEL349Probe (no separators), got ${positional[0]}`,
    };
  }
  if (config.profile !== null && !/^\d+$/.test(config.profile)) {
    return { ok: false, kind: 'usage', error: `--profile must be a numeric profile id, got ${config.profile}` };
  }
  config.stem = stem;
  return { ok: true, config };
}

function normalizeConfig(raw) {
  return {
    mode: raw.mode === 'execute' ? 'execute' : 'dry-run',
    stem: raw.stem,
    installRoot: raw.installRoot ? resolve(raw.installRoot) : null,
    gamesRoot: raw.gamesRoot ? resolve(raw.gamesRoot) : null,
    profile: raw.profile ?? null,
    probesDir: raw.probesDir ? resolve(raw.probesDir) : HERE,
    receiptsDir: raw.receiptsDir ? resolve(raw.receiptsDir) : DEFAULT_RECEIPTS_DIR,
    hostRms: raw.hostRms ? resolve(raw.hostRms) : null,
    launchCmd: raw.launchCmd === undefined
      ? DEFAULT_LAUNCH_CMD
      : (raw.launchCmd === null || raw.launchCmd === '' || raw.launchCmd === 'none' ? null : raw.launchCmd),
    timeoutSec: raw.timeoutSec ?? DEFAULT_TIMEOUT_SEC,
    startTimeoutSec: raw.startTimeoutSec ?? DEFAULT_START_TIMEOUT_SEC,
    json: raw.json ?? false,
  };
}

// ---- injectable IO ----

async function fsExists(p) { try { await stat(p); return true; } catch { return false; } }

async function listGameProcessesReal() {
  const entries = await readdir('/proc');
  const out = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let name = '';
    let cmd = '';
    try { name = (await readFile(join('/proc', entry, 'comm'), 'utf8')).trim(); } catch { /* process gone */ }
    // Keep the NUL-separated argv intact: token structure is what separates
    // a real game process from a command line that merely mentions the exe.
    try { cmd = (await readFile(join('/proc', entry, 'cmdline'), 'utf8')).replace(/\0$/, ''); } catch { /* process gone */ }
    if (!name && !cmd) continue;
    out.push({ pid: Number(entry), name, cmd });
  }
  return out;
}

function launchReal(command) {
  return new Promise((resolveLaunch, rejectLaunch) => {
    const parts = command.split(/\s+/).filter(Boolean);
    let child;
    try {
      child = spawn(parts[0], parts.slice(1), { detached: true, stdio: 'ignore' });
    } catch (error) {
      rejectLaunch(error);
      return;
    }
    child.once('error', rejectLaunch);
    child.once('spawn', () => {
      child.unref();
      resolveLaunch({ pid: child.pid });
    });
  });
}

export function createDefaultIo() {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolveSleep) => { setTimeout(resolveSleep, ms); }),
    listGameProcesses: listGameProcessesReal,
    launch: launchReal,
    kill: (pid, signal) => new Promise((resolveKill, rejectKill) => {
      try {
        process.kill(pid, signal);
        resolveKill();
      } catch (error) { rejectKill(error); }
    }),
    fs: {
      exists: fsExists,
      stat: (p) => stat(p),
      readFile: (p) => readFile(p),
      readText: (p) => readFile(p, 'utf8'),
      writeFile: (p, data) => writeFile(p, data),
      mkdirp: (p) => mkdir(p, { recursive: true }),
      readdir: (p, opts) => readdir(p, opts),
      realpath: (p) => realpath(p),
      unlink: (p) => unlink(p),
      rmdir: (p) => rmdir(p),
      copyFile: (src, dst) => copyFile(src, dst),
    },
    log: (...args) => { console.log(...args); },
  };
}

// ---- shared helpers ----

async function resolveReal(io, p) {
  let cur = resolve(p);
  const tail = [];
  for (;;) {
    if (await io.fs.exists(cur)) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(cur.slice(parent.length));
    cur = parent;
  }
  try { cur = await io.fs.realpath(cur); } catch { /* keep the resolved path */ }
  return tail.length ? join(cur, ...tail) : cur;
}

async function readIfExists(io, p) {
  try {
    const buf = await io.fs.readFile(p);
    return { bytes: buf.length, sha256: sha256(buf), buf };
  } catch { return null; }
}

async function ensureDir(io, dir, createdDirs) {
  // Records every directory level that had to be created, parents first,
  // so cleanup can remove them again children first.
  const missing = [];
  let cur = resolve(dir);
  while (!(await io.fs.exists(cur)) && dirname(cur) !== cur) {
    missing.unshift(cur);
    cur = dirname(cur);
  }
  if (missing.length > 0) {
    await io.fs.mkdirp(dir);
    for (const level of missing) createdDirs.push(level);
  }
}

// Bounded walk for <stem>.xsdat or <stem>Host.xsdat under the profile and games
// roots. Real AoE2:DE names the output file after the RMS host script when a
// probe is loaded via #includeXS (`OEL349ArabiaProbeHost.xsdat`), whereas
// scenario-attached runs use `<stem>.xsdat`. Skips mod folders so a subscribed
// mod cannot shadow the probe's own output.
async function findXsdat(io, roots, stem) {
  const wanted = new Set([`${stem}.xsdat`, `${stem}Host.xsdat`]);
  const matches = [];
  const walk = async (dir, depth) => {
    if (depth > XSDAT_WALK_DEPTH) return;
    let entries;
    try { entries = await io.fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name === 'mods' || entry.name === 'steamapps') continue;
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(p, depth + 1);
      } else if (entry.isFile() && wanted.has(entry.name)) {
        try {
          const info = await io.fs.stat(p);
          matches.push({ path: p, bytes: info.size, mtimeMs: info.mtimeMs ?? 0 });
        } catch { /* raced away */ }
      }
    }
  };
  for (const root of roots) await walk(root, 0);
  matches.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return matches;
}

async function anyGameRunning(io) {
  const procs = await io.listGameProcesses();
  return procs.filter(isGameProcess);
}

async function terminateGame(io) {
  const first = await anyGameRunning(io);
  for (const proc of first) {
    try { await io.kill(proc.pid, 'SIGTERM'); } catch { /* already gone */ }
  }
  const deadline = io.now() + TERMINATE_GRACE_MS;
  while (io.now() < deadline) {
    if ((await anyGameRunning(io)).length === 0) break;
    await io.sleep(Math.min(POLL_INTERVAL_MS, 1000));
  }
  const still = await anyGameRunning(io);
  for (const proc of still) {
    try { await io.kill(proc.pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  return first.map((proc) => proc.pid);
}

// ---- discovery (real-machine defaults; tests always pass explicit roots) ----

async function steamLibraries(io) {
  const roots = [
    join(homedir(), '.local/share/Steam'),
    join(homedir(), '.steam/steam'),
    join(homedir(), 'Steam'),
  ];
  const libs = [];
  const seen = new Set();
  const push = (p) => {
    const key = resolve(p);
    if (!seen.has(key)) { seen.add(key); libs.push(key); }
  };
  for (const root of roots) {
    push(root);
    try {
      const text = await io.fs.readText(join(root, 'steamapps', 'libraryfolders.vdf'));
      for (const m of text.matchAll(/"path"\s+"([^"]+)"/g)) {
        push(m[1].replace(/\\\\/g, '/'));
      }
    } catch { /* no vdf for this root */ }
  }
  return libs;
}

async function discoverInstallRoot(io) {
  const fromEnv = process.env.OEL_AOE2DE_INSTALL_ROOT;
  if (fromEnv) return resolve(fromEnv);
  for (const lib of await steamLibraries(io)) {
    const root = join(lib, 'steamapps', 'common', 'AoE2DE');
    if (await io.fs.exists(root)) return root;
  }
  return null;
}

async function discoverGamesRoot(io) {
  const fromEnv = process.env.OEL_AOE2DE_GAMES_ROOT;
  if (fromEnv) return resolve(fromEnv);
  for (const lib of await steamLibraries(io)) {
    const usersDir = join(lib, 'steamapps', 'compatdata', String(STEAM_APP_ID), 'pfx', 'drive_c', 'users');
    let users = [];
    try { users = await io.fs.readdir(usersDir, { withFileTypes: true }); } catch { /* not this library */ }
    for (const user of users) {
      if (!user.isDirectory()) continue;
      const games = join(usersDir, user.name, 'Games', 'Age of Empires 2 DE');
      if (await io.fs.exists(games)) return games;
    }
  }
  const winStyle = join(homedir(), 'Games', 'Age of Empires 2 DE');
  if (await io.fs.exists(winStyle)) return winStyle;
  return null;
}

async function discoverProfileId(io, gamesRoot) {
  let entries;
  try { entries = await io.fs.readdir(gamesRoot, { withFileTypes: true }); } catch { return null; }
  const candidates = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    const xsDir = join(gamesRoot, entry.name, 'resources', '_common', 'xs');
    if (!(await io.fs.exists(xsDir))) continue;
    let mtimeMs = 0;
    try { mtimeMs = (await io.fs.stat(xsDir)).mtimeMs; } catch { /* keep 0 */ }
    candidates.push({ id: entry.name, mtimeMs });
  }
  if (candidates.length === 0) return null;
  const steamIds = candidates.filter((c) => /^\d{17}$/.test(c.id));
  const pool = steamIds.length > 0 ? steamIds : candidates;
  pool.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    id: pool[0].id,
    ambiguous: pool.length > 1,
    candidates: candidates.map((c) => c.id).sort(),
  };
}

// ---- the orchestrator ----

export async function runPrivateProbe(rawConfig, io) {
  const config = normalizeConfig(rawConfig);
  if (!config.stem) throw new Error('runPrivateProbe requires a probe stem');
  const startedMs = io.now();
  const timestamps = {
    startedAt: iso(startedMs),
    stagedAt: null,
    launchedAt: null,
    appearedAt: null,
    gameExitedAt: null,
    cleanedAt: null,
    finishedAt: null,
  };
  const runId = `${config.stem}-${config.mode === 'execute' ? 'run' : 'dryrun'}-${compactIso(startedMs)}`;
  const receiptDir = join(config.receiptsDir, runId);
  const receipt = {
    tool: TOOL,
    version: RECEIPT_VERSION,
    mode: config.mode,
    outcome: null,
    exitCode: null,
    probe: null,
    safety: {
      singlePlayerOnly: true,
      installRoot: null,
      installRootExists: null,
      gameExePresent: null,
      gamesRoot: null,
      profileId: null,
      profileCandidates: null,
      profileOverlayRoot: null,
      staleXsdat: null,
      gameProcessCheck: { ran: false, running: false, matchedPids: [] },
      guardRefusal: null,
    },
    plan: null,
    staged: [],
    run: {
      launched: false,
      launchPid: null,
      launchCommand: config.launchCmd,
      appeared: false,
      gameExitState: 'not-attempted',
      terminatedPids: [],
      error: null,
    },
    cleanup: {
      ran: false,
      ok: null,
      restored: [],
      removed: [],
      verifiedAbsent: [],
      verifiedRestored: [],
      errors: [],
    },
    xsdat: {
      checked: false,
      found: false,
      path: null,
      bytes: null,
      sha256: null,
      archivedPath: null,
      candidates: [],
      canary: null,
    },
    timestamps,
    receiptWritten: false,
    receiptDir,
  };

  const finishWith = async (outcome, exitCode) => {
    receipt.outcome = outcome;
    receipt.exitCode = exitCode;
    timestamps.finishedAt = iso(io.now());
    const refusal = guardWriteRefusal(receipt.safety.installRoot, receiptDir);
    if (!refusal) {
      try {
        await io.fs.mkdirp(receiptDir);
        receipt.receiptWritten = true;
        await io.fs.writeFile(join(receiptDir, 'receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`);
      } catch (error) {
        receipt.receiptWritten = false;
        io.log(`[warn] could not write receipt to ${receiptDir}: ${error.message}`);
        io.log(JSON.stringify(receipt, null, 2));
      }
    } else {
      io.log(`[warn] receipt directory refused by write guard (${refusal}); printing receipt instead`);
      io.log(JSON.stringify(receipt, null, 2));
    }
    return { receipt, exitCode };
  };

  // -- probe source ---------------------------------------------------------
  const probeSourcePath = join(config.probesDir, `${config.stem}.xs`);
  const probeFile = await readIfExists(io, probeSourcePath);
  receipt.probe = {
    stem: config.stem,
    sourcePath: probeSourcePath,
    bytes: probeFile ? probeFile.bytes : 0,
    sha256: probeFile ? probeFile.sha256 : null,
  };
  if (!probeFile) {
    return finishWith('refused:probe-source-missing', 2);
  }

  // -- roots ----------------------------------------------------------------
  const installRoot = config.installRoot ?? await discoverInstallRoot(io);
  if (!installRoot) return finishWith('refused:no-install-root', 1);
  const gamesRoot = config.gamesRoot ?? await discoverGamesRoot(io);
  if (!gamesRoot) return finishWith('refused:no-games-root', 1);
  let profileId = config.profile;
  let profileCandidates = null;
  if (!profileId) {
    const found = await discoverProfileId(io, gamesRoot);
    if (!found) return finishWith('refused:no-profile', 1);
    profileId = found.id;
    profileCandidates = found.candidates;
    if (found.ambiguous) {
      receipt.safety.profileCandidates = profileCandidates;
      return finishWith('refused:ambiguous-profile', 1);
    }
  }
  const profileRoot = join(gamesRoot, profileId);
  const overlayRoot = join(profileRoot, 'resources', '_common');
  receipt.safety.installRoot = installRoot;
  receipt.safety.gamesRoot = gamesRoot;
  receipt.safety.profileId = profileId;
  receipt.safety.profileOverlayRoot = overlayRoot;
  if (profileCandidates) receipt.safety.profileCandidates = profileCandidates;

  const guardTarget = async (target, outcome) => {
    const real = await resolveReal(io, target);
    const refusal = guardWriteRefusal(installRoot, real);
    if (refusal) {
      receipt.safety.guardRefusal = { target: real, refusal };
      return outcome;
    }
    return null;
  };

  // -- fail-closed write guards (both modes) --------------------------------
  let refusal = await guardTarget(overlayRoot, 'refused:overlay-guard');
  if (!refusal) {
    refusal = await guardTarget(config.receiptsDir, 'refused:receipt-dir-guard');
    if (!refusal && isInside(overlayRoot, resolve(config.receiptsDir))) {
      receipt.safety.guardRefusal = { target: resolve(config.receiptsDir), refusal: 'inside-overlay' };
      refusal = 'refused:receipt-dir-guard';
    }
  }
  if (refusal) return finishWith(refusal, 1);

  // -- no already-running game (both modes; fail closed) --------------------
  try {
    const running = await anyGameRunning(io);
    receipt.safety.gameProcessCheck = {
      ran: true,
      running: running.length > 0,
      matchedPids: running.map((proc) => proc.pid),
    };
    if (running.length > 0) return finishWith('refused:game-running', 1);
  } catch (error) {
    receipt.safety.gameProcessCheck = { ran: false, running: null, matchedPids: [] };
    receipt.run.error = `process check failed: ${error instanceof Error ? error.message : String(error)}`;
    return finishWith('refused:process-check-failed', 1);
  }

  // -- install sanity --------------------------------------------------------
  receipt.safety.installRootExists = await io.fs.exists(installRoot);
  receipt.safety.gameExePresent = await io.fs.exists(join(installRoot, GAME_EXE));
  if (config.mode === 'execute') {
    if (!receipt.safety.installRootExists || !receipt.safety.gameExePresent) {
      return finishWith('refused:install-root-missing', 1);
    }
    if (!(await io.fs.exists(gamesRoot)) || !(await io.fs.exists(join(gamesRoot, profileId)))) {
      return finishWith('refused:profile-missing', 1);
    }
  }

  // -- host map -------------------------------------------------------------
  let hostBaseText = null;
  if (config.hostRms) {
    try { hostBaseText = await io.fs.readText(config.hostRms); } catch {
      return finishWith('refused:host-rms-missing', 1);
    }
  }
  const hostText = buildHostRms(config.stem, hostBaseText);
  const hostBuf = Buffer.from(hostText, 'utf8');

  const stageFiles = [
    {
      kind: 'probe-xs',
      target: join(overlayRoot, 'xs', `${config.stem}.xs`),
      content: probeFile.buf,
    },
    {
      kind: 'host-rms',
      target: join(overlayRoot, 'random-map-scripts', `${config.stem}Host.rms`),
      content: hostBuf,
    },
  ];

  // -- stale output check ---------------------------------------------------
  const stale = await findXsdat(io, [profileRoot, gamesRoot], config.stem);
  receipt.safety.staleXsdat = { checked: true, foundPath: stale.length ? stale[0].path : null };
  if (config.mode === 'execute' && stale.length > 0) {
    return finishWith('refused:stale-xsdat', 1);
  }

  // -- plan (with per-target guards) ----------------------------------------
  for (const file of stageFiles) {
    const targetRefusal = await guardTarget(file.target, 'refused:stage-target-guard');
    if (targetRefusal) return finishWith(targetRefusal, 1);
    file.previous = await readIfExists(io, file.target);
    file.bytes = file.content.length;
    file.sha256 = sha256(file.content);
  }
  receipt.plan = {
    runId,
    receiptDir,
    stageFiles: stageFiles.map((file) => ({
      kind: file.kind,
      target: file.target,
      bytes: file.bytes,
      sha256: file.sha256,
      previous: file.previous ? { bytes: file.previous.bytes, sha256: file.previous.sha256 } : null,
    })),
    hostRmsSource: config.hostRms,
    launch: {
      command: config.launchCmd,
      mode: config.launchCmd ? 'tool-launch' : 'wait-for-human',
      startTimeoutSec: config.startTimeoutSec,
      timeoutSec: config.timeoutSec,
      pollIntervalMs: POLL_INTERVAL_MS,
    },
    xsdatSearchRoots: [profileRoot, gamesRoot],
  };

  if (config.mode === 'dry-run') {
    return finishWith('dry-run', 0);
  }

  // ======================= execute =======================
  const createdDirs = [];
  // Internal records keep the previous bytes for restore; the receipt only
  // ever records hashes so no file content leaks into receipt.json.
  const stagedInternal = [];
  let runError = null;
  try {
    for (const file of stageFiles) {
      const previous = await readIfExists(io, file.target);
      // Record the entry BEFORE writing so cleanup covers a partial write.
      const entry = {
        kind: file.kind,
        path: file.target,
        bytes: file.bytes,
        sha256: file.sha256,
        previous: previous ? { bytes: previous.bytes, sha256: previous.sha256 } : null,
        previousBuf: previous ? previous.buf : null,
        written: false,
      };
      stagedInternal.push(entry);
      receipt.staged.push({
        kind: entry.kind,
        path: entry.path,
        bytes: entry.bytes,
        sha256: entry.sha256,
        previous: entry.previous,
        written: false,
      });
      await ensureDir(io, dirname(file.target), createdDirs);
      await io.fs.writeFile(file.target, file.content);
      entry.written = true;
      receipt.staged[receipt.staged.length - 1].written = true;
    }
    timestamps.stagedAt = iso(io.now());

    if (config.launchCmd) {
      const launched = await io.launch(config.launchCmd);
      receipt.run.launched = true;
      receipt.run.launchPid = launched.pid;
      timestamps.launchedAt = iso(io.now());
    }

    const startDeadline = io.now() + config.startTimeoutSec * 1000;
    let appeared = (await anyGameRunning(io)).length > 0;
    while (!appeared && io.now() < startDeadline) {
      await io.sleep(POLL_INTERVAL_MS);
      appeared = (await anyGameRunning(io)).length > 0;
    }
    if (!appeared) {
      receipt.run.gameExitState = 'start-timeout';
    } else {
      receipt.run.appeared = true;
      timestamps.appearedAt = iso(io.now());
      const exitDeadline = io.now() + config.timeoutSec * 1000;
      let exited = false;
      for (;;) {
        if ((await anyGameRunning(io)).length === 0) { exited = true; break; }
        if (io.now() >= exitDeadline) break;
        await io.sleep(POLL_INTERVAL_MS);
      }
      if (exited) {
        receipt.run.gameExitState = 'exited';
      } else {
        receipt.run.terminatedPids = await terminateGame(io);
        receipt.run.gameExitState = 'timeout';
      }
    }
    timestamps.gameExitedAt = iso(io.now());
  } catch (error) {
    receipt.run.gameExitState = 'crash';
    receipt.run.error = error instanceof Error ? error.message : String(error);
    runError = receipt.run.error;
  } finally {
    // Invariant 2: cleanup ALWAYS runs, even on crash or timeout.
    receipt.cleanup.ran = true;
    for (const entry of [...stagedInternal].reverse()) {
      try {
        if (entry.previousBuf) {
          await io.fs.writeFile(entry.path, entry.previousBuf);
          const after = await readIfExists(io, entry.path);
          if (after && after.sha256 === entry.previous.sha256) {
            receipt.cleanup.restored.push(entry.path);
            receipt.cleanup.verifiedRestored.push(entry.path);
          } else {
            receipt.cleanup.errors.push(`${entry.path}: restore verification failed`);
          }
        } else if (await io.fs.exists(entry.path)) {
          await io.fs.unlink(entry.path);
          if (!(await io.fs.exists(entry.path))) {
            receipt.cleanup.removed.push(entry.path);
            receipt.cleanup.verifiedAbsent.push(entry.path);
          } else {
            receipt.cleanup.errors.push(`${entry.path}: still present after removal`);
          }
        } else {
          receipt.cleanup.verifiedAbsent.push(entry.path);
        }
      } catch (error) {
        receipt.cleanup.errors.push(`${entry.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const dir of [...createdDirs].reverse()) {
      try { await io.fs.rmdir(dir); } catch { /* not empty or already gone */ }
    }
    receipt.cleanup.ok = receipt.cleanup.errors.length === 0
      && stagedInternal.every((entry) => receipt.cleanup.verifiedRestored.includes(entry.path)
        || receipt.cleanup.verifiedAbsent.includes(entry.path));
    timestamps.cleanedAt = iso(io.now());
  }

  // -- locate, archive and parse the .xsdat ---------------------------------
  receipt.xsdat.checked = true;
  const found = await findXsdat(io, [profileRoot, gamesRoot], config.stem);
  receipt.xsdat.candidates = found.map((match) => match.path);
  if (found.length > 0) {
    receipt.xsdat.found = true;
    receipt.xsdat.path = found[0].path;
    try {
      const buf = await io.fs.readFile(found[0].path);
      receipt.xsdat.bytes = buf.length;
      receipt.xsdat.sha256 = sha256(buf);
      const archived = join(receiptDir, `${config.stem}.xsdat`);
      await io.fs.mkdirp(receiptDir);
      await io.fs.copyFile(found[0].path, archived);
      receipt.xsdat.archivedPath = archived;
      if (config.stem === CANARY_STEM) {
        const verdict = validateCanaryBuffer(buf);
        receipt.xsdat.canary = {
          ok: verdict.ok,
          errors: verdict.errors.slice(0, 8),
          summary: verdict.ok ? {
            bytes: verdict.summary.bytes,
            frames: verdict.summary.frames,
            seqRange: verdict.summary.seqRange,
            stockWood: verdict.summary.stockWood,
          } : null,
        };
      }
    } catch (error) {
      receipt.cleanup.errors.push(`xsdat archive: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // -- outcome --------------------------------------------------------------
  if (runError) return finishWith('failed:run-error', 1);
  if (receipt.run.gameExitState === 'start-timeout') return finishWith('failed:game-start-timeout', 1);
  if (receipt.run.gameExitState === 'timeout') return finishWith('failed:game-timeout', 1);
  if (!receipt.cleanup.ok) return finishWith('failed:cleanup-incomplete', 1);
  if (!receipt.xsdat.found) return finishWith('failed:no-xsdat', 1);
  if (receipt.xsdat.canary && !receipt.xsdat.canary.ok) return finishWith('failed:canary-invalid', 1);
  return finishWith('completed', 0);
}

// ---- CLI ----

export function usage() {
  return [
    'Usage: node tools/native-telemetry/run_private_probe.mjs [options] <probe-stem>',
    '',
    'Stages a private single-player XS telemetry probe (e.g. OEL349Probe,',
    'OEL272Combat) into the AoE2:DE user-profile VFS overlay, launches the',
    'game, waits for exit, restores the overlay and archives a receipt plus',
    'the .xsdat under .local/native-telemetry/.',
    '',
    'Options:',
    '  --execute                really stage + launch (default is a dry-run)',
    '  --dry-run                explicit dry-run (the default)',
    '  --install-root <dir>     AoE2DE install (default: discovered; never written)',
    '  --games-root <dir>       "Games/Age of Empires 2 DE" dir (default: discovered)',
    '  --profile <id>           numeric profile id inside the games root (default: discovered)',
    '  --probes-dir <dir>       probe spec source dir (default: tools/native-telemetry)',
    '  --receipts-dir <dir>     receipt output dir (default: .local/native-telemetry)',
    '  --host-rms <file>        base random map for the private host (default: plain grass)',
    '  --launch-cmd <cmd|none>  launch command (default "steam -applaunch 813780";',
    '                           "none" waits for a human-launched game)',
    '  --timeout-sec <n>        wait for game exit (default 3600)',
    '  --start-timeout-sec <n>  wait for the game to appear (default 600)',
    '  --json                   print the receipt JSON on stdout',
    '  --help                   this help',
    '',
    `Refused outright: ${MP_FLAGS.join(' ')} (single-player only).`,
  ].join('\n');
}

function humanSummary(receipt) {
  const lines = [
    `${receipt.tool}: ${receipt.outcome} (exit ${receipt.exitCode})`,
    `  probe        : ${receipt.probe ? `${receipt.probe.stem}.xs ${receipt.probe.bytes}B sha256=${receipt.probe.sha256}` : 'none'}`,
    `  overlay      : ${receipt.safety.profileOverlayRoot ?? 'n/a'}`,
    `  install root : ${receipt.safety.installRoot ?? 'n/a'} (write-guarded)`,
  ];
  for (const file of receipt.plan?.stageFiles ?? []) {
    lines.push(`  stage        : ${file.kind} -> ${file.target}${file.previous ? ' (pre-existing file would be restored)' : ''}`);
  }
  if (receipt.mode === 'execute') {
    lines.push(`  run          : launched=${receipt.run.launched} gameExit=${receipt.run.gameExitState} terminated=[${receipt.run.terminatedPids.join(', ')}]`);
    lines.push(`  cleanup      : ok=${receipt.cleanup.ok} restored=${receipt.cleanup.restored.length} removed=${receipt.cleanup.removed.length}`);
    lines.push(`  xsdat        : ${receipt.xsdat.path ?? 'not found'}${receipt.xsdat.sha256 ? ` sha256=${receipt.xsdat.sha256}` : ''}`);
  }
  lines.push(`  receipt      : ${receipt.receiptWritten ? join(receipt.receiptDir, 'receipt.json') : 'not written (see stdout)'}`);
  return lines.join('\n');
}

export async function main(argv) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    console.error(`${TOOL}: ${parsed.error}`);
    console.error(usage());
    return 2;
  }
  if (parsed.config.help) {
    console.log(usage());
    return 0;
  }
  const { receipt, exitCode } = await runPrivateProbe(parsed.config, createDefaultIo());
  if (parsed.config.json) console.log(JSON.stringify(receipt, null, 2));
  else console.log(humanSummary(receipt));
  return exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => { process.exit(code); });
}
