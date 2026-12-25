/**
 * Phase F / F3: the seam between the engine's shell tool and the place a command actually runs.
 *
 * What this is
 * -----------
 * `projectBashTool` / `projectPowerShellTool` (src/chat/project-shell.ts) wrap pi's shell tool with S3 skip
 * control, output observation and truncation. They never cared *where* the command ran: they called pi's
 * local operations directly. An `ExecutionBackend` is that "where", so the same wrapper can run a command on
 * this machine (unchanged) or in an SSH sandbox, and the engine's permission, A3 merge-gate and A4 secret-scan
 * layers sit in front of it exactly as before.
 *
 * What this is not
 * ---------------
 * An executor only. It has no approve, scan, allow or guard method and never will: a backend cannot stand in
 * for a safety layer. The engine decides before a backend is ever called; the backend only runs what it is told.
 * `desktop/ssh-host.js` (the "remote host" button: a full remote backend over an SSH port forward) is a
 * different capability and is not touched.
 */
import type { BashOperations } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js';

/** The options pi's shell tool hands to its operations, passed through unchanged. */
export type ExecOptions = {
  onData: (data: Buffer) => void;
  /** A local interpreter confirmed it is accepting the command. Not application output. */
  onReady?: () => void;
  signal?: AbortSignal;
  timeout?: number;
  env?: NodeJS.ProcessEnv;
  /** Which shell the tool expects. The local backend honours it; a sandbox backend may ignore it. */
  shell?: 'bash' | 'powershell';
  /**
   * F3: called the moment the backend owns a job it can be asked about later, with that job's id. A restart
   * needs this while the call is still in flight, so it is reported at start and not only with the result.
   * `local` owns no such job and never calls it.
   */
  onJobStart?: (jobId: string) => void;
};

export type ExecResult = {
  exitCode: number | null;
  /** Parent status is known, but another process kept the pipe open beyond the drain deadline. */
  outputIncomplete?: boolean;
  /** On a backend that owns its jobs remotely, the id a restart can ask about. Absent on `local`. */
  jobId?: string;
};

export type AttachResult = { alive: boolean; jobId: string; cwd?: string };

/** pi's shell operations, kept for the wrapper that hands `{operations}` to the tool factory. */
export type { BashOperations };

/**
 * Where a command runs. `exec` is a superset of pi's `BashOperations.exec`: the same arguments plus an optional
 * `shell`, the same `{exitCode}` plus an optional `jobId`, so a backend can be handed to pi's tool factory
 * (`{operations: backend}`) without an adapter.
 */
export type ExecutionBackend = {
  /** When present, native file tools must use this backend, never the operator's local mirror. */
  files?: {
    readFile(path: string): Promise<Buffer>;
    version?(path:string):Promise<string>;
    writeFile(path: string, data: string | Uint8Array, expectedVersion?:string): Promise<void>;
  };
  /** Stable id, recorded by the F2 run record as `backendId` (for example `local`, `ssh:sandbox-a`). */
  id: string;
  exec(command: string, directory: string, options: ExecOptions): Promise<ExecResult>;
  /** Kill a remote job's process group. Absent on `local`, where the child process is this engine's own. */
  kill?(jobId: string): Promise<void>;
  /** Ask whether a remote job survived a restart of this process. Absent on `local`. */
  attachJob?(jobId: string): Promise<AttachResult>;
};
