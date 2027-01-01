#!/usr/bin/env node
// collision_checks.mjs - static & mock-XS invariant checks for
// OEL439CollisionProbe.xs (issue #439), mirroring gather_checks.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const XS_PATH = join(HERE, 'OEL439CollisionProbe.xs');
const xs = readFileSync(XS_PATH, 'utf8');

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

check(xs.includes('*** SINGLE PLAYER ONLY. ***'), 'single-player banner present');
check(/^rule OEL439CollisionSampler active minInterval 1$/m.test(xs), 'canonical rule header');
check(!/&&|\|\|/.test(codeOnly), 'no short-circuit && / || chains');
const MUTATING = /\b(xsSetPlayerAttribute|xsEffectAmount|xsCreateUnit|xsRemoveUnit|xsSetUnitHitpoints|xsSetUnitBuildPoints|xsSetUnitAttributeHeld|xsSetUnitCharge|xsSetUnitPosition|xsTaskAmount|xsTask|xsRemoveTask|xsResetTaskAmount|xsModifyObjectTasks|xsModifyUnitTasks|xsBuildUnit|xsResearchTechnology|xsSetDiplomacy|xsDeclareVictory|xsSendChat|xsGetRandomNumber\w*|xsSetTriggerVariable|xsTriggerVariable|xsWriteString|xsWriteVector|xsGetPlayerName|xsGetUnitName|xsGetObjectName|xsGetTechName)\b/;
check(!MUTATING.test(codeOnly), 'zero mutating/RNG/network/name calls');
const createSites = codeOnly.match(/xsCreateFile\(/g) ?? [];
checkEq(createSites.length, 1, 'exactly one xsCreateFile call site');
check(codeOnly.includes('xsCreateFile(true)'), 'append-only xsCreateFile(true)');

// Every referenced XS symbol must be in the live-verified build-188329 allowlist.
const referenced = [...new Set([...codeOnly.matchAll(/\b(?:xs[A-Za-z0-9]+|cAttribute[A-Za-z0-9]+)\b/g)].map((m) => m[0]))].sort();
const LIVE_VERIFIED_ALLOWLIST = new Set([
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
  'xsGetUnitTargetUnitId',
  'xsSetContextPlayer',
  'xsVectorGetX',
  'xsVectorGetY',
  'xsVectorSet',
  'xsWriteFloat',
  'xsWriteInt',
]);
for (const sym of referenced) {
  check(LIVE_VERIFIED_ALLOWLIST.has(sym), `XS symbol ${sym} is live-verified on build 188329`);
}

// Mechanical XS -> JS translation & mock execution check (121 frames, 145 fields/frame = 580 bytes).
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
      .replace(/^(?:void|bool|float) (\w+)\((.*)\) \{$/, 'function $1($2) {')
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

// Populate mock world: P1 TC(1), Foundation(2), 6 vils(10..15), 2 militia(20..21), 4 sheep(30..33),
// Gaia gold(40), plus enemy P2 unit(99) & P2 sheep(98) that must NEVER be read or leaked.
o.units.set(1, { exists: true, owner: 1, cls: 903, obj: 109, pos: { x: 50, y: 50 }, hp: 2400, tgt: -1 });
o.units.set(2, { exists: true, owner: 1, cls: 903, obj: 12, pos: { x: 54, y: 50 }, hp: 350, tgt: -1 });
for (let i = 0; i < 6; i += 1) {
  o.units.set(10 + i, { exists: true, owner: 1, cls: 904, obj: 118, pos: { x: 52.5, y: 49 + i * 0.45 }, hp: 25, tgt: 2 });
}
o.units.set(20, { exists: true, owner: 1, cls: 906, obj: 74, pos: { x: 46, y: 50 }, hp: 40, tgt: 99 }); // targeting P2 -> must redact target!
o.units.set(21, { exists: true, owner: 1, cls: 906, obj: 74, pos: { x: 46, y: 52 }, hp: 40, tgt: -1 });
o.units.set(30, { exists: true, owner: 0, cls: 958, obj: 594, pos: { x: 48, y: 52 }, hp: 7, tgt: -1 });
o.units.set(31, { exists: true, owner: 0, cls: 958, obj: 594, pos: { x: 48, y: 53 }, hp: 7, tgt: -1 });
o.units.set(32, { exists: true, owner: 1, cls: 958, obj: 594, pos: { x: 49, y: 52 }, hp: 7, tgt: -1 });
o.units.set(33, { exists: true, owner: 1, cls: 958, obj: 594, pos: { x: 49, y: 53 }, hp: 7, tgt: -1 });
o.units.set(40, { exists: true, owner: 0, cls: 932, obj: 66, pos: { x: 56, y: 52 }, hp: 800, tgt: -1 });
o.units.set(98, { exists: true, owner: 0, cls: 958, obj: 594, pos: { x: 95, y: 95 }, hp: 7, tgt: -1 }); // far sheep >16t
o.units.set(99, { exists: true, owner: 2, cls: 906, obj: 74, pos: { x: 95, y: 94 }, hp: 40, tgt: -1 });

const readUnit = (id) => {
  const u = o.units.get(id);
  assert.ok(u?.exists, `read non-existent unit ${id}`);
  if (u.owner === 2) o.enemyTouched = true;
  return u;
};

const mocks = {
  sqrt: Math.sqrt,
  xsGetGameTime: () => o.t,
  xsChatData: (m) => o.chat.push(m),
  xsSetContextPlayer: (p) => o.context.push(p),
  xsVectorSet: (x, y, z) => ({ x, y, z }),
  xsVectorGetX: (v) => v.x,
  xsVectorGetY: (v) => v.y,
  xsGetPlayerUnitIds: (player, cls, arrId) => {
    assert.ok(player === 0 || player === 1, `forbidden player query: ${player}`);
    const ids = [...o.units.entries()].filter(([, u]) => u.exists && u.owner === player && u.cls === cls).map(([id]) => id);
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
  xsGetUnitTargetUnitId: (id) => readUnit(id).tgt,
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
const probe = new Function(...names, `${js}\nreturn { main, tick: OEL439Tick, state: () => ({ seq: oel439Seq, finished: oel439Finished }) };`)(...names.map((k) => mocks[k]));

probe.main();
for (let sec = 1; sec <= 125; sec += 1) {
  o.t = sec;
  // Convert sheep 30 to P2 at sec 80 to confirm redaction!
  if (sec === 80) o.units.get(30).owner = 2;
  probe.tick();
}

const FIELDS_PER_FRAME = 13 + 12 * 11; // 145 fields = 580 bytes
checkEq(probe.state().seq, 120, 'completed seq 0..120');
checkEq(probe.state().finished, true, 'probe latched finished at seq 120');
checkEq(o.file.length, 121 * FIELDS_PER_FRAME, 'exact 121 x 145 fields (70,180 bytes)');
checkEq(o.contextViolations.length, 0, 'zero context ordering violations');
checkEq(o.enemyTouched, false, 'zero P2 enemy detail reads (including enemy target and converted sheep)');
// Verify frame 0 mover slot 6 redacted its P2 target (id 99 -> targetId -1).
const slot6Off = 13 + 6 * 11;
checkEq(o.file[slot6Off + 5].v, -1, 'enemy target on mover slot 6 redacted to -1');
// Verify frame 80 sheep 30's slot redacted when converted to P2 (status=2, owner=-1).
let sheep30Slot = -1;
for (let s = 8; s < 12; s += 1) {
  if (o.file[13 + s * 11].v === 30) sheep30Slot = s;
}
check(sheep30Slot >= 8, `sheep 30 pinned in sheep slots 8..11 (slot=${sheep30Slot})`);
const frame80SheepOff = 80 * FIELDS_PER_FRAME + 13 + sheep30Slot * 11;
checkEq(o.file[frame80SheepOff + 2].v, 2, 'converted sheep status=2');
checkEq(o.file[frame80SheepOff + 3].v, -1, 'converted sheep owner redacted to -1');

console.log(`collision_checks: ${passed} checks passed`);
