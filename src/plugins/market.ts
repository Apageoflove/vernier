import { discoveryGuard, recordDiscovery } from './branch-discovery.ts';
import { createLocalPanels } from './local-ui/sessions.ts';
import { isLocalUi } from './local-ui/catalog-entries.ts';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { dataRoot } from '../platform.ts';
import { McpHost } from '../chat/mcp-host.ts';
import type { ChatExtension, ToolDefinition } from '../chat/types.ts';
import { catalog, type Config } from './catalog.ts';
import { inspectManifest, type Imported } from './manifest.ts';

/** A discovery tool owns the servers explicitly discovered in its conversation. */
export const registryChecks = new WeakMap<ToolDefinition, (source:string) => Promise<void>>();

type State = { disabledTools?:string[]; enabled: boolean; revision: string; config: Config; imported?: Imported };
export function createPlugins(runtime: string, data = dataRoot()) {
  const dir = join(runtime,'chat','plugins');
  const file = join(dir,'plugins.json');
  const host = new McpHost();
  // Discovery metadata is local. The model only sees definitions it searches for.
  const definitions=new Map<string,{name:string;tokens:number}[]>();
  const panels = createLocalPanels(host, data);
  let entries: Record<string, State> = existsSync(file) ? JSON.parse(readFileSync(file,'utf8')) : {};
  const get = (id: string) => Object.hasOwn(entries,id) ? entries[id] : undefined;
  const definition = (id: string) => catalog.find(p => p.id === id) ?? get(id)?.imported;
  function save(id: string, entry?: State) {
    const next = {...entries};
    if (entry) next[id] = entry; else delete next[id];
    mkdirSync(dir,{recursive:true});
    const stage = join(dir,randomUUID()+'.tmp');
    writeFileSync(stage,JSON.stringify(next),{mode:0o600,flag:'wx'});
    renameSync(stage,file);
    entries = next;
    definitions.delete(id);
    host.stop(id);
    if (isLocalUi(id)) void panels.clear(id);
  }
  function list() {
    return [...catalog,...Object.values(entries).flatMap(v=>v.imported?[v.imported]:[])].map(p=>{
      const s=get(p.id);
      const known=definitions.get(p.id);
      const disabledTools=s?.disabledTools ?? [];
      const enabledDefinitions=known?.filter(t=>!disabledTools.includes(t.name));
      const description=('server' in p ? p.description ?? p.title : p.detail).replace(/\s+/g,' ').slice(0,160);
      return {description,toolNames:known?.map(t=>t.name) ?? [], disabledTools,toolCount:enabledDefinitions?.length ?? null,definitionTokens:enabledDefinitions?.reduce((sum,t)=>sum+t.tokens,0) ?? null,lastStderr:host.failure(p.id),localPanel:isLocalUi(p.id),id:p.id,title:p.title,source:p.source,detail:p.detail,fields:p.fields,installed:!!s,enabled:s?.enabled??false,revision:s?.revision, configured:p.fields.filter(f=>s?.config[f.key]).map(f=>f.key), missing:p.fields.filter(f=>!s?.config[f.key]).map(f=>f.label), trusted:!!s?.enabled};
    });
  }
  function change(id:string,action:string,body:Record<string,unknown>) {
    const p=definition(id);
    if (!p) throw new Error('未知插件');
    const previous=get(id);
    if (!previous && action!=='install') throw new Error('插件尚未安装');
    if (action==='install' && previous) throw new Error('插件已安装');
    if (action==='uninstall') {save(id);return list();}
    if (!['install','enable','disable','configure'].includes(action)) throw new Error('未知操作');
    if (['install','enable'].includes(action) && body.trust!==true) throw new Error('请审阅来源和权限并确认信任');
    const config:Config=isLocalUi(id)?{}:{...previous?.config};
    for (const [k,v] of Object.entries(body.config??{})) {
      if (!p.fields.some(f=>f.key===k)||typeof v!=='string'||v.length>8192) throw new Error('配置项无效');
      config[k]=v.trim();
    }
    const disabled=body.disabledTools;
    if(disabled!==undefined && (action!=='configure' || !Array.isArray(disabled) || disabled.length>4096 || !disabled.every(n=>typeof n==='string' && n.length>0 && n.length<=256))) throw Error('停用工具列表无效');
    const known=definitions.get(id);
    save(id,{...previous,disabledTools:disabled===undefined?previous?.disabledTools:[...new Set(disabled as string[])],config,revision:randomUUID(),enabled:action==='configure'?!!previous?.enabled:action!=='disable'});
    if(disabled!==undefined && known) definitions.set(id,known);
    return list();
  }
  function run(id:string,invocation?:{name:string;args:Record<string,unknown>;revision:string;timeoutMs?:number;beforeCall?:()=>void},signal?:AbortSignal,owner="") {
    const p=definition(id), s=get(id);
    if (!p || !s?.enabled) throw new Error('插件未安装或已停用');
    if(invocation && s.disabledTools?.includes(invocation.name)) throw Error('该工具已停用');
    const timeout = invocation?.timeoutMs;
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647)) throw Error('工具时限无效');
    if (isLocalUi(id)) return panels.run(id,owner,invocation,timeout === undefined ? signal : AbortSignal.any([AbortSignal.timeout(timeout), ...(signal ? [signal] : [])])).then(reply=>reply.tools?{...reply,tools:reply.tools.filter(t=>!s.disabledTools?.includes(t.name))}:reply);
    if (invocation && invocation.revision!==s.revision) throw new Error('注册已变更，请重新发现工具后发起审批');
    const missing=p.fields.filter(f=>!s.config[f.key]);
    if (missing.length) throw new Error('尚未配置账户或服务：'+missing.map(f=>f.label).join('、'));
    const endpoint='endpoint' in p ? p.endpoint(s.config) : p.server;
    return host.run(id,endpoint,join(data,'plugin-data',id),invocation,signal,timeout).then(reply=>{
      if(!reply.tools) return reply;
      if(get(id)?.revision!==s.revision) throw Error('插件配置已变更，请重新发现');
      definitions.set(id,reply.tools.map(t=>({name:t.name,tokens:Math.ceil(Buffer.byteLength(JSON.stringify(t))/4)})));
      return {...reply,tools:reply.tools.filter(t=>!s.disabledTools?.includes(t.name))};
    });
  }
  const summaries=()=>list().filter(e=>e.enabled).map(({id,description,toolCount})=>({id,description,toolCount}));
  const extension:ChatExtension={ name:'plugins',toolGuard:discoveryGuard,promptSections(ctx){
    if (ctx.conversation.origin && ctx.conversation.origin!=='user') return [];
    const available=summaries();
    if(!available.length) return [];
    const lines=['## MCP 服务（用 plugin_discover 搜索定义）'];
    for(const server of available) {
      const line=`- ${server.id} · ${server.description} · ${server.toolCount ?? '待发现'} 项`;
      if(lines.join('\n').length+line.length>4000) {lines.push('更多服务可用 plugin_discover 查看。');break;}
      lines.push(line);
    }
    return [lines.join('\n')];
  },tools(ctx){
    if (ctx.conversation.origin && ctx.conversation.origin!=='user') return [];
    const observed = new Map<string,string[]>();
    function publish(id:string,toolNames:string[],source:string) {
      const names = toolNames.map(name => `${id}/${name}`).sort();
      const previous = observed.get(id) ?? [];
      const added = names.filter(name => !previous.includes(name));
      const removed = previous.filter(name => !names.includes(name));
      observed.set(id,names);
      if (added.length + removed.length) {
        const payload = {source, entry:id, tools:names, added, removed, turnId:ctx.turnId?.() ?? null};
        ctx.bus?.emit({type:'tool_registry_changed', conversationId:ctx.conversation.id, payload});
      }
    }
    const result=(value:unknown)=>({content:[{type:'text' as const,text:JSON.stringify(value).slice(0,60000)}],details:{}});
    function discoverResult(entry:string, entries:number, reply:ReturnType<typeof result>) {
      const bytes = Buffer.byteLength(reply.content[0]!.text);
      const payload = {source:'plugin_discover', entry, entries, bytes, tokens:Math.ceil(bytes/4), turnId:ctx.turnId?.() ?? null};
      ctx.bus?.emit({type:'injection', conversationId:ctx.conversation.id, payload});
      return reply;
    }
    const tools:ToolDefinition[]=[{name:'plugin_discover',label:'发现插件工具',description:'列出启用的服务器；传 plugin 列出工具名，传 plugin 和 query 搜索工具定义（优先精确名称），offset 翻页。',parameters:Type.Object({plugin:Type.Optional(Type.String()),query:Type.Optional(Type.String()),offset:Type.Optional(Type.Integer({minimum:0}))}),async execute(_id,params,signal){
      const p=params as {plugin?:string;query?:string;offset?:number};
      if (!p.plugin) {
        const servers = summaries();
        return discoverResult('servers',servers.length,result(servers));
      }
      const revision=isLocalUi(p.plugin)?panels.revision(p.plugin,ctx.conversation.id):get(p.plugin)?.revision;
      const turnId = ctx.turnId?.() ?? null;
      const all=(await run(p.plugin,undefined,signal,ctx.conversation.id)).tools ?? [];
      publish(p.plugin,all.map(t=>t.name),'plugin_discover');
      const q=p.query?.trim().toLowerCase(), offset=Math.max(0,p.offset ?? 0);
      const exact=q && all.find(t=>t.name.toLowerCase()===q);
      const matches=exact?[exact]:q?all.filter(t=>(t.name+' '+(t.description ?? '')).toLowerCase().includes(q)):all;
      const page:{name:string}[]=[];
      for(const t of matches.slice(offset,offset+(q?5:40))) {
        const item=q?t:{name:t.name};
        if(JSON.stringify([...page,item]).length>56000) {
          if(!page.length) throw Error('单项工具定义超过上下文预算');
          break;
        }
        page.push(item);
      }
      const reply = result({revision,tools:page,total:matches.length,next:offset+page.length<matches.length?offset+page.length:null});
      if (q && revision && !signal?.aborted) recordDiscovery(ctx,turnId,p.plugin,revision,page.map(t => t.name));
      return discoverResult(p.plugin,page.length,reply);
    }},{name:'plugin_call',label:'调用插件',description:'调用发现的 MCP 工具。每次都需要用户确认。',parameters:Type.Object({plugin:Type.String(),revision:Type.String(),tool:Type.String(),timeoutMs:Type.Optional(Type.Integer({minimum:1,maximum:2147483647})),arguments:Type.Record(Type.String(),Type.Unknown())}),async execute(_id,params,signal){
      const p=params as {plugin:string;tool:string;revision:string;timeoutMs?:number;arguments:Record<string,unknown>};
      if (ctx.access()==='read') throw new Error('只读轮次禁止调用外部工具');
      const reply=await run(p.plugin,{name:p.tool,args:p.arguments,revision:p.revision,timeoutMs:p.timeoutMs},signal,ctx.conversation.id);
      return {...result(reply.content),isError:reply.isError};
    }}];
    registryChecks.set(tools[0]!,async source=>{
      if (ctx.access() === 'read') return;
      await Promise.all([...observed.keys()].map(async id=>{
        const entry = get(id);
        if (!entry?.enabled || (isLocalUi(id) && !panels.revision(id,ctx.conversation.id))) {
          publish(id,[],source);
          observed.delete(id);
          return;
        }
        // Each list opens a fresh connection; failures are isolated per server.
        try {
          const reply = await run(id,undefined,undefined,ctx.conversation.id);
          if (get(id)?.revision === entry.revision) publish(id,(reply.tools ?? []).map(t=>t.name),source);
        } catch { if (get(id)?.revision === entry.revision) publish(id,[],source); }
      }));
    });
    return tools;
  }};
  function destination(id: string) {
    const p = definition(id), state = get(id);
    if (!p || !state?.enabled) throw Error('媒体服务不可用');
    const endpoint = 'endpoint' in p ? p.endpoint(state.config) : p.server;
    return 'url' in endpoint ? new URL(endpoint.url).origin : 'stdio';
  }
  return { list,change,run,destination,extension,async panel(id:string,action:string,body:Record<string,unknown>) {
    if (!isLocalUi(id) || !get(id)?.enabled) throw new Error('请先安装并启用本地辅助');
    const owner=body.conversation;
    if (typeof owner!=='string' || owner.length>200) throw new Error('会话无效');
    const revision=panels.revision(id,owner);
    if (action==='panel-status') return {revision};
    if (action==='panel-grant') return panels.grant(id,owner,body.mode,body.minutes);
    if (!revision || revision!==body.revision) throw new Error('授权已失效');
    if (action==='panel-revoke') { await panels.revoke(id,owner); return {}; }
    if (action==='panel-screenshot' && id==='browser') {
      const reply=await run(id,{name:'page_screenshot',args:{},revision},undefined,owner);
      const image=reply.content?.find(block=>block.type==='image' && block.mimeType==='image/jpeg');
      if (reply.isError || image?.type!=='image' || !image.data) throw new Error('页面截图失败');
      if (panels.revision(id,owner)!==revision) throw new Error('授权已失效');
      return {jpeg:image.data};
    }
    if (action==='panel-preview' && id==='browser') {
      const reply=await run(id,{name:'page_snapshot',args:{},revision},undefined,owner);
      if (reply.isError) throw new Error('页面读取失败');
      return {text:reply.content?.find(block=>block.type==='text')?.text ?? ''};
    }
    if (action==='panel-tools') return run(id,undefined,undefined,owner);
    throw new Error('未知本地辅助操作');
  },close:async()=>{await panels.clear();await host.close();},inspect:(path:string)=>inspectManifest(path,runtime),import(path:string,digest:string,trust:boolean){
    const {plugin,hash}=inspectManifest(path,runtime);
    if (!trust || hash!==digest) throw new Error('请重新审阅清单并确认信任');
    if (definition(plugin.id)) throw new Error('插件名已存在');
    save(plugin.id,{enabled:true,config:{},imported:plugin,revision:randomUUID()});return list();
  }};
}
