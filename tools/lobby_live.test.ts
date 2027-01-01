import { describe, expect, it } from 'vitest';
import { DEFAULT_HOST, DEFAULT_PORT, FIXTURE_REFS, idleFixtures, parseLauncherArgs } from './lobby_live.mts';

describe('private lobby launcher flags (#380)', () => {
  it('keeps the all-human five-seat loopback default', () => {
    expect(parseLauncherArgs([])).toEqual({
      fixture: false, port: DEFAULT_PORT, seats: 5, host: DEFAULT_HOST, allowWildcard: false,
    });
  });

  it('sizes the room for 2v1, 2v2 and 2v3 and fixtures follow the seat count', () => {
    for (const seats of [3, 4, 5]) {
      const parsed = parseLauncherArgs(['--fixture', '--seats', String(seats), '--port', '5601']);
      expect(parsed).toEqual({ fixture: true, port: 5601, seats, host: DEFAULT_HOST, allowWildcard: false });
      expect(Object.keys(idleFixtures(seats)).map(Number)).toEqual([3, 4, 5].slice(0, seats - 2));
    }
    expect(FIXTURE_REFS).toHaveLength(3);
  });

  it('carries only the flags into the live admission env; authorization is never implied', () => {
    const parsed = parseLauncherArgs(['--seats', '3', '--live-model', 'openai/gpt-6-astra', '--live-limit', '200'],
      { MATCH_LIVE_AUTHORIZE: '1', HOME: '/home/x' });
    expect(parsed).toMatchObject({ seats: 3, fixture: false });
    expect('liveEnv' in parsed && parsed.liveEnv).toMatchObject({
      MATCH_LIVE_MODEL: 'openai/gpt-6-astra', MATCH_LIVE_LIMIT: '200', MATCH_LIVE_AUTHORIZE: '1',
    });
    const unauthorized = parseLauncherArgs(['--live-model', 'openai/x', '--live-limit', '5'], {});
    expect('liveEnv' in unauthorized && unauthorized.liveEnv?.MATCH_LIVE_AUTHORIZE).toBeUndefined();
  });

  it.each([
    [['--seats', '2']], [['--seats', '6']], [['--seats']], [['--port', 'x']], [['--live-limit', '5']],
    [['--fixture', '--live-model', 'openai/x']], [['--live-model']], [['--live-model', '--seats', '3']], [['--bogus']],
  ])('refuses %j with usage and exit code 2', args => {
    const parsed = parseLauncherArgs(args);
    expect('error' in parsed && parsed.help).toBe(false);
  });

  it('treats --help as a clean exit', () => {
    const parsed = parseLauncherArgs(['--help']);
    expect('error' in parsed && parsed.help).toBe(true);
  });

  it('supports opt-in LAN --host / --public-host and refuses wildcard binds without explicit opt-in', () => {
    expect(parseLauncherArgs(['--host', '192.168.1.42', '--seats', '3'])).toEqual({
      fixture: false, port: DEFAULT_PORT, seats: 3, host: '192.168.1.42', allowWildcard: false,
    });
    expect(parseLauncherArgs(['--host', '0.0.0.0', '--allow-wildcard', '--public-host', '192.168.1.42'])).toEqual({
      fixture: false, port: DEFAULT_PORT, seats: 5, host: '0.0.0.0', publicHost: '192.168.1.42', allowWildcard: true,
    });
    expect('error' in parseLauncherArgs(['--host', '0.0.0.0'])).toBe(true);
    expect('error' in parseLauncherArgs(['--host', '0.0.0.0', '--allow-wildcard'])).toBe(true);
    expect('error' in parseLauncherArgs(['--host', '0.0.0.0', '--public-host', '192.168.1.42'])).toBe(true);
    expect('error' in parseLauncherArgs(['--host', '192.168.1.42', '--public-host', '0.0.0.0'])).toBe(true);
  });
});
