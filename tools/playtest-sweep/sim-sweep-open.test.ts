import { describe, expect, it } from 'vitest';
import { FALLBACK_RULES, OPEN_CIVILIZATION } from '../../src/sim/data.ts';
import { checkDeTelemetryWoodParity } from './sim-sweep.mjs';

const PROBE_NAME = 'DE telemetry parity: 3 Briton lumberjacks on TC straggler (#349/#398)';

/**
 * An owned-style ruleset the way `rulesFromManifest` builds one: the imported
 * root plus complete per-civilisation profiles. The Britons profile here is
 * the open fallback re-keyed, so the probe measures real villager behaviour
 * without needing the owned depot; the test asserts the probe ran, not any
 * particular wood number.
 */
function ownedRulesWithBritons() {
  const britons = { ...FALLBACK_RULES, origin: 'imported',
    civilization: { ...OPEN_CIVILIZATION, key: 'britons', name: 'Britons' } };
  return { ...FALLBACK_RULES, origin: 'imported', civilizations: { britons } };
}

describe('the DE telemetry wood-parity probe (#349/#398)', () => {
  it('measures the real Britons lumberjacks when the imported civilisation is loaded', () => {
    const result = checkDeTelemetryWoodParity(7, ownedRulesWithBritons());
    expect(result.name).toBe(PROBE_NAME);
    expect(result.status).toBeUndefined(); // measured: pass or fail, never a skip
    expect(result.detail).toMatch(/tree=\d+(\.\d+)?t/);
    expect(result.detail).toMatch(/firstBank=(\d+(\.\d+)?|never)s/);
    expect(result.detail).toMatch(/banked=\+\d+ wood over 123s/);
  });

  it('keeps the same check name in both modes so reports compare across them', () => {
    expect(checkDeTelemetryWoodParity(7, undefined).name).toBe(PROBE_NAME);
  });

  it('skips as absent instead of throwing when open content loads no Britons', () => {
    // Exactly what `runScenario` passes with no owned manifest: `undefined`.
    const result = checkDeTelemetryWoodParity(7, undefined);
    expect(result.status).toBe('absent');
    expect(result.ok).toBe(false);
    expect(result.detail).toContain('open-content mode');
    expect(result.detail).toContain("origin 'fallback'");
    expect(result.detail).toContain("'britons'");
    expect(result.detail).toMatch(/skipped rather than measured on a substitute/);
    // A skip records no measurement: nothing may look like parity data.
    expect(result.detail).not.toMatch(/firstBank=/);
  });

  it('also skips when an imported manifest loads other civilisations but not Britons', () => {
    const otherImport = { ...FALLBACK_RULES, origin: 'imported' };
    const result = checkDeTelemetryWoodParity(7, otherImport);
    expect(result.status).toBe('absent');
    expect(result.detail).toContain("origin 'imported'");
    expect(result.detail).toContain("'britons'");
    // Only the manifest-less case is labelled open-content mode.
    expect(result.detail).not.toContain('open-content mode');
  });

  it('treats a disabled Britons profile as not loaded, matching createGame', () => {
    const disabled = { ...FALLBACK_RULES, origin: 'imported',
      civilizations: { britons: { ...FALLBACK_RULES, origin: 'imported',
        civilization: { ...OPEN_CIVILIZATION, key: 'britons', name: 'Britons', enabled: false } } } };
    const result = checkDeTelemetryWoodParity(7, disabled);
    expect(result.status).toBe('absent');
  });
});
