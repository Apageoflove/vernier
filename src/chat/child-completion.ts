import {createHash} from 'node:crypto';
import {textSeam} from './text-checkpoint.ts';

/** Never turn leaked markup into executable operations. Keep quoted examples intact. */
export function visibleReport(raw:string) {
  const parts=raw.split(/(```[\s\S]*?```|`[^`\n]*`)/u);
  return parts.map((s,i)=>{
    if(i%2)return s;
    const plain=s.replace(/\]<\]minimax\[>\[/giu,'')
      .replace(/<(?:tool_call|tool_calls|function_calls)\b[^>]*>[\s\S]*?<\/(?:tool_call|tool_calls|function_calls)>/giu,'')
      .replace(/<\|(?:tool_call|tool_calls|function_call)[^|]*\|>[\s\S]*$/giu,'');
    if(/<(?:tool_calls?|invoke|function_calls?)\b/i.test(plain))return '';
    return plain;
  }).join('').replace(/^[\s\u200B-\u200D\uFEFF]*(?:RESULT|VERDICT)\s*[:：]\s*(?:PASS|ISSUES|BLOCKED|FAIL)\s*$/iu,'')
    .replace(/^[\s\u200B-\u200D\uFEFF]+$/u,'');
}

type Slice={text:string;stop:string|null};
type Cursor={owner:string;segments:number;chars:number;digest:string};
const digest=(owner:string,n:number,text:string)=>createHash('sha256').update(JSON.stringify([owner,n,text])).digest('hex');

/** The owner is bound to the turn, agent, model and project. The child session
 * persists its messages. The card keeps the last verified public prefix and digest.
 * Each advance must add text. A reasoning-only finish gets one chance to start. */
export async function completeChild(first:Slice,owner:string,io:{
  alive:()=>boolean;
  checkpoint:(point:Cursor,body:string)=>void;
  read:()=>string|undefined;
  next:(prompt:string)=>Promise<Slice>;
}){
  let {text,stop}=first;
  text=visibleReport(text);
  let segments=1;
  while(stop==='length'||(stop==='stop'&&!text.trim())){
    if(!io.alive()||!text.isWellFormed())throw Error('子代理续写条件不满足');
    if(!text.trim())text='';
    const point={owner,segments,chars:text.length,digest:digest(owner,segments,text)};
    io.checkpoint(point,text);
    const valid=()=>io.alive()&&io.read()===text&&digest(owner,segments,text)===point.digest;
    if(!valid())throw Error('子代理检查点已变更');
    const seam=textSeam(text,true);
    const reply=await io.next(seam.prompt);
    const chunk=visibleReport(reply.text);
    let merged=seam.append(chunk), added=1;
    // A standalone envelope can precede an otherwise byte-exact continuation.
    if(!merged && text && /^(?:RESULT|VERDICT): (PASS|ISSUES|FAIL|BLOCKED)\r?\n\r?\n/u.test(chunk))
      merged=seam.append(chunk.replace(/^(?:RESULT|VERDICT): \w+\r?\n\r?\n/u,''));
    if(!merged && valid() && text.length>=64 && chunk.trim() && reply.stop==='stop'){
      // The missing overlap cannot be inferred. Re-request from the last complete
      // line, and accept only a unique boundary AND a full copy of the old tail.
      const at=text.lastIndexOf('\n',text.length-2)+1;
      const prefix=text.slice(0,at), tail=text.slice(at);
      const proof=Array.from(prefix.slice(-256)).slice(-96).join('');
      if(proof.length>=24 && tail.length<=2048 && prefix.indexOf(proof)===prefix.length-proof.length){
        const replay=await io.next('接缝缺失。只输出以下原文（解码 JSON），从上一完整行开始逐字重放，再补全余下正文，不要报告头或工具：\n'+JSON.stringify(proof+tail));
        const part=visibleReport(replay.text);
        if(valid() && replay.stop==='stop' && part.startsWith(proof+tail) && part.isWellFormed()){
          merged=seam.append(Array.from(text.slice(-132)).slice(-64).join('')+part.slice(proof.length+tail.length));
          added++;
        }
      }
    }
    if(!valid()||!merged||!['length','stop'].includes(reply.stop??''))throw Error('子代理续写无进展或接缝不符，已保留检查点');
    text=merged;stop=reply.stop;segments+=added;
  }
  if(stop!=='stop'||!text.trim()||!io.alive())throw Error('缺少完整子代理正文');
  return {text,segments};
}
