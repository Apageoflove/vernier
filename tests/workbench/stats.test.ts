/** Usage-dock formatting and DOM behaviour from workbench/stats.js, loaded the way the browser loads it. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('../../workbench/stats.js', import.meta.url), 'utf8');
const window: { H?: { statsLogic?: any } } = {};
new Function('window', source)(window);
const L = window.H!.statsLogic;

const summary = (over: Record<string, unknown> = {}) => ({
  conversationId: 'c', turns: 5, steps: 101, input: 1_300_000, cacheRead: 11_300_000, cacheWrite: 100_000, output: 106_000,
  llmMs: 162_000, toolMs: 45_200, ttftMs: 80_800, ttftSteps: 101, decodeMs: 906_000, decodeTokens: 106_000,
  costs: [{ currency: 'CNY', amount: 1.3125, estimated: false }], unpricedSteps: 0, unpricedTurns: 0,
  context: { usedTokens: 167_772, contextWindow: 1_048_576, windowKnown: true, systemTokens: 8000, toolsTokens: 12000, messageTokens: 147_772 },
  byTurn: [], ...over,
});

test('token counts stay exact below a thousand and compact above', () => {
  assert.deepEqual([0, 517, 999, 1000, 12_200, 517_000, 1_200_000, 12_900_000].map(L.formatTokens),
    ['0', '517', '999', '1000', '1.2万', '51.7万', '120万', '1290万']);
  assert.equal(L.formatDuration(45_200), '45.2 秒');
  assert.equal(L.formatDuration(162_000), '2 分 42 秒');
  assert.equal(L.formatDuration(null), '—');
  assert.deepEqual([117.4, 20, 9.44].map(L.formatTps), ['117', '20', '9.4']);
  assert.deepEqual([800, 12_400].map(L.formatLatencySeconds), ['0.8', '12']);
});

test('billed input counts uncached, cache read and cache write; no billed input means no rate', () => {
  assert.equal(L.billedInput({ input: 10, cacheRead: 90, cacheWrite: 100 }), 200);
  assert.equal(L.cacheHitPercent({ input: 10, cacheRead: 90, cacheWrite: 0 }), 90);
  assert.equal(L.cacheHitPercent({ input: 10, cacheRead: 90, cacheWrite: 100 }), 45);
  assert.equal(L.cacheHitPercent({ input: 0, cacheRead: 0, cacheWrite: 0 }), null);
  assert.equal(L.sessionHitRate({ input: 0, cacheRead: 0, cacheWrite: 0 }), '—');
  assert.equal(L.sessionHitRate({ input: 103, cacheRead: 897, cacheWrite: 0 }), '89.7%');
});

test('the dock reports tokens, money and context for a metered conversation', () => {
  const v = L.view(summary(), null);
  assert.equal(v.meter, '5 轮 · 101 步 · 117 tok/s');
  assert.equal(v.tokens, '1280.6万 tok · 复用 89%');
  assert.equal(v.money, 'CNY 1.3125 · 复用 89.0% · 新增输入 130万 · 缓存读 1130万 · 缓存写 10万 · 输出 10.6万');
  assert.equal(v.ring.text, '16%');
  assert.equal(v.ring.known, true);
  assert.equal(v.meterTitle, '模型 2 分 42 秒 · 工具 45.2 秒 · 首 token 0.8 秒');
  assert.match(v.moneyTitle, /缓存读 1130万 · 缓存写 10万/);
});

test('live throughput wins while streaming, and a conversation without usage hides every group', () => {
  assert.equal(L.view(summary(), { tokensPerSecond: 42.2 }).meter, '5 轮 · 101 步 · 42 tok/s');
  const fresh = L.view(summary({ turns: 0, steps: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, decodeMs: 0, decodeTokens: 0, costs: [], ttftSteps: 0, context: null }), null);
  assert.deepEqual([fresh.meter, fresh.tokens, fresh.money, fresh.ring], [null, null, null, null]);
  assert.equal(L.view(null, null), null);
});

test('a step without a price is counted, not silently treated as zero', () => {
  const unpriced = L.view(summary({ costs: [], unpricedSteps: 3 }), null);
  assert.equal(unpriced.money.startsWith('复用 89.0%'), true);
  assert.match(unpriced.moneyTitle, /3 步没有价格，未计入合计/);
  const mixed = L.view(summary({ costs: [{ currency: 'USD', amount: 0.01, estimated: true }], unpricedSteps: 1 }), null);
  assert.equal(mixed.money.startsWith('≈USD 0.0100 + · '), true);
  assert.match(mixed.moneyTitle, /≈USD 0\.0100（含目录估价）/);
});

test('mixed currencies keep a measured zero and never round a dust charge away', () => {
  const v = L.view(summary({ costs: [{ currency: 'USD', amount: 0, estimated: false },
    { currency: 'EUR', amount: 0.000002, estimated: true }, { currency: 'CAD', amount: 0.0000625, estimated: false }], unpricedTurns: 1 }), null);
  assert.ok(v.money.includes('USD 0.0000 + ≈EUR 0.000002 + CAD 0.0000625 +'), v.money);
  assert.equal(L.formatMoney({ currency: 'USD', amount: 0, estimated: false }), 'USD 0.0000');
  assert.equal(L.formatMoney({ currency: 'EUR', amount: 0.000002, estimated: true }), '≈EUR 0.000002');
  assert.equal(L.formatMoney({ currency: 'CNY', amount: 1.3125, estimated: false }), 'CNY 1.3125');
  assert.equal(L.formatCosts({ costs: [], unpricedSteps: 2 }), '');
});

test('context bar segments split the used share and drop empty parts', () => {
  const ring = { pct: 20, parts: [{ key: 'system', tokens: 10 }, { key: 'tools', tokens: 0 }, { key: 'messages', tokens: 30 }] };
  assert.deepEqual(L.segments(ring), [{ key: 'system', width: 5 }, { key: 'messages', width: 15 }]);
  assert.equal(L.contextPercent({ usedTokens: 2_000_000, contextWindow: 1_000_000 }), 100);
});

test('an unknown context window shows no percentage and no bar', () => {
  const unknown = L.view(summary({ context: { usedTokens: 900, contextWindow: null, windowKnown: false, systemTokens: 0, toolsTokens: 0, messageTokens: 900 } }), null);
  assert.equal(unknown.ring.text, '—');
  assert.equal(unknown.ring.known, false);
  assert.equal(unknown.ring.used, 900);
  assert.deepEqual(L.segments(unknown.ring), []);
});

test('per-turn speed label', () => {
  assert.equal(L.turnSpeed({ ttftMs: 800, ttftSteps: 1, decodeMs: 3000, decodeTokens: 60 }), '首 token 0.8 秒 · 20 tok/s');
  assert.equal(L.turnSpeed({ ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0 }), '');
});

test('turns recorded before step rows keep their tokens and report unknown timing', () => {
  const v = L.view(summary({ steps: null, llmMs: null, toolMs: null, unpricedTurns: 2 }), null);
  assert.match(v.meter, /5 轮 · — 步/);
  // Step timing is unknown, but first-token latency still comes from the steps that did report one.
  assert.equal(v.meterTitle, '模型 — · 工具 — · 首 token 0.8 秒');
  assert.match(v.money, /CNY 1\.3125 \+/);
  assert.match(v.moneyTitle, /2 轮没有价格，未计入合计/);
  assert.match(v.tokens, /1280\.6万 tok/);
});

test('the dock names each stage, marks estimates, missing prices and today’s total', () => {
  const v = L.view(summary({ todayTokens: 3400, stages: [{ stage: 'main', tokens: 200, costs: [{ currency: 'USD', amount: 0.1, estimated: false }], unpriced: false },
    { stage: 'child', tokens: 1000, costs: [{ currency: 'USD', amount: 0.2, estimated: true }], unpriced: true }, { stage: 'review', tokens: 40, costs: [], unpriced: true }] }), null);
  assert.match(v.tokens, /今日 3400/);
  assert.match(v.moneyTitle, /主轮：200 tok · USD 0\.1000/);
  assert.match(v.moneyTitle, /子代理：1000 tok · ≈USD 0\.2000（部分未计价）/);
  assert.match(v.moneyTitle, /复盘：40 tok · 暂无价格/);
});

test('cache stats distinguish a measured zero from an unknown rate and label observed drops', () => {
  const unknown = L.view(summary({ prefixCache: { hitRate: null, observedDrops: 0, unknownCompactions: 1, compactions: [] } }), null);
  assert.equal(unknown.tokens, '1280.6万 tok');
  assert.match(unknown.money, /前缀复用 未知.*压缩后前缀回落 未知（另有 1 次无法比对）/);
  const measured = L.view(summary({ prefixCache: { hitRate: 0, observedDrops: 1, unknownCompactions: 1,
    compactions: [{ outcome: 'observed-drop' }, { outcome: 'unknown' }] } }), null);
  assert.match(measured.tokens, /复用 0%/);
  assert.match(measured.money, /前缀复用 0\.0%.*压缩后前缀回落 1（另有 1 次无法比对）/);
  assert.match(measured.moneyTitle, /回落次数只统计压缩前后都有可比请求的压缩/);
});

/* ---------- DOM: the fake below mirrors only what stats.js touches ---------- */
function node(tag: string, props: any = {}, ...children: any[]): any {
  return { tag, props, children: children.flat(Infinity), textContent: props?.text ?? '', dataset: {},
    classList: { add() {}, toggle() {} }, setAttribute() {}, addEventListener() {}, showModal() {},
    append(...nodes: any[]) { this.children.push(...nodes); }, replaceChildren(...nodes: any[]) { this.children = nodes; } };
}
const find = (root: any, predicate: (element: any) => boolean): any => predicate(root) ? root
  : root.children.map((child: any) => find(child, predicate)).find(Boolean);
function domFixture(usage: () => any) {
  const composer = node('div'), body = node('body');
  const document = { body, getElementById: () => composer, createElementNS: (_ns: string, tag: string) => node(tag), querySelector: () => null };
  const events: Record<string, (event: any) => void> = {};
  const H = { h: node, state: { currentId: 'c' }, fmt: { time: () => '' }, icon: () => node('svg'), api: { usage: async () => usage() } };
  const browser = { H, addEventListener: (type: string, listener: (event: any) => void) => { events[type] = listener; } };
  new Function('window', 'document', 'CSS', source)(browser, document, { escape: (value: string) => value });
  return { H, composer, body, events };
}

test('an open bill dialog refreshes both totals and rows when the gateway resolves the cost', async () => {
  const bill = (amount: number, estimated: boolean) => {
    const costs = [{ currency: 'USD', amount, estimated }];
    return summary({ costs, context: null, byTurn: [summary({ costs })] });
  };
  const { H, composer, body, events } = domFixture(() => bill(0.01, true));
  (H as any).stats.sync();
  await Promise.resolve();
  find(composer, el => Boolean(el.props?.class?.includes('stats-cost-entry'))).props.onclick();
  const dialog = find(body, el => el.tag === 'dialog');
  const amount = (section: string) => find(dialog, el => el.tag === section).children[0].children.at(-1).textContent;
  assert.equal(amount('tbody'), '≈USD 0.0100');
  assert.equal(amount('tfoot'), '≈USD 0.0100');
  assert.equal(find(dialog, el => el.props?.class === 'stats-dialog-note').hidden, false);

  events['harness:event']({ detail: { type: 'usage_step', conversationId: 'c', summary: bill(0, false) } });
  assert.equal(find(body, el => el.tag === 'dialog'), dialog);
  assert.equal(amount('tbody'), 'USD 0.0000');
  assert.equal(amount('tfoot'), 'USD 0.0000');
  assert.equal(find(dialog, el => el.props?.class === 'stats-dialog-note').hidden, true);
});

test('the bill dialog header names the table columns and marks unpriced scopes in a note', async () => {
  const { H, composer, body } = domFixture(() => summary({ costs: [], unpricedSteps: 2, unpricedTurns: 1, context: null, byTurn: [summary({ costs: [], unpricedSteps: 1 })] }));
  (H as any).stats.sync();
  await Promise.resolve();
  find(composer, el => Boolean(el.props?.class?.includes('stats-cost-entry'))).props.onclick();
  const dialog = find(body, el => el.tag === 'dialog');
  const head = find(dialog, el => el.tag === 'thead');
  assert.deepEqual(head.children[0].children.map((cell: any) => cell.props.text),
    ['轮次', '开始时间', '模型', '步数', '新增输入', '缓存读', '缓存写', '输出', '首 token', '速度', '费用']);
  const note = find(dialog, el => el.props?.class === 'stats-dialog-note');
  assert.equal(note.hidden, false);
  assert.match(note.textContent, /2 步没有价格，未计入合计。 1 轮没有价格，未计入合计。/);
  assert.equal(find(dialog, el => el.tag === 'tfoot').children[0].children.at(-1).textContent, '—');
});

test('the context button reports its expanded state and the dock stays hidden without usage', async () => {
  const { H, composer } = domFixture(() => summary());
  (H as any).stats.sync();
  await Promise.resolve();
  const ringBtn = find(composer, el => Boolean(el.props?.class?.includes('stats-ctx')));
  assert.equal(ringBtn.props['aria-expanded'], 'false');
  assert.equal(ringBtn.props['aria-haspopup'], 'dialog');
  const dock = find(composer, el => Boolean(el.props?.class?.includes('stats-dock')));
  assert.equal(dock.props.role, 'status');
  assert.equal(dock.props['aria-label'], '用量与费用');
  assert.equal(dock.props.hidden, true);
});
