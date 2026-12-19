/** Read the operator-managed allowlist for native work-item checks. */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isAbsolute, join, parse } from 'node:path';
import { workItemNodePlan } from './work-item-check-node.ts';

type ProjectPolicy = {
  tests: ReadonlySet<string>; protectionFiles: readonly string[]; outputDirectories: readonly string[];
};

/** Convert only bounded arrays of literal strings from the host configuration. */
function paths(values: unknown): string[] {
  if (!Array.isArray(values) || values.length > 256 ||
    values.some(value => typeof value !== 'string' || !value || value.length > 512)) {
    throw new Error('Invalid host work item check path list');
  }
  return values;
}

/** Use the Windows physical identity when matching a registered project. */
function projectKey(source: string): string {
  if (!isAbsolute(source) || parse(source).root.length < (process.platform === 'win32' ? 3 : 1)) {
    throw new Error('Host work item checks require absolute project roots');
  }
  const root = fs.realpathSync.native(source);
  if (!fs.statSync(root).isDirectory()) throw new Error('Host work item check project is not a directory');
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

/** A project cannot register commands through the Workbench; this file lives in the host runtime. */
export function loadWorkItemCheckPolicy(runtime: string) {
  const file = join(runtime, 'work-item-check-policy.json');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 65_536 || stat.size < 1) {
    throw new Error('Invalid host work item check policy file');
  }
  const raw = fs.readFileSync(file);
  if (raw.length !== stat.size) throw new Error('Host work item check policy changed while loading');
  const value = JSON.parse(raw.toString('utf8'));
  if (!Array.isArray(value?.projects) || value.projects.length > 64) {
    throw new Error('Invalid host work item check projects');
  }
  const projects = new Map<string, ProjectPolicy>();
  for (const entry of value.projects) {
    if (!entry || typeof entry.root !== 'string') throw new Error('Invalid host work item check project');
    const key = projectKey(entry.root);
    if (projects.has(key)) throw new Error('Duplicate host work item check project');
    const tests = new Set(paths(entry.tests));
    for (const path of tests) workItemNodePlan(path);
    projects.set(key, { tests, protectionFiles: Object.freeze(paths(entry.protectionFiles ?? [])),
      outputDirectories: Object.freeze(paths(entry.outputDirectories ?? [])) });
  }
  return {
    digest: createHash('sha256').update(raw).digest('hex'),
    forProject(root: string): ProjectPolicy | null {
      try { return projects.get(projectKey(root)) ?? null; }
      catch { return null; }
    },
  };
}
