import { describe, expect, it } from 'vitest';
import { exampleAiCommands } from './ai';
import { addNode, applyCommand, createGame, stepGame } from './game';
import { observe } from './observe';
import type { BuildingKind, Entity, GameState } from './types';
import { playerFor, visibilityFor } from './army-teams';

type Camp = 'mill' | 'lumber-camp' | 'mining-camp';
function fixture(kind: Camp = 'mill') {
  const state = createGame(147);
  state.entities = state.entities.filter(e => e.owner !== 0);
  state.terrain = state.terrain.map(() => 0);
  const home = state.entities.find(e => e.owner === 1 && e.kind === 'town-center')!;
  const building = (kind: BuildingKind, x: number, y: number) => {
    const rule = state.rules.buildings[kind];
    const entity: Entity = { id: state.nextId++, kind, owner: 1,
      position: { x: home.position.x + x, y: home.position.y + y },
      hp: rule.hp, maxHp: rule.hp, radius: rule.radius, activity: 'idle', order: { kind: 'idle' } };
    state.entities.push(entity);
    return entity;
  };
  building('barracks', 0, -8);
  if (kind !== 'lumber-camp') building('lumber-camp', 0, -12);
  for (let i = 0; i < 3; i++) building('house', i * 3, 14);
  const existing = building(kind, 20, 0);
  const resource = kind === 'mill' ? 'berries' : kind === 'mining-camp' ? 'gold' : 'tree';
  const node = addNode(state, resource, { x: home.position.x + 29, y: home.position.y });
  if (resource === 'tree') for (const [x, y] of [[30, 0], [31, 0], [29, 1], [30, 1]]) {
    addNode(state, 'tree', { x: home.position.x + x, y: home.position.y + y });
  }
  stepGame(state);
  state.tick = 48 * 20; // existing placement fan's 4.5-tile homeward candidate
  playerFor(state, 1).populationCap = 20;
  playerFor(state, 1).wood = 100;
  playerFor(state, 1).food = 400;
  visibilityFor(state, 1).visible.fill(1);
  visibilityFor(state, 1).explored.fill(1); // visible remote camp sites have known terrain too
  return { state, home, existing, node, building };
}
const camps = (state: GameState, kind: Camp) => exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))))
  .filter(c => c.kind === 'build' && c.building === kind);

describe('AI drop-site placement (#147)', () => {
  function workedForage() {
    const f = fixture();
    const { state, home, building } = f;
    state.elevation.fill(0);
    building('archery-range', -12, -12); building('blacksmith', -16, -12);
    playerFor(state, 1).age = 1;
    Object.assign(playerFor(state, 1), { food: 0, wood: 80, gold: 200 });
    const remote = addNode(state, 'berries', { x: home.position.x + 45, y: home.position.y });
    const workers = state.entities.filter(e => e.owner === 1 && e.kind === 'villager');
    // Public gather targets identify a worked cluster, including the banking leg.
    const near = workers[2], far = workers[0];
    near.position = { x: remote.position.x + 1, y: remote.position.y };
    for (const worker of [near, far]) expect(applyCommand(state, { kind: 'order', player: 1,
      entityIds: [worker.id], target: remote.position, targetId: remote.id }).ok).toBe(true);
    return { ...f, remote, near, far };
  }

  it('saves for a legal mill at worked distant forage instead of spending each deposit on archers/farms', () => {
    const { state, existing, remote, near } = workedForage();
    expect(Math.hypot(remote.position.x - existing.position.x, remote.position.y - existing.position.y)).toBeGreaterThan(20);
    let commands = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    expect(commands.some(c => c.kind === 'train' && c.unit === 'archer')).toBe(false);
    expect(commands.some(c => c.kind === 'build' && c.building === 'farm')).toBe(false);
    expect(commands.some(c => c.kind === 'build' && c.building === 'mill')).toBe(false);
    playerFor(state, 1).wood = 100;
    commands = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    const mill = commands.find(c => c.kind === 'build' && c.building === 'mill');
    expect(mill).toBeDefined();
    if (mill?.kind !== 'build') throw new Error('missing mill plan');
    expect(mill.builderIds).toEqual([near.id]);
    expect(Math.hypot(mill.target.x - remote.position.x, mill.target.y - remote.position.y)).toBeLessThan(5);
    expect(commands.some(c => c.kind === 'train' && c.unit === 'archer')).toBe(false); // mill spending is counted once
    for (const c of commands) expect(applyCommand(state, c).ok).toBe(true);
    expect(playerFor(state, 1).wood).toBe(0);
    const added = state.entities.find(e => e.kind === 'mill' && e.id !== existing.id)!;
    expect(added.buildProgress).toBeDefined();
    expect(camps(state, 'mill')).toEqual([]); // do not buy another while this one is pending
    let banked = false;
    for (let tick = 0; tick < 1800 && !banked; tick++) {
      if (tick % 10 === 0) for (const c of exampleAiCommands(observe(state, 1))) applyCommand(state, c);
      const food = playerFor(state, 1).food, carried = near.carrying?.amount ?? 0;
      stepGame(state);
      banked = carried > 0 && !near.carrying && playerFor(state, 1).food >= food + carried
        && Math.hypot(near.position.x - added.position.x, near.position.y - added.position.y) < 3;
    }
    expect(added.buildProgress).toBeUndefined();
    expect(banked).toBe(true);
  });

  it('does not reserve wood for a distant mill without any explored legal candidate', () => {
    const { state } = workedForage();
    const observation = JSON.parse(JSON.stringify(observe(state, 1)));
    observation.terrain = Array.from({ length: observation.mapHeight }, () => [[observation.mapWidth, -1, -1]]);
    const before = JSON.stringify(observation);
    const commands = exampleAiCommands(observation);
    expect(commands.some(c => c.kind === 'build')).toBe(false);
    expect(commands.some(c => c.kind === 'train' && c.unit === 'archer')).toBe(true);
    expect(JSON.stringify(observation)).toBe(before);
  });

  it('does not reserve for a second mill when the actively worked food already has a nearby bank', () => {
    const { state, remote, existing } = workedForage();
    remote.position = { x: existing.position.x + 3, y: existing.position.y };
    const commands = exampleAiCommands(JSON.parse(JSON.stringify(observe(state, 1))));
    expect(commands.some(c => c.kind === 'build' && c.building === 'mill')).toBe(false);
    // The existing farm policy can spend60 of the80 wood; no phantom100 mill
    // reserve blocks it (and only20 remains, so an archer cannot also be paid).
    expect(commands.some(c => c.kind === 'build' && c.building === 'farm')).toBe(true);
  });

  it('does not place a second mill beside the first for the far edge of the same food patch', () => {
    const { state } = fixture();
    // Every bearing and radius: rejecting just the current candidate must not
    // let the same redundant mill creep through when the placement fan turns.
    for (let step = 0; step < 24; step++) {
      state.tick = step * 3 * 20;
      expect(camps(state, 'mill'), `placement step ${step}`).toEqual([]);
    }
  });

  it('can serve a separate berry patch rather than retrying a redundant nearest mill', () => {
    const { state, home, existing } = fixture();
    const remote = addNode(state, 'berries', { x: home.position.x + 45, y: home.position.y });
    const commands = camps(state, 'mill');
    expect(commands).toHaveLength(1);
    const command = commands[0];
    if (command.kind !== 'build') throw new Error('expected camp placement');
    expect(Math.hypot(command.target.x - existing.position.x, command.target.y - existing.position.y)).toBeGreaterThan(8);
    expect(Math.hypot(command.target.x - remote.position.x, command.target.y - remote.position.y)).toBeLessThan(5);
    expect(applyCommand(state, command).ok).toBe(true);
    expect(playerFor(state, 1).wood).toBe(0);
  });

  it.each(['lumber-camp', 'mining-camp'] as const)('allows a nearby %s when it shortens a long resource walk', kind => {
    const { state, existing, node } = fixture(kind);
    const commands = camps(state, kind);
    expect(commands).toHaveLength(1);
    const command = commands[0];
    if (command.kind !== 'build') throw new Error('expected camp placement');
    const oldWalk = Math.hypot(existing.position.x - node.position.x, existing.position.y - node.position.y);
    const newWalk = Math.hypot(command.target.x - node.position.x, command.target.y - node.position.y);
    expect(newWalk).toBeLessThan(oldWalk);
    expect(applyCommand(state, command).ok).toBe(true);
  });

  it.each(['mill', 'lumber-camp', 'mining-camp'] as const)('treats a rounded 100%% %s foundation as still pending', kind => {
    const { state, existing } = fixture(kind);
    existing.buildProgress = 0.9999999999999961;
    expect(observe(state, 1).entities.find(e => e.id === existing.id)?.buildProgress).toBe(1);
    expect(camps(state, kind)).toEqual([]);
  });

  it.each(['fish', 'shore-fish', 'fish-salmon', 'fish-dorado'] as const)('does not buy a mill for %s that the land economy will not work', kind => {
    const { state, existing, node } = fixture();
    state.entities = state.entities.filter(e => e.id !== existing.id);
    node.node = kind;
    expect(camps(state, 'mill')).toEqual([]);
  });

  it('does not let an already served resource hide a separate unserved patch', () => {
    const { state, home, node } = fixture();
    node.position.x = home.position.x + 23; // three tiles from the old mill
    const remote = addNode(state, 'berries', { x: home.position.x + 45, y: home.position.y });
    const commands = camps(state, 'mill');
    expect(commands).toHaveLength(1);
    const command = commands[0];
    if (command.kind !== 'build') throw new Error('expected camp placement');
    expect(Math.hypot(command.target.x - remote.position.x, command.target.y - remote.position.y)).toBeLessThan(5);
  });

  // Wave 4's 20,000-tick Black Forest v5 co-op stress boards: legal-but-
  // unreachable camps. The placement fan and the mill plan only ask whether
  // terrain connects, and on a shared-vision board the nearest worked patch
  // can sit behind the forest wall in a teammate's clearing. The measured
  // result was a paid foundation whose builder stands at the wall forever.
  it.each(['mill', 'lumber-camp'] as const)(
    'does not buy a %s behind a wall the town cannot walk through, and places it once the wall opens',
    kind => {
      const { state, home } = fixture(kind);
      if (kind === 'mill') {
        // The fixture's +29 patch is already served by the existing mill;
        // the camp under test is the second patch at +45.
        addNode(state, 'berries', { x: home.position.x + 45, y: home.position.y });
      }
      // A one-tile stone column across the whole board between home and the
      // patch. Stone draws no camp in the Dark Age, so nothing but the
      // reachability of the site can reject here.
      const wall: Entity[] = [];
      for (let y = 0; y < state.height; y++) {
        wall.push(addNode(state, 'stone', { x: home.position.x + 14.5, y: y + 0.5 }));
      }
      visibilityFor(state, 1).visible.fill(1);
      expect(camps(state, kind), 'sealed wall').toEqual([]);
      for (const node of wall) {
        if (Math.abs(node.position.y - home.position.y) <= 1.6) node.dead = true;
      }
      expect(camps(state, kind), 'opened wall').toHaveLength(1);
    });
});
