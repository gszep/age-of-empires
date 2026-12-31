import { mapChoices, MAX_MAP_SEED } from '../match-setup';
import { POPULATION_LIMITS } from '../sim/population';
import { WONDER_YEARS } from '../sim/wonder';
import { PLAYER_COLOR_MAX, TEAM_ID_MAX, type RosterRules } from '../shared/army-roster';
import { IN_FLIGHT, PER_MINUTE, lobbyAccess, type LobbyControlAction, type LobbyActor, type LobbyState } from '../shared/lobby';
import { setupBottomBar } from './setup-screen';

const needsHost = ['Room creation / visibility (invite only)', 'Invitation', 'Host seat assignment',
  'Recording', 'Model status delivery', 'Reconnection'];

export const unavailable = [
  ['Password prompt', 'The host will use invitation tokens. Native flow needs runtime capture.'],
  ['Hidden civ', 'Seated players see every pick. Native option needs runtime capture.'],
  ['Chat', 'No chat transport yet.'],
  ['Map size', 'The generator fixes the size. Native sizes need runtime capture.'],
  ['Map preview', 'No pre-launch render.'],
  ['Team placement', 'The simulation sets five-seat placement. Native options need runtime capture.'],
  ['Shared exploration', 'Allied shared vision is not simulated.'],
  ['AI difficulty', 'Models have explicit identities, not difficulty levels. No substitution.'],
  ['Resources', 'The generator fixes starting resources.'],
  ['Reveal map', 'Not a match setting.'],
  ['Starting/ending age', 'The starting age is fixed.'],
  ['Treaty length', 'No treaty mechanic.'],
  ['Team locks', 'Teams are fixed at launch. Diplomacy is read-only.'],
  ['Team assist', 'No ally-assist mechanic.'],
  ['Allow cheats', 'Refused by the shared server.'],
  ['Farms', 'Farm rules are fixed by import.'],
  ['Rematch', 'Requires a finished match. This preview does not launch games.'],
];

function node<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, css?: string) {
  const el = document.createElement(tag);
  if (css) el.className = css;
  if (text) el.textContent = text;
  return el;
}
function field(label: string, input: HTMLElement) {
  const el = node('label', label);
  el.append(input);
  return el;
}
function disabled(label: string, reason: string) {
  const button = node('button', label);
  button.disabled = true;
  button.title = reason;
  button.setAttribute('aria-label', `${label}: ${reason}`);
  return button;
}
type Choice = { id: string; label: string };
const numbers = (values: number[]) => values.map(n => ({ id: String(n), label: String(n) }));
const range = (max: number) => Array.from({ length: max }, (_, i) => i + 1);
function select(id: string, options: Choice[], change: (value: string) => void) {
  const el = node('select');
  el.id = id;
  for (const choice of options) {
    const option = node('option', choice.label);
    option.value = choice.id;
    el.append(option);
  }
  el.addEventListener('change', () => change(el.value));
  return el;
}

// The same player order as tools/import-spec.json. installUiColors supplies
// each Text colour (including the user's palette); the open skin has fallbacks.
const colors = ['Blue', 'Red', 'Green', 'Yellow', 'Aqua', 'Purple', 'Grey', 'Orange'];
const fallback = ['#668dff', '#ff6767', '#62cb71', '#ffdf54', '#51dbdb', '#d486ff', '#bebebe', '#ff9744'];
const phaseLabels = {
  requesting: 'Requesting', received: 'Received', discarded: 'Discarded',
  failed: 'Failed · idle, no fallback', stopped: 'Stopped',
};

export interface LobbyDisplay {
  rules: RosterRules;
  strings: Record<string, string>;
  civLabels: Record<string, string>;
  speed: number;
}

/** Presentation only. The caller owns state and identity; the dev harness is
 * replaceable without giving a guest a way to edit settings or grant access. */
export function mountLobby(root: HTMLElement, display: LobbyDisplay, send: (action: LobbyControlAction) => void) {
  const { rules, strings: t } = display;
  const players = node('section', '', 'players');
  const rows = node('div');
  const models = node('details');
  const advanced = node('div');
  models.append(node('summary', 'Model seats (Lab)'), node('p', 'Changing a model or its request limits clears its grant.'), advanced);
  players.append(node('h2', 'Players'), rows, models);
  const civs = rules.availableCivs.map(id => ({ id, label: display.civLabels[id] ?? id }));
  const catalogue = rules.enabledModels.map((ref, i) => ({ id: String(i),
    label: `${ref.providerID} / ${ref.id}${ref.variant ? ` (${ref.variant})` : ''}` }));
  const controllers = [{ id: 'human', label: 'Human' }];
  if (catalogue.length) controllers.push({ id: 'live-model', label: 'Live model' });
  const map = select('location', mapChoices(t), value => send({ type: 'map', value }));
  const seed = node('input');
  seed.type = 'number'; seed.min = '1'; seed.max = String(MAX_MAP_SEED); seed.step = '1';
  seed.id = 'seed'; seed.placeholder = t.randomSeed ?? 'Random';
  seed.addEventListener('input', () => send({ type: 'seed',
    value: seed.validity.badInput ? 0 : seed.value === '' ? 'random' : Number(seed.value) }));
  const random = node('button', seed.placeholder);
  random.addEventListener('click', () => send({ type: 'seed', value: 'random' }));
  const seedRow = node('div', '', 'seed-row');
  seedRow.append(field(t.mapSeed ?? 'Seed', seed), random);
  const mode = select('mode', [{ id: 'random-map', label: 'Random Map' },
    { id: 'regicide', label: t.regicideMode ?? 'Regicide Mode' }],
    value => send({ type: 'mode', value: value === 'regicide' ? value : 'random-map' }));
  mode.title = t.regicideHelp ?? 'In Regicide, losing your King ends the match.';
  const population = select('population', numbers(POPULATION_LIMITS),
    value => send({ type: 'populationLimit', value: Number(value) }));
  population.title = t.populationLimitHelp ?? 'Select the maximum number of units each player can create.';
  const wonder = node('input');
  wonder.type = 'checkbox'; wonder.id = 'wonder';
  wonder.addEventListener('change', () => send({ type: 'wonderVictory', value: wonder.checked }));
  const settings = node('section', '', 'settings');
  settings.append(node('h2', 'Map'), field(t.mapType ?? 'Location', map), seedRow,
    node('h2', t.gameSettings ?? 'Game Settings'), field('Game mode', mode),
    field(t.populationLimit ?? 'Population', population),
    field((t.wonderTimer ?? 'Wonder: %d Years').replace('%d', String(WONDER_YEARS)), wonder),
    node('p', `Game speed: ${display.speed}× · changed in match`));
  const panels = node('div', '', 'panels');
  panels.append(players, settings);
  function unavailableRow(label: string, reason: string) {
    const row = node('div', '', 'unavailable');
    row.append(disabled(label, reason), node('span', reason));
    return row;
  }
  const offline = node('div', '', 'offline');
  for (const label of needsHost) offline.append(unavailableRow(label, 'Needs the host connection.'));
  const other = node('details');
  other.append(node('summary', 'Unavailable settings'));
  for (const [label, reason] of unavailable) other.append(unavailableRow(label, reason));
  const status = node('p');
  status.setAttribute('role', 'status');
  const actions = node('footer');
  const start = node('button');
  let startAction: LobbyControlAction = { type: 'previewStart' };
  start.id = 'start';
  start.addEventListener('click', () => send(startAction));
  const unsupported = node('div');
  for (const action of setupBottomBar()) {
    if (action.reason && (action.id === 'reset' || action.id === 'randomize')) unsupported.append(disabled(action.label, action.reason));
  }
  unsupported.append(node('p', 'Native behaviour unverified.'));
  actions.append(unsupported, status, start);
  root.append(panels, offline, other, actions);

  return (state: LobbyState, actor: LobbyActor) => {
    const access = lobbyAccess(state, actor, rules);
    const { canEdit, errors, waiting, unauthorized } = access;
    const preview = state.scope === 'preview';
    offline.hidden = !preview;
    const setup = state.settings;
    map.value = setup.map; mode.value = setup.mode;
    population.value = String(setup.populationLimit); wonder.checked = setup.wonderVictory;
    if (setup.seed === 'random') seed.value = '';
    else if (document.activeElement !== seed) seed.value = String(setup.seed);
    for (const control of [map, mode, seed, population, wonder]) control.disabled = !canEdit;
    random.disabled = !canEdit || setup.seed === 'random';
    seed.setAttribute('aria-invalid', String(!seed.validity.valid));

    const previous = players.contains(document.activeElement) ? document.activeElement?.id : undefined;
    const columns = new Map<string, HTMLElement[]>();
    function cell(row: HTMLElement, key: string, id: number, label: string, control: HTMLElement) {
      control.setAttribute('aria-label', `Army ${id} ${label}`);
      const column = columns.get(key) ?? [];
      columns.set(key, column);
      column.push(control);
      control.addEventListener('keydown', event => {
        if (!event.ctrlKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        const step = event.key === 'ArrowUp' ? -1 : 1;
        column[column.indexOf(control) + step]?.focus();
      });
      row.append(field(label, control));
    }
    rows.replaceChildren();
    advanced.replaceChildren();
    models.hidden = true;
    for (const { id, team, color, civ, controller } of state.seats) {
      const row = node('div', '', 'seat');
      row.setAttribute('role', 'group');
      row.setAttribute('aria-label', `Army ${id}`);
      const badge = node('strong', String(id));
      badge.style.borderColor = `var(--ui-${colors[color - 1]}-Text, ${fallback[color - 1]})`;
      row.append(badge);
      const choose = (key: string, label: string, options: Choice[], selected: string, onChange: (value: string) => void, target = row) => {
        const control = select(`${key}-${id}`, options, onChange);
        control.value = selected;
        control.disabled = !canEdit || options.length <= 1;
        cell(target, key, id, label, control);
      };
      choose('controller', 'Controller', controllers, controller.kind, value => send({ type: 'controller', seat: id,
        value: value === 'human' ? { kind: 'human' } : { ...rules.enabledModels[0], kind: 'live-model' } }));
      choose('team', 'Team', numbers(range(TEAM_ID_MAX)), String(team), value => send({ type: 'team', seat: id, value: +value }));
      const free = range(PLAYER_COLOR_MAX).filter(n => !state.seats.some(s => s.id !== id && s.color === n));
      choose('color', 'Colour', free.map(n => ({ id: String(n), label: `${n} ${colors[n - 1]}` })),
        String(color), value => send({ type: 'color', seat: id, value: +value }));
      choose('civ', t.civilization ?? 'Civilization', civs, civ, value => send({ type: 'civ', seat: id, value }));
      if (controller.kind === 'human') {
        const ready = node('input');
        ready.id = `ready-${id}`; ready.type = 'checkbox'; ready.checked = state.ready.includes(id);
        ready.disabled = !access.canReady(id);
        ready.addEventListener('change', () => send({ type: 'ready', seat: id, value: ready.checked }));
        cell(row, 'ready', id, 'Ready', ready);
      } else {
        models.hidden = false;
        const slot = state.models[id];
        if (!slot) {
          row.append(node('span', 'Missing limits', 'waiting'));
          rows.append(row);
          continue;
        }
        const model = rules.enabledModels.findIndex(ref => ref.id === controller.id
          && ref.providerID === controller.providerID && ref.variant === controller.variant);
        const granted = !unauthorized.includes(id);
        const grantText = !granted ? 'Needs grant' : preview ? 'Simulated grant' : 'Authorized';
        const statusText = slot.phase ? `${preview ? 'Sample: ' : ''}${phaseLabels[slot.phase]}` : grantText;
        row.append(node('span', statusText, granted ? 'authorized' : 'waiting'));
        const detail = node('div', '', 'model-seat');
        detail.append(node('strong', String(id)));
        choose('model', 'Provider / model', catalogue, String(model), index =>
          send({ type: 'controller', seat: id, value: { ...rules.enabledModels[+index], kind: 'live-model' } }), detail);
        choose('flight', 'In flight', numbers(IN_FLIGHT), String(slot.inFlight),
          value => send({ type: 'inFlight', seat: id, value: +value }), detail);
        choose('rate', 'Per minute', numbers(PER_MINUTE), String(slot.perMinute),
          value => send({ type: 'perMinute', seat: id, value: +value }), detail);
        detail.append(node('span', slot.remaining === undefined ? statusText : `${grantText} · ${statusText} · ${slot.remaining} left`));
        if (access.canSimulate) {
          const grant = node('input');
          grant.type = 'checkbox'; grant.id = `grant-${id}`; grant.checked = granted;
          grant.addEventListener('change', () => send({ type: 'simulateGrant', seat: id, grant: grant.checked ? 'preview-simulation' : null }));
          cell(detail, 'grant', id, 'Simulate grant', grant);
        }
        advanced.append(detail);
      }
      rows.append(row);
    }
    if (previous) document.getElementById(previous)?.focus({ preventScroll: true });
    const pending = [];
    if (waiting.length) pending.push(`Waiting for Ready: ${waiting.join(', ')}`);
    if (unauthorized.length) pending.push(`Missing grants: ${unauthorized.join(', ')}`);
    status.textContent = errors.length ? errors.join(' ') : pending.length ? pending.join(' · ')
      : state.previewStarted ? 'Preview check passed. No game launched.'
      : state.startRequested ? 'Start requested.' : preview ? 'All ready for a preview check.' : 'All ready. The host can start.';
    status.className = errors.length ? 'waiting' : '';
    startAction = { type: preview ? 'previewStart' : 'start' };
    start.textContent = `${t.startGame ?? 'Start Game'}${preview ? ' (preview)' : ''}`;
    start.disabled = preview ? !access.canPreviewStart : !access.canStart;
  };
}
