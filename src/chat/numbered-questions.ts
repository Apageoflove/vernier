/** Ignore examples and preserve the original numbering, including short questions. */
const marker=/^\s*(?:#{1,6}\s+)?(?:[-*]\s+)?(?:\*\*)?(?:第\s*|问题\s*|Q\s*|[（(])?(\d{1,3})\s*(?:[.．](?!\d)|[、:：)）]|问[：:]?)(?:\*\*)?\s*(.*?)\s*$/iu;

function linesOutsideCode(text:string){
  let fence='';
  return text.split(/\r?\n/).map(line=>{
    const delimiter=/^\s*(~~~+|\x60{3,})/.exec(line)?.[1];
    if(delimiter){
      if(!fence)fence=delimiter;
      else if(delimiter.startsWith(fence))fence='';
      return '';
    }
    return fence?'':line;
  });
}

// A textual reply cannot fulfil a request for a side effect. Keep explanations
// about tools separate from instructions to actually run them.
export function actionRequired(text:string){
  const body=text.replace(marker,'$2').trim();
  if (/^(?:请)?(?:禁止|不要|无需|请勿|不得|不许|只读|不能)/u.test(body) ||
      (/[?？]$/u.test(body) && !/^(?:请(?:你)?|帮我|麻烦|please\s)/iu.test(body))) return false;
  if (/^(?:如何|怎样|怎么|为什么|能否解释|请(?:解释|说明|分析|介绍)|how (?:can|do|to)\b)/iu.test(body)) return false;
  return /(?:保存(?:到|为|至|结果|文件)?|写入|落盘|导出|创建|新建|修改|删除|更新文件|提交|部署|安装|执行|运行|跑测试|生成(?:报告|文件)|\b(?:save|write|create|edit|delete|run|deploy|commit|export)\b)/iu.test(body);
}

// Ignore the numbering of nested solution steps. An entire pasted list may
// itself be indented, so compare against the shallowest marker in this text.
function listDepth(lines:string[]){
  let depth=Infinity;
  for(const line of lines)if(marker.test(line))depth=Math.min(depth,line.search(/\S/u));
  return depth;
}

export function numberedQuestions(input:string){
  const lines=linesOutsideCode(input);
  const depth=listDepth(lines);
  const runs:Array<{start:number;end:number;items:string[]}>= [];
  let run:typeof runs[number]|undefined;
  for(const [index,line] of lines.entries()){
    if(!line.trim())continue;
    const match=marker.exec(line);
    if(match && run && line.search(/\S/u)>depth){
      run.items[run.items.length-1]+='\n'+line.trim();
      run.end=index;
      continue;
    }
    if(!match){
      if(run&&/^\s+\S/u.test(line)&&!actionRequired(line)){
        run.items[run.items.length-1]+='\n'+line.trim();
        run.end=index;
      }else run=undefined;
      continue;
    }
    if(Number(match[1])===1){
      run={start:index,end:index,items:[]};
      runs.push(run);
    }
    if(!run||Number(match[1])!==run.items.length+1){run=undefined;continue;}
    run.end=index;
    run.items.push(line.trim());
  }
  const groups=runs.filter(group=>group.items.length>=2&&(
    /问题|请回答|逐[题项]回答|questions?\b/iu.test(lines.slice(0,group.start).filter(s=>s.trim()).at(-1)??'')||
    group.items.filter(item=>/[?？]/u.test(item)).length>=2));
  if(!groups.length)return;
  // The ledger uses a stable ordinal across lists. Preserve each original label
  // in the quoted text. One occurrence of an answer can settle only one item.
  const covered=new Set<number>();
  for(const group of groups)for(let i=group.start;i<=group.end;i++)covered.add(i);
  const outside=lines.filter((_,i)=>!covered.has(i)).map(s=>s.trim()).filter(Boolean);
  // Negation scopes a list ("禁止调用工具、运行命令、读写文件").
  // Split on the start of a new instruction, never between list members.
  const clauses=outside.flatMap(line=>line.split(
    /(?<=[。；;，,：:\s])\s*(?:但(?:是)?\s*)?(?=禁止|不要|不得|不许|只读|请把|请将|另外|此外)/u
  )).map(line=>line.trim()).filter(Boolean);
  const rules=clauses.filter(s=>/^(?:全程|始终|全局|只读|禁止|必须|不许|不得|不能|先别|不要|不准|只允许|仅允许|严禁|格式|输出要求)/u.test(s));
  const extras=clauses.filter(s=>!rules.includes(s)&&(
    /^(?:另外|此外|同时请|还需|附加要求|请(?:创建|修改|实现|编写|生成|导出|提交|保存|运行))/u.test(s)||
    (!marker.test(s)&&actionRequired(s)&&!/^(?:背景|举例|例如|示例|说明|规则|已|曾经)/u.test(s))));
  return {items:groups.flatMap(group=>group.items),rules,extras};
}

/** Presence is delivery evidence only. Correctness still needs an independent receipt. */
export function missingAnswers(answer:string,questions:number[],prompts?:Map<number,string>) {
  const found=new Set<number>();
  let heading:number|undefined;
  let offset=0, last=0;
  const lines=linesOutsideCode(answer);
  const depth=listDepth(lines);
  for(const line of lines){
    const match=line.search(/\S/u)>depth?null:marker.exec(line);
    if(match){
      const local=Number(match[1]);
      if (local===1 && last>=2 && prompts?.get(last+offset+1)?.match(marker)?.[1]==='1') offset+=last;
      last=local;
      heading=offset+local;
    }
    const content=(match?.[2]??line).replace(/[*_#\s]/g,'');
    if (!heading || !content) continue;
    const prompt=prompts?.get(heading)?.replace(marker,'$2').replace(/[*_#\s]/g,'');
    if (content===prompt || /[?？]$/u.test(content)) continue;
    const plain=content.replace(/[，,。.!！…]+$/u,'');
    if(!plain || /^(?:暂未作答|尚未回答|未作答|未回答|待补充|待回答|稍后回答|暂无答案)(?:[，,。:：]|$)/u.test(plain) || /^(?:以上(?:仅供参考|是|为|就是|回答)|仅供参考|希望对你有帮助|如有需要|欢迎追问|---+$)/iu.test(plain) ||
      /^(?:(?:尚|暂时|暂|还)?未(?:能)?(?:回答|完成|作答|解答|提供|处理)|(?:待|稍后|稍等|后续|有待)(?:再)?(?:补充|回答|作答|处理|确认|定)|(?:会|我会|将|我将)?(?:尽快|稍后)(?:处理|补充|回答|完成)|好的?|可以的|收到|明白了?|略|见上|同上|TODO|TBD|N\/A|pending|[-—.]+)$/iu.test(plain)){
      heading=undefined;
      continue;
    }
    found.add(heading);
    heading=undefined;
  }
  return questions.filter(q=>!found.has(q));
}
