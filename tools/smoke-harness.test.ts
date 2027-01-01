import { describe, expect, it, vi } from 'vitest';
import { withSmokeSession } from './smoke-harness.mjs';

/** Injectable fakes: a server, browser and page that record cleanup order. */
function makeSession() {
  const order: string[] = [];
  const server = {
    httpServer: { address: () => ({ port: 45678 }) },
    close: vi.fn(async () => { order.push('server.close'); }),
  };
  const page = {
    setViewport: vi.fn(async () => {}),
    on: vi.fn(),
    goto: vi.fn(async () => { order.push('page.goto'); }),
    waitForFunction: vi.fn(async () => { order.push('page.waitForFunction'); }),
    evaluate: vi.fn(async (_fn: unknown, arg: unknown) => ({ echo: arg })),
    evaluateOnNewDocument: vi.fn(async () => { order.push('page.init'); }),
  };
  const browser = {
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => { order.push('browser.close'); }),
  };
  const errors: string[] = [];
  const deps = {
    startServer: vi.fn(async () => server),
    launchBrowser: vi.fn(async () => browser),
    newPage: vi.fn(async () => ({ page, errors })),
  };
  return { order, server, page, browser, errors, deps };
}

describe('withSmokeSession', () => {
  it('passes the standard session to the body, returns its result, then closes the browser before the server', async () => {
    const { order, server, browser, page, errors, deps } = makeSession();
    const result = await withSmokeSession(
      { path: '/?solo=1&menu=0', initScript: 'globalThis.__name = f => f', deps },
      async session => {
        expect(session.server).toBe(server);
        expect(session.browser).toBe(browser);
        expect(session.page).toBe(page);
        expect(session.errors).toBe(errors);
        expect(session.baseUrl).toBe('http://127.0.0.1:45678');
        expect(await session.debug({ type: 'sim' })).toEqual({ echo: { type: 'sim' } });
        return 'done';
      },
    );
    expect(result).toBe('done');
    expect(page.goto).toHaveBeenCalledWith('http://127.0.0.1:45678/?solo=1&menu=0', expect.objectContaining({ waitUntil: 'domcontentloaded' }));
    expect(page.evaluateOnNewDocument).toHaveBeenCalledWith('globalThis.__name = f => f');
    expect(order).toEqual(['page.init', 'page.goto', 'page.waitForFunction', 'browser.close', 'server.close']);
  });

  it('still closes the browser and server when the body throws, and propagates the error', async () => {
    const { order, server, browser, deps } = makeSession();
    const failure = new Error('smoke assertion failed');
    await expect(withSmokeSession({ deps }, async () => { throw failure; })).rejects.toBe(failure);
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['page.goto', 'page.waitForFunction', 'browser.close', 'server.close']);
  });

  it('still closes the server when closing the browser itself throws, and surfaces the cleanup failure', async () => {
    const { order, server, browser, deps } = makeSession();
    browser.close.mockRejectedValueOnce(new Error('Browser has been closed'));
    await expect(withSmokeSession({ deps }, async () => 'ok')).rejects.toThrow('Browser has been closed');
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['page.goto', 'page.waitForFunction', 'server.close']);
  });

  it('rethrows the body error even when cleanup also fails', async () => {
    const { server, browser, deps } = makeSession();
    const failure = new Error('smoke assertion failed');
    browser.close.mockRejectedValueOnce(new Error('Browser has been closed'));
    await expect(withSmokeSession({ deps }, async () => { throw failure; })).rejects.toBe(failure);
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
  });

  it('aggregates independent browser and server cleanup failures', async () => {
    const { server, browser, deps } = makeSession();
    browser.close.mockRejectedValueOnce(new Error('browser leak'));
    server.close.mockRejectedValueOnce(new Error('server leak'));
    await expect(withSmokeSession({ deps }, async () => 'ok'))
      .rejects.toThrow('smoke session cleanup failed');
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(server.close).toHaveBeenCalledTimes(1);
  });

  it('skips navigation when navigate is false and readiness when ready is null', async () => {
    const { order, page, deps } = makeSession();
    await withSmokeSession({ navigate: false, ready: null, deps }, async () => undefined);
    expect(page.goto).not.toHaveBeenCalled();
    expect(page.waitForFunction).not.toHaveBeenCalled();
    expect(order).toEqual(['browser.close', 'server.close']);
  });

  it('wires until to the sim-expression poller with the 30 s default timeout', async () => {
    const { page, deps } = makeSession();
    await withSmokeSession({ ready: null, deps }, async session => {
      await session.until('s.tick > 3');
    });
    expect(page.waitForFunction).toHaveBeenCalledWith(
      expect.stringContaining('s.tick > 3'),
      expect.objectContaining({ timeout: 30_000, polling: 100 }),
    );
  });
});
