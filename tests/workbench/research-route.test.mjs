import { test } from 'node:test';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { startWorkbench } from '../../src/workbench/server.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { createChatEngine } from '../../src/chat/engine.ts';
import { createEventBus, defaultSettings, openChatStore } from '../../src/chat/store.ts';
import { createWorktrees } from '../../src/chat/worktrees.ts';
import { findGit } from '../../src/platform.ts';
const key = randomBytes(32).toString('hex');
const previousSecret = process.env.HARNESS_RESEARCH_APPROVAL_SECRET;
process.env.HARNESS_RESEARCH_APPROVAL_SECRET = key;
const { researchService } = await import('../../src/chat/research-service.ts');
if (previousSecret === undefined) delete process.env.HARNESS_RESEARCH_APPROVAL_SECRET;
else process.env.HARNESS_RESEARCH_APPROVAL_SECRET = previousSecret;

import { fauxProvider, fauxAssistantMessage, fauxToolCall } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
function catalog(faux) {
  const info = { id: 'faux/faux-1', label: 'Faux', source: 'custom', providerId: 'faux', api: 'openai-completions', toolCall: true,
    reasoning: false, vision: false, contextWindow: 128000, maxOutputTokens: 4096, pricing: null };
  return {
    list: () => [info], get: (id) => (id === info.id ? info : null), refresh: async () => [info], pick: () => info,
    register: async (runtime) => {
      const r = runtime;
      r.registerNativeProvider(faux.provider);
      return r.getModel('faux', 'faux-1');
    },
    listProviders: () => [], saveProvider: async () => {}, deleteProvider: async () => {},
    testProvider: async () => ({ ok: true, detail: '', models: [] }), start() {}, stop() {},
  };
}


const git = findGit();
for (const kind of ['positive', 'noncheck', 'nonzero', 'zero', 'denied']) {
  test(`Workbench research dispatch: ${kind}`, { skip: !git, timeout: 30_000 }, async () => {
    const realFetch = globalThis.fetch;
    const root = mkdtempSync(join(process.env.HARNESS_TEST_TMP ?? tmpdir(), 'trutina-dispatch-proof-'));
    const runtime = join(root, 'runtime');
    const project = join(root, 'project');
    const index = Number(process.env.GIT_CONFIG_COUNT ?? 0);
    const changes = {
      HARNESS_DATA_ROOT: root,
      HARNESS_RESEARCH_APPROVAL_SECRET: key,
      PATH: dirname(process.execPath) + delimiter + (process.env.PATH ?? ''),
      GIT_CONFIG_COUNT: String(index + 1),
      [`GIT_CONFIG_KEY_${index}`]: 'safe.directory',
      [`GIT_CONFIG_VALUE_${index}`]: root.replaceAll('\\', '/') + '/*',
    };
    const previous = Object.fromEntries([...Object.keys(changes), 'NODE_TEST_CONTEXT'].map(name => [name, process.env[name]]));
    Object.assign(process.env, changes);
    delete process.env.NODE_TEST_CONTEXT;
    globalThis.fetch = () => { throw new Error('Fixture cannot reach external providers'); };
    const gitRun = (cwd, ...args) => execFileSync(git, ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
    let engine, store, board;
    try {
      mkdirSync(project);
      gitRun(project, 'init', '-q', '-b', 'main');
      execFileSync(git, ['-C', project, 'fast-import', '--quiet'], {
        input: 'commit refs/heads/main\ncommitter Fixture <fixture@example.invalid> 1000000000 +0000\ndata 4\nbase\nM 100644 inline baseline.txt\ndata 5\nbase\n\ndone\n',
      });
      gitRun(project, 'restore', '--source=HEAD', '--staged', '--worktree', '.');
      mkdirSync(runtime);
      const bus = createEventBus();
      store = openChatStore(runtime);
      const settings = defaultSettings();
      const faux = fauxProvider({provider:'faux',api:'faux',tokensPerSecond:5000,models:[{id:'faux-1',input:['text']}]});
      const research = researchService(store, () => manager, id => engine.extensionContext(id),
        (id, work) => engine.runResearchAdvance(id, work));
      engine = createChatEngine({runtime, store, bus, models:catalog(faux), settings:() => settings, extensions:[research.extension]});
      const manager = createWorktrees(store.db,engine,runtime,() => settings.protectedRoots);
      const session = engine.createConversation({project,permission:'auto-edit',mode:'code',modelId:'faux/faux-1'});
      const scope = {projectId:research.options.resolveProject(session.id,{}),sessionId:session.id,runId:'faux-proof'};
      const flow = research.options.store;
      const candidates = ['one','two'].map(id => ({id,title:id,rationale:'固定夹具',conditions:'本机',tradeoff:'无',evidence:[{kind:'experiment',source:'夹具',observedAt:'2026-12-06',finding:'固定输入'}]}));
      const trial = {status:'passed',isolation:'synthetic',version:'v1',steps:'预置',result:'可调度',gaps:'夹具预置',evidence:['fixture']};
      flow.start(scope,'验收真实写入与测试',{input:'固定输入',budget:'本地',acceptance:'独立检查通过'});
      flow.alternatives(scope,candidates);
      for(const {id} of candidates) flow.recordTrial(scope,id,trial);
      const plan=flow.submitPlan(scope,{recommendation:'one',rationale:'可核对',scope:'隔离工作树',acceptance:'Node 测试通过',resources:'Node',rollback:'丢弃夹具',markdown:'# 示例方案',writePaths:['result.txt','check.test.mjs','other.txt']}).plans.at(-1);
      board = await startWorkbench({}, {port: 0, chat: {engine, bus, research: research.options, models: catalog(faux), settings: {get: () => settings}}});
      const base = new URL(board.url);
      const token = new URLSearchParams(base.hash.slice(1)).get('key');
      const request = (suffix, body, action) => {
        const stamp=Date.now();
        const proof=`${stamp}.${createHmac('sha256',key).update(JSON.stringify([scope.sessionId,scope.runId,action,plan.digest,stamp])).digest('hex')}`;
        return realFetch(new URL(`/api/chat/conversations/${scope.sessionId}/research/${scope.runId}/${suffix}`,base),{
          method: body === undefined ? 'GET' : 'POST', body: body === undefined ? undefined : JSON.stringify(body),
          headers:{authorization:`Bearer ${token}`,origin:base.origin,'content-type':'application/json',...(action ? {'x-trutina-research-approval':proof} : {})},
          signal: AbortSignal.timeout(20000),
        });
      };
      assert.equal((await request('decision',{decision:'approve', digest:plan.digest})).status,403);
      assert.equal((await request('decision',{decision:'approve', digest:plan.digest},'approve')).status,200);
      const shell=process.platform==='win32'?'powershell':'bash';
      const tasks = [
        {id:'writer',role:'implement',mode:'write',dependsOn:[],tools:['write'],writePaths:['result.txt','check.test.mjs'],goal:'生成结果和测试',acceptance:'result.txt 为 42'},
        {id:'verify',role:'verify',mode:'verify',dependsOn:['writer'],tools:[shell],goal:'运行测试',acceptance:'测试通过'}
      ];
      if (kind === 'positive') {
        faux.setResponses([
          fauxAssistantMessage(fauxToolCall('research_workflow', { action: 'graph', workflowId: scope.runId,
            data: { digest: plan.digest, tasks } }), { stopReason: 'toolUse' }),
          fauxAssistantMessage('请从调研栏派发。'),
        ]);
        await engine.runToCompletion(session.id, { text: '登记已批准方案的任务图。' });
        assert.deepEqual(flow.get(scope).tasks.map(item => item.status), ['waiting', 'waiting']);
      } else {
        flow.submitGraph(scope, plan.digest, tasks);
      }
      const testText="import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\ntest('result', () => assert.equal(readFileSync('result.txt','utf8'),'42'));\n";
      const checkText = kind === 'zero' ? "import { test } from 'node:test'; test.skip('empty check', () => {});" : kind === 'nonzero' ? testText.replace("'42'));", "'99'));") : testText;
      let approvals=0;
      const off=bus.subscribe(event => {
        if(event.type!=='block') return;
        if(event.block.kind!=='approval') return;
        if(event.block.decision!=='pending') return;
        approvals++;
        const {approvalId}=event.block;
        queueMicrotask(() => engine.resolveApproval(approvalId,kind === 'denied' ? 'deny' : 'allow'));
      });
      faux.setResponses([
        fauxAssistantMessage([fauxToolCall('write',{path:'result.txt',content:'42'}),fauxToolCall('write',{path:'check.test.mjs',content:checkText}),fauxToolCall('write',{path:'other.txt',content:'outside task assignment'})],{stopReason:'toolUse'}),
        fauxAssistantMessage('PASS 写入结束'),
        fauxAssistantMessage(fauxToolCall(shell,{command:kind === 'noncheck' ? 'echo synthetic-check-only' : 'node --test check.test.mjs'}),{stopReason:'toolUse'}),
        fauxAssistantMessage('PASS 验收结束')
      ]);
      assert.equal((await request('advance',{digest:'f'.repeat(64)})).status,409);
      const response = await request('advance',{digest:plan.digest},'advance');
      assert.equal(response.status,200,await response.text());
      const get = await request('acceptance');
      assert.equal(get.status,200);
      const projection = await get.json();
      assert.equal(projection.status,flow.get(scope).status);
      off();
      const workflow=flow.get(scope);
      const receipts=workflow.tasks.map(({task,status,receipt}) => ({task:task.id,status,receipt}));
      const workspace=receipts[0].receipt?.handoff.artifacts[0];
      const resultPath=workspace ? join(workspace,'result.txt') : null;
      const summary={workflow:workflow.status,approvals,originalProjectUnchanged:gitRun(project,'status','--porcelain')==='',result:resultPath ? (existsSync(resultPath) ? readFileSync(resultPath,'utf8') : null) : null,otherWrite:workspace ? existsSync(join(workspace,'other.txt')) : null,receipts};
      assert.deepEqual(receipts.map(item => item.status), ['passed', kind === 'positive' ? 'passed' : 'failed']);
      assert.equal(summary.result,'42');
      assert.equal(summary.originalProjectUnchanged,true);
      assert.equal(summary.otherWrite,false,'Only the task write domain may be written');
      assert.equal(summary.workflow,kind === 'positive' ? 'completed' : 'blocked');
      assert.equal(approvals, 1, 'A user-visible shell approval must be requested even in auto-edit');
      if (kind === 'positive') assert.match(receipts[1].receipt.handoff.evidence.join(' '), /pass\s+1/);
    } finally {
      await board?.close();
      await engine?.close();
      store?.db.close();
      globalThis.fetch = realFetch;
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    }
  });
}
