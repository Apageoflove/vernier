import { lstatSync, realpathSync } from 'node:fs';
import { isInsidePath, pathApi, pathKey } from '../platform.ts';
import { canonicalFile } from '../security/policy.ts';

const isDeviceName = (segment: string) => /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(segment);
const isGitMetadata = (segment: string) => /^(?:\.git[ .]*|git~\d+)$/i.test(segment);

export function supervisorPaths(project: string, claims: readonly string[]) {
  const root = realpathSync.native(project);
  if (pathKey(root) !== pathKey(project)) throw new Error('工作树根目录发生重定向');
  const unique = new Map<string, string>();
  for (const raw of claims) {
    const parts = raw.replaceAll('\\', '/').split('/');
    if (parts.some(part => ['', '.', '..'].includes(part) || isGitMetadata(part) || isDeviceName(part)
      || /[:?*"<>|\u0000-\u001f]|[. ]$/u.test(part))) throw new Error('文件归属必须是明确的项目相对路径');
    const name = parts.join('/');
    const physical = canonicalFile(root, name);
    if (!isInsidePath(root, physical) || pathKey(root) === pathKey(physical)) throw new Error('文件归属超出项目');
    unique.set(pathKey(physical), name);
  }
  return [...unique.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, name]) => name);
}

export function supervisorWriteGuard(worktree: string, claims: readonly string[], holdsLease: () => boolean) {
  const allowed = supervisorPaths(worktree, claims).map(name => pathApi.resolve(worktree, name));
  return (target: string) => {
    if (!holdsLease()) return '子运行的写租约已结束';
    try {
      if (pathKey(realpathSync.native(worktree)) !== pathKey(worktree)) return '工作树发生重定向';
      const physical = canonicalFile(worktree, target);
      const relative = pathApi.relative(worktree, physical);
      if (relative.split(pathApi.sep).some(isGitMetadata)) return '禁止写入 Git 元数据';
      if (!allowed.some(root => isInsidePath(root, physical))) return '路径超出写租约';
      try {
        const stat = lstatSync(physical);
        if (!stat.isFile() || stat.nlink !== 1) return '写租约只允许独占的普通文件';
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return null;
    } catch { return '路径不可用或实际位置超出工作树'; }
  };
}
