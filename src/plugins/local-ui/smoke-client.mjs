import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { McpHost } from '../../chat/mcp-host.ts';

const endpoint = JSON.parse(readFileSync(0, 'utf8'));
const host = new McpHost();
const run = (invocation) => host.run('browser', endpoint, process.env.TEMP, invocation);
const call = async (name, args = {}) => {
  const result = await run({ name, args });
  assert.equal(result.isError, false);
  return result.content[0];
};
try {
  const denied = await fetch(endpoint.url, { method: 'POST' });
  assert.equal(denied.status, 403);
  const origin = await fetch(endpoint.url, { method: 'POST', headers: { ...endpoint.headers, Origin: 'null' } });
  assert.equal(origin.status, 403);
  assert.equal((await run()).tools.length, 4);
  const draft = await call('page_fill', {role:'textbox', label:'Title', text:'sample only'});
  assert.deepEqual(JSON.parse(draft.text), {status:'draft_filled', submission:'not_started'});
  const click = await call('page_click', {role:'checkbox', label:'Reviewed'});
  assert.deepEqual(JSON.parse(click.text), {status:'control_clicked', submission:'not_started'});
  for (const [label, status, submission] of [['Submit sample','submission_blocked','not_started'],
    ['Missing button','action_failed','unconfirmed']]) {
    const result = await run({name:'page_click', args:{role:'button',label}});
    assert.equal(result.isError, true);
    const receipt = JSON.parse(result.content[0].text);
    assert.equal(receipt.status, status);
    assert.equal(receipt.submission, submission);
  }
  const snapshot = (await call('page_snapshot')).text;
  assert.match(snapshot, /sample only/);
  assert.match(snapshot, /\[checked\]/);
  const image = await call('page_screenshot');
  assert.equal(image.mimeType, 'image/jpeg');
  assert.equal(Buffer.from(image.data, 'base64').readUInt16BE(), 0xffd8);
} finally {
  await host.close();
}
