/** Execute opaque Windows shell calls with a read-only workspace and a fresh writable scratch. */
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { win32 as path } from 'node:path';
import type { ExecutionBackend } from './backend.ts';
import { runWindowsMxc } from './windows-mxc.ts';

const credentialName = /^(?:\.git(?:[ .]*|~\d+)|\.ssh|\.aws|\.gnupg|\.kube|\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|.*\.(?:pem|pfx|key))$/iu;
const maxEntries = 100_000;

/** Exclude credentials and links before an interpreter sees a project root. */
function deniedWorkspaceReads(root: string): string[] {
  const pending = [root];
  const denied: string[] = [];
  let visited = 0;
  while (pending.length) {
    const parent = pending.pop()!;
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (++visited > maxEntries) throw new Error('隔离项目的文件数超出检查上限');
      const target = path.join(parent, entry.name);
      if (entry.isSymbolicLink() || credentialName.test(entry.name)) {
        denied.push(target);
      } else if (entry.isDirectory()) {
        pending.push(target);
      }
    }
  }
  return denied;
}

type Options = {
  executor: string;
  runtimeRoot: string;
  bash?: () => string;
  run?: typeof runWindowsMxc;
};

/** Select a native system PowerShell or explicitly configured portable Bash, never Windows’ WSL shim. */
function shellExecutable(shell: 'bash' | 'powershell', systemRoot: string, systemDrive: string, bash?: () => string): string {
  if (shell === 'powershell') return path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!bash) throw new Error('缺少隔离 Bash 运行时');
  const executable = realpathSync.native(bash());
  if (path.parse(executable).root.toLowerCase() === systemDrive) throw new Error('隔离 Bash 需要系统盘之外的原生运行时');
  return executable;
}

/** Keep temporary and lookup locations inside the explicitly granted scopes. */
function shellArgs(shell: 'bash' | 'powershell', command: string, executablePaths: string[]): string[] {
  if (shell === 'powershell') {
    const quoted = "'" + executablePaths.join(';').replace(/'/g, "''") + "'";
    const prelude = "$env:TEMP=$env:TMPDIR; $env:TMP=$env:TMPDIR; $env:PATH=" + quoted;
    return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', prelude + '\n' + command];
  }
  const search = executablePaths.map(value => '/' + value.slice(0, 1).toLowerCase() + value.slice(2).replace(/\\/g, '/')).join(':');
  const quoted = "'" + search.replace(/'/g, "'\\''") + "'";
  return ['--noprofile', '--norc', '-c', 'export TEMP="$TMPDIR" TMP="$TMPDIR" PATH=' + quoted + '\n' + command];
}

/** Build an executor with no inherited credentials and no fallback to an unrestricted process. */
export function createWindowsShellBackend({ executor, runtimeRoot, bash, run = runWindowsMxc }: Options): ExecutionBackend {
  return {
    id: 'local:windows-mxc',
    async exec(command, directory, options) {
      if (process.platform !== 'win32') throw new Error('解释器隔离需要 Windows');
      options.signal?.throwIfAborted();
      const systemRoot = path.normalize(process.env.SystemRoot ?? 'C:\\Windows');
      const systemDrive = path.parse(systemRoot).root.toLowerCase();
      const root = realpathSync.native(runtimeRoot);
      if (path.parse(root).root.toLowerCase() === systemDrive) throw new Error('解释器临时目录必须位于系统盘之外');
      const project = realpathSync.native(directory);
      if (path.parse(project).root.toLowerCase() === systemDrive) throw new Error('隔离项目必须位于系统盘之外');
      const shell = options.shell ?? 'bash';
      const executable = shellExecutable(shell, systemRoot, systemDrive, bash);
      const nodeDir = path.dirname(realpathSync.native(process.execPath));
      const programDirs = shell === 'bash' ? [path.dirname(executable)] : [];
      if (path.parse(nodeDir).root.toLowerCase() !== systemDrive) programDirs.push(nodeDir);
      const deniedReadRoots = deniedWorkspaceReads(project);
      const scratch = mkdtempSync(path.join(root, 'interpreter-'));
      try {
        return await run({ executor, runtimeRoot: root, executable,
          argv: shellArgs(shell, command, [...programDirs, path.join(systemRoot, 'System32')]),
          cwd: project, readRoots: [project, ...new Set(programDirs)], deniedReadRoots, scratch,
          timeoutMs: Math.max(1, Math.min(120_000, Math.round((options.timeout || 30) * 1000))),
          signal: options.signal, onData: options.onData });
      } finally {
        rmSync(scratch, { force: true, recursive: true });
      }
    },
  };
}
