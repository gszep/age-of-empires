// Standalone Vite dev page for the opt-in private live lobby (#380). Not an
// entry in the production build and not linked from the game. It talks only to
// a `startPrivateLobbyHost` process on loopback: the reviewed lobby screen
// before launch, then a tactical board or opt-in isometric view drawn from
// this seat's own observation.
import './style.css';
import './lobby.css';
import type { LobbyActor } from '../shared/lobby';
import {
  LOBBY_LIVE_PATH, LOBBY_LIVE_REFUSED, LOBBY_LIVE_REPLACED,
  type LiveClientMessage, type LiveLaunchInfo, type LiveResult, type LiveServerMessage, type LiveView,
} from '../shared/lobby-live-protocol';
import type { PlayerId } from '../sim/types';
import { mountLobby } from './lobby-screen';
import { createSeatedView, type SeatedController } from './lobby-seated';
import {
  pickOrderTarget, pickOwnEntity, reconcileSelection, updateTerrainObservation, type TerrainObservation,
} from './seated-model';

// Player colours in the order of tools/import-spec.json, open-skin values.
const palette = ['#668dff', '#ff6767', '#62cb71', '#ffdf54', '#51dbdb', '#d486ff', '#bebebe', '#ff9744'];
const colorNames = ['Blue', 'Red', 'Green', 'Yellow', 'Aqua', 'Purple', 'Grey', 'Orange'];

type Session = { as: 'host' | 'guest'; token: string };

function live() {
  const $ = <T extends HTMLElement>(id: string) => document.querySelector<T>(`#${id}`)!;
  const lobbyRoot = $('lobby'), liveRoot = $('live'), hint = $('hint'), presence = $('presence');
  const bar = $('bar'), legend = $('legend'), note = $('note'), outcome = $('result');
  const chatbox = $<HTMLInputElement>('chatbox'), chatlog = $('chatlog');
  const board = $<HTMLCanvasElement>('board'), train = $<HTMLButtonElement>('train'), remove = $<HTMLButtonElement>('delete'), flare = $<HTMLButtonElement>('flare');
  const boardWrap = $('board-wrap'), switchView = $<HTMLAnchorElement>('view-switch');
  const seatedRoot = $('seated'), seatedCanvas = $<HTMLCanvasElement>('seated-board');
  const seatedResources = $('seated-resources'), seatedScores = $('seated-scores'), seatedSelection = $('seated-selection');
  const context = board.getContext('2d')!;

  const query = new URLSearchParams(location.search);
  const requestedIso = query.get('view') === 'iso';
  const port = Number(query.get('port'));
  const roomId = query.get('room') ?? '';
  const key = `lobby-live:${roomId}`;
  // The invitation or host capability arrives in the fragment only, so it is
  // never sent to a server or kept in a log. Consume it once and strip it.
  const fragment = new URLSearchParams(location.hash.slice(1));
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  const validOrigin = (location.protocol === 'http:' || location.protocol === 'https:') && location.hostname.length > 0;
  if (!validOrigin || !Number.isInteger(port) || port < 1024 || port > 65535 || !/^[0-9a-f]{16}$/.test(roomId)) {
    hint.textContent = 'This page needs a private lobby link issued by the hosting process.';
    return;
  }

  // Per-tab, room-scoped: a reload reclaims the same seat, another tab cannot.
  let session: Session | undefined;
  try {
    const stored = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Session | null;
    if (stored && (stored.as === 'host' || stored.as === 'guest') && typeof stored.token === 'string') session = stored;
  } catch { /* an unreadable entry is treated as absent */ }
  const remember = (next: Session) => { session = next; sessionStorage.setItem(key, JSON.stringify(next)); };
  let invite: string | undefined;
  if (!session) {
    const hostToken = fragment.get('host');
    if (hostToken) remember({ as: 'host', token: hostToken });
    else invite = fragment.get('invite') ?? undefined;
  }

  let socket: WebSocket | undefined;
  let actor: LobbyActor | undefined;
  let seat = 0;
  let paint: ReturnType<typeof mountLobby> | undefined;
  let launch: LiveLaunchInfo | undefined;
  let view: LiveView | undefined;
  let tick = 0;
  let observation: TerrainObservation | undefined;
  let selected: number | undefined;
  let zoom = 14;
  let centred = false;
  const camera = { x: 0, y: 0 };
  let refusal = '';
  let result: LiveResult | undefined;
  let seated: SeatedController | undefined;
  let reconnect: number | undefined;
  /** Allied flares (#316) received from the host, in arrival order. */
  const flares: { x: number; y: number; seat: number; at: number }[] = [];
  /** How long a flare stays lit; a few seconds, as played in the HUD. */
  const FLARE_MS = 6000;
  let flareArmed = false;
  let flareFrame: number | undefined;
  const setFlareArmed = (armed: boolean) => {
    flareArmed = armed;
    flare.classList.toggle('active', armed);
    flare.textContent = armed ? 'Flare: click the board' : 'Flare for your ally';
  };
  const scheduleFlareTick = () => {
    if (flareFrame !== undefined || !flares.length) return;
    flareFrame = requestAnimationFrame(() => {
      flareFrame = undefined;
      draw();
    });
  };

  const send = (message: LiveClientMessage) => {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  };
  const colorOf = (owner: number) => {
    const color = launch?.seats.find(candidate => candidate.id === owner)?.color;
    return color ? palette[color - 1] : '#d9d2bd';
  };
  const toScreen = (x: number, y: number) =>
    ({ x: (x - camera.x) * zoom + board.width / 2, y: (y - camera.y) * zoom + board.height / 2 });
  const toTile = (x: number, y: number) =>
    ({ x: (x - board.width / 2) / zoom + camera.x, y: (y - board.height / 2) / zoom + camera.y });

  const tints = new Map<number, string>();
  const tint = (terrain: number) => {
    if (terrain < 0) return '#0b0d0a';
    let value = tints.get(terrain);
    if (!value) tints.set(terrain, value = terrain === 0 ? '#3f6b35' : `hsl(${terrain * 47 % 360} 28% 30%)`);
    return value;
  };

  function syncControls() {
    const chosen = view?.entities.find(entity => entity.id === selected);
    const canDelete = !result && chosen?.owner === seat;
    const canTrain = canDelete && chosen?.kind === 'town-center';
    if (train.disabled === canTrain) train.disabled = !canTrain;
    if (remove.disabled === canDelete) remove.disabled = !canDelete;
    flare.disabled = !!result;
    const text = view
      ? `Tick ${tick} · ${view.time.toFixed(1)} s · Food ${Math.floor(view.food)} · Wood ${Math.floor(view.wood)}`
        + ` · Gold ${Math.floor(view.gold)} · Stone ${Math.floor(view.stone)} · Pop ${view.population}/${view.populationCap}`
        + (chosen ? ` · Selected ${chosen.kind} #${chosen.id}` : '')
        + view.entities.filter(entity => entity.owner === seat && entity.training)
          .map(entity => ` · Training ${entity.training!.kind} (${Math.ceil(entity.training!.remainingSeconds)} s)`).join('')
      : 'Waiting for this seat’s view…';
    if (bar.textContent !== text) bar.textContent = text;
  }

  function draw() {
    syncControls();
    if (!view || !observation) return;
    const lit = performance.now();
    while (flares.length && lit - flares[0].at >= FLARE_MS) flares.shift();
    if (seated) {
      const activeFlares = flares.map(beacon => ({
        x: beacon.x,
        y: beacon.y,
        seat: beacon.seat,
        alpha: Math.max(0, 1 - (lit - beacon.at) / FLARE_MS),
        radius: 38 + 20 * Math.sin(lit / 130),
      }));
      seated.render({ launch, view, seat, selected, observation, flares: activeFlares });
      scheduleFlareTick();
      return;
    }
    const { mapWidth, mapHeight } = view;
    context.fillStyle = '#050605';
    context.fillRect(0, 0, board.width, board.height);
    const from = toTile(0, 0), to = toTile(board.width, board.height);
    const { terrain: tiles, explored } = observation;
    if (tiles && explored) {
      for (let y = Math.max(0, Math.floor(from.y)); y < Math.min(mapHeight, Math.ceil(to.y)); y++) {
        for (let x = Math.max(0, Math.floor(from.x)); x < Math.min(mapWidth, Math.ceil(to.x)); x++) {
          const at = toScreen(x, y);
          context.fillStyle = explored[y * mapWidth + x] === 1 ? tint(tiles[y * mapWidth + x]) : '#0b0d0a';
          context.fillRect(at.x, at.y, zoom + 0.5, zoom + 0.5);
        }
      }
    }
    for (const entity of view.entities) {
      const at = toScreen(entity.x, entity.y);
      const gaia = entity.owner === 0;
      context.fillStyle = gaia ? (entity.node || entity.resource ? '#c9b26b' : '#d9d2bd') : colorOf(entity.owner);
      if (gaia || entity.maxHp >= 500) {
        const half = (gaia ? 0.3 : 1) * zoom;
        context.fillRect(at.x - half, at.y - half, half * 2, half * 2);
      } else {
        context.beginPath();
        context.arc(at.x, at.y, Math.max(3, zoom * 0.35), 0, Math.PI * 2);
        context.fill();
      }
      if (entity.id === selected) {
        context.strokeStyle = '#ffffff';
        context.lineWidth = 2;
        context.strokeRect(at.x - zoom * 0.7, at.y - zoom * 0.7, zoom * 1.4, zoom * 1.4);
      }
    }
    // Allied flares (#316): the sender's colour, a pulse that fades out.
    for (const beacon of flares) {
      const at = toScreen(beacon.x, beacon.y);
      context.globalAlpha = Math.max(0, 1 - (lit - beacon.at) / FLARE_MS);
      context.strokeStyle = colorOf(beacon.seat);
      context.lineWidth = 3;
      context.beginPath();
      context.arc(at.x, at.y, 6 + 4 * Math.sin(lit / 130), 0, Math.PI * 2);
      context.stroke();
      context.globalAlpha = 1;
    }
    scheduleFlareTick();
  }

  /** Drop every cached observation, pick and selection for a new epoch. */
  function clearObservation() {
    if (flareFrame !== undefined) { cancelAnimationFrame(flareFrame); flareFrame = undefined; }
    flares.length = 0;
    setFlareArmed(false);
    view = undefined;
    tick = 0;
    observation = undefined;
    selected = undefined;
    centred = false;
    camera.x = camera.y = 0;
    zoom = 14;
    tints.clear();
    context.clearRect(0, 0, board.width, board.height);
    result = undefined;
    note.textContent = '';
    outcome.textContent = '';
    launch = undefined;
    legend.replaceChildren();
    seated?.reset();
    syncControls();
  }

  function showLaunch(next: LiveLaunchInfo) {
    launch = next;
    lobbyRoot.style.display = 'none';
    liveRoot.hidden = false;
    document.body.scrollTop = 0;
    legend.replaceChildren(...next.seats.map(info => {
      const chip = document.createElement('span');
      chip.className = 'chip';
      chip.style.borderColor = palette[info.color - 1];
      chip.textContent = `${info.id} ${colorNames[info.color - 1]} · team ${info.team} · ${info.controller === 'human' ? 'human' : 'model'}`
        + (info.id === seat ? ' (you)' : '');
      return chip;
    }));
  }

  function receive(message: LiveServerMessage) {
    if (message.type === 'welcome') {
      if (message.room !== roomId) { socket?.close(); return; }
      if (message.reconnectToken) { remember({ as: 'guest', token: message.reconnectToken }); invite = undefined; }
      seat = message.seat;
      actor = { role: message.role, seat };
      clearObservation();
      refusal = '';
      presence.textContent = `You are the ${message.role} on seat ${seat}. Live maps: ${message.maps.join(', ')}.`;
      paint ??= mountLobby(lobbyRoot, { rules: message.policy, strings: {}, civLabels: {}, speed: message.speed },
        action => send({ type: 'lobby', action }));
    } else if (message.type === 'lobby') {
      if (!actor || !paint) return;
      paint(message.snapshot.lobby, actor);
      const seats = message.snapshot.seats.filter(info => info.controller === 'human')
        .map(info => `${info.seat} ${info.connected ? 'connected' : info.occupied ? 'away' : 'open'}`).join(' · ');
      hint.textContent = [`Humans: ${seats}`, ...message.blockers, refusal].filter(Boolean).join(' — ');
      refusal = '';
    } else if (message.type === 'refused') {
      refusal = message.reason;
      hint.textContent = message.reason;
      note.textContent = message.reason;
    } else if (message.type === 'launched') {
      showLaunch(message.launch);
    } else if (message.type === 'view') {
      if (!launch || message.view.player !== seat) {
        clearObservation();
        socket?.close();
        return;
      }
      view = message.view;
      tick = message.tick;
      // Fold deltas even when the next animation frame will skip this view.
      observation = updateTerrainObservation(observation, view);
      selected = reconcileSelection(selected, view, seat);
      if (!centred) {
        const home = view.entities.find(entity => entity.owner === seat && entity.kind === 'town-center')
          ?? view.entities.find(entity => entity.owner === seat);
        if (home) { camera.x = home.x; camera.y = home.y; centred = true; }
      }
      draw();
    } else if (message.type === 'flare') {
      // The host shares an ally's flare with this seat's team only (#316).
      flares.push({ x: message.x, y: message.y, seat: message.player, at: performance.now() });
      draw();
    } else if (message.type === 'ended') {
      result = message.result;
      tick = message.tick;
      const mine = launch?.seats.find(info => info.id === seat)?.team;
      const text = result.outcome === 'team-victory' ? `Team ${result.team} wins${mine === result.team ? ', your team' : ''}.`
        : result.outcome === 'victory' ? `Seat ${result.winner} wins.`
        : result.outcome === 'draw' ? 'The match is a draw.' : 'The host stopped this match after an internal error.';
      outcome.textContent = `Match over at tick ${tick}. ${text} Orders are closed.`
        + ' Nothing was saved: this Lab host keeps a match in memory only.';
      draw();
    } else if (message.type === 'rejected') {
      note.textContent = `Order refused: ${message.reason}`;
    } else if (message.type === 'chat') {
      // #318: the relay already routed and sanitized this line; show it as-is.
      const line = document.createElement('div');
      const name = document.createElement('span');
      name.style.color = colorOf(message.chat.from);
      name.textContent = `Seat ${message.chat.from}${message.chat.audience === 'team' ? ' (allies)' : ''}: `;
      const text = document.createElement('span');
      text.textContent = message.chat.text;
      line.append(name, text);
      while (chatlog.childElementCount >= 30) chatlog.firstElementChild!.remove();
      chatlog.append(line);
    }
  }

  function connect() {
    if (!session && !invite) {
      hint.textContent = 'This tab holds no invitation or session for this room.';
      return;
    }
    const ws = new WebSocket(`ws://${location.hostname}:${port}${LOBBY_LIVE_PATH}`);
    socket = ws;
    ws.addEventListener('open', () => {
      if (socket !== ws) return;
      send(session
        ? { type: 'hello', room: roomId, as: session.as, token: session.token }
        : { type: 'hello', room: roomId, as: 'guest', invite: invite! });
    });
    ws.addEventListener('message', event => {
      if (socket !== ws) return;
      try { receive(JSON.parse(String(event.data)) as LiveServerMessage); } catch { ws.close(); }
    });
    ws.addEventListener('close', event => {
      if (socket !== ws) return;
      socket = undefined;
      actor = undefined;
      clearObservation();
      if (event.code === LOBBY_LIVE_REPLACED) note.textContent = hint.textContent = 'This seat was opened in another tab.';
      else if (event.code === LOBBY_LIVE_REFUSED) note.textContent = hint.textContent = refusal || 'The host refused this connection.';
      else {
        note.textContent = 'Connection lost. Reconnecting to the same seat…';
        reconnect = window.setTimeout(connect, 1000);
      }
    });
  }

  const pointer = (event: MouseEvent) => {
    const rect = board.getBoundingClientRect();
    return toTile((event.clientX - rect.left) * board.width / rect.width, (event.clientY - rect.top) * board.height / rect.height);
  };
  // Both boards use the original admission and authoritative rejection path.
  // A post-result attempt names only our still-present unit and ground, never
  // a context target. The host supplies the refusal text, not a local guess.
  function order(target: { x: number; y: number }, targetId?: number) {
    const id = reconcileSelection(selected, view, seat);
    if (id === undefined) return;
    const other = !result && targetId !== undefined
      ? view?.entities.find(entity => entity.id === targetId && entity.owner !== seat) : undefined;
    note.textContent = '';
    send({ type: 'command', command: { kind: 'order', player: seat as PlayerId, entityIds: [id], target,
      ...(other ? { targetId: other.id } : {}) } });
  }
  board.addEventListener('mousedown', event => {
    if (seated || !view || event.button !== 0) return;
    // An armed flare takes this press instead of a selection: signal the
    // board spot to the whole team (#316). The host echoes it back to this
    // screen too, so there is one draw path for every flare.
    if (flareArmed) {
      const at = pointer(event);
      const spot = { x: Math.max(0.5, Math.min(view.mapWidth - 0.5, at.x)), y: Math.max(0.5, Math.min(view.mapHeight - 0.5, at.y)) };
      setFlareArmed(false);
      send({ type: 'flare', ...spot });
      return;
    }
    selected = pickOwnEntity(view, seat, pointer(event), Math.max(0.9, 8 / zoom))?.id;
    draw();
  });
  board.addEventListener('contextmenu', event => {
    event.preventDefault();
    if (seated || !view) return;
    const at = pointer(event);
    const target = { x: Math.min(view.mapWidth - 0.5, Math.max(0.5, at.x)), y: Math.min(view.mapHeight - 0.5, Math.max(0.5, at.y)) };
    order(target, pickOrderTarget(view, seat, at)?.id);
  });
  board.addEventListener('wheel', event => {
    if (seated || !view) return;
    event.preventDefault();
    zoom = Math.min(32, Math.max(4, zoom * (event.deltaY < 0 ? 1.2 : 1 / 1.2)));
    draw();
  }, { passive: false });
  window.addEventListener('keydown', event => {
    if (liveRoot.hidden || seated || !view) return;
    const step = 60 / zoom;
    if (event.key === 'ArrowLeft' || event.key === 'a') camera.x -= step;
    else if (event.key === 'ArrowRight' || event.key === 'd') camera.x += step;
    else if (event.key === 'ArrowUp' || event.key === 'w') camera.y -= step;
    else if (event.key === 'ArrowDown' || event.key === 's') camera.y += step;
    else return;
    event.preventDefault();
    draw();
  });
  chatbox.addEventListener('keydown', event => {
    // #318: while composing, no key pans the camera or picks a unit. Enter
    // sends to everyone; Shift+Enter to the sender's team; Escape clears.
    event.stopPropagation();
    if (event.key === 'Escape') { chatbox.value = ''; chatbox.blur(); event.preventDefault(); return; }
    if (event.key !== 'Enter') return;
    const text = chatbox.value.trim();
    chatbox.value = '';
    event.preventDefault();
    if (text) send({ type: 'chat', audience: event.shiftKey ? 'team' : 'all', text });
  });
  train.addEventListener('click', () => {
    const chosen = view?.entities.find(entity => entity.id === selected);
    if (!result && chosen && chosen.owner === seat && chosen.kind === 'town-center') {
      send({ type: 'command', command: { kind: 'train', player: seat as PlayerId, buildingId: chosen.id, unit: 'villager' } });
    }
  });
  remove.addEventListener('click', () => {
    const chosen = view?.entities.find(entity => entity.id === selected);
    if (chosen && chosen.owner === seat && !result) {
      send({ type: 'command', command: { kind: 'delete', player: seat as PlayerId, entityIds: [chosen.id] } });
    }
  });
  flare.addEventListener('click', () => {
    // Arming is the newest intent; the next left click on the board spends it.
    if (!result) setFlareArmed(!flareArmed);
  });

  function showMode() {
    boardWrap.hidden = !!seated;
    seatedRoot.hidden = !seated;
    const switchParams = new URLSearchParams({ port: String(port), room: roomId });
    if (!seated) switchParams.set('view', 'iso');
    switchView.textContent = seated ? 'Switch to marker board' : 'Switch to isometric view (experimental)';
    switchView.href = `?${switchParams.toString()}`;
    liveRoot.querySelector('h1')!.textContent = 'Live army match · ' + (seated ? 'isometric view'
      : requestedIso ? 'tactical board (WebGL unavailable)' : 'tactical board');
  }

  function fallback() {
    seated?.dispose();
    seated = undefined;
    selected = undefined;
    showMode();
    draw();
  }

  if (requestedIso) {
    try {
      seated = createSeatedView({
        canvas: seatedCanvas, resources: seatedResources, scores: seatedScores, selection: seatedSelection,
        colorOf,
        isActive: () => !liveRoot.hidden,
        isFlareArmed: () => flareArmed,
        onFlare: spot => {
          setFlareArmed(false);
          send({ type: 'flare', ...spot });
        },
        onSelect: id => { selected = reconcileSelection(id, view, seat); draw(); },
        onOrder: order, onFallback: fallback,
      });
    } catch {
      fallback();
    }
  }
  showMode();
  window.addEventListener('pagehide', () => {
    clearTimeout(reconnect);
    socket?.close();
    socket = undefined;
    seated?.dispose();
    seated = undefined;
    clearObservation();
  }, { once: true });
  window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });

  // Dev probe for the opt-in smoke: this seat's already-received view with
  // on-screen positions. It never returns a credential.
  (window as unknown as { __lobbyLive?: () => unknown }).__lobbyLive = () => {
    const target = seated ? seatedCanvas : board;
    const rect = target.getBoundingClientRect();
    const scale = rect.width / board.width;
    const project = (x: number, y: number) => {
      if (seated) {
        const at = seated.project(x, y);
        return { x: rect.left + at.x * rect.width / seatedCanvas.width, y: rect.top + at.y * rect.height / seatedCanvas.height };
      }
      const at = toScreen(x, y);
      return { x: rect.left + at.x * scale, y: rect.top + at.y * scale };
    };
    return {
      phase: launch ? 'live' : actor ? 'lobby' : 'connecting', viewMode: seated ? 'iso' : 'board',
      painted: seated ? seated.ready : !!view,
      seat, tick, selected, zoom: seated ? seated.zoom * rect.width / seatedCanvas.width : zoom * scale,
      stored: sessionStorage.getItem(key) !== null, fragment: location.hash.length,
      food: view?.food, population: view?.population, result: result?.outcome,
      trainEnabled: !train.disabled, deleteEnabled: !remove.disabled, bar: bar.textContent, outcome: outcome.textContent,
      flares: flares.length,
      colors: Object.fromEntries((launch?.seats ?? []).map(info => [info.id, info.color])),
      enemiesSeen: (view?.entities ?? []).filter(entity => entity.owner !== 0
        && launch?.seats.find(info => info.id === entity.owner)?.team !== launch?.seats.find(info => info.id === seat)?.team).length,
      own: (view?.entities ?? []).filter(entity => entity.owner === seat).map(entity => {
        const at = project(entity.x, entity.y);
        return { id: entity.id, kind: entity.kind, x: entity.x, y: entity.y, training: entity.training?.kind,
          sx: at.x, sy: at.y };
      }),
    };
  };

  connect();
}

if (import.meta.env.DEV) live();
