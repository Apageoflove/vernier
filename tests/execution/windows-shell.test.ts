/** Check the interpreter handoff’s command, cancellation and credential exclusion boundaries. */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWindowsShellBackend } from '../../src/execution/windows-shell.ts';
import { isWindows, tmpRoot } from '../helpers/platform.ts';

test('opaque interpreter gets read-only project files and fresh scratch with no forwarded environment', { skip: !isWindows }, async t => {
  const root = mkdtempSync(join(tmpRoot, 'interpreter-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const runtimeRoot = join(root, 'runtime');
  mkdirSync(join(project, '.ssh'), { recursive: true });
  mkdirSync(runtimeRoot);
  writeFileSync(join(project, '.env.local'), 'fake fixture');
  writeFileSync(join(project, 'example.ts'), 'export {}');
  const signal = new AbortController().signal;
  const chunks: string[] = [];
  const run = createWindowsShellBackend({ runtimeRoot, executor: 'fixture-only', run: async spec => {
    assert.equal(spec.cwd, project);
    assert.ok(spec.scratch.startsWith(runtimeRoot));
    assert.deepEqual(spec.deniedReadRoots?.map(path => path.slice(project.length + 1)).sort(), ['.env.local', '.ssh']);
    assert.equal(spec.signal, signal);
    assert.equal(spec.timeoutMs, 15_000);
    assert.match(spec.argv.at(-1) ?? '', /Write-Output ok/);
    assert.equal('env' in spec, false);
    spec.onData?.(Buffer.from('ok'));
    return { exitCode: 0, stdout: 'ok', stderr: '' };
  } });
  const result = await run.exec('Write-Output ok', project, {
    signal, timeout: 15, shell: 'powershell', env: { EXAMPLE_API_KEY: 'fixture-must-not-forward' },
    onData: chunk => chunks.push(chunk.toString()),
  });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(chunks, ['ok']);
});
