import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const options = process.argv.slice(2);
if (options.some(flag => !['--typescript', '--smoke','--all'].includes(flag)) ||
    (options.includes('--typescript') && options.includes('--all'))) {
  throw new Error('Usage: node rust/tools/preview.mjs [--typescript | --all] [--smoke]');
}
const smoke = options.includes('--smoke');
const rust = !options.includes('--typescript');
const root = fileURLToPath(new URL('../../', import.meta.url));
const pi = join(root, '../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent');
if (!existsSync(join(pi, 'node_modules/typebox/build/index.mjs')) ||
    !existsSync(join(pi, 'dist/utils/tools-manager.js'))) {
  throw new Error('缺少 Pi 运行依赖。请按 R17 README 在仓库旁的 pi-agent/npm-global 准备 pi-coding-agent 1.6.0。');
}
const temp = realpathSync(tmpdir());
if (process.platform === 'win32' && !/^E:/i.test(temp)) {
  throw new Error('预览要求 TEMP 指向 E 盘独立临时目录');
}
const profile = mkdtempSync(join(temp, 'vernier-preview-'));
const env = {};
for (const key of ['SystemRoot','WINDIR','PATH','PATHEXT','COMSPEC','LANG','SystemDrive']) {
  if (process.env[key]) env[key] = process.env[key];
}
for (const name of ['home','tmp','data','cache']) mkdirSync(join(profile, name));
Object.assign(env, {
  HOME: join(profile, 'home'), USERPROFILE: join(profile, 'home'),
  APPDATA: join(profile, 'home'), LOCALAPPDATA: join(profile, 'home'),
  TEMP: join(profile, 'tmp'), TMP: join(profile, 'tmp'), TMPDIR: join(profile, 'tmp'),
  HARNESS_DATA_ROOT: join(profile, 'data'), HARNESS_WRITE_ROOT: profile, HARNESS_PROTECT_SYSTEM_DRIVE: '1',
  HARNESS_DESKTOP: '1', HARNESS_PORT: '0', HARNESS_TRUTINA_OFFLINE: '1',
  HARNESS_MAGPIE_URL: 'http://127.0.0.1:1', NODE_DISABLE_COMPILE_CACHE: '1',
});
const flags = rust ? [options.includes('--all') ? '--conditions=vernier-rust' : '--conditions=vernier-rust-fast'] : [];
const child = spawn(process.execPath, [...flags, '--import', './src/chat/native-kernel.ts', 'src/cli.ts', 'workbench'],
  { cwd: root, env, windowsHide: true, stdio: ['pipe','pipe','inherit'] });
const closed = once(child, 'close');
const stop = () => {
  if (child.stdin.writable) child.stdin.end();
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
const timeout = setTimeout(() => {
  console.error('工作台启动超时');
  process.exitCode = 1;
  child.kill();
}, 25000);
const lines = createInterface({input: child.stdout});
let ready = false;
try {
  for await (const line of lines) {
    if (!line.startsWith('HARNESS_READY ')) continue;
    const entry = new URL(line.slice('HARNESS_READY '.length));
    assert.equal(entry.protocol, 'http:');
    assert.equal(entry.hostname, '127.0.0.1');
    const key = new URLSearchParams(entry.hash.slice(1)).get('key');
    assert.ok(key);
    const request = (path, headers = {}) => fetch(entry.origin + path,
      {headers, redirect: 'error', signal: AbortSignal.timeout(5000)});
    const page = await request('/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<!doctype html/i);
    const route = '/api/chat/bootstrap';
    const anonymous = await request(route);
    assert.equal(anonymous.status, 401);
    await anonymous.arrayBuffer();
    const session = await request(route, {Authorization: 'Bearer ' + key});
    assert.equal(session.status, 200);
    const snapshot = await session.json();
    assert.ok(snapshot && typeof snapshot === 'object' && !snapshot.error);
    clearTimeout(timeout);
    ready = true;
    console.log(JSON.stringify({kernel: rust ? (options.includes('--all')?'rust-all':'rust-fast') : 'typescript', page: page.status,
      anonymous: anonymous.status, bootstrap: session.status}));
    if (smoke) stop();
    else console.log('离线预览使用独立临时目录，按 Ctrl+C 关闭。请勿分享含密钥的链接。\n' + entry.href);
  }
  const [code] = await closed;
  assert.equal(code, 0);
  assert.ok(ready, '工作台未就绪');
} finally {
  clearTimeout(timeout);
  stop();
  const force = setTimeout(() => child.kill(), 3000);
  try {
    await closed;
  } finally {
    clearTimeout(force);
  }
}
