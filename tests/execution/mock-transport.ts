/**
 * Phase F / F3: a scriptable SSH transport for tests of SshSandboxBackend.
 *
 * It records what the backend asks for (the command line, the kill requests) and replies from a script, so a
 * test can assert the wire shape without a host. Nothing here reaches a network.
 */
export type ScriptedStep =
  | { kind: 'stdout'; chunk: string }
  | { kind: 'stderr'; chunk: string }
  | { kind: 'exit'; code: number | null }
  | { kind: 'fail'; message: string };

export type MockTransportCall = { command: string; cwd: string; options: Record<string, unknown> };

export type MockTransport = {
  id: string;
  /** Every exec the backend issued, in order. */
  calls: MockTransportCall[];
  /** Every job id the backend asked to kill, in order. */
  kills: string[];
  /** Every job id the backend asked about with attachJob, in order. */
  attaches: string[];
  /** Jobs the transport will report as alive. */
  alive: Set<string>;
  /** Scripts by call index; a call with no script exits 0 at once. */
  scripts: Map<number, ScriptedStep[]>;
  /** Delay between scripted steps, in ms (0 by default). */
  stepDelayMs: number;
  /** Hook run when a kill arrives; lets a test release a hanging exec. */
  onKill?: (jobId: string) => void;
};

export function createMockTransport(id = 'ssh:sandbox-test'): MockTransport {
  return { id, calls: [], kills: [], attaches: [], alive: new Set(), scripts: new Map(), stepDelayMs: 0 };
}

export type Transport = {
  id: string;
  /** Run `command` in `cwd` on the remote host; stream output through `options.onData`; resolve with the exit code. */
  exec(command: string, cwd: string, options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number; env?: NodeJS.ProcessEnv; onJobStart?: (jobId: string) => void }): Promise<{ exitCode: number | null; jobId?: string }>;
  /** Kill the process group of a remote job. Resolve when the kill was sent. */
  kill(jobId: string): Promise<void>;
  /** Ask whether a remote job is still alive. */
  attachJob(jobId: string): Promise<{ alive: boolean; cwd?: string }>;
};

/** The transport SshSandboxBackend talks to, backed by a script. */
export function scriptedTransport(mock: MockTransport): Transport {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    id: mock.id,
    async exec(command, cwd, options) {
      const index = mock.calls.length;
      mock.calls.push({ command, cwd, options: { ...options, onData: 'fn' } });
      const script = mock.scripts.get(index) ?? [{ kind: 'exit', code: 0 }];
      const jobId = `job-${index + 1}`;
      options.onJobStart?.(jobId);
      for (const step of script) {
        if (options.signal?.aborted) throw new Error('aborted');
        if (mock.stepDelayMs) await sleep(mock.stepDelayMs);
        if (options.signal?.aborted) throw new Error('aborted');
        if (step.kind === 'stdout') options.onData(Buffer.from(step.chunk));
        else if (step.kind === 'stderr') options.onData(Buffer.from(step.chunk));
        else if (step.kind === 'fail') throw new Error(step.message);
        else return { exitCode: step.code, jobId };
      }
      return { exitCode: 0, jobId };
    },
    async kill(jobId) { mock.kills.push(jobId); mock.onKill?.(jobId); },
    async attachJob(jobId) { mock.attaches.push(jobId); return mock.alive.has(jobId) ? { alive: true, cwd: '/srv/work' } : { alive: false }; },
  };
}
