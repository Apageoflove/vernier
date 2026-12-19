import { stripTypeScriptTypes,createRequire } from 'node:module';
const local=createRequire(import.meta.url);
type Syntax={type:string;start:number;end:number;loc:{start:{line:number}};id?:Syntax;key?:Syntax;name?:string;value?:unknown;init?:Syntax;computed?:boolean;body?:Syntax[]};

// Acorn is loaded only for an authorized source read. No project resolver, tsconfig,
// tsserver or application code runs. Stripping preserves line and source offsets.
function symbols(js:string,source:string,offset:number){
  const parser=local('./vendor/acorn.cjs') as {parse:(text:string,opts:object)=>Syntax};
  const config={ecmaVersion:'latest',locations:true,allowHashBang:true};
  let root:Syntax;
  try{root=parser.parse(js,{...config,sourceType:'module'});}
  catch{root=parser.parse(js,{...config,sourceType:'script',allowReturnOutsideFunction:true});}
  const anchors:string[]=[],warnings:string[]=[],hazards:string[]=[];
  const queue=[{node:root,owner:''}];
  let visited=0;
  while(queue.length&&visited++<20000){
    const {node,owner}=queue.pop()!;
    // Report syntax nodes, not strings that look like code in a fixture.
    if(hazards.length<6){
      const at=offset+node.loc.start.line-1;
      const expr=node as Syntax & {callee?:{object?:Syntax;property?:Syntax;computed?:boolean};finalizer?:Syntax};
      const c=expr.callee;
      if(node.type==='CallExpression'&&c&&!c.computed&&/^(?:it|test|describe|suite)$/.test(c.object?.name??'')&&
          (c.property?.name==='only'||c.property?.name==='skip'))hazards.push('聚焦或跳过测试@'+at);
      if(node.type==='TryStatement'&&expr.finalizer?.body?.some(n=>n.type==='ReturnStatement'))
        hazards.push('finally 返回覆盖异常@'+at);
      if(node.type==='CatchClause'&&/^catch\s*(?:\([^)]*\))?\s*\{\s*\}$/.test(js.slice(node.start,node.end)))
        hazards.push('空 catch@'+at);
    }
    let childOwner=owner;
    const id=node.type==='MethodDefinition'&&!node.computed?node.key:
      ['VariableDeclarator','ClassDeclaration','FunctionDeclaration'].includes(node.type)?node.id:undefined;
    if(id?.name){
      const key=(owner?owner+'.':'')+id.name.slice(0,60);
      if(anchors.length<24)anchors.push(key+'@'+(offset+id.loc.start.line-1));
      if(node.type==='ClassDeclaration')childOwner=id.name.slice(0,48);
      if(node.type==='VariableDeclarator'&&node.init?.type==='Literal'&&warnings.length<4){
        const annotation=source.slice(id.end,node.init.start).match(/^\s*:\s*(number|string|boolean)\s*=\s*$/)?.[1];
        const value=typeof node.init.value;
        if(annotation&&['string','number','boolean'].includes(value)&&annotation!==value)
          warnings.push(key+' 第 '+(offset+id.loc.start.line-1)+' 行，声明 '+annotation+'，实际 '+value);
      }
    }
    // Iterative traversal also handles deeply nested user files without recursion.
    for(const v of Object.values(node).reverse()){
      const children=Array.isArray(v)?v:[v];
      for(let i=children.length-1;i>=0;i--){
        const sub=children[i] as Syntax|undefined;
        if(sub&&typeof sub.type==='string')queue.push({node:sub,owner:childOwner});
      }
    }
  }
  return {anchors,warnings,hazards};
}
export function sourceLens(path:string,source:string,firstLine=1,complete=false) {
  if(!/\.[cm]?[jt]s$/i.test(path)||!source||Buffer.byteLength(source)>192*1024||!Number.isSafeInteger(firstLine)||firstLine<1)return '';
  if(!complete&&source.split(/\r?\n/).length<24)return '';
  let js:string;
  try{js=/\.[cm]?ts$/i.test(path)?stripTypeScriptTypes(source):source;}
  catch(error){
    const e=error as {code?:string;message?:string};
    if(!complete||e.code!=='ERR_INVALID_TYPESCRIPT_SYNTAX')return '';
    return '语法检查未通过 · '+e.message?.split('\n')[0]?.slice(0,140);
  }
  try{
    const {anchors,warnings}=symbols(js,source,firstLine);
    return [complete?'已解析写入内容（仅语法）':'',anchors.length?'AST 声明候选 · read(offset=行号)  '+anchors.join('  '):'',
      warnings.length?'字面量类型不匹配 · '+warnings.join('，'):''].filter(Boolean).join('\n');
  }catch(error){
    if(!complete||!(error instanceof SyntaxError))return '';
    return '语法检查未通过 · '+error.message.split('\n')[0]?.slice(0,140);
  }
}

/** Static diff guard. Compare counts, not line numbers, so moving old code
 * does not become a new violation. Unsupported syntax stays with diagnostics. */
export function changedHazards(path:string,before:string,after:string){
  if(!/\.[cm]?[jt]s$/i.test(path)||Math.max(Buffer.byteLength(before),Buffer.byteLength(after))>192*1024)return [];
  const parse=(text:string)=>symbols(/\.[cm]?ts$/i.test(path)?stripTypeScriptTypes(text):text,text,1).hazards;
  try{
    const prior=parse(before).map(h=>h.split('@')[0]);
    return parse(after).filter(h=>{
      const key=h.split('@')[0];
      const i=prior.indexOf(key);
      if(i>=0){prior.splice(i,1);return false}
      return key!=='聚焦或跳过测试'||/(?:[.](?:test|spec)[.]|[\\/](?:tests?|__tests__)[\\/])/i.test(path);
    });
  }catch{return []}
}
