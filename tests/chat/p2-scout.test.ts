import {test} from 'node:test';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpRoot} from '../helpers/platform.ts';
import {scout} from '../../src/chat/workspace-scout.ts';
test('handoff routing requires permission, a literal user request and a non-secret note',()=>{
 const dir=mkdtempSync(join(tmpRoot,'limited-scout-'));
 const note=join(dir,'handoff.md'),content='这是专用的交接文本，请核实延迟';
 writeFileSync(note,content);writeFileSync(join(dir,'main.ts'),content);
 const notes:string[]=[];
 const read=(t:string,allow=true)=>scout(dir,t,()=>allow,n=>notes.push(n));
 read('当前项目');read('读交接',false);assert.equal(notes.length,0);
 const receipt=read('读交接');assert.equal(notes.length,1);
 assert.ok(!JSON.stringify(receipt).includes(content));
 writeFileSync(note,'password: mock');read('读交接');assert.equal(notes.length,1);
});
