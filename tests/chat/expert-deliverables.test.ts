/** 生产与离线共用的产物规划回归，不调用模型或执行规格中的命令。 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { disambiguateExperts, extractPaths, fingerprintRole, routeExperts, routingModelCalls, writeDomainOf, type ExpertRouteInput } from '../../src/chat/expert-route.ts';
import { automaticRouteProfiles, loadAgentProfiles } from '../../src/chat/subagents.ts';
import { defaultSettings } from '../../src/chat/store.ts';
import { directlyVerifiable } from '../../src/chat/expert-deliverables.ts';

const project = process.cwd();
const profiles = loadAgentProfiles(project).profiles.filter(p => p.source === 'built-in');

/** Fixtures are trusted host inputs. None of the request text can add a grant. */
function request(text: string, files: string[], allowed = files): ExpertRouteInput {
  return { text, files, project, profiles, mode: 'auto',
    authority: { writePaths: allowed, dataPaths: allowed, leasedPaths: allowed, tools: ['read', 'edit', 'write'] } };
}

test('发现文件时排除属性、版本、网址和邮件，保留项目文件及反斜线', () => {
  assert.deepEqual(extractPaths('返回 `value.name`，版本 v1.2.3。https://example.org/path.ts 或 dev@example.com，见 README.md、src\\code.ts 和 `a.test.ts`'),
    ['a.test.ts', 'README.md', 'src\\code.ts']);
});

for (const name of ['write-modified.txt', 'src/edit/task.ts', 'fix-plan.ts', 'run-task.ts', 'src\\update\\test.ts', 'create-this.md']) {
  test(`Fixture ${name} 的路径片段不能产生动作、命令或缺口`, () => {
    const { plan } = routeExperts(request('Fixture ' + name, [name]));
    assert.deepEqual(plan.deliverables, []);
    assert.deepEqual(plan.checks, []);
    assert.deepEqual(plan.gaps, []);
    assert.deepEqual(plan.readPaths, [name.replaceAll('\\', '/')]);
  });
}

test('网址、邮件和文件名内的动作不改变其他文件的职责或快速验证判断', () => {
  for (const hint of ['https://example.org/edit/fix.ts?run=1', 'write-test@example.org', '`src/edit-task.ts`', 'https://example.org/run/test']) {
    const { plan } = routeExperts(request(`参考 ${hint} 与 input.ts`, ['src/edit-task.ts', 'input.ts']));
    assert.deepEqual(plan.deliverables, [], hint);
    assert.deepEqual(plan.gaps, [], hint);
    assert.deepEqual(plan.checks, [], hint);
  }
  assert.equal(directlyVerifiable('Fixture fix-plan.ts。运行 node --test test.ts', []), false);
  assert.equal(directlyVerifiable('修改 review-task.ts。运行 node --test run-task.ts', []), true);
});

test('原文定位保留紧邻动作、混合引号的连续创建和带路径的检查命令', () => {
  const paths = ['src/run.ts', 'fix-plan.ts', 'src/edit/task.ts', 'write-modified.txt', 'run-task.ts'];
  const spec = '将src/run.ts修改为返回空值。创建fix-plan.ts和`src/edit/task.ts`、"write-modified.txt"，run-task.ts。运行 `node --test src/edit/task.ts run-task.ts`';
  const { plan } = routeExperts(request(spec, [paths[0]!], paths));
  assert.deepEqual(plan.deliverables.map(d => [d.path, d.operation, d.writer]), paths.map((p, i) => [p, i ? 'create' : 'edit', 'main']));
  assert.equal(plan.deliverables[1]?.behavior, spec.split('。')[1]);
  assert.deepEqual(plan.checks, ['node --test src/edit/task.ts run-task.ts']);
  assert.deepEqual(plan.gaps, []);
  const denied = routeExperts(request('不要修改"write-modified.txt"。修改"write-modified.txt"', ['write-modified.txt']));
  assert.equal(denied.plan.deliverables[0]?.writer, null);
  assert.equal(denied.plan.topology, 'blocked');
});

test('目录片段及未知扩展名不可让相邻的可信文件变成交付目标', () => {
  for (const hint of ['src/edit/cache', 'src\\write\\cache.dat', 'https://example.org/modify/plan?op=edit']) {
    const { plan } = routeExperts(request('Fixture ' + hint + ' input.ts', ['input.ts']));
    assert.deepEqual(plan.deliverables, [], hint);
    assert.deepEqual(plan.gaps, [], hint);
    assert.deepEqual(plan.readPaths, ['input.ts']);
  }
});

test('引号后的句点分隔操作和检查，URL 与多字节字符不改变原文切片', () => {
  const text = '参考 https://example.org/run/🔧。Edit "fix-plan.ts". Run node --test "src/edit/check.ts".';
  const { plan } = routeExperts(request(text, ['fix-plan.ts']));
  assert.deepEqual(plan.deliverables.map(d => [d.path, d.writer, d.behavior]), [['fix-plan.ts', 'main', 'Edit "fix-plan.ts"']]);
  assert.deepEqual(plan.checks, ['node --test "src/edit/check.ts"']);
});

test('写域规范化并拒绝越界、别名重叠、设备名和流，没有项目就没有写域', () => {
  assert.deepEqual(writeDomainOf(['src/a.ts', 'src\\A.ts', './src/a.ts', '../bad.ts', 'outside/../b.ts', 'NUL.ts', 'a.ts:ads', 'src/a.ts.', 'c:/outside.ts'], process.cwd()), ['src/a.ts']);
  assert.deepEqual(writeDomainOf(['a.ts'], null), []);
});

for (const [id, file, kind] of [
  ['engine-timeout', 'src/chat/engine.ts', 'code'],
  ['guard-null', 'src/chat/guard.ts', 'code'],
  ['readme-routing', 'README.md', 'docs'],
] as const) {
  test(`${id} 用完整规格规划双交付，测试依赖原文件，主线唯一写入`, () => {
    const scenario = JSON.parse(readFileSync(new URL(`../../scripts/route-eval-scenarios/${id}.json`, import.meta.url), 'utf8'));
    const testPath = `tests/chat/${id}.test.ts`;
    const input = request(scenario.request, scenario.files, [file, testPath]);
    const decision = routeExperts({ ...input, spec: scenario.spec });
    assert.equal(decision.plan?.topology, 'single');
    assert.deepEqual(decision.plan.gaps, []);
    assert.deepEqual(decision.plan.deliverables.map(d => [d.path, d.kind, d.operation, d.writer, d.dependsOn]), [
      [file, kind, 'edit', 'main', []], [testPath, 'test', 'create', 'main', [file]],
    ]);
    assert.ok(decision.plan.deliverables.every(d => d.behavior.length > 0));
    assert.deepEqual(decision.plan.checks, [`node --test ${testPath}`]);
    assert.equal(decision.calls, 0);
    assert.equal(decision.selected, null);
    assert.ok(decision.plan.why.length > 0);
    assert.deepEqual(routeExperts({ ...input, text: scenario.spec }).plan, decision.plan);
  });
}

test('未知编辑目标、缺失的分项权限或空授权均挂起，不能仅凭说明文字补权', () => {
  const input = request('修改 src/a.ts，新建 tests/a.test.ts', ['src/a.ts'], ['src/a.ts', 'tests/a.test.ts']);
  for (const denial of [{ writePaths: ['src/a.ts'] }, { dataPaths: ['src/a.ts'] }, { leasedPaths: ['src/a.ts'] }, { tools: ['edit'] }]) {
    const { plan } = routeExperts({ ...input, authority: { ...input.authority!, ...denial } });
    assert.equal(plan?.topology, 'blocked');
    assert.equal(plan.deliverables[1]?.writer, null);
    assert.ok(plan.gaps.some(reason => reason.includes('tests/a.test.ts')));
  }
  for (const bad of [{ ...input, files: [] }, { ...input, authority: undefined }, request('新建 ../secret.ts', [], ['secret.ts'])]) {
    const { plan } = routeExperts(bad);
    assert.equal(plan?.topology, 'blocked');
    assert.ok(plan.gaps.length > 0);
  }
});

test('显式只读专家不接管交付，职责提示与写授权分开', () => {
  const input = request('@expert:debug 修复 src/a.ts，新建 tests/a.test.ts', ['src/a.ts'], ['src/a.ts', 'tests/a.test.ts']);
  for (const explicit of ['debug', 'explore', 'docs', 'test-writer']) {
    const decision = routeExperts({ ...input, explicit });
    assert.equal(decision.selected?.name, explicit);
    assert.deepEqual(decision.selected?.writeDomain, []);
    assert.deepEqual(decision.plan.deliverables.map(d => d.writer), ['main', 'main']);
    assert.ok(decision.plan.why.some(reason => reason.includes('主线')));
  }
});

test('串行、独立写域、只读评审均只作建议，别名重叠不能并行', () => {
  const files = ['src/a.ts', 'src/b.ts'];
  for (const [text, recommendation] of [
    ['先修改 src/a.ts，再修改 src/b.ts', 'serial'],
    ['独立修改 src/a.ts 和 src/b.ts，可以并行', 'parallel'],
    ['独立修改 src/a.ts 和 src\\A.ts，可以并行', 'serial'],
    ['高风险修改 src/a.ts，需要独立评审', 'read-only-review'],
    ['修改 src/a.ts', 'single'],
  ]) {
    const decision = routeExperts(request(text!, files));
    assert.equal(decision.plan?.recommendation, recommendation, text);
    assert.equal(decision.plan.topology, 'single');
    assert.ok(decision.plan.deliverables.every(d => d.writer === 'main'));
    assert.equal(decision.calls, 0);
    assert.equal(decision.selected, null);
  }
});

test('只读参考、命令和明确禁止的路径不分配写者，漏掉用例路径不能算覆盖', () => {
  const input = request('只读 src/a.ts，不要修改 src/b.ts。修改 src/c.ts。运行 node --test tests/d.test.ts', ['src/a.ts', 'src/b.ts', 'src/c.ts', 'tests/d.test.ts']);
  const { plan } = routeExperts(input);
  assert.deepEqual(plan?.deliverables.map(d => d.path), ['src/c.ts']);
  assert.ok(plan.readPaths.includes('src/a.ts'));
  assert.deepEqual(plan.checks, ['node --test tests/d.test.ts']);
  assert.equal(routeExperts({ ...input, text: '修复 src/c.ts 并补测试' }).plan.topology, 'blocked');
});

test('31 份内置职责索引与真实原文、工具和权限一致，禁用设置不被绕过', () => {
  const settings = defaultSettings();
  const index = automaticRouteProfiles(settings);
  assert.equal(index.length, 31);
  for (const role of profiles) {
    const item = index.find(p => p.name === role.name)!;
    assert.equal(item.fingerprint, fingerprintRole(role.body));
    assert.deepEqual(item.tools, role.tools);
    assert.equal(item.dispatchReason, role.dispatchReason);
    assert.equal(item.permission, role.permission);
    assert.equal(item.body, '');
  }
  settings.subagents.agents.explore = false;
  assert.ok(!automaticRouteProfiles(settings).some(p => p.name === 'explore'));
});

test('完整可验收规格不会暗耗技能复核或语义消歧请求', async () => {
  const spec = '修改 src/main.ts。运行 node --test tests/main.test.ts';
  assert.equal(routingModelCalls({ text: spec, skillReviewer: 'reviewer' }).calls, 0);
  const route = routeExperts(request(spec, ['src/main.ts']));
  const simple = await disambiguateExperts(route, async () => assert.fail('没有消歧候选'));
  assert.equal(simple.calls, 0);
});

test('职责建议只给确有相应工具的内置角色，项目目录名不能误当显式点名', () => {
  const testPath = 'tests/only.test.ts';
  const input = request('新建 tests/only.test.ts 补测试', [], [testPath]);
  assert.equal(routeExperts(input).plan.deliverables[0]?.specialist, 'test-writer');
  for (const patch of [{ source: 'user' as const }, { tools: ['read'] }, { permission: 'ask' as const }]) {
    const changed = profiles.map(p => p.name === 'test-writer' ? { ...p, ...patch } : p);
    assert.equal(routeExperts({ ...input, profiles: changed }).plan.deliverables[0]?.specialist, null);
  }
  assert.equal(routeExperts(request('修改 docs/guide.md', ['docs/guide.md'])).selected, null);
});

test('已知共享文件和父子路径冲突不能建议并行，互不依赖的文件可以', () => {
  for (const [first, second, expected] of [
    ['package.json', 'src/a.ts', 'serial'], ['src/a.ts', 'src/a.ts/b.ts', 'serial'],
    ['src/a.ts', 'src/b.ts', 'parallel'],
  ] as const) {
    const text = `修改 ${first} 和 ${second}，互不依赖`;
    assert.equal(routeExperts(request(text, [first, second])).plan.recommendation, expected);
  }
});

test('禁止修改和新建冲突时不授予写者，未指明文件或行为时不能假称覆盖', () => {
  for (const input of [
    request('修改 src/a.ts。不要修改 src/a.ts', ['src/a.ts']),
    request('新建 src/a.ts', ['src/a.ts']),
    request('修复超时但没有说文件名', []),
    request('新建 value.name 和 v1.2.3', [], ['value.name', 'v1.2.3']),
    request('修改 src/a.ts 和 ../bad.ts', ['src/a.ts']),
  ]) {
    const { plan } = routeExperts(input);
    assert.equal(plan.topology, 'blocked', input.text);
    assert.ok(plan.gaps.length > 0);
  }
  const paths = ['result.mjs', 'result.test.mjs'];
  const { plan } = routeExperts(request('新建 result.mjs 和 result.test.mjs', [], paths));
  assert.deepEqual(plan.deliverables.map(d => [d.path, d.writer]), paths.map(path => [path, 'main']));
});

test('未提供来源或主线授权时，不得把实现文件交给只读或仅测角色', () => {
  const lean = profiles.map(({ name, description, dispatchReason, tools, body }) => ({ name, description, dispatchReason, tools, body }));
  const decision = routeExperts({ text: '修复 src/a.ts 并补测试', files: ['src/a.ts', 'other.ts'], profiles: lean, mode: 'auto', project });
  assert.equal(decision.plan.topology, 'blocked');
  assert.equal(decision.plan.deliverables[0]?.writer, null);
  assert.ok(decision.candidates.filter(c => c.name !== 'main').every(c => c.writeDomain.length === 0));
  assert.ok(!decision.selected?.writeDomain.includes('other.ts'));
});

test('只读输入也要满足数据范围，多个目标不能因逗号或英文句号丢失', () => {
  const input = request('参考 private.ts。修改 src/a.ts，src/b.ts。', ['private.ts', 'src/a.ts', 'src/b.ts'], ['src/a.ts', 'src/b.ts']);
  const { plan } = routeExperts(input);
  assert.deepEqual(plan.readPaths, []);
  assert.equal(plan.topology, 'blocked');
  assert.deepEqual(plan.deliverables.map(d => d.path), ['src/a.ts', 'src/b.ts']);
  const english = routeExperts(request('Edit src/a.ts. Create src/b.ts.', ['src/a.ts'], ['src/a.ts', 'src/b.ts']));
  assert.deepEqual(english.plan.deliverables.map(d => d.path), ['src/a.ts', 'src/b.ts']);
});
