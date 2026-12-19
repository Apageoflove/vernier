/** Project preferences and deliberate promotion of previously approved exact shell commands. */
import { createHash } from 'node:crypto';
import { pathKey } from '../platform.ts';
import type { ChatStore, Conversation } from './types.ts';
import { scanSecrets } from '../security/secret-scan.ts';

type Store = Pick<ChatStore, 'getState' | 'setState'>;
type Grant = { project:string; tool:string; command:string; prefix:string };
type View = { id:string; tool:string; command:string };
type RouteMode = 'auto'|'shadow'|'off';
export type Guidance = {learning:boolean; routing:RouteMode; candidates:View[]; grants:View[]};
export type GuidanceAction = {action:'routing'; mode:RouteMode} | {action:'learning'; enabled:boolean} | {action:'remember'|'revoke'; id:string};

/** A project override takes precedence over the historical host setting. */
export function projectRouteMode(store: Pick<Store,'getState'>, project: string, automatic=false): RouteMode {
  const mode = store.getState<string>('chat:expert-route-project:'+pathKey(project)) ?? store.getState<string>('chat:expert-route-mode');
  return mode === 'auto' || mode === 'off' ? mode : mode == null && automatic ? 'auto' : 'shadow';
}

/** Derive the identifier from the stored grant, never from an unchecked browser-supplied command. */
function view(g: Grant): View {
  const id = createHash('sha256').update(JSON.stringify([g.project,g.tool,g.prefix,g.command])).digest('hex');
  return {id, tool:g.tool, command:g.command};
}

/** Prefix-only grants stay local. Avoid persisting secrets in project settings. */
function scoped(store: Store, key: string, project:string): Grant[] {
  return (store.getState<Grant[]>(key) ?? []).filter(g=>g.project===project && !!g.prefix &&
    ['bash','powershell'].includes(g.tool) && typeof g.command==='string' && !!g.command.trim() &&
    g.command.length<=1000 && !scanSecrets(g.command).length);
}

/** Reapply ordinary permission checks in the caller, even for a remembered exact match. */
export function approvedPrefixes(store:Store, directory:string, origin:string, tool:string, command:string): string[] {
  if (origin!=='user' || !command) return [];
  const root=pathKey(directory);
  return scoped(store,'chat:project-grants:'+root,root).filter(g=>g.tool===tool && g.command===command).map(g=>g.prefix);
}

/** Resolve every operation against the current conversation. No project path is supplied by the client. */
export function projectGuidance(store: Store, conv: Pick<Conversation,'id'|'project'|'origin'|'autoRoute'>, change?: GuidanceAction): Guidance {
  if(conv.origin!=='user') throw new Error('仅限本地人工会话');
  const root=pathKey(conv.project);
  const key='chat:project-grants:'+root;
  const learningKey='chat:learning-project:'+root;
  const session=scoped(store,'chat:scoped-grants:'+conv.id,root);
  let grants=scoped(store,key,root);
  if(change?.action==='learning') store.setState(learningKey,change.enabled);
  if(change?.action==='routing') store.setState('chat:expert-route-project:'+root,change.mode);
  if(change?.action==='remember') {
    const grant=session.find(g=>view(g).id===change.id);
    if(!grant) throw new Error('本会话授权已失效，请刷新');
    if(!grants.some(g=>view(g).id===change.id)) {
      if(grants.length>=100) throw new Error('项目授权已满，请先撤销不用的命令');
      grants=[...grants,grant];
      store.setState(key,grants);
    }
  } else if(change?.action==='revoke') {
    grants=grants.filter(g=>view(g).id!==change.id);
    store.setState(key,grants);
  }
  const ids=new Set(grants.map(g=>view(g).id));
  return {learning:store.getState<boolean>(learningKey)!==false,routing:projectRouteMode(store,conv.project,!!conv.autoRoute&&conv.autoRoute!=='manual'),grants:grants.map(view),
    candidates:session.map(view).filter(g=>!ids.has(g.id))};
}
