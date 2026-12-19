import assert from 'node:assert/strict';
import test from 'node:test';
import { rewriteStyle } from '../../src/chat/prompt-optimize.ts';
test('style depends on the execution target, not the optimizer',()=>{
 for(const family of ['Claude','GPT','GLM','Gemini'])assert.match(rewriteStyle(family),/宏观许愿式/);
 for(const family of ['DeepSeek','MiniMax','unknown'])assert.match(rewriteStyle(family),/工程式/);
});
