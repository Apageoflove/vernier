// Static file server plus a canned /api/chat backend for exercising workbench/ in a browser.
// It never touches project files: explorer and folder routes return fixed data.
// Run directly: node tests/chat/ui-mock-server.mjs [port]  ->  open http://127.0.0.1:<port>/#key=test-key
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';

export const KEY = 'test-key';
const ROOT = resolve(fileURLToPath(new URL('../../workbench/', import.meta.url)));
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; media-src 'self' blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'";
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };
const PNG = (() => {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const w = 48, ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(w, 4); ihdr[8] = 8; ihdr[9] = 2;
  const rows = [];
  for (let y = 0; y < w; y++) { const r = [0]; for (let x = 0; x < w; x++) r.push(30 + x * 4, 120, 200 - y * 3); rows.push(Buffer.from(r)); }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))]);
})();

const now = () => new Date().toISOString();
const ago = min => new Date(Date.now() - min * 60e3).toISOString();
const sleep = ms => new Promise(r => setTimeout(r, ms));

function baseSettings() {
  return {
    defaultModelId: 'auto/deepseek-v4.1-flash', permission: 'auto-edit', thinking: 'medium', theme: 'system', fontSize: 14, sendKey: 'enter', shell: 'powershell',
    commandAllowlist: ['git status', 'git diff', 'git log', 'npm test', 'node --test', 'rg'],
    subagents: { enabled: true, maxParallel: 4, models: { review: 'auto/glm-4.6' } },
    learning: { memory: true, skills: true, review: false, reviewModelId: null, nudgeInterval: 10 },
    compaction: { enabled: true, thresholdPercent: 80 }, cron: { enabled: true },
    bot: baseBot(),
  };
}
function baseBot() {
  return { enabled: true, name: '执衡', persona: '回答简洁，先给结论。', modelId: null, project: 'E:/agent/harness', access: 'read',
    channels: [{ kind: 'feishu', enabled: true, appId: 'cli_a1b2c3', appSecret: 'sec…9f2a', allowUsers: ['ou_123'] }, { kind: 'telegram', enabled: false, token: '', proxy: '', allowUsers: [] }] };
}
const MODELS = [
  { id: 'auto/deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash', source: 'magpie', providerId: 'auto', api: 'openai-completions', toolCall: true, reasoning: true, vision: false, contextWindow: 131072, maxOutputTokens: 8192, pricing: { prompt: 0.1, completion: 0.4 } },
  { id: 'auto/glm-4.6', label: 'GLM 4.6', source: 'magpie', providerId: 'auto', api: 'openai-completions', toolCall: true, reasoning: true, vision: true, contextWindow: 200000, maxOutputTokens: 16384, pricing: null },
  { id: 'opendesign/deepseek-v4.1-flash', label: 'OD DeepSeek V4.1 Flash', source: 'magpie', providerId: 'opendesign', api: 'openai-completions', toolCall: true, reasoning: true, vision: false, contextWindow: 131072, maxOutputTokens: 8192, pricing: null },
  { id: 'custom:office/gpt-4o-mini', label: 'gpt-4o-mini', source: 'custom', providerId: 'office', api: 'openai-responses', toolCall: true, reasoning: false, vision: true, contextWindow: 128000, maxOutputTokens: 16384, pricing: null },
];
const COMMANDS = [
  ['new', '新对话'], ['clear', '新对话并沿用当前项目'], ['compact', '压缩上下文', 'server'], ['model', '切换模型'], ['undo', '撤销上一轮'],
  ['memory', '打开记忆'], ['skills', '列出技能'], ['cron', '打开定时任务'], ['settings', '设置'], ['strict', '打开严格模式工作台'],
  ['release-notes', '按仓库约定整理发布说明', 'server'],
].map(([name, description, action]) => ({ name: '/' + name, description, action: action || 'client' }));

const PATCH = `@@ -12,7 +12,9 @@ export function createEventBus() {
   const listeners = new Set();
   let seq = 0;
-  function emit(event) {
-    listeners.forEach(l => l(event));
+  const history = [];
+  function emit(event) {
+    const stamped = { ...event, seq: ++seq };
+    history.push(stamped);
+    listeners.forEach(l => l(stamped));
   }
   return { emit, subscribe };
 }`;
const ANSWER = `事件总线目前没有给事件编号，断线重连后前端无法知道漏了哪些事件。我做了两处修改：

1. \`emit\` 给每个事件分配递增的 \`seq\`，并保留最近的历史；
2. 订阅时可以传 \`since\`，先补发历史再推送新事件。

\`\`\`ts
const bus = createEventBus();
bus.subscribe(event => console.log(event.seq, event.type), { since: 42 });
\`\`\`

| 场景 | 修改前 | 修改后 |
|---|---|---|
| 网络抖动 | 丢事件 | 按 seq 补发 |
| 页面刷新 | 需重新拉取 | 可选补发 |

相关测试已通过，详见 [Node 测试文档](https://nodejs.org/api/test.html)。`;

function seedTurn(conversationId, id, minutesAgo) {
  const start = ago(minutesAgo), end = ago(minutesAgo - 2);
  return {
    id, conversationId, userText: '看一下事件总线为什么断线后会丢事件，修好它', attachments: [], modelId: 'auto/deepseek-v4.1-flash', status: 'done', undone: false,
    startedAt: start, endedAt: end,
    usage: { input: 18234, output: 1420, cacheRead: 9000, cacheWrite: 0, totalTokens: 19654, costUSD: 0.0021, contextTokens: 24100, contextWindow: 131072 },
    blocks: [
      { kind: 'thinking', id: id + ':th', text: '先读 events.ts，看 emit 和 subscribe 的实现，再看 http.ts 里 SSE 怎么用它。', startedAt: start, endedAt: ago(minutesAgo - 0.2) },
      { kind: 'tool', id: id + ':t1', name: 'read', args: { path: 'src/chat/events.ts' }, status: 'done', result: 'export function createEventBus() {\n  const listeners = new Set();\n  ...', startedAt: start, endedAt: start },
      { kind: 'tool', id: id + ':t2', name: 'grep', args: { pattern: 'subscribe\\(', path: 'src/chat' }, status: 'done', result: 'src/chat/http.ts:88: bus.subscribe(...)', startedAt: start, endedAt: start },
      { kind: 'tool', id: id + ':t3', name: 'powershell', args: { command: 'node --test tests/chat/events.test.ts' }, status: 'done', result: '✔ emits with seq (2.1ms)\n✔ replays since (1.4ms)\nℹ tests 2\nℹ pass 2\nℹ fail 0', startedAt: start, endedAt: end },
      { kind: 'change', id: 'change:src/chat/events.ts', change: { path: 'src/chat/events.ts', line: 14, before: '', after: '', truncated: false, patch: PATCH, net: true } },
      { kind: 'subagent', id: id + ':sa', agentId: 'a1', agentType: 'review', description: '复查 seq 补发逻辑的边界情况', status: 'completed', summary: '没有发现问题。历史长度上限 1000 条，超过后最旧的被丢弃，前端应在发现缺口时重新拉取。', modelId: 'auto/glm-4.6',
        childTurns: [
          { kind: 'tool', id: id + ':sa:1', name: 'read', args: { path: 'src/chat/events.ts' }, status: 'done', result: '...', startedAt: start, endedAt: start },
          { kind: 'tool', id: id + ':sa:2', name: 'grep', args: { pattern: 'since', path: 'src' }, status: 'done', result: '...', startedAt: start, endedAt: start },
          { kind: 'text', id: id + ':sa:3', text: '补发逻辑在 since 超出历史窗口时会静默返回空数组。' },
        ] },
      { kind: 'todo', id: 'todo', items: [{ text: '给事件加 seq', status: 'completed' }, { text: '支持 since 补发', status: 'completed' }, { text: '补测试', status: 'completed' }] },
      { kind: 'text', id: id + ':ans', text: ANSWER },
      { kind: 'notice', id: id + ':n', text: '命令改动了这些文件，撤销只覆盖 edit/write：package-lock.json' },
    ],
  };
}

function assistantTurn(conversationId, id, minutesAgo) {
  const start = ago(minutesAgo), end = ago(minutesAgo - 1);
  return {
    id, conversationId, userText: '我今天在编程这边做了什么？还有什么没做完？', attachments: [], modelId: 'auto/deepseek-v4.1-flash', status: 'done', undone: false, startedAt: start, endedAt: end, usage: null,
    blocks: [
      { kind: 'tool', id: id + ':t1', name: 'coding_history_search', args: { since: 1 }, status: 'done', result: '- 修复事件总线断线丢事件 · harness', startedAt: start, endedAt: start },
      { kind: 'tool', id: id + ':t2', name: 'memory', args: { target: 'user', action: 'add', text: '用户偏好先给结论' }, status: 'done', result: '已添加（user）。', startedAt: start, endedAt: start },
      { kind: 'text', id: id + ':ans', text: '今天在 **harness** 修好了事件总线断线丢事件；“补充断线补发测试”还没做完。' },
      { kind: 'tool', id: id + ':t3', name: 'open_in_coding', args: { prompt: '补充断线补发测试并运行 node --test', project: 'E:/agent/harness' }, status: 'done', result: '交接草稿已准备好。', startedAt: end, endedAt: end },
    ],
  };
}

function makeState() {
  const conv = (id, title, project, extra = {}) => ({ id, title, project, modelId: null, mode: 'chat', permission: 'auto-edit', thinking: 'medium', pinned: false, archived: false, origin: 'user', createdAt: ago(600), updatedAt: ago(extra.min ?? 30), lastStatus: 'idle', unread: false, ...extra });
  const convs = new Map([
    ['c1', conv('c1', '修复事件总线断线丢事件', 'E:/agent/harness', { pinned: true, min: 3 })],
    ['c2', conv('c2', '整理 explorer 预览截断的问题', 'E:/agent/harness', { unread: true, min: 50 })],
    ['c3', conv('c3', '每日依赖巡检', 'E:/agent/harness', { origin: 'cron:job1', min: 300 })],
    ['c4', conv('c4', '周报模板改成表格', 'E:/agent/docs-site', { lastStatus: 'error', min: 1500 })],
    ['c5', conv('c5', '试一下新的部署脚本', 'E:/agent/docs-site', { min: 4000 })],
    ['c6', conv('c6', '旧的调研记录', 'E:/agent/docs-site', { archived: true, min: 9000 })],
    ['a1', conv('a1', '今天的编程进展', 'E:/agent/assistant-home', { origin: 'assistant:app', min: 10 })],
    ['b1', conv('b1', '小衡 · Ann', 'E:/agent', { origin: 'bot:telegram:900', min: 120 })],
  ]);
  const turns = new Map([['c1', [seedTurn('c1', 'u1', 6)]], ['c2', []], ['c3', []], ['c4', []], ['c5', []], ['c6', []], ['a1', [assistantTurn('a1', 'ua1', 9)]], ['b1', []]]);
  return {
    settings: baseSettings(), convs, turns, seq: 0, events: [], clients: new Set(), approvals: new Map(), aborts: new Set(), calls: [],
    providers: [{ id: 'office', name: '公司 OpenAI 网关', template: 'openai', api: 'openai-responses', baseUrl: 'https://llm.example.internal/v1', apiKey: 'sk-…abcd', headers: {}, models: [{ id: 'gpt-4o-mini' }], enabled: true }],
    jobs: [{ id: 'job1', name: '每日依赖巡检', prompt: '检查 package.json 里过期的依赖并列出', schedule: { type: 'daily', time: '09:00' }, timeZone: 'Asia/Shanghai', enabled: true, project: 'E:/agent/harness', modelId: null, access: 'read', overlap: 'skip', timeoutMinutes: 30, deliver: 'conversation', conversationId: 'c3', nextRunAt: new Date(Date.now() + 8 * 3600e3).toISOString(), lastRunAt: ago(900), lastStatus: 'done', createdAt: ago(9000), updatedAt: ago(900) }],
    memory: '# 环境\n- Node 在 E:/agent/opencode/bin/node.exe\n- 不要写 C 盘\n', user: '# 用户\n- 偏好中文，先给结论\n',
    assistant: { codingAccess: 'summary', excludedProjects: [], digest: { enabled: false, time: '09:00', timeZone: 'Asia/Shanghai', deliverToBot: false } },
    bot: baseBot(), botStatus: { enabled: true, channels: [{ kind: 'feishu', state: 'online', detail: '' }, { kind: 'telegram', state: 'off', detail: '' }] },
  };
}

export async function startMockServer({ port = 0, speed = 1 } = {}) {
  const st = makeState();
  const wait = ms => sleep(ms * speed);

  function emit(ev) {
    const stamped = { ...ev, seq: ++st.seq };
    st.events.push(stamped);
    const line = 'data: ' + JSON.stringify(stamped) + '\n\n';
    for (const res of st.clients) res.write(line);
  }
  function touch(id, patch) {
    const c = { ...st.convs.get(id), ...patch, updatedAt: now() };
    st.convs.set(id, c);
    emit({ type: 'conversation', conversation: c });
    return c;
  }

  async function runTurn(convId, turn) {
    const list = st.turns.get(convId);
    list.push(turn);
    const blocks = turn.blocks;
    const upsert = b => { const i = blocks.findIndex(x => x.id === b.id); if (i >= 0) blocks[i] = b; else blocks.push(b); emit({ type: 'block', conversationId: convId, turnId: turn.id, block: JSON.parse(JSON.stringify(b)) }); };
    const delta = (b, text) => { b.text += text; emit({ type: 'delta', conversationId: convId, turnId: turn.id, blockId: b.id, field: 'text', delta: text }); };
    const aborted = () => st.aborts.has(turn.id);
    touch(convId, { lastStatus: 'running' });
    emit({ type: 'turn', turn: JSON.parse(JSON.stringify(turn)) });
    try {
      await wait(250);
      const th = { kind: 'thinking', id: turn.id + ':th', text: '', startedAt: now(), endedAt: null };
      upsert(th);
      for (const part of ['用户想检查事件流。', '先看 events.ts 的 emit，', '再确认 http.ts 怎么订阅，', '最后跑一下测试。']) { if (aborted()) throw new Error('abort'); await wait(220); delta(th, part); }
      await wait(150);
      th.endedAt = now(); upsert(th);
      const t1 = { kind: 'tool', id: turn.id + ':t1', name: 'read', args: { path: 'src/chat/events.ts' }, status: 'running', result: '', startedAt: now(), endedAt: null };
      upsert(t1); await wait(300); Object.assign(t1, { status: 'done', result: 'export function createEventBus() { ... }', endedAt: now() }); upsert(t1);
      const intro = { kind: 'text', id: turn.id + ':x1', text: '' };
      upsert(intro);
      for (const w of '我先确认一下当前的事件流实现，然后清理一个过期的缓存目录。'.match(/.{1,3}/g)) { if (aborted()) throw new Error('abort'); await wait(40); delta(intro, w); }
      const sh = { kind: 'tool', id: turn.id + ':t2', name: 'powershell', args: { command: 'git status --short' }, status: 'running', result: '', startedAt: now(), endedAt: null };
      upsert(sh); await wait(400); Object.assign(sh, { status: 'done', result: ' M src/chat/events.ts\n?? tmp-cache/', endedAt: now() }); upsert(sh);
      const approvalId = 'ap-' + turn.id;
      const ap = { kind: 'approval', id: turn.id + ':ap', approvalId, toolName: 'powershell', summary: 'Remove-Item -Recurse -Force E:/agent/harness/tmp-cache', decision: 'pending' };
      upsert(ap);
      touch(convId, { lastStatus: 'awaiting-approval' });
      const decision = await new Promise(r => st.approvals.set(approvalId, r));
      ap.decision = decision; upsert(ap);
      if (aborted()) throw new Error('abort');
      touch(convId, { lastStatus: 'running' });
      const rm = { kind: 'tool', id: turn.id + ':t3', name: 'powershell', args: { command: 'Remove-Item -Recurse -Force E:/agent/harness/tmp-cache' }, status: decision === 'deny' ? 'denied' : 'running', result: decision === 'deny' ? '用户拒绝了这次操作' : '', startedAt: now(), endedAt: null };
      upsert(rm);
      if (decision !== 'deny') { await wait(200); Object.assign(rm, { status: 'done', endedAt: now() }); upsert(rm); }
      const ed = { kind: 'tool', id: turn.id + ':t4', name: 'edit', args: { path: 'src/chat/events.ts', oldText: '…', newText: '…' }, status: 'running', result: '', startedAt: now(), endedAt: null };
      upsert(ed); await wait(200); Object.assign(ed, { status: 'done', result: 'Successfully replaced text in src/chat/events.ts', endedAt: now() }); upsert(ed);
      upsert({ kind: 'change', id: 'change:src/chat/events.ts', change: { path: 'src/chat/events.ts', line: 14, before: '', after: '', truncated: false, patch: PATCH, net: true } });
      const sa = { kind: 'subagent', id: turn.id + ':sa', agentId: 'a2', agentType: 'explore', description: '查找所有订阅事件总线的地方', status: 'running', summary: '', modelId: 'auto/glm-4.6', childTurns: [] };
      upsert(sa);
      for (const [i, p] of [['grep', 'subscribe'], ['read', 'src/chat/http.ts'], ['read', 'src/chat/bot/index.ts']].entries()) {
        await wait(250);
        sa.childTurns.push({ kind: 'tool', id: sa.id + ':' + i, name: p[0], args: p[0] === 'grep' ? { pattern: p[1], path: 'src' } : { path: p[1] }, status: 'done', result: '...', startedAt: now(), endedAt: now() });
        upsert(sa);
      }
      Object.assign(sa, { status: 'completed', summary: '共有 2 处订阅：http.ts 的 SSE 和 bot/index.ts 的推送。' }); upsert(sa);
      upsert({ kind: 'todo', id: 'todo', items: [{ text: '确认事件流实现', status: 'completed' }, { text: '清理缓存目录', status: 'completed' }, { text: '补充断线补发测试', status: 'in_progress' }, { text: '更新文档', status: 'pending' }] });
      const fin = { kind: 'text', id: turn.id + ':x2', text: '' };
      upsert(fin);
      for (const w of ANSWER.match(/[\s\S]{1,6}/g)) { if (aborted()) throw new Error('abort'); await wait(15); delta(fin, w); }
      turn.usage = { input: 21000, output: 1800, cacheRead: 12000, cacheWrite: 0, totalTokens: 22800, costUSD: 0.0034, contextTokens: 41000, contextWindow: 131072 };
      emit({ type: 'usage', conversationId: convId, turnId: turn.id, usage: turn.usage });
      turn.status = 'done';
    } catch {
      turn.status = 'aborted';
      blocks.push({ kind: 'notice', id: turn.id + ':ab', text: '已按你的要求停止。' });
    }
    turn.endedAt = now();
    emit({ type: 'turn', turn: JSON.parse(JSON.stringify(turn)) });
    touch(convId, { lastStatus: 'idle' });
  }

  const routes = {
    'GET /api/chat/bootstrap': () => ({ settings: st.settings, models: MODELS, conversations: [...st.convs.values()], recentProjects: ['E:/agent/harness', 'E:/agent/docs-site'], commands: COMMANDS, version: '0.2.0-mock' }),
    'POST /api/chat/conversations': b => {
      const id = 'c' + Date.now().toString(36);
      const c = { id, title: '新对话', project: b.project, modelId: b.modelId ?? null, mode: 'chat', permission: b.permission || st.settings.permission, thinking: st.settings.thinking, pinned: false, archived: false, origin: 'user', createdAt: now(), updatedAt: now(), lastStatus: 'idle', unread: false };
      st.convs.set(id, c); st.turns.set(id, []);
      emit({ type: 'conversation', conversation: c });
      return c;
    },
    'POST /api/chat/search': b => ({ hits: [...st.turns.entries()].flatMap(([cid, ts]) => ts.filter(t => t.userText.includes(b.query) || t.blocks.some(x => (x.text || '').includes(b.query))).map(t => ({ conversationId: cid, turnId: t.id, title: st.convs.get(cid)?.title || '', snippet: '…' + b.query + ' 出现在这轮对话里…', at: t.startedAt }))) }),
    'POST /api/chat/settings': b => { st.settings = { ...st.settings, ...b }; emit({ type: 'settings', settings: st.settings }); return st.settings; },
    'POST /api/chat/models/refresh': () => ({ models: MODELS }),
    'GET /api/chat/providers': () => ({ providers: st.providers, templates: [
      { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', api: 'openai-responses' },
      { id: 'anthropic', name: 'Anthropic', baseUrl: 'https://api.anthropic.com', api: 'anthropic-messages' },
      { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', api: 'openai-completions', models: ['deepseek-chat', 'deepseek-reasoner'] },
      { id: 'zhipu', name: '智谱', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', api: 'openai-completions' },
      { id: 'moonshot', name: 'Moonshot', baseUrl: 'https://api.moonshot.cn/v1', api: 'openai-completions' },
      { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', api: 'openai-completions' },
      { id: 'custom', name: '自定义', baseUrl: '', api: 'openai-completions' }] }),
    'POST /api/chat/providers/save': b => { const i = st.providers.findIndex(p => p.id === b.id); const p = { ...b, apiKey: b.apiKey ? 'sk-…' + String(b.apiKey).slice(-4) : '' }; if (i >= 0) st.providers[i] = p; else st.providers.push(p); return { providers: st.providers }; },
    'POST /api/chat/providers/delete': b => { st.providers = st.providers.filter(p => p.id !== b.id); return { providers: st.providers }; },
    'POST /api/chat/providers/test': () => ({ ok: true, detail: '200 OK，用时 312ms', models: ['gpt-4o-mini', 'gpt-4.1', 'o4-mini'] }),
    'POST /api/chat/files/suggest': b => ({ files: ['src/chat/events.ts', 'src/chat/http.ts', 'src/chat/engine.ts', 'src/chat/types.ts', 'docs/chat-v2.md', 'workbench/app.js', 'src/chat'].map(p => ({ path: p, kind: p.includes('.') ? 'file' : 'dir' })).filter(f => !b.query || f.path.toLowerCase().includes(String(b.query).toLowerCase())) }),
    'GET /api/chat/memory': () => ({ memory: st.memory, user: st.user, skills: [{ name: 'release-notes', description: '按仓库约定整理发布说明', source: 'runtime' }, { name: 'pdf-report', description: '生成 PDF 报告', source: 'E:/agent/codex/skills' }] }),
    'POST /api/chat/memory': b => { if (typeof b.memory === 'string') st.memory = b.memory; if (typeof b.user === 'string') st.user = b.user; return routes['GET /api/chat/memory'](); },
    'GET /api/chat/cron': () => ({ jobs: st.jobs }),
    'POST /api/chat/cron/save': b => { let j = st.jobs.find(x => x.id === b.id); if (j) Object.assign(j, b, { updatedAt: now() }); else { j = { id: 'job' + Date.now().toString(36), conversationId: null, nextRunAt: new Date(Date.now() + 3600e3).toISOString(), lastRunAt: null, lastStatus: null, createdAt: now(), updatedAt: now(), overlap: 'skip', timeoutMinutes: 30, ...b }; st.jobs.push(j); } emit({ type: 'cron', job: j }); return j; },
    'POST /api/chat/cron/delete': b => { st.jobs = st.jobs.filter(j => j.id !== b.id); return { ok: true }; },
    'POST /api/chat/cron/run': () => ({ ok: true }),
    'GET /api/chat/bot': () => ({ settings: st.bot, status: st.botStatus }),
    'GET /api/chat/assistant': () => ({ settings: st.assistant, home: 'E:/agent/assistant-home', digest: { enabled: st.assistant.digest.enabled, lastRunAt: null, lastStatus: null, nextRunAt: null }, projects: [{ name: 'harness', path: 'E:/agent/harness', conversations: 3, lastAt: ago(3) }] }),
    'POST /api/chat/assistant/settings': b => { st.assistant = { ...st.assistant, ...b, digest: { ...st.assistant.digest, ...(b.digest || {}) } }; return routes['GET /api/chat/assistant'](); },
    'POST /api/chat/assistant/digest/run': () => ({ run: { status: 'quiet', text: '[无新内容]' }, ...routes['GET /api/chat/assistant']() }),
    'POST /api/chat/assistant/conversations': () => {
      const id = 'a' + Date.now().toString(36);
      const c = { id, title: '新对话', project: 'E:/agent/assistant-home', modelId: null, mode: 'chat', permission: 'ask', thinking: st.settings.thinking, pinned: false, archived: false, origin: 'assistant:app', createdAt: now(), updatedAt: now(), lastStatus: 'idle', unread: false };
      st.convs.set(id, c); st.turns.set(id, []);
      emit({ type: 'conversation', conversation: c });
      return c;
    },
    'GET /api/chat/memory/entries': () => ({ targets: { user: { entries: [{ index: 0, text: '用户偏好先给结论', hash: 'a1' }] }, memory: { entries: [{ index: 0, text: 'Node 在 E:/agent/opencode/bin/node.exe', hash: 'b1' }] } }, reviewEnabled: false, lastRun: null }),
    'POST /api/chat/bot': b => { st.bot = { ...st.bot, ...b }; st.botStatus = { enabled: !!st.bot.enabled, channels: st.bot.channels.filter(c => c.enabled).map(c => ({ kind: c.kind, state: 'connecting', detail: '' })) }; emit({ type: 'bot', status: st.botStatus }); return { settings: st.bot, status: st.botStatus }; },
    'POST /api/folders': b => { const p = String(b.path || 'E:/').replace(/\\/g, '/').replace(/\/+$/, '') || 'E:'; const parent = /^[A-Za-z]:$/.test(p) ? null : p.slice(0, p.lastIndexOf('/')) || null; return { path: p.length === 2 ? p + '/' : p, parent, folders: ['agent', 'projects', 'notes'].map(n => ({ name: n, path: p + '/' + n })) }; },
    'POST /api/explorer/list': b => {
      const tree = { '': [['src', 'folder'], ['docs', 'folder'], ['tests', 'folder'], ['README.md', 'file'], ['package.json', 'file'], ['logo.png', 'file']], src: [['chat', 'folder'], ['cli.ts', 'file']], 'src/chat': [['events.ts', 'file'], ['http.ts', 'file'], ['types.ts', 'file']], docs: [['chat-v2.md', 'file']], tests: [] };
      return { entries: (tree[b.path] || []).map(([name, kind]) => ({ name, kind, path: (b.path ? b.path + '/' : '') + name })), nextOffset: null };
    },
    'POST /api/explorer/preview': b => b.path.endsWith('.png')
      ? { name: 'logo.png', path: b.path, size: PNG.length, kind: 'image', inline: true, native: true }
      : { name: b.path.split('/').pop(), path: b.path, size: 1234, kind: 'text', inline: true, native: true, text: b.path.endsWith('.ts') ? 'export function createEventBus() {\n  const listeners = new Set();\n  let seq = 0;\n  return { emit, subscribe };\n}\n' : '# 执衡 Harness\n\n本地优先的编码代理工作台。\n', truncated: false },
    'POST /api/explorer/open': () => ({ ok: true }),
    'POST /api/explorer/git': () => ({ repository: true, unstaged: PATCH.replace('@@', 'diff --git a/src/chat/events.ts b/src/chat/events.ts\n--- a/src/chat/events.ts\n+++ b/src/chat/events.ts\n@@'), staged: '', untracked: ['tmp-cache/'], truncated: false }),
  };

  async function api(method, path, body, res) {
    const cm = /^\/api\/chat\/conversations\/([^/]+)(?:\/(update|delete|send|abort|undo|compact))?$/.exec(path);
    if (cm) {
      const id = decodeURIComponent(cm[1]);
      const action = cm[2] || '';
      if (!st.convs.has(id)) return [404, { error: '对话不存在' }];
      if (!action && method === 'GET') return [200, { conversation: st.convs.get(id), turns: st.turns.get(id) }];
      if (method !== 'POST') return [405, { error: 'method not allowed' }];
      if (action === 'update') return [200, touch(id, body)];
      if (action === 'delete') { st.convs.delete(id); st.turns.delete(id); emit({ type: 'conversation_deleted', conversationId: id }); return [200, { ok: true }]; }
      if (action === 'abort') { for (const t of st.turns.get(id)) if (t.status === 'running') st.aborts.add(t.id); for (const [k, r] of st.approvals) { if (k.includes('u')) { r('deny'); st.approvals.delete(k); } } return [200, { ok: true }]; }
      if (action === 'compact') return [200, { ok: true }];
      if (action === 'undo') {
        const t = st.turns.get(id).find(x => x.id === body.turnId);
        if (t) { t.undone = true; emit({ type: 'turn', turn: t }); }
        return [200, { restored: ['src/chat/events.ts'], conflicts: ['src/chat/http.ts'] }];
      }
      if (action === 'send') {
        const running = st.turns.get(id).find(t => t.status === 'running');
        if (running) return [200, { turnId: running.id }];
        const turn = { id: 'u' + Date.now().toString(36), conversationId: id, userText: body.text, attachments: body.attachments || [], modelId: st.convs.get(id).modelId || st.settings.defaultModelId, status: 'running', blocks: [], usage: null, startedAt: now(), endedAt: null, undone: false };
        if (st.convs.get(id).title === '新对话') touch(id, { title: String(body.text).slice(0, 24) });
        void runTurn(id, turn);
        return [200, { turnId: turn.id }];
      }
    }
    const am = /^\/api\/chat\/approvals\/([^/]+)$/.exec(path);
    if (am && method === 'POST') {
      const r = st.approvals.get(decodeURIComponent(am[1]));
      if (!r) return [404, { error: '审批不存在或已处理' }];
      st.approvals.delete(decodeURIComponent(am[1]));
      r(body.decision);
      return [200, { ok: true }];
    }
    if (path === '/api/explorer/media' && method === 'POST') { res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': PNG.length }); res.end(PNG); return null; }
    const fn = routes[method + ' ' + path];
    if (!fn) return [404, { error: 'unknown route' }];
    return [200, fn(body)];
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', CSP);
    try {
      if (path.startsWith('/api/')) {
        if (req.headers.authorization !== 'Bearer ' + KEY) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'missing bearer capability' })); return; }
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : {};
        st.calls.push({ method: req.method, path, body });
        if (path === '/api/chat/events' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
          res.flushHeaders();
          const since = Number(body.since) || 0;
          for (const ev of st.events) if (ev.seq > since) res.write('data: ' + JSON.stringify(ev) + '\n\n');
          st.clients.add(res);
          const ping = setInterval(() => res.write(': ping\n\n'), 15000);
          // The request already ended when its body was read, so only the response reports the client going away.
          res.on('close', () => { clearInterval(ping); st.clients.delete(res); });
          return;
        }
        const out = await api(req.method, path, body, res);
        if (!out) return;
        res.writeHead(out[0], { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(out[1]));
        return;
      }
      let rel = path === '/' ? '/index.html' : path;
      if (rel.endsWith('/')) rel += 'index.html';
      const file = resolve(ROOT, '.' + decodeURIComponent(rel));
      if (!file.startsWith(ROOT + sep)) { res.writeHead(403); res.end(); return; }
      const data = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
      res.end(data);
    } catch (e) {
      if (!res.headersSent) { res.writeHead(e.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: String(e.message || e) })); }
    }
  });
  await new Promise(r => server.listen(port, '127.0.0.1', r));
  const actual = server.address().port;
  return {
    url: `http://127.0.0.1:${actual}`, state: st, emit,
    close: () => new Promise(r => { for (const c of st.clients) c.end(); server.closeAllConnections(); server.close(() => r()); }),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const s = await startMockServer({ port: Number(process.argv[2]) || 0 });
  console.log(`${s.url}/#key=${KEY}`);
}
