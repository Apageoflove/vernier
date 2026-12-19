import test from 'node:test';
import assert from 'node:assert/strict';
import { textSeam } from '../../src/chat/text-checkpoint.ts';
test('restart from a unique full line preserves its exact bytes or stops on ambiguity',()=>{
  const line='export const sample39 = 39;\nexport const sample40 = 40;\nexport const sample41 = 41;\n';
  const source='// 🌳\r\n'+line;
  const extra='export const sample42 = 42;\n';
  assert.equal(textSeam(source).append(line+extra),source+extra);
  for(const invalid of [line.trim()+extra,line+line+extra,' '+line+extra,line.slice(1)+extra,line])assert.equal(textSeam(source).append(invalid),undefined);
  assert.equal(textSeam(line+line).append(line+extra),undefined);
});
