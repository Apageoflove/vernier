'use strict';
const {test}=require('node:test'), assert=require('node:assert/strict'), vm=require('node:vm');
const code=require('node:fs').readFileSync(require.resolve('../../workbench/assets/voice-capture.js'),'utf8');
function sample(sampleRate, hz, extra=0){
  let Capture;
  const frames=[];
  vm.runInNewContext(code,{sampleRate,AudioWorkletProcessor:class{port={postMessage:m=>frames.push(m)}},registerProcessor:(_,c)=>Capture=c});
  const proc=new Capture();
  for(let i=0;i<sampleRate+extra;i+=128) {
    const mono=Float32Array.from({length:Math.min(128,sampleRate+extra-i)},(_,j)=>.6*Math.sin(2*Math.PI*hz*(i+j)/sampleRate));
    proc.process([[mono,mono]]);
  }
  proc.port.onmessage();
  assert.ok(frames.pop().done);
  return frames;
}
for(const rate of [48000,44100,16000])test(rate+' Hz continuous PCM16 LE and short final fragment',()=>{
  const frames=sample(rate,1000,rate/100);
  assert.equal(frames.length,11); assert.equal(frames.pop().pcm.byteLength,320);
  for(const {pcm,rms} of frames){
    assert.equal(pcm.byteLength,3200);assert.ok(rms>.41&&rms<.43);
    const values=Buffer.from(pcm);
    assert.ok(Math.abs(values.readInt16LE(600))<=19750);
    assert.equal(Math.sign(values.readInt16LE(600)),-Math.sign(values.readInt16LE(616)));
  }
});
test('12 kHz is suppressed before decimation',()=>{
  for(const rate of [44100,48000])assert.ok(sample(rate,12000).slice(1).every(f=>f.rms<.0001));
});
