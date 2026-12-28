// Re-runs the 12 tests of tests/chat/shell-lex.test.ts against the Rust binding, with the
// assertions left exactly as written.
//
//   node --disable-warning=ExperimentalWarning --test rust/tools/port-shell-lex-tests.mjs
//
// How: the original test file is read at run time, its single import of '../../src/chat/shell-lex.ts'
// is redirected to a shim module that re-exports the binding, the TypeScript types are removed with
// node:module stripTypeScriptTypes (the same type stripping Node applies to .ts files), and the
// result is imported from a data: URL. Nothing in the test body is copied or edited, so the
// port cannot drift from the original. The rewrite is checked to have replaced exactly one specifier,
// and the binding is checked to be the module actually under test.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const bindingPath = fileURLToPath(new URL('../target/vernier_node.node', import.meta.url));
const binding = require(bindingPath);

const testUrl = new URL('../../tests/chat/shell-lex.test.ts', import.meta.url);
const original = readFileSync(testUrl, 'utf8');
const specifier = "'../../src/chat/shell-lex.ts'";
assert.equal(original.split(specifier).length - 1, 1, 'expected exactly one import of the TS module');
assert.equal((original.match(/from '/g) ?? []).length, 3, 'unexpected imports in the original test file');

globalThis.__vernierShellLexBinding = binding;
const shim = [
  'const b = globalThis.__vernierShellLexBinding;',
  'export const splitShellSegmentsConservative = b.splitShellSegmentsConservative;',
  'export const tokenizeShellSegmentConservative = b.tokenizeShellSegmentConservative;',
  'export const dialectOfTool = b.dialectOfTool;',
  'export const lexShell = b.lexShell;',
].join('\n');
const shimUrl = `data:text/javascript;base64,${Buffer.from(shim).toString('base64')}`;

const shimModule = await import(shimUrl);
for (const name of ['splitShellSegmentsConservative', 'tokenizeShellSegmentConservative', 'dialectOfTool', 'lexShell']) {
  assert.equal(typeof binding[name], 'function', `binding lacks ${name}`);
  assert.equal(shimModule[name], binding[name], `${name} is not the native binding`);
}

const ported = stripTypeScriptTypes(original.replace(specifier, JSON.stringify(shimUrl)), { mode: 'strip' });
await import(`data:text/javascript;base64,${Buffer.from(ported).toString('base64')}`);
