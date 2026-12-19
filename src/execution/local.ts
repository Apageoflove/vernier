/** Own local process lifetime here. The process exit code and pipe EOF are separate facts. */
import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { win32 } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { getPowerShellConfig, getShellConfig, killProcessTree, trackDetachedChildPid, untrackDetachedChildPid } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js';
import { childEnv } from '../chat/child-env.ts';
import { requireBash } from '../platform.ts';
import type { ExecutionBackend, ExecOptions, ExecResult } from './backend.ts';

export type LocalBackendOptions = {
  bashPath?: string;
  onEnv?: (env: NodeJS.ProcessEnv) => void;
};

// Preserve Windows PowerShell 5.1's native-stderr exception, including the parser boundary.
function psScript(shell: string, command: string, marker: string) {
  const legacy = win32.basename(shell).toLowerCase() === 'powershell.exe' && !command.endsWith('`');
  const suffix = legacy ? '\n;\nif ($?) { exit 0 }\nif (($LASTEXITCODE -eq 0) -and ("$($Error[0].FullyQualifiedErrorId)" -like "NativeCommandError*")) { exit 0 }\nexit 1' : '';
  const hello = marker ? "[Console]::Error.Write('" + marker + "'); [Console]::Error.Flush()\n" : '';
  return 'try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n' + hello + command + suffix;
}

function execute(config: ReturnType<typeof getShellConfig>, script: string, cwd: string, env: NodeJS.ProcessEnv,
  options: ExecOptions, marker: string): Promise<ExecResult> {
  const {signal, timeout, onData} = options;
  if (signal?.aborted) throw Error('aborted');
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2147483647)) throw Error('Invalid timeout');
  const stdin = config.commandTransport === 'stdin';
  const child = spawn(config.shell, stdin ? config.args : [...config.args, script], {
    cwd, env, windowsHide: true, detached: process.platform !== 'win32',
    stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (stdin) { child.stdin?.on('error', () => {}); child.stdin?.end(script); }
  const pid = child.pid;
  if (pid) trackDetachedChildPid(pid);
  return new Promise((resolve, reject) => {
    let exited = false, done = false, failure: Error | undefined;
    let parentCode: number | null = null;
    let deadline: NodeJS.Timeout | undefined, drain: NodeJS.Timeout | undefined, stop: NodeJS.Timeout | undefined;
    const finishers: (() => void)[] = [];
    function settle(code: number | null, outputIncomplete = false) {
      if (done) return;
      done = true;
      clearTimeout(deadline); clearTimeout(drain); clearTimeout(stop);
      signal?.removeEventListener('abort', abort);
      if (pid) untrackDetachedChildPid(pid);
      for (const flush of finishers) flush();
      child.stdout?.destroy(); child.stderr?.destroy();
      if (failure) reject(failure);
      else resolve({...(outputIncomplete ? {outputIncomplete} : {}), exitCode: code ?? (child.signalCode ? 128 + (constants.signals[child.signalCode] ?? 0) : 1)});
    }
    function cancel(error: Error) {
      if (done || failure) return;
      failure = error;
      if (pid && (!exited || process.platform !== 'win32')) killProcessTree(pid);
      // A failed tree kill must not leave cancellation waiting on a descendant's handle.
      stop = setTimeout(() => { if (!exited) child.kill('SIGKILL'); settle(null); }, 3500);
    }
    function abort() { cancel(Error('aborted')); }
    function watchPipes() {
      if (done || !exited) return;
      clearTimeout(drain);
      // Only a leaked inherited handle needs a deadline. Never silently publish a partial success.
      drain = setTimeout(() => {
        // The drain limit describes the transcript, not the parent's exit status.
        settle(parentCode, true);
      }, 2400);
    }
    for (const pipe of [child.stdout, child.stderr]) {
      if (!pipe) continue;
      // Interleaving incomplete UTF-8 from different descriptors corrupts both streams.
      const decoder = new StringDecoder('utf8');
      let prefix = '', probing = pipe === child.stderr && !!marker;
      function deliver(text: string, eof = false) {
        if (probing) {
          prefix += text;
          if (!eof && prefix.length < marker.length && marker.startsWith(prefix)) return;
          probing = false;
          text = prefix;
          if (text.startsWith(marker)) { text = text.slice(marker.length); options.onReady?.(); }
        }
        if (text) onData(Buffer.from(text));
      }
      pipe.on('data', (bytes: Buffer) => { if (!done) { watchPipes(); deliver(decoder.write(bytes)); } });
      pipe.once('error', cancel);
      finishers.push(() => deliver(decoder.end(), true));
    }
    child.once('error', error => { failure ??= error; settle(null); });
    child.once('exit', code => { parentCode = code; exited = true; watchPipes(); });
    child.once('close', code => settle(code));
    if (timeout !== undefined) deadline = setTimeout(() => cancel(Error('timeout:' + timeout)), timeout * 1000);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, {once:true});
  });
}

export function createLocalBackend(options: LocalBackendOptions = {}): ExecutionBackend {
  return {
    id: 'local',
    async exec(command, directory, execOptions) {
      const env = childEnv(execOptions.env);
      options.onEnv?.(env);
      const ps = execOptions.shell === 'powershell';
      const config = ps ? getPowerShellConfig() : getShellConfig(options.bashPath ?? requireBash());
      const marker = ps && execOptions.onReady ? randomUUID() : '';
      try {
        return await execute(config, ps ? psScript(config.shell, command, marker) : command, directory, env, execOptions, marker);
      } catch (error) {
        const failure = error as NodeJS.ErrnoException;
        if (failure.syscall?.startsWith('spawn') && (!ps || !failure.path)) {
          throw new Error(config.shell + ': ' + failure.message, {cause:error});
        }
        throw error;
      }
    },
  };
}
