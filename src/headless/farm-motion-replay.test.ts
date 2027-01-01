import { expect, it } from 'vitest';
import frozen from './fixtures/pre-farm-motion-v13.json';
import { replayRecord, runMatch } from './runner';
import { MATCH_FORMAT_VERSION, PROTOCOL_VERSION, type MatchRecord } from '../protocol/types';
import { validateMatchConfig, validateMatchRecord, validateMatchResult } from '../protocol/validate';
import { validRecordedMode } from '../match-setup';
import { FALLBACK_RULES } from '../sim/data';
import { placementLegal } from '../sim/game';
import { launchGame } from '../launch-game';
import type { Command, Point } from '../sim/types';

// Captured with untouched f8acf8c1ccec2860efed4b0f651cafc52138ad95 game.ts
// by .local/escalation-350/replay-proof.mts in the motion worker's tree.
// Copy the original file byte-for-byte; never regenerate its 18 legacy hashes.
it('replays the frozen pre-motion v13 farm through every original checksum', () => {
  const wire = JSON.parse(JSON.stringify(frozen)) as MatchRecord;
  expect(validateMatchRecord(wire)).toBe(true);
  expect(validateMatchResult(wire.result)).toBe(true);
  expect(validRecordedMode(wire.version, wire.mode)).toBe(true);
  expect(wire.checksums).toHaveLength(18);
  expect(replayRecord(wire, undefined, state => expect(state).not.toHaveProperty('farmMotionVersion'))
    ).toEqual({ ok: true, checked: 18 });
  // Relabelling must not silently upgrade a historical recording.
  expect(replayRecord({ ...wire, version: 14 }).ok).toBe(false);
});

it('records fresh current-format farming, validates wire formats, and replays motion and every checksum', async () => {
  expect(MATCH_FORMAT_VERSION).toBe(20);
  expect(PROTOCOL_VERSION).toBe(12);
  // Old launch configs still start current matches, not historical simulations.
  const config = { version: 13 as const, seed: frozen.seed, maxTimeSeconds: frozen.maxTimeSeconds };
  const commands = (frozen as MatchRecord).commands;
  expect(validateMatchConfig(config)).toBe(true);
  expect(validateMatchConfig({ ...config, version: 14 })).toBe(true);
  // Current format-19 rules require a completed Mill before any farm (#405),
  // so the fresh recording builds one first instead of overriding the rule:
  // this test exercises exactly the rules a real match now enforces.
  const farmCommand = commands[0]!.command;
  expect(farmCommand.kind).toBe('build');
  const farmTarget = (farmCommand as Extract<Command, { kind: 'build' }>).target as Point;
  const reference = launchGame({ ...config, map: 'arabia' }, FALLBACK_RULES).state;
  const builders = reference.entities
    .filter(e => e.owner === 1 && e.kind === 'villager').map(e => e.id);
  const millTarget = (() => {
    for (let r = 3; r <= 14; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const p = { x: Math.floor(farmTarget.x) + dx + 0.5, y: Math.floor(farmTarget.y) + dy + 0.5 };
          if (placementLegal(reference, 'mill', p, 'x', 1).ok) return p;
        }
      }
    }
    throw new Error('no legal mill spot near the recorded farm');
  })();
  const millBuild: Command = {
    kind: 'build', player: 1, builderIds: [builders[1]!, builders[2]!],
    building: 'mill', target: millTarget,
  };
  let farmSent = false;
  const { record, result } = await runMatch(config, {
    1: { decide: ({ observation }) => {
      if (observation.time === 0) return [millBuild];
      // Only place the recorded farm once the Mill is complete, as the
      // format-19 gate itself would demand of a real player.
      if (!farmSent && observation.entities.some(e => e.kind === 'mill' && e.owner === 1
        && e.buildProgress === undefined)) {
        farmSent = true;
        return [farmCommand];
      }
      return [];
    } },
    2: { decide: () => [] },
  });
  expect(record.version).toBe(MATCH_FORMAT_VERSION);
  expect(result.version).toBe(MATCH_FORMAT_VERSION);
  expect(result.rejectedCommands).toEqual([]);
  expect(record.commands).toHaveLength(2);
  expect(record.commands[0]).toEqual({ tick: 0, command: millBuild });
  expect(record.commands[1]!.tick).toBeGreaterThan(0);
  expect(record.commands[1]!.command).toEqual(farmCommand);
  const wire = JSON.parse(JSON.stringify(record)) as MatchRecord;
  expect(validateMatchRecord(wire)).toBe(true);
  expect(validateMatchResult(result)).toBe(true);
  expect(validRecordedMode(wire.version, wire.mode)).toBe(true);
  expect(wire.checksums).toHaveLength(18);
  let movingHarvestTicks = 0;
  expect(replayRecord(wire, undefined, state => {
    expect(state.farmMotionVersion).toBe(1);
    expect(state.buildingPrereqVersion).toBe(1);
    const worker = state.entities.find(e => e.id === 2)!;
    if (worker.order.kind === 'gather' && worker.carrying?.kind === 'food'
      && worker.carrying.amount >= 2 && worker.activity === 'moving') movingHarvestTicks++;
  })).toEqual({ ok: true, checked: 18 });
  expect(movingHarvestTicks).toBeGreaterThan(0);
  expect(replayRecord({ ...wire, version: 13 }).ok).toBe(false);
  expect(validateMatchConfig({ ...config, version: MATCH_FORMAT_VERSION + 1 })).toBe(false);
  expect(validateMatchRecord({ ...wire, version: MATCH_FORMAT_VERSION + 1 })).toBe(false);
  expect(validateMatchResult({ ...result, version: MATCH_FORMAT_VERSION + 1 })).toBe(false);
  expect(validRecordedMode(MATCH_FORMAT_VERSION + 1, 'random-map')).toBe(false);
  expect(replayRecord({ ...wire, version: MATCH_FORMAT_VERSION + 1 } as unknown as MatchRecord).ok).toBe(false);
});
