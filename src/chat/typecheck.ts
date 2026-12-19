/** Quick post-edit static checks (tsc, pyright, go vet, cargo check) run with locally installed tools only. */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isWindows, pathApi, pathKey, whichSync } from '../platform.ts';
import { childEnv } from './child-env.ts';
import { nonInteractiveEnv } from './shell-env.ts';

export type Diagnostic = { file: string; line: number; text: string };
export type TypeCheckPlan = { name: string; file: string; args: string[]; shell: boolean; extensions: RegExp; parse: (output: string, cwd: string) => Diagnostic[] };
export type TypeCheckResult = { name: string; errors: Diagnostic[]; total: number; timedOut: boolean };

const quote = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);

function localBin(project: string, name: string): string | null {
  for (const candidate of isWindows ? [`${name}.cmd`, `${name}.exe`, name] : [name]) {
    const file = join(project, 'node_modules', '.bin', candidate);
    if (existsSync(file)) return file;
  }
  return null;
}

function lineParser(pattern: RegExp): (output: string, cwd: string) => Diagnostic[] {
  return (output, cwd) => output.split(/\r?\n/).flatMap((line) => {
    const m = pattern.exec(line);
    if (!m) return [];
    return [{ file: pathApi.resolve(cwd, m[1]!.trim()), line: Number(m[2]), text: line.trim().slice(0, 400) }];
  });
}

/** Node-based tools run through this process's node so .cmd shims and PATH lookups are not needed. */
function nodeTool(project: string, pkgBin: string, bin: string): { file: string; args: string[]; shell: boolean } | null {
  const script = join(project, 'node_modules', ...pkgBin.split('/'));
  if (existsSync(script)) return { file: process.execPath, args: [script], shell: false };
  const local = localBin(project, bin);
  if (local) return { file: local, args: [], shell: isWindows && /\.cmd$/i.test(local) };
  const onPath = whichSync([bin]);
  if (onPath) return { file: onPath, args: [], shell: isWindows && /\.(cmd|bat)$/i.test(onPath) };
  return null;
}

/** The check matching the project's manifest, or null when none applies or its tool is not installed. */
export function detectTypeCheck(project: string): TypeCheckPlan | null {
  const has = (name: string) => existsSync(join(project, name));
  if (has('tsconfig.json')) {
    const tool = nodeTool(project, 'typescript/bin/tsc', 'tsc');
    if (tool) return { name: 'tsc', ...tool, args: [...tool.args, '--noEmit', '-p', project, '--pretty', 'false'], extensions: /\.(ts|tsx|mts|cts)$/i,
      parse: lineParser(/^(.+?)\((\d+),\d+\): error TS\d+/) };
  }
  if (has('pyrightconfig.json') || has('pyproject.toml')) {
    const tool = nodeTool(project, 'pyright/index.js', 'pyright');
    if (tool) return { name: 'pyright', ...tool, extensions: /\.pyi?$/i, parse: lineParser(/^\s*(.+?\.pyi?):(\d+):\d+ - error/) };
  }
  if (has('go.mod')) {
    const go = whichSync(['go']);
    if (go) return { name: 'go vet', file: go, args: ['vet', './...'], shell: false, extensions: /\.go$/i, parse: lineParser(/^(?:vet: )?(.+?\.go):(\d+):\d+: /) };
  }
  if (has('Cargo.toml')) {
    const cargo = whichSync(['cargo']);
    if (cargo) return { name: 'cargo check', file: cargo, args: ['check', '--message-format', 'short', '-q'], shell: false, extensions: /\.rs$/i,
      parse: lineParser(/^(.+?\.rs):(\d+):\d+: error/) };
  }
  return null;
}

/** Run the plan and keep only errors in `changed` files; null when no changed file has the plan's language. */
export function runTypeCheck(project: string, plan: TypeCheckPlan, changed: readonly string[], options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<TypeCheckResult | null> {
  const relevant = new Set(changed.filter((f) => plan.extensions.test(f)).map((f) => pathKey(f)));
  if (relevant.size === 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    const command = plan.shell ? [plan.file, ...plan.args].map(quote).join(' ') : plan.file;
    execFile(command, plan.shell ? [] : plan.args, {
      cwd: project, timeout: options.timeoutMs ?? 120_000, windowsHide: true, maxBuffer: 32 * 1024 * 1024, shell: plan.shell,
      env: childEnv(process.env, nonInteractiveEnv), ...(options.signal ? { signal: options.signal } : {}),
    }, (error, stdout, stderr) => {
      const timedOut = !!error && (error as { killed?: boolean }).killed === true && !options.signal?.aborted;
      if (options.signal?.aborted) return resolve(null);
      const all = plan.parse(`${stdout}\n${stderr}`, project);
      const errors = all.filter((d) => relevant.has(pathKey(d.file)));
      resolve({ name: plan.name, errors, total: all.length, timedOut });
    });
  });
}

/** Follow-up text for the model, or null when nothing in the changed files failed. */
export function typeCheckInstruction(result: TypeCheckResult): string | null {
  if (result.errors.length === 0) return null;
  const shown = result.errors.slice(0, 30).map((d) => d.text).join('\n');
  return [
    `【系统检查：类型检查】本轮改动后运行 ${result.name}，在本轮改动的文件里发现 ${result.errors.length} 个错误${result.errors.length > 30 ? '（只列前 30 个）' : ''}：`,
    '```', shown, '```',
    '请修正这些错误后再给出最终答复；如果某个错误在改动前就存在或无需处理，说明原因。这条提示每轮只出现一次。',
  ].join('\n');
}
