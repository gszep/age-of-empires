import { expect, it } from 'vitest';
import { decodeObservedTerrain } from '../protocol/terrain';
import { applyCommand, createGame, placementLegal, stepGame } from './game';
import { observe } from './observe';
import { isTileExplored } from './visibility';
import { isOpenWater, TERRAIN_BEACH } from './mapgen';
import type { Entity, GameState, PlayerId, Point } from './types';
import { playerFor } from './army-teams';

const seats = [1, 2] as const;
async function until(s: GameState, limit: number, ready: () => boolean, label: string) {
  const began = s.tick;
  for (let i = 0; i < limit && !ready(); i++) {
    stepGame(s);
    if (i % 250 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  }
  console.log(JSON.stringify({ phase: label, began, tick: s.tick, ready: ready() }));
  expect(ready(), `${label}; ticks ${began}–${s.tick}`).toBe(true);
}
const visibleFish = (s: GameState, p: PlayerId) => observe(s, p).entities
  .filter(e => e.node === 'shore-fish' && (e.amount ?? 0) > 0);

async function buildDocks(seed: number) {
  const s = createGame(seed, undefined, undefined, 'black-forest');
  const initialFood = seats.map(p => playerFor(s, p).food);
  const homes = seats.map(p => observe(s, p).entities.find(e => e.kind === 'town-center' && e.owner === p)!);
  const workers = seats.map(p => observe(s, p).entities.filter(e => e.kind === 'villager' && e.owner === p));
  const scouts = seats.map(p => observe(s, p).entities.find(e => e.kind === 'scout-cavalry' && e.owner === p)!);
  expect(scouts.every(Boolean)).toBe(true);
  // Pay the 225 wood for dock+ship from the real 200-wood opening and gathered
  // wood. Never grant resources, spawn units, finish a foundation or clear fog.
  for (const [index, player] of seats.entries()) {
    const trees = observe(s, player).entities.filter(e => e.resource === 'wood')
      .sort((a, b) => Math.hypot(a.x - homes[index].x, a.y - homes[index].y)
        - Math.hypot(b.x - homes[index].x, b.y - homes[index].y));
    expect(trees.length).toBeGreaterThanOrEqual(3);
    workers[index].forEach((v, i) => {
      expect(applyCommand(s, { kind: 'order', player, entityIds: [v.id], targetId: trees[i].id,
        target: { x: trees[i].x, y: trees[i].y } }).ok).toBe(true);
    });
  }
  // Ordinary scouting waypoints around the known TC, not authoritative fish
  // coordinates. Select a target only after observe() exposes it to that seat.
  const scouted = new Map<PlayerId, ReturnType<typeof visibleFish>[number]>();
  const notice = () => {
    for (const [i, player] of seats.entries()) {
      if (scouted.has(player)) continue;
      const fish = visibleFish(s, player)[0];
      if (!fish) continue;
      scouted.set(player, fish);
      // Keep the scout on its actual sighting rather than letting it finish
      // a distant waypoint while waiting for the other seat or gathered wood.
      expect(applyCommand(s, { kind: 'stop', player, entityIds: [scouts[i].id] }).ok).toBe(true);
    }
  };
  notice();
  for (const [dx, dy] of [[12, 0], [0, 12], [-12, 0], [0, -12], [12, 12], [-12, 12], [-12, -12], [12, -12]]) {
    if (scouted.size === 2) break;
    for (const [i, player] of seats.entries()) {
      if (scouted.has(player)) continue;
      const sign = player === 1 ? 1 : -1;
      const target = { x: Math.max(2, Math.min(s.width - 2, homes[i].x + sign * dx)),
        y: Math.max(2, Math.min(s.height - 2, homes[i].y + sign * dy)) };
      expect(applyCommand(s, { kind: 'order', player, entityIds: [scouts[i].id], target }).ok).toBe(true);
    }
    for (let i = 0; i < 500 && scouted.size < 2; i++) {
      stepGame(s);
      if (i % 10 === 0) notice();
    }
  }
  console.log(JSON.stringify({ seed, phase: 'scouted', tick: s.tick, targets: [...scouted.entries()] }));
  expect(scouted.size).toBe(2);
  // A sighting at maximum LOS does not reveal a whole dock footprint.
  // A move onto the fish stops on the near side. Ride round the tip on
  // observed beach instead: four tiles of sight must cover a whole 3x3.
  const visited = seats.map(() => new Set<number>());
  for (let leg = 0; leg < 5; leg++) {
    for (const [i, player] of seats.entries()) {
      const fish = scouted.get(player)!;
      const { tiles, width } = decodeObservedTerrain(observe(s, player))!;
      const beach: Point[] = [];
      for (let y = fish.y - 2; y <= fish.y + 2; y++) for (let x = fish.x - 2; x <= fish.x + 2; x++) {
        const tile = Math.floor(y) * width + Math.floor(x);
        if (tiles[tile] === TERRAIN_BEACH && !visited[i].has(tile)) beach.push({ x, y });
      }
      const home = homes[i];
      const target = beach.sort((a, b) => Math.hypot(b.x - home.x, b.y - home.y)
        - Math.hypot(a.x - home.x, a.y - home.y))[0];
      if (!target) continue;
      visited[i].add(Math.floor(target.y) * width + Math.floor(target.x));
      expect(applyCommand(s, { kind: 'order', player, entityIds: [scouts[i].id], target }).ok).toBe(true);
    }
    for (let i = 0; i < 100; i++) stepGame(s);
  }
  await until(s, 1000, () => seats.every(p => playerFor(s, p).wood >= 225), 'earned dock+ship cost');

  const docks: Entity[] = [];
  for (const [index, player] of seats.entries()) {
    const fish = scouted.get(player)!;
    expect(fish).toBeDefined();
    const candidates: Point[] = [];
    // Only known terrain within the scouted target's neighbourhood. The
    // placement validator and eventual construction must both accept the site.
    for (let y = Math.floor(fish.y) - 7; y <= Math.floor(fish.y) + 7; y++) {
      for (let x = Math.floor(fish.x) - 7; x <= Math.floor(fish.x) + 7; x++) {
        if (![-1, 0, 1].every(dy => [-1, 0, 1].every(dx => isTileExplored(s, player, x + dx, y + dy)))) continue;
        const at = { x: x + 0.5, y: y + 0.5 };
        if (placementLegal(s, 'dock', at, 'x', player).ok) candidates.push(at);
      }
    }
    candidates.sort((a, b) => Math.hypot(a.x - homes[index].x, a.y - homes[index].y)
      - Math.hypot(b.x - homes[index].x, b.y - homes[index].y));
    expect(candidates.length, `seed${seed} player${player} legal dock on scouted pond`).toBeGreaterThan(0);
    expect(applyCommand(s, { kind: 'build', player, builderIds: workers[index].map(v => v.id),
      building: 'dock', target: candidates[0] }).ok).toBe(true);
    const dock = s.entities.find(e => e.kind === 'dock' && e.owner === player)!;
    expect(dock.buildProgress).toBeDefined();
    docks.push(dock);
  }
  await until(s, 2000, () => docks.every(d => d.buildProgress === undefined), 'real dock construction');
  console.log({ seed, docks: docks.map(d => d.position) });
  return { s, initialFood, docks };
}

it.each([352, 1213])('seed%s: both seats scout a pond, build docks, train ships and bank fish', async seed => {
  const { s, initialFood, docks } = await buildDocks(seed);
  for (const [i, player] of seats.entries()) {
    expect(applyCommand(s, { kind: 'train', player, buildingId: docks[i].id, unit: 'fishing-ship' }).ok).toBe(true);
  }
  await until(s, 1200, () => seats.every(p => s.entities.some(e => e.owner === p && e.kind === 'fishing-ship')),
    'real fishing ship training and water spawn');
  const ships = seats.map(p => s.entities.find(e => e.owner === p && e.kind === 'fishing-ship')!);
  const targets: number[] = [];
  for (const [i, player] of seats.entries()) {
    const ship = ships[i];
    expect(isOpenWater(s.terrain[Math.floor(ship.position.y) * s.width + Math.floor(ship.position.x)])).toBe(true);
    // A dock can cut the nearest fish off behind a one-tile neck. Choose
    // the visible school with the most open approaches, not the nearest
    // by air (which would rely on automatic retargeting on seed 352).
    const { tiles, width } = decodeObservedTerrain(observe(s, player))!;
    const dock = docks[i].position;
    const approaches = (p: Point) => [[0, 1], [0, -1], [1, 0], [-1, 0]].filter(([dx, dy]) => {
      const x = p.x + dx, y = p.y + dy;
      return Math.max(Math.abs(x - dock.x), Math.abs(y - dock.y)) > 1
        && isOpenWater(tiles[Math.floor(y) * width + Math.floor(x)]);
    }).length;
    const fish = visibleFish(s, player).sort((a, b) => approaches(b) - approaches(a))[0];
    expect(fish).toBeDefined();
    targets.push(fish.id);
    expect(applyCommand(s, { kind: 'order', player, entityIds: [ship.id], targetId: fish.id,
      target: { x: fish.x, y: fish.y } }).ok).toBe(true);
    expect(ship.order).toMatchObject({ kind: 'gather', targetId: fish.id });
  }
  await until(s, 2400, () => seats.every((p, i) => playerFor(s, p).food >= initialFood[i] + 15), 'fishing ship food bank credit');
  for (const [i, player] of seats.entries()) {
    expect(s.entities.find(e => e.id === targets[i])!.amount).toBeLessThanOrEqual(185);
    expect(playerFor(s, player).food).toBeGreaterThanOrEqual(initialFood[i] + 15);
  }
  console.log(JSON.stringify({ seed, tick: s.tick, food: seats.map(p => playerFor(s, p).food),
    docks: docks.map(d => d.position), ships: ships.map(e => ({ id: e.id, position: e.position })) }));
// Like the relic journey, simulate the entire trip on the populated board.
// Wall-clock allowance only; all four simulation deadlines are fixed above.
}, 90_000);
