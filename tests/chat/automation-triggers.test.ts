import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createLocalTriggers } from '../../src/chat/automation-triggers.ts';
import { matchRules, type Rule, type InputEvent } from '../../src/automation/rules.ts';
import { projectStore } from '../../src/chat/projects.ts';
import { openChatStore } from '../../src/chat/store.ts';
import { findGit, gitDirectoryArgs } from '../../src/platform.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('daily local triggers publish once per slot and match their registered project', async t => {
  const dir = mkdtempSync(join(tmpRoot, 'local-triggers-'));
  const runtime = join(dir, 'runtime');
  const projectPath = join(dir, 'project');
  const anotherPath = join(dir, 'another');
  mkdirSync(projectPath);
  mkdirSync(anotherPath);
  const store = openChatStore(runtime);
  const projects = projectStore(store.db);
  const project = projects.insert({ path: projectPath });
  const another = projects.insert({ path: anotherPath });
  const expression = '0 8 * * *';
  const rule: Rule = { id: 'fixture', version: 1, enabled: true, hash: '',
    trigger: { source: 'cron', type: 'scheduled', equals: { expression } },
    target: { project: project.id, role: 'operator', tier: 'T1', prompt: 'Record check' },
    coalesceSeconds: 0, approvalActions: [], hopLimit: 0 };
  const events: InputEvent[] = [];
  let now = Date.UTC(2026, 11, 4, 0, 0, 15);
  const options = { runtime, store, rules: () => [rule], protectedRoots: () => [], emit: (event: InputEvent) => events.push(event), clock: () => now };
  const first = createLocalTriggers(options);
  const restarted = createLocalTriggers(options);
  t.after(() => { first.close(); restarted.close(); store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  await first.poll();
  await first.poll();
  first.close();
  await restarted.poll();
  assert.equal(events.length, 1);
  assert.equal(events[0]?.occurredAt, Date.UTC(2026, 11, 4));
  assert.deepEqual(matchRules([rule, { ...rule, target: { ...rule.target, project: another.id } }], events[0]!).map(match => match.filter), [null, 'condition-mismatch']);
  now += 86_400_000;
  await restarted.poll();
  assert.equal(events.length, 2);
  assert.notEqual(events[0]?.id, events[1]?.id);
});

test('registered Git and folder slots emit local events for new commits and file changes', { skip: !findGit() }, async t => {
  const dir = mkdtempSync(join(tmpRoot, 'local-trigger-sources-'));
  const runtime = join(dir, 'runtime');
  const projectPath = join(dir, 'project');
  mkdirSync(projectPath);
  const git = (args: string[], input?: string) => execFileSync(findGit()!, [...gitDirectoryArgs(projectPath), ...args],
    { cwd: projectPath, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8', input, windowsHide: true }).trim();
  git(['init', '--initial-branch=main']);
  const commit = (message: string, parent?: string) => git(['fast-import', '--quiet'],
    `commit refs/heads/main
committer Fixture <fixture@example.invalid> 1000000000 +0000
data ${message.length}
${message}
${parent ? `from ${parent}
` : ''}
done
`);
  commit('initial');
  const before = git(['rev-parse', 'HEAD']);
  const store = openChatStore(runtime);
  const project = projectStore(store.db).insert({ path: projectPath });
  const rules: Rule[] = ([['git', 'commit'], ['folder', 'changed']] as const).map(([source, type]) => ({
    id: `fixture-${source}`, version: 1, enabled: true, hash: '', trigger: { source, type, equals: {} },
    target: { project: project.id, role: 'operator', tier: 'T1', prompt: 'Record change' },
    coalesceSeconds: 0, approvalActions: [], hopLimit: 0,
  }));
  const emitted: InputEvent[] = [];
  let now = Date.now();
  const triggers = createLocalTriggers({ runtime, store, rules: () => rules, protectedRoots: () => [],
    emit: event => { emitted.push(event); }, clock: () => now });
  t.after(() => { triggers.close(); store.db.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 4 }); });
  await triggers.poll();
  assert.deepEqual<InputEvent[]>(emitted, [], 'initial HEAD only seeds the cursor');
  commit('next', before);
  const after = git(['rev-parse', 'HEAD']);
  writeFileSync(join(projectPath, 'change.txt'), 'fixture');
  for (let attempt = 0; attempt < 25 && emitted.length < 2; attempt++) {
    await delay(40);
    now += 1001;
    await triggers.poll();
  }
  await triggers.poll();
  const gitEvents = emitted.filter(event => event.source === 'git');
  const folderEvents = emitted.filter(event => event.source === 'folder');
  assert.equal(gitEvents.length, 1);
  assert.equal(gitEvents[0]!.attributes.commit, after);
  assert.equal(gitEvents[0]!.attributes.previous, before);
  assert.equal(folderEvents.length, 1);
  assert.ok(Number(folderEvents[0]!.attributes.changes) >= 1);
  for (const event of emitted) assert.equal(event.attributes.projectId, project.id);
});
