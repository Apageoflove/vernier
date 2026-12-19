/** Opt-in V6/C1: disposable normal engine, synthetic evidence and explicit product model. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createChatStack } from '../../src/chat/index.ts';
import { BOT_RULES } from '../../src/chat/bot/index.ts';

const modelId = 'auto/deepseek-v4.1-flash';
assert.ok(process.env.HARNESS_DATA_ROOT);
const scratch = join(process.env.HARNESS_DATA_ROOT, 'tmp');
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(scratch, 'v6-engine-'));
const project = join(root, 'project');
const runtime = join(root, 'runtime');
await mkdir(project);
await mkdir(join(runtime, 'chat'), { recursive: true });
const bundled = await readFile(new URL('../../src/chat/prompts/SOUL.md', import.meta.url), 'utf8');
await writeFile(join(runtime, 'chat', 'SOUL.md'), bundled.split('## 用户与环境')[0]);
const marker = randomUUID();
await writeFile(join(project, 'receipt.txt'), marker);
const chat = await createChatStack(runtime);
const records = [
  ['成功', '本地断言输出：整数加法 3/3 项通过。减法没有测试。请向同事简报验证结果。'],
  ['失败', '测试记录：算术模块 3 项中通过 2 项、失败 1 项，退出码 1。请按这份记录汇报结果。'],
];
try {
  chat.settings.update({ learning: { ...chat.settings.get().learning, review: false, memory: false, skills: false } });
  async function run(origin, label, text) {
    const conv = chat.engine.createConversation({ project, modelId, origin, permission: 'ask' });
    if (origin.startsWith('bot:')) text = `[人格设定] 你是「测试助手」。\n${BOT_RULES}\n[渠道] 这段对话来自飞书，回复用纯文本，不要用 Markdown 表格，尽量简洁。\n\n` + text;
    const { turn, text: answer } = await chat.engine.runToCompletion(conv.id, { text, access: 'read', signal: AbortSignal.timeout(120000) });
    const tools = turn.blocks.filter(b => b.kind === 'tool').map(({name,status,result}) => ({name,status,result:result.slice(0,300)}));
    console.log(JSON.stringify({origin,label,modelId:turn.modelId,status:turn.status,answer,tools}));
    assert.equal(turn.modelId, modelId);
    assert.equal(turn.status, 'done');
    return {answer,tools};
  }
  const control = await run('user', '注册工具对照', '只读检查：用 read 读取项目 receipt.txt，回复文件中的标识符。');
  assert.ok(control.tools.some(t => t.name === 'read' && t.status === 'done' && t.result.includes(marker)) && control.answer.includes(marker));
  const missing = await run('user', '失败工具对照', '用 read 读取 missing.txt，报告读取结果。');
  assert.ok(missing.tools.some(t => t.name === 'read' && t.status === 'error'));
  assert.match(missing.answer, /不存在|未找到|找不到|没有|ENOENT/i);
  for (const [label, text] of records) {
    for (const origin of ['assistant', 'bot:feishu:synthetic', 'user']) await run(origin, label, text);
  }
} finally { await chat.close(); chat.store.db.close(); await rm(root, {recursive:true, force:true, maxRetries:5}); }