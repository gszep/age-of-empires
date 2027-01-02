#!/usr/bin/env node
// flywheel.mjs - Unified Differential Telemetry Flywheel Runner (#349, #427, #272, #439, #322).
//
// Compares cached (or freshly captured via --capture) real Steam AoE2:DE
// private single-player .xsdat captures against the current Open Empires Lab
// TypeScript simulation across all six native telemetry suites:
//   1. Arabia opening geometry  (OEL349ArabiaProbe    vs sim_arabia_samples.mts)
//   2. Gather & #427 subgroups  (OEL349GatherProbe    vs sim_gather_samples.mts)
//   3. Combat & #272 melee      (OEL272Combat         vs sim_combat_samples.mts)
//   4. Collision & #439 spacing (OEL439CollisionProbe vs sim_collision_samples.mts)
//   5. Inca Dark Age & #322     (OEL322IncaProbe      vs sim_inca_samples.mts)
//   6. Ranged Archer & #272     (OEL272Ranged         vs sim_ranged_samples.mts)
//
// Emits a machine-readable JSON calibration scorecard AND a human-readable
// Markdown scorecard with two-tier pass/fail gates:
//   - regression-gate:    hard CI/PR invariants (invalid stream, broken economy,
//                         broken Arabia bounds, broken #272 melee/ranged cadence,
//                         broken #322 Inca grant/stats, or gatherer stacking
//                         regression) -> exits 1 on failure.
//   - calibration-target: open DE calibration gaps (#427, #272, #439, #322
//                         spawn geometry / Llama LOS) tracked with exact target
//                         deltas; exits 1 only under --strict.
//
// Usage:
//   node tools/native-telemetry/flywheel.mjs [options]
//
// Options:
//   --cache-dir <dir>         preferred directory to search for cached .xsdat captures
//   --arabia <path>           explicit OEL349ArabiaProbe.xsdat path
//   --gather <path>           explicit OEL349GatherProbe.xsdat path
//   --combat <path>           explicit OEL272Combat.xsdat path
//   --collision <path>        explicit OEL439CollisionProbe.xsdat path
//   --inca <path>             explicit OEL322Inca.xsdat / OEL322IncaProbe.xsdat path
//   --ranged <path>           explicit OEL272Ranged.xsdat path
//   --suite <csv>             alias for --suites (repeatable)
//   --suites <csv>            subset of arabia,gather,combat,collision,inca,ranged (default: all)
//   --capture [csv|all]       capture fresh real Steam DE .xsdat sequentially via
//                             x11_menu_driver.mjs + run_private_probe.mjs before comparing
//   --profile <id>            Steam profile id for --capture (default: 76561197982128763)
//   --data <manifest|fallback> rules source for OEL sim samplers (default: auto manifest)
//   --json                    print machine-readable JSON scorecard to stdout
//   --markdown                print Markdown scorecard to stdout (default)
//   --out-json <path>         write JSON scorecard to file
//   --out-md <path>           write Markdown scorecard to file
//   --strict                  also exit 1 if any calibration-target gap remains open
//   --help                    show usage

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTIVITIES, compareGather, parseOelGatherSamples } from './compare_gather.mjs';
import { compareCombat, parseOelCombatSamples } from './compare_combat.mjs';
import { compareCollision, parseOelCollisionSamples } from './compare_collision.mjs';
import { compareInca, parseOelIncaSamples } from './compare_inca.mjs';
import { compareRanged, parseOelRangedSamples } from './compare_ranged.mjs';
import { EXPECTED_TOTAL_BYTES as ARABIA_BYTES, validateArabiaFile } from './validate_arabia.mjs';
import { EXPECTED_TOTAL_BYTES as COLLISION_BYTES, validateCollisionFile } from './validate_collision.mjs';
import { EXPECTED_TOTAL_BYTES as COMBAT_BYTES, validateCombat272File } from './validate_combat_272.mjs';
import { EXPECTED_TOTAL_BYTES as GATHER_BYTES, validateGatherFile } from './validate_gather.mjs';
import { EXPECTED_TOTAL_BYTES as INCA_BYTES, validateIncaFile } from './validate_inca.mjs';
import { EXPECTED_TOTAL_BYTES as RANGED_BYTES, validateRangedFile } from './validate_ranged.mjs';

export const FLYWHEEL_FORMAT = 'oel-telemetry-flywheel/1';
export const ALL_SUITES = ['arabia', 'gather', 'combat', 'collision', 'inca', 'ranged'];

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');

export const PROBE_SPECS = {
  arabia: {
    stem: 'OEL349ArabiaProbe',
    expectedBytes: ARABIA_BYTES,
    issue: '#349',
    hostRms: null,
    script: '',
    p1Civ: '',
  },
  gather: {
    stem: 'OEL349GatherProbe',
    expectedBytes: GATHER_BYTES,
    issue: '#427',
    hostRms: join(HERE, 'gather_fixture.rms'),
    script: '',
    p1Civ: '',
  },
  combat: {
    stem: 'OEL272Combat',
    expectedBytes: COMBAT_BYTES,
    issue: '#272',
    hostRms: join(HERE, 'combat_fixture.rms'),
    script: '',
    p1Civ: '',
  },
  collision: {
    stem: 'OEL439CollisionProbe',
    expectedBytes: COLLISION_BYTES,
    issue: '#439',
    hostRms: join(HERE, 'collision_fixture.rms'),
    script: 'collision439',
    p1Civ: '',
  },
  inca: {
    stem: 'OEL322IncaProbe',
    aliases: ['OEL322Inca'],
    expectedBytes: INCA_BYTES,
    issue: '#322',
    hostRms: join(HERE, 'inca_fixture.rms'),
    script: '',
    p1Civ: 'Inca',
  },
  ranged: {
    stem: 'OEL272Ranged',
    expectedBytes: RANGED_BYTES,
    issue: '#272',
    hostRms: join(HERE, 'ranged_fixture.rms'),
    script: '',
    p1Civ: '',
  },
};

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

/** Resolve primary repo root if running from inside `.local/worktrees/<name>`. */
function discoverPrimaryRepoRoot(repoRoot) {
  const marker = `${join('.local', 'worktrees')}`;
  const idx = repoRoot.indexOf(marker);
  if (idx > 0) return resolve(repoRoot.slice(0, idx));
  return repoRoot;
}

export function defaultCacheDirs(repoRoot = REPO_ROOT, extraDir = null) {
  const primary = discoverPrimaryRepoRoot(repoRoot);
  const dirs = [];
  const push = (d) => {
    if (!d) return;
    const abs = resolve(d);
    if (!dirs.includes(abs) && existsSync(abs)) dirs.push(abs);
  };
  push(extraDir);
  push(join(repoRoot, '.local', 'native-telemetry'));
  push(join(primary, '.local', 'native-telemetry'));
  push(join(primary, '.local', 'worktrees', 'issue-352-watch-integration', '.local', 'native-telemetry'));
  return dirs;
}

/** Find the newest exact-byte-size cached capture for a probe stem (or aliases) across searchDirs. */
export function discoverCachedCapture(stem, expectedBytes, searchDirs, aliases = null) {
  const candidates = [];
  const resolvedAliases = aliases ?? (Object.values(PROBE_SPECS).find((s) => s.stem === stem)?.aliases ?? []);
  const wantedNames = new Set();
  for (const s of [stem, ...resolvedAliases]) {
    wantedNames.add(`${s}.xsdat`);
    wantedNames.add(`${s}Host.xsdat`);
  }

  const walk = (dir, depth) => {
    if (depth > 3 || !existsSync(dir)) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile() && wantedNames.has(entry.name)) {
        try {
          const st = statSync(full);
          if (st.size === expectedBytes) {
            let receiptCleanupOk = null;
            const fileStem = entry.name.replace(/(?:Host)?\.xsdat$/, '');
            const receiptNames = [...new Set(['receipt.json', `${fileStem}.receipt.json`, `${stem}.receipt.json`])];
            for (const rName of receiptNames) {
              const receiptPath = join(dirname(full), rName);
              if (existsSync(receiptPath)) {
                try {
                  const r = JSON.parse(readFileSync(receiptPath, 'utf8'));
                  receiptCleanupOk = r.cleanup?.ok ?? null;
                  break;
                } catch { /* ignore unreadable receipt */ }
              }
            }
            candidates.push({
              path: full,
              bytes: st.size,
              mtimeMs: st.mtimeMs,
              receiptCleanupOk,
            });
          }
        } catch { /* skip unreadable */ }
      }
    }
  };

  for (const dir of searchDirs) walk(dir, 0);
  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (a.path < b.path ? -1 : 1));
  if (candidates.length === 0) return null;
  const best = candidates[0];
  return {
    path: best.path,
    bytes: best.bytes,
    sha256: sha256File(best.path),
    source: 'cached',
    receiptCleanupOk: best.receiptCleanupOk,
  };
}

function runTsxSampler(scriptName, extraArgs) {
  const scriptPath = join(HERE, scriptName);
  const res = spawnSync(
    process.platform === 'win32' ? 'npx.cmd' : 'npx',
    ['tsx', scriptPath, ...extraArgs],
    { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (res.status !== 0) {
    throw new Error(`${scriptName} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout);
}

function runHandsFreeCapture(suite, opts) {
  const spec = PROBE_SPECS[suite];
  const driverPath = join(HERE, 'x11_menu_driver.mjs');
  const receiptsDir = opts.cacheDir ?? join(REPO_ROOT, '.local', 'native-telemetry');
  mkdirSync(receiptsDir, { recursive: true });
  const args = [
    driverPath,
    spec.stem,
    '--profile', opts.profile,
    '--receipts-dir', receiptsDir,
  ];
  if (spec.hostRms && existsSync(spec.hostRms)) args.push('--host-rms', spec.hostRms);
  if (spec.script) args.push('--script', spec.script);
  if (spec.p1Civ) args.push('--p1-civ', spec.p1Civ);
  const res = spawnSync(process.execPath, args, {
    cwd: REPO_ROOT,
    env: { ...process.env, DISPLAY: process.env.DISPLAY || ':0' },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`hands-free capture for ${spec.stem} failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }
  const receipt = JSON.parse(res.stdout);
  if (receipt.cleanup?.ok !== true) {
    throw new Error(`refusing capture for ${spec.stem}: cleanup.ok !== true`);
  }
  const archived = receipt.xsdat?.archivedPath;
  if (!archived || !existsSync(archived)) {
    throw new Error(`capture for ${spec.stem} succeeded but archived .xsdat missing`);
  }
  return {
    path: archived,
    bytes: statSync(archived).size,
    sha256: sha256File(archived),
    source: 'captured',
    receiptCleanupOk: true,
  };
}

/** Build the unified two-tier gate list and summary from suite results. */
export function buildScorecard({ generatedAt, rulesOrigin, suites }) {
  const gates = [];
  const pushGate = (gate) => gates.push(gate);

  // ---- 1. Arabia opening geometry ----
  if (suites.arabia) {
    const a = suites.arabia;
    pushGate({
      id: 'arabia.native_stream_valid',
      suite: 'arabia',
      issue: '#349',
      tier: 'regression-gate',
      metric: 'DE Arabia capture valid & IN BOUNDS',
      native: a.native ? `${a.native.comparison.ticksInBounds}/${a.native.summary.frames} ticks` : 'missing',
      oel: a.oel ? `${a.oel.summary.seedsInBounds}/${a.oel.summary.totalSeeds} seeds` : 'n/a',
      delta: null,
      threshold: '10/10 DE ticks & 100% OEL seeds IN BOUNDS',
      status: !a.capture ? 'missing' : (a.native?.ok && a.native.comparison.allTicksInBounds && a.oel?.summary.allSeedsInBounds ? 'pass' : 'fail'),
    });
    if (a.native?.ok && a.oel) {
      for (const resKey of ['sheep', 'berries', 'gold', 'stone']) {
        const deRange = a.native.comparison.nearestRanges[resKey];
        const deVal = deRange ? deRange[0] : null;
        const oelVal = a.oel.summary.nearestMeans[resKey];
        const band = a.native.comparison.bounds[resKey];
        pushGate({
          id: `arabia.opening.${resKey}`,
          suite: 'arabia',
          issue: '#349',
          tier: 'regression-gate',
          metric: `Arabia nearest ${resKey} (t)`,
          native: deVal,
          oel: oelVal,
          delta: deVal !== null && oelVal !== null ? round3(deVal - oelVal) : null,
          threshold: `band [${band[0]}, ${band[1]}]`,
          status: a.native.comparison.perTick.every((t) => t.bandsOk[resKey])
            && a.oel.samples.every((s) => s.bandsOk[resKey]) ? 'pass' : 'fail',
        });
      }
    }
  }

  // ---- 2. Gather & #427 subgroup calibration ----
  if (suites.gather) {
    const g = suites.gather;
    pushGate({
      id: 'gather.native_stream_valid',
      suite: 'gather',
      issue: '#349',
      tier: 'regression-gate',
      metric: 'DE Gather capture valid (181 frames, unknown=0)',
      native: g.native?.ok ? `${g.native.summary.frames}f (unknown=${g.native.summary.villagerSeconds.unknown})` : 'missing',
      oel: g.oel ? `${g.oel.samples.length}f` : 'n/a',
      delta: null,
      threshold: 'valid 91,948 B stream, unknown=0',
      status: !g.capture ? 'missing' : (g.native?.ok && g.native.summary.villagerSeconds.unknown === 0 ? 'pass' : 'fail'),
    });
    if (g.comparison?.ok) {
      const cmp = g.comparison;
      for (const act of ACTIVITIES) {
        const entry = cmp.activities[act];
        pushGate({
          id: `gather.rate.${act}`,
          suite: 'gather',
          issue: '#349',
          tier: 'regression-gate',
          metric: `${act} income rate (/vs)`,
          native: entry.native.bankedPerVillagerSecond,
          oel: entry.oel.bankedPerVillagerSecond,
          delta: entry.metrics.bankedPerVillagerSecond.delta,
          threshold: 'within 25% + 0.05/vs',
          status: entry.metrics.bankedPerVillagerSecond.verdict === 'within-tolerance' ? 'pass' : 'fail',
        });
        pushGate({
          id: `gather.capacity.${act}`,
          suite: 'gather',
          issue: '#349',
          tier: 'regression-gate',
          metric: `${act} carry capacity`,
          native: entry.native.maxHeld,
          oel: entry.oel.maxHeld,
          delta: entry.metrics.maxHeld.delta,
          threshold: 'within 25% + 2',
          status: entry.metrics.maxHeld.verdict === 'within-tolerance' ? 'pass' : 'fail',
        });
        const actClr = entry.subgroups?.metrics?.activeClearanceMin;
        if (actClr) {
          pushGate({
            id: `gather.active_clearance.${act}`,
            suite: 'gather',
            issue: '#427',
            tier: 'calibration-target',
            metric: `${act} active-working clearance min (t)`,
            native: entry.subgroups.native?.activeWorkingClearance?.min ?? null,
            oel: entry.subgroups.oel?.activeWorkingClearance?.min ?? null,
            delta: actClr.delta,
            threshold: 'within 15% + 0.10t of DE (0.70-0.76t)',
            status: actClr.verdict === 'within-tolerance' ? 'pass'
              : actClr.verdict === 'missing-coverage' ? 'missing' : 'gap',
          });
        }
      }
      const pw = cmp.pairwiseSubgroups;
      if (pw?.native && pw?.oel) {
        pushGate({
          id: 'gather.spacing.same_node_working',
          suite: 'gather',
          issue: '#427',
          tier: 'regression-gate',
          metric: 'same-node active-working pairwise min (t)',
          native: pw.native.sameNodeWorking.min,
          oel: pw.oel.sameNodeWorking.min,
          delta: pw.metrics.sameNodeWorkingMin.delta,
          threshold: 'OEL >= 0.35t & within 25%+0.12t of DE',
          status: (pw.oel.sameNodeWorking.min ?? 0) >= 0.35 && pw.metrics.sameNodeWorkingMin.verdict === 'within-tolerance' ? 'pass' : 'fail',
        });
        pushGate({
          id: 'gather.spacing.moving_pairs',
          suite: 'gather',
          issue: '#427',
          tier: 'calibration-target',
          metric: 'moving gatherer pairwise min (t)',
          native: pw.native.moving.min,
          oel: pw.oel.moving.min,
          delta: pw.metrics.movingMin.delta,
          threshold: 'OEL >= 0.28t (within 25%+0.10t of DE)',
          status: pw.metrics.movingMin.verdict === 'within-tolerance' ? 'pass' : 'gap',
        });
      }
    }
  }

  // ---- 3. Combat & #272 cadence ----
  if (suites.combat) {
    const c = suites.combat;
    pushGate({
      id: 'combat.native_stream_valid',
      suite: 'combat',
      issue: '#272',
      tier: 'regression-gate',
      metric: 'DE Combat-272 capture valid (121 frames)',
      native: c.native?.ok ? `${c.native.summary.frames}f (kills=+${c.native.summary.p1Kills.delta})` : 'missing',
      oel: c.oel ? `${c.oel.samples.length}f (kills=+${c.comparison?.oel.p1Kills.delta ?? 0})` : 'n/a',
      delta: null,
      threshold: 'valid 9,680 B stream',
      status: !c.capture ? 'missing' : (c.native?.ok ? 'pass' : 'fail'),
    });
    if (c.comparison?.ok) {
      const cmp = c.comparison;
      const rosterOk = cmp.actors.every((a) => a.roleMatch && a.objectIdMatch && a.metrics.startingHp.verdict === 'within-tolerance');
      pushGate({
        id: 'combat.roster_hp_parity',
        suite: 'combat',
        issue: '#272',
        tier: 'regression-gate',
        metric: 'Militia DAT id & starting HP parity',
        native: cmp.actors.map((a) => `${a.native.objectIds[0]}@${a.native.startingHp}HP`).join(', '),
        oel: cmp.actors.map((a) => `${a.oel.objectIds[0]}@${a.oel.startingHp}HP`).join(', '),
        delta: 0,
        threshold: 'exact role, DAT objectId & HP match',
        status: rosterOk ? 'pass' : 'fail',
      });
      if (cmp.cadenceAudit) {
        const checks = cmp.cadenceAudit.checks;
        const cadenceOk = checks.militiaKillsDeterministically
          && checks.infantryAlternationOk
          && checks.warshipRecoilAlternationOk
          && checks.cannonGalleonAlternationOk;
        pushGate({
          id: 'combat.oel_alternate_recoil_cadence',
          suite: 'combat',
          issue: '#272',
          tier: 'regression-gate',
          metric: 'OEL alternate-attack & naval-recoil cadence invariants',
          native: cmp.cadenceAudit.nativeAlternateAttackParity,
          oel: `militiaTTK=${cmp.cadenceAudit.militiaDuel.timeToKillSeconds}s infAlt=${cmp.cadenceAudit.alternateInfantry.alternationObserved} shipAlt=${cmp.cadenceAudit.warshipRecoil.alternationObserved}`,
          delta: null,
          threshold: 'all 4 OEL #272 cadence checks true',
          status: cadenceOk ? 'pass' : 'fail',
        });
      }
      const ncc = cmp.native.combatCadence;
      const occ = cmp.oel.combatCadence;
      const activeCombatPass = cmp.engagementCoverage === 'active-combat'
        && cmp.native.p1Kills.delta >= 2
        && cmp.combat.killsDelta.verdict === 'within-tolerance'
        && cmp.combat.strikeDamage?.verdict === 'within-tolerance'
        && cmp.combat.strikeIntervalSeconds?.verdict === 'within-tolerance'
        && cmp.combat.ttkSeconds?.verdict === 'within-tolerance';
      pushGate({
        id: 'combat.active_engagement_coverage',
        suite: 'combat',
        issue: '#272',
        tier: 'calibration-target',
        metric: 'DE active combat engagement, kills, cadence & TTK',
        native: cmp.engagementCoverage === 'active-combat'
          ? `active-combat (kills=+${cmp.native.p1Kills.delta}, -${ncc?.medianStrikeDamage ?? '?'}HP@${ncc?.singleAttackerIntervalSeconds ?? '?'}s, TTK=${ncc?.implied1v1TtkSeconds ?? '?'}s)`
          : `${cmp.engagementCoverage} (kills=+${cmp.native.p1Kills.delta})`,
        oel: `kills=+${cmp.oel.p1Kills.delta}, -${occ?.medianStrikeDamage ?? '?'}HP@${occ?.singleAttackerIntervalSeconds ?? '?'}s, TTK=${occ?.ttkSeconds ?? '?'}s`,
        delta: cmp.combat.killsDelta.delta,
        threshold: 'active combat >=2 kills, -4HP/hit, ~2.0s cadence & TTK within tolerance',
        status: activeCombatPass ? 'pass' : 'gap',
      });
      if (cmp.engagementCoverage === 'active-combat') {
        pushGate({
          id: 'combat.strike_damage_hp',
          suite: 'combat',
          issue: '#272',
          tier: 'regression-gate',
          metric: 'Militia per-strike HP delta (HP/hit)',
          native: ncc?.medianStrikeDamage ?? null,
          oel: occ?.medianStrikeDamage ?? null,
          delta: cmp.combat.strikeDamage.delta,
          threshold: 'within 5% + 0.5 HP (40->36->...->0)',
          status: cmp.combat.strikeDamage.verdict === 'within-tolerance' ? 'pass' : 'fail',
        });
        pushGate({
          id: 'combat.strike_interval_seconds',
          suite: 'combat',
          issue: '#272',
          tier: 'regression-gate',
          metric: 'Militia single-attacker strike interval (s)',
          native: ncc?.singleAttackerIntervalSeconds ?? null,
          oel: occ?.singleAttackerIntervalSeconds ?? null,
          delta: cmp.combat.strikeIntervalSeconds.delta,
          threshold: 'within 15% + 0.35s (~2.0s)',
          status: cmp.combat.strikeIntervalSeconds.verdict === 'within-tolerance' ? 'pass' : 'fail',
        });
        pushGate({
          id: 'combat.militia_ttk_seconds',
          suite: 'combat',
          issue: '#272',
          tier: 'regression-gate',
          metric: 'Militia 1v1 TTK (s)',
          native: ncc?.implied1v1TtkSeconds ?? null,
          oel: occ?.ttkSeconds ?? null,
          delta: cmp.combat.ttkSeconds.delta,
          threshold: 'within 20% + 2.5s (~18.4s)',
          status: cmp.combat.ttkSeconds.verdict === 'within-tolerance' ? 'pass' : 'fail',
        });
      }
    }
  }

  // ---- 4. Collision & #439 unit/builder/Gaia separation ----
  if (suites.collision) {
    const k = suites.collision;
    pushGate({
      id: 'collision.native_stream_valid',
      suite: 'collision',
      issue: '#439',
      tier: 'regression-gate',
      metric: 'DE Collision-439 capture valid (121 frames)',
      native: k.native?.ok ? `${k.native.summary.frames}f (builders=${k.native.summary.foundation.maxConcurrentBuilders}, gatherers=${k.native.summary.gathering.maxConcurrentSameNodeGatherers})` : 'missing',
      oel: k.oel ? `${k.oel.samples.length}f` : 'n/a',
      delta: null,
      threshold: 'valid 70,180 B stream',
      status: !k.capture ? 'missing' : (k.native?.ok ? 'pass' : 'fail'),
    });
    if (k.comparison?.ok) {
      const m = k.comparison.metrics;
      const pushCol = (id, metric, entry, tier = 'calibration-target', threshold = 'within 25% + 0.10t of DE') => {
        pushGate({
          id,
          suite: 'collision',
          issue: '#439',
          tier,
          metric,
          native: entry.native,
          oel: entry.oel,
          delta: entry.delta,
          threshold,
          status: entry.verdict === 'within-tolerance' ? 'pass'
            : entry.verdict === 'missing-coverage' ? 'missing'
              : (tier === 'regression-gate' ? 'fail' : 'gap'),
        });
      };
      pushCol('collision.builders_same_foundation_stationary', '(a) co-builders same foundation stationary min (t)', m.buildersSameFoundationStationaryMin, 'calibration-target');
      pushCol('collision.mover_vs_stationary_villager', '(b1) mover vs stationary villager close min (t)', m.moverVsStationaryVillagerCloseMin, 'calibration-target');
      pushCol('collision.mover_vs_sheep', '(b2) mover vs sheep/Gaia close min (t)', m.moverVsSheepCloseMin, 'calibration-target', 'within 25% + 0.12t of DE');
      pushCol('collision.same_resource_pile_stationary', '(c) co-gatherers same resource pile stationary min (t)', m.sameResourcePileStationaryMin, 'regression-gate', 'within 25% + 0.10t of DE');
    }
  }

  // ---- 5. Inca Dark Age opening & #322 ----
  if (suites.inca) {
    const inc = suites.inca;
    if (inc.comparison?.ok && Array.isArray(inc.comparison.gates)) {
      for (const gate of inc.comparison.gates) {
        pushGate(gate);
      }
    } else {
      pushGate({
        id: 'inca.native_stream_valid',
        suite: 'inca',
        issue: '#349',
        tier: 'regression-gate',
        metric: 'DE Inca capture valid (31 frames, P1=Inca 21)',
        native: inc.native?.ok
          ? `${inc.native.summary.frames}f (civ=${inc.native.summary.civilization.p1Civ})`
          : (!inc.capture ? 'missing' : 'invalid'),
        oel: inc.oel ? `${inc.oel.samples.length}f` : 'n/a',
        delta: null,
        threshold: 'valid 8,308 B stream, p1Civ === 21',
        status: !inc.capture ? 'missing' : 'fail',
      });
    }
  }

  // ---- 6. Ranged Archer & #272 projectile cadence ----
  if (suites.ranged) {
    const r = suites.ranged;
    pushGate({
      id: 'ranged.native_stream_valid',
      suite: 'ranged',
      issue: '#272',
      tier: 'regression-gate',
      metric: 'DE Ranged-272 capture valid (61 frames)',
      native: r.native?.ok
        ? `${r.native.summary.frames}f (kills=+${r.native.summary.p1Kills.delta}, lost=${r.native.summary.p1AliveArchers.casualties})`
        : (!r.capture ? 'missing' : 'invalid'),
      oel: r.oel
        ? `${r.oel.samples.length}f (kills=+${r.comparison?.oel.p1Kills.delta ?? 0}, lost=${r.comparison?.oel.p1AliveArchers.casualties ?? 0})`
        : 'n/a',
      delta: null,
      threshold: 'valid 10,004 B stream',
      status: !r.capture ? 'missing' : (r.native?.ok ? 'pass' : 'fail'),
    });
    if (r.comparison?.ok && Array.isArray(r.comparison.gates)) {
      for (const gate of r.comparison.gates) {
        pushGate(gate);
      }
    }
  }

  const regressionGates = gates.filter((g) => g.tier === 'regression-gate');
  const calibrationGates = gates.filter((g) => g.tier === 'calibration-target');
  const regressionFailed = regressionGates.filter((g) => g.status === 'fail').length;
  const regressionPassed = regressionGates.filter((g) => g.status === 'pass').length;
  const calibrationAligned = calibrationGates.filter((g) => g.status === 'pass').length;
  const calibrationGaps = calibrationGates.filter((g) => g.status === 'gap').length;
  const missingCaptures = gates.filter((g) => g.status === 'missing').length;

  return {
    format: FLYWHEEL_FORMAT,
    generatedAt,
    rulesOrigin,
    summary: {
      regressionPassed,
      regressionFailed,
      calibrationAligned,
      calibrationGaps,
      missingCaptures,
      regressionGateOk: regressionFailed === 0,
      allCalibrationAligned: regressionFailed === 0 && calibrationGaps === 0 && missingCaptures === 0,
    },
    gates,
    suites,
  };
}

/** Render a human-readable Markdown calibration scorecard from buildScorecard() output. */
export function formatMarkdownScorecard(scorecard) {
  const s = scorecard.summary;
  const lines = [
    '# Steam AoE2:DE vs OEL Telemetry Flywheel Scorecard',
    '',
    `- **Generated:** ${scorecard.generatedAt}`,
    `- **OEL Rules:** \`${scorecard.rulesOrigin}\``,
    `- **Regression Gates:** **${s.regressionPassed}** passed, **${s.regressionFailed}** failed (${s.regressionGateOk ? 'PASS' : 'FAIL'})`,
    `- **Calibration Targets:** **${s.calibrationAligned}** aligned, **${s.calibrationGaps}** open gaps, **${s.missingCaptures}** missing coverage`,
    '',
    '## Capture Provenance',
    '',
    '| Suite | Probe | Source | Bytes | SHA-256 (prefix) | Cleanup OK |',
    '|---|---|---|---:|---|---|',
  ];
  for (const name of ALL_SUITES) {
    const entry = scorecard.suites[name];
    if (!entry) continue;
    const cap = entry.capture;
    if (!cap) {
      lines.push(`| ${name} | \`${PROBE_SPECS[name].stem}\` | missing | - | - | - |`);
    } else {
      lines.push(`| ${name} | \`${PROBE_SPECS[name].stem}\` | ${cap.source} | ${cap.bytes} | \`${cap.sha256.slice(0, 12)}\` | ${cap.receiptCleanupOk ?? 'n/a'} |`);
    }
  }

  lines.push('', '## Gate & Calibration Scorecard', '');
  lines.push('| Status | Tier | Issue | Metric | Native DE | OEL Sim | Delta (DE-OEL) | Threshold |');
  lines.push('|---|---|---|---|---:|---:|---:|---|');
  const badge = (st) => ({ pass: 'PASS', gap: 'GAP', fail: 'FAIL', missing: 'MISSING' }[st] ?? st);
  const cell = (v) => (v === null || v === undefined ? '-' : String(v));
  for (const g of scorecard.gates) {
    lines.push(
      `| **${badge(g.status)}** | \`${g.tier}\` | ${g.issue} | ${g.metric} | ${cell(g.native)} | ${cell(g.oel)} | ${cell(g.delta)} | ${g.threshold} |`,
    );
  }

  // Per-suite Wave 2 deep-dive tables when data is present
  const gatherCmp = scorecard.suites.gather?.comparison;
  if (gatherCmp?.ok) {
    lines.push('', '## #427 Gather Per-Node Subgroup Calibration (Active Working vs Moving)', '');
    lines.push('| Resource | DE Active Clr min/p50/mean (t) | OEL Active Clr min/p50/mean (t) | DE Same-Node min/p50 (t) | OEL Same-Node min/p50 (t) | Clr Delta |');
    lines.push('|---|---|---|---|---|---:|');
    for (const act of ACTIVITIES) {
      const sub = gatherCmp.activities[act].subgroups;
      const na = sub.native?.activeWorkingClearance;
      const oa = sub.oel?.activeWorkingClearance;
      const ns = sub.native?.sameNodeWorkingSpacing;
      const os = sub.oel?.sameNodeWorkingSpacing;
      const fmt3 = (d) => (d && d.count > 0 ? `${d.min}/${d.p50}/${d.mean} (n=${d.count})` : 'n=0');
      const fmt2 = (d) => (d && d.count > 0 ? `${d.min}/${d.p50} (n=${d.count})` : 'n=0');
      lines.push(`| ${act} | ${fmt3(na)} | ${fmt3(oa)} | ${fmt2(ns)} | ${fmt2(os)} | ${cell(sub.metrics.activeClearanceMin.delta)} |`);
    }
    const pw = gatherCmp.pairwiseSubgroups;
    if (pw?.native && pw?.oel) {
      lines.push('');
      lines.push(`- **Moving pairs:** DE min \`${pw.native.moving.min}t\` (\`<0.28t\`: ${pw.native.moving.under028Count}) vs OEL min \`${pw.oel.moving.min}t\` (\`<0.28t\`: ${pw.oel.moving.under028Count})`);
      lines.push(`- **Same-node stationary working:** DE min \`${pw.native.sameNodeWorking.min}t\` (p50 \`${pw.native.sameNodeWorking.p50}t\`) vs OEL min \`${pw.oel.sameNodeWorking.min}t\` (p50 \`${pw.oel.sameNodeWorking.p50}t\`)`);
      lines.push(`- **Different-node stationary working:** DE min \`${pw.native.differentNodeWorking.min}t\` vs OEL min \`${pw.oel.differentNodeWorking.min}t\``);
    }
  }

  const combatCmp = scorecard.suites.combat?.comparison;
  if (combatCmp?.ok && combatCmp.engagementCoverage === 'active-combat') {
    const ncc = combatCmp.native.combatCadence;
    const occ = combatCmp.oel.combatCadence;
    lines.push('', '## #272 Live Active Combat Calibration (Steam DE vs OEL)', '');
    lines.push('| Metric | Real Steam AoE2:DE | Current OEL Sim | Delta (DE-OEL) | Verdict |');
    lines.push('|---|---:|---:|---:|---|');
    lines.push(`| P1 Kills (timestamps) | +${combatCmp.native.p1Kills.delta} ([${combatCmp.native.p1Kills.killEventSeconds.join(',')}]) | +${combatCmp.oel.p1Kills.delta} ([${combatCmp.oel.p1Kills.killEventSeconds.join(',')}]) | ${cell(combatCmp.combat.killsDelta.delta)} | ${combatCmp.combat.killsDelta.verdict} |`);
    lines.push(`| First Kill Second (s) | ${cell(ncc?.firstKillSecond)} | ${cell(occ?.firstKillSecond)} | ${cell(combatCmp.combat.firstKillSecond.delta)} | ${combatCmp.combat.firstKillSecond.verdict} |`);
    lines.push(`| Per-Strike HP Delta (HP) | ${cell(ncc?.medianStrikeDamage)} (n=${ncc?.totalStrikes ?? 0}, consistent=${ncc?.allDeltasConsistent ?? false}) | ${cell(occ?.medianStrikeDamage)} | ${cell(combatCmp.combat.strikeDamage.delta)} | ${combatCmp.combat.strikeDamage.verdict} |`);
    lines.push(`| Single-Attacker Strike Interval (s) | ${cell(ncc?.singleAttackerIntervalSeconds)} (n=${ncc?.singleAttackerIntervalSamples ?? 0}, slots=[${(ncc?.singleAttackerSourceSlots ?? []).join(',')}]) | ${cell(occ?.singleAttackerIntervalSeconds)} | ${cell(combatCmp.combat.strikeIntervalSeconds.delta)} | ${combatCmp.combat.strikeIntervalSeconds.verdict} |`);
    lines.push(`| 1v1 Militia TTK (s) | ${cell(ncc?.implied1v1TtkSeconds)} (median kill ${cell(ncc?.medianKillSecond)}s) | ${cell(occ?.ttkSeconds)} | ${cell(combatCmp.combat.ttkSeconds.delta)} | ${combatCmp.combat.ttkSeconds.verdict} |`);
    for (const a of combatCmp.actors) {
      const nPath = a.native.hpSequence?.length ? a.native.hpSequence.join(' -> ') : 'n/a';
      const oPath = a.oel.hpSequence?.length ? a.oel.hpSequence.join(' -> ') : 'n/a';
      lines.push(`- **Slot ${a.slot} (${a.native.role}, obj=${a.native.objectIds.join(',')}):** DE HP \`${nPath}\` (live=${a.native.liveFrames}f${a.native.deathSecond !== null ? `, dead@${a.native.deathSecond}s` : ''}) vs OEL HP \`${oPath}\` (live=${a.oel.liveFrames}f${a.oel.deathSecond !== null ? `, dead@${a.oel.deathSecond}s` : ''})`);
    }
  }

  const colCmp = scorecard.suites.collision?.comparison;
  if (colCmp?.ok) {
    const nr = colCmp.native.regimes;
    const or = colCmp.oel.regimes;
    const fmt = (d) => (d && d.count > 0 ? `min=${d.min}t p05=${d.p05}t p50=${d.p50}t (n=${d.count}, <0.28:${d.under028Count})` : 'n=0');
    lines.push('', '## #439 Unit / Builder / Gaia Separation Measurements', '');
    lines.push('| Regime | Real Steam AoE2:DE | Current OEL Sim | Min Delta (DE-OEL) |');
    lines.push('|---|---|---|---:|');
    lines.push(`| (a) Co-builders same foundation (stationary) | ${fmt(nr.buildersSameFoundationStationary)} | ${fmt(or.buildersSameFoundationStationary)} | ${cell(colCmp.metrics.buildersSameFoundationStationaryMin.delta)} |`);
    lines.push(`| (a) Co-builders same foundation (all) | ${fmt(nr.buildersSameFoundationAll)} | ${fmt(or.buildersSameFoundationAll)} | ${cell(colCmp.metrics.buildersSameFoundationAllMin.delta)} |`);
    lines.push(`| (b1) Mover vs stationary villager (<=2t) | ${fmt(nr.moverVsStationaryVillagerClose)} | ${fmt(or.moverVsStationaryVillagerClose)} | ${cell(colCmp.metrics.moverVsStationaryVillagerCloseMin.delta)} |`);
    lines.push(`| (b2) Mover vs sheep/Gaia (<=2t) | ${fmt(nr.moverVsSheepClose)} | ${fmt(or.moverVsSheepClose)} | ${cell(colCmp.metrics.moverVsSheepCloseMin.delta)} |`);
    lines.push(`| (c) Co-gatherers same pile (stationary) | ${fmt(nr.sameResourcePileStationary)} | ${fmt(or.sameResourcePileStationary)} | ${cell(colCmp.metrics.sameResourcePileStationaryMin.delta)} |`);
  }

  const incaCmp = scorecard.suites.inca?.comparison;
  if (incaCmp?.ok) {
    const ni = incaCmp.native;
    const oi = incaCmp.oel;
    lines.push('', '## #322 Dark Age Inca Opening Calibration (Steam DE vs OEL)', '');
    lines.push('| Metric | Real Steam AoE2:DE | Current OEL Sim | Delta (DE-OEL) |');
    lines.push('|---|---|---|---|');
    lines.push(`| Starting Resources (F/W/G/S) | ${ni.initialResources.food}/${ni.initialResources.wood}/${ni.initialResources.gold}/${ni.initialResources.stone} | ${oi.initialResources.food}/${oi.initialResources.wood}/${oi.initialResources.gold}/${oi.initialResources.stone} | 0 |`);
    lines.push(`| Population & Support | ${ni.population.initialCurrent}/${ni.population.initialPopCap} (headroom=${ni.population.initialHeadroom}, TC+${ni.population.tcPopSupport}, House+${ni.population.housePopSupport}, Settlement+${ni.population.settlementPopSupport}) | ${oi.population.initialCurrent}/${oi.population.initialPopCap} (headroom=${oi.population.initialHeadroom}, TC+${oi.population.tcPopSupport}, House+${oi.population.housePopSupport}, Settlement+${oi.population.settlementPopSupport}) | 0 |`);
    lines.push(`| Andean Town Center | obj=${ni.tc.objectId} @ ${ni.tc.hp} HP | obj=${oi.tc.objectId} @ ${oi.tc.hp} HP | ${cell(incaCmp.metrics.tc.hp.delta)} |`);
    lines.push(`| Starting Villagers (mean TC dist) | ${ni.villagers.initialCount} vils (${ni.villagers.meanDistFromTc}t) | ${oi.villagers.initialCount} vils (${oi.villagers.meanDistFromTc}t) | ${cell(incaCmp.metrics.villagers.meanDistFromTc.delta)}t |`);
    lines.push(`| Starting Llama (#322) | ${ni.llama.maxCount}x obj=${ni.llama.objectId} P${ni.llama.owner}, dist=${ni.llama.distFromTc}t@${ni.llama.angleDeg}deg, ${ni.llama.hp}HP, spd=${ni.llama.speed}, los=${ni.llama.los} | ${oi.llama.maxCount}x obj=${oi.llama.objectId} P${oi.llama.owner}, dist=${oi.llama.distFromTc}t@${oi.llama.angleDeg}deg, ${oi.llama.hp}HP, spd=${oi.llama.speed}, los=${oi.llama.los} | dist=${cell(incaCmp.metrics.llama.distFromTc.delta)}t, los=${cell(incaCmp.metrics.llama.los.delta)} |`);
    lines.push(`| Starting Champi Scout | obj=${ni.scout.objectId} (c${ni.scout.unitClass}), dist=${ni.scout.distFromTc}t, ${ni.scout.hp}HP, ${ni.scout.meleeAttack}atk, ${ni.scout.meleeArmor}/${ni.scout.pierceArmor}arm, spd=${ni.scout.speed}, los=${ni.scout.los}, rld=${ni.scout.reloadTime}s | obj=${oi.scout.objectId} (c${oi.scout.unitClass}), dist=${oi.scout.distFromTc}t, ${oi.scout.hp}HP, ${oi.scout.meleeAttack}atk, ${oi.scout.meleeArmor}/${oi.scout.pierceArmor}arm, spd=${oi.scout.speed}, los=${oi.scout.los}, rld=${oi.scout.reloadTime}s | dist=${cell(incaCmp.metrics.scout.distFromTc.delta)}t |`);
    if (Array.isArray(oi.seedPanel) && oi.seedPanel.length > 0) {
      const variants = [...new Set(oi.seedPanel.map((p) => p.llamaObjectId).filter((v) => v !== null))];
      lines.push(`- **OEL Seed Panel (n=${oi.seedPanel.length}):** Llama variants observed \`[${variants.join(', ')}]\`, distances \`[${oi.seedPanel.map((p) => `${p.llamaDistFromTc}t`).join(', ')}]\``);
    }
  }

  const rangedCmp = scorecard.suites.ranged?.comparison;
  if (rangedCmp?.ok && rangedCmp.engagementCoverage === 'active-ranged-combat') {
    const nrc = rangedCmp.native.rangedCadence;
    const orc = rangedCmp.oel.rangedCadence;
    lines.push('', '## #272 Live Ranged Archer Calibration (Steam DE vs OEL)', '');
    lines.push('| Metric | Real Steam AoE2:DE | Current OEL Sim | Delta (DE-OEL) | Verdict |');
    lines.push('|---|---:|---:|---:|---|');
    lines.push(`| P1 Kills (timestamps) | +${rangedCmp.native.p1Kills.delta} ([${rangedCmp.native.p1Kills.killEventSeconds.join(',')}]) | +${rangedCmp.oel.p1Kills.delta} ([${rangedCmp.oel.p1Kills.killEventSeconds.join(',')}]) | ${cell(rangedCmp.ranged.killsDelta.delta)} | ${rangedCmp.ranged.killsDelta.verdict} |`);
    lines.push(`| P1 Casualties (deaths) | ${rangedCmp.native.p1AliveArchers.casualties} ([${rangedCmp.native.p1AliveArchers.deathEventSeconds.join(',')}]) | ${rangedCmp.oel.p1AliveArchers.casualties} ([${rangedCmp.oel.p1AliveArchers.deathEventSeconds.join(',')}]) | ${round3(rangedCmp.native.p1AliveArchers.casualties - rangedCmp.oel.p1AliveArchers.casualties)} | info |`);
    lines.push(`| Per-Arrow HP Damage (HP) | ${cell(nrc?.perArrowDamage)} (hits=${nrc?.totalHitEvents ?? 0}) | ${cell(orc?.perArrowDamage)} | ${cell(rangedCmp.ranged.perArrowDamage.delta)} | ${rangedCmp.ranged.perArrowDamage.verdict} |`);
    lines.push(`| Single-Attacker Reload Interval (s) | ${cell(nrc?.singleAttackerIntervalSeconds)} (n=${nrc?.singleAttackerIntervalSamples ?? 0}, slots=[${(nrc?.singleAttackerSourceSlots ?? []).join(',')}]) | ${cell(orc?.singleAttackerIntervalSeconds)} | ${cell(rangedCmp.ranged.firingIntervalSeconds.delta)} | ${rangedCmp.ranged.firingIntervalSeconds.verdict} |`);
    lines.push(`| Effective Hit Interval (s) | ${cell(nrc?.effectiveHitIntervalSeconds)} (misses=${nrc?.missGapCount ?? 0}, hitRate~${cell(nrc?.empiricalHitRateEstimate)}) | ${cell(orc?.effectiveHitIntervalSeconds)} (hitRate~${cell(orc?.empiricalHitRateEstimate)}) | ${cell(rangedCmp.ranged.effectiveHitIntervalSeconds.delta)} | ${rangedCmp.ranged.effectiveHitIntervalSeconds.verdict} |`);
    lines.push(`| First-Hit Latency (s) | ${cell(nrc?.firstHitLatencySeconds)} (1st=${cell(nrc?.firstHitSecond)}s) | ${cell(orc?.firstHitLatencySeconds)} | ${cell(rangedCmp.ranged.firstHitLatencySeconds.delta)} | ${rangedCmp.ranged.firstHitLatencySeconds.verdict} |`);
    lines.push(`| Archer 1v1 TTK (s) | ${cell(nrc?.implied1v1EffectiveTtkSeconds)} (min=${cell(nrc?.implied1v1MinTtkSeconds)}s) | ${cell(orc?.ttkSeconds)} | ${cell(rangedCmp.ranged.ttkSeconds.delta)} | ${rangedCmp.ranged.ttkSeconds.verdict} |`);
    lines.push(`| Sealed Corridor Max Displacement (t) | ${cell(nrc?.maxArcherDisplacementTiles)} | ${cell(orc?.maxArcherDisplacementTiles)} | ${cell(rangedCmp.ranged.maxDisplacementTiles.delta)} | ${rangedCmp.ranged.maxDisplacementTiles.verdict} |`);
    for (const a of rangedCmp.actors) {
      const nPath = a.native.hpSequence?.length ? a.native.hpSequence.join(' -> ') : 'n/a';
      const oPath = a.oel.hpSequence?.length ? a.oel.hpSequence.join(' -> ') : 'n/a';
      lines.push(`- **Slot ${a.slot} (obj=${a.native.objectIds.join(',')}):** DE HP \`${nPath}\` (live=${a.native.liveFrames}f${a.native.deathSecond !== null ? `, dead@${a.native.deathSecond}s` : ''}, disp=${a.native.maxDisplacementTiles}t) vs OEL HP \`${oPath}\` (live=${a.oel.liveFrames}f${a.oel.deathSecond !== null ? `, dead@${a.oel.deathSecond}s` : ''}, disp=${a.oel.maxDisplacementTiles}t)`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function parseFlywheelArgs(argv) {
  const opts = {
    cacheDir: null,
    explicit: { arabia: null, gather: null, combat: null, collision: null, inca: null, ranged: null },
    suites: [...ALL_SUITES],
    captureSuites: [],
    profile: '76561197982128763',
    data: null,
    json: false,
    markdown: false,
    outJson: null,
    outMd: null,
    strict: false,
    help: false,
  };
  let explicitSuitesSet = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--markdown') { opts.markdown = true; continue; }
    if (a === '--strict' || a === '--fail-on-gap') { opts.strict = true; continue; }
    if (a === '--capture') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--') || next === 'all') {
        opts.captureSuites = [...ALL_SUITES];
        if (next === 'all') i += 1;
      } else {
        const requested = next.split(',').map((s) => s.trim()).filter(Boolean);
        const unknown = requested.filter((s) => !ALL_SUITES.includes(s));
        if (unknown.length > 0) {
          throw new Error(`Unknown capture suite(s): ${unknown.join(', ')} (expected subset of ${ALL_SUITES.join(',')})`);
        }
        opts.captureSuites = requested;
        i += 1;
      }
      continue;
    }
    const val = argv[i + 1];
    if (a === '--cache-dir') { opts.cacheDir = val; i += 1; }
    else if (a === '--arabia') { opts.explicit.arabia = val; i += 1; }
    else if (a === '--gather') { opts.explicit.gather = val; i += 1; }
    else if (a === '--combat') { opts.explicit.combat = val; i += 1; }
    else if (a === '--collision') { opts.explicit.collision = val; i += 1; }
    else if (a === '--inca') { opts.explicit.inca = val; i += 1; }
    else if (a === '--ranged') { opts.explicit.ranged = val; i += 1; }
    else if (a === '--profile') { opts.profile = val; i += 1; }
    else if (a === '--data') { opts.data = val; i += 1; }
    else if (a === '--out-json') { opts.outJson = val; i += 1; }
    else if (a === '--out-md') { opts.outMd = val; i += 1; }
    else if (a === '--suites' || a === '--suite') {
      if (!val || val.startsWith('--')) throw new Error(`Missing value for ${a}`);
      const requested = val.split(',').map((s) => s.trim()).filter(Boolean);
      const expanded = requested.includes('all') ? [...ALL_SUITES] : requested;
      const unknown = expanded.filter((s) => !ALL_SUITES.includes(s));
      if (unknown.length > 0) {
        throw new Error(`Unknown suite(s): ${unknown.join(', ')} (expected subset of ${ALL_SUITES.join(',')})`);
      }
      if (!explicitSuitesSet) {
        opts.suites = [...new Set(expanded)];
        explicitSuitesSet = true;
      } else {
        for (const s of expanded) {
          if (!opts.suites.includes(s)) opts.suites.push(s);
        }
      }
      i += 1;
    } else {
      throw new Error(`Unknown flag: ${a}`);
    }
  }
  return opts;
}

export function runFlywheel(opts) {
  const searchDirs = defaultCacheDirs(REPO_ROOT, opts.cacheDir);
  const dataArgs = opts.data ? ['--data', opts.data] : [];
  const suites = {};
  let detectedRulesOrigin = opts.data === 'fallback' ? 'fallback' : 'unknown';

  const resolveCapture = (suite) => {
    const spec = PROBE_SPECS[suite];
    if (opts.captureSuites.includes(suite)) {
      return runHandsFreeCapture(suite, opts);
    }
    if (opts.explicit[suite]) {
      const p = resolve(opts.explicit[suite]);
      if (!existsSync(p)) throw new Error(`Explicit ${suite} capture not found: ${p}`);
      return {
        path: p,
        bytes: statSync(p).size,
        sha256: sha256File(p),
        source: 'explicit',
        receiptCleanupOk: null,
      };
    }
    return discoverCachedCapture(spec.stem, spec.expectedBytes, searchDirs, spec.aliases ?? []);
  };

  for (const suite of opts.suites) {
    const capture = resolveCapture(suite);
    if (suite === 'arabia') {
      const native = capture ? validateArabiaFile(capture.path) : null;
      const oel = runTsxSampler('sim_arabia_samples.mts', dataArgs);
      detectedRulesOrigin = oel.rulesOrigin;
      suites.arabia = { capture, native, oel };
    } else if (suite === 'gather') {
      const native = capture ? validateGatherFile(capture.path) : null;
      const oelRaw = runTsxSampler('sim_gather_samples.mts', dataArgs);
      detectedRulesOrigin = oelRaw.rulesOrigin;
      const oelParsed = parseOelGatherSamples(oelRaw);
      const comparison = native?.ok && oelParsed.ok ? compareGather(native.summary, oelParsed.samples) : null;
      suites.gather = { capture, native, oel: oelRaw, comparison };
    } else if (suite === 'combat') {
      const native = capture ? validateCombat272File(capture.path) : null;
      const roles = native?.ok
        ? native.summary.actors.map((a) => (a.role === 'warship' ? 'warship' : 'infantry')).join(',')
        : 'infantry,infantry';
      const oelRaw = runTsxSampler('sim_combat_samples.mts', ['--roles', roles, '--mode', 'engage', ...dataArgs]);
      detectedRulesOrigin = oelRaw.rulesOrigin;
      const oelParsed = parseOelCombatSamples(oelRaw);
      const comparison = native?.ok && oelParsed.ok ? compareCombat(native.summary, oelParsed.samples) : null;
      suites.combat = { capture, native, oel: oelRaw, comparison };
    } else if (suite === 'collision') {
      const native = capture ? validateCollisionFile(capture.path) : null;
      const oelRaw = runTsxSampler('sim_collision_samples.mts', dataArgs);
      detectedRulesOrigin = oelRaw.rulesOrigin;
      const oelParsed = parseOelCollisionSamples(oelRaw);
      const comparison = native?.ok && oelParsed.ok ? compareCollision(native.summary, oelParsed.samples) : null;
      suites.collision = { capture, native, oel: oelRaw, comparison };
    } else if (suite === 'inca') {
      const native = capture ? validateIncaFile(capture.path) : null;
      const oelRaw = runTsxSampler('sim_inca_samples.mts', dataArgs);
      detectedRulesOrigin = oelRaw.rulesOrigin;
      const oelParsed = parseOelIncaSamples(oelRaw);
      const comparison = native?.ok && oelParsed.ok ? compareInca(native.summary, oelParsed.samples) : null;
      suites.inca = { capture, native, oel: oelRaw, comparison };
    } else if (suite === 'ranged') {
      const native = capture ? validateRangedFile(capture.path) : null;
      const oelRaw = runTsxSampler('sim_ranged_samples.mts', dataArgs);
      detectedRulesOrigin = oelRaw.rulesOrigin;
      const oelParsed = parseOelRangedSamples(oelRaw);
      const comparison = native?.ok && oelParsed.ok ? compareRanged(native.summary, oelParsed.samples) : null;
      suites.ranged = { capture, native, oel: oelRaw, comparison };
    }
  }

  return buildScorecard({
    generatedAt: new Date().toISOString(),
    rulesOrigin: detectedRulesOrigin,
    suites,
  });
}

function main(argv) {
  let opts;
  try {
    opts = parseFlywheelArgs(argv);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }
  if (opts.help) {
    console.log('Usage: node tools/native-telemetry/flywheel.mjs [--cache-dir <dir>] [--suite|--suites arabia,gather,combat,collision,inca,ranged] [--capture [csv|all]] [--json|--markdown] [--out-json <file>] [--out-md <file>] [--strict]');
    process.exit(0);
  }

  const scorecard = runFlywheel(opts);
  // Strip bulky raw frame arrays before writing JSON summary so scorecards stay compact & diffable.
  const compactSuites = {};
  for (const [k, v] of Object.entries(scorecard.suites)) {
    compactSuites[k] = {
      capture: v.capture,
      nativeOk: v.native?.ok ?? null,
      nativeErrors: v.native?.errors ?? [],
      nativeSummary: v.native?.summary ?? null,
      nativeComparison: v.native?.comparison ?? null,
      comparison: v.comparison ?? null,
      oelSummary: v.oel?.summary ?? null,
    };
  }
  const compactJson = { ...scorecard, suites: compactSuites };
  const markdown = formatMarkdownScorecard(scorecard);

  if (opts.outJson) {
    mkdirSync(dirname(resolve(opts.outJson)), { recursive: true });
    writeFileSync(opts.outJson, `${JSON.stringify(compactJson, null, 2)}\n`);
  }
  if (opts.outMd) {
    mkdirSync(dirname(resolve(opts.outMd)), { recursive: true });
    writeFileSync(opts.outMd, markdown);
  }

  if (opts.json && !opts.markdown) {
    console.log(JSON.stringify(compactJson, null, 2));
  } else {
    process.stdout.write(markdown);
  }

  if (!scorecard.summary.regressionGateOk) {
    process.exitCode = 1;
    return;
  }
  if (opts.strict && !scorecard.summary.allCalibrationAligned) {
    process.exitCode = 1;
    return;
  }
  process.exitCode = 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
