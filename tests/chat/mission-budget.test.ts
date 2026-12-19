import test from 'node:test';
import assert from 'node:assert/strict';
import {readings} from '../../presentation/mission-budget.ts';
test('dashboard never double counts scope and never invents missing settlements',()=>{
 const b={actual:130,active:50,uncertain:5,remaining:15};
 const tally=readings([{usageBudget:b,observedTokens:260},{observedTokens:12},{},{}]);
 assert.deepEqual(tally,{...b,accounts:1,observed:12,observations:1});
 assert.equal(readings([{}]).observations,0);
});
