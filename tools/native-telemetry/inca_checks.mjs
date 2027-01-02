#!/usr/bin/env node
// inca_checks.mjs - static & mock-XS invariant checks for
// OEL322IncaProbe.xs (issues #322, #349), mirroring collision_checks.mjs.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const XS_PATH = join(HERE, 'OEL322IncaProbe.xs');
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
check(/^rule OEL322IncaSampler active minInterval 1$/m.test(xs), 'canonical rule header');
check(!/&&|\|\|/.test(codeOnly), 'no short-circuit && / || chains');
const MUTATING = /\b(xsSetPlayerAttribute|xsEffectAmount|xsCreateUnit|xsRemoveUnit|xsSetUnitHitpoints|xsSetUnitBuildPoints|xsSetUnitAttributeHeld|xsSetUnitCharge|xsSetUnitPosition|xsTaskAmount|xsTask|xsRemoveTask|xsResetTaskAmount|xsModifyObjectTasks|xsModifyUnitTasks|xsBuildUnit|xsResearchTechnology|xsSetDiplomacy|xsDeclareVictory|xsSendChat|xsGetRandomNumber\w*|xsSetTriggerVariable|xsTriggerVariable|xsWriteString|xsWriteVector|xsGetPlayerName|xsGetUnitName|xsGetObjectName|xsGetTechName)\b/;
check(!MUTATING.test(codeOnly), 'zero mutating/RNG/network/name calls');
const createSites = codeOnly.match(/xsCreateFile\(/g) ?? [];
checkEq(createSites.length, 1, 'exactly one xsCreateFile call site');
check(codeOnly.includes('xsCreateFile(true)'), 'append-only xsCreateFile(true)');

// Every referenced XS builtin / Constants.xs symbol must be in the build-188329 allowlist.
const referenced = [
  ...new Set([
    ...codeOnly.matchAll(/\b(?:xs[A-Za-z0-9]+|cAttribute[A-Za-z0-9]+|cDamageClass[A-Za-z0-9]+|cHitpoints|cLineOfSight|cMovementSpeed|cAttack|cAttackReloadTime|cShownAttack|cShownMeleeArmor|cShownPierceArmor|cAmountFirstStorage)\b/g),
  ].map((m) => m[0])),
].sort();

const BUILD_188329_ALLOWLIST = new Set([
  'cAmountFirstStorage',
  'cAttack',
  'cAttackReloadTime',
  'cAttributeFood',
  'cAttributeGold',
  'cAttributePopulation',
  'cAttributePopulationCap',
  'cAttributeStone',
  'cAttributeWood',
  'cDamageClassMelee',
  'cHitpoints',
  'cLineOfSight',
  'cMovementSpeed',
  'cShownAttack',
  'cShownMeleeArmor',
  'cShownPierceArmor',
  'xsArrayGetInt',
  'xsArrayGetSize',
  'xsChatData',
  'xsCloseFile',
  'xsCreateFile',
  'xsDoesUnitExist',
  'xsGetGameTime',
  'xsGetObjectAttribute',
  'xsGetPlayerCivilization',
  'xsGetPlayerUnitIds',
  'xsGetUnitAttribute',
  'xsGetUnitHitpoints',
  'xsGetUnitObjectId',
  'xsGetUnitOwner',
  'xsGetUnitPosition',
  'xsPlayerAttribute',
  'xsSetContextPlayer',
  'xsVectorGetX',
  'xsVectorGetY',
  'xsVectorSet',
  'xsWriteFloat',
  'xsWriteInt',
]);
for (const sym of referenced) {
  check(BUILD_188329_ALLOWLIST.has(sym), `XS symbol ${sym} is verified on build 188329`);
}

// Mechanical XS -> JS translation & mock execution check (31 frames, 67 fields/frame = 268 bytes).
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

// Mock Dark Age Inca world: P1 TC(1), 3 vils(10,12,11 unsorted!), 1 P1 Llama(30, obj 1963),
// 1 Champi Scout(20, obj 2550), plus enemy P2 units(90..92) that must NEVER be touched.
o.units.set(1, { exists: true, owner: 1, cls: 903, obj: 109, pos: { x: 40, y: 40 }, hp: 2400, attrs: {} });
o.units.set(12, { exists: true, owner: 1, cls: 904, obj: 293, pos: { x: 45, y: 40 }, hp: 25, attrs: {} });
o.units.set(10, { exists: true, owner: 1, cls: 904, obj: 83, pos: { x: 45, y: 41 }, hp: 25, attrs: {} });
o.units.set(11, { exists: true, owner: 1, cls: 904, obj: 83, pos: { x: 45, y: 39 }, hp: 25, attrs: {} });
o.units.set(30, {
  exists: true, owner: 1, cls: 958, obj: 1963, pos: { x: 42.5, y: 41.0 }, hp: 7,
  attrs: { 5: 0.7, 1: 2.0 },
});
o.units.set(20, {
  exists: true, owner: 1, cls: 906, obj: 2550, pos: { x: 48, y: 40 }, hp: 35,
  attrs: { 0: 35, 1: 5, 5: 1.0, 9: 3, 10: 2.0, 46: 3, 48: 0, 49: 2 },
});
o.units.set(90, { exists: true, owner: 2, cls: 903, obj: 109, pos: { x: 90, y: 90 }, hp: 2400, attrs: {} });
o.units.set(91, { exists: true, owner: 2, cls: 958, obj: 1963, pos: { x: 92, y: 90 }, hp: 7, attrs: {} });
o.units.set(92, { exists: true, owner: 2, cls: 906, obj: 2550, pos: { x: 96, y: 90 }, hp: 35, attrs: {} });

const readUnit = (id) => {
  const u = o.units.get(id);
  assert.ok(u?.exists, `read non-existent unit ${id}`);
  if (u.owner === 2) o.enemyTouched = true;
  return u;
};

const mocks = {
  sqrt: Math.sqrt,
  cAttributeFood: 0,
  cAttributeWood: 1,
  cAttributeStone: 2,
  cAttributeGold: 3,
  cAttributePopulationCap: 4,
  cAttributePopulation: 11,
  cHitpoints: 0,
  cLineOfSight: 1,
  cMovementSpeed: 5,
  cAttack: 9,
  cAttackReloadTime: 10,
  cAmountFirstStorage: 21,
  cShownAttack: 46,
  cShownMeleeArmor: 48,
  cShownPierceArmor: 49,
  cDamageClassMelee: 4,
  xsGetGameTime: () => o.t,
  xsChatData: (m) => o.chat.push(m),
  xsSetContextPlayer: (p) => o.context.push(p),
  xsVectorSet: (x, y, z) => ({ x, y, z }),
  xsVectorGetX: (v) => v.x,
  xsVectorGetY: (v) => v.y,
  xsGetPlayerCivilization: (p) => {
    assert.equal(p, 1, 'only P1 civ may be queried');
    return 21;
  },
  xsPlayerAttribute: (p, attr) => {
    assert.equal(p, 1, 'only P1 player attributes may be queried');
    const table = { 0: 200, 1: 200, 2: 200, 3: 100, 4: 1, 11: 4 };
    return table[attr] ?? 0;
  },
  xsGetObjectAttribute: (p, objId, attr) => {
    assert.equal(p, 1, 'only P1 object attributes may be queried');
    assert.equal(attr, 21);
    if (objId === 109) return 5;
    if (objId === 70) return 10;
    if (objId === 2556) return 10;
    return 0;
  },
  xsGetPlayerUnitIds: (player, cls, arrId) => {
    assert.ok(player === 0 || player === 1, `forbidden player query: ${player}`);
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
  xsGetUnitAttribute: (id, attr) => readUnit(id).attrs[attr] ?? 0,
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
const probe = new Function(
  ...names,
  `${js}\nreturn { main, tick: OEL322Tick, state: () => ({ seq: oel322Seq, finished: oel322Finished }) };`,
)(...names.map((k) => mocks[k]));

probe.main();
for (let sec = 0; sec <= 35; sec += 1) {
  o.t = sec;
  probe.tick();
}

const FIELDS_PER_FRAME = 13 + 6 + 21 + 11 + 16; // 67 fields = 268 bytes
checkEq(probe.state().seq, 30, 'completed seq 0..30');
checkEq(probe.state().finished, true, 'probe latched finished at seq 30');
checkEq(o.file.length, 31 * FIELDS_PER_FRAME, 'exact 31 x 67 fields (8,308 bytes)');
checkEq(o.contextViolations.length, 0, 'zero context ordering violations');
checkEq(o.enemyTouched, false, 'zero P2 enemy detail reads');

// Verify frame 0 fields match mock Dark Age Inca opening.
checkEq(o.file[0].v, 322001, 'frame 0 magic');
checkEq(o.file[3].v, 21, 'frame 0 p1Civ = 21 (Incas)');
checkEq(o.file[10].v, 5, 'frame 0 tcPopSupport = 5');
checkEq(o.file[11].v, 10, 'frame 0 housePopSupport = 10');
checkEq(o.file[19].v, 3, 'frame 0 villagerCount = 3');
checkEq(o.file[20].v, 10, 'villager slot 0 sorted ascending (id=10)');
checkEq(o.file[25].v, 11, 'villager slot 1 sorted ascending (id=11)');
checkEq(o.file[30].v, 12, 'villager slot 2 sorted ascending (id=12)');
checkEq(o.file[35].v, -1, 'villager slot 3 unused sentinel -1');
checkEq(o.file[40].v, 1, 'p1LivestockCount = 1');
checkEq(o.file[41].v, 1, 'llamaCount = 1');
checkEq(o.file[43].v, 1963, 'llamaObjectId = 1963');
checkEq(o.file[51].v, 1, 'scoutCount = 1');
checkEq(o.file[53].v, 2550, 'scoutObjectId = 2550 (Champi Scout)');
checkEq(o.file[58].v, 35, 'scoutHp = 35');
checkEq(o.file[60].v, 3, 'scoutShownAttack = 3');
checkEq(o.file[64].v, 1.0, 'scoutSpeed = 1.0');
checkEq(o.file[65].v, 5, 'scoutLos = 5');

console.log(`inca_checks: ${passed} checks passed`);
