/** Trusted settings actions for native diagnostics. No model-facing tool or repository executable. */
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentDeniedRoots, inWorkZone, pathKey, withProtectedFloor } from '../platform.ts';
import { canonicalFile } from '../security/policy.ts';
import type { ChatStore } from './types.ts';
import { startLanguageServer } from './native-lsp.ts';
type Server = {
  id: string;
  languageId: string;
};
type Client = ReturnType<typeof startLanguageServer>;
type Group = {
  clients: Map<string, Client>;
  uri: string;
  text: string;
  version: number;
  work?: Promise<unknown>;
  idle?: NodeJS.Timeout;
  cancelled: boolean;
};
function loadText(path: string, limit: number) {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit)
      throw Error('File exceeds limit or is not a regular file');
    return readFileSync(fd, 'utf8');
  }
  finally {
    closeSync(fd);
  }
}
function projectConfig(project: string): {
  servers: Server[];
} {
  const raw = JSON.parse(loadText(canonicalFile(project, '.zhiheng/lsp.json'), 65536).replace(/^\uFEFF/, ''));
  if (!raw || Object.keys(raw).join() !== 'servers' || !Array.isArray(raw.servers) || raw.servers.length > 8)
    throw Error('Invalid LSP config');
  const ids = new Set<string>();
  for (const server of raw.servers) {
    if (!server || Object.keys(server).sort().join() !== 'id,languageId' || ![server.id, server.languageId].every(v => typeof v === 'string' && /^[a-z][a-z0-9-]{0,47}$/.test(v)) || ids.has(server.id))
      throw Error('Invalid or duplicate LSP server');
    ids.add(server.id);
  }
  return raw;
}
const digest = (config: unknown) => createHash('sha256').update(JSON.stringify(config)).digest('hex');
export function projectLanguageSettings(runtime: string, store: Pick<ChatStore, 'getState' | 'setState'>, roots: () => readonly string[], timeout = 10000) {
  const groups = new Map<string, Group>();
  let closed = false;
  const jobs = new Set<Promise<unknown>>();
  async function stop(key: string) {
    const group = groups.get(key);
    if (!group)
      return;
    group.cancelled = true;
    clearTimeout(group.idle);
    await Promise.allSettled([...group.clients.values()].map(client => client.close()));
    await group.work?.catch(() => { });
    if (groups.get(key) === group)
      groups.delete(key);
  }
  async function handle(action: string, input: Record<string, unknown>) {
    if (closed)
      throw Error('LSP settings closed');
    const denied = [...withProtectedFloor(roots()), ...agentDeniedRoots(runtime).write];
    const raw = input.project;
    if (typeof raw !== 'string' || !isAbsolute(raw) || !inWorkZone(raw, denied))
      throw Error('Invalid or protected project');
    const project = realpathSync(raw), key = pathKey(project), state = 'chat:lsp:' + key;
    if (key !== pathKey(raw) || !inWorkZone(project, denied))
      throw Error('Redirected or protected project');
    if (action === 'hooks/lsp/revoke') {
      store.setState(state, null);
      await stop(key);
      return { trusted: false };
    }
    let config: ReturnType<typeof projectConfig>;
    try {
      config = projectConfig(project);
    }
    catch (error) {
      await stop(key);
      throw error;
    }
    const hash = digest(config), trusted = store.getState(state) === hash;
    if (!trusted)
      await stop(key);
    if (action === 'hooks/lsp/inspect')
      return { config, trusted };
    if (action === 'hooks/lsp/approve') {
      if (input.trust !== true || input.config == null || digest(input.config) !== hash)
        throw Error('Review the current project LSP configuration first');
      if (closed || digest(projectConfig(project)) !== hash) throw Error('Project approval changed during review');
      store.setState(state, hash);
      return { config, trusted: true };
    }
    if (action !== 'hooks/lsp/diagnostics' || !trusted || closed)
      throw Error('Project LSP configuration requires approval');
    if (typeof input.path !== 'string' || isAbsolute(input.path))
      throw Error('Expected a relative project document path');
    const file = canonicalFile(project, input.path);
    if (!inWorkZone(file, denied))
      throw Error('Protected document');
    const selected = config.servers.filter(s => s.languageId === input.languageId);
    if (!selected.length)
      throw Error('Language not enabled for this project');
    const text = loadText(file, 512 * 1024), uri = pathToFileURL(file).href;
    let group = groups.get(key);
    if (group?.work || group?.cancelled)
      throw Error('Project diagnostics busy');
    if (!group) {
      if (groups.size >= 8)
        throw Error('Too many active language projects');
      group = { clients: new Map(), uri: '', text: '', version: 0, cancelled: false };
      groups.set(key, group);
    }
    const active = group;
    clearTimeout(active.idle);
    if (uri !== active.uri || text !== active.text) {
      active.version++;
      active.uri = uri;
      active.text = text;
    }
    const version = active.version;
    const work = Promise.all(selected.map(async ({ id, languageId }) => {
      let client = active.clients.get(id);
      try {
        if (client && !client.reusable(uri, version)) {
          await client.close();
          active.clients.delete(id);
          client = undefined;
        }
        if (active.cancelled || closed)
          throw Error('Diagnostics cancelled');
        if (!client) {
          const entry = canonicalFile(runtime, join('lsp-servers', id, 'server.cjs'));
          if (pathKey(realpathSync(entry)) !== pathKey(entry))
            throw Error('Redirected language server installation');
          const tmp = canonicalFile(runtime, 'lsp-tmp');
          mkdirSync(tmp, { recursive: true });
          const cwd = mkdtempSync(join(tmp, 'run-'));
          const transport = startLanguageServer(entry, cwd, timeout);
          let cleaned: Promise<void> | undefined;
          client = { ...transport, close: () => cleaned ??= transport.close().finally(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 })) };
          active.clients.set(id, client);
        }
        const result = await client.diagnose(uri, languageId, text, version);
        return { id, status: 'ok', uri, version, diagnostics: result.diagnostics };
      }
      catch (error) {
        if (client) {
          await client.close();
          active.clients.delete(id);
        }
        return { id, status: 'error', uri, version, error: error instanceof Error ? error.message : 'Language service failed' };
      }
    }));
    active.work = work;
    jobs.add(work);
    try {
      const results = await work;
      if (results.some(result => result.status === 'ok')) {
        try {
          if (active.cancelled || store.getState(state) !== hash || digest(projectConfig(project)) !== hash) throw Error('Project LSP approval changed');
        } catch (error) {
          await stop(key);
          throw error;
        }
      }
      return results;
    }
    finally {
      active.work = undefined;
      jobs.delete(work);
      if (!active.cancelled)
        active.idle = setTimeout(() => { void stop(key); }, 60000).unref();
    }
  }
  return { handle, async close() { closed = true; await Promise.all([...groups.keys()].map(stop)); await Promise.allSettled(jobs); } };
}
