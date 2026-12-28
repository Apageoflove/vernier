import { createHash } from 'node:crypto';

function signature(name:string, args:unknown) {
  const json = JSON.stringify([name,args], (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key,value[key]]));
  });
  return createHash('sha256').update(json).digest('hex');
}

export class ToolLoop {
  private recent:string[] = [];
  private reads = new Map<string,string>();
  private afterCompaction = false;
  private previousReads:Map<string,string> | undefined;
  constructor(limit = 3) {
    if (!Number.isInteger(limit) || limit < 2 || limit > 100) throw Error('Invalid tool repetition limit');
    this.limit = limit;
  }
  private readonly limit:number;
  pausedCalls() { return this.recent.slice(); }
  resetPrompt(calls:readonly string[] = []) { this.recent = calls.slice(-Math.max(4,this.limit)); }
  readSucceeded(path:string, args:unknown, version:string) {
    const key = signature(path,args);
    this.reads.delete(key);
    this.reads.set(key,version);
    if (this.reads.size > 512) this.reads.delete(this.reads.keys().next().value!);
  }
  compacted() { this.afterCompaction = true; this.previousReads = new Map(this.reads); }
  beginRound() {
    if (!this.afterCompaction) this.previousReads = undefined;
    this.afterCompaction = false;
  }
  check(name:string,args:unknown,path?:string,version?:string):string | undefined {
    // A checkpoint can preserve a location while losing its value. One narrow recovery read
    // remains subject to the ordinary repeated-call and alternating-call limits below.
    const limit = (args as {limit?: unknown} | null)?.limit;
    const excerpt = typeof limit === 'number' && Number.isInteger(limit) && limit > 0 && limit <= 32;
    if (!excerpt && name === 'read' && path && version && this.previousReads?.get(signature(path,args)) === version)
      return '压缩后重复读取相同版本及范围，已暂停。请引用已有材料或选择新的范围。';
    // A watcher reading the same range of a growing log is making progress.
    // Tie only host-verified read versions to the key, never a model-provided timestamp.
    const key = signature(name,name==='read' && path && version ? [args,path,version] : args);
    this.recent.push(key);
    if (this.recent.length > Math.max(4,this.limit)) this.recent.shift();
    const tail = this.recent.slice(-this.limit);
    if (tail.length === this.limit && tail.every(item => item === key)) return `相同工具和参数连续出现 ${this.limit} 次，已暂停。请改用新的证据或方法。`;
    const [a,b,c,d] = this.recent.slice(-4);
    if (d && a !== b && a === c && b === d) return '检测到 A-B-A-B 工具循环，已暂停。请改变查询或方法。';
  }
}

type Registry = {getActiveTools():string[];getAllTools():{name:string}[];setActiveTools(names:string[]):void};
export function restoreAuthorizedTools(registry:Registry,authorized:readonly string[]) {
  const before = registry.getActiveTools();
  const available = new Set(registry.getAllTools().map(t => t.name));
  const desired = [...new Set(authorized)].filter(n => available.has(n));
  if (before.length === desired.length && desired.every(n => before.includes(n))) return;
  registry.setActiveTools(desired);
  const tools = registry.getActiveTools();
  return {tools,added:tools.filter(n=>!before.includes(n)),removed:before.filter(n=>!tools.includes(n))};
}