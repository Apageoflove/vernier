// Typed marketplace transport, searchable metadata and connection editors. Configuration always stays in the current form.
import type {WeekTask,WeekRequest} from './local-tools.ts';
type Metadata={id:string;title:string;source:string;description?:string;detail?:string;author?:string;category?:string;
  exampleQueries?:string[];toolNames?:string[];installed?:boolean};
export type Field={key:string;label:string;secret?:boolean};
export type Plugin=Metadata & {enabled:boolean;installed:boolean;fields:Field[];configured:string[];missing:string[];
  toolNames:string[];disabledTools:string[];localPanel?:boolean;toolCount?:number|null;definitionTokens?:number|null;lastStderr?:string};
export type MiniApp=Metadata & {preview:string;icon:string;version:string;category:string};
export type Inspection={plugin:{id:string;title:string;source:string;detail:string};hash:string};
export type Change='install'|'configure'|'enable'|'disable'|'uninstall';
type Mutation={id:string;trust?:true;config?:Record<string,string>;disabledTools?:string[]};
type Tools={tools:{name:string}[]};
type Owner={id:string;conversation:string};
export type PluginHost={
  state?:{turns:import('../src/chat/types.ts').Turn[]};
  actions?:{open(id:string,options:{turnId:string}):unknown};
  current():{id:string}|null|undefined;
  icon(name:string):Node;
  automation?:{showChat():void};insights?:{hide():void};
  composer?:{dismissPopups?():void};layout?:{closeNarrowLeft?():void};
  api:{
    plugins():Promise<Plugin[]>;miniApps():Promise<MiniApp[]>;
    plugin(name:'weekly',payload:WeekRequest):Promise<WeekTask[]>;
    plugin(name:Change,payload:Mutation):Promise<Plugin[]>;
    plugin(name:'test',payload:{id:string}):Promise<Tools>;
    plugin(name:'inspect',payload:{path:string}):Promise<Inspection>;
    plugin(name:'import',payload:{path:string;hash:string;trust:true}):Promise<Plugin[]>;
    plugin(name:'panel-status',payload:Owner):Promise<{revision?:string}>;
    plugin(name:'panel-grant',payload:Owner&{mode:'sample'|'pick'|'desktop';minutes:5}):Promise<unknown>;
    plugin(name:'panel-revoke',payload:Owner&{revision:string}):Promise<unknown>;
    plugin(name:'panel-tools',payload:Owner&{revision:string}):Promise<Tools>;
    plugin(name:'panel-preview',payload:Owner&{revision:string}):Promise<{text:string}>;
    plugin(name:'panel-screenshot',payload:Owner&{revision:string}):Promise<{jpeg:string}>;
  };
};
export type Run=(operation:(current:()=>boolean)=>Promise<void>)=>Promise<void>;
export type Connection={mode:'keep'|'stdio'|'http'|'advanced';url:string;program:string;args:string;raw:string};
export const categories = [
  {name:'开发与桌面',glyph:'terminal',ids:['github', 'godot', 'unity', 'browser', 'computer', 'devtools']},
  {name:'知识与协作',glyph:'folder',ids:['lark', 'yuque', 'notion']},
  {name:'邮件',glyph:'message',ids:['gmail', 'outlook', 'qq-mail']},
  {name:'媒体创作',glyph:'sparkle',ids:['ffmpeg', 'blender', 'capcut', 'minimax']},
  {name:'本地清单',glyph:'grid',ids:[]},
];
export const miniAppGroup = 'MiniApps';
// The source distribution uses the built-in category glyphs. Do not request third-party logos.
export const serviceArtwork = new Map<string,string[]>();

export const safety='本机进程可访问本机文件，远程服务会接收工具参数。聊天中的工具调用逐次审批。';
const absolute=(path:string)=>/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(path);
/** An unknown service belongs to local manifests, never a trusted built-in category. */
export function groupFor(id:string){return categories.find(g=>g.ids.includes(id))??categories[categories.length-1];}
/** Match all query tokens across the same catalog fields as the native workbench. */
export function matches(p:Metadata,query:string,category:string,installedOnly:boolean){
  const group='preview' in p?miniAppGroup:groupFor(p.id).name;
  if((installedOnly&&!p.installed)||(category!=='全部分类'&&category!==group))return false;
  const text=[p.id,p.title,p.source,p.description,p.detail,p.author,p.category,group,...(p.exampleQueries??p.toolNames??[])].join(' ').toLowerCase();
  return query.trim().toLowerCase().split(/\s+/).every(word=>text.includes(word));
}
/** Expose the configured state without retrieving any saved field value. */
export function status(p:Plugin){return !p.installed?'未安装':!p.enabled?'已停用':p.missing.length?'待配置':'已启用';}
/** Preserve strings exactly inside argv, including explicit empty arguments in advanced mode. */
export function connection(input:Connection,label:string){
  const {mode}=input;
  if(mode==='keep')return '';
  let value='';
  if(mode==='stdio'){
    const path=input.program.trim();
    if(!absolute(path))throw Error('请输入程序绝对路径');
    value=JSON.stringify([path,...input.args.split('\n').filter(arg=>arg!=='')]);
  }else{
    value=(mode==='advanced'?input.raw:input.url).trim();
    if(mode==='advanced'&&value.startsWith('[')){
      let argv:unknown;
      try{argv=JSON.parse(value);}catch{throw Error('请输入有效的 JSON 字符串数组');}
      if(!Array.isArray(argv)||typeof argv[0]!=='string'||!absolute(argv[0])||argv.some(arg=>typeof arg!=='string')){
        throw Error('请输入字符串参数数组，首项为程序绝对路径');
      }
    }else{
      let url:URL;
      try{url=new URL(value);}catch{throw Error('请输入有效的本地 MCP 服务地址');}
      if(!['http:','https:'].includes(url.protocol)||!['127.0.0.1','[::1]','localhost'].includes(url.hostname)||url.username||url.password){
        throw Error('请输入不含用户名和密码的回环 HTTP 或 HTTPS 地址');
      }
    }
  }
  if(value.length>8192)throw Error(label+'超过 8192 字符');
  return value;
}
/** Read errors across the browser and host boundary without interpreting markup. */
export function failure(e:unknown){return e&&typeof e==='object'&&'message' in e?String(e.message):'读取或保存插件失败';}
