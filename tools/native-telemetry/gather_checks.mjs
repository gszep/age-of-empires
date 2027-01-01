#!/usr/bin/env node
// gather_checks.mjs - targeted negative and invariant checks for
// OEL349GatherProbe.xs (issue #349).
//
// What this does: loads the ACTUAL probe source, mechanically translates
// its XS subset to JavaScript, executes the translated probe functions
// against fault-injectable mock XS APIs, and asserts the reviewed defect
// classes stay fixed:
//   1. foreign/own/nonexistent targets are indistinguishable: only a live
//      gaia (owner 0) target is ever recorded; a missing, foreign or
//      P1-owned target contributes targetId -1 and sentinel positions,
//      and its details are never read;
//   2. a gaia target that vanishes mid-run is simply not recorded any
//      more - no crash, no foreign detail;
//   3. delayed scheduler: frames carry the actually observed game second,
//      never an invented scheduled/past time, with no catch-up bursts;
//   4. first/mid/last write fault: a failed write stops all subsequent
//      field writes immediately, latches failure, disarms the sampler
//      and emits no success marker;
//   5. truncated frame: a faulted frame commits fewer than 127 fields and
//      nothing is appended after it;
//   6. failed close (and create): never accepted, not even at the last
//      frame; no success marker;
//   plus invariants: permanent pinning with no substitution, status 0/2
//      rows carry no detail, carried storage slots stay per-storage
//      (berries 16 never fold into food 0), append-only xsCreateFile(true),
//      P1-only class queries, fixed chat lines, bounded startup timeout,
//      open/close pairing and context-player ordering.
//
// What this does NOT do: it makes NO claim about the real game engine,
// native function availability, byte order, file naming, buffering,
// xsGetUnitTargetUnitId's no-target value, or whether berry foraging is
// really held in storage 16 on the wire. Mock writes are typed records,
// not bytes; those remain live-game canary items. xs-check separately
// validates real XS syntax and typing. No dependencies; node builtins only.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const XS_PATH = join(HERE, 'OEL349GatherProbe.xs');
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

// Fixed chat lines (must match the .xs exactly).
const CHAT = {
  STARTUP: 'OEL349G: single-player gather-spacing probe active; waiting for 8 P1 villagers (class 904).',
  MARK0: 'OEL349G: sample 0 written; gather run started.',
  MARK90: 'OEL349G: sample 90 written; run halfway.',
  MARK180: 'OEL349G: sample 180 written; run finished. Corroborate externally.',
  TIMEOUT: 'OEL349G FAILURE: 8 P1 villagers (class 904) not available within 300 game seconds; no telemetry written.',
  FILEFAIL: 'OEL349G FAILURE: telemetry file error; sampling stopped.',
};
const FIXED_CHAT = new Set(Object.values(CHAT));

// ---- structural guards on the actual source ----
const codeOnly = xs.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

check(xs.includes('*** SINGLE PLAYER ONLY. ***'), 'single-player label present');
check(/^rule OEL349GatherSampler active minInterval 1$/m.test(xs), 'rule uses the engine syntax verified by xs-check');
check(codeOnly.includes('bool OEL349GWriteSample(int seq = 0)'), 'WriteSample takes only seq; the frame time is observed inside');
check(!/&&|\|\|/.test(codeOnly), 'no short-circuit chains in probe source');
const MUTATING = /\b(xsSetPlayerAttribute|xsEffectAmount|xsCreateUnit|xsRemoveUnit|xsSetUnitHitpoints|xsSetUnitBuildPoints|xsSetUnitAttributeHeld|xsSetUnitCharge|xsSetUnitPosition|xsTaskAmount|xsTask|xsRemoveTask|xsResetTaskAmount|xsModifyObjectTasks|xsModifyUnitTasks|xsResearchTechnology|xsSetDiplomacy|xsDeclareVictory|xsSendChat|xsGetRandomNumber|xsGetRandomNumberLH|xsGetRandomNumberMax|xsSetTriggerVariable|xsTriggerVariable|xsWriteString|xsWriteVector|xsSetRuleMinInterval\w*|xsSetRulePriority\w*|xsEnableRule\w*|xsDisableRule\w*|xsDisableSelf|xsEnableRuleGroup|xsDisableRuleGroup|xsGetPlayerName|xsGetUnitName|xsGetObjectName|xsGetTechName|xsSetColorMood|xsPlaySound|xsDisplayInstructions|xsDisplayTimer)\b/;
check(!MUTATING.test(codeOnly), 'no mutating/RNG/network/name/rule-control calls in probe source');
const createSites = codeOnly.match(/xsCreateFile\(/g) ?? [];
checkEq(createSites.length, 1, 'exactly one xsCreateFile call site');
check(codeOnly.includes('xsCreateFile(true)'), 'the only create call appends (true)');
// The gather probe MUST gate every target detail read behind a gaia owner
// check; the source should name that gate explicitly.
check(codeOnly.includes('int targetOwner = xsGetUnitOwner(target);'), 'the target owner is read before any target detail');

// ---- mechanical XS -> JS translation (this file's XS subset only) ----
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
      .replace(/^(?:int|bool) (\w+) = (.*);$/, 'var $1 = $2;')
      .replace(/^(?:void|bool) (\w+)\((.*)\) \{$/, 'function $1($2) {')
      .replace(/^(\s*)(?:int|bool|float|string|vector) (\w+) = (.*);$/, '$1let $2 = $3;');
    if (/^function /.test(line)) {
      line = line.replace(/\b(?:int|bool|float|string|vector) (\w+)/g, '$1');
    }
    out.push(line);
  }
  const js = out.join('\n');
  assert.ok(!/\bextern\b/.test(js), 'translation left an extern token behind');
  assert.ok(!/^rule\b/m.test(js), 'translation left a rule token behind');
  return js;
}

const js = translate(xs);
const referenced = [...new Set([...js.matchAll(/\b(?:xs[A-Za-z0-9]+|cAttribute[A-Za-z0-9]+)\b/g)].map((m) => m[0]))].sort();
const ALLOWED = new Set([
  'cAttributeFood', 'cAttributeWood', 'cAttributeStone', 'cAttributeGold',
  'xsChatData', 'xsGetGameTime', 'xsSetContextPlayer',
  'xsPlayerAttribute', 'xsGetPlayerUnitIds', 'xsArrayGetSize', 'xsArrayGetInt',
  'xsDoesUnitExist', 'xsGetUnitOwner', 'xsGetUnitObjectId', 'xsGetUnitPosition',
  'xsGetUnitAttributeHeld', 'xsGetUnitTargetUnitId', 'xsVectorGetX', 'xsVectorGetY',
  'xsCreateFile', 'xsWriteInt', 'xsWriteFloat', 'xsCloseFile',
]);
for (const name of referenced) {
  check(ALLOWED.has(name), `referenced function ${name} is in the documented allowlist`);
}

// ---- mock XS environment ----
// Storage ids mirror the engine resource table the probe documents:
// 0 food, 1 wood, 2 stone, 3 gold, 16 berries.
function makeMock() {
  const o = {
    t: 0,
    stocks: { 0: 200.0, 1: 175.0, 2: 100.0, 3: 150.0 },
    units: new Map(),
    arrayContents: null,
    arrays: new Map(),
    nextArray: 1,
    file: [],
    session: null,
    sessions: [],
    createCalls: [],
    writeAttempts: 0,
    chat: [],
    probedIds: [],
    detailedUnitIds: [],
    detailedNodeIds: [],
    playerQueries: [],
    playerAttr: [],
    context: [],
    contextViolations: [],
    closedWithoutOpen: false,
    failCreate: false,
    failCloseAt: null,
    failWriteAt: null,
  };
  const recordContext = (p) => {
    o.context.push(p);
  };
  const write = (type, v) => {
    o.writeAttempts += 1;
    if (!o.session) throw new Error('write with no open session');
    o.session.attempts += 1;
    if (o.failWriteAt && o.session.ordinal === o.failWriteAt.session
        && o.session.writes.length === o.failWriteAt.index) {
      return false;
    }
    o.session.writes.push({ type, v });
    return true;
  };
  // Only a live P1 unit may be read as a villager; only a live gaia unit
  // may be read as a target node. Foreign units and P1 buildings fail the
  // second gate, which is the privacy contract under test.
  const villagerDetails = (id) => {
    o.detailedUnitIds.push(id);
    const unit = o.units.get(id);
    assert.ok(unit?.exists && unit.owner === 1, `invalid villager detail query for unit ${id}`);
    return unit;
  };
  const nodeDetails = (id) => {
    o.detailedNodeIds.push(id);
    const unit = o.units.get(id);
    assert.ok(unit?.exists && unit.owner === 0, `invalid target detail query for unit ${id}`);
    return unit;
  };
  const dispatchDetails = (id) => {
    const unit = o.units.get(id);
    if (unit && unit.owner === 0) return nodeDetails(id);
    return villagerDetails(id);
  };
  const mocks = {
    cAttributeFood: 0,
    cAttributeWood: 1,
    cAttributeStone: 2,
    cAttributeGold: 3,
    xsGetGameTime: () => o.t,
    xsChatData: (message) => { o.chat.push(message); },
    xsSetContextPlayer: (p) => { recordContext(p); },
    xsGetPlayerUnitIds: (playerId, classId, arrayId) => {
      o.playerQueries.push([playerId, classId]);
      let id = arrayId;
      if (id < 0 || !o.arrays.has(id)) {
        id = o.nextArray;
        o.nextArray += 1;
      }
      o.arrays.set(id, o.arrayContents.slice());
      return id;
    },
    xsArrayGetSize: (id) => o.arrays.get(id).length,
    xsArrayGetInt: (id, index) => o.arrays.get(id)[index],
    xsDoesUnitExist: (unitId) => { o.probedIds.push(unitId); return o.units.get(unitId)?.exists ?? false; },
    xsGetUnitOwner: (unitId) => { o.probedIds.push(unitId); return o.units.get(unitId)?.owner ?? -1; },
    xsGetUnitObjectId: (id) => dispatchDetails(id).objectId,
    xsGetUnitPosition: (id) => dispatchDetails(id).pos,
    xsGetUnitAttributeHeld: (id, attr) => villagerDetails(id).held[attr] ?? 0,
    xsGetUnitTargetUnitId: (id) => villagerDetails(id).target,
    xsVectorGetX: (v) => v.x,
    xsVectorGetY: (v) => v.y,
    xsPlayerAttribute: (playerId, resourceId) => { o.playerAttr.push([playerId, resourceId]); return o.stocks[resourceId]; },
    xsCreateFile: (append) => {
      o.createCalls.push(append);
      if (o.context[o.context.length - 1] !== 1) o.contextViolations.push(['create', o.context.slice()]);
      if (o.failCreate) return false;
      o.session = { ordinal: o.sessions.length, writes: [], attempts: 0 };
      return true;
    },
    xsWriteInt: (v) => write('int', v),
    xsWriteFloat: (v) => write('float', v),
    xsCloseFile: () => {
      if (o.context[o.context.length - 1] !== -1) o.contextViolations.push(['close', o.context.slice()]);
      if (!o.session) {
        o.closedWithoutOpen = true;
        return false;
      }
      const s = o.session;
      o.session = null;
      const closed = !(o.failCloseAt !== null && s.ordinal === o.failCloseAt);
      if (closed) o.file.push(...s.writes);
      o.sessions.push({ ordinal: s.ordinal, count: s.writes.length, attempts: s.attempts, closed });
      return closed;
    },
  };
  return { o, mocks };
}

function loadProbe(mocks) {
  const body = `${js}\nreturn { tick: OEL349GTick, main: main, state: function() { return { seq: oel349gSeq, finished: oel349gFinished, lastStamp: oel349gLastStamp, pins: [oel349gPin0, oel349gPin1, oel349gPin2, oel349gPin3, oel349gPin4, oel349gPin5, oel349gPin6, oel349gPin7] }; } };`;
  const factory = new Function(...referenced, body);
  return factory(...referenced.map((n) => mocks[n]));
}

// P1 gather world: 10..17 are the first eight villagers the class query
// reports (the pinned set); 18, 19 are extra P1 villagers; 50..53 are gaia
// resource nodes (gold 66, stone 102, forage 59, tree 399); 60 is a P1
// building (a mill, a legal but non-gaia gather destination); 99 is a live
// foreign (player 2) villager. Default pairing: two villagers per node.
function gatherWorld(o, opts = {}) {
  const target = (slot) => (opts.targets ? opts.targets[slot] : [50, 50, 51, 51, 52, 52, 53, 53][slot]);
  o.arrayContents = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19];
  const heldOf = (spec) => spec;
  o.units.set(10, { exists: true, owner: 1, objectId: 83, pos: { x: 10.0, y: 10.0 }, held: heldOf({ 3: 4.0 }), target: target(0) });
  o.units.set(11, { exists: true, owner: 1, objectId: 212, pos: { x: 11.0, y: 10.0 }, held: heldOf({ 3: 0.0 }), target: target(1) });
  o.units.set(12, { exists: true, owner: 1, objectId: 83, pos: { x: 20.0, y: 10.0 }, held: heldOf({ 2: 7.5 }), target: target(2) });
  o.units.set(13, { exists: true, owner: 1, objectId: 83, pos: { x: 21.0, y: 10.0 }, held: heldOf({ 2: 0.0 }), target: target(3) });
  o.units.set(14, { exists: true, owner: 1, objectId: 212, pos: { x: 30.0, y: 10.0 }, held: heldOf({ 16: 2.25 }), target: target(4) });
  o.units.set(15, { exists: true, owner: 1, objectId: 83, pos: { x: 31.0, y: 10.0 }, held: heldOf({ 16: 0.0 }), target: target(5) });
  o.units.set(16, { exists: true, owner: 1, objectId: 83, pos: { x: 40.0, y: 10.0 }, held: heldOf({ 1: 10.0 }), target: target(6) });
  o.units.set(17, { exists: true, owner: 1, objectId: 83, pos: { x: 41.0, y: 10.0 }, held: heldOf({ 1: 3.5 }), target: target(7) });
  o.units.set(18, { exists: true, owner: 1, objectId: 83, pos: { x: 50.0, y: 10.0 }, held: heldOf({}), target: -1 });
  o.units.set(19, { exists: true, owner: 1, objectId: 83, pos: { x: 51.0, y: 10.0 }, held: heldOf({}), target: -1 });
  o.units.set(50, { exists: true, owner: 0, objectId: 66, pos: { x: 9.0, y: 11.5 } });
  o.units.set(51, { exists: true, owner: 0, objectId: 102, pos: { x: 19.0, y: 11.5 } });
  o.units.set(52, { exists: true, owner: 0, objectId: 59, pos: { x: 29.0, y: 11.5 } });
  o.units.set(53, { exists: true, owner: 0, objectId: 399, pos: { x: 39.0, y: 11.5 } });
  o.units.set(60, { exists: true, owner: 1, objectId: 68, pos: { x: 60.0, y: 60.0 } });
  o.units.set(99, { exists: true, owner: 2, objectId: 83, pos: { x: 70.0, y: 70.0 } });
}

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
function drive(probe, o, times) {
  for (const t of times) {
    o.t = t;
    probe.tick();
  }
}

const FIELDS_PER_FRAME = 127; // 35 ints + 92 floats = 508 bytes
const PINS = [10, 11, 12, 13, 14, 15, 16, 17];
function rowOf(r, off) {
  return {
    pinnedId: r[off], status: r[off + 1], owner: r[off + 2], objectId: r[off + 3],
    targetId: r[off + 4], targetObjectId: r[off + 5], x: r[off + 6], y: r[off + 7],
    heldFood: r[off + 8], heldWood: r[off + 9], heldStone: r[off + 10], heldGold: r[off + 11],
    heldBerries: r[off + 12], targetX: r[off + 13], targetY: r[off + 14],
  };
}
function decode(o) {
  const total = o.file.length;
  const complete = Math.floor(total / FIELDS_PER_FRAME);
  const frames = [];
  for (let i = 0; i < complete; i += 1) {
    const r = o.file.slice(i * FIELDS_PER_FRAME, i * FIELDS_PER_FRAME + FIELDS_PER_FRAME).map((w) => w.v);
    frames.push({
      magic: r[0], seq: r[1], stamp: r[2], bankedFood: r[3], bankedWood: r[4],
      bankedStone: r[5], bankedGold: r[6],
      rows: [rowOf(r, 7), rowOf(r, 22), rowOf(r, 37), rowOf(r, 52), rowOf(r, 67), rowOf(r, 82), rowOf(r, 97), rowOf(r, 112)],
    });
  }
  return { frames, complete, remainder: total - complete * FIELDS_PER_FRAME };
}

function invariants(name, o) {
  const d = decode(o);
  for (const frame of d.frames) {
    frame.rows.forEach((row, slot) => {
      if (row.status === 1) {
        checkEq(row.owner, 1, `${name}: live row ${slot} owner`);
        check(row.objectId >= 0, `${name}: live row ${slot} objectId`);
        check(row.x >= 0 && row.y >= 0, `${name}: live row ${slot} position`);
        check(row.heldFood >= 0 && row.heldWood >= 0 && row.heldStone >= 0
          && row.heldGold >= 0 && row.heldBerries >= 0, `${name}: live row ${slot} held amounts`);
        if (row.targetId === -1) {
          checkEq([row.targetObjectId, row.targetX, row.targetY], [-1, -1.0, -1.0],
            `${name}: untargeted row ${slot} carries no target detail`);
        } else {
          check(row.targetId >= 0 && row.targetObjectId >= 0, `${name}: targeted row ${slot} node ids`);
          check(row.targetX >= 0 && row.targetY >= 0, `${name}: targeted row ${slot} node position`);
        }
      } else {
        checkEq([row.owner, row.objectId, row.targetId, row.targetObjectId],
          [-1, -1, -1, -1], `${name}: redacted row ${slot} int sentinels`);
        checkEq([row.x, row.y, row.heldFood, row.heldWood, row.heldStone, row.heldGold, row.heldBerries, row.targetX, row.targetY],
          [-1.0, -1.0, -1.0, -1.0, -1.0, -1.0, -1.0, -1.0, -1.0], `${name}: redacted row ${slot} float sentinels`);
      }
    });
  }
  const everTargets = new Set();
  for (const unit of o.units.values()) {
    if (unit.target !== undefined && unit.target >= 0) everTargets.add(unit.target);
  }
  for (const id of o.probedIds) {
    check(PINS.includes(id) || everTargets.has(id), `${name}: probes restricted to pins and their current targets (saw ${id})`);
  }
  for (const id of o.detailedUnitIds) {
    check(PINS.includes(id), `${name}: villager detail reads restricted to pinned IDs (saw ${id})`);
  }
  for (const id of o.detailedNodeIds) {
    check(id !== 99 && id !== 60, `${name}: foreign or own-building target never detail-read (saw ${id})`);
  }
  for (const q of o.playerQueries) checkEq(q, [1, 904], `${name}: class query is P1 villagers only`);
  for (const q of o.playerAttr) {
    checkEq(q[0], 1, `${name}: stock query is P1 only`);
    check([0, 1, 2, 3].includes(q[1]), `${name}: stock query is a banked storage id (saw ${q[1]})`);
  }
  for (const a of o.createCalls) checkEq(a, true, `${name}: append-only xsCreateFile(true)`);
  checkEq(o.closedWithoutOpen, false, `${name}: close always paired with an open`);
  checkEq(o.contextViolations.length, 0, `${name}: context 1 before open, -1 before close`);
  for (const msg of o.chat) check(FIXED_CHAT.has(msg), `${name}: fixed chat lines only ("${msg}")`);
}

const scenarios = [];
function scenario(name, fn) {
  fn();
  scenarios.push(name);
  console.log(`[PASS] ${name}`);
}

scenario('source structure guards', () => { /* checks ran at load time above */ });

scenario('clean full run (181 frames, markers, per-second actual stamps, per-storage carry, gaia targets)', () => {
  const { o, mocks } = makeMock();
  gatherWorld(o);
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 181));
  invariants('clean', o);
  checkEq(o.sessions.length, 181, 'one open+close session per sample');
  for (const s of o.sessions) {
    check(s.closed === true && s.count === FIELDS_PER_FRAME, `clean: session ${s.ordinal} closed with a full frame`);
  }
  checkEq(o.playerQueries.length, 1, 'class queried once at pin, never re-queried (no substitution)');
  const d = decode(o);
  checkEq(d.complete, 181, '181 committed frames');
  checkEq(d.remainder, 0, 'no partial tail');
  d.frames.forEach((f, i) => {
    checkEq(f.magic, 349101, `clean frame ${i}: magic`);
    checkEq(f.seq, i, `clean frame ${i}: contiguous seq`);
    checkEq(f.stamp, i, `clean frame ${i}: actually observed per-second stamp`);
    checkEq(f.bankedFood, 200.0, `clean frame ${i}: banked food`);
    checkEq(f.bankedWood, 175.0, `clean frame ${i}: banked wood`);
    checkEq(f.bankedStone, 100.0, `clean frame ${i}: banked stone`);
    checkEq(f.bankedGold, 150.0, `clean frame ${i}: banked gold`);
    checkEq(f.rows.map((r) => r.pinnedId), PINS, `clean frame ${i}: pinned IDs`);
    f.rows.forEach((r) => { checkEq(r.status, 1, `clean frame ${i}: status`); });
  });
  const f0 = d.frames[0];
  checkEq(f0.rows[0], { pinnedId: 10, status: 1, owner: 1, objectId: 83, targetId: 50, targetObjectId: 66,
    x: 10.0, y: 10.0, heldFood: 0.0, heldWood: 0.0, heldStone: 0.0, heldGold: 4.0, heldBerries: 0.0,
    targetX: 9.0, targetY: 11.5 }, 'clean: row 0 field values (gold miner on a gaia gold mine)');
  checkEq(f0.rows[2].heldStone, 7.5, 'clean: stone held stays in the stone slot');
  checkEq(f0.rows[2].heldGold, 0.0, 'clean: stone miner carries no gold');
  checkEq(f0.rows[4].heldBerries, 2.25, 'clean: berries held stays in storage slot 16');
  checkEq(f0.rows[4].heldFood, 0.0, 'clean: berry forager carries nothing in the banked-food slot');
  checkEq(f0.rows[4].targetObjectId, 59, 'clean: berry forager targets the forage bush object');
  checkEq(f0.rows[6].heldWood, 10.0, 'clean: lumberjack carry');
  checkEq(f0.rows[1].objectId, 212, 'clean: female villager object id preserved');
  checkEq(o.chat.filter((c) => c === CHAT.STARTUP).length, 1, 'startup line once');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'seq 0 marker');
  checkEq(o.chat.includes(CHAT.MARK90), true, 'seq 90 marker');
  checkEq(o.chat.includes(CHAT.MARK180), true, 'seq 180 marker');
  checkEq(o.chat.some((c) => c.startsWith('OEL349G FAILURE')), false, 'no failure line');
  checkEq(probe.state().finished, true, 'run finished');
});

scenario('pinned villager death and conversion (no substitution, no detail)', () => {
  const { o, mocks } = makeMock();
  gatherWorld(o);
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 50));
  o.units.get(17).exists = false; // pinned villager dies
  o.units.get(15).owner = 2;     // pinned villager converted away
  drive(probe, o, range(51, 181));
  invariants('death-convert', o);
  const d = decode(o);
  checkEq(d.complete, 181, 'run continues to 181 frames');
  checkEq(d.remainder, 0, 'no partial tail');
  d.frames.forEach((f, i) => {
    checkEq(f.rows.map((r) => r.pinnedId), PINS, `death-convert frame ${i}: pins never substituted`);
  });
  const before = d.frames[50];
  const after = d.frames[51];
  checkEq(after.rows[7].status, 0, 'dead villager status 0');
  checkEq(after.rows[5].status, 2, 'converted villager status 2');
  checkEq([after.rows[5].owner, after.rows[5].objectId, after.rows[5].targetId, after.rows[5].targetObjectId],
    [-1, -1, -1, -1], 'converted villager: no int detail, foreign owner never recorded');
  checkEq([after.rows[5].x, after.rows[5].y, after.rows[5].heldGold, after.rows[5].targetX, after.rows[5].targetY],
    [-1.0, -1.0, -1.0, -1.0, -1.0], 'converted villager: no float detail');
  checkEq([after.rows[7].owner, after.rows[7].objectId, after.rows[7].heldWood, after.rows[7].targetX],
    [-1, -1, -1.0, -1.0], 'dead villager: no detail');
  checkEq(before.rows[5].status, 1, 'frame before the switch still status 1');
  checkEq(o.chat.includes(CHAT.MARK180), true, 'run still completes');
  checkEq(probe.state().finished, true, 'run finished');
});

scenario('missing, foreign, own-building and gaia targets are told apart without disclosure', () => {
  const runWithTargets = (targets) => {
    const { o, mocks } = makeMock();
    gatherWorld(o, { targets });
    const probe = loadProbe(mocks);
    drive(probe, o, range(0, 181));
    invariants(`targets ${targets.join('/')}`, o);
    return { o, d: decode(o), probe };
  };
  const missing = runWithTargets([-1, 50, 51, 51, 52, 52, 53, 53]);
  const foreign = runWithTargets([99, 50, 51, 51, 52, 52, 53, 53]);
  const ownBuilding = runWithTargets([60, 50, 51, 51, 52, 52, 53, 53]);
  const gaia = runWithTargets([50, 50, 51, 51, 52, 52, 53, 53]);
  checkEq(missing.d.complete, 181, 'missing-target run completes');
  checkEq(missing.d.frames[0].rows[0].targetId, -1, 'no target records no node');
  for (const run of [foreign, ownBuilding]) {
    checkEq(run.o.file, missing.o.file, 'foreign or own-building target stream is byte-identical to no target');
    checkEq(run.o.chat, missing.o.chat, 'same diagnostics as missing target');
    // probedIds legitimately differ: existence and owner of the candidate
    // target are read to decide redaction. What must never happen is a
    // detail read (position/object id) of a non-gaia target.
  }
  check(foreign.o.detailedNodeIds.every((id) => id !== 99), 'foreign unit 99 never detail-read');
  check(ownBuilding.o.detailedNodeIds.every((id) => id !== 60), 'own building 60 never detail-read');
  checkEq(gaia.d.frames[0].rows[0].targetId, 50, 'gaia target is recorded');
  checkEq(gaia.d.frames[0].rows[0].targetObjectId, 66, 'gaia gold mine object id recorded');
  check(gaia.o.detailedNodeIds.includes(50), 'the gaia node position was read');
});

scenario('gaia target vanishing mid-run (depleted node) records nothing further', () => {
  const { o, mocks } = makeMock();
  gatherWorld(o);
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 60));
  o.units.get(50).exists = false; // the gold mine depletes
  drive(probe, o, range(61, 181));
  invariants('node-gone', o);
  const d = decode(o);
  checkEq(d.complete, 181, 'run continues after the node vanishes');
  checkEq(d.frames[60].rows[0].targetId, 50, 'the last frame before depletion still names the node');
  checkEq(d.frames[61].rows[0].targetId, -1, 'after depletion no target is recorded');
  checkEq(d.frames[61].rows[0].targetObjectId, -1, 'no stale node object id');
  checkEq(d.frames[61].rows[0].targetX, -1.0, 'no stale node position');
  checkEq(d.frames[61].rows[0].status, 1, 'the villager itself is still live');
  checkEq(o.chat.includes(CHAT.MARK180), true, 'run still completes');
});

scenario('delayed scheduler (actual observed stamps, no catch-up, no invented past)', () => {
  const { o, mocks } = makeMock();
  gatherWorld(o);
  const probe = loadProbe(mocks);
  drive(probe, o, [2, 3, 4, 9, 10, 11]);
  invariants('delayed', o);
  const d = decode(o);
  checkEq(d.frames.length, 6, 'one frame per tick, no burst catch-up');
  checkEq(d.frames.map((f) => f.seq), [0, 1, 2, 3, 4, 5], 'contiguous seq despite the gap');
  checkEq(d.frames.map((f) => f.stamp), [2, 3, 4, 9, 10, 11], 'stamps are the actually observed seconds, gap preserved, never invented past times');
  d.frames.forEach((f, i) => {
    if (i > 0) check(f.stamp > d.frames[i - 1].stamp, `delayed frame ${i}: stamps strictly increase`);
  });
  checkEq(d.remainder, 0, 'no partial tail');
  checkEq(o.chat.some((c) => c.startsWith('OEL349G FAILURE')), false, 'a late scheduler is not a failure');
  checkEq(probe.state().finished, false, 'run is incomplete, not failed');
});

scenario('file open failure (latch, disarm, no frames)', () => {
  const { o, mocks } = makeMock();
  gatherWorld(o);
  o.failCreate = true;
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 5));
  invariants('create-fail', o);
  checkEq(o.createCalls.length, 1, 'no retry after the open failure');
  checkEq(o.sessions.length, 0, 'no session was opened');
  checkEq(o.file.length, 0, 'nothing written');
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'file failure diagnostic once');
  checkEq(o.chat.includes(CHAT.MARK0), false, 'no success marker');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('write fault at first field (stop immediately, latch, disarm)', () => {
  const { o, mocks } = makeMock();
  gatherWorld(o);
  o.failWriteAt = { session: 5, index: 0 };
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 190));
  invariants('fault-first', o);
  checkEq(o.sessions.length, 6, 'no sessions after the faulted frame');
  checkEq(o.sessions[5].attempts, 1, 'first failed write stopped all subsequent field writes immediately');
  checkEq(o.sessions[5].count, 0, 'nothing committed for the faulted frame');
  checkEq(o.writeAttempts, 5 * FIELDS_PER_FRAME + 1, 'no write attempts after the latch');
  const d = decode(o);
  checkEq(d.complete, 5, 'five complete frames remain');
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'failure diagnostic once');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'pre-fault marker stands');
  checkEq(o.chat.includes(CHAT.MARK90), false, 'no later success marker');
  checkEq(o.chat.includes(CHAT.MARK180), false, 'no later success marker');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('write fault mid frame (truncated stream, no seq-90 marker)', () => {
  const { o, mocks } = makeMock();
  gatherWorld(o);
  o.failWriteAt = { session: 90, index: 14 };
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 200));
  invariants('fault-mid', o);
  checkEq(o.sessions.length, 91, 'no sessions after the faulted frame');
  checkEq(o.sessions[90].attempts, 15, 'writes stopped immediately at the fault');
  checkEq(o.sessions[90].count, 14, 'partial frame committed');
  const d = decode(o);
  checkEq(d.complete, 90, 'ninety complete frames decode cleanly');
  checkEq(d.remainder, 14, 'truncated final frame: tail is not a whole frame');
  d.frames.forEach((f, i) => {
    checkEq(f.seq, i, `fault-mid frame ${i}: seq contiguous before the fault`);
  });
  checkEq(o.chat.includes(CHAT.MARK0), true, 'pre-fault marker stands');
  checkEq(o.chat.includes(CHAT.MARK90), false, 'no marker for the faulted frame');
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'failure diagnostic once');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('write fault at last field of last frame (never accepted)', () => {
  const { o, mocks } = makeMock();
  gatherWorld(o);
  o.failWriteAt = { session: 180, index: 126 };
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 200));
  invariants('fault-last', o);
  checkEq(o.sessions.length, 181, 'no sessions after the faulted frame');
  checkEq(o.sessions[180].attempts, FIELDS_PER_FRAME, 'all 127 fields attempted, fault at the last');
  checkEq(o.sessions[180].count, 126, 'one field missing: incomplete stream');
  const d = decode(o);
  checkEq(d.complete, 180, '180 complete frames');
  checkEq(d.remainder, 126, 'truncated tail');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'early marker stands');
  checkEq(o.chat.includes(CHAT.MARK90), true, 'middle marker stands');
  checkEq(o.chat.includes(CHAT.MARK180), false, 'NO success marker for an incomplete last frame');
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'failure diagnostic instead');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('close failure mid run (full frame written but not accepted)', () => {
  const { o, mocks } = makeMock();
  gatherWorld(o);
  o.failCloseAt = 3;
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 10));
  invariants('close-fail', o);
  checkEq(o.sessions.length, 4, 'no sessions after the failed close');
  checkEq(o.sessions[3].count, FIELDS_PER_FRAME, 'all fields were written');
  checkEq(o.sessions[3].closed, false, 'close failed');
  const d = decode(o);
  checkEq(d.complete, 3, 'the unaccepted frame is not counted as success');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'pre-fault marker stands');
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'failure diagnostic once');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('close failure at last frame (no success marker)', () => {
  const { o, mocks } = makeMock();
  gatherWorld(o);
  o.failCloseAt = 180;
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 200));
  invariants('close-fail-last', o);
  checkEq(o.sessions[180].closed, false, 'last close failed');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'early marker stands');
  checkEq(o.chat.includes(CHAT.MARK90), true, 'middle marker stands');
  checkEq(o.chat.includes(CHAT.MARK180), false, 'close failure at the last frame is not accepted');
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'failure diagnostic instead');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('startup timeout (bounded wait, nothing ever written)', () => {
  const { o, mocks } = makeMock();
  o.arrayContents = [10, 11, 12, 13, 14, 15, 16]; // only seven villagers ever available
  for (let i = 10; i <= 16; i += 1) {
    o.units.set(i, { exists: true, owner: 1, objectId: 83, pos: { x: 1.5, y: 2.5 }, held: {}, target: -1 });
  }
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 301));
  invariants('timeout', o);
  checkEq(o.createCalls.length, 0, 'no file was ever opened');
  checkEq(o.file.length, 0, 'nothing written');
  checkEq(o.arrays.size, 1, 'the query array handle is reused, not recreated');
  checkEq(o.probedIds.length, 0, 'no candidate was ever probed (size guard first)');
  checkEq(o.chat.filter((c) => c === CHAT.TIMEOUT).length, 1, 'timeout diagnostic exactly once');
  checkEq(o.chat.includes(CHAT.MARK0), false, 'no success marker');
  checkEq(probe.state().finished, true, 'disarmed');
});

console.log(`gather_checks: ${passed} checks passed across ${scenarios.length} scenarios`);
console.log('gather_checks: mock-level validation only - no claim about the game engine, byte order, native availability, file naming, buffering or target-id semantics');
