import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../../workbench/index.html', import.meta.url), 'utf8');

test('sidebar About button opens the About popover that credits Hermes and ZCode', () => {
  assert.match(html, /id="btn-about"[^>]*popovertarget="about-harness"/);
  const about = html.match(/<section class="about" id="about-harness" popover[\s\S]*?<\/section>/)?.[0] ?? '';
  assert.ok(about, 'about popover present');
  for (const text of ['Trutina自己的做法', '从 Hermes 借鉴', '从 ZCode 借鉴', 'MIT', 'Apache-2.0']) assert.ok(about.includes(text), text);
  assert.match(about, /popovertargetaction="hide"/);
});

test('About lists the network connections and telemetry scope', () => {
  const about = html.match(/id="about-harness"[^>]*>([\s\S]*?)<\/section>/)?.[1] ?? '';
  const details = about.match(/<details>\s*<summary>本地数据与对外连接<\/summary>([\s\S]*?)<\/details>/)?.[1] ?? '';
  for (const topic of ['模型请求', '模型目录', '预算与账单', '插件', '消息频道', 'SSH 远程工作区', '遥测']) {
    assert.ok(details.includes(topic), topic);
  }
});
