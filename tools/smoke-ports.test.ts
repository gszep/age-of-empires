import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { freePort, portOf, root, startServer } from './smoke-harness.mjs';

const FORBIDDEN_PORTS = new Set([5173, 5174, 5428, 5439, 5442, 5443]);

describe('browser smoke private port allocation (#358)', () => {
  it('allocates distinct free OS ports and never falls back to Vite default 5173', async () => {
    const [p1, p2] = await Promise.all([freePort(), freePort()]);
    expect(p1).toBeGreaterThan(1024);
    expect(p2).toBeGreaterThan(1024);
    expect(FORBIDDEN_PORTS.has(p1)).toBe(false);
    expect(FORBIDDEN_PORTS.has(p2)).toBe(false);

    const [s1, s2] = await Promise.all([
      startServer({ port: 0, publicDir: false }),
      startServer({ port: 0, publicDir: false }),
    ]);
    try {
      const actual1 = portOf(s1);
      const actual2 = portOf(s2);
      expect(actual1).toBeGreaterThan(1024);
      expect(actual2).toBeGreaterThan(1024);
      expect(actual1).not.toBe(actual2);
      expect(FORBIDDEN_PORTS.has(actual1)).toBe(false);
      expect(FORBIDDEN_PORTS.has(actual2)).toBe(false);
    } finally {
      await Promise.all([s1.close(), s2.close()]);
    }
  }, 30_000);

  it('has zero duplicate hardcoded private ports across tools/ smoke scripts', () => {
    const toolsDir = join(root, 'tools');
    const files = readdirSync(toolsDir).filter(f => /\.(mjs|mts)$/.test(f) && !f.endsWith('.test.ts'));
    const byPort = new Map<number, string[]>();
    for (const file of files) {
      const text = readFileSync(join(toolsDir, file), 'utf8');
      const ports = new Set(
        [...text.matchAll(/(?:port\s*[:=]\s*|127\.0\.0\.1:|civilizationBrowser\([^,]+,\s*)(\d{4,5})/g)]
          .map(match => Number(match[1])),
      );
      for (const port of ports) {
        if (!byPort.has(port)) byPort.set(port, []);
        byPort.get(port)!.push(file);
      }
    }
    const duplicates = [...byPort.entries()]
      .filter(([, owners]) => owners.length > 1)
      .map(([port, owners]) => `${port}: ${owners.sort().join(', ')}`);
    expect(duplicates).toEqual([]);
  });
});
