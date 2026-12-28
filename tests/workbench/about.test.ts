import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../../workbench/index.html', import.meta.url), 'utf8');

const guide=readFileSync(new URL('../../docs/trutina-current-guide.md',import.meta.url),'utf8').split('## 本地数据、外部连接与项目来源').at(-1);
test('the retired sidebar About dialog lives in the guide with attribution',()=>{
  assert.doesNotMatch(html,/btn-about|about-harness|从 Hermes 借鉴/);
  for(const topic of ['VERNIER 的设计与实现','从 Hermes 借鉴','从 ZCode 借鉴','MIT','Apache-2.0'])assert.ok(guide.includes(topic),topic);
});

test('guide retains the network connections and telemetry scope',()=>{
  const details=guide.split('本地数据与对外连接').at(-1).split('VERNIER 的设计与实现')[0];
  for (const topic of ['模型请求', '模型目录', '预算与账单', '插件', '消息频道', 'SSH 远程工作区', '遥测']) {
    assert.ok(details.includes(topic), topic);
  }
});
