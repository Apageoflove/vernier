'use strict';
const { spawn } = require('node:child_process');
const { createServer } = require('node:net');

async function freePort() {
  const listener = createServer();
  return new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      const { port } = listener.address();
      listener.close(error => error ? reject(error) : resolve(port));
    });
  });
}

// Only a validated absolute Linux path reaches the remote login shell.
async function connectHost({ host, backend }, { launch = spawn, portFor = freePort } = {}) {
  const target = typeof host === 'string' ? /^(?:[A-Za-z0-9_][\w.-]*@)?([^@]+)$/.exec(host)?.[1] : undefined;
  if (!target || host.length > 255 || !(/^[A-Za-z0-9][\w.-]*$/.test(target) || require('node:net').isIP(target.replace(/^\[|\]$/g, '')) === 6)) throw Error('请输入 SSH 主机别名或 user@host');
  if (typeof backend !== 'string' || !backend.startsWith('/') || backend.length > 1000 || /[\x00-\x1f\x7f]/.test(backend) || backend.split('/').includes('..')) throw Error('请输入远端已安装的 backend 目录绝对路径');
  const quotedBackend = "'" + backend.replaceAll("'", "'\"'\"'") + "'";
  const port = await portFor();
  const origin = `http://127.0.0.1:${port}`;
  const args = ['-T', '-a', '-x', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UpdateHostKeys=no', '-o', 'PermitLocalCommand=no', '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=12', '-L', `127.0.0.1:${port}:127.0.0.1:${port}`, '--', host,
    `cd ${quotedBackend} && export HARNESS_APP_ROOT="$PWD" HARNESS_DESKTOP=1 HARNESS_PORT=${port} HARNESS_DATA_ROOT="$HOME/.local/share/zhiheng-harness" && if [ ! -d "$HARNESS_DATA_ROOT" ]; then export HARNESS_DATA_ROOT="\${XDG_DATA_HOME:-$HOME/.local/share}/trutina"; fi && exec node harness/src/cli.ts --runtime "$HARNESS_DATA_ROOT/runtime" workbench`];
  const env = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ProgramData', 'HOME', 'USERPROFILE', 'SSH_AUTH_SOCK', 'TMP', 'TEMP', 'LANG']) if (process.env[key]) env[key] = process.env[key];
  const child = launch(process.env.HARNESS_SSH || (process.platform === 'win32' ? 'ssh.exe' : 'ssh'), args, { env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] });
  child.stdin.on('error', () => {});
  let closed = false, stopping = false;
  const done = new Promise(resolve => child.once('close', () => { closed = true; resolve(); }));
  function stop() {
    if (!closed && !stopping) {
      stopping = true; child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000); timer.unref();
      done.then(() => clearTimeout(timer));
    }
    return done;
  }
  try {
    const url = await new Promise((resolve, reject) => {
      let pending = '';
      const timer = setTimeout(() => fail('等待远程工作台超时'), 45000);
      const clear = () => { clearTimeout(timer); child.stdout.off('data', data); };
      const fail = text => { clear(); reject(Error(text)); };
      function data(chunk) {
        pending += chunk.toString();
        if (pending.length > 8192) return fail('远端启动输出过长');
        const lines = pending.split(/\r?\n/); pending = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('HARNESS_READY ')) continue;
          const url = line.slice(14);
          if (!url.startsWith(origin + '/#key=') || !/^[0-9a-f]{64}$/.test(url.slice((origin + '/#key=').length))) return fail('远端就绪地址或端口不符合预期');
          clear(); resolve(url); break;
        }
      }
      child.once('error', () => fail('无法启动系统 SSH 客户端'));
      child.once('close', () => fail('SSH 已断开，请检查可信主机、密钥、远端 Node 24 和 backend 目录'));
      child.stdout.on('data', data);
    });
    child.stdout.resume();
    return { host, origin, url, stop, done };
  } catch (error) { void stop(); throw error; }
}
module.exports = { connectHost };
