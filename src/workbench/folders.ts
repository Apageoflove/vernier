/** Browse directory names for the local operator's project chooser. */
import { realpath } from 'node:fs/promises';
import { physicalEntries } from '../chat/native-engine.ts';
import { inWorkZone, isPlatformAbsolute, isWindows, pathApi, samePath } from '../platform.ts';

/** Return the selected directory and immediate physical subdirectories. */
export async function listProjectFolders(input: string) {
  if (typeof input !== 'string' || !isPlatformAbsolute(input) || (isWindows && /:/.test(input.slice(2))) || input.split(/[\\/]/).includes('..') || !inWorkZone(input)) {
    throw new Error('项目目录须为受保护目录以外的绝对路径');
  }
  const path = pathApi.resolve(input);
  const physical = await realpath(path);
  if (!samePath(physical, path)) throw new Error('请选择实际目录，不能是链接');
  const folders: { name: string; path: string }[] = [];
  const entries = await physicalEntries(path);
  for (const entry of entries) {
    if (entry.isDirectory() && !entry.isSymbolicLink() && !/^[.$]/.test(entry.name)) {
      folders.push({ name: entry.name, path: pathApi.join(path, entry.name) });
    }
  }
  folders.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  const parent = pathApi.dirname(path);
  return { path, parent: parent === path ? null : parent, folders };
}
