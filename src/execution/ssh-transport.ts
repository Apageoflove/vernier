/** System OpenSSH transport for an explicitly trusted, isolated Linux loopback account. */
import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from 'node:child_process';
import { minimalChildEnv } from '../chat/child-env.ts';
import { randomBytes } from 'node:crypto';
import { resolveInsideRemoteWorkdir, type SshTransport } from './ssh-sandbox.ts';

const maxFileBytes = 8 * 1024 * 1024;

export type SystemSshTransport = SshTransport & {
  readFile(path: string): Promise<Buffer>;
  version?(path:string):Promise<string>;
  writeFile(path: string, data: string | Uint8Array, expectedVersion?:string): Promise<void>;
};

export type SystemSshOptions = {
  host: string;
  knownHostsFile: string;
  remoteWorkdir: string;
  configFile?: string;
  sshPath?: string;
};

export type SshLaunch = (file: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;

/** Reject OpenSSH tokens, multi-file injection, network paths and device paths. */
function localFile(value: string): string {
  if (typeof value !== 'string' || !/^(?:[A-Za-z]:[\\/]|\/)[^\\/]/.test(value)
    || /[\p{Cc}"%$*?#:]/u.test(value.replace(/^[A-Za-z]:/, '')) || value.split(/[\\/]/).includes('..')) {
    throw new Error('SSH 配置和 known_hosts 必须是显式本地绝对路径');
  }
  return value.replaceAll('\\', '/');
}

/** Pin a trusted alias to loopback, with no fallback to other trust stores, prompts or proxy hops. */
function sshArgs({ host, knownHostsFile, configFile }: SystemSshOptions): string[] {
  if (typeof host !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(host)) throw new Error('无效的 SSH 主机别名');
  const options = [
    'HostName=127.0.0.1', 'HostKeyAlias=' + host, 'ProxyCommand=none', 'ClearAllForwardings=yes',
    'BatchMode=yes', 'PasswordAuthentication=no', 'KbdInteractiveAuthentication=no', 'PermitLocalCommand=no',
    'StrictHostKeyChecking=yes', 'UpdateHostKeys=no', 'NoHostAuthenticationForLocalhost=no', 'VerifyHostKeyDNS=no',
    'UserKnownHostsFile="' + localFile(knownHostsFile) + '"', 'GlobalKnownHostsFile=none', 'KnownHostsCommand=none',
    'ControlMaster=no', 'ControlPath=none', 'ConnectionAttempts=1', 'ConnectTimeout=5',
    'ServerAliveInterval=5', 'ServerAliveCountMax=2',
  ];
  return ['-T', '-a', '-x', ...(configFile === undefined ? [] : ['-F', localFile(configFile)]),
    ...options.flatMap(option => ['-o', option]), '--', host, remoteCommand];
}

/** Keep operator SSH authentication available without forwarding the caller's environment. */
function sshEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'ProgramData', 'HOME', 'USERPROFILE', 'SSH_AUTH_SOCK', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

/** Refuse untrusted checkpoint strings before any SSH invocation. */
function checkJob(id: string): void {
  if (typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id)) throw new Error('无效的 SSH job 标识');
}

// This fixed program never interpolates command text, paths, file data or job IDs into the login shell.
// Linux abstract sockets die with their owner, so a stale job ID can never be reused as a numeric PID.
const remoteProgram = String.raw`
const fs = require("node:fs"), net = require("node:net");
/** Resolve directories through pinned descriptors. A symlink cannot redirect cwd or a file operation. */
function directory(root, path) {
  if (!root.startsWith("/") || root === "/" || (path !== root && !path.startsWith(root + "/"))) throw Error("outside root");
  const flags = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
  let fd = fs.openSync("/", flags);
  for (const part of path.slice(1).split("/")) {
    if (!part || part === "." || part === "..") throw Error("unsafe path");
    const next = fs.openSync("/proc/self/fd/" + fd + "/" + part, flags);
    fs.closeSync(fd);
    fd = next;
  }
  return fd;
}

/** Only regular single-link files are eligible. Never follow a symlink or truncate a shared inode. */
function fileRequest(q) {
  const path = require("node:path").posix;
  const name = path.basename(q.path);
  if (!name || name === "." || name === ".." || q.path !== path.normalize(q.path)) throw Error("unsafe file");
  const parent = directory(q.root, path.dirname(q.path));
  const base = "/proc/self/fd/" + parent + "/";
  const target = base + name;
  const flags = fs.constants;
  const limit = 8 * 1024 * 1024;
  const regular = stat => stat.isFile() && stat.nlink === 1;
  try {
    if (q.op === "read") {
      const fd = fs.openSync(target, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!regular(stat) || stat.size > limit) throw Error("unsafe file");
        const bytes = Buffer.alloc(stat.size);
        let offset = 0;
        while (offset < bytes.length) {
          const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
          if (!count) throw Error("short read");
          offset += count;
        }
        if (fs.fstatSync(fd).size !== offset) throw Error("file changed");
        return { op: "file", data: bytes.toString("base64") };
      } finally { fs.closeSync(fd); }
    }
    // Use inode and nanosecond timestamps in the same pinned directory as the
    // eventual rename. Never read a remote file into the host to ask permission.
    function version() {
      const st=fs.lstatSync(target,{bigint:true,throwIfNoEntry:false});
      if (!st) return "absent";
      if (!st.isFile() || st.nlink !== 1n) throw Error("unsafe version");
      return [st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(":");
    }
    if (q.op === "version") return {op:"version",version:version()};
    if (q.expectedVersion !== undefined && version() !== q.expectedVersion) return {op:"conflict"};
    const bytes = Buffer.from(q.data, "base64");
    const prior = fs.lstatSync(target, { throwIfNoEntry: false });
    if (bytes.length > limit || (prior && !regular(prior))) throw Error("unsafe write");
    // Publish by rename in the pinned directory. A replaced destination is never followed.
    const temp = base + ".trutina-" + require("node:crypto").randomBytes(16).toString("hex");
    const fd = fs.openSync(temp, flags.O_WRONLY | flags.O_CREAT | flags.O_EXCL | flags.O_NOFOLLOW, 0o600);
    try {
      try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
      finally { fs.closeSync(fd); }
      if (q.expectedVersion !== undefined && version() !== q.expectedVersion) {
        fs.unlinkSync(temp);
        return {op:"conflict"};
      }
      fs.renameSync(temp, target);
    } catch (error) { fs.unlinkSync(temp); throw error; }
    return { op: "written" };
  } finally { fs.closeSync(parent); }
}

/** Accept the execution commit only after the client has recorded its new job ID. */
async function main() {
const input = require("node:readline").createInterface({ input: process.stdin });
const lines = input[Symbol.asyncIterator]();
const q = JSON.parse((await lines.next()).value);
if (process.platform !== "linux") throw Error("Linux required");
const address = "\0trutina-" + require("node:crypto").createHash("sha256")
  .update(JSON.stringify([process.getuid(), q.host, q.root, q.jobId])).digest("hex");
/** Write one delimited protocol record on a channel separate from shell output. */
function send(value) { process.stdout.write(JSON.stringify({ ...value, jobId: q.jobId }) + "\n"); }
if (q.op === "read" || q.op === "write" || q.op === "version") {
  send(fileRequest(q));
} else if (q.op === "attach" || q.op === "kill") {
  const client = net.connect({ path: address }, () => client.write(q.jobId + " " + q.op + "\n"));
  let response = "";
  client.setEncoding("utf8");
  client.on("data", chunk => { response += chunk; });
  client.on("end", () => send(JSON.parse(response)));
  client.on("error", error => {
    if (error.code !== "ECONNREFUSED") throw error;
    // A missing controller cannot confirm delivery of a kill to its detached group.
    send({ op: q.op === "attach" ? "status" : "missing", alive: false });
  });
} else if (q.op === "exec") {
  const dir = directory(q.root, q.cwd);
  process.chdir("/proc/self/fd/" + dir);
  fs.closeSync(dir);
  // Keep a disconnected job queryable until it exits. Only this owner knows its process group.
  let child, stopped = false, disconnected = false;
  process.on("SIGHUP", () => {});
  process.stdout.on("error", () => { disconnected = true; });
  const server = net.createServer(socket => {
    socket.on("error", () => {});
    socket.setTimeout(3000, () => socket.destroy());
    // Abstract socket names may be visible to other accounts. Require the original random capability too.
    let message = "";
    socket.on("data", bytes => {
      message += bytes.toString("utf8");
      if (message.length > 40) return socket.destroy();
      if (!message.includes("\n")) return;
      if (message === q.jobId + " attach\n") socket.end(JSON.stringify({ op: "status", alive: !!child && !stopped, cwd: q.cwd }));
      else if (message === q.jobId + " kill\n") {
        stop();
        socket.end(JSON.stringify({ op: "killed", alive: false }));
      } else socket.destroy();
    });
  });
  /** Never accept a PID from a peer. Signal only the local detached group owned by this invocation. */
  function stop() {
    if (stopped) return;
    stopped = true;
    if (child && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (err) { if (err.code !== "ESRCH") throw err; }
    }
  }
  await new Promise((resolve, reject) => server.once("error", reject).listen({ path: address }, resolve));
  send({ op: "ready" });
  const commit = await lines.next();
  if (commit.done || stopped) return server.close();
  const ack = JSON.parse(commit.value);
  if (ack.op !== "start" || ack.jobId !== q.jobId) return server.close();
  child = require("node:child_process").spawn("/bin/bash", ["-c", q.command], {
    detached: true, shell: false, stdio: ["ignore", "pipe", "pipe"],
  });
  const deadline = q.timeoutMs ? setTimeout(stop, q.timeoutMs) : undefined;
  for (const stream of [child.stdout, child.stderr]) stream.on("data", bytes => {
    if (!disconnected) send({ op: "data", data: bytes.toString("base64") });
  });
  child.once("error", () => { process.exitCode = 1; });
  child.once("close", exitCode => {
    clearTimeout(deadline);
    stopped = true;
    server.close();
    if (!disconnected) send({ op: "exit", exitCode });
  });
} else throw Error("unsupported request");
}
main().catch(() => process.exit(1));
`;
const remoteCommand = "exec node --input-type=commonjs -e '" + remoteProgram.replaceAll("'", "'\"'\"'") + "'";

type Frame = Record<string, unknown>;
type Stream = { signal: AbortSignal; start: () => void; data: (data: Buffer) => void };

/** Reject corrupted output rather than accepting the permissive base64 decoder's prefix. */
function decode(data: unknown): Buffer {
  if (typeof data !== 'string') throw Error('SSH 数据格式无效');
  const bytes = Buffer.from(data, 'base64');
  if (bytes.toString('base64') !== data) throw Error('SSH 数据损坏');
  return bytes;
}

/** Create a transport bound once to the approved account and root. No local shell fallback. */
export function createSystemSshTransport(options: SystemSshOptions, { launch = spawn }: { launch?: SshLaunch } = {}) {
  const { host, remoteWorkdir } = options;
  const root = resolveInsideRemoteWorkdir(remoteWorkdir, '.');
  const file = options.sshPath || process.env.HARNESS_SSH || (process.platform === 'win32' ? 'ssh.exe' : 'ssh');
  const args = sshArgs(options);

  /** Send one request. A missing, mismatched or incomplete response is never a successful result. */
  function request(input: Frame, stream?: Stream, signal = stream?.signal): Promise<Frame> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = launch(file, [...args], { shell: false, windowsHide: true, env: minimalChildEnv(sshEnv()) });
      let pending = '', result: Frame | undefined, done = false, started = false;
      const timer = setTimeout(() => fail(new Error('SSH 请求超时')), 6000);
      const abort = () => fail(signal!.reason);
      /** A completed call must never respond to a later cancellation on a reused signal. */
      function cleanup() {
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
      /** Stop only this local client on a broken pipe or invalid frame. */
      function fail(reason: Error) {
        if (done) return;
        cleanup();
        child.kill();
        reject(reason);
      }
      child.on('error', fail);
      child.stdin.on('error', fail);
      child.stdout.on('error', fail);
      child.stderr.on('error', fail);
      child.stderr.resume();
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (done) return;
        try {
          pending += chunk;
          if (pending.length > (input.op === 'read' ? Math.ceil(maxFileBytes / 3) * 4 + 256 : 262144)) throw Error();
          const lines = pending.split('\n');
          pending = lines.pop()!;
          for (const line of lines) {
            const frame: Frame = JSON.parse(line);
            if (result || frame.jobId !== input.jobId) throw Error();
            if (!stream) result = frame;
            else if (!started && frame.op === 'ready') {
              clearTimeout(timer);
              stream.start();
              if (done) return;
              started = true;
              child.stdin.end(JSON.stringify({ op: 'start', jobId: input.jobId }) + '\n');
            } else if (started && frame.op === 'data') stream.data(decode(frame.data));
            else if (started && frame.op === 'exit' && (frame.exitCode === null ||
              (Number.isInteger(frame.exitCode) && Number(frame.exitCode) >= 0 && Number(frame.exitCode) <= 255))) {
              result = frame;
            } else throw Error();
          }
        } catch { fail(new Error('SSH 响应无效或 job 不匹配')); }
      });
      child.once('close', code => {
        if (done) return;
        cleanup();
        if (code !== 0 || pending || !result) reject(new Error('SSH 连接中断或结果不完整'));
        else resolve(result);
      });
      const body = JSON.stringify({ host, root, ...input }) + '\n';
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
      else if (stream) child.stdin.write(body);
      else child.stdin.end(body);
    });
  }

  /** Keep Windows path syntax, directories and parent traversal out of the POSIX file channel. */
  function resolveFile(name: string): string {
    const path = resolveInsideRemoteWorkdir(root, name);
    if (path === root || /[\\:]/.test(name) || /(?:^|\/)\.{1,2}$|\/$/.test(name)) throw Error('无效的 SSH 文件路径');
    return path;
  }

  /** A recovery probe can itself be interrupted to prioritize cancellation of the original job. */
  async function query(jobId: string, signal?: AbortSignal) {
    checkJob(jobId);
    const result = await request({ op: 'attach', jobId }, undefined, signal);
    if (result.op !== 'status' || typeof result.alive !== 'boolean') throw Error('无效的 SSH job 状态');
    if (!result.alive) return { alive: false };
    return { alive: true, cwd: resolveInsideRemoteWorkdir(root, result.cwd as string) };
  }

  const transport: SystemSshTransport = {
    id: 'ssh:' + host,
    nativeCwd: true,
    handlesAbort: true,
    async readFile(name) {
      const result = await request({ op: 'read', path: resolveFile(name) });
      if (result.op !== 'file') throw Error('SSH 文件读取失败');
      const bytes = decode(result.data);
      if (bytes.length > maxFileBytes) throw Error('超出 SSH 文件大小上限');
      return bytes;
    },
    async version(name){
      const result=await request({op:'version',path:resolveFile(name)});
      if(result.op!=='version'||typeof result.version!=='string'||! /^(?:absent|\d+:\d+:\d+:-?\d+:-?\d+)$/.test(result.version))throw Error('SSH 版本读取失败');
      return result.version;
    },
    async writeFile(name, data, expectedVersion) {
      const path = resolveFile(name);
      if (Buffer.byteLength(data) > maxFileBytes) throw Error('超出 SSH 文件大小上限');
      try {
        const result = await request({ op: 'write', path, expectedVersion, data: Buffer.from(data).toString('base64') });
        if (result.op==='conflict') throw new Error('SSH 文件版本已变化，请重新读取和审批');
        if (result.op !== 'written') throw Error('SSH 文件写入未确认');
      } catch (cause) {
        if(cause instanceof Error && cause.message.startsWith('SSH 文件版本已变化'))throw cause;
        throw new Error('SSH 文件写入结果未知，禁止重放', { cause });
      }
    },
    async exec(command, directory, { onData, signal, timeout, onJobStart }) {
      signal?.throwIfAborted();
      const cwd = resolveInsideRemoteWorkdir(root, directory);
      if (typeof command !== 'string' || command.includes('\0')) throw Error('无效的 SSH 命令');
      const timeoutMs = timeout === undefined ? 0 : Math.ceil(timeout * 1000);
      if (timeout !== undefined && (timeoutMs <= 0 || timeoutMs > 2147483647 || !Number.isInteger(timeoutMs))) {
        throw Error('无效的 SSH 超时');
      }
      const jobId = randomBytes(16).toString('hex');
      const controller = new AbortController();
      const abort = () => controller.abort(signal!.reason);
      signal?.addEventListener('abort', abort, { once: true });
      const deadline = timeoutMs ? setTimeout(() => controller.abort(new Error('SSH 执行超时')), timeoutMs) : undefined;
      let committed = false;
      try {
        const result = await request({ op: 'exec', jobId, cwd, command, timeoutMs }, {
          signal: controller.signal, data: onData,
          start() {
            onJobStart?.(jobId);
            committed = !controller.signal.aborted;
          },
        });
        return { jobId, exitCode: result.exitCode as number | null };
      } catch (cause) {
        if (!committed) throw cause;
        // A network failure after commit is not evidence that the command failed to run.
        const status = controller.signal.aborted ? undefined : await query(jobId, controller.signal).catch(() => undefined);
        if (controller.signal.aborted) {
          try { await transport.kill(jobId); }
          catch {
            // Fit the single post-kill probe within the backend's default eight-second grace period.
            const latest = await query(jobId, AbortSignal.timeout(1500)).catch(() => undefined);
            throw Object.assign(new Error('SSH 取消或超时，终止未确认，禁止重放', { cause }), { jobId, alive: latest?.alive });
          }
          throw controller.signal.reason;
        }
        throw Object.assign(new Error('SSH 执行结果未知，禁止重放', { cause }), { jobId, alive: status?.alive });
      } finally {
        clearTimeout(deadline);
        signal?.removeEventListener('abort', abort);
      }
    },
    attachJob: query,
    async kill(jobId: string) {
      checkJob(jobId);
      const result = await request({ op: 'kill', jobId });
      if (result.op !== 'killed' || result.alive !== false) throw Error('SSH job 终止未确认');
    },
  };
  return transport;
}
