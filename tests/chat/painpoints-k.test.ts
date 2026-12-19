import assert from 'node:assert/strict';
import {test} from 'node:test';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpRoot} from '../helpers/platform.ts';
import {routeSkills,currentIndex} from '../../src/chat/skill-router.ts';
import {buildSystemPrompt} from '../../src/chat/prompts.ts';
import {defaultSettings} from '../../src/chat/store.ts';
import {McpHost} from '../../src/chat/mcp-host.ts';
import {createPlugins} from '../../src/plugins/market.ts';
import type {ConversationContext,Conversation} from '../../src/chat/types.ts';

const scratch=()=>mkdtempSync(join(tmpRoot,'accept-k-'));
const mcpProgram=`import {createInterface} from 'node:readline';import {appendFileSync} from 'node:fs';appendFileSync(process.argv[2],'start\\n');
const tools=Array.from({length:80},(_,i)=>({name:'op_'+i,description:'Inspect record '+i,inputSchema:{type:'object',description:'DEFINITION_'+i+' '+('x'.repeat(1000))}}));
for await(const line of createInterface({input:process.stdin})){const m=JSON.parse(line);if(m.id==null)continue; const result=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'demo',version:'1'}}:m.method==='tools/list'?{tools}:{content:[{type:'text',text:'ok'}]};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result}));}`;

test('K1 bilingual activation matrix covers overlap, negatives, full description and explicit selection',t=>{
  const root=scratch();t.after(()=>rmSync(root,{recursive:true,force:true}));
  const options={externalRoots:[]};
  function skill(name:string,desc:string,triggers='') {
    const dir=join(root,'chat','skills',name);mkdirSync(dir,{recursive:true});
    writeFileSync(join(dir,'SKILL.md'),`---\nname: ${name}\ndescription: ${desc}\n${triggers?'triggers: '+triggers+'\n':''}---\nMarker ${name}`);
  }
  skill('alpha','共享用途','[核对账簿, "invoice"]');skill('beta','共享用途','[收据, bug]');skill('spectral','光谱校准');skill('cc-docx','操作文档');skill('cc-pdf','处理格式');skill('cc-xlsx','工作簿');skill('principle-example','恒常规则','invoice');
  const examples:[string,string[]][]=[['请核对账簿',['alpha']],['check an invoice',['alpha']],['请处理收据',['beta']],['fix a bug',['beta']],['请完成光谱校准',['spectral']],['请编辑 Word 文件',['cc-docx']],['export PDF',['cc-pdf']],['不要生成 PDF，只要纯文本',[]],['one word only',[]],['debugger terminology',[]],['markdown 表格',[]],['发票以外的闲聊',[]],['/skill principle-example',['principle-example']]];
  for(const [text,want] of examples) assert.deepEqual(routeSkills(root,text,[],options).selected.map(c=>c.name),want,text);
  assert.ok(!currentIndex(root,128000,options).includes('principle-example'));
  const external=join(root,'external'),other=join(external,'cc-file-reading');mkdirSync(other,{recursive:true});
  writeFileSync(join(other,'SKILL.md'),'---\nname: cc-file-reading\ndescription: Host upload directory.\ntriggers: [quartzproof]\n---\nOther host.');
  const library={externalRoots:[external]};
  assert.deepEqual(routeSkills(root,'quartzproof',[],library).selected,[]);
  assert.deepEqual(routeSkills(root,'/skill cc-file-reading',[],library).selected.map(s=>s.name),['cc-file-reading']);
});

test('K2 discovery is lazy, pages names, scopes schema, measures cost and enforces switches',async t=>{
 const root=scratch(),runtime=join(root,'runtime'),pkg=join(root,'pkg'),marker=join(root,'starts');mkdirSync(join(pkg,'.codex-plugin'),{recursive:true});
 const src=join(pkg,'server.mjs');writeFileSync(src,mcpProgram);writeFileSync(join(pkg,'.codex-plugin/plugin.json'),JSON.stringify({name:'k-fixture',mcpServers:{demo:{command:process.execPath,args:[src,marker]}}}));
 const market=createPlugins(runtime,root);t.after(async()=>{await market.close();rmSync(root,{recursive:true,force:true});});
 market.import(pkg,market.inspect(pkg).hash,true);const ctx={conversation:{id:'case',origin:'user'},access:()=> 'edit'} as ConversationContext;
 const discover=market.extension.tools!(ctx).find(t=>t.name==='plugin_discover')!;
 async function ask(body:Record<string,unknown>) {const r=await discover.execute('test',body as never,undefined,undefined,undefined as never);assert.equal(r.content[0]?.type,'text');return JSON.parse((r.content[0] as {text:string}).text);}
 const prompt=(await market.extension.promptSections!(ctx)).join('\n');assert.match(prompt,/k-fixture/);assert.ok(!prompt.includes('DEFINITION_') && !prompt.includes(src));
 const startup=await ask({});assert.ok(!JSON.stringify(startup).includes(src));assert.equal(existsSync(marker),false);assert.equal(startup[0].toolCount,null);
 const names=await ask({plugin:'k-fixture'});assert.equal(names.tools.length,40);assert.equal(names.next,40);assert.ok(!JSON.stringify(names).includes('DEFINITION_'));
 const next=await ask({plugin:'k-fixture',offset:names.next});assert.equal(next.tools[0].name,'op_40');
 const exact=await ask({plugin:'k-fixture',query:'op_7'});assert.deepEqual(exact.tools.map((t:{name:string})=>t.name),['op_7']);assert.equal((await ask({plugin:'k-fixture',query:'unmatched'})).tools.length,0);
 const all=await market.run('k-fixture'),row=market.list().find(p=>p.id==='k-fixture')!;
 assert.equal(row.toolCount,80); assert.equal(row.definitionTokens,all.tools!.reduce((n,t)=>n+Math.ceil(Buffer.byteLength(JSON.stringify(t))/4),0));
 const bytes=(x:unknown)=>Buffer.byteLength(JSON.stringify(x));console.log('K2 JSON bytes',JSON.stringify({systemSection:Buffer.byteLength(prompt),summary:bytes(startup),namesPage:bytes(names),exact:bytes(exact),allSchemas:bytes(all.tools),estimatedTokens:row.definitionTokens}));
 market.change('k-fixture','configure',{disabledTools:['op_7']});assert.ok((await ask({plugin:'k-fixture',query:'op_7'})).tools.every((t:{name:string})=>t.name!=='op_7'));
 const starts=()=>readFileSync(marker,'utf8'); const before=starts();assert.throws(()=>market.run('k-fixture',{revision:row.revision!,name:'op_7',args:{}}),/停用/);
 market.change('k-fixture','disable',{});assert.deepEqual(await ask({}),[]);await assert.rejects(ask({plugin:'k-fixture'}),/停用/);assert.equal(starts(),before);
});

test('K2 settings diagnostics retain last 50 stderr lines without disclosing configured credentials',async t=>{
 const root=scratch(),host=new McpHost();t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true});});
 const script=`for(let i=1;i<=65;i++)console.error('line-'+i+' '+process.env.FIXTURE_VALUE);process.exitCode=1;`;
 await assert.rejects(host.run('broken',{command:process.execPath,args:['-e',script],env:{FIXTURE_VALUE:'sample-private-value'}},root),/设置/);
 const log=host.failure('broken');assert.equal(log.split('\n').length,50);assert.match(log,/^line-16 /);assert.match(log,/line-65 /);assert.doesNotMatch(log,/sample-private-value/);assert.equal(host.failure('other'),'');
});

test('K2 Windows runner shims start via the installed cross-spawn transport',{skip:process.platform!=='win32'},async t=>{
 const root=scratch(),host=new McpHost(),src=join(root,'fixture with spaces.mjs');writeFileSync(src,mcpProgram);t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true});});
 const oldPath=process.env.PATH;process.env.PATH=root+';'+oldPath;
 t.after(()=>{process.env.PATH=oldPath;});
 const pkg=join(root,'pkg'),dir=join(pkg,'.codex-plugin');mkdirSync(dir,{recursive:true});
 const market=createPlugins(join(root,'runtime'),root);t.after(()=>market.close());
 for(const runner of ['npx','uvx']) {
   const shim=join(root,runner+'.cmd');writeFileSync(shim,`@echo off\r\n"${process.execPath}" %*\r\n`);
   const id='wrapper-'+runner;
   writeFileSync(join(dir,'plugin.json'),JSON.stringify({name:id,mcpServers:{demo:{command:runner,args:[src,join(root,'started')]}}}));
   const preview=market.inspect(pkg);assert.ok('command' in preview.plugin.server);assert.equal(preview.plugin.server.command.toLowerCase(),shim.toLowerCase());
   market.import(pkg,preview.hash,true);assert.equal((await market.run(id)).tools?.length,80);
 }});

test('K3 version-specific shell guidance, duplicate sections and scope precedence',()=>{
 const build=(toolNames:string[],powershellMajor:number)=>buildSystemPrompt({conversation:{permission:'ask',project:tmpRoot,modelId:null} as Conversation,soul:'soul',sections:['SAME_DIRECTIVE',' SAME_DIRECTIVE ','DIFFERENT_DIRECTIVE'],agentsMd:'project instructions',settings:defaultSettings(),toolNames,powershellMajor});
 const seven=build(['powershell'],7);assert.match(seven,/支持 &&/);assert.doesNotMatch(seven,/不用 &&|不支持 &&/);assert.equal(seven.split('SAME_DIRECTIVE').length-1,1);assert.match(seven,/DIFFERENT_DIRECTIVE/);assert.match(seven,/按项目说明约束扩展/);
 const five=build(['powershell'],5);assert.match(five,/不支持 &&/);assert.doesNotMatch(five,/pwsh）.*支持 &&/);assert.doesNotMatch(build(['bash'],7),/powershell 运行/i);
});