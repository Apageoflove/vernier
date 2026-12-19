import test from 'node:test'
import assert from 'node:assert/strict'
import {corroboratedTopic,evidenceSubject,evidenceTopic} from '../src/chat/knowledge-alignment.ts'
test('a perfect context or language bonus cannot admit a weak subject',()=>{
 for(const bad of [NaN,0,.12,.249,-Infinity])assert.equal(corroboratedTopic(.4,.4,.075,bad,.1),undefined)
 assert.equal(corroboratedTopic(.29,.28,.05,.8,.1),undefined)
 assert.equal(corroboratedTopic(.32,.26,.065,.29,.1),undefined)
 assert.ok(corroboratedTopic(.32,.31,.05,.38,.25)<corroboratedTopic(.32,.31,.05,.38,.12))
 assert.equal(corroboratedTopic(.4,.4,0),evidenceTopic(.4,.4,0))
})
test('auxiliary view retains negation, object and exact lookup boundaries',()=>{
 assert.equal(evidenceSubject('请问怎样查询下一次日全食的时间？',['查询','日全食','时间']),'日全食')
 assert.equal(evidenceSubject('How do I renew a badge?',['do','renew','badge']),'renew badge')
 assert.equal(evidenceSubject('是否不支持录音？',['是否','不','录音']),'不支持录音')
 assert.equal(evidenceSubject('file',['a','b','zqid123']),undefined)
})
