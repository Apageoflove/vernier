// Handle local skill settings and bind hook activity to the selected project conversation.
import {existsSync,realpathSync} from 'node:fs';
import {readFile,readdir,rename} from 'node:fs/promises';
import {isAbsolute,join,resolve} from 'node:path';
import {agentDeniedRoots,inWorkZone,pathKey,withProtectedFloor} from '../platform.ts';
import {allSkills,assertNoRedirect,atomicWrite,createSkillManageTool,skillPreferences,skillsRoot,validateName} from './skills.ts';
import {coveredSkills,routeSkills,usage30d,indexView} from './skill-router.ts';
import {embeddedExpertCapabilities} from './expert-capabilities.ts';
import {importSkill} from './skill-import.ts';
import {withLock} from './memory.ts';
import {approveHooks,hookActivity,hookSettings,type HookConfig} from './user-hooks.ts';
import type {ChatStore} from './types.ts';
export class ReadOnlySkillError extends Error {}
function similarSkills(skills:ReturnType<typeof allSkills>) {
  const grams=skills.map(s=>{
    const text=s.description.toLowerCase().replace(/\s+/g,' ');
    return new Set(Array.from({length:Math.max(0,text.length-1)},(_,i)=>text.slice(i,i+2)));
  });
  const pairs=[];
  for(let i=0;i<skills.length;i++) for(let j=i+1;j<skills.length;j++) {
    const a=grams[i]!,b=grams[j]!;
    if(!a.size || !b.size) continue;
    let common=0;for(const g of a) if(b.has(g)) common++;
    const similarity=common/(a.size+b.size-common);
    if(similarity>0.9) pairs.push({a:skills[i]!.name,b:skills[j]!.name,similarity});
  }
  return pairs;
}
export function skillSettings(runtime:string,store:ChatStore,roots:()=>readonly string[]) {
  const root = resolve(skillsRoot(runtime)), archive = join(root,'.archive');
  return async (path:string,b:Record<string,unknown>) => {
    if (path.startsWith('hooks')) {
      const project = String(b.project ?? '');
      if (project && !inWorkZone(project,[...withProtectedFloor(roots()),...agentDeniedRoots(runtime).write])) throw Error('项目路径受保护');
      const id = b.conversationId;
      if (id !== undefined) {
        const session = typeof id === 'string' && id ? store.getConversation(id) : null;
        const remote = process.env.HARNESS_SSH_PROJECT?.trim();
        if (!session || session.id !== id || session.archived || session.origin !== 'user' || session.mode !== 'chat'
            || !isAbsolute(project) || pathKey(session.project) !== pathKey(project)
            || (remote && pathKey(remote) === pathKey(project)) || !existsSync(project)
            || pathKey(realpathSync.native(project)) !== pathKey(project)) throw new ReadOnlySkillError('当前会话无权查看该项目的钩子');
      }
      if (path === 'hooks/inspect' && typeof id === 'string') {
        return { ...hookSettings(store,project,false), ...hookActivity(runtime,store,id,project) };
      }
      if (path === 'hooks' || path === 'hooks/inspect') return hookSettings(store,project,false);
      if (path === 'hooks/save' && b.trust === true) return approveHooks(runtime,store,roots(),b.config as HookConfig,project,false);
      if (path === 'hooks/revoke' && project) { store.setState('chat:hooks:'+pathKey(project),null); return hookSettings(store,project,false); }
      throw Error('请在设置页确认信任钩子');
    }
    const prefs = skillPreferences(runtime), skills = allSkills(runtime);
    const counts = path === 'skills' ? usage30d(store) : {};
    if(path==='skills/router') { const model=b.modelId; if(model!==null && (typeof model!=='string' || model.length>300)) throw Error('路由模型无效'); store.setState('chat:skill-router-model',model);return {ok:true}; }
    if (path === 'skills') return {capabilities:embeddedExpertCapabilities,budget:indexView(runtime,128000).budget,routerModel:store.getState<string>('chat:skill-router-model'),skills:skills.map(s=>({...s,pendingReview:prefs[s.name]?.pendingReview,uses30d:counts[s.name] ?? 0,enabled:prefs[s.name]?.enabled !== false,autoRoute:(prefs[s.name]?.autoRoute ?? s.autoRoute) !== false,triggers:prefs[s.name]?.triggers ?? s.triggers,covered: Object.hasOwn(coveredSkills,s.name) ? coveredSkills[s.name] : undefined})),archived:existsSync(archive)?(await readdir(archive)).filter(id=>/^[a-f0-9-]{36}_/.test(id)):[]};
    if(path==='skills/duplicates') return {pairs:similarSkills(skills)};
    if (path === 'skills/route-preview') return routeSkills(runtime,String(b.text ?? ''),Array.isArray(b.attachments)?b.attachments.map(a=>String(a?.path ?? a?.name ?? a)):[]);
    if (path === 'skills/import') return importSkill(runtime,String(b.path ?? ''),roots());
    if (path === 'skills/restore') {
      const id = String(b.id), name = id.slice(37);
      if (!/^[a-f0-9-]{36}_/.test(id) || validateName(name)) throw Error('归档编号无效');
      const target = join(root,name), source = join(archive,id);
      return withLock(`skill:${target}`,async()=>{
        if (await assertNoRedirect(root,source) || existsSync(target) || allSkills(runtime).some(s=>s.name===name && s.source!=='bundled')) throw Error('技能冲突或归档路径无效');
        await rename(source,target); return {ok:true};
      });
    }
    const name = String(b.name ?? ''), invalid = validateName(name);
    if (invalid) throw Error(invalid);
    const skill = skills.find(s=>s.name===name);
    if (path !== 'skills/create' && !skill) throw Error('找不到技能');
    if(path==='skills/delete' && skill?.source!=='runtime') throw new ReadOnlySkillError('外部和内嵌技能只读，可在设置中停用');
    if (path === 'skills/view') return {content:await readFile(skill!.path,'utf8')};
    if (path === 'skills/update') return withLock(`skills-state:${runtime}`,async()=>{
      const state = skillPreferences(runtime), p = state[name] ?? {};
      for (const k of ['enabled','autoRoute'] as const) if (k in b) {if(typeof b[k]!=='boolean') throw Error('需要布尔值');p[k]=b[k];}
      if ('triggers' in b) {if(!Array.isArray(b.triggers) || b.triggers.length>64 || b.triggers.some(t=>typeof t!=='string'||!t.trim()||t.length>120)) throw Error('触发词无效');p.triggers=b.triggers;}
      if(b.enabled===true)delete p.pendingReview;
      state[name]=p;await atomicWrite(join(runtime,'chat','skills-state.json'),JSON.stringify(state));return {ok:true};
    });
    if (path === 'skills/create' || path === 'skills/delete') {
      const action = path.split('/')[1];
      const result = await createSkillManageTool(runtime).execute('settings',{action,name,content:b.content} as never,undefined,undefined,undefined as never);
      if(result.isError) throw Error(result.content[0]?.type==='text'?result.content[0].text:'技能操作失败');
      return {ok:true};
    }
    throw Error('未知技能操作');
  };
}