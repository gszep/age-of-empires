#!/usr/bin/env node
// probe_checks_arabia.mjs - targeted negative and invariant checks for
// OEL349ArabiaProbe.xs (issue #349). Sibling of probe_checks.mjs; same
// approach against the Arabia opening-geometry probe.
//
// What this does: loads the ACTUAL probe source, mechanically translates
// its XS subset to JavaScript, executes the translated probe functions
// against fault-injectable mock XS APIs, and asserts the reviewed defect
// classes stay fixed:
//   1. geometry honesty: the five-nearest tree list is sorted ascending
//      with sentinels only at the tail, the straggler count only counts
//      trees within the 8.0-tile band, the woodline is only a tree
//      beyond that band, and livestock combines Gaia and P1 owners;
//   2. missing reference point: a frame without a P1 Town Center
//      carries sentinel distances and zero counts, never stale or
//      invented geometry, and the run still completes;
//   3. delayed scheduler: frames carry the actually observed game
//      second, never an invented scheduled/past time, with no
//      catch-up bursts; sampling starts at observed tick 1;
//   4. first/mid/last write fault: a failed write stops all subsequent
//      field writes immediately, latches failure, disarms the sampler
//      and emits no success marker;
//   5. truncated frame: a faulted frame commits fewer than 21 fields
//      and nothing is appended after it;
//   6. failed close (and create): never accepted, not even at the last
//      frame; no success marker;
//   plus invariants: P1+Gaia-only queries with only the provenance-backed
//   class ids, guarded unit access, append-only xsCreateFile(true),
//   fixed chat lines, bounded startup timeout, open/close pairing and
//   context-player ordering, and no short-circuit chains (the source
//   contains no && or || at all).
//
// What this does NOT do: it makes NO claim about the real game engine,
// native function availability, byte order, file naming, buffering or
// rule scheduling. Mock writes are typed records, not bytes; byte order
// remains a live-game canary item (validate_arabia.mjs checks it
// post-exit). No dependencies; node builtins only.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const XS_PATH = join(HERE, 'OEL349ArabiaProbe.xs');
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
function checkClose(actual, expected, msg, eps = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= eps, `${msg} (got ${actual}, want ${expected})`);
  passed += 1;
}

// Fixed chat lines (must match the .xs exactly).
const CHAT = {
  STARTUP: 'OEL349A: single-player Arabia opening-geometry probe active; waiting for P1 Town Center (unit 109).',
  MARK0: 'OEL349A: sample 0 written; opening-geometry run started.',
  MARK9: 'OEL349A: sample 9 written; opening-geometry run finished. Corroborate externally.',
  TIMEOUT: 'OEL349A FAILURE: P1 Town Center (unit 109) not available within 120 game seconds; no telemetry written.',
  FILEFAIL: 'OEL349A FAILURE: telemetry file error; sampling stopped.',
};
const FIXED_CHAT = new Set(Object.values(CHAT));

// ---- structural guards on the actual source ----
const codeOnly = xs.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');

check(xs.includes('*** SINGLE PLAYER ONLY. ***'), 'single-player label present');
check(/^rule OEL349ArabiaSampler active minInterval 1$/m.test(xs), 'rule uses the engine syntax verified against the shipped Effects.xs');
check(codeOnly.includes('bool OEL349AWriteSample(int seq = 0)'), 'WriteSample takes only seq; the frame time is observed inside');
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
      .replace(/^(?:int|bool|float) (\w+) = (.*);$/, 'var $1 = $2;')
      .replace(/^(?:void|bool|float) (\w+)\((.*)\) \{$/, 'function $1($2) {')
      .replace(/^(\s*)for \((\w+) = ([^;]+); < ([^)]+)\) \{$/, '$1for ($2 = $3; $2 < $4; $2 = $2 + 1) {')
      .replace(/^(\s*)(?:int|bool|float|string|vector) (\w+) = (.*);$/, '$1let $2 = $3;');
    if (/^function /.test(line)) {
      line = line.replace(/\b(?:int|bool|float|string|vector) (\w+)/g, '$1');
    }
    out.push(line);
  }
  const js = out.join('\n');
  assert.ok(!/\bextern\b/.test(js), 'translation left an extern token behind');
  assert.ok(!/^rule\b/m.test(js), 'translation left a rule token behind');
  assert.ok(!/; < /m.test(js), 'translation left an XS for-loop bound behind');
  return js;
}

const js = translate(xs);
const referenced = [...new Set([...js.matchAll(/\b(?:xs[A-Za-z0-9]+|sqrt)\b/g)].map((m) => m[0]))].sort();
const ALLOWED = new Set([
  'sqrt',
  'xsChatData', 'xsGetGameTime', 'xsSetContextPlayer',
  'xsGetPlayerUnitIds', 'xsArrayGetSize', 'xsArrayGetInt',
  'xsDoesUnitExist', 'xsGetUnitOwner', 'xsGetUnitObjectId', 'xsGetUnitPosition',
  'xsVectorGetX', 'xsVectorGetY', 'xsVectorSet',
  'xsCreateFile', 'xsWriteInt', 'xsWriteFloat', 'xsCloseFile',
]);
for (const name of referenced) {
  check(ALLOWED.has(name), `referenced function ${name} is in the documented allowlist`);
}

// ---- mock XS environment ----
function makeMock() {
  const o = {
    t: 0,
    units: new Map(),
    classArrays: new Map(),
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
    assert.ok(unit?.exists, `invalid detail query for unit ${id}`);
    return unit;
  };
  const mocks = {
    sqrt: Math.sqrt,
    xsVectorSet: (x, y, z) => ({ x, y, z }),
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
      o.arrays.set(id, (o.classArrays.get(`${playerId}:${classId}`) ?? []).slice());
      return id;
    },
    xsArrayGetSize: (id) => (o.arrays.get(id) ?? []).length,
    xsArrayGetInt: (id, index) => o.arrays.get(id)[index],
    xsDoesUnitExist: (unitId) => { o.probedUnitIds.push(unitId); return o.units.get(unitId)?.exists ?? false; },
    xsGetUnitOwner: (unitId) => { o.probedUnitIds.push(unitId); return o.units.get(unitId)?.owner ?? -1; },
    xsGetUnitObjectId: (id) => details(id).objectId,
    xsGetUnitPosition: (id) => details(id).pos,
    xsVectorGetX: (v) => v.x,
    xsVectorGetY: (v) => v.y,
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
  const body = `${js}\nreturn { tick: OEL349ATick, main: main, state: function() { return { seq: oel349aSeq, finished: oel349aFinished, lastStamp: oel349aLastStamp, startSec: oel349aStartSec }; } };`;
  const factory = new Function(...referenced, body);
  return factory(...referenced.map((n) => mocks[n]));
}

// Synthetic Arabia opening around a TC at (60, 60). Every distance is an
// exact double (axis-aligned integer offsets) so frame values assert
// exactly. Trees are deliberately listed out of order and include a
// duplicate distance and a tree exactly on the 8.0-tile band edge.
// Unit 299 is a foreign (player 2) sheep standing near the TC that no
// query ever returns: it must never be probed.
function arabia(o, opts = {}) {
  const treeList = opts.trees ?? [
    [101, 69, 60], // 9.0  beyond the band -> the woodline
    [102, 64, 60], // 4.0  straggler
    [103, 60, 75], // 15.0 far forest tree
    [104, 66, 60], // 6.0  straggler
    [105, 60, 67], // 7.0  straggler
    [106, 56, 60], // 4.0  duplicate-distance straggler
    [107, 95, 60], // 35.0 far forest tree
    [108, 68, 60], // 8.0  exactly on the band edge (<= 8.0 counts as straggler)
  ];
  o.classArrays.set('1:903', [500]);
  o.units.set(500, { exists: true, owner: 1, objectId: 109, pos: { x: 60, y: 60 } });
  o.classArrays.set('0:915', treeList.map(([id]) => id));
  for (const [id, x, y] of treeList) {
    o.units.set(id, { exists: true, owner: 0, objectId: 350, pos: { x, y } });
  }
  o.classArrays.set('0:958', [201, 202, 203]);
  o.units.set(201, { exists: true, owner: 0, objectId: 594, pos: { x: 70, y: 60 } }); // 10.0
  o.units.set(202, { exists: true, owner: 0, objectId: 594, pos: { x: 72, y: 60 } }); // 12.0
  o.units.set(203, { exists: true, owner: 0, objectId: 594, pos: { x: 85, y: 60 } }); // 25.0 outside the sheep band
  o.classArrays.set('1:958', [204]);
  o.units.set(204, { exists: true, owner: 1, objectId: 594, pos: { x: 69, y: 60 } }); // 9.0
  o.units.set(299, { exists: true, owner: 2, objectId: 594, pos: { x: 62, y: 60 } }); // foreign, never queried
  o.classArrays.set('0:907', [301, 302, 303, 304, 305, 306]);
  for (const id of [301, 302, 303, 304, 305, 306]) {
    o.units.set(id, { exists: true, owner: 0, objectId: 59, pos: { x: 72, y: 60 } }); // 12.0 x6
  }
  o.classArrays.set('0:948', [401, 402, 403, 404, 405, 406, 407]);
  for (const id of [401, 402, 403, 404, 405, 406, 407]) {
    o.units.set(id, { exists: true, owner: 0, objectId: 352, pos: { x: 74, y: 60 } }); // 14.0 x7
  }
  o.classArrays.set('0:908', [501, 502, 503, 504, 505]);
  for (const id of [501, 502, 503, 504, 505]) {
    o.units.set(id, { exists: true, owner: 0, objectId: 102, pos: { x: 76, y: 60 } }); // 16.0 x5
  }
}

const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
function drive(probe, o, times) {
  for (const t of times) {
    o.t = t;
    probe.tick();
  }
}

const FIELDS_PER_FRAME = 21; // 9 ints + 12 floats = 84 bytes
function decode(o) {
  const total = o.file.length;
  const complete = Math.floor(total / FIELDS_PER_FRAME);
  const frames = [];
  for (let i = 0; i < complete; i += 1) {
    const r = o.file.slice(i * FIELDS_PER_FRAME, i * FIELDS_PER_FRAME + FIELDS_PER_FRAME).map((w) => w.v);
    frames.push({
      magic: r[0], seq: r[1], stamp: r[2], tcStatus: r[3], tcX: r[4], tcY: r[5],
      stragglerCount: r[6], treeDist: [r[7], r[8], r[9], r[10], r[11]], woodline: r[12],
      sheepCount: r[13], sheepDist: r[14], berryCount: r[15], berryDist: r[16],
      goldCount: r[17], goldDist: r[18], stoneCount: r[19], stoneDist: r[20],
    });
  }
  return { frames, complete, remainder: total - complete * FIELDS_PER_FRAME };
}

function typesOf(o) {
  return o.file.map((w) => w.type);
}

function invariants(name, o) {
  const allowedIds = new Set();
  for (const ids of o.classArrays.values()) {
    for (const id of ids) allowedIds.add(id);
  }
  for (const id of o.probedUnitIds) {
    check(allowedIds.has(id), `${name}: unit queries restricted to class-enumerated ids (saw ${id})`);
  }
  for (const q of o.playerQueries) {
    const gaiaClass = q[0] === 0 && [915, 907, 948, 908, 958].includes(q[1]);
    const p1Class = q[0] === 1 && [903, 958].includes(q[1]);
    check(gaiaClass || p1Class, `${name}: queries restricted to Gaia resource/livestock classes and P1 building/livestock (saw ${q})`);
  }
  for (const a of o.createCalls) checkEq(a, true, `${name}: append-only xsCreateFile(true)`);
  checkEq(o.closedWithoutOpen, false, `${name}: close always paired with an open`);
  checkEq(o.contextViolations.length, 0, `${name}: context 1 before open, -1 before close`);
  for (const msg of o.chat) check(FIXED_CHAT.has(msg), `${name}: fixed chat lines only ("${msg}")`);
}

function expectCleanGeometry(name, frame, index) {
  checkEq(frame.magic, 349002, `${name} frame ${index}: magic`);
  checkEq(frame.seq, index, `${name} frame ${index}: contiguous seq`);
  checkEq(frame.stamp, 1 + index, `${name} frame ${index}: actually observed per-second stamp`);
  checkEq(frame.tcStatus, 1, `${name} frame ${index}: TC found`);
  checkEq([frame.tcX, frame.tcY], [60, 60], `${name} frame ${index}: TC position`);
  checkEq(frame.stragglerCount, 5, `${name} frame ${index}: five trees within the 8.0-tile band (4.0, 4.0, 6.0, 7.0, 8.0)`);
  checkEq(frame.treeDist, [4.0, 4.0, 6.0, 7.0, 8.0], `${name} frame ${index}: five nearest trees, ascending, duplicates kept`);
  checkEq(frame.woodline, 9.0, `${name} frame ${index}: nearest tree beyond the band (9.0), band-edge 8.0 not counted`);
  checkEq([frame.sheepDist, frame.sheepCount], [9.0, 3], `${name} frame ${index}: livestock nearest across Gaia (10.0) and P1 (9.0), within-band count 2+1`);
  checkEq([frame.berryDist, frame.berryCount], [12.0, 6], `${name} frame ${index}: berries`);
  checkEq([frame.goldDist, frame.goldCount], [14.0, 7], `${name} frame ${index}: gold`);
  checkEq([frame.stoneDist, frame.stoneCount], [16.0, 5], `${name} frame ${index}: stone`);
}

const scenarios = [];
function scenario(name, fn) {
  fn();
  scenarios.push(name);
  console.log(`[PASS] ${name}`);
}

scenario('source structure guards', () => { /* checks ran at load time above */ });

scenario('clean full run (10 frames, ticks 1..10, expected geometry)', () => {
  const { o, mocks } = makeMock();
  arabia(o);
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 15));
  invariants('clean', o);
  checkEq(o.sessions.length, 10, 'one open+close session per sample');
  for (const s of o.sessions) {
    check(s.closed === true && s.count === FIELDS_PER_FRAME, `clean: session ${s.ordinal} closed with a full frame`);
  }
  const d = decode(o);
  checkEq(d.complete, 10, 'ten committed frames');
  checkEq(d.remainder, 0, 'no partial tail');
  d.frames.forEach((f, i) => expectCleanGeometry('clean', f, i));
  const intFloat = ['int', 'int', 'int', 'int', 'float', 'float', 'int',
    'float', 'float', 'float', 'float', 'float', 'float',
    'int', 'float', 'int', 'float', 'int', 'float', 'int', 'float'];
  checkEq(typesOf(o).slice(0, FIELDS_PER_FRAME), intFloat, 'clean: typed field order');
  checkEq(o.chat.filter((c) => c === CHAT.STARTUP).length, 1, 'startup line once');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'seq 0 marker');
  checkEq(o.chat.includes(CHAT.MARK9), true, 'seq 9 marker');
  checkEq(o.chat.some((c) => c.startsWith('OEL349A FAILURE')), false, 'no failure line');
  checkEq(probe.state().finished, true, 'run finished');
  checkEq(o.probedUnitIds.includes(299), false, 'foreign P2 sheep never probed');
});

scenario('sparse and empty tree worlds keep sentinel tails honest', () => {
  const sparse = makeMock();
  arabia(sparse.o, {
    trees: [[101, 64, 60], [102, 69, 60]], // 4.0 in band, 9.0 beyond
  });
  const sparseProbe = loadProbe(sparse.mocks);
  drive(sparseProbe, sparse.o, range(0, 12));
  invariants('sparse', sparse.o);
  const sf = decode(sparse.o).frames;
  checkEq(sf.length, 10, 'sparse run completes');
  checkEq(sf[0].stragglerCount, 1, 'sparse: one straggler within band');
  checkEq(sf[0].treeDist, [4.0, 9.0, -1.0, -1.0, -1.0], 'sparse: absent slots stay sentinel');
  checkEq(sf[0].woodline, 9.0, 'sparse: beyond-band tree is the woodline');

  const empty = makeMock();
  arabia(empty.o, { trees: [] });
  const emptyProbe = loadProbe(empty.mocks);
  drive(emptyProbe, empty.o, range(0, 12));
  invariants('empty-trees', empty.o);
  const ef = decode(empty.o).frames;
  checkEq(ef[0].stragglerCount, 0, 'no trees: zero stragglers');
  checkEq(ef[0].treeDist, [-1.0, -1.0, -1.0, -1.0, -1.0], 'no trees: all slots sentinel');
  checkEq(ef[0].woodline, -1.0, 'no trees: no woodline');
  checkEq(ef[0].berryDist, 12.0, 'no trees: other resource types still measured');
});

scenario('TC vanishing mid-run writes redacted frames and still finishes', () => {
  const { o, mocks } = makeMock();
  arabia(o);
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 6));
  o.units.get(500).exists = false; // P1 TC destroyed after seq 5
  drive(probe, o, range(7, 15));
  invariants('tc-gone', o);
  const d = decode(o);
  checkEq(d.complete, 10, 'run continues to ten frames');
  checkEq(d.remainder, 0, 'no partial tail');
  d.frames.forEach((f, i) => {
    if (i <= 5) {
      expectCleanGeometry('tc-gone', f, i);
    } else {
      checkEq(f.tcStatus, 0, `tc-gone frame ${i}: no TC`);
      checkEq(f.tcX, -1.0, `tc-gone frame ${i}: tcX sentinel`);
      checkEq(f.treeDist, [-1.0, -1.0, -1.0, -1.0, -1.0], `tc-gone frame ${i}: tree list sentinel`);
      checkEq(f.woodline, -1.0, `tc-gone frame ${i}: woodline sentinel`);
      checkEq(f.stragglerCount, 0, `tc-gone frame ${i}: zero stragglers`);
      checkEq([f.sheepDist, f.sheepCount], [-1.0, 0], `tc-gone frame ${i}: livestock redacted`);
      checkEq([f.berryDist, f.berryCount], [-1.0, 0], `tc-gone frame ${i}: berries redacted`);
      checkEq([f.goldDist, f.goldCount], [-1.0, 0], `tc-gone frame ${i}: gold redacted`);
      checkEq([f.stoneDist, f.stoneCount], [-1.0, 0], `tc-gone frame ${i}: stone redacted`);
    }
  });
  checkEq(o.chat.includes(CHAT.MARK9), true, 'run still completes without a TC');
  checkEq(o.chat.some((c) => c.startsWith('OEL349A FAILURE')), false, 'a missing TC is a measurement, not a probe failure');
  checkEq(probe.state().finished, true, 'run finished');
});

scenario('delayed scheduler (actual observed stamps, no catch-up, starts at tick 1)', () => {
  const { o, mocks } = makeMock();
  arabia(o);
  const probe = loadProbe(mocks);
  drive(probe, o, [0, 2, 3, 4, 9, 10, 11, 12, 13, 14, 15, 20, 21]);
  invariants('delayed', o);
  const d = decode(o);
  checkEq(d.frames.length, 10, 'one frame per observed second, no burst catch-up');
  checkEq(d.frames.map((f) => f.seq), range(0, 9), 'contiguous seq despite the gap');
  checkEq(d.frames.map((f) => f.stamp), [2, 3, 4, 9, 10, 11, 12, 13, 14, 15], 'stamps are the actually observed seconds, gap preserved, never invented past times');
  d.frames.forEach((f, i) => {
    if (i > 0) check(f.stamp > d.frames[i - 1].stamp, `delayed frame ${i}: stamps strictly increase`);
  });
  checkEq(d.remainder, 0, 'no partial tail');
  checkEq(o.chat.some((c) => c.startsWith('OEL349A FAILURE')), false, 'a late scheduler is not a failure');
  checkEq(probe.state().finished, true, 'run finished');
  // Sampling never starts before observed tick 1: game time 0 waits.
  const early = makeMock();
  arabia(early.o);
  const earlyProbe = loadProbe(early.mocks);
  drive(earlyProbe, early.o, [0, 0, 0, 0]);
  checkEq(early.o.sessions.length, 0, 'no sample before observed game second 1');
});

scenario('startup timeout (bounded wait, nothing ever written)', () => {
  const { o, mocks } = makeMock();
  o.classArrays.set('1:903', []); // no P1 building ever exists
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 121));
  invariants('timeout', o);
  checkEq(o.createCalls.length, 0, 'no file was ever opened');
  checkEq(o.file.length, 0, 'nothing written');
  checkEq(o.chat.filter((c) => c === CHAT.TIMEOUT).length, 1, 'timeout diagnostic exactly once');
  checkEq(o.chat.includes(CHAT.MARK0), false, 'no success marker');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('file open failure (latch, disarm, no frames)', () => {
  const { o, mocks } = makeMock();
  arabia(o);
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
  arabia(o);
  o.failWriteAt = { session: 5, index: 0 };
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 15));
  invariants('fault-first', o);
  checkEq(o.sessions.length, 6, 'no sessions after the faulted frame');
  checkEq(o.sessions[5].attempts, 1, 'first failed write stopped all subsequent field writes immediately');
  checkEq(o.sessions[5].count, 0, 'nothing committed for the faulted frame');
  checkEq(o.writeAttempts, 5 * FIELDS_PER_FRAME + 1, 'no write attempts after the latch');
  const d = decode(o);
  checkEq(d.complete, 5, 'five complete frames remain');
  d.frames.forEach((f, i) => expectCleanGeometry('fault-first', f, i));
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'failure diagnostic once');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'pre-fault marker stands');
  checkEq(o.chat.includes(CHAT.MARK9), false, 'no later success marker');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('write fault mid frame (truncated stream, no seq-9 marker)', () => {
  const { o, mocks } = makeMock();
  arabia(o);
  o.failWriteAt = { session: 5, index: 14 };
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 15));
  invariants('fault-mid', o);
  checkEq(o.sessions.length, 6, 'no sessions after the faulted frame');
  checkEq(o.sessions[5].attempts, 15, 'writes stopped immediately at the fault');
  checkEq(o.sessions[5].count, 14, 'partial frame committed');
  const d = decode(o);
  checkEq(d.complete, 5, 'five complete frames decode cleanly');
  checkEq(d.remainder, 14, 'truncated final frame: tail is not a whole frame');
  d.frames.forEach((f, i) => checkEq(f.seq, i, `fault-mid frame ${i}: seq contiguous before the fault`));
  checkEq(o.chat.includes(CHAT.MARK0), true, 'pre-fault marker stands');
  checkEq(o.chat.includes(CHAT.MARK9), false, 'no marker for the faulted frame');
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'failure diagnostic once');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('write fault at last field of last frame (never accepted)', () => {
  const { o, mocks } = makeMock();
  arabia(o);
  o.failWriteAt = { session: 9, index: 20 };
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 15));
  invariants('fault-last', o);
  checkEq(o.sessions.length, 10, 'no sessions after the faulted frame');
  checkEq(o.sessions[9].attempts, FIELDS_PER_FRAME, 'all 21 fields attempted, fault at the last');
  checkEq(o.sessions[9].count, 20, 'one field missing: incomplete stream');
  const d = decode(o);
  checkEq(d.complete, 9, 'nine complete frames');
  checkEq(d.remainder, 20, 'truncated tail');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'early marker stands');
  checkEq(o.chat.includes(CHAT.MARK9), false, 'NO success marker for an incomplete last frame');
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'failure diagnostic instead');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('close failure mid run (full frame written but not accepted)', () => {
  const { o, mocks } = makeMock();
  arabia(o);
  o.failCloseAt = 3;
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 15));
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
  arabia(o);
  o.failCloseAt = 9;
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 15));
  invariants('close-fail-last', o);
  checkEq(o.sessions[9].closed, false, 'last close failed');
  checkEq(o.chat.includes(CHAT.MARK0), true, 'early marker stands');
  checkEq(o.chat.includes(CHAT.MARK9), false, 'close failure at the last frame is not accepted');
  checkEq(o.chat.filter((c) => c === CHAT.FILEFAIL).length, 1, 'failure diagnostic instead');
  checkEq(probe.state().finished, true, 'disarmed');
});

scenario('livestock combine takes the nearer owner and sums within-band counts', () => {
  // P1 sheep pushed far away: Gaia's 10.0 must win and P1 adds no count.
  const { o, mocks } = makeMock();
  arabia(o);
  o.units.get(204).pos = { x: 90, y: 60 }; // 30.0, outside the 14.0 band
  const probe = loadProbe(mocks);
  drive(probe, o, range(0, 12));
  invariants('sheep-gaia', o);
  const f = decode(o).frames[0];
  checkEq([f.sheepDist, f.sheepCount], [10.0, 2], 'Gaia-nearest livestock wins, P1 adds nothing');

  // No Gaia sheep at all: P1's 9.0 stands alone.
  const p1only = makeMock();
  arabia(p1only.o);
  p1only.o.classArrays.set('0:958', []);
  const p1Probe = loadProbe(p1only.mocks);
  drive(p1Probe, p1only.o, range(0, 12));
  invariants('sheep-p1', p1only.o);
  const g = decode(p1only.o).frames[0];
  checkEq([g.sheepDist, g.sheepCount], [9.0, 1], 'P1-only livestock measured alone');
});

console.log(`probe_checks_arabia: ${passed} checks passed across ${scenarios.length} scenarios`);
console.log('probe_checks_arabia: mock-level validation only - no claim about the game engine, byte order, native availability, file naming or buffering');
