#!/usr/bin/env node
// ranged_checks.mjs - static & mock-XS invariant checks for
// OEL272Ranged.xs and ranged_fixture.rms (issues #272 + #349),
// mirroring collision_checks.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const XS_PATH = join(HERE, 'OEL272Ranged.xs');
const RMS_PATH = join(HERE, 'ranged_fixture.rms');
const xs = readFileSync(XS_PATH, 'utf8');
const rms = readFileSync(RMS_PATH, 'utf8');

let passed = 0;
function check(cond, msg) {
  assert.ok(cond, msg);
  passed += 1;
}
function checkEq(actual, expected, msg) {
  assert.deepEqual(actual, expected, msg);
  passed += 1;
}

const codeOnly = xs.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

// ---- Static XS invariants ----
check(xs.includes('*** SINGLE PLAYER ONLY. ***'), 'single-player banner present');
check(/^rule OEL272RangedSampler active minInterval 1$/m.test(xs), 'canonical rule header');
check(!/&&|\|\|/.test(codeOnly), 'no short-circuit && / || chains');
const MUTATING = /\b(xsSetPlayerAttribute|xsEffectAmount|xsCreateUnit|xsRemoveUnit|xsSetUnitHitpoints|xsSetUnitBuildPoints|xsSetUnitAttributeHeld|xsSetUnitCharge|xsSetUnitPosition|xsTaskAmount|xsTask|xsRemoveTask|xsResetTaskAmount|xsModifyObjectTasks|xsModifyUnitTasks|xsBuildUnit|xsResearchTechnology|xsSetDiplomacy|xsDeclareVictory|xsSendChat|xsGetRandomNumber\w*|xsSetTriggerVariable|xsTriggerVariable|xsWriteString|xsWriteVector|xsGetPlayerName|xsGetUnitName|xsGetObjectName|xsGetTechName)\b/;
check(!MUTATING.test(codeOnly), 'zero mutating/RNG/network/name calls');
const createSites = codeOnly.match(/xsCreateFile\(/g) ?? [];
checkEq(createSites.length, 1, 'exactly one xsCreateFile call site');
check(codeOnly.includes('xsCreateFile(true)'), 'append-only xsCreateFile(true)');

// Every referenced XS symbol must be in the live-verified build-188329 allowlist.
const referenced = [...new Set([...codeOnly.matchAll(/\b(?:xs[A-Za-z0-9]+|cAttribute[A-Za-z0-9]+)\b/g)].map((m) => m[0]))].sort();
const LIVE_VERIFIED_ALLOWLIST = new Set([
  'cAttributeKills',
  'xsArrayGetInt',
  'xsArrayGetSize',
  'xsChatData',
  'xsCloseFile',
  'xsCreateFile',
  'xsDoesUnitExist',
  'xsGetGameTime',
  'xsGetPlayerUnitIds',
  'xsGetUnitHitpoints',
  'xsGetUnitObjectId',
  'xsGetUnitOwner',
  'xsGetUnitPosition',
  'xsPlayerAttribute',
  'xsSetContextPlayer',
  'xsVectorGetX',
  'xsVectorGetY',
  'xsWriteFloat',
  'xsWriteInt',
]);
for (const sym of referenced) {
  check(LIVE_VERIFIED_ALLOWLIST.has(sym), `XS symbol ${sym} is live-verified on build 188329`);
}

// ---- Static RMS fixture invariants ----
check(rms.includes('override_map_size 64'), 'RMS uses flat 64x64 map');
check(rms.includes('direct_placement'), 'RMS uses direct_placement');
check(rms.includes('base_terrain FOREST'), 'RMS uses impassable FOREST center barrier');
check(rms.includes('#const OEL_ARCHER 4'), 'RMS pins DAT Archer object ID 4');
check(rms.includes('#const OEL_OAKTREE 349'), 'RMS pins Gaia Oak Tree ID 349');
const archerBlocks = rms.match(/create_object OEL_ARCHER/g) ?? [];
checkEq(archerBlocks.length, 5, 'RMS defines 5 independent OEL_ARCHER placement blocks');
check(rms.includes('avoid_actor_area 105'), 'RMS seals around all 5 archer slots with trees');

// ---- Mechanical XS -> JS translation & mock execution ----
function translate(src) {
  const out = [];
  let inRule = false;
  for (const raw of src.split('\n')) {
    if (inRule) {
      if (raw === '}') inRule = false;
      continue;
    }
    if (/^rule\b/.test(raw)) {
      inRule = true;
      continue;
    }
    let line = raw.replace(/\/\/.*$/, '');
    line = line
      .replace(/^extern const int (\w+) = (.*);$/, 'const $1 = $2;')
      .replace(/^(?:int|bool|float) (\w+) = (.*);$/, 'var $1 = $2;')
      .replace(/^(?:void|bool|int|float) (\w+)\((.*)\) \{$/, 'function $1($2) {')
      .replace(/^(\s*)(?:int|bool|float|string|vector) (\w+) = (.*);$/, '$1let $2 = $3;')
      .replace(/for\s*\(\s*(\w+)\s*=\s*0;\s*<\s*(\w+)\s*\)/g, 'for ($1 = 0; $1 < $2; $1 += 1)');
    if (/^function /.test(line)) {
      line = line.replace(/\b(?:int|bool|float|string|vector) (\w+)/g, '$1');
    }
    out.push(line);
  }
  return out.join('\n');
}

const js = translate(xs);
const o = {
  t: 0,
  kills: 0,
  units: new Map(),
  arrays: new Map(),
  nextArray: 1,
  file: [],
  session: null,
  context: [],
  contextViolations: [],
  chat: [],
  enemyTouched: false,
};

// Populate mock world: 5 P1 Archers (ids 100..104) + 1 enemy P2 Archer (id 200) that must NEVER be read.
for (let i = 0; i < 5; i += 1) {
  o.units.set(100 + i, { exists: true, owner: 1, cls: 900, obj: 4, pos: { x: 30.5, y: 30.5 + i }, hp: 30.0 });
}
o.units.set(200, { exists: true, owner: 2, cls: 900, obj: 4, pos: { x: 33.5, y: 32.5 }, hp: 30.0 });

const readUnit = (id) => {
  const u = o.units.get(id);
  assert.ok(u?.exists, `read non-existent unit ${id}`);
  if (u.owner === 2) o.enemyTouched = true;
  return u;
};

const mocks = {
  cAttributeKills: 20,
  xsGetGameTime: () => o.t,
  xsChatData: (m) => o.chat.push(m),
  xsSetContextPlayer: (p) => o.context.push(p),
  xsVectorGetX: (v) => v.x,
  xsVectorGetY: (v) => v.y,
  xsPlayerAttribute: (player, attr) => {
    assert.equal(player, 1, `forbidden player attribute query: ${player}`);
    assert.equal(attr, 20);
    return o.kills;
  },
  xsGetPlayerUnitIds: (player, cls, arrId) => {
    assert.equal(player, 1, `forbidden player unit query: ${player}`);
    const ids = [...o.units.entries()]
      .filter(([, u]) => u.exists && u.owner === player && u.cls === cls)
      .map(([id]) => id);
    const id = arrId > 0 ? arrId : o.nextArray++;
    o.arrays.set(id, ids);
    return id;
  },
  xsArrayGetSize: (id) => o.arrays.get(id).length,
  xsArrayGetInt: (id, idx) => o.arrays.get(id)[idx],
  xsDoesUnitExist: (id) => o.units.get(id)?.exists ?? false,
  xsGetUnitOwner: (id) => o.units.get(id)?.owner ?? -1,
  xsGetUnitObjectId: (id) => readUnit(id).obj,
  xsGetUnitPosition: (id) => readUnit(id).pos,
  xsGetUnitHitpoints: (id) => readUnit(id).hp,
  xsCreateFile: (append) => {
    assert.equal(append, true);
    if (o.context.at(-1) !== 1) o.contextViolations.push('open');
    o.session = [];
    return true;
  },
  xsWriteInt: (v) => { o.session.push({ type: 'int', v }); return true; },
  xsWriteFloat: (v) => { o.session.push({ type: 'float', v }); return true; },
  xsCloseFile: () => {
    if (o.context.at(-1) !== -1) o.contextViolations.push('close');
    o.file.push(...o.session);
    o.session = null;
    return true;
  },
};

const names = Object.keys(mocks);
const probe = new Function(...names, `${js}\nreturn { main, tick: OEL272RTick, state: () => ({ seq: oel272rSeq, finished: oel272rFinished }) };`)(...names.map((k) => mocks[k]));

probe.main();
for (let sec = 1; sec <= 65; sec += 1) {
  o.t = sec;
  // Simulate Slot 0 taking -4 HP every 2s starting at t=2 until 0 HP at t=16, then missing at t=17.
  if (sec >= 2 && sec <= 16 && sec % 2 === 0) {
    const u0 = o.units.get(100);
    u0.hp = Math.max(0, u0.hp - 4);
  }
  if (sec === 17) {
    o.units.get(100).exists = false;
  }
  // Simulate P1 scoring kills at t=15, 17, 19, 22.
  if (sec === 15) o.kills = 1;
  if (sec === 17) o.kills = 2;
  if (sec === 19) o.kills = 3;
  if (sec === 22) o.kills = 4;
  // Convert Slot 4 to P2 at t=40 to verify strict foreign-unit redaction!
  if (sec === 40) {
    o.units.get(104).owner = 2;
  }
  probe.tick();
}

const FIELDS_PER_FRAME = 6 + 5 * 7; // 41 fields = 164 bytes
checkEq(probe.state().seq, 60, 'completed seq 0..60');
checkEq(probe.state().finished, true, 'probe latched finished at seq 60');
checkEq(o.file.length, 61 * FIELDS_PER_FRAME, 'exact 61 x 41 fields (10,004 bytes)');
checkEq(o.contextViolations.length, 0, 'zero context ordering violations');
checkEq(o.enemyTouched, false, 'zero P2 enemy detail reads (including converted slot 4)');

// Frame 15 (t=16): Slot 0 reached 0 HP -> p1AliveArchers dropped to 4 while Slot 0 still reports status=1, hp=0.
const frame15 = 15 * FIELDS_PER_FRAME;
checkEq(o.file[frame15 + 3].v, 4, 'p1AliveArchers drops immediately to 4 when slot 0 hits 0 HP');
checkEq(o.file[frame15 + 6 + 1].v, 1, 'slot 0 status=1 on 0-HP death frame');
checkEq(o.file[frame15 + 6 + 6].v, 0, 'slot 0 hp=0 on death frame');

// Frame 16 (t=17): Slot 0 missing -> status=0, redacted.
const frame16 = 16 * FIELDS_PER_FRAME;
checkEq(o.file[frame16 + 6 + 1].v, 0, 'slot 0 status=0 after corpse clears');
checkEq(o.file[frame16 + 6 + 2].v, -1, 'slot 0 owner redacted to -1');

// Frame 39 (t=40): Slot 4 converted to P2 -> status=2, all 5 detail fields redacted to -1 / -1.0.
const frame39Slot4 = 39 * FIELDS_PER_FRAME + 6 + 4 * 7;
checkEq(o.file[frame39Slot4 + 1].v, 2, 'converted slot 4 status=2');
checkEq(o.file[frame39Slot4 + 2].v, -1, 'converted slot 4 owner redacted');
checkEq(o.file[frame39Slot4 + 3].v, -1, 'converted slot 4 objectId redacted');
checkEq(o.file[frame39Slot4 + 6].v, -1, 'converted slot 4 hp redacted');

console.log(`ranged_checks: ${passed} checks passed`);
