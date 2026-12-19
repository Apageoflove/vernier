import { pathKey } from '../platform.ts';

// The shell launcher and the SQLite-backed manager share only the stable numeric checkout index.
export const worktreeIndices = new Map<string, number>();
export function worktreeIndex(path: string | undefined) { return path ? worktreeIndices.get(pathKey(path)) : undefined; }
