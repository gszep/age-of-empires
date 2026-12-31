import { describe, expect, it } from 'vitest';
import {
  alliesOf,
  armyIds,
  commandableSeatIds,
  enemiesOf,
  humanSeatIds,
  legacyTwoHumanRoster,
  liveModelSeatIds,
  parseArmyRoster,
  seatOf,
  teamOfSeat,
  type ArmyRosterDraft,
  type ParsedArmyRoster,
  type RosterRules,
} from './army-roster';

/** Fake ids only: model and provider ids are data, never a hardcoded catalogue. */
const rules = (): RosterRules => ({
  availableCivs: ['britons', 'inca'],
  enabledModels: [
    { id: 'sentinel-a', providerID: 'lab-fixture' },
    { id: 'sentinel-b', providerID: 'lab-fixture', variant: 'reasoning' },
  ],
});

const humanSeat = (id: number, team: number, color: number, civ = 'britons') =>
  ({ id, team, color, civ, controller: { kind: 'human' as const } });

const modelSeat = (id: number, team: number, color: number, civ = 'inca') =>
  ({ id, team, color, civ, controller: { kind: 'live-model' as const, id: 'sentinel-a', providerID: 'lab-fixture' } });

function parsedRoster(input: unknown): ParsedArmyRoster {
  const result = parseArmyRoster(input, rules());
  if (!result.ok) throw new Error(`expected the roster to parse: ${JSON.stringify(result.issues)}`);
  return result.roster;
}

function parseIssues(input: unknown) {
  const result = parseArmyRoster(input, rules());
  if (result.ok) throw new Error('expected the roster to fail validation');
  return result.issues;
}

describe('army roster contract', () => {
  it('parses the explicit legacy two-human roster', () => {
    const roster = parsedRoster(legacyTwoHumanRoster(['britons', 'inca']));
    expect(armyIds(roster)).toEqual([1, 2]);
    expect(humanSeatIds(roster)).toEqual([1, 2]);
    expect(liveModelSeatIds(roster)).toEqual([]);
    expect(alliesOf(roster, 1)).toEqual([]);
    expect(enemiesOf(roster, 1)).toEqual([2]);
    expect(teamOfSeat(roster, 2)).toBe(2);
    expect(seatOf(roster, 1)).toEqual({ id: 1, team: 1, color: 1, civ: 'britons', controller: { kind: 'human' } });
  });

  it('keeps unvalidated drafts away from roster-typed helpers', () => {
    const draft = legacyTwoHumanRoster(['britons', 'inca']);
    // @ts-expect-error an unvalidated draft must never satisfy the parsed-roster type
    const asRoster: ParsedArmyRoster = draft;
    expect(asRoster.seats).toHaveLength(2); // the regression itself is the compile-time expectation above
    const result = parseArmyRoster(draft, rules());
    if (!result.ok) throw new Error('expected the legacy draft to parse');
    expect(armyIds(result.roster)).toEqual([1, 2]);
  });

  it('returns a deterministic frozen snapshot independent of caller mutation', () => {
    const draft: ArmyRosterDraft = { seats: [modelSeat(2, 2, 2), humanSeat(1, 1, 1)] };
    const first = parseArmyRoster(draft, rules());
    const second = parseArmyRoster(JSON.parse(JSON.stringify(draft)), rules());
    if (!first.ok || !second.ok) throw new Error('expected the roster to parse');
    expect(second.roster).toEqual(first.roster);
    expect(second.roster).not.toBe(first.roster);
    expect(first.roster.seats.map(seat => seat.id)).toEqual([1, 2]); // sorted by army id
    const model = first.roster.seats[1];
    expect(model.controller).toEqual({ kind: 'live-model', id: 'sentinel-a', providerID: 'lab-fixture' });
    (draft.seats[0] as { civ: string }).civ = 'huns';
    (draft.seats[0].controller as unknown as { id: string }).id = 'tampered';
    expect(model.civ).toBe('inca');
    expect(model.controller).toEqual({ kind: 'live-model', id: 'sentinel-a', providerID: 'lab-fixture' });
    expect(Object.isFrozen(first.roster) && Object.isFrozen(first.roster.seats) && Object.isFrozen(model) && Object.isFrozen(model.controller)).toBe(true);
    expect(() => { (model as { id: number }).id = 9; }).toThrow();
  });

  it('parses two allied humans versus three independent fake models', () => {
    const roster = parsedRoster({ seats: [
      humanSeat(1, 1, 1),
      { ...humanSeat(2, 1, 2), civ: 'inca' },
      modelSeat(3, 2, 3),
      { id: 4, team: 3, color: 4, civ: 'britons', controller: { kind: 'live-model', id: 'sentinel-b', providerID: 'lab-fixture', variant: 'reasoning' } },
      modelSeat(5, 4, 5),
    ] });
    expect(armyIds(roster)).toEqual([1, 2, 3, 4, 5]);
    expect(humanSeatIds(roster)).toEqual([1, 2]);
    expect(liveModelSeatIds(roster)).toEqual([3, 4, 5]);
    expect(alliesOf(roster, 1)).toEqual([2]);
    expect(alliesOf(roster, 3)).toEqual([]);
    expect(enemiesOf(roster, 2)).toEqual([3, 4, 5]);
    expect(enemiesOf(roster, 4)).toEqual([1, 2, 3, 5]);
    expect(commandableSeatIds(roster, 5)).toEqual([5]);
    expect(seatOf(roster, 4).controller).toEqual({ kind: 'live-model', id: 'sentinel-b', providerID: 'lab-fixture', variant: 'reasoning' });
  });

  it('parses a four-seat roster: two allied humans versus two allied models', () => {
    const roster = parsedRoster({ seats: [humanSeat(1, 1, 1), humanSeat(2, 1, 2), modelSeat(3, 2, 3), modelSeat(4, 2, 4)] });
    expect(armyIds(roster)).toEqual([1, 2, 3, 4]);
    expect(alliesOf(roster, 3)).toEqual([4]);
    expect(enemiesOf(roster, 3)).toEqual([1, 2]);
    expect(commandableSeatIds(roster, 4)).toEqual([4]);
  });

  it('parses two allied humans versus three allied distinct fake models', () => {
    const policy = rules();
    const models = [...policy.enabledModels, { id: 'sentinel-c', providerID: 'lab-fixture' }];
    const result = parseArmyRoster({ seats: [
      humanSeat(1, 1, 1),
      humanSeat(2, 1, 2, 'inca'),
      ...models.map((model, index) => ({
        id: index + 3, team: 2, color: index + 3, civ: 'inca',
        controller: { kind: 'live-model', ...model },
      })),
    ] }, { ...policy, enabledModels: models });
    if (!result.ok) throw new Error(`expected allied 2v3 to parse: ${JSON.stringify(result.issues)}`);
    const roster = result.roster;
    expect(armyIds(roster)).toEqual([1, 2, 3, 4, 5]);
    expect(humanSeatIds(roster)).toEqual([1, 2]);
    expect(liveModelSeatIds(roster)).toEqual([3, 4, 5]);
    expect(armyIds(roster).map(id => teamOfSeat(roster, id))).toEqual([1, 1, 2, 2, 2]);
    for (const id of armyIds(roster)) {
      const team = id <= 2 ? [1, 2] : [3, 4, 5];
      expect(alliesOf(roster, id)).toEqual(team.filter(ally => ally !== id));
      expect(enemiesOf(roster, id)).toEqual(id <= 2 ? [3, 4, 5] : [1, 2]);
      expect(commandableSeatIds(roster, id)).toEqual([id]);
    }
    for (const [index, model] of models.entries()) {
      expect(seatOf(roster, index + 3).controller).toEqual({ kind: 'live-model', ...model });
    }
  });

  it('accepts arbitrary team splits for 2..5 occupied seats', () => {
    const splits = [
      [humanSeat(1, 1, 1), humanSeat(2, 2, 2)],                                            // 1v1
      [humanSeat(1, 1, 1), humanSeat(2, 1, 2), modelSeat(3, 2, 3)],                        // 2v1
      [humanSeat(1, 1, 1), modelSeat(2, 2, 2), modelSeat(3, 3, 3)],                        // 1v1v1
      [humanSeat(1, 1, 1), humanSeat(2, 1, 2), modelSeat(3, 2, 3), modelSeat(4, 3, 4), modelSeat(5, 3, 5)], // 2v2v1
      [humanSeat(1, 1, 1), modelSeat(2, 2, 2), modelSeat(3, 3, 3), modelSeat(4, 4, 4), modelSeat(5, 5, 5)], // five solo teams
    ];
    for (const seats of splits) {
      const result = parseArmyRoster({ seats }, rules());
      if (!result.ok) throw new Error(`expected split to parse: ${JSON.stringify(result.issues)}`);
      expect(armyIds(result.roster)).toEqual([...seats].map(seat => seat.id).sort((a, b) => a - b));
    }
  });

  it('rejects non-object rosters and malformed seats arrays', () => {
    for (const bad of [null, 'two-humans', 2, []]) {
      expect(parseArmyRoster(bad, rules()).ok).toBe(false);
    }
    const rejected = parseArmyRoster(null, rules());
    if (rejected.ok) throw new Error('expected issues');
    expect(rejected.issues.some(issue => issue.code === 'not-an-object' && issue.path === 'roster')).toBe(true);
    expect(parseIssues({}).some(issue => issue.code === 'missing-field' && issue.path === 'roster.seats')).toBe(true);
    expect(parseIssues({ seats: 'two' }).some(issue => issue.code === 'invalid-field' && issue.path === 'roster.seats')).toBe(true);
    expect(parseIssues({ seats: ['nope'] }).some(issue => issue.code === 'not-an-object' && issue.path === 'seats[0]')).toBe(true);
  });

  it('rejects sparse seat arrays: holes are not occupied seats', () => {
    const allHoles = parseArmyRoster({ seats: new Array(4) }, rules()); // every index is a hole
    expect(allHoles.ok).toBe(false);
    if (!allHoles.ok) expect(allHoles.issues.some(issue => issue.code === 'invalid-field' && issue.path === 'roster.seats')).toBe(true);
    const partial = [humanSeat(1, 1, 1), , humanSeat(3, 2, 3)]; // hole at index 1
    const partialResult = parseArmyRoster({ seats: partial }, rules());
    expect(partialResult.ok).toBe(false);
  });

  it('rejects sparse policy lists fail-closed', () => {
    const draft = legacyTwoHumanRoster(['britons', 'inca']);
    const sparseCivs = parseArmyRoster(draft, { availableCivs: ['britons', , 'inca'], enabledModels: [] } as unknown as RosterRules);
    expect(sparseCivs.ok).toBe(false);
    const sparseModels = parseArmyRoster(draft, { availableCivs: ['britons', 'inca'], enabledModels: new Array(2) } as unknown as RosterRules);
    expect(sparseModels.ok).toBe(false);
  });

  describe.each([
    { name: 'all holes balanced by named properties', corrupt: (_values: unknown[]) =>
      Object.assign(new Array(2), { a: 1, b: 1 }) },
    { name: 'a partial hole balanced by a named property', corrupt: (values: unknown[]) => {
      delete values[1];
      return Object.assign(values, { a: 1 });
    } },
    { name: 'an inherited index balanced by a named property', corrupt: (values: unknown[]) => {
      const prototype = Object.create(Array.prototype);
      prototype[1] = values[1];
      delete values[1];
      Object.setPrototypeOf(values, prototype);
      return Object.assign(values, { a: 1 });
    } },
    { name: 'a dense array with a named property', corrupt: (values: unknown[]) =>
      Object.assign(values, { a: 1 }) },
    { name: 'a dense array with a non-enumerable stray property', corrupt: (values: unknown[]) =>
      Object.defineProperty(values, 'a', { value: 1 }) },
    { name: 'a dense array with a symbol property', corrupt: (values: unknown[]) =>
      Object.assign(values, { [Symbol('extra')]: 1 }) },
  ])('rejects $name', ({ corrupt }) => {
    it('in seats without returning a partial roster', () => {
      // After losing index 1, two valid opposing seats still remain: reject
      // the malformed array itself rather than relying on roster constraints.
      const result = parseArmyRoster({ seats: corrupt([humanSeat(1, 1, 1), humanSeat(2, 1, 2), modelSeat(3, 2, 3)]) }, rules());
      expect(result.ok).toBe(false);
      expect(result).not.toHaveProperty('roster');
      if (!result.ok) expect(result.issues).toEqual([
        expect.objectContaining({ code: 'invalid-field', path: 'roster.seats' }),
      ]);
    });

    it.each(['availableCivs', 'enabledModels'] as const)('in policy.%s without half-applying policy', field => {
      const policy = rules();
      const malformed = { ...policy, [field]: corrupt([...policy[field]]) } as RosterRules;
      const result = parseArmyRoster(legacyTwoHumanRoster(['britons', 'inca']), malformed);
      expect(result.ok).toBe(false);
      expect(result).not.toHaveProperty('roster');
      if (!result.ok) expect(result.issues).toEqual([
        expect.objectContaining({ code: 'invalid-field', path: `rules.${field}` }),
      ]);
    });
  });

  it('rejects unexpected top-level fields including spectator lists and secrets', () => {
    const draft = legacyTwoHumanRoster(['britons', 'inca']);
    expect(parseIssues({ ...draft, spectators: ['a-friend'] }).some(issue => issue.code === 'unexpected-field' && issue.path === 'roster')).toBe(true);
    expect(parseIssues({ ...draft, apiKey: 'sk-live-PRIVATE' }).some(issue => issue.code === 'unexpected-field' && issue.path === 'roster')).toBe(true);
  });

  it('requires 2..5 occupied seats', () => {
    expect(parseIssues({ seats: [humanSeat(1, 1, 1)] }).some(issue => issue.code === 'seat-count')).toBe(true);
    const six = [humanSeat(1, 1, 1), modelSeat(2, 2, 2), modelSeat(3, 1, 3), modelSeat(4, 2, 4), modelSeat(5, 1, 5), modelSeat(6, 2, 6)];
    expect(parseIssues({ seats: six }).some(issue => issue.code === 'seat-count')).toBe(true);
  });

  it('rejects invalid and duplicate army ids', () => {
    expect(parseIssues({ seats: [humanSeat(0, 1, 1), modelSeat(2, 2, 2)] }).some(issue => issue.code === 'invalid-field' && issue.path === 'seats[0].id')).toBe(true); // gaia excluded
    expect(parseIssues({ seats: [humanSeat(6, 1, 1), modelSeat(2, 2, 2)] }).some(issue => issue.code === 'invalid-field' && issue.path === 'seats[0].id')).toBe(true);
    expect(parseIssues({ seats: [{ ...humanSeat(1, 1, 1), id: 2.5 }, modelSeat(2, 2, 2)] }).some(issue => issue.code === 'invalid-field' && issue.path === 'seats[0].id')).toBe(true);
    expect(parseIssues({ seats: [humanSeat(1, 1, 1), modelSeat(1, 2, 2)] }).some(issue => issue.code === 'duplicate-id')).toBe(true);
  });

  it('rejects invalid and duplicate player colors', () => {
    expect(parseIssues({ seats: [humanSeat(1, 1, 0), modelSeat(2, 2, 2)] }).some(issue => issue.code === 'invalid-field' && issue.path === 'seats[0].color')).toBe(true);
    expect(parseIssues({ seats: [humanSeat(1, 1, 9), modelSeat(2, 2, 2)] }).some(issue => issue.code === 'invalid-field' && issue.path === 'seats[0].color')).toBe(true);
    expect(parseIssues({ seats: [humanSeat(1, 1, 3), modelSeat(2, 2, 3)] }).some(issue => issue.code === 'duplicate-color')).toBe(true);
  });

  it('rejects empty and unknown civilization keys', () => {
    expect(parseIssues({ seats: [humanSeat(1, 1, 1, ''), modelSeat(2, 2, 2)] }).some(issue => issue.code === 'invalid-field' && issue.path === 'seats[0].civ')).toBe(true);
    expect(parseIssues({ seats: [humanSeat(1, 1, 1, 'huns'), modelSeat(2, 2, 2)] }).some(issue => issue.code === 'unknown-civ')).toBe(true);
  });

  it('rejects spectator seats, models outside the allowlist and smuggled fields', () => {
    const spectator = { seats: [humanSeat(1, 1, 1), { id: 2, team: 2, color: 2, civ: 'inca', controller: { kind: 'spectator' } }] };
    expect(parseIssues(spectator).some(issue => issue.code === 'spectator-seat' && issue.path === 'seats[1].controller')).toBe(true);

    const disabled = { seats: [humanSeat(1, 1, 1), { id: 2, team: 2, color: 2, civ: 'inca', controller: { kind: 'live-model', id: 'sentinel-z', providerID: 'lab-fixture' } }] };
    expect(parseIssues(disabled).some(issue => issue.code === 'model-not-enabled')).toBe(true);

    const noVariant = { seats: [humanSeat(1, 1, 1), { id: 2, team: 2, color: 2, civ: 'inca', controller: { kind: 'live-model', id: 'sentinel-b', providerID: 'lab-fixture' } }] };
    expect(parseIssues(noVariant).some(issue => issue.code === 'model-not-enabled')).toBe(true);

    const secretController = { seats: [humanSeat(1, 1, 1), { id: 2, team: 2, color: 2, civ: 'inca', controller: { kind: 'live-model', id: 'sentinel-a', providerID: 'lab-fixture', apiKey: 'sk-live-PRIVATE' } }] };
    expect(parseIssues(secretController).some(issue => issue.code === 'unexpected-field' && issue.path === 'seats[1].controller')).toBe(true);

    const secretSeat = { seats: [{ ...humanSeat(1, 1, 1), session: 'tok-PRIVATE' }, modelSeat(2, 2, 2)] };
    expect(parseIssues(secretSeat).some(issue => issue.code === 'unexpected-field' && issue.path === 'seats[0]')).toBe(true);
  });

  it('matches enabled models by exact fields, never by ambiguous concatenation', () => {
    // These different tuples collide under the original NUL-delimited key.
    // Escapes keep the source textual while supplying actual NULs at runtime.
    expect(['lab', 'fixture\u0000sentinel-a', ''].join('\u0000'))
      .toBe(['lab\u0000fixture', 'sentinel-a', ''].join('\u0000'));
    const separatorRules: RosterRules = { availableCivs: ['britons', 'inca'], enabledModels: [{ id: 'fixture\u0000sentinel-a', providerID: 'lab' }] };
    const splitAcrossFields = parseArmyRoster({ seats: [humanSeat(1, 1, 1), { id: 2, team: 2, color: 2, civ: 'inca', controller: { kind: 'live-model', id: 'sentinel-a', providerID: 'lab\u0000fixture' } }] }, separatorRules);
    expect(splitAcrossFields.ok).toBe(false);
    if (!splitAcrossFields.ok) expect(splitAcrossFields.issues).toContainEqual(
      expect.objectContaining({ code: 'model-not-enabled', path: 'seats[1].controller' }),
    );
    // The entry itself stays selectable with its embedded separator.
    const exactMatch = parseArmyRoster({ seats: [humanSeat(1, 1, 1), { id: 2, team: 2, color: 2, civ: 'inca', controller: { kind: 'live-model', id: 'fixture\u0000sentinel-a', providerID: 'lab' } }] }, separatorRules);
    if (!exactMatch.ok) throw new Error(`expected the embedded-separator model to be selectable: ${JSON.stringify(exactMatch.issues)}`);
    expect(liveModelSeatIds(exactMatch.roster)).toEqual([2]);
    // Variants are distinct fields: a different or missing variant never satisfies a variant entry.
    const wrongVariant = parseArmyRoster({ seats: [humanSeat(1, 1, 1), { id: 2, team: 2, color: 2, civ: 'inca', controller: { kind: 'live-model', id: 'sentinel-b', providerID: 'lab-fixture', variant: 'fast' } }] }, rules());
    expect(wrongVariant.ok).toBe(false);
  });

  it('never echoes untrusted field names or values in issues', () => {
    const bad = {
      seats: [
        { id: 1, team: 1, color: 1, civ: 'huns-SECRET-CIV', controller: { kind: 'human' } },
        { id: 2, team: 2, color: 2, civ: 'inca', apiKey: 'sk-live-PRIVATE-VALUE', controller: { kind: 'human' } },
        { id: 3, team: 2, color: 3, civ: 'inca', controller: { kind: 'live-model', id: 'sentinel-SECRET', providerID: 'lab-SECRET' } },
      ],
      spectators: 'audience-SECRET',
    };
    const issues = parseIssues(bad);
    const text = JSON.stringify(issues);
    for (const secret of ['apiKey', 'session', 'spectators', 'sk-live-PRIVATE-VALUE', 'tok-PRIVATE', 'huns-SECRET-CIV', 'sentinel-SECRET', 'lab-SECRET', 'audience-SECRET']) {
      expect(text).not.toContain(secret);
    }
    // Failures still report where they happened, via static paths and numeric indices.
    expect(text).toContain('unknown-civ');
    expect(text).toContain('unexpected-field');
    expect(text).toContain('model-not-enabled');
    expect(text).toContain('seats[1]');
    expect(text).toContain('roster');
  });

  it('requires a human seat and two teams', () => {
    expect(parseIssues({ seats: [modelSeat(1, 1, 1), modelSeat(2, 2, 2)] }).some(issue => issue.code === 'no-human-seat')).toBe(true);
    expect(parseIssues({ seats: [humanSeat(1, 1, 1), humanSeat(2, 1, 2)] }).some(issue => issue.code === 'too-few-teams')).toBe(true);
  });

  it('reports every independent issue in deterministic order', () => {
    const bad = { seats: [{ id: 0, team: 0, color: 0, civ: 'huns', controller: { kind: 'spectator' } }, modelSeat(2, 2, 2)] };
    const first = parseIssues(bad);
    expect(first.map(issue => issue.code)).toEqual([
      'invalid-field', 'invalid-field', 'invalid-field', 'unknown-civ', 'spectator-seat', 'no-human-seat', 'too-few-teams',
    ]);
    expect(parseIssues(JSON.parse(JSON.stringify(bad)))).toEqual(first);
  });

  it('fails closed on malformed rules', () => {
    const draft = legacyTwoHumanRoster(['britons', 'inca']);
    expect(parseArmyRoster(draft, null as unknown as RosterRules).ok).toBe(false);
    expect(parseArmyRoster(draft, { availableCivs: 'britons', enabledModels: [] } as unknown as RosterRules).ok).toBe(false);
    expect(parseArmyRoster(draft, { availableCivs: ['britons', 'inca'], enabledModels: [{ id: 'sentinel-a' }] } as unknown as RosterRules).ok).toBe(false);
    const secretRule = parseArmyRoster(draft, { availableCivs: ['britons', 'inca'], enabledModels: [{ id: 'sentinel-a', providerID: 'lab-fixture', headers: { authorization: 'PRIVATE' } }] } as unknown as RosterRules);
    expect(secretRule.ok).toBe(false);
    expect(parseArmyRoster(draft, { availableCivs: [], enabledModels: [] }).ok).toBe(false); // britons/inca are unknown keys here
  });

  it('fails closed when helpers are asked about an unknown army', () => {
    const roster = parsedRoster(legacyTwoHumanRoster(['britons', 'inca']));
    expect(() => alliesOf(roster, 3)).toThrow();
    expect(() => enemiesOf(roster, 0)).toThrow(); // gaia is never a command seat
    expect(() => teamOfSeat(roster, 3)).toThrow();
    expect(() => commandableSeatIds(roster, 3)).toThrow();
    expect(() => seatOf(roster, 0)).toThrow();
    expect(seatOf(roster, 2).controller.kind).toBe('human');
  });
});
