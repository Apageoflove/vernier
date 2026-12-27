import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { wrapToolDefinition } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/tool-definition-wrapper.js';
import { createSkillManageTool, createSkillViewTool, findSkill, listSkills } from '../../src/chat/skills.ts';
import { activatedSections, indexView, reviewSelection, routeSkills } from '../../src/chat/skill-router.ts';
import { skillSettings } from '../../src/chat/skill-settings.ts';
import { openChatStore } from '../../src/chat/store.ts';
import type { ToolDefinition } from '../../src/chat/types.ts';
import { tmpRoot } from '../helpers/platform.ts';

const names = ['adas-badcase-triage', 'adas-drive-log-diff', 'adas-excel-stats', 'apple-hig-ui', 'benchmark-iteration', 'evidence-audit', 'expert-clarify-verify', 'expert-delegation-evidence', 'expert-video-preflight', 'google-material-ui', 'humanizer-zh', 'paper-research', 'project-handoff'];
const video = 'expert-video-preflight';
const manifest = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\nBody.\n`;

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpRoot, 'bundled-skills-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
function run(tool: ToolDefinition, args: Record<string, unknown>) {
  return wrapToolDefinition(tool).execute('test', args);
}

async function writeSkill(root: string, name: string, description: string) {
  const dir = join(root, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), manifest(name, description));
}

test('package fallback is discovered, labeled and routed without creating runtime files', async t => {
  const runtime = await fixture(t);
  const options = { externalRoots: [] };
  assert.deepEqual(listSkills(runtime, options).map(s => [s.name, s.source]), names.map(name => [name, 'bundled']));
  assert.match(indexView(runtime, 128000, options).text, /expert-video-preflight（内嵌）/);
  assert.equal(routeSkills(runtime, '镜头首帧规划', [], options).selected[0]?.name, video);
  for (const name of names) {
    const decision = routeSkills(runtime, `/skill ${name}`, [], options);
    assert.deepEqual(decision.selected.map(s => s.name), [name]);
    assert.match(activatedSections(runtime, decision, options)[0]?.text ?? '', /\(bundled\)/);
  }
  const view = createSkillViewTool(runtime, options);
  const body = await run(view, { name: video });
  assert.ok(body.details && typeof body.details === 'object' && 'source' in body.details);
  assert.equal(body.details.source, 'bundled');
  const handoff = routeSkills(runtime, '请做项目交接', [], options);
  assert.deepEqual(handoff.selected.map(skill => skill.name), ['project-handoff']);
  const handoffBody = await run(view, { name: 'project-handoff' });
  assert.equal(handoffBody.content[0].type, 'text');
  assert.equal(body.content[0].type, 'text');
  assert.match(handoffBody.content[0].text, /memory_propose.*`local`.*`state`/);
  assert.match(handoffBody.content[0].text, /handoff\.md/);
  assert.match(body.content[0].text, /内嵌，只读/);
  assert.match(body.content[0].text, /references\/shot-card\.md/);
  const attachment = await run(view, { name: video, file_path: 'references/shot-card.md' });
  assert.equal(attachment.content[0].type, 'text');
  assert.ok(attachment.details && typeof attachment.details === 'object' && 'source' in attachment.details);
  assert.match(attachment.content[0].text, /^# 镜头卡/);
  assert.equal(attachment.details.source, 'bundled');
  for (const path of ['../../NOTICE.md', 'references/../SKILL.md', 'references/shot-card.md:stream', 'references/missing.md']) {
    assert.equal((await run(view, { name: video, file_path: path })).isError, true, path);
  }
  assert.deepEqual(await readdir(runtime), []);
});

test('handoff uses direct intent and keeps separately requested code review eligible', async t => {
  const runtime = await fixture(t);
  const external = join(runtime, 'external');
  await writeSkill(external, 'code-review', '帮忙做项目代码审查并确认改动');
  const route = (text: string) => routeSkills(runtime, text, [], {externalRoots:[external]});
  const handoff = route('请做项目交接');
  assert.deepEqual(handoff.selected.map(skill => skill.name), ['project-handoff']);
  assert.equal(handoff.candidates.find(skill => skill.name === 'code-review')?.skip, '仅命中相关词');
  let reviewed: string[] = [];
  await reviewSelection(handoff, 'fixture', async names => {
    reviewed = names;
    return '{"select":["code-review"]}';
  });
  assert.ok(reviewed.includes('project-handoff'));
  assert.ok(!reviewed.includes('code-review'));
  assert.equal(handoff.fallback, true);
  assert.deepEqual(handoff.selected.map(skill => skill.name), ['project-handoff']);
  assert.deepEqual(route('请做项目交接，同时审查代码').selected.map(skill => skill.name).sort(), ['code-review','project-handoff']);
  assert.deepEqual(route('请做项目交接，不用审查代码').selected.map(skill => skill.name), ['project-handoff']);
  assert.deepEqual(route('/skill code-review').selected.map(skill => skill.name), ['code-review']);
  assert.deepEqual(route('请做项目交接，别做代码审查').selected.map(skill => skill.name), ['project-handoff']);
  assert.deepEqual(routeSkills(runtime, '请做项目交接', ['代码审查.md'], {externalRoots:[external]}).selected.map(skill => skill.name), ['project-handoff']);
  await writeSkill(external, 'invoice-audit', 'Identify duplicate payments in vendor invoices and report the findings.');
  const mixed = 'Prepare a project handoff and flag duplicate payments in vendor invoices';
  assert.deepEqual(route(mixed).selected.map(skill => skill.name).sort(), ['invoice-audit','project-handoff']);
  assert.deepEqual(routeSkills(runtime, mixed, [], {externalRoots:[external]}, ['project-handoff']).selected.map(skill => skill.name), ['invoice-audit']);
  assert.deepEqual(routeSkills(runtime, '请做项目交接', [], {externalRoots:[external]}, ['project-handoff']).selected, []);
});

test('runtime and external roots win in order while the bundled copy remains read-only', async t => {
  const root = await fixture(t);
  const runtime = join(root, 'runtime');
  const owner = join(root, 'data-root-skills');
  const legacy = join(root, 'legacy-skills');
  const options = { externalRoots: [owner, legacy] };
  const manage = createSkillManageTool(runtime, options);
  const original = findSkill(runtime, video, options)!;
  const originalText = await readFile(original.path, 'utf8');
  for (const args of [
    { action: 'patch', old_text: '镜头', new_text: '新镜头' },
    { action: 'write_file', file_path: 'references/x.md', content: 'Body' },
    { action: 'delete' },
  ]) {
    assert.equal((await run(manage, { ...args, name: video })).isError, true);
  }
  assert.equal((await run(manage, { action: 'create', name: video, content: manifest(video, 'Runtime') })).isError, undefined);
  await writeSkill(legacy, video, 'Legacy');
  await writeSkill(owner, video, 'Owned');
  assert.equal(findSkill(runtime, video, options)?.source, 'runtime');
  assert.equal((await run(manage, { action: 'delete', name: video })).isError, undefined);
  assert.equal(findSkill(runtime, video, options)?.description, 'Owned');
  assert.equal(findSkill(runtime, video, { externalRoots: [legacy] })?.description, 'Legacy');
  assert.equal(findSkill(runtime, video, { externalRoots: [] })?.source, 'bundled');
  assert.equal(await readFile(original.path, 'utf8'), originalText);
});

test('settings expose an adapter inventory and manage owned overrides through import and restore', async t => {
  const root = await mkdtemp(join(tmpRoot, 'bundled-skills-settings-'));
  const runtime = join(root, 'runtime');
  const store = openChatStore(runtime);
  t.after(async () => {
    store.db.close();
    await rm(root, { recursive: true, force: true });
  });
  const api = skillSettings(runtime, store, () => []);
  const catalog = async () => await api('skills', {}) as {
    capabilities: unknown; skills: { name: string; source: string }[]; archived: string[];
  };
  const original = await catalog();
  assert.deepEqual(original.capabilities, [
    { id: 'mcp-host', label: '通用 MCP 主机', activation: '在“插件与 MCP”里添加服务器后可用' },
    { id: 'delivery-evidence', label: '项目交付与验收', activation: '编程任务提到实现、修复、测试、交付等时自动附加' },
    { id: 'authoring-style', label: '自然写作', activation: '请求撰写、润色、改写时自动附加' },
  ]);
  assert.equal(original.skills.find(s => s.name === video)?.source, 'bundled');
  await assert.rejects(api('skills/delete', { name: video }), /内嵌技能只读/);
  await api('skills/update', { name: video, enabled: false });
  assert.equal(findSkill(runtime, video, { externalRoots: [] }), null);
  const imported = join(root, 'imported');
  await writeSkill(imported, video, 'Imported');
  await api('skills/import', { path: join(imported, video) });
  assert.equal((await catalog()).skills.find(s => s.name === video)?.source, 'runtime');
  await api('skills/delete', { name: video });
  assert.equal((await catalog()).skills.find(s => s.name === video)?.source, 'bundled');
  await api('skills/restore', { id: (await catalog()).archived[0] });
  assert.equal((await catalog()).skills.find(s => s.name === video)?.source, 'runtime');
});
