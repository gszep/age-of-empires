import { describe, expect, it, vi } from 'vitest';
import { SharedMatch } from './match';
import { LiveController } from './live-controller';
import { applyCommand, createGame, stepGame } from '../sim/game';
import { observe } from '../sim/observe';
import { synchronizationHash } from './checksum';
import type { Command, GameState } from '../sim/types';
import type { StrategyInputMessage } from '../protocol/types';
import { TICK_SECONDS } from '../sim/data';
import { playerFor } from '../sim/army-teams';

function input(match: SharedMatch): StrategyInputMessage {
  return { type: 'observation', observation: observe(match.state, 2), text: '', rejected: [] };
}
function train(state: GameState, player: 1 | 2): Extract<Command, { kind: 'train' }> {
  return { kind: 'train', player, unit: 'villager', buildingId: state.entities.find(e => e.owner === player && e.kind === 'town-center')!.id };
}
describe('live P2 authoritative integration', () => {
  it('returns actual application rejections once to the next strategy observation and clears them on restart', async () => {
    const inputs: StrategyInputMessage[] = [];
    const controller = new LiveController({ createStrategy: () => ({
      decide: (input): Command[] => { inputs.push(input); return [train(match.state, 2)]; },
    }) });
    const match = new SharedMatch(createGame(374), undefined, controller);
    playerFor(match.state, 2).food = 0;
    match.state.tick = 10;
    await controller.requestDecision(input(match), 10, 0);
    const refused = train(match.state, 2);
    const tick = match.advance();
    expect(tick.type === 'tick' && tick.commands).toEqual([]);
    const clock = vi.spyOn(performance, 'now');
    const now = performance.now();
    try {
      clock.mockReturnValue(now + 1000);
      await controller.requestDecision(input(match), 11, 0);
      expect(inputs[1].rejected).toEqual([{
        time: 10 * TICK_SECONDS, player: 2, command: refused, reason: expect.any(String),
      }]);
      expect(inputs[0].rejected).toEqual([]);
      match.advance(); // another refusal, now belongs to the old match
      match.restart(375, 'arabia');
      await Promise.resolve(); await Promise.resolve();
      clock.mockReturnValue(now + 2000);
      await controller.requestDecision(input(match), 0, 1);
      expect(inputs[2].rejected).toEqual([]);
    } finally { clock.mockRestore(); controller.stop(); }
  });

  it('keeps human input/ticks moving during a request, inserts the ordered batch on the next tick, and replays both JSON clients', async () => {
    let resolve!: (commands: Command[]) => void;
    const pending = new Promise<Command[]>(yes => { resolve = yes; });
    const controller = new LiveController({ createStrategy: () => ({ decide: () => pending }) });
    const match = new SharedMatch(createGame(374), undefined, controller);
    playerFor(match.state, 2).food = match.state.rules.units.villager.cost.food;
    const clients: GameState[] = [1, 2].map(() => JSON.parse(JSON.stringify(match.state)));
    const follow = () => {
      const message: ReturnType<SharedMatch['advance']> = JSON.parse(JSON.stringify(match.advance()));
      if (message.type !== 'tick') throw new Error('tick required');
      for (const client of clients) {
        expect(message.tick).toBe(client.tick + 1);
        for (const command of message.commands) expect(applyCommand(client, command).ok).toBe(true);
        stepGame(client);
        if (message.hash) expect(synchronizationHash(client)).toBe(message.hash);
      }
      return message;
    };
    const decision = controller.requestDecision(input(match), 0, 0);
    const reject = vi.fn();
    const human = train(match.state, 1), agent = train(match.state, 2);
    match.enqueue(1, human, reject);
    expect(follow().commands).toEqual([human]);
    for (let i = 0; i < 4; i++) expect(follow().commands).toEqual([]);
    // Failed semantic commands are omitted; the ordered batch cannot spend
    // the same food twice. Later commands see the first command's payment.
    resolve([{ ...agent, buildingId: -1 }, agent, agent]); await decision;
    expect(playerFor(match.state, 2).food).toBe(playerFor(clients[0], 2).food);
    expect(follow().commands).toEqual([agent]);
    expect(reject).not.toHaveBeenCalled();
    for (let i = 6; i < 520; i++) follow();
    for (const state of [match.state, ...clients]) {
      expect(state.entities.filter(e => e.owner === 1 && e.kind === 'villager')).toHaveLength(4);
      expect(state.entities.filter(e => e.owner === 2 && e.kind === 'villager')).toHaveLength(4);
      expect(synchronizationHash(state)).toBe(synchronizationHash(match.state));
    }
    controller.stop();
  });

  it.each(['failed', 'stopped'] as const)('reserves P2 and disables builtin AI even when %s', async state => {
    const controller = new LiveController({ createStrategy: () => ({ decide: () => { throw new Error('failed'); } }) });
    const match = new SharedMatch(createGame(374), undefined, controller);
    if (state === 'failed') await controller.requestDecision(input(match), 0, 0);
    else controller.stop();
    const reject = vi.fn();
    match.enqueue(2, train(match.state, 2), reject);
    expect(reject).toHaveBeenCalledWith('Player 2 is controlled by a live agent');
    match.enqueue(1, { kind: 'stop', player: 2, entityIds: [1] }, reject);
    expect(reject).toHaveBeenCalledWith('This order belongs to the other player');
    for (let i = 0; i < 30; i++) {
      const message = match.advance();
      expect(message.type === 'tick' && message.commands).toEqual([]);
    }
    controller.stop();
  });

  it('clears both queues on restart and obtains a fresh strategy rather than reusing a stopped one', async () => {
    const stop = vi.fn();
    const createStrategy = vi.fn(() => ({ decide: (): Command[] => [train(match.state, 2)], stop }));
    const controller = new LiveController({ createStrategy, decisionIntervalMs: 100 });
    const match = new SharedMatch(createGame(374), undefined, controller);
    await controller.requestDecision(input(match), 0, 0);
    match.enqueue(1, train(match.state, 1), () => {});
    match.restart(375, 'arabia');
    expect(stop).toHaveBeenCalledTimes(1);
    const tick = match.advance();
    expect(tick.type === 'tick' && tick.commands).toEqual([]);
    await Promise.resolve(); await Promise.resolve();
    // Map generation itself exceeds the configured 100ms cadence on some hosts;
    // use the controller clock explicitly rather than rely on that.
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 1000);
    try {
      await controller.requestDecision(input(match), 1, 1);
      expect(createStrategy).toHaveBeenCalledTimes(2);
      const next = match.advance();
      expect(next.type === 'tick' && next.commands).toEqual([train(match.state, 2)]);
    } finally { vi.restoreAllMocks(); controller.stop(); }
  });
});
