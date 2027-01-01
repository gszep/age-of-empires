import { afterEach, describe, expect, it, vi } from 'vitest';
import { createArmyGame } from '../sim/army-scenario';
import { createGame, stepGame } from '../sim/game';
import { calculateScore, teamScores } from '../sim/score';
import { FALLBACK_RULES } from '../sim/data';
import { updateVisibility } from '../sim/visibility';
import type { Entity, GameState, PlayerId } from '../sim/types';
import { createCueWatcher, defeatedSeats, matchOutcome, pollCues } from './cues';
import { matchScoreRows, civilizationSelection, type ScoreRow } from './hud';
import { Minimap, SEAT_DOT_COLORS } from './minimap';
import { diplomacyModel, diplomacyStance, scoreTeamTotals, type DiplomacyPlayer } from './diplomacy';
import { createFog } from './world';
import { playerColorHex } from './sprites';
import { playerFor, visibilityFor } from '../sim/army-teams';

/** The 2v3 roster from the issue: seats 1–2 allied on team 1, 3–5 on team 2. */
const seats = () => ([1, 2, 3, 4, 5] as const).map(id => ({
  id, team: id <= 2 ? 1 : 2, civ: FALLBACK_RULES.civilization.key,
}));
const army = () => createArmyGame(374, FALLBACK_RULES, seats());

function loseTowns(state: GameState, ids: PlayerId[]) {
  state.entities = state.entities.filter(e => e.kind !== 'town-center' || !e.owner || !ids.includes(e.owner));
  stepGame(state);
}

describe('five-seat score panel (#374)', () => {
  it("completes the app's two rows with every occupied seat, in roster order, each carrying its team", () => {
    const state = army();
    const given = [{ name: 'Ysgramor' }, { name: 'Artemis' }];
    const rows = matchScoreRows(state, 1, id => given[id - 1]);
    expect(rows.map(row => row.number)).toEqual([1, 2, 3, 4, 5]);
    expect(rows.map(row => row.team)).toEqual([1, 1, 2, 2, 2]);
    expect(rows.map(row => row.own)).toEqual([true, false, false, false, false]);
    // The app's presentation of the seats it knows is kept; the rest are named.
    expect(rows.map(row => row.name)).toEqual(['Ysgramor', 'Artemis', 'Player 3', 'Player 4', 'Player 5']);
    for (const row of rows) expect(row.score).toBe(calculateScore(state, row.number).total);
    // The derived seats wear the open-content seat colours, not white.
    expect(rows.slice(2).map(row => row.color)).toEqual([SEAT_DOT_COLORS[3], SEAT_DOT_COLORS[4], SEAT_DOT_COLORS[5]]);
  });

  it('marks a seat defeated from the roster while its ally stays live, and lists eliminated seats', () => {
    const state = army();
    state.armies!.seats[0].defeated = true; // seat 1 falls; ally seat 2 plays on
    const rows = matchScoreRows(state, 2);
    expect(rows.find(row => row.number === 1)!.defeated).toBe(true);
    expect(rows.find(row => row.number === 2)!.defeated).toBe(false);
    expect(defeatedSeats(state)).toEqual([1]);
  });

  it("keeps a legacy two-player match's rows exactly as given", () => {
    const state = createGame(138, FALLBACK_RULES) as GameState;
    const rows = matchScoreRows(state, 1, id => ({ name: id === 1 ? 'Player 1' : 'Computer' }));
    expect(rows).toStrictEqual([
      { number: 1, name: 'Player 1', color: '#1a6cff', textColor: '#ffffff', age: 0, score: calculateScore(state, 1).total },
      { number: 2, name: 'Computer', color: '#e02b2b', textColor: '#ffffff', age: 0, score: calculateScore(state, 2).total },
    ]);
    const legacy = diplomacyModel(state, 1, rows, false);
    expect(legacy.players.map(p => p.name)).toEqual(['Player 1', 'Player 2']);
    expect(legacy.players.every(p => !('team' in p) && !('score' in p))).toBe(true);
  });

  it('sums team totals ascending, counting eliminated teammates', () => {
    const rows: ScoreRow[] = [
      { number: 3, name: 'Player 3', color: 'x', textColor: 'x', age: 0, team: 2, score: 7, defeated: true },
      { number: 1, name: 'Player 1', color: 'x', textColor: 'x', age: 0, team: 1, score: 10 },
      { number: 2, name: 'Player 2', color: 'x', textColor: 'x', age: 0, team: 1, score: 5 },
    ];
    expect(scoreTeamTotals(rows)).toEqual([{ team: 1, total: 15 }, { team: 2, total: 7 }]);
  });
});

describe('five-seat match outcome (#374)', () => {
  it('reads the team result for any occupied seat, including an eliminated winner', () => {
    const state = army();
    state.armies!.seats[0].defeated = true; // the viewer's own seat fell earlier
    state.teamVictory = { team: 1, seats: [1, 2] };
    expect(matchOutcome(state, 1)).toBe('victory');
    expect(matchOutcome(state, 2)).toBe('victory');
    expect(matchOutcome(state, 4)).toBe('defeat');
  });

  it('reports nothing while the match plays, and a draw as a draw', () => {
    const state = army();
    expect(matchOutcome(state, 3)).toBeUndefined();
    state.draw = true;
    expect(matchOutcome(state, 3)).toBe('draw');
  });

  it('keeps the legacy winner reading for a two-player match', () => {
    const state = createGame(138, FALLBACK_RULES) as GameState;
    state.winner = 2;
    expect(matchOutcome(state, 1)).toBe('defeat');
    expect(matchOutcome(state, 2)).toBe('victory');
  });
});

describe('five-seat defeat cues (#374)', () => {
  it("announces the viewer's own seat falling once while an ally plays on, then the team result", () => {
    const state = army();
    const watcher = createCueWatcher();
    pollCues(watcher, state, 1, 0); // the first poll only records the world
    state.armies!.seats[0].defeated = true; // seat 1, the viewer, falls; ally 2 plays on
    expect(pollCues(watcher, state, 1, 1)).toEqual(['defeat']);
    expect(pollCues(watcher, state, 1, 2)).toEqual([]);
    state.teamVictory = { team: 1, seats: [1, 2] };
    expect(pollCues(watcher, state, 1, 3)).toEqual(['victory']);
  });

  it('tracks the two allied viewers independently through elimination and final defeat', () => {
    const state = army();
    const first = createCueWatcher(), second = createCueWatcher();
    pollCues(first, state, 1, 0);
    pollCues(second, state, 2, 0);
    loseTowns(state, [2]);
    expect(pollCues(first, state, 1, 1)).toEqual([]);
    expect(pollCues(second, state, 2, 1)).toEqual(['defeat']);
    loseTowns(state, [1]);
    expect(pollCues(first, state, 1, 2)).toEqual(['defeat']);
    expect(pollCues(second, state, 2, 2)).toEqual(['defeat']);
    expect(pollCues(first, state, 1, 3)).toEqual([]);
    expect(pollCues(second, state, 2, 3)).toEqual([]);
  });

  it('sounds only the result on simultaneous eliminations, including a silent all-seat draw', () => {
    for (const draw of [false, true]) {
      const state = army();
      const watchers = seats().map(({ id }) => {
        const watcher = createCueWatcher();
        pollCues(watcher, state, id, 0);
        return { id, watcher };
      });
      loseTowns(state, draw ? [1, 2, 3, 4, 5] : [1, 3, 4, 5]);
      expect(defeatedSeats(state)).toEqual(draw ? [1, 2, 3, 4, 5] : [1, 3, 4, 5]);
      for (const { id, watcher } of watchers) {
        expect(pollCues(watcher, state, id, 1)).toEqual(draw ? [] : [id <= 2 ? 'victory' : 'defeat']);
        expect(pollCues(watcher, state, id, 2)).toEqual([]);
      }
    }
  });

  it('stays quiet for a draw and keeps the legacy winner cues unchanged', () => {
    const armyState = army();
    const watcher = createCueWatcher();
    pollCues(watcher, armyState, 1, 0);
    armyState.draw = true;
    expect(pollCues(watcher, armyState, 1, 1)).toEqual([]);
    const legacy = createGame(138, FALLBACK_RULES) as GameState;
    const second = createCueWatcher();
    pollCues(second, legacy, 1, 0);
    legacy.winner = 1;
    expect(pollCues(second, legacy, 1, 1)).toEqual(['victory']);
  });
});

describe('five-seat minimap (#374)', () => {
  afterEach(() => vi.unstubAllGlobals());
  const unit = (id: number, owner: PlayerId, x: number, y: number): Entity => ({
    id, kind: 'militia', owner, position: { x, y }, hp: 100, maxHp: 100, radius: 0.2,
    activity: 'idle', order: { kind: 'idle' } });

  function fixture(viewer: PlayerId) {
    const state = army();
    const dots: { color: string; rect: number[] }[] = [];
    const context = { fillStyle: '',
      fillRect: (x: number, y: number, w: number, h: number) => {
        dots.push({ color: context.fillStyle, rect: [x, y, w, h] });
      },
      save() {}, restore() {}, setTransform() {}, clearRect() {}, drawImage: vi.fn(),
      beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {},
      createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: () => {} };
    const canvas = { width: 240, height: 130, getContext: () => context } as unknown as HTMLCanvasElement;
    vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) });
    const map = new Minimap(canvas, viewer);
    return { state, map, dots, colors: () => dots.map(dot => dot.color) };
  }

  it('draws all five occupied seats in five distinct seat colours', () => {
    const { state, map, colors } = fixture(1);
    state.entities = ([1, 2, 3, 4, 5] as const).map((seat, index) => unit(100 + index, seat, 2 + index, 2));
    const visibility = visibilityFor(state, 1);
    visibility.visible.fill(1);
    visibility.explored.fill(1);
    visibility.memory = {};
    map.draw(state, { x: 1, y: 1 }, { w: 1, h: 1 });
    expect(colors()).toEqual([1, 2, 3, 4, 5].map(seat => SEAT_DOT_COLORS[seat]));
    expect(new Set(colors()).size).toBe(5);
  });

  it("shows an ally's unit through shared sight and never leaks an unseen enemy", () => {
    const { state, map, colors } = fixture(1);
    state.entities = [unit(200, 2, 3, 3), unit(201, 3, 5, 5)];
    const visibility = visibilityFor(state, 1);
    visibility.visible.fill(0); // the sim writes an ally's line of sight here
    visibility.explored.fill(1); // explored ground is not current sight
    visibility.memory = {};
    visibility.visible[3 * state.width + 3] = 1; // the ally's own tile, seen
    map.draw(state, { x: 1, y: 1 }, { w: 1, h: 1 });
    expect(colors()).toEqual([SEAT_DOT_COLORS[2]]);
    // The enemy sits on explored-but-unseen ground: no filter may reveal it.
    for (const filter of ['all', 'military', 'economy'] as const) {
      map.filter = filter;
      map.draw(state, { x: 1, y: 1 }, { w: 1, h: 1 });
      expect(colors().some(color => color === SEAT_DOT_COLORS[3])).toBe(false);
    }
  });

  it('keeps the two-player dot palette exactly the open pair', () => {
    expect(SEAT_DOT_COLORS[1]).toBe(playerColorHex(undefined, 1));
    expect(SEAT_DOT_COLORS[2]).toBe(playerColorHex(undefined, 2));
  });
});

describe('five-seat fog (#374)', () => {
  it("clears the ground an ally sees and keeps an enemy's ground dark for the viewer", () => {
    const state = army();
    // The viewer holds no units of its own, so everything its fog clears here
    // is a teammate's shared line of sight, exactly as the sim writes it.
    state.entities = state.entities.filter(entity => entity.owner !== 1);
    const allyCenter = state.entities.find(e => e.owner === 2 && e.kind === 'town-center')!;
    const enemyCenter = state.entities.find(e => e.owner === 3 && e.kind === 'town-center')!;
    updateVisibility(state);
    const fog = createFog(state, 1);
    fog.update(state);
    const flags = fog.texture.image.data as Uint8Array;
    const at = (entity: Entity) => (Math.floor(entity.position.y) * state.width + Math.floor(entity.position.x)) * 2;
    expect(Array.from(flags.subarray(at(allyCenter), at(allyCenter) + 2))).toEqual([255, 255]);
    expect(Array.from(flags.subarray(at(enemyCenter), at(enemyCenter) + 2))).toEqual([0, 0]);
  });
});

describe('five-seat diplomacy (#374)', () => {
  it('uses the HUD rows for live diplomacy, including defeated players and the fifth viewer', () => {
    const state = army();
    playerFor(state, 4).wood += 1820;
    loseTowns(state, [1, 5]);
    const rows = matchScoreRows(state, 5, id => ({ name: `Seat ${id}` }));
    const model = diplomacyModel(state, 5, rows, false);
    expect(model.readOnly).toBe(true);
    expect(diplomacyModel(state, 4, rows, false).readOnly).toBe(false);
    expect(diplomacyModel(state, 4, rows, true).readOnly).toBe(true);
    expect(model.players.map(p => diplomacyStance(model, p.id))).toEqual(['enemy', 'enemy', 'ally', 'ally', 'ally']);
    expect(model.players).toEqual(rows.map(({ number, name, color, score, defeated, team }) => ({
      id: number, name, color, score, defeated, team,
      civilization: FALLBACK_RULES.civilization.displayName ?? FALLBACK_RULES.civilization.name,
    })));
    const totals = teamScores(state);
    expect(scoreTeamTotals(model.players)).toEqual([1, 2].map(team => ({ team, total: totals[team] })));
  });

  it('lists occupied ids only, even when neither team number matches its first seat', () => {
    const state = createArmyGame(374, FALLBACK_RULES, seats().filter(s => s.id !== 2 && s.id !== 4)
      .map(s => ({ ...s, team: s.id === 3 ? 5 : 3 })));
    const model = diplomacyModel(state, 5, matchScoreRows(state, 5), false);
    expect(model.players.map(p => p.id)).toEqual([1, 3, 5]);
    expect(model.players.map(p => diplomacyStance(model, p.id))).toEqual(['ally', 'enemy', 'ally']);
  });

  const players = (): DiplomacyPlayer[] => ([1, 2, 3, 4, 5] as const).map(id => ({
    id, name: `Player ${id}`, civilization: 'Britons', color: SEAT_DOT_COLORS[id],
    team: id <= 2 ? 1 : 2, score: id * 10,
  }));

  it('calls a teammate an ally and every other seat an enemy, from the roster', () => {
    const model = { player: 1 as PlayerId, players: players() };
    expect(diplomacyStance(model, 1)).toBe('ally');
    expect(diplomacyStance(model, 2)).toBe('ally');
    for (const seat of [3, 4, 5] as const) expect(diplomacyStance(model, seat)).toBe('enemy');
  });

  it('keeps the legacy stance for a model with no teams', () => {
    const legacy = { player: 1 as PlayerId, players: [
      { id: 1 as PlayerId, name: 'Player 1', civilization: 'Britons', color: '#1a6cff' },
      { id: 2 as PlayerId, name: 'Player 2', civilization: 'Britons', color: '#e02b2b' }] };
    expect(diplomacyStance(legacy, 1)).toBe('ally');
    expect(diplomacyStance(legacy, 2)).toBe('enemy');
  });

  it("foots each team's total from its seats, eliminated or not", () => {
    const totals = scoreTeamTotals(players());
    expect(totals).toEqual([{ team: 1, total: 30 }, { team: 2, total: 120 }]);
    const withDefeat = players();
    withDefeat[0].defeated = true;
    withDefeat[0].score = 0;
    expect(scoreTeamTotals(withDefeat)).toEqual([{ team: 1, total: 20 }, { team: 2, total: 120 }]);
  });
});

describe('five-seat setup guards (#374 sparse boot)', () => {
  it('selects no two-seat civilizations for an army roster, however sparse its seats', () => {
    // Seats 3 and 5 only: the old unconditional read of players[1]/[2]
    // crashed here before the roster could even boot its HUD.
    const sparse = createArmyGame(374, FALLBACK_RULES, seats().filter(s => s.id === 3 || s.id === 5)
      .map(s => ({ ...s, team: s.id === 3 ? 1 : 2 })));
    expect(civilizationSelection(sparse)).toBeUndefined();
    expect(civilizationSelection(army())).toBeUndefined();
  });

  it('keeps the legacy selection reading exactly the two dealt seats', () => {
    const legacy = createGame(138, FALLBACK_RULES) as GameState;
    expect(civilizationSelection(legacy)).toEqual({ 1: playerFor(legacy, 1).civilization, 2: playerFor(legacy, 2).civilization });
  });
});
