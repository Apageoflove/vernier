import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContextTools, patchAssistantSettings } from '../../src/chat/assistant-context.ts';
import { defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('same-name projects keep opposing decisions scoped across assistant tools', async (t) => {
  const root = mkdtempSync(join(tmpRoot, 'n05-'));
  const store = openChatStore(join(root, 'runtime'));
  t.after(() => { store.db.close(); rmSync(root, { recursive: true, force: true }); });
  const settings = defaultSettings();
  const a = join(root, 'Design', 'api');
  const b = join(root, process.platform === 'win32' ? 'Review' : 'design', 'api');
  const hidden = join(root, 'Private', 'api');
  settings.assistant = patchAssistantSettings(undefined, { codingAccess: 'full', excludedProjects: [hidden] });
  for (const [id, project, title] of [['enable', a, 'Cache decision ENABLE'], ['disable', b, 'Cache decision DISABLE'], ['hidden', hidden, 'Cache decision SECRET']] as const) {
    mkdirSync(project, { recursive: true });
    const at = new Date().toISOString();
    store.saveConversation({ id, project, title, modelId: null, mode: 'chat', permission: 'auto-edit', thinking: 'medium', pinned: false,
      archived: false, origin: 'user', createdAt: at, updatedAt: at, lastStatus: 'idle', unread: false });
    store.saveTurn({ id: `${id}-turn`, conversationId: id, userText: 'Cache decision?', attachments: [], modelId: 'fixture', status: 'done',
      blocks: [{ kind: 'text', id: 'answer', text: title }], usage: null, startedAt: at, endedAt: at, undone: false });
  }
  const tools = createContextTools({ store, settings: () => settings, git: 'git' });
  async function call(name: string, params: Record<string, string>) {
    const tool = tools.find((tool) => tool.name === name)!;
    const result = await (tool.execute as Function)('test', params);
    assert.ok(!JSON.stringify(result).includes('Private'));
    const text = result.content[0].text as string;
    assert.doesNotMatch(text, /SECRET/);
    return { text, details: result.details, error: !!result.isError };
  }
  for (const name of ['coding_history_search', 'project_status', 'open_in_coding']) {
    const result = await call(name, { query: 'Cache', prompt: 'Continue', project: 'api' });
    assert.ok(result.error);
    assert.ok(result.text.includes(a));
    assert.ok(result.text.includes(b));
    assert.match(result.text, /选择完整路径/);
    assert.equal(result.details.handoff, undefined);
    assert.doesNotMatch(result.text, /ENABLE|DISABLE/);
    const denied = await call(name, { query: 'Cache', prompt: 'Continue', project: hidden });
    if (!denied.error) assert.equal(denied.details.count, 0);
  }
  for (const query of ['', 'Cache']) {
    const global = await call('coding_history_search', { query });
    assert.equal(global.details.count, 2);
    for (const [project, id, decision] of [[a, 'enable', 'ENABLE'], [b, 'disable', 'DISABLE']] as const) {
      const line = global.text.split('\n').find((line) => line.includes(`id ${id}`));
      assert.ok(line);
      assert.ok(line?.includes(project));
      assert.ok(line.includes(decision));
      const scoped = await call('coding_history_search', { project, query });
      assert.equal(scoped.details.count, 1);
      assert.ok(scoped.text.includes(`id ${id}`));
      const detail = await call('coding_conversation_get', { conversationId: id });
      assert.ok(detail.text.includes(`回答：Cache decision ${decision}`));
    }
    t.diagnostic(global.text);
  }
  for (const project of [a, b]) {
    assert.ok((await call('project_status', { project })).text.includes(project));
    assert.equal((await call('open_in_coding', { project, prompt: 'Continue' })).details.handoff.project, project);
  }
  if (process.platform !== 'win32') {
    const wrongCase = join(root, 'DESIGN', 'api');
    assert.equal((await call('coding_history_search', { project: wrongCase })).details.count, 0);
    assert.ok((await call('project_status', { project: wrongCase })).error);
  }
});
