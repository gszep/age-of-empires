import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { FALLBACK_RULES } from '../sim/data';
import { OpenCodeClient, type HouseholdService } from '../headless/opencode-client';
import { formatLiveBudget, liveLobbySeats } from './live-host';
import { formatSeatJoinLinks, startPrivateLobbyHost, type PrivateLobbyHost } from './lobby-live';
import { LOBBY_LIVE_PATH, LOBBY_LIVE_REFUSED, type LiveServerMessage } from './lobby-live-protocol';

const hosts: PrivateLobbyHost[] = [];
afterEach(async () => {
  while (hosts.length) await hosts.pop()!.close();
});

const rules = {
  availableCivs: [FALLBACK_RULES.civilization.key],
  enabledModels: [] as { providerID: string; id: string }[],
};

function upgradeStatus(
  port: number,
  {
    hostHeader,
    origin,
    path = LOBBY_LIVE_PATH,
  }: { hostHeader?: string; origin?: string; path?: string },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        ...(hostHeader ? { Host: hostHeader } : {}),
        ...(origin ? { Origin: origin } : {}),
      },
    });
    req.on('response', res => { res.resume(); resolve(res.statusCode ?? 0); });
    req.on('upgrade', (_res, socket) => { socket.destroy(); resolve(101); });
    req.on('error', reject);
    req.end();
  });
}

function connectWithHello(
  host: PrivateLobbyHost,
  origin: string,
  hello: Record<string, unknown>,
  hostHeader?: string,
): Promise<{ closeCode?: number; messages: LiveServerMessage[] }> {
  return new Promise((resolve, reject) => {
    const messages: LiveServerMessage[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${host.port}${LOBBY_LIVE_PATH}`, {
      origin,
      ...(hostHeader ? { headers: { Host: hostHeader } } : {}),
    });
    ws.on('open', () => ws.send(JSON.stringify(hello)));
    ws.on('message', bytes => messages.push(JSON.parse(bytes.toString()) as LiveServerMessage));
    ws.on('close', closeCode => resolve({ closeCode, messages }));
    ws.on('error', reject);
  });
}

function fakeHouseholdDiscover(): () => Promise<HouseholdService> {
  const client = OpenCodeClient.withTransport({
    listModels: async () => ({
      data: [{ id: 'gpt-6-astra', providerID: 'openai', enabled: true, type: 'chat' }],
    }),
    generateText: async () => ({ text: '{"commands":[]}' }),
  });
  return async () => ({
    client,
    route: async (providerID: string) => ({
      providerID,
      integrationID: providerID,
      disabled: false,
      integrations: [{ id: providerID, connections: [{ type: 'credential', method: 'oauth' }] }],
    }),
  });
}

describe('household LAN bind, origin & seat-token enforcement (#380, #374)', () => {
  it('defaults strictly to loopback 127.0.0.1 and refuses wildcard binds without explicit opt-in', async () => {
    const host = await startPrivateLobbyHost({ rules, allowedOrigins: ['http://127.0.0.1:5486'] });
    hosts.push(host);
    expect(host.host).toBe('127.0.0.1');

    // Refuses wildcard 0.0.0.0 and :: by default (fail-closed)
    await expect(startPrivateLobbyHost({
      rules,
      host: '0.0.0.0',
      allowedOrigins: ['http://192.168.1.42:5486'],
    })).rejects.toThrow(/wildcard/i);

    await expect(startPrivateLobbyHost({
      rules,
      host: '::',
      allowedOrigins: ['http://192.168.1.42:5486'],
    })).rejects.toThrow(/wildcard/i);
  });

  it('enforces explicit LAN Host + same-origin Origin on WebSocket upgrades and rejects cross-origin pages', async () => {
    const lanHost = '192.168.1.42';
    const lanOrigin = `http://${lanHost}:5486`;
    const host = await startPrivateLobbyHost({
      rules,
      host: '127.0.0.1',
      allowedHosts: [lanHost, '127.0.0.1'],
      allowedOrigins: [lanOrigin, 'http://127.0.0.1:5486'],
    });
    hosts.push(host);

    // Matching LAN Host + matching LAN Origin is admitted
    expect(await upgradeStatus(host.port, {
      hostHeader: `${lanHost}:${host.port}`,
      origin: lanOrigin,
    })).toBe(101);

    // Cross-origin attacker page is refused 403
    expect(await upgradeStatus(host.port, {
      hostHeader: `${lanHost}:${host.port}`,
      origin: 'https://evil.example',
    })).toBe(403);

    // Missing Origin is refused 403
    expect(await upgradeStatus(host.port, {
      hostHeader: `${lanHost}:${host.port}`,
    })).toBe(403);

    // Cross-host mismatch (127.0.0.1 Origin targeting LAN Host) is refused 403
    expect(await upgradeStatus(host.port, {
      hostHeader: `${lanHost}:${host.port}`,
      origin: 'http://127.0.0.1:5486',
    })).toBe(403);

    // Unknown Host header is refused 403
    expect(await upgradeStatus(host.port, {
      hostHeader: `10.0.0.9:${host.port}`,
      origin: lanOrigin,
    })).toBe(403);
  });

  it('rejects missing, malformed, or wrong seat tokens and room IDs fail-closed', async () => {
    const origin = 'http://127.0.0.1:5486';
    const host = await startPrivateLobbyHost({ rules, allowedOrigins: [origin] });
    hosts.push(host);

    const wrongToken = await connectWithHello(host, origin, {
      type: 'hello', room: host.roomId, as: 'host', token: 'not-a-valid-token',
    });
    expect(wrongToken.closeCode).toBe(LOBBY_LIVE_REFUSED);
    expect(wrongToken.messages.some(m => m.type === 'refused')).toBe(true);

    const missingToken = await connectWithHello(host, origin, {
      type: 'hello', room: host.roomId, as: 'guest',
    });
    expect(missingToken.closeCode).toBe(LOBBY_LIVE_REFUSED);

    const wrongRoom = await connectWithHello(host, origin, {
      type: 'hello', room: '0000000000000000', as: 'host', token: host.hostToken,
    });
    expect(wrongRoom.closeCode).toBe(LOBBY_LIVE_REFUSED);
  });

  it('wires MATCH_LIVE_INTERVAL_MS and reports exact per-seat + total combined request budget', async () => {
    const live = await liveLobbySeats({
      MATCH_LIVE_AUTHORIZE: '1',
      MATCH_LIVE_MODEL: 'openai/gpt-6-astra',
      MATCH_LIVE_LIMIT: '200',
      MATCH_LIVE_INTERVAL_MS: '150',
    }, [3, 4], fakeHouseholdDiscover());
    expect(live).toBeDefined();
    expect(live!.decisionIntervalMs).toBe(150);
    expect(live!.budget).toEqual({
      seatCount: 2,
      perSeatLimit: 200,
      totalLimit: 400,
    });
    expect(formatLiveBudget(live!.budget)).toBe(
      'Live request budget: 2 live seats × 200 = 400 max requests (MATCH_LIVE_LIMIT=200 per seat).',
    );

    const links = formatSeatJoinLinks({
      hostLink: 'http://192.168.1.42:5486/lobby-live.html?port=6000&room=0123456789abcdef#host=abc',
      inviteLink: 'http://192.168.1.42:5486/lobby-live.html?port=6000&room=0123456789abcdef#invite=def',
    });
    expect(links).toEqual([
      'Seat 1 (Host/Ysgramor): http://192.168.1.42:5486/lobby-live.html?port=6000&room=0123456789abcdef#host=abc',
      'Seat 2 (Ally/Artemis): http://192.168.1.42:5486/lobby-live.html?port=6000&room=0123456789abcdef#invite=def',
    ]);

    // Verify decisionIntervalMs is honored in startPrivateLobbyHost's live decision loop
    let decisions = 0;
    const host = await startPrivateLobbyHost({
      rules: { availableCivs: [FALLBACK_RULES.civilization.key], enabledModels: [...live!.enabledModels] },
      allowedOrigins: ['http://127.0.0.1:5486'],
      seats: 3,
      speed: 10,
      decisionIntervalMs: live!.decisionIntervalMs,
      models: {
        3: {
          ref: live!.enabledModels[0],
          inFlight: 1,
          perMinute: 4,
          createStrategy: () => ({
            decide: () => { decisions++; return []; },
          }),
        },
      },
    });
    hosts.push(host);

    const connectSeat = (hello: Record<string, unknown>) => new Promise<{ ws: WebSocket; seat: number; waitFor: (type: LiveServerMessage['type']) => Promise<LiveServerMessage> }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${host.port}${LOBBY_LIVE_PATH}`, { origin: 'http://127.0.0.1:5486' });
      const seen: LiveServerMessage[] = [];
      const waiters: Array<{ type: LiveServerMessage['type']; fn: (m: LiveServerMessage) => void }> = [];
      ws.on('open', () => ws.send(JSON.stringify(hello)));
      ws.on('message', bytes => {
        const msg = JSON.parse(bytes.toString()) as LiveServerMessage;
        seen.push(msg);
        for (let i = waiters.length - 1; i >= 0; i--) {
          if (waiters[i].type === msg.type) { waiters.splice(i, 1)[0].fn(msg); }
        }
        if (msg.type === 'welcome') {
          resolve({
            ws,
            seat: msg.seat,
            waitFor: type => {
              const existing = seen.find(m => m.type === type);
              if (existing) return Promise.resolve(existing);
              return new Promise(res => waiters.push({ type, fn: res }));
            },
          });
        }
      });
      ws.on('error', reject);
    });

    const hostConn = await connectSeat({ type: 'hello', room: host.roomId, as: 'host', token: host.hostToken });
    const guestConn = await connectSeat({ type: 'hello', room: host.roomId, as: 'guest', invite: host.inviteToken });
    hostConn.ws.send(JSON.stringify({ type: 'lobby', action: { type: 'ready', seat: hostConn.seat, value: true } }));
    guestConn.ws.send(JSON.stringify({ type: 'lobby', action: { type: 'ready', seat: guestConn.seat, value: true } }));
    await new Promise(r => setTimeout(r, 80));
    hostConn.ws.send(JSON.stringify({ type: 'lobby', action: { type: 'start' } }));
    await hostConn.waitFor('launched');
    await new Promise(r => setTimeout(r, 500));
    hostConn.ws.close();
    guestConn.ws.close();
    expect(decisions).toBeGreaterThanOrEqual(2);
  });
});
