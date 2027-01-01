import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..');

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = resolve(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walkTs(full, out);
    else if (extname(entry) === '.ts' || extname(entry) === '.mts') out.push(full);
  }
  return out;
}

/** Collect every relative static import targeting `tools/*.ts` from the typechecked graph. */
function collectToolImports(): string[] {
  const files = [resolve(root, 'vite.config.ts'), ...walkTs(resolve(root, 'src'))];
  const found = new Set<string>();
  const pattern = /\b(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/g;
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(pattern)) {
      const spec = match[1]!;
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      const rel = relative(root, target).replace(/\\/g, '/');
      if (rel.startsWith('tools/')) {
        found.add(rel.endsWith('.ts') || rel.endsWith('.mts') ? rel : `${rel}.ts`);
      }
    }
  }
  return [...found].sort();
}

describe('public Dockerfile build context', () => {
  it('copies every tools/ module imported by vite.config.ts and the typechecked src/ graph', () => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    const copied = new Set<string>();
    for (const line of dockerfile.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('COPY ')) continue;
      for (const token of trimmed.split(/\s+/).slice(1, -1)) {
        if (token.startsWith('tools/')) copied.add(token);
      }
    }
    const imported = collectToolImports();
    expect(imported.length).toBeGreaterThan(0);
    for (const path of imported) {
      expect(copied.has(path), `Dockerfile must COPY ${path} so public Cloud Build succeeds`).toBe(true);
    }
  });

  it('never copies public/ or owned imported assets into the public container image', () => {
    const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
    expect(dockerfile).not.toMatch(/^\s*COPY\b.*\bpublic\b/m);
    expect(dockerfile).toMatch(/^\s*ENV\s+OPEN_CONTENT_ONLY=1\b/m);
  });
});
