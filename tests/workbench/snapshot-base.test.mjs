// Check runtime selection and pinned manifest validation without touching a desktop snapshot.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {runtimeMembers} from '../../scripts/snapshot-base.mjs';

const harness = 'resources/backend/harness';
const vector = harness + '/knowledge-vector-runtime';
const agent = 'resources/backend/pi-agent';

/** Build a manifest entry with the byte count and SHA-256 of its in-memory content. */
function member(name) {
  const bytes = Buffer.from(name);
  return {name, size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex')};
}

// Interleave rebuilt files with runtime members so regrouping or sorting changes the result.
const files = [
  agent + '/lib/start.js',
  'resources/app.asar',
  vector + '/types/index.d.ts',
  harness + '/src/chat/engine.ts',
  'trutina.exe',
  harness + '/workbench/index.html',
  vector + '/bin/runtime.node',
  harness + '/package.json',
].map(member);
const kept = [files[0], files[2], files[4], files[6]];

test('runtimeMembers preserves manifest order and fields while excluding rebuilt application files', () => {
  const input = structuredClone(files);
  assert.deepEqual(runtimeMembers(input), kept);
  assert.deepEqual(input, files);
});

test('only lowercase declaration suffixes on pi-agent files are stripped', () => {
  const retained = [
    'src/main.ts', 'src/main.mts', 'src/main.cts', 'LICENSE',
    'lib/index.d.ts.js', 'types.d.ts/index.js', '.d.ts/child.ts',
    'lib/mixed.D.TS', 'lib/extra.d.MTS', 'lib/other.D.cts',
  ].map(name => member(agent + '/' + name));
  const declarations = ['index.d.ts', 'lib/module.d.mts', 'lib/common.d.cts']
    .map(name => member(agent + '/' + name));
  const input = structuredClone([...files, ...declarations, ...retained]);
  assert.deepEqual(runtimeMembers(input), [...kept, ...retained]);
});

test('case conflicts still fail when only one spelling would be filtered out', () => {
  const declaration = member(agent + '/lib/module.d.mts');
  const alias = member(agent + '/lib/module.d.MTS');
  assert.throws(() => runtimeMembers([...files, declaration, alias]));
});

for (const name of [
  '../trutina.exe', agent + '/lib/../outside.js', '/resources/app.asar',
  'E:/outside.js', 'E:\\outside.js', '\\\\server\\share\\outside.js',
]) {
  test('rejects unsafe manifest path ' + name, () => {
    assert.throws(() => runtimeMembers([...files, member(name)]));
  });
}

for (const name of [agent + '/lib/start.js', agent + '/lib/Start.js', 'resources/app.asar']) {
  test('rejects duplicate or case-conflicting paths before filtering: ' + name, () => {
    assert.throws(() => runtimeMembers([...files, member(name)]));
  });
}

for (const [reason, invalid] of [
  ['short SHA-256', {...member(agent + '/lib/extra.js'), hash: 'a'.repeat(63)}],
  ['non-hex SHA-256', {...member(vector + '/model.bin'), hash: 'g'.repeat(64)}],
  ['negative size', {...member(agent + '/LICENSE'), size: -1}],
  ['invalid hash on a rebuilt file', {...member(harness + '/src/other.ts'), hash: ''}],
]) {
  test('rejects ' + reason, () => {
    assert.throws(() => runtimeMembers([...files, invalid]));
  });
}
