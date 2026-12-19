/**
 * Phase E / E2: naming hygiene. Two unrelated modules were both called `ledger.ts`:
 *   src/chat/ledger.ts   — the operator's requirements (open / in_progress / done / blocked / dropped-by-user)
 *   src/phase2/ledger.ts — usage and cost
 *
 * Both are regularly mistaken for the regression ledger (docs/distillation-crosswalk.md R-090), so the plan
 * asks for the two files to be named for what they hold. This test pins the rename so it cannot silently
 * regress: the new names exist, the old names are gone, and nothing imports the old paths.
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';

const root = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const at = (...parts: string[]) => join(root, ...parts);

/** Every .ts / .mjs file under src, tests and scripts. */
function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(?:ts|mjs)$/.test(name)) out.push(path);
    }
  };
  for (const dir of ['src', 'tests', 'scripts']) if (existsSync(at(dir))) walk(at(dir));
  return out;
}

test('E2-01 the two ledgers are named for what they hold', () => {
  assert.ok(existsSync(at('src/chat/requirements-ledger.ts')), 'src/chat/requirements-ledger.ts exists');
  assert.ok(existsSync(at('src/phase2/usage-ledger.ts')), 'src/phase2/usage-ledger.ts exists');
  assert.ok(!existsSync(at('src/chat/ledger.ts')), 'src/chat/ledger.ts is gone');
  assert.ok(!existsSync(at('src/phase2/ledger.ts')), 'src/phase2/ledger.ts is gone');
});

test('E2-02 nothing imports the old paths', () => {
  const offenders: string[] = [];
  for (const file of sources()) {
    // Only real import / dynamic-import statements; comments and string fixtures are not imports.
    const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)) {
      if (/(?:^|\/)ledger\.ts$/.test(m[1]!)) offenders.push(`${relative(root, file)} -> ${m[1]}`);
    }
  }
  assert.deepEqual(offenders, [], 'no source imports a bare ledger.ts');
});

test('E2-05 no fixture still names a ledger path that does not exist', () => {
  // tests/phase2/context.test.ts feeds `importantPaths` to the context builder. A fixture naming a file that
  // was renamed is a lie about the tree, even though nothing imports it.
  const context = readFileSync(at('tests/phase2/context.test.ts'), 'utf8');
  assert.ok(!/src\/phase2\/ledger\.ts/.test(context), 'the context fixture uses the new usage-ledger path');
});

test('E2-03 the moved modules still export what they exported', async () => {
  const requirements = await import('../../src/chat/requirements-ledger.ts');
  for (const name of ['requirementLedger', 'openRequirements', 'visibleRequirements', 'requirementPrompt', 'splitRequirements']) {
    assert.ok(name in requirements, `requirements-ledger exports ${name}`);
  }
  const usage = await import('../../src/phase2/usage-ledger.ts');
  for (const name of ['estimateCost', 'UsageLedger']) assert.ok(name in usage, `usage-ledger exports ${name}`);
});

test('E2-04 the guide points at the new names', () => {
  const guide = readFileSync(at('docs/trutina-current-guide.md'), 'utf8');
  assert.match(guide, /src\/chat\/requirements-ledger\.ts/, 'the guide names the requirements ledger');
  assert.match(guide, /src\/phase2\/usage-ledger\.ts/, 'the guide names the usage ledger');
  // The historical crosswalk keeps its original text by policy; only the guide is updated.
  assert.ok(!/^\| `src\/chat\/ledger\.ts`/mu.test(guide), 'the guide no longer lists the old chat path');
});
