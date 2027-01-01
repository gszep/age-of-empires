#!/usr/bin/env node
/**
 * Headless Historical Campaign Validator, Template Exporter & Playability CLI.
 *
 * Usage:
 *   node --import tsx tools/campaign-cli.mjs --list
 *   node --import tsx tools/campaign-cli.mjs --export hastings-1066 --out /tmp/hastings.json
 *   node --import tsx tools/campaign-cli.mjs --verify /tmp/hastings.json --ticks 60 --difficulty moderate --seed 7
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assignTeamRoles, coopAiCommands } from '../src/sim/ai-roles.ts';
import { occupiedSeats } from '../src/sim/army-teams.ts';
import {
  ARABIA_COOP_3V2_ACCOUNT,
  compileBattleAccountToGame,
  HASTINGS_1066_ACCOUNT,
  WINDSOR_1216_ACCOUNT,
  WINDSOR_1216_GRAND_SIEGE_ACCOUNT,
} from '../src/sim/battle-account.ts';
import {
  parseBattleAccountJson,
  serializeBattleAccount,
} from '../src/sim/battle-account-io.ts';
import { checksumState } from '../src/sim/checksum.ts';
import { applyCommand, stepGame } from '../src/sim/game.ts';
import { applyScenarioDifficulty } from '../src/sim/historical-scenarios.ts';
import { isOpenWater, TERRAIN_BEACH } from '../src/sim/mapgen.ts';
import { observe } from '../src/sim/observe.ts';

export const BUILTIN_ACCOUNTS = {
  'arabia-coop-3v2': ARABIA_COOP_3V2_ACCOUNT,
  'hastings-1066': HASTINGS_1066_ACCOUNT,
  'windsor-1216': WINDSOR_1216_ACCOUNT,
  'windsor-1216-grand-siege': WINDSOR_1216_GRAND_SIEGE_ACCOUNT,
};

const VALID_DIFFICULTIES = new Set(['standard', 'moderate', 'hard']);

export function parseCampaignCliArgs(argv) {
  const args = {
    list: false,
    exportId: undefined,
    out: undefined,
    verify: undefined,
    ticks: 60,
    difficulty: 'standard',
    seed: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--list') {
      args.list = true;
    } else if (flag === '--export') {
      args.exportId = argv[++i];
    } else if (flag === '--out') {
      args.out = argv[++i];
    } else if (flag === '--verify') {
      args.verify = argv[++i];
    } else if (flag === '--ticks') {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 0 || n > 10_000) {
        return { ok: false, error: `--ticks must be an integer in 0..10000` };
      }
      args.ticks = n;
    } else if (flag === '--difficulty') {
      const d = argv[++i];
      if (!VALID_DIFFICULTIES.has(d)) {
        return { ok: false, error: `--difficulty must be standard|moderate|hard (got ${String(d)})` };
      }
      args.difficulty = d;
    } else if (flag === '--seed') {
      const s = Number(argv[++i]);
      if (!Number.isInteger(s) || s < 1 || s > 0xffffffff) {
        return { ok: false, error: `--seed must be an integer in 1..4294967295` };
      }
      args.seed = s;
    } else {
      return { ok: false, error: `unknown argument: ${flag}` };
    }
  }
  const modes = [args.list, args.exportId !== undefined, args.verify !== undefined].filter(Boolean).length;
  if (modes !== 1) {
    return { ok: false, error: 'specify exactly one of --list, --export <id> --out <path>, or --verify <path-or-id>' };
  }
  if (args.exportId !== undefined && !args.out) {
    return { ok: false, error: '--export requires --out <path>' };
  }
  return { ok: true, args };
}

export function verifyBattleAccountPlayability(rawText, options = {}) {
  const ticks = options.ticks ?? 60;
  const difficulty = options.difficulty ?? 'standard';
  const parsed = parseBattleAccountJson(rawText);
  if (!parsed.ok) {
    return { ok: false, errors: parsed.errors };
  }
  const spec = parsed.spec;
  const seed = options.seed ?? spec.defaultSeed;
  const compiled = compileBattleAccountToGame(spec, { seed, fallbackCiv: true });
  applyScenarioDifficulty(compiled.state, difficulty, 1);
  const state = compiled.state;

  const errors = [];
  for (const e of state.entities) {
    if (e.owner === 0 || e.kind === 'town-center' || e.dead) continue;
    const tile = Math.floor(e.position.y) * state.width + Math.floor(e.position.x);
    if (state.terrain[tile] === TERRAIN_BEACH || isOpenWater(state.terrain[tile])) {
      errors.push(`invalid water/beach spawn for ${e.kind}#${e.id} (seat ${e.owner})`);
    }
  }

  const seats = occupiedSeats(state);
  const roles = new Map([
    ...assignTeamRoles(state, 1),
    ...assignTeamRoles(state, 2),
  ]);
  const commandsAppliedBySeat = Object.fromEntries(seats.map(s => [s, 0]));

  for (let t = 0; t < ticks; t++) {
    stepGame(state);
    if (state.tick % 10 === 0) {
      for (const seat of seats) {
        const cmds = coopAiCommands(observe(state, seat), { role: roles.get(seat) });
        for (const cmd of cmds) {
          if (applyCommand(state, cmd).ok) commandsAppliedBySeat[seat]++;
        }
      }
    }
  }

  for (const seat of seats) {
    const p = state.players[seat];
    for (const r of ['food', 'wood', 'gold', 'stone']) {
      if (!Number.isFinite(p[r])) errors.push(`non-finite ${r} on seat ${seat}`);
    }
    if (ticks >= 10 && commandsAppliedBySeat[seat] === 0) {
      errors.push(`seat ${seat} issued 0 commands over ${ticks} ticks`);
    }
  }

  return {
    ok: errors.length === 0,
    id: spec.id,
    map: spec.map,
    width: state.width,
    height: state.height,
    seed,
    difficulty,
    ticks,
    checksum: checksumState(state),
    placedUnitsBySeat: compiled.placedUnitsBySeat,
    commandsAppliedBySeat,
    errors,
  };
}

export function runCampaignCli(argv) {
  const parsed = parseCampaignCliArgs(argv);
  if (!parsed.ok) {
    return { exitCode: 2, payload: { ok: false, errors: [parsed.error] } };
  }
  const { args } = parsed;

  if (args.list) {
    const items = Object.values(BUILTIN_ACCOUNTS).map(acc => ({
      id: acc.id,
      title: acc.title,
      year: acc.year,
      map: acc.map,
      defaultSeed: acc.defaultSeed,
      seats: acc.sides.reduce((n, s) => n + s.seats.length, 0),
      objectives: acc.objectives.length,
    }));
    return { exitCode: 0, payload: { ok: true, accounts: items } };
  }

  if (args.exportId !== undefined) {
    const acc = Object.hasOwn(BUILTIN_ACCOUNTS, args.exportId) ? BUILTIN_ACCOUNTS[args.exportId] : undefined;
    if (!acc) {
      return { exitCode: 2, payload: { ok: false, errors: [`unknown built-in battle account "${args.exportId}"`] } };
    }
    const outPath = resolve(args.out);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, serializeBattleAccount(acc), 'utf8');
    return { exitCode: 0, payload: { ok: true, exported: acc.id, out: outPath } };
  }

  let rawText;
  if (Object.hasOwn(BUILTIN_ACCOUNTS, args.verify)) {
    rawText = serializeBattleAccount(BUILTIN_ACCOUNTS[args.verify]);
  } else {
    try {
      rawText = readFileSync(resolve(args.verify), 'utf8');
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return { exitCode: 2, payload: { ok: false, errors: [`could not read "${args.verify}": ${msg}`] } };
    }
  }

  try {
    const report = verifyBattleAccountPlayability(rawText, {
      ticks: args.ticks,
      difficulty: args.difficulty,
      seed: args.seed,
    });
    return { exitCode: report.ok ? 0 : 2, payload: report };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { exitCode: 2, payload: { ok: false, errors: [msg] } };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { exitCode, payload } = runCampaignCli(process.argv.slice(2));
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  process.exit(exitCode);
}
