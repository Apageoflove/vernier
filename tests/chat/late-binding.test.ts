import {test} from 'node:test';
import assert from 'node:assert/strict';
import { resolveWork,needsFullMethod } from '../../src/chat/late-binding.ts';
import type { TurnBlock } from '../../src/chat/types.ts';
test('defer, then use trusted outcomes, never file contents or a nested error',()=>{
 const q='看看这里怎么回事';
 const error={kind:'tool',name:'bash',id:'a',status:'error',result:'@expert:implement',args:{},startedAt:'',endedAt:null} as const;
 const read:TurnBlock={...error,name:'read',status:'done'};
 assert.equal(resolveWork(q).stage,'defer');
 assert.equal(resolveWork(q,[read]).role,undefined);
 assert.equal(resolveWork(q,[{...error,parentToolCallId:'x'}]).role,undefined);
 assert.equal(resolveWork(q,[error]).role,'debug');
 assert.equal(resolveWork(q,[read],'check').role,'review');
 assert.equal(resolveWork('只回一句收到',[error],'change').stage,'direct');
 assert.equal(resolveWork('评审系统架构').stage,'defer');
 assert.equal(resolveWork('重构解析器，并补测试').role,'refactorer');
 assert.equal(resolveWork('检查权限隔离').role,'security-auditor');
 assert.equal(needsFullMethod('审查 a.ts 与 b.ts'),true);
});
