/** Distinguish directly parsed shell operations from commands that require process containment. */
import { lexShell, type ShellDialect } from './shell-lex.ts';
import { kernelFor } from './native-kernel.ts';
const nativeKernel = kernelFor('shell');

const directCommands = new Set([
  'echo', 'printf', 'pwd', 'ls', 'dir', 'cat', 'type', 'cd', 'pushd', 'popd', 'sleep',
  'mkdir', 'md', 'rm', 'rmdir', 'del', 'erase', 'mv', 'cp', 'copy', 'move',
  'write-output', 'write-host', 'get-location', 'get-childitem', 'get-content', 'get-item',
  'test-path', 'start-sleep', 'set-location', 'set-content', 'add-content', 'out-file',
  'new-item', 'remove-item', 'copy-item', 'move-item', 'rename-item', 'select-object',
  'select-string', 'measure-object', 'git',
]);

const nativePolicy = nativeKernel && new nativeKernel.ShellPolicy([...directCommands]);

/** Dynamic syntax and unrecognized command heads have no trustworthy in-process write or network scope. */
export function shellNeedsIsolation(command: string, dialect: ShellDialect): boolean {
  if (nativePolicy) return nativePolicy.needsIsolation(command, dialect);
  const scan = lexShell(command, dialect);
  if (!scan.certain) return true;
  return scan.segments.some(({ words, operators }) => {
    if (!words.length) return operators.length > 0;
    const name = words[0]!.value.toLowerCase();
    // Git can execute its own configured helper; the permission hook vets that config separately.
    // Get-Date is a cmdlet in PowerShell only. Still inspect every segment in the pipeline.
    if (dialect === 'powershell' && name === 'get-date') return false;
    return !directCommands.has(name);
  });
}
