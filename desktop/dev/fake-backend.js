'use strict';
/* Stand-in backend that speaks the desktop protocol; used by tests and manual shell checks. */
const http = require('node:http');

const mode = process.env.FAKE_BACKEND_MODE || 'ok';
const required = ['ELECTRON_RUN_AS_NODE', 'HARNESS_DATA_ROOT', 'HARNESS_DESKTOP', 'HARNESS_PORT'];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) { process.stderr.write(`missing env: ${missing.join(', ')}\n`); process.exit(2); }
if (mode === 'fail') { process.stderr.write('fake backend: deliberate startup failure\n'); process.exit(1); }

const args = process.argv.slice(2);
const page = `<!doctype html><meta charset="utf-8"><title>Trutina · fake backend</title>
<body style="font-family:'Microsoft YaHei',sans-serif;padding:40px">
<h1>Trutina桌面壳 · 测试后端</h1>
<p>pid ${process.pid} · HARNESS_DATA_ROOT=${process.env.HARNESS_DATA_ROOT}</p>
<p>args: ${args.join(' ')}</p>
<p id="bridge">desktop bridge: <span id="b"></span></p>
<script>document.getElementById('b').textContent = window.harnessDesktop && window.harnessDesktop.isDesktop ? 'present' : 'absent';</script>
</body>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(page);
});
// Same fallback as the real backend in desktop mode: the stable port, the next 20, then any free port.
const base = Number(process.env.HARNESS_PORT) || 0;
const candidates = base ? [...Array.from({ length: 21 }, (_, i) => base + i), 0] : [0];
server.on('error', (error) => {
  if (error.code !== 'EADDRINUSE' || !candidates.length) throw error;
  server.listen(candidates.shift(), '127.0.0.1');
});
server.listen(candidates.shift(), '127.0.0.1');
server.on('listening', () => {
  const { port } = server.address();
  process.stdout.write('starting fake backend\n');
  process.stdout.write(`HARNESS_READY http://127.0.0.1:${port}/#key=fake-secret-token\n`);
  if (mode === 'crash') setTimeout(() => process.exit(3), 200);
});
process.stdin.on('end', () => { server.close(); process.exit(0); });
process.stdin.resume();
if (mode === 'ignore-stdin') process.stdin.removeAllListeners('end');
