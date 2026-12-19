/** Shell preludes for agent commands: non-interactive environment, UTF-8 output, and the detected PowerShell version. */
import { worktreeIndex } from './worktree-index.ts';
import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { childEnv } from './child-env.ts';

import { getPowerShellConfig } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js';

/**
 * Environment that keeps prompts, editors and pagers from waiting on input that never comes. CI is left unset:
 * create-react-app and similar builds turn lint warnings into errors when CI is set.
 */
export const nonInteractiveEnv: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', EDITOR: 'true', VISUAL: 'true',
  PAGER: 'cat', GIT_PAGER: 'cat', npm_config_yes: 'true', PIP_NO_INPUT: '1', PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1',
};

const marker = '# harness:prelude';

function powershellPrelude(): string {
  const env = Object.entries(nonInteractiveEnv).map(([k, v]) => `$env:${k}='${v}'`).join('; ');
  // Windows PowerShell 5.1 writes UTF-16 from > and Out-File and ANSI from Set-Content unless told otherwise.
  return [
    env,
    'try { $OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Console]::OutputEncoding = $OutputEncoding } catch {}',
    'try { [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false) } catch {}',
    "$PSDefaultParameterValues['Out-File:Encoding'] = 'utf8'; $PSDefaultParameterValues['Set-Content:Encoding'] = 'utf8'; $PSDefaultParameterValues['Add-Content:Encoding'] = 'utf8'",
  ].join('; ') + ' ' + marker;
}

function bashPrelude(): string {
  return 'export ' + Object.entries(nonInteractiveEnv).map(([k, v]) => `${k}=${v}`).join(' ') + ' ' + marker;
}

export function shellPrelude(tool: string): string { return tool === 'powershell' ? powershellPrelude() : bashPrelude(); }

const exitMarker = '# harness:exit';
// powershell -Command reports 1 for any failed native command; pass the program's own exit code through instead.
const powershellExit = `if (-not $? -and $LASTEXITCODE) { exit $LASTEXITCODE } ${exitMarker}`;

/** Prefix a model command with the prelude; the original command stays the last statement, so its exit status is kept. */
export function withShellPrelude(tool: string, command: string, project?: string): string {
  const index = worktreeIndex(project);
  const env = index === undefined ? '' : (tool === 'powershell' ? `$env:HARNESS_WORKTREE_INDEX=${index}` : `export HARNESS_WORKTREE_INDEX=${index}`) + ` ${marker}\n`;
  return `${env}${shellPrelude(tool)}\n${command}${tool === 'powershell' ? `\n${powershellExit}` : ''}`;
}

const isolationLines = new Set([`$env:GIT_CONFIG_GLOBAL='NUL'; $env:GIT_CONFIG_NOSYSTEM='1'`, 'export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1']);

/** The command as the model wrote it, without the lines the engine prepends. */
export function stripShellPrelude(command: string): string {
  const lines = command.split('\n');
  let i = 0;
  while (i < lines.length - 1 && (lines[i]!.endsWith(marker) || isolationLines.has(lines[i]!))) i++;
  let end = lines.length;
  if (end - 1 > i && lines[end - 1]!.endsWith(exitMarker)) end--;
  return lines.slice(i, end).join('\n');
}

export type ShellInfo = { label: string; version: string; edition: string; major: number };

let probe: Promise<ShellInfo | null> | null = null;

/** Only a single stable Core version line from pwsh can replace the full edition query. */
function stableCore(stdout: string): ShellInfo | null {
  if (stdout.length > 64) return null;
  const match = /^PowerShell (([1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8}))(?:\r?\n)?$/.exec(stdout);
  if (!match || Number(match[2]) < 6) return null;
  return {label:`PowerShell ${match[1]}（Core）`,version:match[1]!,edition:'Core',major:Number(match[2])};
}

/** Version and edition of the PowerShell pi will run, probed once per process; null off Windows or when it cannot run. */
export function powershellInfo(): Promise<ShellInfo | null> {
  if (probe) return probe;
  probe = new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve(null);
    let shell: string;
    let args: string[];
    try { ({ shell, args } = getPowerShellConfig()); } catch { return resolve(null); }
    const deadline = performance.now() + 20_000;
    const env = childEnv(process.env);
    /** Both attempts share one deadline and the same isolated child environment. */
    function run(fast: boolean) {
      const timeout = Math.floor(deadline - performance.now());
      if (timeout <= 0) return resolve(null);
      const argv = fast ? ['-NoProfile','-NonInteractive','-Version']
        : [...args, '$PSVersionTable.PSVersion.ToString(); $PSVersionTable.PSEdition'];
      execFile(shell, argv, { timeout, windowsHide: true, encoding: 'utf8', env, ...(fast ? {maxBuffer:128} : {}) }, (error, stdout, stderr) => {
        if (fast) {
          const result = !error && !stderr && stableCore(stdout);
          return result ? resolve(result) : run(false);
        }
        if (error) return resolve(null);
        const [version = '', edition = ''] = String(stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        const major = Number.parseInt(version, 10);
        if (!Number.isFinite(major)) return resolve(null);
        const name = major >= 6 ? 'PowerShell' : 'Windows PowerShell';
        resolve({ label: `${name} ${version}（${edition || (major >= 6 ? 'Core' : 'Desktop')}）`, version, edition, major });
      });
    }
    run(/^[a-z]:[\\/]/i.test(shell) && win32.basename(shell).toLowerCase() === 'pwsh.exe');
  });
  return probe;
}

