#!/usr/bin/env node
// validate_inca.mjs - standalone read-only post-exit binary validator and
// Dark Age Inca opening analyzer for OEL322IncaProbe.xs (.xsdat) streams
// (issues #322, #349).
//
// Enforces the full post-exit contract on raw .xsdat bytes:
//   - exact 31 * 268 = 8,308-byte length (zero header, zero partial tail)
//   - int32LE magic === 322001 on every frame (diagnoses big-endian mismatch)
//   - contiguous int32LE seq 0..30
//   - strictly increasing non-negative int32LE measuredSeconds
//   - consistent TC status (0 or 1); sentinel -1 / -1.0 (0xbf800000) whenever
//     absent, with zero leaked fields
//   - villager count >= 0 and 4 villager slots with ascending unitIds and
//     sentinels only at the tail
//   - Llama presence / sentinel consistency (objectId in {305, 1963}, owner in
//     {0, 1} when present; all fields sentinel when absent)
//   - Scout presence / sentinel consistency (class in {906, 947}, positive HP,
//     speed, LOS when present; all fields sentinel when absent)
//
// Exit codes: 0 = valid complete stream; 1 = invalid stream; 2 = usage error.

import { lstatSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const EXPECTED_MAGIC = 322001;
export const EXPECTED_FRAMES = 31;
export const EXPECTED_FIELDS = 67;
export const FRAME_BYTES = EXPECTED_FIELDS * 4; // 268
export const EXPECTED_TOTAL_BYTES = EXPECTED_FRAMES * FRAME_BYTES; // 8,308

export const INCA_CIV_ID = 21;
export const TC_OBJECT_ID = 109;
export const HOUSE_OBJECT_ID = 70;
export const SETTLEMENT_OBJECT_ID = 2556;
export const LLAMA_OBJECT_IDS = new Set([305, 1963]);
export const CHAMPI_SCOUT_OBJECT_ID = 2550;
export const EAGLE_SCOUT_OBJECT_ID = 751;
export const SCOUT_CAV_OBJECT_ID = 448;
export const INFANTRY_CLASS = 906;
export const SCOUT_CAV_CLASS = 947;
export const VILLAGER_SLOT_COUNT = 4;

const SENTINEL_FLOAT_BITS = 0xbf800000; // IEEE-754 float32(-1.0)

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

function isSentinelFloat(buffer, offset) {
  return buffer.readUInt32LE(offset) === SENTINEL_FLOAT_BITS;
}

function angleDegFrom(tcX, tcY, x, y) {
  if (!Number.isFinite(tcX) || tcX < 0 || !Number.isFinite(x) || x < 0) return null;
  return round3((Math.atan2(y - tcY, x - tcX) * 180) / Math.PI);
}

export function decodeIncaFrame(buffer, index) {
  const base = index * FRAME_BYTES;
  let off = base;
  const rInt = () => { const v = buffer.readInt32LE(off); off += 4; return v; };
  const rFlt = () => { const v = buffer.readFloatLE(off); off += 4; return v; };

  const magic = rInt();
  const seq = rInt();
  const measuredSeconds = rInt();
  const p1Civ = rInt();
  const food = rFlt();
  const wood = rFlt();
  const gold = rFlt();
  const stone = rFlt();
  const popHeadroom = rFlt();
  const popCurrent = rFlt();
  const tcPopSupport = rFlt();
  const housePopSupport = rFlt();
  const settlementPopSupport = rFlt();

  const tcStatus = rInt();
  const tcId = rInt();
  const tcObjectId = rInt();
  const tcX = rFlt();
  const tcY = rFlt();
  const tcHp = rFlt();

  const villagerCount = rInt();
  const villagerSlots = [];
  for (let s = 0; s < VILLAGER_SLOT_COUNT; s += 1) {
    const id = rInt();
    const objectId = rInt();
    const x = rFlt();
    const y = rFlt();
    const distFromTc = rFlt();
    villagerSlots.push({
      id,
      objectId,
      x,
      y,
      distFromTc,
      angleDeg: id >= 0 && tcStatus === 1 ? angleDegFrom(tcX, tcY, x, y) : null,
    });
  }

  const p1LivestockCount = rInt();
  const llamaCount = rInt();
  const llamaId = rInt();
  const llamaObjectId = rInt();
  const llamaOwner = rInt();
  const llamaX = rFlt();
  const llamaY = rFlt();
  const llamaDist = rFlt();
  const llamaHp = rFlt();
  const llamaSpeed = rFlt();
  const llamaLos = rFlt();

  const scoutCount = rInt();
  const scoutId = rInt();
  const scoutObjectId = rInt();
  const scoutClass = rInt();
  const scoutX = rFlt();
  const scoutY = rFlt();
  const scoutDist = rFlt();
  const scoutHp = rFlt();
  const scoutMaxHp = rFlt();
  const scoutShownAttack = rFlt();
  const scoutMeleeAttack = rFlt();
  const scoutMeleeArmor = rFlt();
  const scoutPierceArmor = rFlt();
  const scoutSpeed = rFlt();
  const scoutLos = rFlt();
  const scoutReloadTime = rFlt();

  return {
    magic,
    seq,
    measuredSeconds,
    p1Civ,
    resources: { food, wood, gold, stone },
    population: {
      headroom: popHeadroom,
      current: popCurrent,
      totalCap: round3(popHeadroom + popCurrent),
      tcPopSupport,
      housePopSupport,
      settlementPopSupport,
    },
    tc: {
      status: tcStatus,
      id: tcId,
      objectId: tcObjectId,
      x: tcX,
      y: tcY,
      hp: tcHp,
    },
    villagers: {
      count: villagerCount,
      slots: villagerSlots,
    },
    llama: {
      p1LivestockCount,
      count: llamaCount,
      id: llamaId,
      objectId: llamaObjectId,
      owner: llamaOwner,
      x: llamaX,
      y: llamaY,
      distFromTc: llamaDist,
      angleDeg: llamaId >= 0 && tcStatus === 1 ? angleDegFrom(tcX, tcY, llamaX, llamaY) : null,
      hp: llamaHp,
      speed: llamaSpeed,
      los: llamaLos,
    },
    scout: {
      count: scoutCount,
      id: scoutId,
      objectId: scoutObjectId,
      unitClass: scoutClass,
      x: scoutX,
      y: scoutY,
      distFromTc: scoutDist,
      angleDeg: scoutId >= 0 && tcStatus === 1 ? angleDegFrom(tcX, tcY, scoutX, scoutY) : null,
      hp: scoutHp,
      maxHp: scoutMaxHp,
      shownAttack: scoutShownAttack,
      meleeAttack: scoutMeleeAttack,
      meleeArmor: scoutMeleeArmor,
      pierceArmor: scoutPierceArmor,
      speed: scoutSpeed,
      los: scoutLos,
      reloadTime: scoutReloadTime,
    },
  };
}

export function validateIncaBuffer(buffer) {
  const errors = [];
  if (!Buffer.isBuffer(buffer)) {
    return { ok: false, errors: ['input must be a Buffer'], frames: [], summary: null };
  }
  if (buffer.length !== EXPECTED_TOTAL_BYTES) {
    const complete = Math.floor(buffer.length / FRAME_BYTES);
    const remainder = buffer.length % FRAME_BYTES;
    errors.push(
      `expected exactly ${EXPECTED_TOTAL_BYTES} bytes (${EXPECTED_FRAMES} x ${FRAME_BYTES}), got ${buffer.length} bytes (${complete} whole frames + ${remainder} trailing bytes)`,
    );
    if (buffer.length >= 4 && buffer.readInt32BE(0) === EXPECTED_MAGIC && buffer.readInt32LE(0) !== EXPECTED_MAGIC) {
      errors.push(`first 4 bytes match big-endian ${EXPECTED_MAGIC} rather than little-endian int32`);
    }
    return { ok: false, errors, frames: [], summary: null };
  }

  const frames = [];
  for (let index = 0; index < EXPECTED_FRAMES; index += 1) {
    const base = index * FRAME_BYTES;
    const f = decodeIncaFrame(buffer, index);
    if (f.magic !== EXPECTED_MAGIC) {
      const beHint = buffer.readInt32BE(base) === EXPECTED_MAGIC ? ` (saw big-endian ${EXPECTED_MAGIC})` : '';
      errors.push(`frame ${index}: magic=${f.magic}, expected ${EXPECTED_MAGIC}${beHint}`);
    }
    if (f.seq !== index) {
      errors.push(`frame ${index}: seq=${f.seq}, expected ${index}`);
    }
    if (f.measuredSeconds < 0) {
      errors.push(`frame ${index}: negative measuredSeconds=${f.measuredSeconds}`);
    } else if (index > 0 && f.measuredSeconds <= frames[index - 1].measuredSeconds) {
      errors.push(
        `frame ${index}: non-monotonic measuredSeconds=${f.measuredSeconds} after ${frames[index - 1].measuredSeconds}`,
      );
    }
    if (f.p1Civ <= 0) {
      errors.push(`frame ${index}: invalid p1Civ=${f.p1Civ}`);
    }
    for (const [k, v] of Object.entries(f.resources)) {
      if (!Number.isFinite(v) || v < 0) {
        errors.push(`frame ${index}: invalid resource ${k}=${v}`);
      }
    }
    if (!Number.isFinite(f.population.headroom) || !Number.isFinite(f.population.current) || f.population.current < 0) {
      errors.push(`frame ${index}: invalid population headroom=${f.population.headroom} current=${f.population.current}`);
    }
    if (!Number.isFinite(f.population.tcPopSupport) || f.population.tcPopSupport < 0
        || !Number.isFinite(f.population.housePopSupport) || f.population.housePopSupport < 0) {
      errors.push(`frame ${index}: invalid object pop support tc=${f.population.tcPopSupport} house=${f.population.housePopSupport}`);
    }

    // TC checks (fields 13..18, byte offsets 52..72)
    if (f.tc.status !== 0 && f.tc.status !== 1) {
      errors.push(`frame ${index}: invalid tc.status=${f.tc.status}`);
    } else if (f.tc.status === 0) {
      if (f.tc.id !== -1 || f.tc.objectId !== -1
          || !isSentinelFloat(buffer, base + 64)
          || !isSentinelFloat(buffer, base + 68)
          || !isSentinelFloat(buffer, base + 72)) {
        errors.push(`frame ${index}: tc.status=0 requires sentinel TC fields`);
      }
    } else {
      if (f.tc.id < 0 || f.tc.objectId !== TC_OBJECT_ID
          || !Number.isFinite(f.tc.x) || f.tc.x < 0
          || !Number.isFinite(f.tc.y) || f.tc.y < 0
          || !Number.isFinite(f.tc.hp) || f.tc.hp <= 0) {
        errors.push(`frame ${index}: tc.status=1 invalid TC fields id=${f.tc.id} obj=${f.tc.objectId} pos=(${f.tc.x},${f.tc.y}) hp=${f.tc.hp}`);
      }
    }

    // Villager slots (count at offset 76; 4 slots at offsets 80, 100, 120, 140)
    if (f.villagers.count < 0) {
      errors.push(`frame ${index}: negative villagerCount=${f.villagers.count}`);
    }
    let sawEmptyVil = false;
    let liveSlots = 0;
    for (let s = 0; s < VILLAGER_SLOT_COUNT; s += 1) {
      const slot = f.villagers.slots[s];
      const sOff = base + 80 + s * 20;
      if (slot.id === -1) {
        sawEmptyVil = true;
        if (slot.objectId !== -1
            || !isSentinelFloat(buffer, sOff + 8)
            || !isSentinelFloat(buffer, sOff + 12)
            || !isSentinelFloat(buffer, sOff + 16)) {
          errors.push(`frame ${index} villager slot ${s}: absent id=-1 requires sentinel fields`);
        }
      } else if (slot.id >= 0) {
        if (sawEmptyVil) {
          errors.push(`frame ${index} villager slot ${s}: live villager appears after sentinel slot`);
        }
        if (s > 0 && f.villagers.slots[s - 1].id >= 0 && slot.id <= f.villagers.slots[s - 1].id) {
          errors.push(`frame ${index} villager slot ${s}: villager ids not strictly ascending (${f.villagers.slots[s - 1].id} -> ${slot.id})`);
        }
        if (slot.objectId < 0 || !Number.isFinite(slot.x) || slot.x < 0 || !Number.isFinite(slot.y) || slot.y < 0) {
          errors.push(`frame ${index} villager slot ${s}: invalid villager fields`);
        }
        if (f.tc.status === 1 && (!Number.isFinite(slot.distFromTc) || slot.distFromTc < 0)) {
          errors.push(`frame ${index} villager slot ${s}: invalid distFromTc=${slot.distFromTc}`);
        }
        liveSlots += 1;
      } else {
        errors.push(`frame ${index} villager slot ${s}: invalid id=${slot.id}`);
      }
    }
    if (liveSlots !== Math.min(f.villagers.count, VILLAGER_SLOT_COUNT)) {
      errors.push(`frame ${index}: villagerCount=${f.villagers.count} mismatches live slots=${liveSlots}`);
    }

    // Llama checks (fields 40..50, byte offsets 160..200)
    if (f.llama.p1LivestockCount < 0 || f.llama.count < 0) {
      errors.push(`frame ${index}: negative livestock/llama count`);
    }
    if (f.llama.id === -1) {
      if (f.llama.count !== 0 || f.llama.objectId !== -1 || f.llama.owner !== -1
          || !isSentinelFloat(buffer, base + 180)
          || !isSentinelFloat(buffer, base + 184)
          || !isSentinelFloat(buffer, base + 188)
          || !isSentinelFloat(buffer, base + 192)
          || !isSentinelFloat(buffer, base + 196)
          || !isSentinelFloat(buffer, base + 200)) {
        errors.push(`frame ${index}: absent llama id=-1 requires count=0 and sentinel fields`);
      }
    } else if (f.llama.id >= 0) {
      if (f.llama.count < 1 || !LLAMA_OBJECT_IDS.has(f.llama.objectId)
          || (f.llama.owner !== 0 && f.llama.owner !== 1)
          || !Number.isFinite(f.llama.x) || f.llama.x < 0
          || !Number.isFinite(f.llama.y) || f.llama.y < 0
          || !Number.isFinite(f.llama.hp) || f.llama.hp < 0) {
        errors.push(`frame ${index}: invalid live llama fields id=${f.llama.id} obj=${f.llama.objectId} owner=${f.llama.owner}`);
      }
    } else {
      errors.push(`frame ${index}: invalid llamaId=${f.llama.id}`);
    }

    // Scout checks (fields 51..66, byte offsets 204..264)
    if (f.scout.count < 0) {
      errors.push(`frame ${index}: negative scoutCount=${f.scout.count}`);
    }
    if (f.scout.id === -1) {
      if (f.scout.count !== 0 || f.scout.objectId !== -1 || f.scout.unitClass !== -1) {
        errors.push(`frame ${index}: absent scout id=-1 requires count=0 and sentinel ids`);
      }
      for (let fOff = 220; fOff <= 264; fOff += 4) {
        if (!isSentinelFloat(buffer, base + fOff)) {
          errors.push(`frame ${index}: absent scout id=-1 requires sentinel float at +${fOff}`);
          break;
        }
      }
    } else if (f.scout.id >= 0) {
      if (f.scout.count < 1 || f.scout.objectId < 0
          || (f.scout.unitClass !== INFANTRY_CLASS && f.scout.unitClass !== SCOUT_CAV_CLASS)
          || !Number.isFinite(f.scout.x) || f.scout.x < 0
          || !Number.isFinite(f.scout.y) || f.scout.y < 0
          || !Number.isFinite(f.scout.hp) || f.scout.hp < 0) {
        errors.push(`frame ${index}: invalid live scout fields id=${f.scout.id} obj=${f.scout.objectId} cls=${f.scout.unitClass}`);
      }
    } else {
      errors.push(`frame ${index}: invalid scoutId=${f.scout.id}`);
    }

    frames.push(f);
    if (errors.length >= 32) break;
  }

  if (errors.length > 0) {
    return { ok: false, errors, frames: [], summary: null };
  }
  return { ok: true, errors: [], frames, summary: summarizeIncaFrames(frames) };
}

export function summarizeIncaFrames(frames) {
  const first = frames[0];
  const last = frames[frames.length - 1];
  let maxGapSeconds = 0;
  let gapCount = 0;
  for (let i = 1; i < frames.length; i += 1) {
    const dt = frames[i].measuredSeconds - frames[i - 1].measuredSeconds;
    if (dt > maxGapSeconds) maxGapSeconds = dt;
    if (dt > 1) gapCount += 1;
  }

  const civIds = [...new Set(frames.map((f) => f.p1Civ))];
  const tcPresentFrames = frames.filter((f) => f.tc.status === 1).length;
  const firstTcFrame = frames.find((f) => f.tc.status === 1) ?? null;

  const vilCounts = frames.map((f) => f.villagers.count);
  const firstVils = first.villagers.slots
    .filter((s) => s.id >= 0)
    .map((s) => ({
      id: s.id,
      objectId: s.objectId,
      x: round3(s.x),
      y: round3(s.y),
      distFromTc: round3(s.distFromTc),
      angleDeg: s.angleDeg,
    }));
  const vilDists = firstVils.map((v) => v.distFromTc);

  const firstLlamaFrame = frames.find((f) => f.llama.id >= 0) ?? null;
  const llamaPresentFrames = frames.filter((f) => f.llama.id >= 0).length;
  let llamaMaxDrift = 0;
  if (firstLlamaFrame) {
    const lx0 = firstLlamaFrame.llama.x;
    const ly0 = firstLlamaFrame.llama.y;
    for (const f of frames) {
      if (f.llama.id >= 0 && f.llama.id === firstLlamaFrame.llama.id) {
        const d = Math.hypot(f.llama.x - lx0, f.llama.y - ly0);
        if (d > llamaMaxDrift) llamaMaxDrift = d;
      }
    }
  }

  const firstScoutFrame = frames.find((f) => f.scout.id >= 0) ?? null;
  const scoutPresentFrames = frames.filter((f) => f.scout.id >= 0).length;
  let scoutMaxDrift = 0;
  if (firstScoutFrame) {
    const sx0 = firstScoutFrame.scout.x;
    const sy0 = firstScoutFrame.scout.y;
    for (const f of frames) {
      if (f.scout.id >= 0 && f.scout.id === firstScoutFrame.scout.id) {
        const d = Math.hypot(f.scout.x - sx0, f.scout.y - sy0);
        if (d > scoutMaxDrift) scoutMaxDrift = d;
      }
    }
  }

  return {
    bytes: frames.length * FRAME_BYTES,
    frames: frames.length,
    magic: EXPECTED_MAGIC,
    seqRange: [first.seq, last.seq],
    measuredSeconds: {
      start: first.measuredSeconds,
      end: last.measuredSeconds,
      span: last.measuredSeconds - first.measuredSeconds,
      maxStepSeconds: maxGapSeconds,
      stepsGreaterThan1s: gapCount,
    },
    civilization: {
      p1Civ: first.p1Civ,
      observedIds: civIds,
      isInca: first.p1Civ === INCA_CIV_ID && civIds.length === 1,
    },
    initialResources: {
      food: round3(first.resources.food),
      wood: round3(first.resources.wood),
      gold: round3(first.resources.gold),
      stone: round3(first.resources.stone),
    },
    population: {
      initialHeadroom: round3(first.population.headroom),
      initialCurrent: round3(first.population.current),
      initialPopCap: round3(first.population.headroom + first.population.current),
      tcPopSupport: round3(first.population.tcPopSupport),
      housePopSupport: round3(first.population.housePopSupport),
      settlementPopSupport: round3(first.population.settlementPopSupport),
    },
    tc: firstTcFrame
      ? {
          presentFrames: tcPresentFrames,
          id: firstTcFrame.tc.id,
          objectId: firstTcFrame.tc.objectId,
          x: round3(firstTcFrame.tc.x),
          y: round3(firstTcFrame.tc.y),
          hp: round3(firstTcFrame.tc.hp),
        }
      : { presentFrames: 0, id: null, objectId: null, x: null, y: null, hp: null },
    villagers: {
      initialCount: first.villagers.count,
      minCount: Math.min(...vilCounts),
      maxCount: Math.max(...vilCounts),
      meanDistFromTc: vilDists.length > 0 ? round3(vilDists.reduce((a, b) => a + b, 0) / vilDists.length) : null,
      minDistFromTc: vilDists.length > 0 ? round3(Math.min(...vilDists)) : null,
      maxDistFromTc: vilDists.length > 0 ? round3(Math.max(...vilDists)) : null,
      slots: firstVils,
    },
    llama: firstLlamaFrame
      ? {
          observed: true,
          presentFrames: llamaPresentFrames,
          firstSeenSecond: firstLlamaFrame.measuredSeconds,
          initialCount: first.llama.count,
          maxCount: Math.max(...frames.map((f) => f.llama.count)),
          p1LivestockCount: firstLlamaFrame.llama.p1LivestockCount,
          id: firstLlamaFrame.llama.id,
          objectId: firstLlamaFrame.llama.objectId,
          owner: firstLlamaFrame.llama.owner,
          position: { x: round3(firstLlamaFrame.llama.x), y: round3(firstLlamaFrame.llama.y) },
          distFromTc: round3(firstLlamaFrame.llama.distFromTc),
          angleDeg: firstLlamaFrame.llama.angleDeg,
          hp: round3(firstLlamaFrame.llama.hp),
          speed: round3(firstLlamaFrame.llama.speed),
          los: round3(firstLlamaFrame.llama.los),
          maxDriftTiles: round3(llamaMaxDrift),
        }
      : {
          observed: false,
          presentFrames: 0,
          firstSeenSecond: null,
          initialCount: 0,
          maxCount: 0,
          p1LivestockCount: first.llama.p1LivestockCount,
          id: null,
          objectId: null,
          owner: null,
          position: null,
          distFromTc: null,
          angleDeg: null,
          hp: null,
          speed: null,
          los: null,
          maxDriftTiles: 0,
        },
    scout: firstScoutFrame
      ? {
          observed: true,
          presentFrames: scoutPresentFrames,
          initialCount: first.scout.count,
          id: firstScoutFrame.scout.id,
          objectId: firstScoutFrame.scout.objectId,
          unitClass: firstScoutFrame.scout.unitClass,
          isChampiScout: firstScoutFrame.scout.objectId === CHAMPI_SCOUT_OBJECT_ID,
          position: { x: round3(firstScoutFrame.scout.x), y: round3(firstScoutFrame.scout.y) },
          distFromTc: round3(firstScoutFrame.scout.distFromTc),
          angleDeg: firstScoutFrame.scout.angleDeg,
          hp: round3(firstScoutFrame.scout.hp),
          maxHp: round3(firstScoutFrame.scout.maxHp),
          shownAttack: round3(firstScoutFrame.scout.shownAttack),
          meleeAttack: round3(firstScoutFrame.scout.meleeAttack),
          meleeArmor: round3(firstScoutFrame.scout.meleeArmor),
          pierceArmor: round3(firstScoutFrame.scout.pierceArmor),
          speed: round3(firstScoutFrame.scout.speed),
          los: round3(firstScoutFrame.scout.los),
          reloadTime: round3(firstScoutFrame.scout.reloadTime),
          maxDriftTiles: round3(scoutMaxDrift),
        }
      : {
          observed: false,
          presentFrames: 0,
          initialCount: 0,
          id: null,
          objectId: null,
          unitClass: null,
          isChampiScout: false,
          position: null,
          distFromTc: null,
          angleDeg: null,
          hp: null,
          maxHp: null,
          shownAttack: null,
          meleeAttack: null,
          meleeArmor: null,
          pierceArmor: null,
          speed: null,
          los: null,
          reloadTime: null,
          maxDriftTiles: 0,
        },
  };
}

export function validateIncaFile(path) {
  const stat = lstatSync(path);
  if (!stat.isFile()) {
    return { ok: false, errors: [`not a regular file: ${path}`], frames: [], summary: null };
  }
  return validateIncaBuffer(readFileSync(path));
}

function formatHumanReport(path, result) {
  if (!result.ok) {
    return [
      `INCA-322 INVALID: ${path}`,
      ...result.errors.map((err) => `  - ${err}`),
    ].join('\n');
  }
  const s = result.summary;
  const r = s.initialResources;
  const p = s.population;
  const lines = [
    `INCA-322 VALID: ${path}`,
    `  Bytes / Frames : ${s.bytes} B (${s.frames} x ${FRAME_BYTES} B), magic=${s.magic}, seq=${s.seqRange[0]}..${s.seqRange[1]}`,
    `  Measured Time  : ${s.measuredSeconds.start}s -> ${s.measuredSeconds.end}s (span ${s.measuredSeconds.span}s, max step ${s.measuredSeconds.maxStepSeconds}s, gaps>1s: ${s.measuredSeconds.stepsGreaterThan1s})`,
    `  Civilization   : P1 civ=${s.civilization.p1Civ} (isInca=${s.civilization.isInca})`,
    `  Resources      : food=${r.food} wood=${r.wood} gold=${r.gold} stone=${r.stone}`,
    `  Population     : current=${p.initialCurrent} headroom=${p.initialHeadroom} cap=${p.initialPopCap} (TC=+${p.tcPopSupport}, House=+${p.housePopSupport}, Settlement=+${p.settlementPopSupport})`,
    `  Andean TC      : id=${s.tc.id} obj=${s.tc.objectId} pos=(${s.tc.x}, ${s.tc.y}) hp=${s.tc.hp} (${s.tc.presentFrames}/${s.frames}f)`,
    `  Villagers      : count=${s.villagers.initialCount} dist=[${s.villagers.minDistFromTc}..${s.villagers.maxDistFromTc}] mean=${s.villagers.meanDistFromTc}t`,
    `  Starting Llama : observed=${s.llama.observed} count=${s.llama.maxCount} id=${s.llama.id} obj=${s.llama.objectId} owner=${s.llama.owner} dist=${s.llama.distFromTc}t angle=${s.llama.angleDeg}deg hp=${s.llama.hp} spd=${s.llama.speed} los=${s.llama.los} (firstSeen=${s.llama.firstSeenSecond}s, drift=${s.llama.maxDriftTiles}t)`,
    `  Starting Scout : observed=${s.scout.observed} count=${s.scout.initialCount} id=${s.scout.id} obj=${s.scout.objectId} cls=${s.scout.unitClass} champi=${s.scout.isChampiScout} dist=${s.scout.distFromTc}t angle=${s.scout.angleDeg}deg hp=${s.scout.hp}/${s.scout.maxHp} atk=${s.scout.shownAttack}(melee=${s.scout.meleeAttack}) arm=${s.scout.meleeArmor}/${s.scout.pierceArmor} spd=${s.scout.speed} los=${s.scout.los} reload=${s.scout.reloadTime}s`,
  ];
  return lines.join('\n');
}

function main(argv) {
  const jsonMode = argv.includes('--json');
  const positional = argv.filter((arg) => arg !== '--json');
  if (positional.length !== 1 || argv.includes('--help') || argv.includes('-h')) {
    console.error('Usage: node tools/native-telemetry/validate_inca.mjs [--json] <path-to-OEL322Inca.xsdat>');
    process.exit(2);
  }
  const target = positional[0];
  let result;
  try {
    result = validateIncaFile(target);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = { ok: false, errors: [message], frames: [], summary: null };
  }
  if (jsonMode) {
    console.log(JSON.stringify({ ok: result.ok, errors: result.errors, summary: result.summary }, null, 2));
  } else {
    console.log(formatHumanReport(target, result));
  }
  process.exit(result.ok ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2));
}
