import { createPowerShellToolDefinition } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/powershell.js';
import { createBashToolDefinition, type BashOperations } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/bash.js';
import { DEFAULT_MAX_BYTES, truncateTail } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/core/tools/truncate.js';
import { ShellOutput } from './shell-output.ts';
import { createLocalBackend } from '../execution/local.ts';
import type { ExecutionBackend } from '../execution/backend.ts';

export type ShellObserver = (id: string, command: string, directory: string) => ((output: string, success: boolean) => void) | undefined;

/**
 * S3: how the engine reaches a shell command that is still running.
 *
 * `skip` aborts only this one tool call, so pi's `createLocalShellOperations` kills the process tree and
 * rejects with `aborted`; the wrapper below turns that into an ordinary error result holding whatever the
 * command had already printed. Nothing else in the turn is disturbed, and the call still has exactly one
 * result, so no history repair is needed.
 */
export type ShellControl = {
  /** Register a running call; the returned function releases it. */
  register?: (id: string, skip: () => void) => (() => void) | undefined;
  ready?: (id: string) => void;
  /** Select the isolated backend by the host-approved call identity and prepared command. */
  backend?: (id: string, command: string) => ExecutionBackend | undefined;
  /**
   * F3: a backend that owns its jobs remotely reports the job id as soon as it has one, while the call is
   * still in flight. The engine mirrors it into the run record, so a restart knows what it could ask about.
   * The local backend owns no such job and never calls this.
   */
  jobStarted?: (id: string, jobId: string) => void;
};

function projectShell(cwd: string, factory: typeof createBashToolDefinition, operations: BashOperations,
  shell: 'bash' | 'powershell', observe?: ShellObserver, control?: ShellControl, jobStarted?: (id: string, jobId: string) => void) {
  const base = factory(cwd);
  const execute: typeof base.execute = async (id, input, signal, update, ctx) => {
    const output = new ShellOutput(base.name);
    let lastUpdate = 0;
    const tool = factory(cwd, {operations: {async exec(command, directory, options) {
      const finish = observe?.(id, command, directory);
      let success = false;
      // S3: a dedicated controller, so skipping this call never aborts the turn or any sibling tool.
      const skipController = new AbortController();
      const forward = () => skipController.abort();
      signal?.addEventListener('abort', forward, { once: true });
      const release = control?.register?.(id, () => skipController.abort());
      try {
        const selected = control?.backend?.(id, command);
        const executor = selected ? backendOperations(selected, shell) : operations;
        if (signal?.aborted) skipController.abort();
        const result = await executor.exec(command, directory, {...options, signal: skipController.signal,
          ...(control?.ready ? {onReady: () => control.ready?.(id)} : {}), onData(chunk) {
          output.append(chunk);
          if (update && Date.now() - lastUpdate >= 100) {
            lastUpdate = Date.now();
            update({content: [{type: 'text', text: output.preview()}], details: undefined});
          }
        }, ...(jobStarted ? {onJobStart: (jobId: string) => jobStarted(id, jobId)} : {})});
        if ('outputIncomplete' in result && result.outputIncomplete) {
          // Surface the parent status and the transcript separately. Do not certify partial evidence.
          output.append(Buffer.from('\n[进程已退出，继承管道仍未关闭，输出可能不完整。]'));
          if (result.exitCode === 0) throw new Error(output.preview() + '\nParent exit code 0');
        }
        success = result.exitCode === 0;
        return result;
      } catch (error) {
        // A skip is an operator decision, not a failure of the command: say so, and keep the partial output.
        if (skipController.signal.aborted && !signal?.aborted) {
          output.markSkipped();
          const preview = output.preview();
          throw new Error(`${preview ? `${preview}\n\n` : ''}命令被用户跳过，进程树已终止，以上是跳过前已有的输出。`);
        }
        throw error;
      } finally {
        signal?.removeEventListener('abort', forward);
        release?.();
        output.finish();
        if (finish) {
          const captured = output.result();
          finish(captured.output, success && !captured.clipped);
        }
        options.onData(Buffer.from(output.preview()));

      }
    }}});
    const result = await tool.execute(id, input, signal, update, ctx);
    if (!output.truncated) return result;
    const {output: text, clipped, path, lines, bytes} = output.result();
    const preview = result.content.find(part => part.type === 'text')?.text ?? '';
    const truncation = {...truncateTail(preview), truncated: true, totalBytes: bytes, totalLines: lines,
      truncatedBy: bytes > DEFAULT_MAX_BYTES ? 'bytes' as const : 'lines' as const};
    const structured = result.structuredContent;
    return {...result, content: [{type: 'text', text: path ? `${preview}\n\n[Full output: ${path}]` : preview}],
      details: {truncation, ...(path && {fullOutputPath: path})},
      structuredContent: {...(structured && typeof structured === 'object' && !Array.isArray(structured) ? structured : {}), output: text, truncated: clipped, ...(clipped && path && {full_output_path: path})}};
  };
  return {...base, description: base.description.replace(/Output is truncated.*?temp file\./, 'Long output shows the beginning and end. A full output path is included when saved.'), execute};
}

/**
 * F3: the backend decides where a command runs; the wrapper above decides everything else (S3 skip,
 * observation, truncation) and is unchanged. Without a backend the command runs locally, exactly as before.
 * A shell-tool backend is called with the shell the tool expects, so a backend that cares can tell them apart.
 */
function backendOperations(backend: ExecutionBackend, shell: 'bash' | 'powershell'): BashOperations {
  return { exec: (command, directory, options) => backend.exec(command, directory, { ...options, shell }) };
}

export function projectBashTool(cwd: string, observe?: ShellObserver, control?: ShellControl, backend: ExecutionBackend = createLocalBackend()) {
  return projectShell(cwd, createBashToolDefinition, backendOperations(backend, 'bash'), 'bash', observe, control, control?.jobStarted);
}

export function projectPowerShellTool(cwd: string, observe?: ShellObserver, control?: ShellControl, backend: ExecutionBackend = createLocalBackend()) {
  return projectShell(cwd, createPowerShellToolDefinition, backendOperations(backend, 'powershell'), 'powershell', observe, control, control?.jobStarted);
}
