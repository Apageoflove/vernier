import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import vm from 'node:vm';

const workbench = new URL('../../workbench/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, workbench), 'utf8');
const scripts = readdirSync(workbench).filter((name) => name.endsWith('.js'));

test('every workbench script parses (compile only, nothing is executed)', () => {
  for (const name of scripts) assert.doesNotThrow(() => new vm.Script(read(name), { filename: name }), name);
});

// Pages that load root-level scripts. classic/ uses ../<name> and m/ uses /m/<name>, so a leading-slash match covers both.
const entries = ['index.html', 'classic/index.html', 'm/index.html'].map(read);
// Root-level scripts intentionally not loaded by any page (data/modules consumed differently) belong here.
const nonEntry: string[] = [];

test('every workbench script is reachable from a page or explicitly exempt', () => {
  const orphan = scripts.filter((name) => !nonEntry.includes(name) && !entries.some((html) => html.includes(`/${name}`)));
  assert.deepEqual(orphan, []);
});
