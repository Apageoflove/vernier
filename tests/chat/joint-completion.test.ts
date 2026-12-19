import {test} from 'node:test';
import assert from 'node:assert/strict';
import {completeChild} from '../../src/chat/child-completion.ts';
test('child completion checks each exact seam, including an empty initial response',async()=>{
 let body='',n=0;
 const io={alive:()=>true,read:()=>body,checkpoint:(_:unknown,t:string)=>{body=t;},
   next:async()=>({text:body+'💡\r\n',stop:++n===9?'stop':'length'})};
 assert.deepEqual(await completeChild({text:'',stop:'length'},'a',io),{text:'💡\r\n'.repeat(9),segments:10});
 for(const next of [async()=>({text:'',stop:'stop'}),async()=>({text:'wrong',stop:'stop'}),
    async()=>{body='tamper';return {text:'ab',stop:'stop'};}])
    await assert.rejects(completeChild({text:'a',stop:'length'},'a',{...io,next}));
 await assert.rejects(completeChild({text:'',stop:'stop'},'a',{...io,next:async()=>({text:'',stop:'length'})}));
 await assert.rejects(completeChild({text:'x',stop:'length'},'a',{...io,alive:()=>false}));
});
