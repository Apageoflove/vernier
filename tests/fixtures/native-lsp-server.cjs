const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const enabled = name => fs.existsSync(join(__dirname, name));
const log = event => fs.appendFileSync(join(__dirname, 'events'), JSON.stringify(event) + '\n');
log({ pid: process.pid });
function send(message) {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
}
function publish(uri, version, message) {
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
  send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: [{ range, message }] } });
}
function handle({id, method, params}) {
  log({method});
  if (method === 'initialize') {
    if (enabled('hang')) {
      const descendant = spawn(process.execPath, ['-e', 'setInterval(()=>{},10000)'], {stdio:'ignore'});
      log({ descendant: descendant.pid });
      return;
    }
    if (enabled('fail')) return;
    if (enabled('exit')) process.exit(3);
    send({ id, result: { capabilities: { textDocumentSync: 1 } } });
  }
  if (method === 'shutdown' && enabled('inherit-pipes')) {
    // Keep both pipe writers alive after this server exits. Always expire even on test failure.
    const program = "const fs=require('node:fs');const limit=Date.now()+4500;setInterval(()=>{if(Date.now()>limit || fs.existsSync('release'))process.exit();},25);";
    const child = spawn(process.execPath, ['-e',program], {cwd:__dirname,stdio:['ignore','inherit','inherit']});
    log({descendant:child.pid});
    process.exit(0);
  }
  if (method === 'shutdown') send({ id, result: null });
  if (method === 'exit') process.exit();
  if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
    const { uri, version } = params.textDocument;
    publish(uri + '-wrong', version, 'wrong URI');
    publish(uri, version - 1, 'stale');
    setTimeout(() => publish(uri, enabled('versionless') ? undefined : version, 'current ' + version), 15);
  }
}
let buffer = Buffer.alloc(0);
process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer,chunk]);
  for (;;) {
    const end = buffer.indexOf('\r\n\r\n');
    if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0,end))[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end+4,end+4+length));
    buffer = buffer.subarray(end+4+length);
    handle(message);
  }
});
