import { createHash } from 'node:crypto';
import { existsSync,lstatSync,readFileSync,realpathSync } from 'node:fs';
import { isAbsolute,join,resolve } from 'node:path';
import { agentDeniedRoots, isInsidePath, samePath, whichSync } from '../platform.ts';
import type { McpEndpoint } from '../chat/mcp-host.ts';

export type Imported={id:string;title:string;description?:string;source:string;detail:string;fields:never[];server:McpEndpoint};
/** Import only the MCP declaration. No package code is copied or installed and hooks never run. */
export function inspectManifest(root:string,runtime?:string) {
  if (typeof root!=='string'||!isAbsolute(root)||!samePath(resolve(root),realpathSync.native(root))||agentDeniedRoots(runtime).read.some(dir=>isInsidePath(dir,root))) throw new Error('需要可读取的本地插件目录');
  function json(file:string) {
    const stat=lstatSync(file);
    if (!stat.isFile()||stat.nlink>1||stat.size>128*1024||!samePath(file,realpathSync.native(file))) throw new Error('拒绝链接文件或过大的清单');
    return JSON.parse(readFileSync(file,'utf8').replace(/^\uFEFF/,''));
  }
  const format=['harness','claude','codex','zcode'].find(f=>existsSync(join(root,`.${f}-plugin`,'plugin.json')));
  if (!format) throw new Error('没有找到支持的插件清单');
  const m=json(join(root,`.${format}-plugin`,'plugin.json'));
  if (typeof m.name!=='string'||!/^[a-z][a-z0-9-]{0,60}$/.test(m.name)||['constructor','prototype'].includes(m.name)) throw new Error('无效插件名');
  const servers=m.mcpServers??json(join(root,'.mcp.json')).mcpServers;
  if (!servers||Object.keys(servers).length!==1) throw new Error('此入口需要单个 MCP 服务声明');
  const s=Object.values(servers)[0] as Record<string,unknown>;
  if (!s||typeof s!=='object'||Object.keys(s).some(k=>!['url','command','args','type'].includes(k))) throw new Error('仅接受无凭据的 URL 或已安装程序及参数');
  let server:McpEndpoint;
  if (typeof s.url==='string'&&!s.command) {
    const u=new URL(s.url);
    if(u.search||u.hash||u.username||u.password||!(u.protocol==='https:'||(u.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(u.hostname)))) throw new Error('无效 MCP 地址');
    server={url:u.href};
  } else {
    // Resolve the two standard Windows launchers before preview, so approval pins a concrete executable.
    const command=process.platform==='win32' && (s.command==='npx' || s.command==='uvx') ? whichSync([s.command]) : s.command;
    if (typeof command!=='string'||!isAbsolute(command)||!lstatSync(command).isFile()||!samePath(command,realpathSync.native(command))) throw new Error('stdio 需要已安装程序的绝对路径');
    if (s.args!==undefined&&(!Array.isArray(s.args)||!s.args.every(a=>typeof a==='string'))) throw new Error('程序参数必须是字符串数组');
    server={command,args:(s.args??[]) as string[]};
  }
  const declaration=JSON.stringify(server);
  if (/(?:ghp_|github_pat_|xox[baprs]-|sk-[\w-]{12}|-----BEGIN .*PRIVATE KEY)/.test(declaration)) throw new Error('清单疑似含凭据');
  const plugin:Imported={id:m.name,title:String(m.displayName??m.name),description:typeof m.description==='string'?m.description.slice(0,160):undefined,source:`${format} 本地清单`,detail:declaration,fields:[],server};
  return {plugin,hash:createHash('sha256').update(JSON.stringify(plugin)).digest('hex')};
}
