// 学习反问的触发与取证测试，只读现有项目文件，不创建夹具目录。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { LEARNING_SKIP, prepareLearningQuestion } from '../../src/chat/learning-question.ts';

const project = resolve(import.meta.dirname, '../..');
const text = '请修复 src/chat/safe-paths.ts 中的目录检查逻辑并补充单元测试';
type Input = Parameters<typeof prepareLearningQuestion>[0];

/** 默认模拟一次明确的人工工程任务，各用例只覆盖所需条件。 */
function prepare(overrides: Partial<Input> = {}) {
  return prepareLearningQuestion({
    project, text, enabled: true, manual: true, readOnly: false, child: false, isSteer: false,
    alreadyAsked: () => false, deniedRoots: [], ...overrides,
  });
}

test('跳过文案固定，禁用、后台、只读、子代理与 Steer 均不查询历史', async () => {
  assert.equal(LEARNING_SKIP, '跳过，直接执行');
  for (const flags of [{ enabled: false }, { manual: false }, { readOnly: true }, { child: true }, { isSteer: true }]) {
    assert.equal(await prepare({ ...flags, alreadyAsked: () => assert.fail('不应查询历史') }), null);
  }
});

test('普通对话、解释、方案咨询、非工程写作和小改动不触发', async () => {
  for (const message of [
    '', '你好', '继续', '跳过，直接执行', '帮我写一封邮件', '请修改一下文案', '修一下错别字',
    '请解释 src/chat/safe-paths.ts 的实现逻辑', '这个功能是怎么实现的？', '如何修复 src/chat/safe-paths.ts？',
    '为什么要重构这个模块', '只给我一个实现登录功能的方案，不要改代码', '看看 src/chat/safe-paths.ts',
    '这个模块的实现原理是什么', '这个功能实现了吗', '说说这个项目的实现思路', '请分析代码实现，先别动手',
    '请修改 src/chat/safe-paths.ts 里的错别字', '只优化一下 src/chat/safe-paths.ts 的注释',
    '请给出重构这个模块的方案', '你好，项目开发得怎么样了', '不需要修改代码，只看一下现状',
    'How do I fix this bug in src/chat/safe-paths.ts?', 'Explain how to implement this feature',
    'Do not modify the code. Summarize the implementation.', 'Can you explain the bug fix in src/chat/safe-paths.ts',
  ]) {
    let checked = false;
    assert.equal(await prepare({ text: message, alreadyAsked: () => (checked = true) }), null, message);
    assert.equal(checked, false, message);
  }
});

test('仅对真实项目和规范化目标查重，重复目标不再询问', async () => {
  const keys: string[] = [];
  const alreadyAsked = (key: string) => { keys.push(key); return true; };
  for (const options of [
    {}, { text: '  请修复  src/chat/safe-paths.ts 中的目录检查逻辑并补充单元测试。 \n' },
    { text: '请重构 src/chat/safe-paths.ts 的文件读取模块' },
    { project: resolve(project, 'src') }, { project: project + '/.' },
  ]) {
    assert.equal(await prepare({ alreadyAsked, ...options }), null);
  }
  assert.equal(keys.length, 5);
  assert.match(keys[0], /^[a-f0-9]{64}$/);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
  assert.notEqual(keys[0], keys[3]);
  assert.equal(keys[0], keys[4]);
});

test('先读取点名文件，只带出可核对的声明、相对路径和行号', async t => {
  const path = 'src/chat/safe-paths.ts';
  const source = await fs.readFile(resolve(project, path), 'utf8');
  const line = source.split(/\r?\n/).findIndex(row => row.startsWith('export function lstatOrNull(')) + 1;
  assert.ok(line > 0);
  const opened = t.mock.method(fs, 'open');
  const result = await prepare();
  assert.ok(result);
  assert.equal(opened.mock.callCount(), 1);
  assert.equal(opened.mock.calls[0].arguments[0], resolve(project, path));
  assert.equal(result.path, path);
  assert.ok(result.fact.includes(path + ':' + line));
  assert.match(result.fact, /lstatOrNull/);
  assert.ok(result.question.includes(result.fact));
  assert.match(result.question, /意义|解决什么/);
  assert.match(result.question, /学到|想学/);
  assert.match(result.question, /理由|为什么/);
  assert.doesNotMatch(JSON.stringify(result), /export function|path: string|lstatSync|[A-Z]:\\/);
  assert.equal(await prepare({ alreadyAsked: key => key === result.key }), null);
  assert.equal(opened.mock.callCount(), 1);
});

test('既能识别绝对路径与行号，也能识别中文紧邻的项目路径', async () => {
  for (const message of [
    'Fix the bug in "' + resolve(project, 'src/chat/safe-paths.ts') + ':6" and add tests',
    '请重构src/chat/safe-paths.ts中的读取逻辑',
    '修改 @src/chat/safe-paths.ts，增加目录边界检查',
    '请给 src/chat/safe-paths.ts 补上边界测试',
  ]) {
    const result = await prepare({ text: message });
    assert.equal(result?.path, 'src/chat/safe-paths.ts', message);
    assert.match(result!.fact, /lstatOrNull/);
  }
});

test('没有指定文件或文件缺失时只探测常见入口，不递归搜索', async () => {
  const root = resolve(project, 'src/chat');
  for (const message of ['实现一个会话搜索功能', '请修复 missing.ts 中的异常处理']) {
    const result = await prepare({ project: root, text: message });
    assert.equal(result?.path, 'index.ts');
    assert.ok(result?.fact.includes('createChatStack'));
  }
  assert.equal(await prepare({ project: resolve(project, 'tests/chat'), text: '实现一个会话搜索功能' }), null);
});

test('拒绝受保护项目、越界路径、凭据文件、备用数据流与非源码，不访问替代入口', async t => {
  const root = resolve(project, 'src/chat');
  const opened = t.mock.method(fs, 'open');
  for (const path of [
    '../platform.ts', 'C:/Windows/main.ts', '//host/share/main.ts', '.ssh/index.ts', '.aws/index.ts',
    '.env', 'src/.env.local', 'credentials.ts', 'token.ts', 'api-key.ts', 'private_key.ts', 'index.ts:stream',
    'index.ts.bak', 'index.ts.txt', 'index.ts/../index.ts', 'https://example.org/index.ts',
    '"credentials folder/index.ts"', '"src/密钥/index.ts"', 'index.ts:stream.ts',
  ]) {
    assert.equal(await prepare({ project: root, text: '请修复 ' + path + ' 中的功能异常' }), null, path);
  }
  for (const denied of [root, project, resolve(root, 'safe-paths.ts')]) {
    assert.equal(await prepare({ deniedRoots: [denied] }), null);
  }
  for (const dir of ['.', 'C:/Windows', '//host/share', resolve(project, 'missing-project')]) {
    assert.equal(await prepare({ project: dir }), null);
  }
  assert.equal(opened.mock.callCount(), 0);
});

test('只接受独占普通文件，物理路径变化或文件身份不符均不读内容', async t => {
  const target = resolve(project, 'src/chat/safe-paths.ts');
  const real = await fs.lstat(target, { bigint: true });
  const bigintFs: { lstat(path: string, options: { bigint: true }): Promise<typeof real> } = fs;
  const stat = t.mock.method(bigintFs, 'lstat');
  const opened = t.mock.method(fs, 'open');
  for (const change of [{ nlink: 2n }, { isFile: () => false, isSymbolicLink: () => true }]) {
    stat.mock.mockImplementationOnce(async () => ({ ...real, isFile: () => true, ...change }));
    assert.equal(await prepare(), null);
  }
  const realpath = fs.realpath;
  t.mock.method(fs, 'realpath', async (file: string) => file === target ? resolve(project, '../elsewhere.ts') : realpath(file));
  assert.equal(await prepare(), null);
  assert.equal(opened.mock.callCount(), 0);
  t.mock.restoreAll();
  for (const change of [{ ino: real.ino + 1n }, { nlink: 2n }, { dev: real.dev + 1n }]) {
    const close = t.mock.fn();
    const read = t.mock.fn();
    t.mock.method(fs, 'open', async () => ({ stat: async () => ({ ...real, isFile: () => true, ...change }), read, close }));
    assert.equal(await prepare(), null);
    assert.equal(read.mock.callCount(), 0);
    assert.equal(close.mock.callCount(), 1);
    t.mock.restoreAll();
  }
});

test('有界读头部，过滤注释、模板、伪声明、二进制、密钥和截断行', async t => {
  const real = await fs.lstat(resolve(project, 'src/chat/safe-paths.ts'), { bigint: true });
  let contents: Buffer;
  let reads = 0;
  let closes = 0;
  t.mock.method(fs, 'open', async () => ({
    stat: async () => ({ ...real, isFile: () => true, size: BigInt(contents.length) }),
    read: async (buffer: Buffer, offset: number, limit: number, position: number) => {
      reads++;
      assert.equal(position, 0);
      assert.equal(offset, 0);
      assert.equal(limit, 16 * 1024);
      return { bytesRead: contents.copy(buffer, 0, 0, limit) };
    },
    close: async () => { closes++; },
  }));
  const sample = [
    '/*', 'function fakeComment() {}', '*/', 'console.log(\x60', 'function fakeString() {}', '\x60);',
    'export function actualSymbol() { return "private literal"; }',
  ].join('\r\n');
  contents = Buffer.from(sample);
  const result = await prepare();
  assert.equal(result?.fact, 'src/chat/safe-paths.ts:7 声明了 actualSymbol');
  assert.doesNotMatch(JSON.stringify(result), /fakeComment|fakeString|private literal/);
  const cases = [
    '// function commentOnly() {}', '/*\nfunction blockOnly() {}', 'const TOKEN = "sample";',
    'function incorrect text', 'function real() {}\0', 'function real() {}\nconst value = "ghp_' + 'x'.repeat(32) + '";',
    ' '.repeat(16384) + 'function outside() {}', '\n'.repeat(16370) + 'function splitIdentifier() {}',
  ];
  for (const source of cases) {
    contents = Buffer.from(source);
    assert.equal(await prepare(), null);
  }
  assert.equal(reads, cases.length + 1);
  assert.equal(closes, reads);
});

test('明确点名多个文件时优先用其中的真实符号，超过四个不继续查找', async t => {
  const opened = t.mock.method(fs, 'open');
  const target = 'src/chat/safe-paths.ts';
  const result = await prepare({ text: '请修复 not-found.ts 和 ' + target + ' 的模块错误' });
  assert.equal(result?.path, target);
  assert.equal(await prepare({ text: '请修复 a.ts b.ts c.ts d.ts ' + target + ' 的模块错误' }), null);
  assert.equal(opened.mock.callCount(), 1);
});
