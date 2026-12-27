/** Execute opaque Windows shell calls with a read-only workspace and a fresh writable scratch. */
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { win32 as path } from 'node:path';
import type { ExecutionBackend } from './backend.ts';
import { desktopExecutor, desktopNode, runWindowsMxc } from './windows-mxc.ts';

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

/** Resolve only host-managed runtimes, never the project's PATH or a renderer-provided program. */
export function installedShellExecutor(): string | undefined {
  return process.platform === 'win32' && process.arch === 'x64' && existsSync(desktopExecutor) ? desktopExecutor : undefined;
}

type Options = {
  desktop?: boolean;
  protectedRoots?: () => string[];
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
    const prelude = "$env:TEMP=$env:TMPDIR; $env:TMP=$env:TMPDIR; $env:PATHEXT='.COM;.EXE;.BAT;.CMD'; $env:PYTHONDONTWRITEBYTECODE='1'; $env:PATH=" + quoted;
    return ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', prelude + '\n' + command];
  }
  const search = executablePaths.map(value => '/' + value.slice(0, 1).toLowerCase() + value.slice(2).replace(/\\/g, '/')).join(':');
  const quoted = "'" + search.replace(/'/g, "'\\''") + "'";
  return ['--noprofile', '--norc', '-c', 'export TEMP="$TMPDIR" TMP="$TMPDIR" PATH=' + quoted + '\n' + command];
}

/** Build an executor with no inherited credentials and no fallback to an unrestricted process. */
export function createWindowsShellBackend({ executor, runtimeRoot, bash, desktop, protectedRoots, run = runWindowsMxc }: Options): ExecutionBackend {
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
      const programDirs = shell === 'bash' ? [path.dirname(executable)] : [];
      // Grant only the interpreter file, never Electron's install or user-data directory.
      const node = desktop ? desktopNode : process.execPath;
      const runtimes: string[] = [];
      if (path.basename(node).toLowerCase() === 'node.exe' && existsSync(node) && path.parse(node).root.toLowerCase() !== systemDrive) {
        runtimes.push(realpathSync.native(node));
      }
      const python = path.resolve(path.dirname(desktopNode), '../python/cpython-3.11-windows-x86_64-none');
      if (desktop && existsSync(path.join(python, 'python.exe'))) {
        const physical = realpathSync.native(python);
        if (path.dirname(physical).toLowerCase() === path.dirname(python).toLowerCase()) programDirs.push(physical);
      }
      const deniedReadRoots = deniedWorkspaceReads(project);
      const inside = (parent:string, child:string) => {
        const rel = path.relative(parent,child);
        return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..\\');
      };
      for (const dir of protectedRoots?.() ?? []) {
        if (!path.isAbsolute(dir) || !existsSync(dir)) continue;
        const physical = realpathSync.native(dir);
        if (inside(physical, project)) throw new Error('隔离项目位于受保护目录');
        if (inside(project, physical)) deniedReadRoots.push(physical);
      }
      const scratch = mkdtempSync(path.join(root, 'interpreter-'));
      try {
        return await run({ executor, runtimeRoot: root, executable,
          argv: shellArgs(shell, command, [...programDirs, ...runtimes.map(p => path.dirname(p)), path.join(systemRoot, 'System32')]),
          cwd: project, readRoots: [...new Set([project, ...programDirs, ...runtimes])], deniedReadRoots: [...new Set(deniedReadRoots)], scratch,
          timeoutMs: Math.max(1, Math.min(120_000, Math.round((options.timeout || 30) * 1000))),
          signal: options.signal, onData: options.onData });
      } finally {
        rmSync(scratch, { force: true, recursive: true });
      }
    },
  };
}
