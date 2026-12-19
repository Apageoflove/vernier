/** Exercise the remote working-directory boundary without a network or shell. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSshSandboxBackend } from '../../src/execution/ssh-sandbox.ts';

/** Record exactly what the SSH transport would receive for the working directory. */
function fixture(remoteWorkdir: string) {
  const commands: string[] = [];
  const backend = createSshSandboxBackend({ remoteWorkdir, transport: {
    id: 'ssh:fixture',
    async exec(command) {
      commands.push(command);
      return { exitCode: 0 };
    },
    async kill() {},
    async attachJob() { return { alive: false }; },
  } });
  return { backend, commands };
}

test('remote working directories with whitespace and apostrophes are conveyed as a single path', async () => {
  const { backend, commands } = fixture('/srv/test work');
  await backend.exec('pwd', "Ben's folder", { onData() {} });
  assert.deepEqual(commands, [`cd '/srv/test work/Ben'"'"'s folder' && pwd`]);
});

test('a control character in the supplied or configured path never reaches the transport', async () => {
  for (const [root, cwd] of [['/srv/work', 'new\nline'], ['/srv/\0work', 'file']]) {
    const { backend, commands } = fixture(root!);
    await assert.rejects(backend.exec('pwd', cwd!, { onData() {} }), /工作目录.*控制字符/);
    assert.deepEqual(commands, []);
  }
});

test('a cancelled invocation cannot launch a remote job', async () => {
  const { backend, commands } = fixture('/srv/work');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(backend.exec('pwd', '.', { onData() {}, signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(commands, []);
});
