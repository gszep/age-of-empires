import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLobby, reduceLobby, type LobbyActor, type LobbyState } from '../shared/lobby';
import { mountLobby, unavailable } from './lobby-screen';

// EventTarget fixture like techtree.test.ts. Exercise the mounted controls
// without a renderer, game, browser service or fake key-to-change translation.
class ElementStub extends EventTarget {
  constructor(readonly tag: string) { super(); }
  id = ''; textContent = ''; title = ''; value = ''; type = '';
  hidden = false; disabled = false; checked = false; style = {}; validity = { valid: true, badInput: false };
  attributes: Record<string, string> = {};
  children: ElementStub[] = [];
  append(...children: ElementStub[]) { this.children.push(...children); }
  replaceChildren() { this.children = []; }
  setAttribute(key: string, value: string) { this.attributes[key] = value; }
  all(): ElementStub[] { return [this, ...this.children.flatMap(child => child.all())]; }
  contains(el: ElementStub) { return this.all().includes(el); }
  focus() { Object.assign(document, { activeElement: this }); }
  fire(type: string, fields = {}) {
    expect(this.disabled).toBe(false);
    this.focus();
    const event = Object.assign(new Event(type, { cancelable: true }), fields);
    this.dispatchEvent(event);
    return event;
  }
}
afterEach(() => vi.unstubAllGlobals());

const rules = {
  availableCivs: ['britons', 'inca'],
  enabledModels: [{ providerID: 'alpha', id: 'A' }, { providerID: 'beta', id: 'B', variant: 'fast' }, { providerID: 'gamma', id: 'C' }],
};
const host: LobbyActor = { role: 'host', seat: 1 };
const guest: LobbyActor = { role: 'guest', seat: 2 };
function screen(initial = createLobby(rules, 'preview')) {
  const root = new ElementStub('main');
  const byId = (id: string) => root.all().find(el => el.id === id);
  const get = (id: string) => byId(id)!;
  vi.stubGlobal('document', { activeElement: null, getElementById: byId, createElement: (tag: string) => new ElementStub(tag) });
  let actor = host, state: LobbyState = initial;
  const paint = mountLobby(root as unknown as HTMLElement, {
    rules, civLabels: { britons: 'Britons', inca: 'Inca' }, speed: 1.7,
    strings: { mapArabia: 'Localized Arabia', startGame: 'Localized Start', wonderTimer: 'Defend for %d years' },
  }, action => {
    state = reduceLobby(state, actor, action, rules);
    paint(state, actor);
  });
  paint(state, actor);
  function change(id: string, value: string | boolean) {
    const el = get(id);
    if (typeof value === 'boolean') el.checked = value;
    else el.value = value;
    el.fire(id === 'seed' ? 'input' : 'change');
  }
  return { get, byId, change, root, state: () => state, as: (role: LobbyActor) => { actor = role; paint(state, role); },
    status: () => root.all().find(el => el.attributes.role === 'status')!.textContent };
}

describe('private lobby controls (#380)', () => {
  it('runs the local host/guest/simulator flow, preserves focus and invalidates both Ready checks', () => {
    const { get, byId, change, as, status, state } = screen();
    expect(get('start').disabled).toBe(true);
    expect(get('ready-2').disabled).toBe(true);
    expect(byId('grant-3')).toBeUndefined();
    change('ready-1', true);
    expect(document.activeElement).toBe(get('ready-1'));
    as(guest);
    for (const id of ['controller-2', 'civ-2', 'color-2', 'team-2', 'model-3', 'rate-3', 'flight-3',
      'location', 'seed', 'mode', 'population', 'wonder', 'ready-1', 'start']) expect(get(id).disabled, id).toBe(true);
    change('ready-2', true);
    expect(status()).toContain('Missing grants: 3, 4, 5');
    as({ role: 'server' });
    expect(byId('grant-3')).toBeUndefined();
    as({ role: 'preview' });
    for (const seat of [3, 4, 5]) change(`grant-${seat}`, true);
    expect(state().models[3]?.grant).toBe('preview-simulation');
    expect(get('start').disabled).toBe(true);
    as(host);
    expect(get('start').textContent).toBe('Localized Start (preview)');
    get('start').fire('click');
    expect(state()).toMatchObject({ previewStarted: true, startRequested: false });
    expect(status()).toContain('No game launched');
    expect(get('start').disabled).toBe(true);
    change('seed', '17');
    expect(get('ready-1').checked || get('ready-2').checked).toBe(false);
    expect(status()).toContain('Waiting for Ready: 1, 2');
  });

  it('shows six disabled offline rows with the host-connection reason, without claiming recording', () => {
    const { root } = screen();
    for (const label of ['Room creation / visibility (invite only)', 'Invitation', 'Host seat assignment',
      'Recording', 'Model status delivery', 'Reconnection']) {
      const row = root.all().find(el => el.children[0]?.textContent === label)!;
      const [button, reason] = row.children;
      expect(button).toMatchObject({ tag: 'button', disabled: true, title: 'Needs the host connection.' });
      expect(button.attributes['aria-label']).toBe(`${label}: Needs the host connection.`);
      expect(reason.textContent).toBe(button.title);
    }
    expect(root.all().map(el => el.textContent).join(' ')).not.toContain('automatic at launch');
  });

  it('renders reducer statuses and remaining budget as samples only for the preview', () => {
    for (const scope of ['preview', 'match'] as const) {
      const actor = { role: scope === 'preview' ? 'preview' : 'server' } as const;
      const granted = reduceLobby(createLobby(rules, scope), actor, scope === 'preview'
        ? { type: 'simulateGrant', seat: 3, grant: 'preview-simulation' }
        : { type: 'authorization', seat: 3, grant: 'server-match-grant' }, rules);
      const state = reduceLobby(granted, actor, { type: 'status', seat: 3, phase: 'requesting', remaining: 2 }, rules);
      const { root, as, byId } = screen(state);
      const label = scope === 'preview' ? 'Simulated grant · Sample: Requesting' : 'Authorized · Requesting';
      expect(root.all().some(el => el.textContent === `${label} · 2 left`)).toBe(true);
      as({ role: 'server' });
      expect(byId('grant-3')).toBeUndefined();
      if (scope === 'match') {
        as({ role: 'preview' });
        expect(byId('grant-3')).toBeUndefined();
      }
    }
  });

  it('uses labelled native controls, moving vertically on Ctrl+arrows without intercepting normal keys', () => {
    const { get, change } = screen();
    expect(get('team-1').tag).toBe('select');
    expect(get('team-1').attributes['aria-label']).toBe('Army 1 Team');
    expect(get('ready-1').type).toBe('checkbox');
    expect(get('team-1').fire('keydown', { key: 'ArrowDown' }).defaultPrevented).toBe(false);
    expect(get('team-1').fire('keydown', { key: 'ArrowDown', ctrlKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(get('team-2'));
    change('team-2', '5');
    expect(document.activeElement).toBe(get('team-2'));
    expect(get('team-2').value).toBe('5');
    get('team-2').fire('keydown', { key: 'ArrowUp', ctrlKey: true });
    expect(document.activeElement).toBe(get('team-1'));
    get('model-3').fire('keydown', { key: 'ArrowDown', ctrlKey: true });
    expect(document.activeElement).toBe(get('model-4'));
  });

  it('shows sanitized contract errors, never the rejected input or field name', () => {
    const s = createLobby(rules);
    const { get, root, status } = screen({ ...s, seats: s.seats.map(seat => seat.id !== 4 ? seat :
      { ...seat, controller: { ...seat.controller, privateField: '<bad value>' }, civ: '<bad value>' }) });
    expect(status()).toContain('unexpected field present');
    expect(status()).toContain('civilization is not an available civilization key');
    expect(root.all().map(el => el.textContent).join(' ')).not.toMatch(/privateField|bad value/);
    expect(get('start').disabled).toBe(true);
  });

  it('renders validation after actual edits and keeps Random independent of Randomize', () => {
    const { root, get, change, status } = screen();
    expect(get('location').children[0].textContent).toBe('Localized Arabia');
    expect(root.all().some(el => el.textContent === 'Defend for 200 years')).toBe(true);
    for (const id of [3, 4, 5]) change(`team-${id}`, '1');
    expect(status()).toContain('at least two teams');
    change('team-1', '2');
    change('seed', '0');
    expect(status()).toContain('Use Random');
    root.all().find(el => el.textContent === 'Random')!.fire('click');
    expect(get('seed').value).toBe('');
    expect(status()).not.toContain('Use Random');
  });

  it('keeps provider/model, limits and status behind a disclosure that disappears for all humans', () => {
    const { root, get, byId, change } = screen();
    const details = root.all().find(el => el.tag === 'details')!;
    expect(details.children[0].textContent).toBe('Model seats (Lab)');
    expect(details.contains(get('model-3'))).toBe(true);
    expect(get('model-4').children[1].textContent).toBe('beta / B (fast)');
    expect(byId('model-1')).toBeUndefined();
    expect(byId('ready-4')).toBeUndefined();
    change('rate-4', '30');
    change('flight-4', '2');
    expect(get('rate-4').value).toBe('30');
    expect(get('flight-4').value).toBe('2');
    for (const id of [3, 4, 5]) change(`controller-${id}`, 'human');
    expect(details.hidden).toBe(true);
    expect(byId('model-3')).toBeUndefined();
    change('controller-1', 'live-model');
    change('model-1', '2');
    expect(get('model-1').value).toBe('2');
    expect(details.hidden).toBe(false);
  });

  it('greys unsupported rows with reasons and omits hidden settings', () => {
    const nodes = screen().root.all();
    expect(unavailable.map(([label]) => label)).toEqual(['Password prompt', 'Hidden civ', 'Chat', 'Map size',
      'Map preview', 'Team placement', 'Shared exploration', 'AI difficulty', 'Resources', 'Reveal map',
      'Starting/ending age', 'Treaty length', 'Team locks', 'Team assist', 'Allow cheats', 'Farms', 'Rematch']);
    for (const label of [...unavailable.map(([name]) => name), 'Reset', 'Randomize']) {
      const control = nodes.find(el => el.tag === 'button' && el.textContent === label)!;
      expect(control.disabled, label).toBe(true);
      expect(control.title.length, label).toBeGreaterThan(10);
      expect(control.attributes['aria-label']).toContain(control.title);
    }
    expect(nodes.map(el => el.textContent).join(' ')).not.toMatch(/Spectators|Region|Map style|Speed lock|Turbo|Full tech tree/);
  });
});
