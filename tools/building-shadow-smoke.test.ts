import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { shadowFixture } from './building-shadow-smoke.mjs';
import { root } from './smoke-harness.mjs';

it('binds the private shadow staging hook in the actual browser entry', () => {
  const entry = join(root, 'src/main.ts');
  const source = readFileSync(entry, 'utf8');
  const staged = shadowFixture.transform(source, entry);
  expect(staged?.slice(source.length)).toContain('globalThis.stageShadows');

  // Vite appends the hook after the normal typecheck. Check its local names
  // without loading the game graph, DOM, owned content or a browser.
  const options = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext,
    noResolve: true, types: [], lib: ['lib.es5.d.ts'] };
  const host = ts.createCompilerHost(options);
  const read = host.readFile;
  host.readFile = path => path === entry ? staged : read(path);
  const program = ts.createProgram([entry], options, host);
  const file = program.getSourceFile(entry)!;
  expect(file.text).toBe(staged);
  const errors = [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)]
    .filter(d => d.start !== undefined && d.start >= source.length);
  expect(errors.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual([]);
});
