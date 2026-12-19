import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { McpHost } from '../../src/chat/mcp-host.ts';
import { tmpRoot } from '../helpers/platform.ts';

test('stdio MCP isolates initialize failure and returns synthetic diagnostics after reconnection', async () => {
  mkdirSync(tmpRoot,{recursive:true});
  const root=mkdtempSync(join(tmpRoot,'m1-mcp-'));
  const script=join(root,'service.mjs');
  writeFileSync(script, `import {createInterface} from 'node:readline';
    for await (const line of createInterface({input:process.stdin})) {
      const req=JSON.parse(line);
      if (req.id===undefined) continue;
      if (req.method==='initialize' && process.argv[2]==='fail') { console.error('synthetic initialization failure'); process.exit(1); }
      const result=req.method==='initialize' ? {protocolVersion:req.params.protocolVersion,serverInfo:{name:'synthetic',version:'1'},capabilities:{tools:{}}} :
        req.method==='tools/list' ? {tools:[{name:'diagnostics',description:'fixture',inputSchema:{type:'object'}}]} : {content:[{type:'text',text:'fixture.ts:1: diagnostic restored'}]};
      console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result}));
    }`);
  const host=new McpHost();
  const endpoint=(mode:string)=>({command:process.execPath,args:[script,mode]});
  try {
    const [failure,healthy]=await Promise.allSettled([host.run('broken',endpoint('fail'),root),host.run('healthy',endpoint('ok'),root)]);
    assert.equal(failure.status,'rejected');
    assert.match(host.failure('broken'),/synthetic initialization failure/);
    assert.equal(healthy.status,'fulfilled');
    assert.equal(host.failure('healthy'),'');
    const recovered=await host.run('broken',endpoint('ok'),root);
    assert.equal(recovered.tools?.[0]?.name,'diagnostics');
    const result=await host.run('broken',endpoint('ok'),root,{name:'diagnostics',args:{}});
    assert.match(JSON.stringify(result.content),/diagnostic restored/);
  } finally {await host.close();rmSync(root,{recursive:true,force:true});}
});
