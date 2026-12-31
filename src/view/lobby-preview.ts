// Standalone Vite dev page, not an entry in the production build. No game
// bootstrap, shared session, catalogue discovery or generation capability.
import './style.css';
import './lobby.css';
import { createLobby, reduceLobby, type LobbyActor } from '../shared/lobby';
import { DEFAULT_GAME_SPEED, SHARED_SPEEDS } from '../shared/protocol';
import { type ContentManifest, rulesFromManifest } from '../sim/data';
import { loadUiAssets } from './assets';
import { installUiColors } from './feedback';
import { mountLobby } from './lobby-screen';
import { loadPreferences } from './preferences';

async function preview() {
  const root = document.querySelector<HTMLElement>('#lobby')!;
  const inspector = document.querySelector<HTMLSelectElement>('#actor')!;
  const hint = document.querySelector<HTMLElement>('#hint')!;
  installUiColors(root, await loadUiAssets(), loadPreferences().palette);
  let strings: Record<string, string> = {};
  let civLabels: Record<string, string> = { britons: 'Britons', inca: 'Inca' };
  try {
    const response = await fetch('/imported/aoe2/manifest.json');
    if (!response.ok) throw new Error('No local manifest');
    const manifest: ContentManifest & { strings?: Record<string, string> } = await response.json();
    const game = rulesFromManifest(manifest);
    const profiles = [game, ...Object.values(game.civilizations ?? {}).filter(p => p.civilization.enabled !== false)];
    civLabels = Object.fromEntries(profiles.map(({ civilization: c }) => [c.key, c.displayName ?? c.name]));
    strings = manifest.strings ?? {};
  } catch {
    document.querySelector('#preview-note')!.append(' Using sample civilizations.');
  }
  const rules = {
    availableCivs: Object.keys(civLabels),
    enabledModels: [
      { providerID: 'Demo Google', id: 'Gemini' },
      { providerID: 'Demo Anthropic', id: 'Claude' },
      { providerID: 'Demo OpenAI', id: 'Astra' },
    ],
  };
  let state = createLobby(rules, 'preview');
  let actor: LobbyActor = { role: 'host', seat: 1 };
  const paint = mountLobby(root, { rules, strings, civLabels, speed: SHARED_SPEEDS[DEFAULT_GAME_SPEED] }, action => {
    state = reduceLobby(state, actor, action, rules);
    // Exercise the status event path with samples, never a model transport.
    if (action.type === 'simulateGrant' && action.grant) {
      const samples = ['requesting', 'received', 'discarded'] as const;
      state = reduceLobby(state, actor, { type: 'status', seat: action.seat,
        phase: samples[(action.seat - 1) % samples.length], remaining: state.models[action.seat]!.perMinute - 1 }, rules);
    }
    if (action.type === 'controller') roles();
    paint(state, actor);
  });
  function roles() {
    const guests = state.seats.filter(s => s.id !== 1 && s.controller.kind === 'human');
    const hasModels = state.seats.some(s => s.controller.kind === 'live-model');
    inspector.replaceChildren(new Option(state.seats[0].controller.kind === 'human' ? 'Host · 1' : 'Host · setup only', 'host'),
      ...guests.map(s => new Option(`Guest · ${s.id}`, String(s.id))));
    if (hasModels) inspector.add(new Option('Grant simulator', 'preview'));
    hint.textContent = 'Switch roles to ready each human. Changes clear all Ready checks. Ctrl + ↑ / ↓ moves between rows.'
      + (hasModels ? ' Use Grant simulator for sample model statuses. No real grants or calls.' : '');
  }
  inspector.addEventListener('change', () => {
    actor = inspector.value === 'preview' ? { role: 'preview' }
      : inspector.value === 'host' ? { role: 'host', seat: 1 } : { role: 'guest', seat: Number(inspector.value) };
    if (actor.role === 'preview') root.querySelector('details')!.open = true;
    paint(state, actor);
  });
  roles();
  paint(state, actor);
}

if (import.meta.env.DEV) void preview();
