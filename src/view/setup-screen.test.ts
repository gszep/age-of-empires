import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapChoices, validMatchSetup } from '../match-setup';
import { createArmyGame } from '../sim/army-scenario';
import { compileBattleAccountToGame, HASTINGS_1066_ACCOUNT, validateBattleAccount } from '../sim/battle-account';
import { FALLBACK_RULES } from '../sim/data';
import { applyCommand, stepGame } from '../sim/game';
import {
  SetupScreen,
  buildCoopSeats,
  buildLobbyLaunchPlan,
  detectQuickTeam,
  formatLiveAiStrategy,
  formatLobbyAiBadge,
  formatLobbyCivLabel,
  isSupportedLobbyCiv,
  lobbyCivChoicesForSeat,
  mapDimensionsText,
  mapSummaryText,
  quickTeamTemplate,
  setupBottomBar,
  setupMapCards,
  setupMatchPresets,
  soloArmyAiCommands,
  type LobbySeatConfig,
} from './setup-screen';

describe('setup bottom bar (#349)', () => {
  it('keeps the native order Technology Tree | Reset | Randomize | Start Game', () => {
    expect(setupBottomBar().map(entry => [entry.id, entry.label])).toEqual([
      ['techtree', 'Technology Tree'], ['reset', 'Reset'],
      ['randomize', 'Randomize'], ['start', 'Start Game'],
    ]);
  });

  it('cites the native locale ids', () => {
    expect(setupBottomBar().map(entry => entry.locale)).toEqual([9799, 4012, 13577, 9710]);
  });

  it('greys the unsupported actions in place with stated reasons', () => {
    const unsupported = setupBottomBar().filter(entry => entry.reason);
    expect(unsupported.map(entry => entry.id)).toEqual(['techtree', 'reset', 'randomize']);
    for (const entry of unsupported) expect(entry.reason!.length, entry.id).toBeGreaterThan(0);
    expect(setupBottomBar().find(entry => entry.id === 'start')!.reason).toBeUndefined();
  });
});

describe('historical map cards and co-op presets', () => {
  it('exposes Senlac Hill (1066) and Windsor (1216) alongside Arabia and Black Forest', () => {
    const cards = setupMapCards();
    expect(cards.map(c => [c.id, c.label, c.tag])).toEqual([
      ['arabia', 'Arabia', 'Skirmish'],
      ['black-forest', 'Black Forest', 'Skirmish'],
      ['senlac', 'Senlac Hill (1066)', 'Historical'],
      ['windsor', 'Windsor (1216)', 'Historical'],
    ]);
    for (const card of cards) {
      expect(card.summary.length, card.id).toBeGreaterThan(10);
      expect(mapSummaryText(card.id)).toBe(card.summary);
    }
    const choices = mapChoices({});
    expect(choices.find(c => c.id === 'senlac')?.label).toBe('Senlac Hill (1066)');
    expect(choices.find(c => c.id === 'windsor')?.label).toBe('Windsor (1216)');
    expect(mapSummaryText('islands')).toContain('islands');
  });

  it('enables 2v1 and 2v2 co-op presets on supported maps and fails closed otherwise', () => {
    for (const map of ['arabia', 'black-forest', 'senlac', 'windsor']) {
      const presets = setupMatchPresets(map);
      expect(presets.map(p => [p.id, p.label])).toEqual([
        ['1v1', '1v1 Skirmish'],
        ['2v1', '2v1 (You + AI vs AI)'],
        ['2v2', '2v2 (You + AI vs 2 AI)'],
      ]);
      for (const preset of presets) expect(preset.reason, `${map}:${preset.id}`).toBeUndefined();
    }
    expect(setupMatchPresets('arabia', { shared: true }).map(p => [p.id, p.label])).toEqual([
      ['1v1', '1v1 Skirmish'],
      ['2v1', '2v1 Co-op'],
      ['2v2', '2v2 Co-op'],
    ]);
    for (const [label, map, opts] of [
      ['islands', 'islands', {}],
      ['painted-proof', 'painted-proof', {}],
      ['shared', 'arabia', { shared: true }],
      ['regicide', 'arabia', { regicide: true }],
      ['wonder', 'black-forest', { wonderVictory: true }],
    ] as const) {
      const presets = setupMatchPresets(map, opts);
      expect(presets.find(p => p.id === '1v1')!.reason, `${label}:1v1`).toBeUndefined();
      expect(presets.find(p => p.id === '2v1')!.reason, `${label}:2v1`).toBeTruthy();
      expect(presets.find(p => p.id === '2v2')!.reason, `${label}:2v2`).toBeTruthy();
    }
  });

  it('builds valid co-op seat rosters and validates preset metadata', () => {
    const civ = FALLBACK_RULES.civilization.key;
    const seats2v1 = buildCoopSeats('2v1', civ, civ);
    const seats2v2 = buildCoopSeats('2v2', civ, civ);
    expect(seats2v1.map(s => [s.id, s.team])).toEqual([[1, 1], [2, 1], [3, 2]]);
    expect(seats2v2.map(s => [s.id, s.team])).toEqual([[1, 1], [2, 1], [3, 2], [4, 2]]);

    // Wires cleanly into createArmyGame on supported maps and fails closed on islands.
    const state = createArmyGame(42, FALLBACK_RULES, seats2v1, { map: 'arabia' });
    expect(state.armies?.seats).toEqual([{ id: 1, team: 1 }, { id: 2, team: 1 }, { id: 3, team: 2 }]);
    expect(() => createArmyGame(42, FALLBACK_RULES, seats2v1, { map: 'islands' })).toThrow(/not dealt on/);

    expect(validMatchSetup({ map: 'senlac', seed: 7, preset: '2v1' })).toBe(true);
    expect(validMatchSetup({ map: 'windsor', seed: 42, preset: '2v2' })).toBe(true);
    expect(validMatchSetup({ map: 'arabia', seed: 1, preset: '3v3' as never })).toBe(false);
  });

  it('drives every non-human seat (allies and opponents) in solo 2v1 and 2v2 matches', () => {
    const civ = FALLBACK_RULES.civilization.key;
    for (const [preset, expectedAiSeats] of [
      ['2v1', [2, 3]],
      ['2v2', [2, 3, 4]],
    ] as const) {
      const state = createArmyGame(42, FALLBACK_RULES, buildCoopSeats(preset, civ, civ), { map: 'arabia' });
      const issuedBySeat = new Map<number, number>();
      const trainedBySeat = new Set<number>();
      for (let tick = 0; tick < 120; tick++) {
        stepGame(state);
        if (state.tick % 10 === 0) {
          for (const cmd of soloArmyAiCommands(state, 1)) {
            expect(cmd.player, `${preset} must never drive human seat 1`).not.toBe(1);
            if (applyCommand(state, cmd).ok) {
              issuedBySeat.set(cmd.player, (issuedBySeat.get(cmd.player) ?? 0) + 1);
              if (cmd.kind === 'train' && cmd.unit === 'villager') trainedBySeat.add(cmd.player);
            }
          }
        }
      }
      for (const seat of expectedAiSeats) {
        expect(issuedBySeat.get(seat) ?? 0, `${preset} seat ${seat} issued commands`).toBeGreaterThan(0);
        expect(trainedBySeat.has(seat), `${preset} seat ${seat} trained villagers`).toBe(true);
        const activeVillagers = state.entities.filter(e =>
          e.owner === seat && e.kind === 'villager' && !e.dead && e.order.kind !== 'idle');
        expect(activeVillagers.length, `${preset} seat ${seat} has active villagers`).toBeGreaterThan(0);
      }
    }
  });
});

describe('AoE2:DE Unranked Game Lobby roster, quick teams, and launch validation (#444)', () => {
  const makeSeats = (preset: '1v1' | '2v1' | '2v2' | '2v3' | '3v2', civs?: Partial<Record<1 | 2 | 3 | 4 | 5, string>>): LobbySeatConfig[] =>
    quickTeamTemplate(preset).map(t => ({
      id: t.id,
      active: t.active,
      team: t.team,
      civ: civs?.[t.id] ?? (t.id % 2 === 0 ? 'incas' : 'britons'),
    }));

  it('detects quick team presets and reports accurate map dimensions', () => {
    for (const preset of ['1v1', '2v1', '2v2', '2v3', '3v2'] as const) {
      expect(detectQuickTeam(makeSeats(preset))).toBe(preset);
    }
    const custom1v3 = makeSeats('2v2');
    custom1v3[1].team = 2;
    expect(detectQuickTeam(custom1v3)).toBeUndefined();

    expect(mapDimensionsText('black-forest', 2)).toBe('120×120');
    expect(mapDimensionsText('black-forest', 5)).toBe('200×200');
    expect(mapDimensionsText('arabia', 5)).toBe('200×200');
    expect(mapDimensionsText('windsor', 5)).toBe('392×392');
    expect(mapDimensionsText('senlac', 3)).toBe('120×120');
  });

  it('routes 2-seat opposing setups to classic 1v1 MatchSetup with Regicide/Wonder/Population intact', () => {
    const plan = buildLobbyLaunchPlan({
      seats: makeSeats('1v1', { 1: 'britons', 2: 'incas' }),
      map: 'islands',
      explicitSeed: 91,
      regicide: true,
      wonderVictory: true,
      populationLimit: 150,
      difficulty: 'standard',
    });
    expect(plan).toEqual({
      ok: true,
      kind: '1v1',
      map: 'islands',
      seed: 91,
      civilizations: { 1: 'britons', 2: 'incas' },
      mode: 'regicide',
      populationLimit: 150,
      wonderVictory: true,
    });
  });

  it('builds a validated 5-seat BattleAccountSpec honoring per-seat civs, teams, map, seed, difficulty, and populationLimit', () => {
    const seats = makeSeats('2v3', { 1: 'britons', 2: 'incas', 3: 'incas', 4: 'britons', 5: 'incas' });
    const plan = buildLobbyLaunchPlan({
      seats,
      map: 'black-forest',
      mapLabel: 'Black Forest',
      explicitSeed: 777,
      regicide: false,
      wonderVictory: false,
      populationLimit: 300,
      difficulty: 'hard',
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.kind !== 'army') throw new Error('expected army launch plan');
    expect(plan.difficulty).toBe('hard');
    expect(plan.seed).toBe(777);
    expect(plan.populationLimit).toBe(300);
    expect(validateBattleAccount(plan.entry.account).ok).toBe(true);
    expect(plan.entry.account.sides[0].seats.map(s => [s.id, s.civ])).toEqual([[1, 'britons'], [2, 'incas']]);
    expect(plan.entry.account.sides[1].seats.map(s => [s.id, s.civ])).toEqual([[3, 'incas'], [4, 'britons'], [5, 'incas']]);

    const compiled = compileBattleAccountToGame(plan.entry.account, {
      seed: plan.seed,
      rules: FALLBACK_RULES,
      fallbackCiv: true,
      populationLimit: plan.populationLimit,
    });
    expect(compiled.state.populationLimit).toBe(300);
    expect(compiled.state.armies?.seats).toEqual([
      { id: 1, team: 1 }, { id: 2, team: 1 }, { id: 3, team: 2 }, { id: 4, team: 2 }, { id: 5, team: 2 },
    ]);
  });

  it('preserves historical scenario metadata while honoring lobby seat civ, seed, and population overrides', () => {
    const seats = makeSeats('2v1', { 1: 'britons', 2: 'incas', 3: 'britons' });
    const plan = buildLobbyLaunchPlan({
      seats,
      map: 'senlac',
      explicitSeed: 2066,
      regicide: false,
      wonderVictory: false,
      populationLimit: 125,
      difficulty: 'moderate',
      selectedScenario: {
        id: 'senlac-1066',
        scenarioId: 'senlac-1066',
        account: HASTINGS_1066_ACCOUNT,
        layoutLabel: '2v1 Co-Op',
      },
    });
    expect(plan.ok).toBe(true);
    if (!plan.ok || plan.kind !== 'army') throw new Error('expected scenario launch plan');
    expect(plan.entry.scenarioId).toBe('senlac-1066');
    expect(plan.seed).toBe(2066);
    expect(plan.populationLimit).toBe(125);
    expect(plan.entry.account.objectives).toEqual(HASTINGS_1066_ACCOUNT.objectives);
    expect(plan.entry.account.sides[0].seats.find(s => s.id === 2)?.civ).toBe('incas');
    expect(plan.entry.account.sides[0].seats.find(s => s.id === 2)?.startingUnits?.length).toBeGreaterThan(0);
  });

  it('fails closed on same-team rosters, unsupported multi-seat maps, and Regicide/Wonder with 3+ seats', () => {
    const sameTeam = makeSeats('2v3').map(s => ({ ...s, team: 1 as const }));
    const errTeam = buildLobbyLaunchPlan({
      seats: sameTeam, map: 'black-forest', regicide: false, wonderVictory: false, difficulty: 'standard',
    });
    expect(errTeam.ok).toBe(false);
    if (!errTeam.ok) expect(errTeam.error).toMatch(/Team 1.*Team 2/i);

    const errMap = buildLobbyLaunchPlan({
      seats: makeSeats('2v3'), map: 'islands', mapLabel: 'Islands', regicide: false, wonderVictory: false, difficulty: 'standard',
    });
    expect(errMap.ok).toBe(false);
    if (!errMap.ok) expect(errMap.error).toMatch(/Islands/i);

    const errRegicide = buildLobbyLaunchPlan({
      seats: makeSeats('2v2'), map: 'arabia', regicide: true, wonderVictory: false, difficulty: 'standard',
    });
    expect(errRegicide.ok).toBe(false);
    if (!errRegicide.ok) expect(errRegicide.error).toMatch(/Regicide/i);

    const errWonder = buildLobbyLaunchPlan({
      seats: makeSeats('3v2'), map: 'black-forest', regicide: false, wonderVictory: true, difficulty: 'standard',
    });
    expect(errWonder.ok).toBe(false);
    if (!errWonder.ok) expect(errWonder.error).toMatch(/Wonder/i);
  });
});

class MiniDomNode extends EventTarget {
  id = '';
  className = '';
  value = '';
  title = '';
  hidden = false;
  disabled = false;
  open = false;
  type = '';
  placeholder = '';
  textContent = '';
  innerHTML = '';
  style: Record<string, string> = {};
  dataset: Record<string, string | undefined> = {};
  attributes: Record<string, string> = {};
  children: MiniDomNode[] = [];
  options: MiniDomNode[] = [];

  constructor(readonly tagName: string) { super(); }

  append(...nodes: MiniDomNode[]): void {
    for (const node of nodes) {
      this.children.push(node);
      if (this.tagName === 'select' && node.tagName === 'option') this.options.push(node);
    }
  }
  replaceChildren(...nodes: MiniDomNode[]): void {
    this.children = [];
    this.options = [];
    this.append(...nodes);
  }
  setAttribute(k: string, v: string): void { this.attributes[k] = v; }
  getAttribute(k: string): string | null { return Object.hasOwn(this.attributes, k) ? this.attributes[k] : null; }
  all(): MiniDomNode[] { return [this, ...this.children.flatMap(c => c.all())]; }
  querySelectorAll(selector: string): MiniDomNode[] {
    return this.all().slice(1).filter(node => {
      if (selector.startsWith('#')) return node.id === selector.slice(1);
      if (selector.startsWith('.')) return node.className.split(/\s+/).includes(selector.slice(1));
      if (selector.startsWith('[data-')) {
        const key = selector.slice(6, -1).replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        return node.dataset[key] !== undefined;
      }
      return node.tagName.toLowerCase() === selector.toLowerCase();
    });
  }
  querySelector(selector: string): MiniDomNode | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

describe('Unranked Lobby AI / Authorized Live LLM controller indicators (#457)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('formats Built-in AI vs server-authorized Live LLM badges accurately', () => {
    expect(formatLiveAiStrategy('skill-coder')).toBe('Skill Coder');
    expect(formatLiveAiStrategy('grove')).toBe('Grove');
    expect(formatLiveAiStrategy('direct')).toBe('Direct');
    expect(formatLiveAiStrategy(undefined)).toBe('Live');

    expect(formatLobbyAiBadge(undefined)).toEqual({
      kind: 'builtin',
      label: 'Built-in AI',
      title: expect.stringContaining('Local built-in'),
    });

    expect(formatLobbyAiBadge({ modelID: 'gemini-2.5-pro', strategy: 'skill-coder' })).toEqual({
      kind: 'llm',
      label: 'LLM · Skill Coder',
      detail: 'gemini-2.5-pro',
      title: expect.stringContaining('Server-authorized Live LLM'),
    });

    expect(formatLobbyAiBadge({ modelID: 'astra-live', strategy: 'grove', providerID: 'openai' })).toEqual({
      kind: 'llm',
      label: 'LLM · Grove',
      detail: 'astra-live',
      title: expect.stringContaining('openai/astra-live'),
    });
  });

  it('renders honest Built-in AI vs Live LLM badges per seat without exposing client-side LLM bypass options', () => {
    const parent = new MiniDomNode('div');
    const slots = new MiniDomNode('div');
    slots.id = 'setup-slots';
    const activeCount = new MiniDomNode('span');
    activeCount.id = 'lobby-active-count';
    const llmCount = new MiniDomNode('span');
    llmCount.id = 'lobby-llm-count';
    llmCount.hidden = true;

    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        const el = new MiniDomNode(tag);
        if (tag === 'dialog') {
          el.append(slots, activeCount, llmCount);
        }
        return el;
      },
    });
    vi.stubGlobal('Option', class extends MiniDomNode {
      constructor(label: string, value: string) {
        super('option');
        this.textContent = label;
        this.value = value;
      }
    });

    const setup = new SetupScreen(parent as unknown as HTMLElement, () => {});
    setup.configureRoster({
      choices: [{ id: 'britons', label: 'Britons' }, { id: 'inca', label: 'Inca' }],
      seats: [
        { id: 1, team: 1, civ: 'britons' },
        { id: 2, team: 1, civ: 'britons' },
        { id: 3, team: 2, civ: 'britons' },
        { id: 4, team: 2, civ: 'inca' },
      ],
      enabled: true,
      shared: false,
      liveSeats: {
        3: { modelID: 'gemini-2.5-pro', strategy: 'skill-coder' },
        5: { modelID: 'astra-live', strategy: 'grove' },
      },
    });

    const rows = slots.querySelectorAll('.setup-lobby-seat-row');
    expect(rows).toHaveLength(5);

    // Seat 1 = Host, Seat 2 = Built-in AI (solo, no liveSeats[2])
    expect(rows[0].querySelector('.lobby-role-host')?.textContent).toBe('Host');
    const seat2Badge = rows[1].querySelector('.lobby-ai-badge')!;
    expect(seat2Badge.dataset.aiMode).toBe('builtin');
    expect(seat2Badge.querySelector('.lobby-ai-badge-label')?.textContent).toBe('Built-in AI');

    // Seat 3 = Active authorized Live LLM (Skill Coder)
    const ctrl3 = rows[2].querySelector('#controller-3')!;
    expect(ctrl3.options.map(o => o.value)).toEqual(['ai', 'closed']);
    const seat3Badge = rows[2].querySelector('.lobby-ai-badge')!;
    expect(seat3Badge.hidden).toBe(false);
    expect(seat3Badge.dataset.aiMode).toBe('llm');
    expect(seat3Badge.querySelector('.lobby-ai-badge-label')?.textContent).toBe('LLM · Skill Coder');
    expect(seat3Badge.querySelector('.lobby-ai-badge-model')?.textContent).toBe('gemini-2.5-pro');

    // Seat 4 = Active Built-in AI
    const seat4Badge = rows[3].querySelector('.lobby-ai-badge')!;
    expect(seat4Badge.hidden).toBe(false);
    expect(seat4Badge.dataset.aiMode).toBe('builtin');
    expect(seat4Badge.querySelector('.lobby-ai-badge-label')?.textContent).toBe('Built-in AI');

    // Seat 5 = Closed slot hides its LLM badge until opened; header only counts active LLM seats
    const seat5Badge = rows[4].querySelector('.lobby-ai-badge')!;
    expect(seat5Badge.hidden).toBe(true);
    expect(llmCount.hidden).toBe(false);
    expect(llmCount.textContent).toBe('1 Live LLM');

    // Opening Seat 5 via #controller-5 reveals its authorized LLM · Grove badge
    const ctrl5 = rows[4].querySelector('#controller-5')!;
    expect(ctrl5.options.map(o => o.value)).toEqual(['ai', 'closed']);
    ctrl5.value = 'ai';
    ctrl5.dispatchEvent(new Event('change'));
    expect(seat5Badge.hidden).toBe(false);
    expect(seat5Badge.querySelector('.lobby-ai-badge-label')?.textContent).toBe('LLM · Grove');
    expect(seat5Badge.querySelector('.lobby-ai-badge-model')?.textContent).toBe('astra-live');
    expect(llmCount.textContent).toBe('2 Live LLM');

    // Clearing server liveSeats reverts all AI seats cleanly to Built-in AI
    setup.setLiveSeats({});
    expect(llmCount.hidden).toBe(true);
    const updatedRows = slots.querySelectorAll('.setup-lobby-seat-row');
    expect(updatedRows[2].querySelector('.lobby-ai-badge')?.dataset.aiMode).toBe('builtin');
  });

  it('marks deferred civs clearly in the Unranked Lobby and restricts Live LLM seats to supported civs (#463)', () => {
    const allChoices = [
      { id: 'britons', label: 'Britons' },
      { id: 'byzantines', label: 'Byzantines' },
      { id: 'celts', label: 'Celts' },
      { id: 'chinese', label: 'Chinese' },
      { id: 'franks', label: 'Franks' },
      { id: 'goths', label: 'Goths' },
      { id: 'incas', label: 'Inca' },
      { id: 'japanese', label: 'Japanese' },
      { id: 'mongols', label: 'Mongols' },
      { id: 'saracens', label: 'Saracens' },
      { id: 'teutons', label: 'Teutons' },
      { id: 'turks', label: 'Turks' },
      { id: 'vikings', label: 'Vikings' },
    ];

    expect(isSupportedLobbyCiv('britons')).toBe(true);
    expect(isSupportedLobbyCiv('incas')).toBe(true);
    expect(isSupportedLobbyCiv('inca')).toBe(true);
    expect(isSupportedLobbyCiv('open')).toBe(true);
    expect(isSupportedLobbyCiv('franks')).toBe(false);
    expect(isSupportedLobbyCiv('byzantines')).toBe(false);

    expect(formatLobbyCivLabel({ id: 'britons', label: 'Britons' })).toBe('Britons');
    expect(formatLobbyCivLabel({ id: 'incas', label: 'Inca' })).toBe('Inca');
    expect(formatLobbyCivLabel({ id: 'franks', label: 'Franks' })).toBe('Franks (Deferred)');

    // Non-LLM seats list Britons & Inca first, followed by all 11 deferred civs clearly marked (Deferred).
    const normalOptions = lobbyCivChoicesForSeat(allChoices, false);
    expect(normalOptions.slice(0, 2)).toEqual([
      { id: 'britons', label: 'Britons', deferred: false },
      { id: 'incas', label: 'Inca', deferred: false },
    ]);
    const deferredOptions = normalOptions.slice(2);
    expect(deferredOptions).toHaveLength(11);
    for (const opt of deferredOptions) {
      expect(opt.deferred).toBe(true);
      expect(opt.label).toMatch(/\(Deferred\)$/);
    }

    // Live LLM seats ONLY allow supported civs (Britons, Inca).
    expect(lobbyCivChoicesForSeat(allChoices, true)).toEqual([
      { id: 'britons', label: 'Britons', deferred: false },
      { id: 'incas', label: 'Inca', deferred: false },
    ]);

    // DOM rendering: Live LLM seat restricts dropdown options & auto-clamps a deferred civ to Britons.
    const parent = new MiniDomNode('div');
    const slots = new MiniDomNode('div');
    slots.id = 'setup-slots';
    vi.stubGlobal('document', {
      createElement: (tag: string) => {
        const el = new MiniDomNode(tag);
        if (tag === 'dialog') el.append(slots);
        return el;
      },
    });
    vi.stubGlobal('Option', class extends MiniDomNode {
      constructor(label: string, value: string) {
        super('option');
        this.textContent = label;
        this.value = value;
      }
    });

    const setup = new SetupScreen(parent as unknown as HTMLElement, () => {});
    setup.configureRoster({
      choices: allChoices,
      seats: [
        { id: 1, team: 1, civ: 'franks' },
        { id: 2, team: 2, civ: 'franks' }, // live LLM seat given deferred civ -> must clamp!
        { id: 3, team: 2, civ: 'incas' },  // live LLM seat given supported civ -> stays Inca!
      ],
      enabled: true,
      shared: false,
      liveSeats: {
        2: { modelID: 'gemini-2.5-pro', strategy: 'skill-coder' },
        3: { modelID: 'astra-live', strategy: 'grove' },
      },
    });

    const civ1 = slots.querySelector('#civilization-1')!;
    expect(civ1.options).toHaveLength(13);
    expect(civ1.options[0].textContent).toBe('Britons');
    expect(civ1.options[1].textContent).toBe('Inca');
    expect(civ1.options.find(o => o.value === 'franks')?.textContent).toBe('Franks (Deferred)');
    expect(civ1.options.find(o => o.value === 'franks')?.dataset.deferred).toBe('true');
    expect(civ1.value).toBe('franks');

    const civ2 = slots.querySelector('#civilization-2')!;
    expect(civ2.dataset.liveRestricted).toBe('true');
    expect(civ2.options.map(o => o.value)).toEqual(['britons', 'incas']);
    expect(civ2.value).toBe('britons'); // auto-clamped from unsupported 'franks'

    const civ3 = slots.querySelector('#civilization-3')!;
    expect(civ3.dataset.liveRestricted).toBe('true');
    expect(civ3.options.map(o => o.value)).toEqual(['britons', 'incas']);
    expect(civ3.value).toBe('incas');

    // buildLobbyLaunchPlan also fails closed if an unsupported civ is forced onto a Live LLM seat.
    const badPlan = buildLobbyLaunchPlan({
      seats: [
        { id: 1, active: true, team: 1, civ: 'britons' },
        { id: 2, active: true, team: 2, civ: 'franks' },
        { id: 3, active: false, team: 2, civ: 'britons' },
        { id: 4, active: false, team: 2, civ: 'britons' },
        { id: 5, active: false, team: 2, civ: 'britons' },
      ],
      map: 'arabia',
      regicide: false,
      wonderVictory: false,
      difficulty: 'standard',
      liveSeats: { 2: { modelID: 'gemini-2.5-pro' } },
    });
    expect(badPlan.ok).toBe(false);
    if (!badPlan.ok) expect(badPlan.error).toMatch(/Live LLM.*Britons or Inca/i);
  });
});
