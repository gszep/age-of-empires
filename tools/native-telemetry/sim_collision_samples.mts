/**
 * sim_collision_samples.mts - OEL simulation sampler for the #439
 * unit / builder / Gaia separation comparison.
 *
 * Runs the shared TypeScript simulation headlessly (no browser, no network,
 * no Steam) through the exact three #439 separation scenarios matching
 * OEL439CollisionProbe.xs:
 *   (a) 6 P1 villagers constructing the same 3x3 Barracks foundation;
 *   (b) 2 moving P1 Militia walking repeatedly past 6 stationary P1 villagers
 *       and 4 local Gaia sheep;
 *   (c) 6 P1 villagers gathering the same Gold mine node.
 *
 * Emits an 'oel-collision-samples/1' JSON document with 121 1-second frames
 * (seq 0..120) plus the exact same regime distributions as validate_collision.mjs.
 *
 * CLI (run via tsx):
 *   npx tsx tools/native-telemetry/sim_collision_samples.mts \
 *     [--seed 439] [--data <manifest.json|fallback>] [--out file.json]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { addNode, addStartingEntity, applyCommand, createGame, stepGame } from '../../src/sim/game';
import { unitRulesFor } from '../../src/sim/rules';
import { updateVisibility } from '../../src/sim/visibility';
import { FALLBACK_RULES, rulesFromManifest, type GameRules } from '../../src/sim/data';
import type { Entity, GameState, UnitKind } from '../../src/sim/types';

export const OEL_COLLISION_FORMAT = 'oel-collision-samples/1';
export const TICK_SECONDS = 0.05;
const TICKS_PER_SECOND = 20;

export type CollisionRole = 'villager' | 'mover' | 'sheep';

export interface OelCollisionActorRow {
  id: number;
  role: CollisionRole;
  owner: number;
  objectId: number;
  x?: number;
  y?: number;
  activity?: string;
  targetId: number;
  targetKind: string | null;
  targetObjectId: number;
  targetX: number;
  targetY: number;
  missing?: boolean;
}

export interface OelCollisionSample {
  seq: number;
  second: number;
  phase: 'build' | 'passage' | 'gather';
  foundationId: number;
  foundationObjectId: number;
  foundationX: number;
  foundationY: number;
  foundationHp: number;
  actors: OelCollisionActorRow[];
}

export interface OelCollisionSamples {
  format: string;
  source: string;
  seed: number;
  rulesOrigin: string;
  tickSeconds: number;
  seconds: number;
  samples: OelCollisionSample[];
}

export interface OelCollisionOptions {
  seed?: number;
  rules?: GameRules;
  rulesOrigin?: string;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function makeFlatYard(seed: number, rules: GameRules): { state: GameState; tc: Entity } {
  const state = createGame(seed, rules);
  const tc = state.entities.find((e) => e.owner === 1 && e.kind === 'town-center');
  if (!tc) throw new Error(`no P1 town center on seed ${seed}`);
  // Keep a clean flat grass yard around the TC (matching collision_fixture.rms)
  // so obstacles don't distort building/passage/gather geometry.
  state.terrain.fill(0);
  state.elevation.fill(0);
  // Keep both players' Town Centers so conquest victory does not freeze the match at tick 1.
  state.entities = state.entities.filter((e) => e.kind === 'town-center');
  state.players[1].wood = Math.max(state.players[1].wood, 500);
  state.players[1].food = Math.max(state.players[1].food, 500);
  return { state, tc };
}

function spawnUnit(state: GameState, kind: UnitKind, owner: 0 | 1, x: number, y: number): Entity {
  const stats = unitRulesFor(state, owner === 0 ? 1 : owner, kind);
  if (owner === 0) {
    const entity: Entity = {
      id: state.nextId++,
      kind,
      owner: 0,
      position: { x, y },
      hp: stats.hp,
      maxHp: stats.hp,
      radius: stats.radius,
      activity: 'idle',
      order: { kind: 'idle' },
    };
    state.entities.push(entity);
    return entity;
  }
  return addStartingEntity(state, kind, owner, { x, y }, {
    hp: stats.hp,
    radius: stats.radius,
    cost: stats.cost,
  });
}

function datIdForKind(state: GameState, kind: string): number {
  const u = (state.rules.units as Record<string, { datId?: number }>)[kind];
  if (typeof u?.datId === 'number') return u.datId;
  const b = (state.rules.buildings as Record<string, { datId?: number }>)[kind];
  if (typeof b?.datId === 'number') return b.datId;
  if (kind === 'villager') return 83;
  if (kind === 'militia') return 74;
  if (kind === 'sheep') return 594;
  if (kind === 'barracks') return 12;
  if (kind === 'house') return 70;
  return 0;
}

function nodeObjectId(node: string | undefined): number {
  if (node === 'gold') return 66;
  if (node === 'stone') return 102;
  if (node === 'berries') return 59;
  if (node === 'tree') return 349;
  return -1;
}

function sampleState(
  state: GameState,
  seq: number,
  phase: 'build' | 'passage' | 'gather',
  villagers: Entity[],
  movers: Entity[],
  sheep: Entity[],
  foundation: Entity | null,
): OelCollisionSample {
  const byId = new Map(state.entities.map((e) => [e.id, e]));
  const mapRow = (e: Entity, role: CollisionRole): OelCollisionActorRow => {
    const objId = role === 'villager' && e.activity === 'building'
      ? 118
      : datIdForKind(state, e.kind);
    if (e.dead) {
      return {
        id: e.id,
        role,
        owner: -1,
        objectId: -1,
        targetId: -1,
        targetKind: null,
        targetObjectId: -1,
        targetX: -1,
        targetY: -1,
        missing: true,
      };
    }
    let targetId = -1;
    let targetKind: string | null = null;
    let targetObjectId = -1;
    let targetX = -1;
    let targetY = -1;
    const order = e.order;
    if (order.kind === 'build' || order.kind === 'repair') {
      const t = byId.get(order.targetId);
      if (t && !t.dead) {
        targetId = t.id;
        targetKind = t.kind;
        targetObjectId = datIdForKind(state, t.kind);
        targetX = round3(t.position.x);
        targetY = round3(t.position.y);
      }
    } else if (order.kind === 'gather' && e.activity !== 'carrying') {
      const t = byId.get(order.targetId);
      if (t && !t.dead && t.kind === 'resource') {
        targetId = t.id;
        targetKind = t.node ?? 'unknown';
        targetObjectId = nodeObjectId(t.node);
        targetX = round3(t.position.x);
        targetY = round3(t.position.y);
      }
    }
    return {
      id: e.id,
      role,
      owner: e.owner,
      objectId: objId,
      x: round3(e.position.x),
      y: round3(e.position.y),
      activity: e.activity,
      targetId,
      targetKind,
      targetObjectId,
      targetX,
      targetY,
    };
  };

  const fAlive = foundation && !foundation.dead ? foundation : null;
  return {
    seq,
    second: seq + 1,
    phase,
    foundationId: fAlive ? fAlive.id : -1,
    foundationObjectId: fAlive ? datIdForKind(state, fAlive.kind) : -1,
    foundationX: fAlive ? round3(fAlive.position.x) : -1,
    foundationY: fAlive ? round3(fAlive.position.y) : -1,
    foundationHp: fAlive ? round3(fAlive.hp) : -1,
    actors: [
      ...villagers.map((v) => mapRow(v, 'villager')),
      ...movers.map((m) => mapRow(m, 'mover')),
      ...sheep.map((s) => mapRow(s, 'sheep')),
    ],
  };
}

/**
 * Run all three #439 scenarios on one continuous 121-second OEL simulation board:
 *   - Seconds 0..39  (build):   6 villagers construct one 3x3 Barracks foundation.
 *   - Seconds 40..79 (passage): 2 Militia walk repeatedly across the stationary
 *                               villagers and 4 Gaia sheep.
 *   - Seconds 80..120 (gather): all 6 villagers mine the same Gold node.
 */
export function buildOelCollisionSamples(options: OelCollisionOptions = {}): OelCollisionSamples {
  const seed = options.seed ?? 439;
  const rules = options.rules ?? FALLBACK_RULES;
  const rulesOrigin = options.rulesOrigin ?? 'fallback';
  const { state, tc } = makeFlatYard(seed, rules);

  const cx = tc.position.x;
  const cy = tc.position.y;

  // 6 P1 villagers on the south/west edge of the TC, 2 P1 Militia flanking them,
  // 4 Gaia sheep parked directly in the yard corridor, and a Gold node 6 tiles east.
  const villagers: Entity[] = [
    spawnUnit(state, 'villager', 1, cx - 2.5, cy + 2.0),
    spawnUnit(state, 'villager', 1, cx - 1.5, cy + 2.4),
    spawnUnit(state, 'villager', 1, cx - 0.5, cy + 2.6),
    spawnUnit(state, 'villager', 1, cx + 0.5, cy + 2.6),
    spawnUnit(state, 'villager', 1, cx + 1.5, cy + 2.4),
    spawnUnit(state, 'villager', 1, cx + 2.5, cy + 2.0),
  ];
  const movers: Entity[] = [
    spawnUnit(state, 'militia', 1, cx - 5.5, cy + 3.2),
    spawnUnit(state, 'militia', 1, cx - 5.5, cy + 4.4),
  ];
  const sheep: Entity[] = [
    spawnUnit(state, 'sheep', 0, cx - 1.0, cy + 4.2),
    spawnUnit(state, 'sheep', 0, cx + 0.2, cy + 4.2),
    spawnUnit(state, 'sheep', 0, cx + 1.4, cy + 4.2),
    spawnUnit(state, 'sheep', 0, cx + 2.6, cy + 4.2),
  ];
  const goldNode = addNode(state, 'gold', { x: Math.round(cx + 6), y: Math.round(cy + 2) });
  // Ensure the gold node is rich enough to sustain 6 miners cleanly over 40s.
  goldNode.remaining = 800;

  updateVisibility(state);

  // Phase (a): place a 3x3 Barracks foundation at (cx, cy + 6.5) and send all 6 villagers.
  const buildPos = { x: Math.round(cx) + 0.5, y: Math.round(cy + 6) + 0.5 };
  const placeRes = applyCommand(state, {
    kind: 'build',
    player: 1,
    building: 'barracks',
    builderIds: villagers.map((v) => v.id),
    target: buildPos,
  });
  if (!placeRes.ok) {
    throw new Error(`failed to place #439 barracks foundation: ${placeRes.reason}`);
  }
  const foundation = state.entities.find((e) => e.owner === 1 && e.kind === 'barracks') ?? null;

  const samples: OelCollisionSample[] = [];
  const totalSeconds = 121;
  for (let sec = 0; sec < totalSeconds; sec += 1) {
    // Phase (b): at sec 40, stop villagers where they stand (now stationary) and
    // march the 2 Militia back and forth directly across the sheep and stationary villagers.
    if (sec === 40) {
      applyCommand(state, { kind: 'stop', player: 1, entityIds: villagers.map((v) => v.id) });
    }
    if (sec >= 40 && sec < 80 && (sec - 40) % 10 === 0) {
      const leg = Math.floor((sec - 40) / 10);
      const goingEast = leg % 2 === 0;
      // Aim directly through the sheep row (cy + 4.2) and stationary builder line (cy + 4.8).
      const targetX = goingEast ? cx + 5.5 : cx - 5.5;
      const targetY0 = leg < 2 ? cy + 4.2 : (villagers[2]?.position.y ?? cy + 4.8);
      const targetY1 = leg < 2 ? (villagers[3]?.position.y ?? cy + 4.8) : cy + 4.2;
      applyCommand(state, { kind: 'order', player: 1, entityIds: [movers[0].id], target: { x: targetX, y: targetY0 } });
      applyCommand(state, { kind: 'order', player: 1, entityIds: [movers[1].id], target: { x: targetX, y: targetY1 } });
    }
    // Phase (c): at sec 80, park movers out of the way and order all 6 villagers
    // onto the SAME Gold node.
    if (sec === 80) {
      applyCommand(state, { kind: 'stop', player: 1, entityIds: movers.map((m) => m.id) });
      applyCommand(state, {
        kind: 'order',
        player: 1,
        entityIds: villagers.map((v) => v.id),
        target: goldNode.position,
        targetId: goldNode.id,
      });
    }

    const phase: 'build' | 'passage' | 'gather' = sec < 40 ? 'build' : sec < 80 ? 'passage' : 'gather';
    samples.push(sampleState(state, sec, phase, villagers, movers, sheep, foundation));
    if (sec < totalSeconds - 1) {
      for (let t = 0; t < TICKS_PER_SECOND; t += 1) stepGame(state);
    }
  }

  return {
    format: OEL_COLLISION_FORMAT,
    source: 'oel-sim',
    seed,
    rulesOrigin,
    tickSeconds: TICK_SECONDS,
    seconds: totalSeconds,
    samples,
  };
}

function isMain(): boolean {
  return process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const value = (name: string): string | undefined => {
    const index = args.indexOf(`--${name}`);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const manifestPath = value('data') ?? 'public/imported/aoe2/manifest.json';
  const useManifest = value('data') !== 'fallback' && existsSync(manifestPath);
  const rules: GameRules = useManifest
    ? rulesFromManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
    : FALLBACK_RULES;
  const samples = buildOelCollisionSamples({
    seed: value('seed') !== undefined ? Number(value('seed')) : undefined,
    rules,
    rulesOrigin: useManifest ? 'imported' : 'fallback',
  });
  const json = JSON.stringify(samples, null, 2);
  const out = value('out');
  if (out) writeFileSync(out, `${json}\n`);
  else console.log(json);
  console.error(
    `oel-collision-samples: ${samples.samples.length} samples, rules=${samples.rulesOrigin}`
    + (out ? ` -> ${out}` : ''),
  );
}

if (isMain()) {
  await main();
}
