/**
 * Phase F / F3: run a command in an SSH sandbox instead of on this machine.
 *
 * The engine still decides everything before this is called: the permission verdict, the A3 merge gate and the
 * A4 secret scan all sit in front of the tool call. This module only carries the command to a host and brings
 * the output back. It never judges, never retries a command that ran, and never widens what the operator
 * allowed.
 *
 * `desktop/ssh-host.js` is a different capability (the whole backend runs remotely behind a forwarded port)
 * and is not touched. This backend runs one command on a host while the engine stays here.
 */
import type { AttachResult, ExecResult, ExecutionBackend } from './backend.ts';
export type { ExecutionBackend };

export type SshTransport = {
  /** Native transports can enter a checked directory without shell interpolation. */
  readonly nativeCwd?: boolean;
  /** The transport itself terminates the group on signal, including during its start handshake. */
  readonly handlesAbort?: boolean;
  /** Stable id of the host this transport reaches, e.g. `ssh:sandbox-a`. */
  id: string;
  /** Run `command` with `cwd` as the working directory on the remote host. */
  exec(command: string, cwd: string, options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv; onJobStart?: (jobId: string) => void }): Promise<{ exitCode: number | null; jobId?: string }>;
  /** Kill the remote job's process group. */
  kill(jobId: string): Promise<void>;
  /** Ask whether a remote job is still alive. */
  attachJob(jobId: string): Promise<{ alive: boolean; cwd?: string }>;
};

export type RemoteJob = { jobId: string; command: string; cwd: string; startedAt: string };

export type SshSandboxBackend = ExecutionBackend & {
  attachJob(jobId: string): Promise<AttachResult>;
  kill(jobId: string): Promise<void>;
  /** Every job this backend started, in order: what a restart needs to ask about. */
  jobs(): RemoteJob[];
};

/** Serialize the resolved absolute directory as one literal POSIX shell argument. */
function quoteRemoteWorkdir(directory: string): string {
  if (/^\/[A-Za-z0-9._/-]*$/.test(directory)) return directory;
  return "'" + directory.replaceAll("'", "'\"'\"'") + "'";
}

/** Resolve `candidate` inside `root`, refusing anything that leaves it. Pure; no I/O, no host.
 * An absolute candidate is taken as it is and checked; a relative one is resolved against the root. */
export function resolveInsideRemoteWorkdir(root: string, candidate: string): string {
  const base = root.replace(/\/+$/, '');
  if (!base.startsWith('/')) throw new Error(`remoteWorkdir 必须是绝对路径：${root}`);
  if (typeof candidate !== 'string' || candidate.trim() === '') throw new Error(`工作目录未给出`);
  if (/\p{Cc}/u.test(base) || /\p{Cc}/u.test(candidate)) throw new Error('工作目录包含控制字符');
  const depth = base.split('/').filter(Boolean).length;
  const segments: string[] = [];
  for (const part of (candidate.startsWith('/') ? candidate : `${base}/${candidate}`).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length <= depth) throw new Error(`工作目录逃出 remoteWorkdir：${candidate}`);
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  const resolved = `/${segments.join('/')}`;
  if (resolved !== base && !resolved.startsWith(`${base}/`)) throw new Error(`工作目录逃出 remoteWorkdir：${candidate}`);
  return resolved;
}

export function createSshSandboxBackend(options: {
  transport: SshTransport;
  /** Absolute path on the remote host that every command runs inside. */
  remoteWorkdir: string;
  /** Overrides the backend id; defaults to the transport's. */
  id?: string;
  /** How long an aborted call may keep waiting after the kill was sent. */
  killGraceMs?: number;
  /** Delay before the single attach retry. */
  attachRetryMs?: number;
  /** Default working directory for a call that gives none. */
  remoteCwd?: string;
}): SshSandboxBackend {
  const killGraceMs = options.killGraceMs ?? 8000;
  const attachRetryMs = options.attachRetryMs ?? 500;
  const root = options.remoteWorkdir;
  const started: RemoteJob[] = [];

  async function attachJob(jobId: string): Promise<AttachResult> {
    let attempt = 0;
    for (;;) {
      try {
        const answer = await options.transport.attachJob(jobId);
        return { alive: answer.alive === true, jobId, ...(answer.cwd ? { cwd: answer.cwd } : {}) };
      } catch (error) {
        // One retry for a dropped connection. After that the job is reported not alive: it is never guessed alive,
        // and a command that already ran is never repeated.
        if (++attempt > 1) return { alive: false, jobId };
        if (attachRetryMs > 0) await new Promise((r) => setTimeout(r, attachRetryMs));
      }
    }
  }

  return {
    id: options.id ?? options.transport.id,
    async exec(command, directory, execOptions): Promise<ExecResult> {
      const signal = execOptions.signal;
      signal?.throwIfAborted();
      const cwd = resolveInsideRemoteWorkdir(root, directory || options.remoteCwd || root);
      const controller = new AbortController();
      let jobId: string | undefined;
      let timer: NodeJS.Timeout | undefined;
      let rejectCancellation!: (reason: Error) => void;
      const promise = new Promise<never>((_, reject) => { rejectCancellation = reject; });
      const cancelled = {promise, reject: rejectCancellation};
      /** A single listener owns the grace timer and is removed even on a synchronous transport failure. */
      const forward = () => {
        controller.abort(signal?.reason);
        timer = setTimeout(() => cancelled.reject(new Error('无法确认远端进程组已终止')), killGraceMs);
        if (options.transport.handlesAbort) return;
        const kill = jobId ? options.transport.kill(jobId) : Promise.resolve();
        void kill.then(() => cancelled.reject(new Error('远端进程组已终止')),
          () => cancelled.reject(new Error('无法确认远端进程组已终止')));
      };
      signal?.addEventListener('abort', forward, { once: true });
      try {
        const native = options.transport.nativeCwd;
        const run = options.transport.exec(native ? command : `cd ${quoteRemoteWorkdir(cwd)} && ${command}`, native ? cwd : root, {
          ...execOptions, signal: controller.signal,
          onJobStart: (id) => {
            jobId = id;
            started.push({ jobId: id, command, cwd, startedAt: new Date().toISOString() });
            execOptions.onJobStart?.(id);
          },
        });
        return await (signal ? Promise.race([run, cancelled.promise]) : run);
      } finally {
        signal?.removeEventListener('abort', forward);
        if (timer) clearTimeout(timer);
      }
    },
    async kill(jobId: string) { await options.transport.kill(jobId); },
    attachJob,
    jobs: () => started.map((job) => ({ ...job })),
  };
}
