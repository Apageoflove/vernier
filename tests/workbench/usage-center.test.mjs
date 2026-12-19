/** Run the real settings helpers and usage section against an in-memory usage ledger, without browser downloads. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
const modules=process.env.TRUTINA_UI_MODULES||fileURLToPath(new URL('../../presentation/node_modules/',import.meta.url));
const {JSDOM}=createRequire(join(modules,'entry.cjs'))('jsdom');
import { createUsageCenterSection } from '../../src/chat/usage-center.ts';
import { usageLedger } from '../../src/chat/usage.ts';

/** Exercise the compiled component in a real DOM with an explicit horizontal layout measurement. */
const tick=()=>new Promise(resolve=>setImmediate(resolve));
const named=(root,label)=>[...root.querySelectorAll('button')].find(b=>b.textContent.trim()===label);
const byClass=(root,name)=>[...root.querySelectorAll('.'+name)];
const fire=node=>node.dispatchEvent(new node.ownerDocument.defaultView.Event('change',{bubbles:true}));
/** Load shared helpers first, as in index.html. Intercept only transport and the object URL sink. */
async function mount(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE turns(id TEXT, conversation_id TEXT, started_at TEXT, json TEXT); CREATE TABLE conversations(id TEXT, json TEXT)');
  const section = createUsageCenterSection({store:{db}}, () => new Date('2026-12-12T00:00:00Z'));
  const base = { conversationId:'c', turnId:'one', at:'2026-12-11T16:00:00.000Z', modelId:'demo/a', channel:'demo',
    agentId:'writer', input:5, cacheRead:2, cacheWrite:1, output:7, reasoningTokens:4, ttftMs:null, decodeMs:null, llmMs:null,
    toolMs:0, cost:1.25, currency:'USD', costSource:'gateway' };
  const ledger = usageLedger(db);
  const first = ledger.record(base);
  const second = ledger.record({ ...base, turnId:'-cmd', modelId:'  =SUM("a",2)', responseModel:'+route', agentId:'@writer',
    channel:'local', cacheRead:0, reasoningTokens:0, cost:0, currency:'CNY' });
  ledger.record({ ...base, modelId:'<img src=x>', channel:'local', reasoningTokens:undefined, cost:null, currency:null });
  const calls = [], downloads = [];
  const H = { state:{}, api:{ insightsGet: async (key, params) => {
    calls.push([key, params]); return section.get(new URLSearchParams(params));
  } } };
  const dom=new JSDOM('<main></main>',{url:'https://workbench.invalid/',runScripts:'outside-only',pretendToBeVisual:true});
  const w=dom.window;
  t.after(()=>w.close());
  Object.assign(w,{H,structuredClone,Blob});
  w.HTMLDialogElement.prototype.showModal=function(){this.open=true};
  w.HTMLAnchorElement.prototype.click=function(){assert.match(this.download,/^usage-.*\.csv$/)};
  Object.defineProperty(w.HTMLElement.prototype,'scrollWidth',{get(){return 848}});
  w.URL.createObjectURL=b=>{downloads.push(b);return 'blob:preview'};
  w.URL.revokeObjectURL=()=>{};
  for(const file of ['ui.js','workspace.js'])w.eval(readFileSync(new URL('../../workbench/'+file,import.meta.url),'utf8'));
  H.state.settings={};H.settings.open('usage-center');
  await tick();
  const root=w.document.querySelector('.usage-center');assert.ok(root);
  return { root, calls, downloads, first, second, H, section, db };
}

test('settings mounts five reconcilable cards, daily trend, 371 cells, channel SVG and the native Agent disclosure tree', async t => {
  const { root, calls } = await mount(t);
  assert.equal(calls[0][0], 'usage-center');
  const cards = byClass(root,'uc-metric').map(n => n.textContent);
  assert.equal(cards.length,5);
  assert.match(cards[0],/￥/);
  named(root,'请求').click();await tick();
  assert.equal(root.querySelectorAll('.uc-requests tbody tr').length,3);
  named(root,'规则').click();await tick();
  assert.ok(root.querySelector('.money-options'));
  named(root,'用量').click();await tick();
  for (const label of ['费用','多币种','USD','CNY','1.25','缺价','实报零']) assert.ok(cards[0].includes(label), cards[0]);
  assert.match(cards[1],/Token.*43/);
  assert.match(cards[2],/缓存读取.*4.*未上报/);
  assert.match(cards[3],/推理 Token.*4.*实报零.*未上报/);
  assert.match(cards[4],/请求数.*3/);
  assert.equal(byClass(root,'uc-week').length,53);
  assert.equal(byClass(root,'uc-day').length,371);
  assert.equal(byClass(root,'uc-trend').length,1);
  const ring = byClass(root,'uc-ring')[0];
  assert.equal(ring.namespaceURI,'http://www.w3.org/2000/svg');
  const arcs = [...ring.querySelectorAll('[stroke-dasharray]')];
  assert.equal(arcs.length,2);
  assert.ok(Math.abs(arcs.reduce((n,arc) => n + parseFloat(arc.getAttribute('stroke-dasharray')),0) - 100) < 0.001);
  const agents = byClass(root,'uc-agent');
  assert.equal(agents.length,2);
  assert.ok(agents.every(n => n.matches('details') && n.children[0].matches('summary')));
  assert.ok(agents.some(n => n.textContent.includes('writer') && n.textContent.includes('<img src=x>')));
  assert.ok(!root.querySelector('img'));
});

test('changing a filter updates charts and downloads exactly the displayed snapshot with quoted, formula-safe CSV', async t => {
  const { root, calls, downloads, first, second } = await mount(t);
  const channel = root.querySelector('select[name=channel]');
  channel.value = 'local';
  fire(channel);
  await tick();
  assert.equal(new URLSearchParams(calls.at(-1)[1]).get('channel'), 'local');
  assert.match(byClass(root,'uc-metric')[1].textContent,/Token.*28/);
  assert.equal(byClass(root,'uc-ring')[0].querySelectorAll('[stroke-dasharray]').length,1);
  named(root,'导出 CSV').click();
  assert.equal(calls.length,2);
  const csv = await downloads[0].text();
  const lines = csv.trimEnd().split('\r\n');
  assert.equal(lines.length,3);
  assert.ok(csv.includes(second.id) && !csv.includes(first.id));
  for (const value of ["'-cmd", "'+route", "'@writer", "'  =SUM(\"\"a\"\",2)"]) assert.ok(csv.includes(value), csv);
  assert.ok(csv.includes('"13"') && csv.includes('"15"') && csv.includes('"0"') && csv.includes('"未上报"') && csv.includes('"缺价"'));
});

test('late or failed filters never export stale data and an empty retry renders a safe zero state', async t => {
  const { root, H, section } = await mount(t);
  const pending = [];
  H.api.insightsGet = () => new Promise((resolve,reject) => pending.push({resolve,reject}));
  const model = root.querySelector('select[name=model]');
  model.value = 'demo/a'; fire(model);
  await tick();assert.ok(named(root,'导出 CSV').disabled);
  model.value = '<img src=x>'; fire(model);
  pending[1].resolve(section.get(new URLSearchParams('model=%3Cimg+src%3Dx%3E')));
  await tick();
  pending[0].resolve(section.get(new URLSearchParams('model=demo%2Fa')));
  await tick();
  assert.match(byClass(root,'uc-metric')[0].textContent,/缺价/);
  assert.ok(!byClass(root,'uc-metric')[0].textContent.includes('USD'));
  fire(model);
  pending[2].reject(new Error('offline'));
  await tick();
  assert.ok(named(root,'导出 CSV').disabled);
  assert.match(root.textContent,/读取失败/);
  named(root,'刷新').click();
  pending[3].resolve(section.get(new URLSearchParams('model=unknown')));
  await tick();
  assert.match(root.textContent,/暂无/);
  assert.ok(!root.textContent.includes('NaN'));
  assert.ok(named(root,'导出 CSV').disabled);
});

test('53-week calendar exposes a focusable horizontal scroll region and non-shrinking week columns', async t => {
  const { root } = await mount(t);
  const calendar = byClass(root, 'uc-calendar')[0];
  assert.equal(calendar.getAttribute('tabindex'),'0');
  assert.equal(calendar.scrollLeft, calendar.scrollWidth, 'initial scroll requests the latest days on narrow screens');
  assert.equal(calendar.children.length,53);
  assert.ok([...calendar.children].every(column => column.children.length === 7));
  const css = readFileSync(new URL('../../workbench/usage-center.css', import.meta.url),'utf8');
  const rules = new Map([...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)].map(([,s,b]) => [s.trim().split(/\s+/).at(-1), b]));
  assert.match(rules.get('.uc-calendar'), /overflow-x\s*:\s*(auto|scroll)/);
  assert.match(rules.get('.uc-week'), /(?:flex-shrink\s*:\s*0|flex\s*:\s*\d+\s+0\s+\d+)/);
});

test('historical turns without step records never display as zero measured requests in any chart', async t => {
  const { root, db } = await mount(t);
  db.prepare('INSERT INTO turns VALUES (?, ?, ?, ?)').run('prior','c','2026-12-10T00:00:00Z',
    JSON.stringify({modelId:'old',usage:{input:10,output:3,costUSD:0}}));
  const model = root.querySelector('select[name=model]');
  model.add(new root.ownerDocument.defaultView.Option('old','old'));model.value = 'old';
  fire(model);
  await tick();
  assert.match(byClass(root,'uc-metric')[4].textContent, /未上报/);
  assert.match(byClass(root,'uc-agent')[0].textContent, /请求数未上报/);
  assert.ok(!root.textContent.includes('0 次请求'));
  assert.match(byClass(root,'uc-day').find(n => n.title.startsWith('2026-12-10')).title, /请求数未上报/);
});
