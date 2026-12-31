import { availableParallelism } from 'node:os';
import { expect, it } from 'vitest';
import { maxTestWorkers } from './vitest-workers';

it('keeps SMT hosts at their physical-core count and lets large hosts use half their cores', () => {
  // The 6-core/12-thread verification host (#299) still selects six workers.
  expect(maxTestWorkers(12)).toBe(6);
  // A 32-core host runs sixteen — half its cores — where the old cap of eight
  // left three quarters of the machine idle during the checkpoint.
  expect(maxTestWorkers(32)).toBe(16);
  // Smaller hosts: at least four workers, never more than the host has.
  expect(maxTestWorkers(8)).toBe(4);
  expect(maxTestWorkers(4)).toBe(4);
  expect(maxTestWorkers(2)).toBe(2);
  // The live ceiling never exceeds the documented cap, whatever this host is.
  expect(maxTestWorkers(availableParallelism())).toBeLessThanOrEqual(16);
});
