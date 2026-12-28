// Exercise the native Svelte marketplace, with isolated host APIs and no plugin processes or network.
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {browser,bundle} from './next-retrieve-fixture.mjs';
import {connection, matches, groupFor,type MiniApp,type Plugin} from '../../presentation/plugin-catalog.ts';

test('MCP connections preserve argument boundaries, enforce loopback and never submit a blank replacement',()=>{
  const input={mode:'keep' as const,program:'',args:'',url:'',raw:''};
  assert.equal(connection(input,'服务'),'');
  for(const url of ['http://127.0.0.1:9010/tool','https://[::1]/','http://localhost/mcp']){
    assert.equal(connection({...input,mode:'http',url},'服务'),url);
  }
  for(const url of ['http://remote.invalid','file:///tmp','https://user:pw@localhost','http://127.0.0.1.invalid','bad']){
    assert.throws(()=>connection({...input,mode:'http',url},'服务'));
    assert.throws(()=>connection({...input,mode:'advanced',raw:url},'服务'));
  }
  const stdio={...input,mode:'stdio' as const,program:'F:\\tools with space\\test.exe',args:'--value=two words\n\n --extra '};
  assert.deepEqual(JSON.parse(connection(stdio,'程序')),[stdio.program,'--value=two words',' --extra ']);
  assert.throws(()=>connection({...stdio,program:'test.exe'},'程序'),/绝对路径/);
  for(const raw of ['[]','["foo"]','["/tool",12]','[broken']){
    assert.throws(()=>connection({...input,mode:'advanced',raw},'程序'));
  }
  const raw='["/opt/tool",""]';
  assert.equal(connection({...input,mode:'advanced',raw},'程序'),raw);
  assert.throws(()=>connection({...stdio,args:'a'.repeat(8192)},'字段'),/字段超过 8192/);
});

test('catalog searches combine tokens, categories and explicit installed state',()=>{
  const item={id:'gmail',title:'Gmail',source:'Google REST',description:'测试',detail:'邮件',installed:false,toolNames:['lookup']};
  assert.equal(groupFor(item.id).name,'邮件');
  assert.equal(groupFor('local').name,'本地清单');
  assert.equal(matches(item,' GOogle  lookup ','邮件',false),true);
  assert.equal(matches(item,'google missing','全部分类',false),false);
  assert.equal(matches(item,'','全部分类',true),false);
  assert.equal(matches(item,'','开发与桌面',false),false);
});

/** Deliver real native input and toggle events to an isolated Svelte view. */
async function setup(t:TestContext,component=''){
  type Commands={show():Promise<void>;hide():void;isActive():boolean};
  const {w,d}=browser<{plugins?:Commands}>(t,'<button id="btn-plugins">插件</button><button id="chat-tab">对话</button><section id="chat-view"></section><section id="plugins-view" hidden></section>');
  const calls:Array<{name:string;body:Record<string,unknown>}>=[];
  const p={id:'godot',title:'Godot',source:'MCP',description:'引擎',detail:'组件',configured:['url','token'],missing:[],
    enabled:true,installed:true,fields:[{key:'url',label:'本地服务'},{key:'token',label:'访问令牌',secret:true}],
    toolNames:['read'],disabledTools:[] as string[],toolCount:1,definitionTokens:111};
  const rows=[p,{...p,id:'gmail',title:'邮箱',source:'Google REST',installed:false,enabled:false,fields:[]}];
  const replies:Record<string,(body:Record<string,unknown>)=>unknown>={};
  const session={id:'original'};
  const host={current:()=>session,icon:()=>d.createElement('i'),
    automation:{showChat(){w.H?.plugins?.hide();const chat=d.getElementById('chat-view');assert.ok(chat);chat.hidden=false;}},
    api:{plugins:async():Promise<Plugin[]>=>rows,miniApps:async():Promise<MiniApp[]>=>[],plugin:async(name:string,body:Record<string,unknown>)=>{
      calls.push(structuredClone({name,body}));
      return replies[name]?replies[name](body):rows;
    }}};
  const H:typeof host & {plugins?:Commands}=host;
  w.H=H;
  const errors:string[]=[];
  const results:unknown[]=[];
  w.confirm=()=>false;
  w.props={H,p,id:'browser',open:true,hidden:false,busy:false,run:async (fn:(current:()=>boolean)=>Promise<void>)=>{
    try{await fn(()=>true);}catch(e){errors.push(String(e));}
  },replace:(items:unknown,id:string,msg:string)=>results.push({items,id,msg})};
  const js=component?"import {mount,flushSync} from 'svelte'; import C from './"+component+".svelte';flushSync(()=>mount(C,{target:document.body,props:window.props}));":
    "import {installPlugins} from './plugin-main.ts'; installPlugins(window.H);installPlugins(window.H);";
  w.eval(await bundle(js));
  const tick=()=>new Promise(resolve=>setImmediate(resolve));
  const lookup=(selector:string)=>d.querySelector(selector);
  /** Keep absence checks nullable and require explicit controls for positive interactions. */
  function find<T extends HTMLElement=HTMLElement>(selector:string){
    const node=d.querySelector<T>(selector);
    assert.ok(node,selector);
    return node;
  }
  const enter=(node:HTMLElement,value:string,type='input')=>{
    assert.ok(node instanceof w.HTMLInputElement||node instanceof w.HTMLSelectElement||node instanceof w.HTMLTextAreaElement);
    node.value=value;
    node.dispatchEvent(new w.Event(type,{bubbles:true}));
  };
  const button=(name:string)=>{
    const node=[...d.querySelectorAll('button')].find(el=>el.textContent.trim()===name);
    assert.ok(node,name);
    return node;
  };
  const click=async (name:string)=>{const b=button(name);assert.ok(b,name);b.click();await tick();};
  await tick();
  return {d,w,H,calls,rows,p,session,errors,results,replies,tick,lookup,find,enter,button,click};
}

test('card edits keep configured fields private, reject remote URLs and preserve trust and tool controls',async t=>{
  const {find,enter,calls,click,errors,results,w}=await setup(t,'PluginCard');
  assert.equal(find<HTMLInputElement>('input[type=password]').placeholder,'已配置，留空保留');
  assert.equal(find<HTMLInputElement>('input[type=password]').value,'');
  const mode=find('.market-config select');
  enter(mode,'http','change');enter(find('input[type=url]'),'https://external.invalid/');
  await click('保存配置');assert.match(errors[0],/回环/);assert.equal(calls.length,0);
  enter(mode,'stdio','change');
  enter(find('input[placeholder="可执行程序的绝对路径"]'),'F:\\workspace path\\tool.exe');
  enter(find('.market-config div textarea'),'--one=two words\n--two');
  await click('保存配置');
  assert.deepEqual(calls[0],{name:'configure',body:{id:'godot',config:{url:JSON.stringify(['F:\\workspace path\\tool.exe','--one=two words','--two'])}}});
  enter(mode,'advanced','change');await new Promise(resolve=>setImmediate(resolve));
  enter(find('.market-config > label:not([hidden]) textarea'),'["/tool",""]');
  await click('保存配置');
  assert.equal((calls[1].body.config as Record<string,string>).url,'["/tool",""]');
  await click('停用 read');
  assert.deepEqual(calls[2],{name:'configure',body:{id:'godot',disabledTools:['read']}});
  await click('停用');assert.deepEqual(calls[3],{name:'disable',body:{id:'godot'}});
  await click('卸载并清除配置');assert.equal(calls.length,4);
  w.confirm=()=>true;await click('卸载并清除配置');
  assert.deepEqual(calls[4],{name:'uninstall',body:{id:'godot'}});
  assert.equal(results.length,5);
});

test('panel actions bind the conversation and revision, and stale screenshots cannot cross conversations',async t=>{
  const {calls,session,find,button,click,replies,tick,w,lookup}=await setup(t,'PluginPanel');
  let revision='';
  replies['panel-status']=()=>({revision});
  replies['panel-grant']=()=>{revision='r1';return {};};
  replies['panel-tools']=()=>({tools:[{name:'inspect'}]});
  replies['panel-preview']=()=>({text:'<b>page</b>'});
  replies['panel-revoke']=()=>{revision='';return {};};
  const wait=Promise.withResolvers<{jpeg:string}>();
  replies['panel-screenshot']=()=>wait.promise;
  w.dispatchEvent(new w.Event('harness:current-conversation'));await tick();
  assert.ok(button('选择本地 HTML 授权'));
  await click('授权本地样页 5 分钟');
  assert.deepEqual(calls.find(c=>c.name==='panel-grant')?.body,{id:'browser',conversation:'original',mode:'sample',minutes:5});
  await click('发现授权工具');assert.equal(find('.market-feedback').textContent,'inspect');
  await click('读取授权页面');assert.equal(find('.market-feedback').textContent,'<b>page</b>');
  assert.equal(lookup('.market-feedback b'),null);
  await click('查看授权页面截图');
  assert.deepEqual(calls.at(-1)?.body,{id:'browser',conversation:'original',revision:'r1'});
  session.id='second';
  w.dispatchEvent(new w.Event('harness:current-conversation'));
  wait.resolve({jpeg:'aW1hZ2U='});await tick();
  assert.equal(lookup('.market-feedback img'),null);
  await click('查看授权页面截图');
  assert.equal(find('.market-feedback img').getAttribute('src'),'data:image/jpeg;base64,aW1hZ2U=');
  await click('撤销本次授权');
  assert.deepEqual(calls.find(c=>c.name==='panel-revoke')?.body,{id:'browser',conversation:'second',revision:'r1'});
  assert.equal(lookup('.market-feedback img'),null);
  assert.ok(button('授权本地样页 5 分钟'));
});

test('market lifecycle, filters, trusted install and mini app sandbox work without the old script',async t=>{
  const {H,d,find,button,enter,tick,click,calls,replies,rows,lookup}=await setup(t);
  assert.ok(H.plugins);
  H.api.miniApps=async()=>[{id:'time',title:'时钟',source:'https://example.invalid/tree',category:'time',version:'1',
    exampleQueries:['calendar'],preview:'/miniapps/time/app',icon:'/miniapps/time/icon.png',description:'显示时区'}];
  await click('插件');
  assert.equal(H.plugins.isActive(),true);
  assert.equal(find('#btn-plugins').getAttribute('aria-current'),'page');
  assert.equal(find('#chat-view').hidden,true);
  assert.equal(d.activeElement?.id,'plugins-title');
  assert.equal(d.querySelectorAll('.market-shell').length,1);
  assert.equal(find('.market-meta[role=status]').textContent,'显示 9 个插件，共 9 个');
  const search=find('[aria-label="搜索插件"]'),category=find('[aria-label="插件分类"]');
  enter(search,'calendar');await tick();
  find('.market-card:not([hidden]) summary').click();await tick();await click('打开预览');
  const frame=find('.market-miniapp-preview iframe');
  assert.equal(frame.getAttribute('sandbox'),'allow-scripts');
  assert.equal(frame.getAttribute('referrerpolicy'),'no-referrer');
  assert.equal(button('关闭预览').getAttribute('aria-expanded'),'true');
  assert.equal(find<HTMLAnchorElement>('.market-actions a').rel,'noopener noreferrer');
  enter(search,'google gmail');await tick();assert.equal(lookup('iframe'),null);
  assert.equal(find('.market-card:not([hidden]) strong').textContent,'邮箱');
  enter(search,'');enter(category,'开发与桌面');await tick();
  assert.equal(find('.market-card:not([hidden]) strong').textContent,'Godot');
  enter(category,'全部分类');find('.market-installed input').click();await tick();
  assert.equal(d.querySelectorAll('.market-card:not([hidden])').length,1);
  find('.market-installed input').click();await tick();
  replies.install=()=>rows.map(p=>({...p,installed:true,enabled:false}));
  await click('信任并安装');
  assert.deepEqual(calls[0],{name:'install',body:{id:'gmail',trust:true,config:{}}});
  assert.equal(find<HTMLDetailsElement>('[data-plugin=gmail]').open,true);
  find('[data-plugin=gmail] button').click();await tick();
  assert.deepEqual(calls[1],{name:'enable',body:{id:'gmail',trust:true,config:{}}});
  await click('返回对话');
  assert.equal(H.plugins.isActive(),false);assert.equal(find('#chat-view').hidden,false);
  assert.equal(d.activeElement?.id,'chat-tab');assert.equal(lookup('.market-card'),null);
});

test('manifest preview is invalidated by edits, accepted only once and bound to its inspected hash',async t=>{
  const {H,find,enter,click,tick,button,replies,calls,rows,lookup}=await setup(t);
  assert.ok(H.plugins);
  await H.plugins.show();
  find('.market-import summary').click();
  const path=find<HTMLInputElement>('[placeholder="插件目录绝对路径"]');
  const held=Promise.withResolvers<unknown>();
  replies.inspect=()=>held.promise;
  enter(path,'/first');button('审阅清单').click();button('审阅清单').click();await tick();
  assert.equal(calls.length,1);
  enter(path,'/second');
  const plugin={...rows[0],title:'本地工具',id:'imported',detail:'<script>unsafe</script>'};
  held.resolve({plugin,hash:'stale'});await tick();
  assert.equal(lookup('.market-preview button'),null);
  replies.inspect=()=>({plugin,hash:'reviewed'});
  replies.import=()=>[...rows,plugin];
  await click('审阅清单');
  assert.equal(lookup('.market-preview script'),null);assert.equal(find('.market-preview pre').textContent,plugin.detail);
  enter(path,'/third');await tick();assert.equal(lookup('.market-preview button'),null);
  await click('审阅清单');await click('信任并导入该 MCP');
  assert.deepEqual(calls.at(-1),{name:'import',body:{path:'/third',hash:'reviewed',trust:true}});
  assert.equal(path.value,'');assert.equal(find<HTMLDetailsElement>('.market-import').open,false);
  assert.equal(find<HTMLDetailsElement>('[data-plugin=imported]').open,true);
});

test('discovery refreshes the tool list, keeps error output inert and discards late responses after hide',async t=>{
  const {H,find,click,tick,button,replies,rows,lookup}=await setup(t);
  assert.ok(H.plugins);
  H.api.miniApps=async()=>{throw Error('unavailable');};
  await H.plugins.show();
  assert.match(find('.market-notice').textContent,/无法读取 MiniApps/);
  find('[data-plugin=godot] summary').click();
  replies.test=()=>{throw Error('连接失败');};
  H.api.plugins=async()=>[{...rows[0],lastStderr:'<img src=x onerror=alert(1)>'}];
  await click('发现工具');
  assert.match(find('.market-feedback').textContent,/连接失败.*onerror/);
  assert.equal(lookup('.market-feedback img'),null);
  replies.test=()=>({tools:[{name:'write'}]});
  H.api.plugins=async()=>[{...rows[0],toolNames:['write'],disabledTools:['write']}];
  await click('发现工具');assert.ok(button('启用 write'));
  const held=Promise.withResolvers<unknown>();
  replies.configure=()=>held.promise;
  button('启用 write').click();
  H.plugins.hide();held.resolve(rows);await tick();
  assert.equal(lookup('.market-card'),null);
  assert.equal(H.plugins.isActive(),false);
});

test('built-in tools are discoverable without external installs and release file results on hide',async t=>{
  const {H,d,find,enter,tick,replies,calls}=await setup(t);
  replies.weekly=()=>[];
  await H.plugins!.show();
  assert.equal(d.querySelectorAll('[data-utility]').length,3);
  enter(find('[aria-label="搜索插件"]'),'周计划');await tick();
  assert.equal(d.querySelectorAll('[data-utility]').length,1);
  find('[data-utility=weekly]').click();await tick();
  assert.equal(calls[0].name,'weekly');
  enter(find('[aria-label="搜索插件"]'),'pomodoro');await tick();
  find('[data-utility=focus]').click();await tick();
  assert.equal(find('[role=timer]').textContent,'25:00');
  enter(find('[aria-label="搜索插件"]'),'disk');await tick();
  find('[data-utility=disk]').click();await tick();
  assert.ok(find('input[webkitdirectory]'));
  H.plugins!.hide();await tick();
  assert.equal(d.querySelector('input[webkitdirectory]'),null);
});
