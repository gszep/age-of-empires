// run_private_probe.test.ts - unit tests for the private single-player probe
// orchestrator. EVERYTHING here runs against a mocked in-memory fs, a fake
// clock and a fake process table: no test ever launches Steam or the real
// game, and no test writes to any real directory. The four hard safety
// invariants (install-root write guard, try/finally overlay cleanup,
// running-game and multiplayer refusal, deterministic receipt) are each
// asserted directly.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LAUNCH_CMD,
  DEFAULT_START_TIMEOUT_SEC,
  DEFAULT_TIMEOUT_SEC,
  MP_FLAGS,
  buildHostRms,
  guardWriteRefusal,
  isGameProcess,
  isInside,
  parseArgs,
  runPrivateProbe,
  sha256,
} from './run_private_probe.mjs';
import {
  EXPECTED_FRAMES,
  EXPECTED_MAGIC,
  EXPECTED_TOTAL_BYTES,
  FRAME_BYTES,
} from './validate_canary.mjs';

// ---- fixed fake world ------------------------------------------------------

const T0 = Date.UTC(2027, 0, 1); // 2027-01-01T00:00:00.000Z
const GAME_PID = 777;
const GAME_PROC = {
  pid: GAME_PID,
  name: 'AoE2DE_s.exe',
  cmd: 'D:\\SteamLibrary\\steamapps\\common\\AoE2DE\\AoE2DE_s.exe',
};

const ROOT = resolve('/oel-native-probe-test');
const INSTALL = join(ROOT, 'steamapps/common/AoE2DE');
const GAMES = join(ROOT, 'home/Games/Age of Empires 2 DE');
const PROFILE = '76561197982128763';
const PROFILE_ROOT = join(GAMES, PROFILE);
const OVERLAY = join(PROFILE_ROOT, 'resources/_common');
const PROBES = join(ROOT, 'probes');
const RECEIPTS = join(ROOT, 'receipts');
const PROBE_SPEC = '// OEL272Combat single-player probe spec\n';
const XSDAT = Buffer.from('OEL272Combat telemetry frame bytes (mock engine output)');

interface StoredFile {
  buf: Buffer;
  mtimeMs: number;
}

interface AuditEntry {
  op: string;
  path: string;
  buf?: Buffer;
}

// In-memory fs mirroring the small node:fs/promises surface the orchestrator
// uses, with an audit log of every mutating operation.
class MemFs {
  files = new Map<string, StoredFile>();
  dirs = new Set<string>(['/']);
  audit: AuditEntry[] = [];
  private nowMs: () => number;

  constructor(nowMs: () => number) {
    this.nowMs = nowMs;
  }

  seedFile(path: string, data: Buffer | string): this {
    const p = resolve(path);
    this.seedDir(dirname(p));
    this.files.set(p, { buf: Buffer.from(data), mtimeMs: 0 });
    return this;
  }

  seedDir(path: string): this {
    const p = resolve(path);
    let cur = p;
    const made: string[] = [];
    while (!this.dirs.has(cur)) {
      made.unshift(cur);
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    for (const dir of made) this.dirs.add(dir);
    return this;
  }

  private children(path: string): string[] {
    const prefix = path === '/' ? '/' : `${path}/`;
    const names = new Set<string>();
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) names.add(key.slice(prefix.length).split('/')[0]);
    }
    for (const dir of this.dirs) {
      if (dir.startsWith(prefix) && dir !== path) names.add(dir.slice(prefix.length).split('/')[0]);
    }
    return [...names];
  }

  io() {
    const self = this;
    const enoent = (path: string) => {
      const error = new Error(`ENOENT: ${path}`);
      (error as NodeJS.ErrnoException).code = 'ENOENT';
      return error;
    };
    return {
      exists: async (path: string) => {
        const p = resolve(path);
        return self.files.has(p) || self.dirs.has(p);
      },
      stat: async (path: string) => {
        const p = resolve(path);
        const file = self.files.get(p);
        if (file) return { size: file.buf.length, mtimeMs: file.mtimeMs };
        if (self.dirs.has(p)) return { size: 0, mtimeMs: 0 };
        throw enoent(p);
      },
      readFile: async (path: string) => {
        const p = resolve(path);
        const file = self.files.get(p);
        if (!file) throw enoent(p);
        return file.buf;
      },
      readText: async (path: string) => {
        const p = resolve(path);
        const file = self.files.get(p);
        if (!file) throw enoent(p);
        return file.buf.toString('utf8');
      },
      writeFile: async (path: string, data: Buffer | string) => {
        const p = resolve(path);
        if (!self.dirs.has(dirname(p))) throw enoent(dirname(p));
        const buf = Buffer.from(data);
        self.files.set(p, { buf, mtimeMs: self.nowMs() });
        self.audit.push({ op: 'writeFile', path: p, buf });
      },
      mkdirp: async (path: string) => {
        const p = resolve(path);
        let cur = p;
        const made: string[] = [];
        while (!self.dirs.has(cur)) {
          made.unshift(cur);
          const parent = dirname(cur);
          if (parent === cur) break;
          cur = parent;
        }
        for (const dir of made) {
          self.dirs.add(dir);
          self.audit.push({ op: 'mkdir', path: dir });
        }
      },
      readdir: async (path: string, opts?: { withFileTypes?: boolean }) => {
        const p = resolve(path);
        if (!self.dirs.has(p)) throw enoent(p);
        const names = self.children(p);
        if (opts?.withFileTypes) {
          return names.map((name) => ({
            name,
            isDirectory: () => self.dirs.has(join(p, name)),
            isFile: () => self.files.has(join(p, name)),
          }));
        }
        return names;
      },
      realpath: async (path: string) => resolve(path),
      unlink: async (path: string) => {
        const p = resolve(path);
        if (!self.files.delete(p)) throw enoent(p);
        self.audit.push({ op: 'unlink', path: p });
      },
      rmdir: async (path: string) => {
        const p = resolve(path);
        if (!self.dirs.has(p)) throw enoent(p);
        if (self.children(p).length > 0) {
          const error = new Error(`ENOTEMPTY: ${p}`);
          (error as NodeJS.ErrnoException).code = 'ENOTEMPTY';
          throw error;
        }
        self.dirs.delete(p);
        self.audit.push({ op: 'rmdir', path: p });
      },
      copyFile: async (src: string, dst: string) => {
        const s = resolve(src);
        const file = self.files.get(s);
        if (!file) throw enoent(s);
        const d = resolve(dst);
        if (!self.dirs.has(dirname(d))) throw enoent(dirname(d));
        self.files.set(d, { buf: Buffer.from(file.buf), mtimeMs: self.nowMs() });
        self.audit.push({ op: 'copyFile', path: d, buf: Buffer.from(file.buf) });
      },
    };
  }

  // Every mutating operation that landed outside the allowed prefixes.
  writesOutside(prefixes: string[]): AuditEntry[] {
    return this.audit.filter((entry) => !prefixes.some((prefix) => entry.path.startsWith(prefix)));
  }
}

interface IoOptions {
  seedStandardWorld?: boolean;
  procs?: (nowMs: number) => Array<{ pid: number; name: string; cmd: string }>;
  launchError?: Error;
  onKill?: () => void;
}

// The fake io: a fixed clock, instant sleep that just advances the clock, a
// scripted process table, and a launch that only records - it can never
// spawn a real process, so no test can launch real Steam.
function makeIo(options: IoOptions = {}) {
  let ms = T0;
  const clock = () => ms;
  const sleep = async (stepMs: number) => { ms += stepMs; };
  const memFs = new MemFs(clock);
  if (options.seedStandardWorld !== false) {
    memFs.seedFile(join(INSTALL, 'AoE2DE_s.exe'), 'MZ fake exe');
    memFs.seedFile(join(INSTALL, 'resources/_common/xs/Constants.xs'), '// constants');
    memFs.seedDir(join(OVERLAY, 'xs'));
    memFs.seedFile(join(PROBES, 'OEL272Combat.xs'), PROBE_SPEC);
  }
  const procs = options.procs ?? (() => []);
  const logs: string[] = [];
  const launches: string[] = [];
  const kills: Array<{ pid: number; signal: string }> = [];
  return {
    now: clock,
    sleep,
    fs: memFs.io(),
    listGameProcesses: async () => procs(ms),
    launch: async (command: string) => {
      launches.push(command);
      if (options.launchError) throw options.launchError;
      return { pid: 4242 };
    },
    kill: async (pid: number, signal: string) => {
      kills.push({ pid, signal });
      options.onKill?.();
    },
    log: (...args: unknown[]) => { logs.push(args.map(String).join(' ')); },
    __test: { memFs, logs, launches, kills, now: clock },
  };
}

type Io = ReturnType<typeof makeIo>;
type ProbeConfig = Record<string, unknown>;

// The game window: absent, running from T0+4s, gone at T0+12s. On exit the
// engine flushes its buffered .xsdat, so the fake writes it exactly then -
// the pre-launch stale-output scan can never see it.
function gameWindowIo(stem: string, xsdat: Buffer | null, options: IoOptions = {}): Io {
  let seeded = false;
  const io = makeIo({
    ...options,
    procs: (nowMs) => {
      if (nowMs >= T0 + 12000) {
        if (!seeded && xsdat) {
          seeded = true;
          io.__test.memFs.seedFile(join(PROFILE_ROOT, `${stem}.xsdat`), xsdat);
        }
        return [];
      }
      return nowMs >= T0 + 4000 ? [GAME_PROC] : [];
    },
  });
  return io;
}

function configFor(stem: string, overrides: ProbeConfig = {}): ProbeConfig {
  const argv = [stem, ...(overrides.mode === 'execute' ? ['--execute'] : [])];
  const parsed = parseArgs(argv);
  if (!parsed.ok) throw new Error(`parseArgs failed: ${parsed.error}`);
  return {
    ...parsed.config,
    installRoot: INSTALL,
    gamesRoot: GAMES,
    profile: PROFILE,
    probesDir: PROBES,
    receiptsDir: RECEIPTS,
    ...overrides,
  };
}

async function run(config: ProbeConfig, io: Io) {
  const result = await runPrivateProbe(config, io);
  return { receipt: result.receipt, exitCode: result.exitCode };
}

function receiptText(io: Io, receiptDir: string): string {
  return io.__test.memFs.files.get(join(receiptDir, 'receipt.json'))!.buf.toString('utf8');
}

// A 349-format canary stream that satisfies validate_canary.mjs exactly.
function canaryStream(): Buffer {
  const buf = Buffer.alloc(EXPECTED_TOTAL_BYTES);
  for (let seq = 0; seq < EXPECTED_FRAMES; seq += 1) {
    const base = seq * FRAME_BYTES;
    buf.writeInt32LE(EXPECTED_MAGIC, base);
    buf.writeInt32LE(seq, base + 4);
    buf.writeInt32LE(seq + 2, base + 8);
    buf.writeFloatLE(200, base + 12);
    for (let r = 0; r < 3; r += 1) {
      const row = base + 16 + r * 32;
      buf.writeInt32LE(10 + r, row);
      buf.writeInt32LE(1, row + 4);
      buf.writeInt32LE(1, row + 8);
      buf.writeInt32LE(83, row + 12);
      buf.writeInt32LE(-1, row + 16);
      buf.writeFloatLE(5.5 + r, row + 20);
      buf.writeFloatLE(6.5 + r, row + 24);
      buf.writeFloatLE(1.5, row + 28);
    }
  }
  return buf;
}

// ---- pure helpers ----------------------------------------------------------

describe('run_private_probe pure helpers', () => {
  it('isInside covers equality and children, rejects siblings and parents', () => {
    expect(isInside('/a/b', '/a/b')).toBe(true);
    expect(isInside('/a/b', '/a/b/c/d.xs')).toBe(true);
    expect(isInside('/a/b', '/a')).toBe(false);
    expect(isInside('/a/b', '/a/c')).toBe(false);
    expect(isInside('/a/b', '/a/brother')).toBe(false);
  });

  it('guardWriteRefusal fails closed for install content and any steamapps/common/AoE2DE segment', () => {
    expect(guardWriteRefusal(INSTALL, join(INSTALL, 'resources/_common/xs/p.xs'))).toBe('install-overlap');
    expect(guardWriteRefusal(INSTALL, INSTALL)).toBe('install-overlap');
    expect(guardWriteRefusal('/elsewhere/install', resolve('/x/steamapps/common/AoE2DE/profiles/1/xs/p.xs')))
      .toBe('steamapps-common-target');
    expect(guardWriteRefusal(INSTALL, join(OVERLAY, 'xs/p.xs'))).toBeNull();
    expect(guardWriteRefusal(null, join(OVERLAY, 'xs/p.xs'))).toBeNull();
  });

  it('isGameProcess matches the real executable but not prose mentions or lookalikes', () => {
    expect(isGameProcess(GAME_PROC)).toBe(true);
    expect(isGameProcess({ pid: 2, name: 'AoE2DE_s', cmd: '' })).toBe(true);
    expect(isGameProcess({ pid: 3, name: '', cmd: 'wine64 /games/AoE2DE_s.exe -NOQUIET' })).toBe(true);
    // True NUL-separated argv: a wine loader invoking the bare exe is the game.
    expect(isGameProcess({ pid: 7, name: '', cmd: '/proton/files/bin/wine64-preloader\0AoE2DE_s.exe\0-NOQUIET' })).toBe(true);
    // Prose that merely mentions the exe (an editor, grep, or this tool's own
    // supervising prompt holding the task text) is NOT a running game.
    expect(isGameProcess({
      pid: 8, name: 'opencode',
      cmd: 'run --auto --title Build the runner: refuse if an existing AoE2DE_s.exe process is running, never write steamapps/common/AoE2DE',
    })).toBe(false);
    // The "AoE2DE_s.exe:4" NTFS alternate-data-stream artifact is not a process.
    expect(isGameProcess({ pid: 4, name: 'AoE2DE_s.exe:4', cmd: '' })).toBe(false);
    expect(isGameProcess({ pid: 5, name: 'xAoE2DE_s.exe', cmd: '' })).toBe(false);
    expect(isGameProcess({ pid: 6, name: 'steam.exe', cmd: 'steam -applaunch 813780' })).toBe(false);
  });

  it('buildHostRms puts #includeXS before <PLAYER_SETUP> and marks itself single-player', () => {
    const text = buildHostRms('OEL272Combat', null);
    expect(text).toContain('#includeXS OEL272Combat.xs');
    expect(text.indexOf('#includeXS OEL272Combat.xs')).toBeLessThan(text.indexOf('<PLAYER_SETUP>'));
    expect(text).toContain('SINGLE-PLAYER');
    expect(text).toContain('removed again');
    const withBase = buildHostRms('OEL349Probe', '<PLAYER_SETUP>\nbase_terrain DESERT\n');
    expect(withBase).toContain('base_terrain DESERT');
    expect(withBase.indexOf('#includeXS OEL349Probe.xs')).toBeLessThan(withBase.indexOf('<PLAYER_SETUP>'));
  });

  it('sha256 matches the known empty-input digest', () => {
    expect(sha256(Buffer.alloc(0))).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});

// ---- argument parsing ------------------------------------------------------

describe('run_private_probe argument parsing', () => {
  it('defaults to a dry run with the standard launch command and timeouts', () => {
    const parsed = parseArgs(['OEL349Probe']);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.mode).toBe('dry-run');
    expect(parsed.config.launchCmd).toBe(DEFAULT_LAUNCH_CMD);
    expect(parsed.config.timeoutSec).toBe(DEFAULT_TIMEOUT_SEC);
    expect(parsed.config.startTimeoutSec).toBe(DEFAULT_START_TIMEOUT_SEC);
    expect(parsed.config.dryRunFlag).toBe(false);
  });

  it('answers --help without requiring a probe stem', () => {
    const parsed = parseArgs(['--help']);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.config.help).toBe(true);
    expect(parsed.config.stem).toBeNull();
  });

  it('normalizes the .xs suffix and validates the stem shape', () => {
    const withSuffix = parseArgs(['OEL349Probe.xs']);
    expect(withSuffix.ok).toBe(true);
    expect((withSuffix as { config: { stem: string } }).config.stem).toBe('OEL349Probe');
    expect(parseArgs(['OEL272Combat']).ok).toBe(true);
    expect(parseArgs(['OEL349ArabiaProbe']).ok).toBe(true);
    expect(parseArgs(['OEL349GatherProbe']).ok).toBe(true);
    expect(parseArgs(['../escape']).ok).toBe(false);
    expect(parseArgs(['a/b']).ok).toBe(false);
    expect(parseArgs(['a b']).ok).toBe(false);
    expect(parseArgs(['-x']).ok).toBe(false);
    expect(parseArgs([]).ok).toBe(false);
    expect(parseArgs(['A', 'B']).ok).toBe(false);
  });

  it('rejects ambiguous mode flags, unknown flags and bad values', () => {
    const both = parseArgs(['OEL349Probe', '--execute', '--dry-run']);
    expect(both.ok).toBe(false);
    if (!both.ok) expect(both.error).toMatch(/mutually exclusive/);
    const unknown = parseArgs(['OEL349Probe', '--frobnicate']);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error).toMatch(/unknown flag/);
    expect(parseArgs(['OEL349Probe', '--timeout-sec', '0']).ok).toBe(false);
    expect(parseArgs(['OEL349Probe', '--timeout-sec', 'abc']).ok).toBe(false);
    expect(parseArgs(['OEL349Probe', '--profile', 'abc']).ok).toBe(false);
    expect(parseArgs(['OEL349Probe', '--install-root']).ok).toBe(false);
    expect(parseArgs(['OEL349Probe', '--profile', '0']).ok).toBe(true);
  });

  it('refuses every multiplayer or ranked flag, with or without --execute', () => {
    expect(MP_FLAGS.length).toBeGreaterThan(4);
    for (const flag of MP_FLAGS) {
      for (const extra of [[], ['--execute']] as const) {
        const parsed = parseArgs(['OEL349Probe', flag, ...extra]);
        expect(parsed.ok).toBe(false);
        if (!parsed.ok) {
          expect(parsed.kind).toBe('refusal');
          expect(parsed.error).toMatch(/multiplayer or ranked/);
          expect(parsed.error).toContain(flag);
        }
      }
    }
  });
});

// ---- invariant 1: never write inside steamapps/common/AoE2DE ------------------

describe('run_private_probe invariant 1: fail-closed install write guard', () => {
  it('refuses when the profile overlay lies inside steamapps/common/AoE2DE', async () => {
    const io = makeIo();
    const insideInstall = {
      ...configFor('OEL272Combat', { mode: 'execute' }),
      gamesRoot: join(INSTALL, 'profiles'),
      profile: PROFILE,
    };
    const { receipt, exitCode } = await run(insideInstall, io);
    expect(exitCode).toBe(1);
    expect(receipt.outcome).toBe('refused:overlay-guard');
    expect(receipt.safety.guardRefusal).toMatchObject({ refusal: 'install-overlap' });
    // Fail closed: nothing outside the receipts dir was ever written.
    expect(io.__test.memFs.writesOutside([RECEIPTS])).toEqual([]);
  });

  it('refuses any target containing a steamapps/common/AoE2DE segment even with a different install root', async () => {
    const io = makeIo();
    io.__test.memFs.seedDir(join(INSTALL, `profiles/${PROFILE}/resources/_common/xs`));
    const disguised = {
      ...configFor('OEL272Combat', { mode: 'execute' }),
      installRoot: join(ROOT, 'other-install/AoE2DE'),
      gamesRoot: join(INSTALL, 'profiles'),
    };
    const { receipt, exitCode } = await run(disguised, io);
    expect(exitCode).toBe(1);
    expect(receipt.outcome).toBe('refused:overlay-guard');
    expect(receipt.safety.guardRefusal).toMatchObject({ refusal: 'steamapps-common-target' });
    expect(io.__test.memFs.writesOutside([RECEIPTS])).toEqual([]);
  });

  it('refuses receipt directories inside the install root or the overlay', async () => {
    const io = makeIo();
    const inInstall = await run(
      { ...configFor('OEL272Combat'), receiptsDir: join(INSTALL, 'receipts') }, io,
    );
    expect(inInstall.exitCode).toBe(1);
    expect(inInstall.receipt.outcome).toBe('refused:receipt-dir-guard');
    expect(inInstall.receipt.safety.guardRefusal).toMatchObject({ refusal: 'install-overlap' });
    expect(inInstall.receipt.receiptWritten).toBe(false);
    expect(io.__test.logs.some((line) => line.includes('[warn]'))).toBe(true);

    const inOverlay = await run(
      { ...configFor('OEL272Combat'), receiptsDir: join(OVERLAY, 'receipts') }, io,
    );
    expect(inOverlay.exitCode).toBe(1);
    expect(inOverlay.receipt.outcome).toBe('refused:receipt-dir-guard');
    expect(inOverlay.receipt.safety.guardRefusal).toMatchObject({ refusal: 'inside-overlay' });
  });
});

// ---- invariant 3: refuse a running game and unsafe requests -------------------

describe('run_private_probe invariant 3: running-game and request refusals', () => {
  it('refuses when AoE2DE_s.exe is already running, in dry-run and execute mode', async () => {
    for (const mode of ['dry-run', 'execute'] as const) {
      const io = makeIo({ procs: () => [GAME_PROC] });
      const { receipt, exitCode } = await run(configFor('OEL272Combat', { mode }), io);
      expect(exitCode).toBe(1);
      expect(receipt.outcome).toBe('refused:game-running');
      expect(receipt.safety.gameProcessCheck).toMatchObject({ ran: true, running: true });
      expect(receipt.safety.gameProcessCheck.matchedPids).toContain(GAME_PID);
      expect(io.__test.memFs.writesOutside([RECEIPTS])).toEqual([]);
      expect(io.__test.launches).toEqual([]);
    }
  });

  it('refuses when the process table cannot be read', async () => {
    const io = makeIo();
    io.listGameProcesses = async () => { throw new Error('proc scan unavailable'); };
    const { receipt, exitCode } = await run(configFor('OEL272Combat', { mode: 'execute' }), io);
    expect(exitCode).toBe(1);
    expect(receipt.outcome).toBe('refused:process-check-failed');
  });

  it('refuses a stale <stem>.xsdat or <stem>Host.xsdat so the append-only probe stream stays clean', async () => {
    for (const fileName of ['OEL272Combat.xsdat', 'profile/OEL272CombatHost.xsdat']) {
      const io = makeIo();
      io.__test.memFs.seedFile(join(PROFILE_ROOT, fileName), 'old partial telemetry');
      const { receipt, exitCode } = await run(configFor('OEL272Combat', { mode: 'execute' }), io);
      expect(exitCode).toBe(1);
      expect(receipt.outcome).toBe('refused:stale-xsdat');
      expect(receipt.safety.staleXsdat.foundPath).toBe(join(PROFILE_ROOT, fileName));
      expect(receipt.staged).toEqual([]);
      expect(io.__test.launches).toEqual([]);
    }
  });

  it('refuses a missing probe spec or missing install executable in execute mode', async () => {
    const noProbe = makeIo({ seedStandardWorld: false });
    noProbe.__test.memFs.seedFile(join(INSTALL, 'AoE2DE_s.exe'), 'MZ');
    const missingProbe = await run(configFor('OEL272Combat', { mode: 'execute' }), noProbe);
    expect(missingProbe.exitCode).toBe(2);
    expect(missingProbe.receipt.outcome).toBe('refused:probe-source-missing');
    expect(missingProbe.receipt.probe).toMatchObject({ stem: 'OEL272Combat', sha256: null });

    const noInstall = makeIo();
    noInstall.__test.memFs.files.delete(join(INSTALL, 'AoE2DE_s.exe'));
    const missingInstall = await run(configFor('OEL272Combat', { mode: 'execute' }), noInstall);
    expect(missingInstall.exitCode).toBe(1);
    expect(missingInstall.receipt.outcome).toBe('refused:install-root-missing');
  });
});

// ---- dry-run ---------------------------------------------------------------

describe('run_private_probe dry-run', () => {
  it('plans the two staged files without touching anything but the receipt', async () => {
    const io = makeIo();
    const { receipt, exitCode } = await run(configFor('OEL272Combat'), io);
    expect(exitCode).toBe(0);
    expect(receipt.outcome).toBe('dry-run');
    expect(receipt.mode).toBe('dry-run');
    expect(receipt.plan.stageFiles).toHaveLength(2);
    expect(receipt.plan.stageFiles.map((file: { kind: string }) => file.kind))
      .toEqual(['probe-xs', 'host-rms']);
    expect(receipt.plan.stageFiles[0]).toMatchObject({
      target: join(OVERLAY, 'xs/OEL272Combat.xs'),
      previous: null,
    });
    expect(receipt.plan.stageFiles[1].target).toBe(join(OVERLAY, 'random-map-scripts/OEL272CombatHost.rms'));
    expect(receipt.plan.launch).toMatchObject({ command: DEFAULT_LAUNCH_CMD, mode: 'tool-launch' });
    expect(receipt.plan.xsdatSearchRoots).toEqual([PROFILE_ROOT, GAMES]);
    // Dry-run writes only the receipt - never the install or the overlay.
    expect(io.__test.memFs.writesOutside([RECEIPTS])).toEqual([]);
    expect(io.__test.launches).toEqual([]);
    expect(receipt.receiptWritten).toBe(true);
  });

  it('reports pre-existing overlay content as restorable instead of removable', async () => {
    const io = makeIo();
    const existing = 'pre-existing private probe';
    io.__test.memFs.seedFile(join(OVERLAY, 'xs/OEL272Combat.xs'), existing);
    const { receipt } = await run(configFor('OEL272Combat'), io);
    expect(receipt.plan.stageFiles[0].previous).toMatchObject({
      bytes: Buffer.byteLength(existing),
      sha256: sha256(Buffer.from(existing)),
    });
    expect(receipt.plan.stageFiles[1].previous).toBeNull();
  });

  it('emits byte-identical receipts for identical dry-run inputs', async () => {
    const first = makeIo();
    const second = makeIo();
    const a = await run(configFor('OEL272Combat'), first);
    const b = await run(configFor('OEL272Combat'), second);
    expect(a.receipt.receiptDir).toBe(b.receipt.receiptDir);
    expect(a.receipt.receiptDir).toBe(join(RECEIPTS, 'OEL272Combat-dryrun-20270101T000000Z'));
    expect(receiptText(first, a.receipt.receiptDir)).toBe(receiptText(second, b.receipt.receiptDir));
  });
});

// ---- invariant 2 + full execute flow ---------------------------------------

describe('run_private_probe invariant 2: execute stages, then always cleans up', () => {
  it('stages verbatim, waits for game exit, cleans up and archives the xsdat', async () => {
    const io = gameWindowIo('OEL272Combat', XSDAT);
    const { receipt, exitCode } = await run(configFor('OEL272Combat', { mode: 'execute' }), io);
    expect(exitCode).toBe(0);
    expect(receipt.outcome).toBe('completed');
    expect(receipt.run).toMatchObject({
      launched: true, launchPid: 4242, appeared: true, gameExitState: 'exited', error: null,
    });
    expect(io.__test.launches).toEqual([DEFAULT_LAUNCH_CMD]);

    // Staged content was byte-identical to the probe spec and the generated host.
    const writes = io.__test.memFs.audit
      .filter((entry) => entry.op === 'writeFile' && entry.path.startsWith(OVERLAY));
    expect(writes).toHaveLength(2);
    const probeWrite = writes.find((entry) => entry.path === join(OVERLAY, 'xs/OEL272Combat.xs'));
    expect(probeWrite?.buf?.toString('utf8')).toBe(PROBE_SPEC);
    const rmsWrite = writes.find((entry) => entry.path === join(OVERLAY, 'random-map-scripts/OEL272CombatHost.rms'));
    expect(rmsWrite?.buf?.toString('utf8')).toContain('#includeXS OEL272Combat.xs');

    // Cleanup removed both staged files and the directory it created.
    expect(receipt.cleanup).toMatchObject({ ran: true, ok: true });
    expect(receipt.cleanup.removed.sort()).toEqual([
      join(OVERLAY, 'random-map-scripts/OEL272CombatHost.rms'),
      join(OVERLAY, 'xs/OEL272Combat.xs'),
    ].sort());
    expect(io.__test.memFs.files.has(join(OVERLAY, 'xs/OEL272Combat.xs'))).toBe(false);
    expect(io.__test.memFs.files.has(join(OVERLAY, 'random-map-scripts/OEL272CombatHost.rms'))).toBe(false);
    expect(io.__test.memFs.dirs.has(join(OVERLAY, 'random-map-scripts'))).toBe(false);

    // The xsdat was located, hashed and archived, and the receipt proves it.
    expect(receipt.xsdat).toMatchObject({
      checked: true,
      found: true,
      path: join(PROFILE_ROOT, 'OEL272Combat.xsdat'),
      bytes: XSDAT.length,
      sha256: sha256(XSDAT),
      canary: null,
    });
    expect(receipt.xsdat.archivedPath).toBe(join(receipt.receiptDir, 'OEL272Combat.xsdat'));
    expect(io.__test.memFs.files.get(join(receipt.receiptDir, 'OEL272Combat.xsdat'))?.buf.equals(XSDAT)).toBe(true);
    expect(receipt.probe).toMatchObject({ stem: 'OEL272Combat', sha256: sha256(Buffer.from(PROBE_SPEC)) });
    expect(receipt.timestamps.startedAt).toBe('2027-01-01T00:00:00.000Z');
    expect(receipt.timestamps.stagedAt).not.toBeNull();
    expect(receipt.timestamps.launchedAt).not.toBeNull();
    expect(receipt.timestamps.cleanedAt).not.toBeNull();
    expect(receipt.timestamps.finishedAt).not.toBeNull();

    // No write ever landed in the install tree.
    expect(io.__test.memFs.writesOutside([RECEIPTS, GAMES])).toEqual([]);
  });

  it('restores a pre-existing overlay file byte-for-byte', async () => {
    const OLD = 'pre-existing OE352Live3.xs that must survive';
    const io = gameWindowIo('OEL272Combat', XSDAT);
    io.__test.memFs.seedFile(join(OVERLAY, 'xs/OEL272Combat.xs'), OLD);
    const { receipt, exitCode } = await run(configFor('OEL272Combat', { mode: 'execute' }), io);
    expect(exitCode).toBe(0);
    expect(receipt.outcome).toBe('completed');
    expect(receipt.cleanup.restored).toEqual([join(OVERLAY, 'xs/OEL272Combat.xs')]);
    expect(receipt.cleanup.verifiedRestored).toContain(join(OVERLAY, 'xs/OEL272Combat.xs'));
    expect(io.__test.memFs.files.get(join(OVERLAY, 'xs/OEL272Combat.xs'))?.buf.toString('utf8')).toBe(OLD);
  });

  it('creates a missing overlay tree and removes every directory level it created', async () => {
    const io = gameWindowIo('OEL272Combat', XSDAT, { seedStandardWorld: false });
    io.__test.memFs.seedFile(join(INSTALL, 'AoE2DE_s.exe'), 'MZ');
    io.__test.memFs.seedFile(join(PROBES, 'OEL272Combat.xs'), PROBE_SPEC);
    io.__test.memFs.seedDir(PROFILE_ROOT);
    const { receipt, exitCode } = await run(configFor('OEL272Combat', { mode: 'execute' }), io);
    expect(exitCode).toBe(0);
    expect(receipt.outcome).toBe('completed');
    expect(receipt.cleanup.ok).toBe(true);
    expect(io.__test.memFs.dirs.has(OVERLAY)).toBe(false);
    expect(io.__test.memFs.dirs.has(join(PROFILE_ROOT, 'resources'))).toBe(false);
  });

  it('fails with a receipt but full cleanup when the launcher crashes', async () => {
    const io = makeIo({ launchError: new Error('steam binary not found') });
    const { receipt, exitCode } = await run(configFor('OEL272Combat', { mode: 'execute' }), io);
    expect(exitCode).toBe(1);
    expect(receipt.outcome).toBe('failed:run-error');
    expect(receipt.run.gameExitState).toBe('crash');
    expect(receipt.run.error).toContain('steam binary not found');
    // Invariant 2 held: cleanup ran and removed both staged files.
    expect(receipt.cleanup.ran).toBe(true);
    expect(receipt.cleanup.ok).toBe(true);
    expect(receipt.cleanup.removed).toHaveLength(2);
    expect(io.__test.memFs.files.has(join(OVERLAY, 'xs/OEL272Combat.xs'))).toBe(false);
    expect(io.__test.memFs.writesOutside([RECEIPTS, GAMES])).toEqual([]);
  });

  it('terminates the game and still cleans up on wait timeout', async () => {
    let killed = false;
    const io = makeIo({
      procs: (nowMs) => (nowMs >= T0 + 4000 && !killed ? [GAME_PROC] : []),
      onKill: () => { killed = true; },
    });
    const { receipt, exitCode } = await run(configFor('OEL272Combat', { mode: 'execute', timeoutSec: 6 }), io);
    expect(exitCode).toBe(1);
    expect(receipt.outcome).toBe('failed:game-timeout');
    expect(receipt.run.gameExitState).toBe('timeout');
    expect(receipt.run.terminatedPids).toEqual([GAME_PID]);
    expect(io.__test.kills[0]).toMatchObject({ pid: GAME_PID, signal: 'SIGTERM' });
    expect(receipt.cleanup.ran).toBe(true);
    expect(receipt.cleanup.ok).toBe(true);
    expect(io.__test.memFs.files.has(join(OVERLAY, 'xs/OEL272Combat.xs'))).toBe(false);
  });

  it('fails cleanly when a human-launched game never appears', async () => {
    const io = makeIo({ procs: () => [] });
    const { receipt, exitCode } = await run(
      configFor('OEL272Combat', { mode: 'execute', launchCmd: 'none', startTimeoutSec: 2 }), io,
    );
    expect(exitCode).toBe(1);
    expect(receipt.outcome).toBe('failed:game-start-timeout');
    expect(receipt.run.gameExitState).toBe('start-timeout');
    expect(receipt.run.launched).toBe(false);
    expect(io.__test.launches).toEqual([]);
    // Staging happened, so cleanup had to run - and did.
    expect(receipt.cleanup.ran).toBe(true);
    expect(receipt.cleanup.ok).toBe(true);
    expect(receipt.cleanup.removed).toHaveLength(2);
    expect(receipt.plan.launch.mode).toBe('wait-for-human');
  });

  it('discovers and archives real-engine profile/<stem>Host.xsdat output', async () => {
    let seeded = false;
    const io = makeIo({
      procs: (nowMs) => {
        if (nowMs >= T0 + 12000) {
          if (!seeded) {
            seeded = true;
            io.__test.memFs.seedFile(join(PROFILE_ROOT, 'profile/OEL272CombatHost.xsdat'), XSDAT);
          }
          return [];
        }
        return nowMs >= T0 + 4000 ? [GAME_PROC] : [];
      },
    });
    const { receipt, exitCode } = await run(configFor('OEL272Combat', { mode: 'execute' }), io);
    expect(exitCode).toBe(0);
    expect(receipt.outcome).toBe('completed');
    expect(receipt.xsdat).toMatchObject({
      checked: true,
      found: true,
      path: join(PROFILE_ROOT, 'profile/OEL272CombatHost.xsdat'),
      bytes: XSDAT.length,
      sha256: sha256(XSDAT),
    });
    expect(receipt.xsdat.archivedPath).toBe(join(receipt.receiptDir, 'OEL272Combat.xsdat'));
    expect(receipt.cleanup.ok).toBe(true);
  });

  it('fails closed when the game exits without producing an xsdat', async () => {
    const io = gameWindowIo('OEL272Combat', null);
    const { receipt, exitCode } = await run(configFor('OEL272Combat', { mode: 'execute' }), io);
    expect(exitCode).toBe(1);
    expect(receipt.outcome).toBe('failed:no-xsdat');
    expect(receipt.xsdat).toMatchObject({ checked: true, found: false, path: null, sha256: null });
    expect(receipt.cleanup.ok).toBe(true);
  });
});

// ---- invariant 4: deterministic receipt with parsed xsdat -------------------

describe('run_private_probe invariant 4: receipts and canary parsing', () => {
  function canaryIo(stream: Buffer): Io {
    const io = gameWindowIo('OEL349Probe', stream, { seedStandardWorld: false });
    io.__test.memFs.seedFile(join(INSTALL, 'AoE2DE_s.exe'), 'MZ');
    io.__test.memFs.seedDir(join(OVERLAY, 'xs'));
    io.__test.memFs.seedFile(
      join(PROBES, 'OEL349Probe.xs'),
      readFileSync(fileURLToPath(new URL('./OEL349Probe.xs', import.meta.url))),
    );
    return io;
  }

  it('attaches the validate_canary verdict for the OEL349Probe stem', async () => {
    const io = canaryIo(canaryStream());
    const { receipt, exitCode } = await run(configFor('OEL349Probe', { mode: 'execute' }), io);
    expect(exitCode).toBe(0);
    expect(receipt.outcome).toBe('completed');
    expect(receipt.xsdat.canary).toMatchObject({ ok: true });
    expect(receipt.xsdat.canary.summary).toMatchObject({
      bytes: EXPECTED_TOTAL_BYTES,
      frames: EXPECTED_FRAMES,
      seqRange: [0, 180],
    });
    const source = readFileSync(fileURLToPath(new URL('./OEL349Probe.xs', import.meta.url)));
    expect(receipt.probe.sha256).toBe(sha256(source));
    expect(receipt.plan.stageFiles[0].target).toBe(join(OVERLAY, 'xs/OEL349Probe.xs'));
    expect(receipt.plan.stageFiles[1].target).toBe(join(OVERLAY, 'random-map-scripts/OEL349ProbeHost.rms'));
  });

  it('fails the run when the archived canary stream is invalid but still archives it', async () => {
    const truncated = canaryStream().subarray(0, EXPECTED_TOTAL_BYTES - FRAME_BYTES);
    const io = canaryIo(truncated);
    const { receipt, exitCode } = await run(configFor('OEL349Probe', { mode: 'execute' }), io);
    expect(exitCode).toBe(1);
    expect(receipt.outcome).toBe('failed:canary-invalid');
    expect(receipt.xsdat.canary.ok).toBe(false);
    expect(receipt.xsdat.canary.errors[0]).toMatch(/expected exactly/);
    expect(io.__test.memFs.files.get(join(receipt.receiptDir, 'OEL349Probe.xsdat'))?.buf.equals(truncated)).toBe(true);
    expect(receipt.cleanup.ok).toBe(true);
  });

  it('writes a deterministic receipt with a fixed key order', async () => {
    const io = makeIo();
    const { receipt } = await run(configFor('OEL272Combat'), io);
    const parsed = JSON.parse(receiptText(io, receipt.receiptDir));
    expect(Object.keys(parsed)).toEqual([
      'tool', 'version', 'mode', 'outcome', 'exitCode', 'probe', 'safety', 'plan',
      'staged', 'run', 'cleanup', 'xsdat', 'timestamps', 'receiptWritten', 'receiptDir',
    ]);
    expect(Object.keys(parsed.safety)).toEqual([
      'singlePlayerOnly', 'installRoot', 'installRootExists', 'gameExePresent', 'gamesRoot',
      'profileId', 'profileCandidates', 'profileOverlayRoot', 'staleXsdat',
      'gameProcessCheck', 'guardRefusal',
    ]);
    expect(parsed.tool).toBe('run_private_probe');
    expect(parsed.version).toBe(1);
    expect(parsed.mode).toBe('dry-run');
    expect(parsed.safety.singlePlayerOnly).toBe(true);
    expect(parsed.receiptDir).toBe(join(RECEIPTS, 'OEL272Combat-dryrun-20270101T000000Z'));
    expect(Object.keys(parsed.timestamps)).toEqual([
      'startedAt', 'stagedAt', 'launchedAt', 'appearedAt', 'gameExitedAt', 'cleanedAt', 'finishedAt',
    ]);
    expect(receiptText(io, receipt.receiptDir).endsWith('\n')).toBe(true);
  });
});
