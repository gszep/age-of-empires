#!/usr/bin/env node
// probe_checks.mjs - targeted negative and invariant checks for
// OEL349Probe.xs (issue #349).
//
// What this does: loads the ACTUAL probe source, mechanically translates
// its XS subset to JavaScript, executes the translated probe functions
// against fault-injectable mock XS APIs, and asserts the reviewed defect
// classes stay fixed:
//   1. no target reads: the reserved slot is always int -1, even for
//      a current pin or a stale reference to a converted or dead pin;
//   2. delayed scheduler: frames carry the actually observed game second,
//      never an invented scheduled/past time, with no catch-up bursts;
//   3. first/mid/last write fault: a failed write stops all subsequent
//      field writes immediately, latches failure, disarms the sampler
//      and emits no success marker;
//   4. truncated frame: a faulted frame commits fewer than 28 fields and
//      nothing is appended after it;
//   5. failed close (and create): never accepted, not even at the last
//      frame; no success marker;
//   plus invariants: permanent pinning with no substitution, status 0/2
//      rows carry no foreign detail, append-only xsCreateFile(true),
//      P1-only queries, fixed chat lines, bounded startup timeout,
//      open/close pairing and context-player ordering.
//
// What this does NOT do: it makes NO claim about the real game engine,
// native function availability, byte order, file naming, buffering or
// rule scheduling. Mock writes are typed records, not bytes; byte order
// remains a live-game canary item. xs-check separately validates real XS
// syntax and typing. No dependencies; node builtins only.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const XS_PATH = join(HERE, 'OEL349Probe.xs');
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
  STARTUP: 'OEL349: single-player telemetry probe active; waiting for 3 P1 villagers (class 904).',
  MARK0: 'OEL349: sample 0 written; telemetry run started.',
  MARK90: 'OEL349: sample 90 written; run halfway.',
  MARK180: 'OEL349: sample 180 written; telemetry run finished. Corroborate externally.',
  TIMEOUT: 'OEL349 FAILURE: 3 P1 villagers (class 904) not available within 300 game seconds; no telemetry written.',
  FILEFAIL: 'OEL349 FAILURE: telemetry file error; sampling stopped.',
};
const FIXED_CHAT = new Set(Object.values(CHAT));

// ---- structural guards on the actual source ----
const codeOnly = xs.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

check(xs.includes('*** SINGLE PLAYER ONLY. ***'), 'single-player label present');
check(/^rule OEL349Sampler active minInterval 1$/m.test(xs), 'rule uses the engine syntax verified by xs-check');
check(codeOnly.includes('bool OEL349WriteSample(int seq = 0)'), 'WriteSample takes only seq; the frame time is observed inside');
check(!/\bxs\w*target\w*/i.test(codeOnly), 'no target API, even for a pinned actor');
check(!/&&|\|\|/.test(codeOnly), 'no short-circuit chains in probe source');
const MUTATING = /\b(xsSetPlayerAttribute|xsEffectAmount|xsCreateUnit|xsRemoveUnit|xsSetUnitHitpoints|xsSetUnitBuildPoints|xsSetUnitAttributeHeld|xsSetUnitCharge|xsSetUnitPosition|xsTaskAmount|xsTask|xsRemoveTask|xsResetTaskAmount|xsModifyObjectTasks|xsModifyUnitTasks|xsResearchTechnology|xsSetDiplomacy|xsDeclareVictory|xsSendChat|xsGetRandomNumber|xsGetRandomNumberLH|xsGetRandomNumberMax|xsSetTriggerVariable|xsTriggerVariable|xsWriteString|xsWriteVector|xsSetRuleMinInterval\w*|xsSetRulePriority\w*|xsEnableRule\w*|xsDisableRule\w*|xsDisableSelf|xsEnableRuleGroup|xsDisableRuleGroup|xsGetPlayerName|xsGetUnitName|xsGetObjectName|xsGetTechName|xsSetColorMood|xsPlaySound|xsDisplayInstructions|xsDisplayTimer)\b/;
check(!MUTATING.test(codeOnly), 'no mutating/RNG/network/name/rule-control calls in probe source');
const createSites = codeOnly.match(/xsCreateFile\(/g) ?? [];
checkEq(createSites.length, 1, 'exactly one xsCreateFile call site');
check(codeOnly.includes('xsCreateFile(true)'), 'the only create call appends (true)');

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
  'cAttributeWood', 'xsChatData', 'xsGetGameTime', 'xsSetContextPlayer',
  'xsPlayerAttribute', 'xsGetPlayerUnitIds', 'xsArrayGetSize', 'xsArrayGetInt',
  'xsDoesUnitExist', 'xsGetUnitOwner', 'xsGetUnitObjectId', 'xsGetUnitPosition',
  'xsGetUnitAttributeHeld', 'xsVectorGetX', 'xsVectorGetY',
  'xsCreateFile', 'xsWriteInt', 'xsWriteFloat', 'xsCloseFile',
]);
for (const name of referenced) {
  check(ALLOWED.has(name), `referenced function ${name} is in the documented allowlist`);
}

// ---- mock XS environment ----
function makeMock() {
  const o = {
    t: 0,
    stock: 200.0,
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
    probedUnitIds: [],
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
  const details = (id) => {
    o.probedUnitIds.push(id);
    const unit = o.units.get(id);
    assert.ok(unit?.exists && unit.owner === 1, `invalid detail query for unit ${id}`);
    return unit;
  };
  const mocks = {
    cAttributeWood: 1,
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
    xsDoesUnitExist: (unitId) => { o.probedUnitIds.push(unitId); return o.units.get(unitId)?.exists ?? false; },
    xsGetUnitOwner: (unitId) => { o.probedUnitIds.push(unitId); return o.units.get(unitId)?.owner ?? -1; },
    xsGetUnitObjectId: (id) => details(id).objectId,
    xsGetUnitPosition: (id) => details(id).pos,
    xsGetUnitAttributeHeld: (id) => details(id).wood,
    xsVectorGetX: (v) => v.x,
    xsVectorGetY: (v) => v.y,
    xsPlayerAttribute: (playerId, resourceId) => { o.playerAttr.push([playerId, resourceId]); return o.stock; },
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
  const body = `${js}\nreturn { tick: OEL349Tick, main: main, state: function() { return { seq: oel349Seq, finished: oel349Finished, lastStamp: oel349LastStamp, pins: [oel349Pin0, oel349Pin1, oel349Pin2] }; } };`;
  const factory = new Function(...referenced, body);
  return factory(...referenced.map((n) => mocks[n]));
}

// P1 villager world: 10, 11, 12 are the first three the class query
// reports (the pinned set); 13, 14 are extra P1 villagers; 99 is a live
// foreign (player 2) unit that must never be probed or recorded.
function villagers(o, opts = {}) {
  o.arrayContents = [10, 11, 12, 13, 14];
  o.units.set(10, { exists: true, owner: 1, objectId: 83, pos: { x: 1.5, y: 2.5 }, wood: 3.0, target: opts.target ?? -1 });
  o.units.set(11, { exists: true, owner: 1, objectId: 83, pos: { x: 3.5, y: 4.5 }, wood: 0.0, target: 10 });
  o.units.set(12, { exists: true, owner: 1, objectId: 212, pos: { x: 5.5, y: 6.5 }, wood: 7.0, target: -1 });
  o.units.set(13, { exists: true, owner: 1, objectId: 83, pos: { x: 7.5, y: 8.5 }, wood: 0.0, target: -1 });
  o.units.set(14, { exists: true, owner: 1, objectId: 83, pos: { x: 9.5, y: 10.5 }, wood: 0.0, target: -1 });
  o.units.set(99, { exists: true, owner: 2, objectId: 4, pos: { x: 0.5, y: 0.5 }, wood: 0.0, target: -1 });
}

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
function drive(probe, o, times) {
  for (const t of times) {
    o.t = t;
    probe.tick();
  }
}

const FIELDS_PER_FRAME = 28; // 18 ints + 10 floats = 112 bytes
function rowOf(r, off) {
  return { pinnedId: r[off], status: r[off + 1], owner: r[off + 2], objectId: r[off + 3], targetId: r[off + 4], x: r[off + 5], y: r[off + 6], wood: r[off + 7] };
}
function decode(o) {
  const total = o.file.length;
  const complete = Math.floor(total / FIELDS_PER_FRAME);
  const frames = [];
  for (let i = 0; i < complete; i += 1) {
    const r = o.file.slice(i * FIELDS_PER_FRAME, i * FIELDS_PER_FRAME + FIELDS_PER_FRAME).map((w) => w.v);
    frames.push({ magic: r[0], seq: r[1], stamp: r[2], stock: r[3], rows: [rowOf(r, 4), rowOf(r, 12), rowOf(r, 20)] });
  }
  return { frames, complete, remainder: total - complete * FIELDS_PER_FRAME };
}

function invariants(name, o) {
  for (let i = 0; i < o.file.length; i += FIELDS_PER_FRAME) {
    for (const slot of [8, 16, 24]) {
      if (i + slot < o.file.length) {
        checkEq(o.file[i + slot], { type: 'int', v: -1 }, `${name}: reserved field ${i + slot}`);
      }
    }
  }
  for (const id of o.probedUnitIds) {
    check(id === 10 || id === 11 || id === 12, `${name}: unit queries restricted to pinned IDs (saw ${id})`);
  }
  for (const q of o.playerQueries) checkEq(q, [1, 904], `${name}: class query is P1 villagers only`);
  for (const q of o.playerAttr) checkEq(q, [1, 1], `${name}: stock query is P1 wood only`);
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

scenario('clean full run (181 frames, markers, per-second actual stamps)', () => {
  const { o, mocks } = makeMock();
  villagers(o);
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
    checkEq(f.magic, 349001, `clean frame ${i}: magic`);
    checkEq(f.seq, i, `clean frame ${i}: contiguous seq`);
    checkEq(f.stamp, i, `clean frame ${i}: actually observed per-second stamp`);
    checkEq(f.stock, 200.0, `clean frame ${i}: stock`);
    checkEq(f.rows.map((r) => r.pinnedId), [10, 11, 12], `clean frame ${i}: pinned IDs`);
    f.rows.forEach((r) => { checkEq(r.status, 1, `clean frame ${i}: status`); });
  });
  const f0 = d.frames[0];
  checkEq(f0.rows[0], { pinnedId: 10, status: 1, owner: 1, objectId: 83, targetId: -1, x: 1.5, y: 2.5, wood: 3.0 }, 'clean: row 0 field values');
  checkEq(f0.rows[1].targetId, -1, 'clean: even a current P1 pin is redacted');
  checkEq(f0.rows[2].objectId, 212, 'clean: row 2 objectId');
  checkEq(o.chat.filter((c) => c === CHAT.STARTUP).length, 1, 'startup line once');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'seq 0 marker');
  checkEq(o.chat.includes(CHAT.MARK90), true, 'seq 90 marker');
  checkEq(o.chat.includes(CHAT.MARK180), true, 'seq 180 marker');
  checkEq(o.chat.some((c) => c.startsWith('OEL349 FAILURE')), false, 'no failure line');
  checkEq(probe.state().finished, true, 'run finished');
});

function runAfterLoss(target = -1, reuse = false) {
  const { o, mocks } = makeMock();
  villagers(o);
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 50));
  o.units.get(12).exists = false; // pinned villager dies
  o.units.get(11).owner = 2;     // pinned villager converted away
  o.units.get(10).target = target;
  drive(probe, o, [51]);
  // Model a stale reference now naming a different P2 unit, not native ID semantics.
  if (reuse) o.units.set(12, { ...o.units.get(99) });
  drive(probe, o, range(52, 181));
  invariants('death-convert', o);
  return { o, probe };
}

scenario('pinned villager death and conversion (no substitution, no foreign detail)', () => {
  const { o, probe } = runAfterLoss();
  const d = decode(o);
  checkEq(d.complete, 181, 'run continues to 181 frames');
  checkEq(d.remainder, 0, 'no partial tail');
  d.frames.forEach((f, i) => {
    checkEq(f.rows.map((r) => r.pinnedId), [10, 11, 12], `death-convert frame ${i}: pins never substituted`);
  });
  const before = d.frames[50];
  const after = d.frames[51];
  checkEq(after.rows[0].status, 1, 'surviving pinned villager still status 1');
  checkEq(after.rows[1].status, 2, 'converted villager status 2');
  checkEq([after.rows[1].owner, after.rows[1].objectId, after.rows[1].targetId, after.rows[1].x, after.rows[1].y, after.rows[1].wood],
    [-1, -1, -1, -1, -1, -1], 'converted villager: all six remaining fields are the sentinel, foreign owner never recorded');
  checkEq(after.rows[2].status, 0, 'dead villager status 0');
  checkEq([after.rows[2].owner, after.rows[2].objectId, after.rows[2].targetId, after.rows[2].x, after.rows[2].y, after.rows[2].wood],
    [-1, -1, -1, -1, -1, -1], 'dead villager: all six remaining fields are the sentinel');
  checkEq(before.rows[1].status, 1, 'frame before the switch still status 1');
  checkEq(o.chat.includes(CHAT.MARK180), true, 'run still completes');
  checkEq(probe.state().finished, true, 'run finished');
});

scenario('survivor retargeted to converted, dead or reused pin (no disclosure)', () => {
  const missing = runAfterLoss(-1, true).o;
  const converted = runAfterLoss(11, true).o;
  const dead = runAfterLoss(12, true).o;
  const frames = decode(missing).frames;
  checkEq(frames.length, 181, 'retarget control completes');
  checkEq(frames[51].rows.map((r) => r.status), [1, 2, 0], 'sample 51: survivor, conversion, death');
  checkEq(frames[52].rows[2], { ...frames[51].rows[2], status: 2 }, 'reused number reveals no P2 details');
  checkEq([converted, dead].map((o) => decode(o).frames[51].rows[0].targetId),
    [-1, -1], 'sample 51: survivor 10 targeting converted 11 or dead 12');
  for (const o of [converted, dead]) {
    checkEq(o.file, missing.file, 'identical typed streams before and after reference reuse');
    checkEq(o.chat, missing.chat, 'identical diagnostics');
    checkEq(o.probedUnitIds, missing.probedUnitIds, 'identical unit queries');
  }
});

scenario('missing, foreign, non-pinned and current P1 pin targets are indistinguishable', () => {
  const runWithTarget = (target) => {
    const { o, mocks } = makeMock();
    villagers(o, { target });
    const probe = loadProbe(mocks);
    drive(probe, o, range(0, 181));
    invariants(`target ${target}`, o);
    return { o, d: decode(o) };
  };
  const absent = runWithTarget(-1);
  const foreign = runWithTarget(99);
  const nonPinned = runWithTarget(13);
  const pinned = runWithTarget(12);
  checkEq(absent.d.complete, 181, 'absent-target run completes');
  for (const { o } of [foreign, nonPinned, pinned]) {
    checkEq(o.file, absent.o.file, 'same typed stream as missing target');
    checkEq(o.chat, absent.o.chat, 'same diagnostics as missing target');
    checkEq(o.probedUnitIds, absent.o.probedUnitIds, 'same unit queries as missing target');
  }
  check(foreign.o.probedUnitIds.every((id) => id !== 99), 'foreign unit 99 never probed');
  check(nonPinned.o.probedUnitIds.every((id) => id !== 13), 'non-pinned P1 unit 13 never probed');
});

scenario('delayed scheduler (actual observed stamps, no catch-up, no invented past)', () => {
  const { o, mocks } = makeMock();
  villagers(o);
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
  checkEq(o.chat.some((c) => c.startsWith('OEL349 FAILURE')), false, 'a late scheduler is not a failure');
  checkEq(probe.state().finished, false, 'run is incomplete, not failed');
});

scenario('file open failure (latch, disarm, no frames)', () => {
  const { o, mocks } = makeMock();
  villagers(o);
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
  villagers(o);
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
  villagers(o);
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
  villagers(o);
  o.failWriteAt = { session: 180, index: 27 };
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 200));
  invariants('fault-last', o);
  checkEq(o.sessions.length, 181, 'no sessions after the faulted frame');
  checkEq(o.sessions[180].attempts, FIELDS_PER_FRAME, 'all 28 fields attempted, fault at the last');
  checkEq(o.sessions[180].count, 27, 'one field missing: incomplete stream');
  const d = decode(o);
  checkEq(d.complete, 180, '180 complete frames');
  checkEq(d.remainder, 27, 'truncated tail');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'early marker stands');
  checkEq(o.chat.includes(CHAT.MARK90), true, 'middle marker stands');
  checkEq(o.chat.includes(CHAT.MARK180), false, 'NO success marker for an incomplete last frame');
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'failure diagnostic instead');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('close failure mid run (full frame written but not accepted)', () => {
  const { o, mocks } = makeMock();
  villagers(o);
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
  villagers(o);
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
  o.arrayContents = [10]; // only one villager ever available
  o.units.set(10, { exists: true, owner: 1, objectId: 83, pos: { x: 1.5, y: 2.5 }, wood: 0.0, target: -1 });
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 301));
  invariants('timeout', o);
  checkEq(o.createCalls.length, 0, 'no file was ever opened');
  checkEq(o.file.length, 0, 'nothing written');
  checkEq(o.arrays.size, 1, 'the query array handle is reused, not recreated');
  checkEq(o.probedUnitIds.length, 0, 'no candidate was ever probed (size guard first)');
  checkEq(o.chat.filter((c) => c === CHAT.TIMEOUT).length, 1, 'timeout diagnostic exactly once');
  checkEq(o.chat.includes(CHAT.MARK0), false, 'no success marker');
  checkEq(probe.state().finished, true, 'disarmed');
});

console.log(`probe_checks: ${passed} checks passed across ${scenarios.length} scenarios`);
console.log('probe_checks: mock-level validation only - no claim about the game engine, byte order, native availability, file naming or buffering');
