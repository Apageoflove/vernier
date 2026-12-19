import { planDuty } from './duty.ts';
import type { Living } from './living-goals.ts';
import { methods,nativeClause,sensitiveWork } from './native-methods.ts';
import { effortFor } from './auto-route.ts';
import {type ModelInfo,type ThinkingLevel,type TurnBlock} from './types.ts';

// Pure projection of a host snapshot. Neither quoted tool text nor the model's
// explanation is an input. A handoff changes the method, never the write lease.
export function progressRoute(state:Living,blocks:readonly TurnBlock[],errors:number,model:ModelInfo,
  current:ThinkingLevel,eligible:(name:string)=>boolean){
  const goal=state.nodes.find(n=>n.id===state.focus&&n.state==='open');
  if(!goal||state.conflicts.length)return;
  const latest=blocks.findLast(b=>b.kind==='subagent');
  const rejected=latest?.verdict==='FAIL'||latest?.status==='failed';
  const changed=state.seen.length>1;
  if(!changed&&!errors&&!rejected)return;
  const action=planDuty(goal.text);
  const role=errors>=2?'debug':rejected?'verify':action.role;
  if(!role&&changed&&action.stage==='direct'&&!errors&&!rejected){
    const thinking=effortFor(model,0);
    return {key:[state.epoch,goal.id,'direct',model.id,thinking].join('/'),role:'direct',duty:'直接处理',
      thinking,reason:'目标修订',guard:'沿用原权限',risk:'常规',clause:''};
  }
  if(!role||!eligible(role)||!Object.hasOwn(methods,role))return;
  const [duty,risk,,guard]=methods[role]!;
  const reason=errors>=2?'连续工具错误':rejected?'子任务未通过':errors?'工具失败':'目标修订';
  const target=effortFor(model,errors>=2||rejected||sensitiveWork(role,goal.text)?2:1);
  const thinking=changed||errors>=2||rejected ? target : current;
  const key=[state.epoch,goal.id,role,reason,model.id,thinking].join('/');
  return {key,role,duty,thinking,reason,guard,risk,clause:duty==='实施'?'':nativeClause(role)};
}