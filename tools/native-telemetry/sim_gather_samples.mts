/**
 * sim_gather_samples.mts - OEL simulation sampler for the #349
 * gather-rate and villager-spacing comparison.
 *
 * Runs the shared TypeScript simulation headlessly (no browser, no
 * network, no Steam) on a board with eight P1 villagers working the four
 * canary activities - two gold miners, two stone miners, two berry
 * foragers, two lumberjacks - and writes one sample per game second in
 * the documented 'oel-gather-samples/1' JSON schema, the counterpart of
 * the OEL349GatherProbe.xs native canary stream:
 *
 * {
 *   "format": "oel-gather-samples/1",
 *   "source": "oel-sim",
 *   "seed": 9,
 *   "rulesOrigin": "fallback",
 *   "tickSeconds": 0.05,
 *   "seconds": 181,
 *   "samples": [
 *     {
 *       "seq": 0, "second": 0,
 *       "banked": { "food": 200, "wood": 200, "gold": 100, "stone": 100 },
 *       "villagers": [
 *         { "id": 7, "x": 12.5, "y": 8.0,
 *           "held": { "food": 0, "wood": 0, "gold": 0, "stone": 0 },
 *           "target": { "id": 55, "node": "gold", "x": 14.0, "y": 9.5 } },
 *         { "id": 9, "missing": true }
 *       ]
 *     }
 *   ]
 * }
 *
 * Mapping notes for the comparison (compare_gather.mjs):
 *   - OEL normalizes carried berries to 'food'; the native canary holds
 *     them in engine storage 16. The comparator folds native berry carry
 *     into food before comparing carry transitions.
 *   - 'node' is the OEL NodeKind ('gold' | 'stone' | 'berries' | 'tree');
 *     'tree' is the wood activity. The native side classifies its gaia
 *     target object ids through the owned-DAT table in validate_gather.mjs.
 *   - A villager walking to a deposit has no current gather target, the
 *     same redacted shape as the native stream's untargeted rows.
 *
 * CLI (run via tsx):
 *   npx tsx tools/native-telemetry/sim_gather_samples.mts \
 *     [--seed 9] [--seconds 181] [--data <manifest.json|fallback>] [--out file.json]
 *
 * The builder is exported so compare_gather.test.ts can exercise the
 * comparison against a real OEL board rather than only synthetic fixtures.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { addNode, addStartingEntity, applyCommand, createGame, stepGame } from '../../src/sim/game';
import { unitRulesFor } from '../../src/sim/rules';
import { updateVisibility } from '../../src/sim/visibility';
import { FALLBACK_RULES, rulesFromManifest, type GameRules } from '../../src/sim/data';
import type { Entity, GameState } from '../../src/sim/types';

export const OEL_GATHER_FORMAT = 'oel-gather-samples/1';
export const TICK_SECONDS = 0.05;
const TICKS_PER_SECOND = 20;

export interface OelGatherTarget {
  id: number;
  node: string;
  x: number;
  y: number;
}

export interface OelGatherVillager {
  id: number;
  x?: number;
  y?: number;
  held?: { food: number; wood: number; gold: number; stone: number };
  target?: OelGatherTarget | null;
  missing?: boolean;
}

export interface OelGatherSample {
  seq: number;
  second: number;
  banked: { food: number; wood: number; gold: number; stone: number };
  villagers: OelGatherVillager[];
}

export interface OelGatherSamples {
  format: string;
  source: string;
  seed: number;
  rulesOrigin: string;
  tickSeconds: number;
  seconds: number;
  samples: OelGatherSample[];
}

export interface OelGatherOptions {
  seed?: number;
  seconds?: number;
  rules?: GameRules;
  rulesOrigin?: string;
}

/** The four canary activities, in the OEL NodeKind each pair works. */
const ACTIVITIES = ['gold', 'stone', 'berries', 'tree'] as const;

function entityById(state: GameState, id: number): Entity | undefined {
  return state.entities.find((candidate) => candidate.id === id && !candidate.dead);
}

/**
 * Build the OEL half of the gather/spacing comparison. Eight P1 villagers
 * work fixed node clusters placed a short walk from the town center: the
 * geometry is deterministic for the seed, the gather trips themselves
 * (walk, load, return, deposit) are the real simulation.
 */
export function buildOelGatherSamples(options: OelGatherOptions = {}): OelGatherSamples {
  const seed = options.seed ?? 9;
  const seconds = options.seconds ?? 181;
  const rules = options.rules ?? FALLBACK_RULES;
  const rulesOrigin = options.rulesOrigin ?? 'fallback';
  const state = createGame(seed, rules);

  const townCenter = state.entities.find((e) => e.owner === 1 && e.kind === 'town-center');
  if (!townCenter) throw new Error(`no P1 town center on seed ${seed}`);
  const at = (dx: number, dy: number) => ({ x: townCenter!.position.x + dx, y: townCenter!.position.y + dy });

  // Node clusters around the town center: one worked node per activity
  // pair, plus a spare bush and a second tree so depletion retargeting
  // stays inside the fixture.
  const clusters = new Map<string, Entity[]>();
  clusters.set('gold', [addNode(state, 'gold', at(7, 5))]);
  clusters.set('stone', [addNode(state, 'stone', at(7, -5))]);
  clusters.set('berries', [addNode(state, 'berries', at(-7, 5)), addNode(state, 'berries', at(-8, 6))]);
  clusters.set('tree', [addNode(state, 'tree', at(-7, -5)), addNode(state, 'tree', at(-8.5, -6.5))]);

  // Eight P1 villagers: three arrive with the board, the rest are placed
  // as starting entities beside the clusters they will work.
  const base = unitRulesFor(state, 1, 'villager');
  const villagers: Entity[] = state.entities.filter((e) => e.owner === 1 && e.kind === 'villager');
  while (villagers.length < 8) {
    const cluster = clusters.get(ACTIVITIES[villagers.length % ACTIVITIES.length])!;
    const node = cluster[0];
    villagers.push(addStartingEntity(state, 'villager', 1,
      { x: node.position.x + 1 + villagers.length * 0.25, y: node.position.y + 1 }, { hp: base.hp, radius: base.radius, cost: base.cost }));
  }
  const pinned = villagers.slice(0, 8);

  // Send each pair to its activity's first node.
  for (let slot = 0; slot < pinned.length; slot += 2) {
    const node = clusters.get(ACTIVITIES[slot / 2])![0];
    const result = applyCommand(state, {
      kind: 'order', player: 1, entityIds: [pinned[slot].id, pinned[slot + 1].id],
      target: { x: node.position.x, y: node.position.y }, targetId: node.id,
    });
    if (!result.ok) throw new Error(`gather order refused for ${ACTIVITIES[slot / 2]}: ${result.reason}`);
  }
  stepGame(state);
  updateVisibility(state);

  const sampleVillager = (villager: Entity): OelGatherVillager => {
    if (villager.dead) return { id: villager.id, missing: true };
    const held = { food: 0, wood: 0, gold: 0, stone: 0 };
    if (villager.carrying?.kind === 'food' || villager.carrying?.kind === 'wood'
      || villager.carrying?.kind === 'gold' || villager.carrying?.kind === 'stone') {
      held[villager.carrying.kind] = villager.carrying.amount;
    }
    let target: OelGatherTarget | null = null;
    const order = villager.order;
    if (order && order.kind === 'gather' && villager.activity !== 'carrying') {
      const node = entityById(state, order.targetId);
      if (node && node.kind === 'resource') {
        target = { id: node.id, node: node.node ?? 'unknown', x: node.position.x, y: node.position.y };
      }
    }
    return {
      id: villager.id,
      x: Math.round(villager.position.x * 1000) / 1000,
      y: Math.round(villager.position.y * 1000) / 1000,
      held,
      target,
    };
  };

  const samples: OelGatherSample[] = [];
  // Mirror the native canary exactly: `seconds` samples, seq 0..seconds-1,
  // spanning seconds-1 game seconds (the canary writes 181 frames 0..180).
  for (let second = 0; second < seconds; second += 1) {
    const p1 = state.players[1];
    samples.push({
      seq: second,
      second,
      banked: { food: p1.food, wood: p1.wood, gold: p1.gold, stone: p1.stone },
      villagers: pinned.map(sampleVillager),
    });
    if (second < seconds) {
      for (let tick = 0; tick < TICKS_PER_SECOND; tick += 1) stepGame(state);
    }
  }

  return {
    format: OEL_GATHER_FORMAT,
    source: 'oel-sim',
    seed,
    rulesOrigin,
    tickSeconds: TICK_SECONDS,
    seconds,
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
  const samples = buildOelGatherSamples({
    seed: value('seed') !== undefined ? Number(value('seed')) : undefined,
    seconds: value('seconds') !== undefined ? Number(value('seconds')) : undefined,
    rules,
    rulesOrigin: useManifest ? 'imported' : 'fallback',
  });
  const json = JSON.stringify(samples, null, 2);
  const out = value('out');
  if (out) {
    writeFileSync(out, `${json}\n`);
  } else {
    console.log(json);
  }
  const last = samples.samples[samples.samples.length - 1];
  console.error(
    `oel-gather-samples: ${samples.samples.length} samples, rules=${samples.rulesOrigin}, `
    + `banked f/w/g/s=${last.banked.food}/${last.banked.wood}/${last.banked.gold}/${last.banked.stone}`
    + (out ? ` -> ${out}` : ''),
  );
}

if (isMain()) {
  await main();
}
