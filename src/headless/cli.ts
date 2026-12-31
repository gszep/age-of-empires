/**
 * Headless match CLI.
 *
 *   npm run match -- --seed 7 --p2 builtin
 *   npm run match -- --seed 7 --p1 'cmd:python my_strategy.py' --out result.json
 *
 * Strategies: `builtin` (example AI), `idle`, or `cmd:<shell command>` for a
 * JSONL subprocess.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { FALLBACK_RULES, rulesFromManifest, type GameRules } from '../sim/data';
import { prepareMatch, type Strategy } from './runner';
import { builtinNoSmithStrategy, builtinStrategy, mcpStrategy, subprocessStrategy, websocketStrategy } from './strategies';
import { validateMatchConfig, explain } from '../protocol/validate';
import type { MatchConfig } from '../protocol/types';
import { launchSeed } from '../match-setup';

function parseArgs(argv: string[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith('--') || value === undefined) {
      throw new Error(`unexpected argument: ${key ?? ''} ${value ?? ''}`.trim());
    }
    args[key.slice(2)] = value;
  }
  return args;
}

function strategyFor(name: string): Strategy {
  if (name === 'builtin') return builtinStrategy();
  if (name === 'builtin-nosmith') return builtinNoSmithStrategy();
  if (name === 'idle') return { decide: () => [] };
  if (name.startsWith('cmd:')) return subprocessStrategy(name.slice(4));
  if (name.startsWith('deadline-cmd:')) return subprocessStrategy(name.slice(13), { mode: 'deadline', deadlineMs: 100 });
  if (name.startsWith('ws:')) return websocketStrategy(name.slice(3));
  if (name.startsWith('mcp:')) return mcpStrategy({ command: 'sh', args: ['-lc', name.slice(4)] });
  throw new Error(`unknown strategy '${name}'; use builtin, idle, cmd:<shell>, deadline-cmd:<shell>, ws:<url>, or mcp:<shell>`);
}

let args: Record<string, string>;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error((error as Error).message);
  console.error('usage: npm run match -- [--seed n] [--population-limit 25..500] [--p1 builtin|idle|cmd:...] [--p2 ...] [--max-time s] [--interval s] [--out file] [--replay file]');
  process.exit(2);
}
const choice = launchSeed(args.seed === undefined ? undefined : Number(args.seed));
const config: MatchConfig = { version: 2, seed: choice.seed };
if (args['max-time']) config.maxTimeSeconds = Number(args['max-time']);
if (args.interval) config.decideIntervalSeconds = Number(args.interval);
if (args.map) config.map = args.map;
if (args.mode) config.mode = args.mode as MatchConfig['mode'];
if (args['population-limit'] !== undefined) config.populationLimit = Number(args['population-limit']);
if (args['wonder-victory'] !== undefined) {
  if (!['true', 'false'].includes(args['wonder-victory'])) throw new Error('--wonder-victory must be true or false');
  config.wonderVictory = args['wonder-victory'] === 'true';
}
if (!validateMatchConfig(config)) {
  console.error(`invalid match config ${explain(validateMatchConfig)}`);
  process.exit(2);
}

// DAT-backed rules whenever the locally imported manifest exists.
const manifestPath = args.data ?? 'public/imported/aoe2/manifest.json';
const rules: GameRules = args.data !== 'fallback' && existsSync(manifestPath)
  ? rulesFromManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
  : FALLBACK_RULES;
console.error(`rules: ${rules.origin}`);

const play = prepareMatch(config, rules, choice.randomSeed);
const { result, record } = await play({
  1: strategyFor(args.p1 ?? 'builtin'),
  2: strategyFor(args.p2 ?? 'builtin'),
});
if (args.replay) writeFileSync(args.replay, `${JSON.stringify(record)}\n`);

const output = JSON.stringify(result, null, 2);
if (args.out) writeFileSync(args.out, `${output}\n`);
else await new Promise<void>(resolve => process.stdout.write(`${output}\n`, () => resolve()));
// Subprocess strategies keep stdin open; end explicitly once output is flushed.
process.exit(0);
