// Exercise real form serializers and ledger export without mounting a desktop.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {jobPayload, csv, decodeBots, botPatch, consumption} from '../../presentation/settings-extra.ts';
test('weekly, restricted watch jobs and modified bot accounts round trip with least privilege',()=>{
 const base={id:'b',name:' test ',schedule:{type:'weekly',weekdays:[]},enabled:true,assistantWatch:true,releaseSourceId:'x'};
 assert.throws(()=>jobPayload(base));
 const result=jobPayload({...base,schedule:{...base.schedule,weekdays:[1,2]},project:'no',prompt:'no',access:'edit'});
 assert.deepEqual(result,{name:'test',id:'b',timeZone:'Asia/Shanghai',enabled:true,schedule:{type:'weekly',time:'09:00',weekdays:[1,2]}});
 assert.throws(()=>jobPayload({name:'x',schedule:{type:'interval'},project:'x',prompt:''}));
 assert.throws(()=>decodeBots([{name:'x',id:'a'},{name:'y',id:'A'}]));
 assert.equal(decodeBots([{name:'demo',id:'x',token:'bad'}])[0].token,undefined);
 const patch=botPatch({name:' b ',enabled:false,project:' e ',persona:'',access:'read'},[{kind:'telegram',token:'***',allow:'\n 1\n2\n',proxy:'',enabled:true}]);
 assert.deepEqual(patch.channels[0].allowUsers,['1','2']);
 assert.equal(patch.channels[0].token,'***');
});
test('export is formula-safe, nullable and currency-aware',()=>{
 const r=csv([{requestId:null,turnId:'a',agent:'\u200b =RUN("x")',model:'@test',input:0}]);
 assert.ok(r.includes("'@test")&&r.includes("'\u200b =RUN")&&r.includes('"0"')&&r.includes('缺价')&&r.includes('未上报'));
 assert.equal(consumption({requests:0,legacyTurns:3}),'3 个历史轮次请求数未上报');
});
