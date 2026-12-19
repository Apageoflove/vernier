import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { localChromium } from '../../workbench/preview-chromium.ts';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { findPython } from '../../platform.ts';
import { McpHost, type McpEndpoint } from '../../chat/mcp-host.ts';
import { childEnv } from '../../chat/child-env.ts';
import { endpoint } from './catalog-entries.ts';

type Panel = { id: string; owner: string; revision: string; connection?: McpEndpoint;
  process: ChildProcessByStdio<Writable, Readable, null>; closed: Promise<void> };
const asset = (file: string) => fileURLToPath(new URL(file, import.meta.url));
export function createLocalPanels(host: McpHost, data: string) {
  const panels = new Map<string, Panel>();
  const key = (id: string, owner: string) => JSON.stringify([id, owner]);
  const find = (id: string, owner: string) => panels.get(key(id, owner));
  function stop(panel: Panel) {
    panels.delete(key(panel.id, panel.owner));
    host.stop(panel.revision);
    panel.process.stdin.end();
    const timer = setTimeout(() => panel.process.kill(), 3000);
    void panel.closed.then(() => clearTimeout(timer));
    return panel.closed;
  }
  async function grant(id: string, owner: string, mode: unknown, minutes: unknown) {
    if (id === 'browser' ? !['sample','pick'].includes(String(mode)) : id !== 'computer' || mode !== 'desktop') throw new Error('授权目标无效');
    if (!Number.isInteger(minutes) || Number(minutes) < 1 || Number(minutes) > 10) throw new Error('授权时长无效');
    if (find(id, owner)) throw new Error('请先撤销已有授权');
    const python = findPython();
    if (!python) throw new Error('未找到本地 Python 运行时');
    const args = ['-B', asset('panel.py'), '--managed', '--minutes', String(minutes)];
    if (mode === 'sample') args.push('--page', asset('demo.html'));
    else args.push(mode === 'pick' ? '--pick' : '--desktop');
    const exe = id === 'browser' && localChromium();
    if (exe) args.push('--chromium', exe);
    const base: NodeJS.ProcessEnv = {};
    for (const name of ['PATH','SystemRoot','WINDIR','ProgramFiles','HOME','DISPLAY','XAUTHORITY','XDG_RUNTIME_DIR','XDG_SESSION_TYPE','DBUS_SESSION_BUS_ADDRESS']) if (process.env[name]) base[name] = process.env[name];
    const env = childEnv(base);
    const child = spawn(python, args, { env, windowsHide:true, stdio:['pipe','pipe','ignore'] });
    child.stdin.on('error', () => {});
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    const panel: Panel = { id, owner, revision:randomUUID(), process:child, closed };
    panels.set(key(id, owner), panel);
    void closed.then(() => { if (find(id,owner) === panel) panels.delete(key(id,owner)); host.stop(panel.revision); });
    try {
      const value = await new Promise<string>((resolve, reject) => {
        const fail = () => reject(new Error('授权面板未启动或已关闭，请核对图形环境与运行依赖'));
        const timer = setTimeout(fail, 60000);
        const buffers: Buffer[] = []; let length = 0;
        function read(chunk: Buffer) {
          length += chunk.length;
          if (length > 1024) return fail();
          buffers.push(chunk);
          if (chunk.includes(10)) { clearTimeout(timer); child.stdout.off('data', read); resolve(Buffer.concat(buffers).toString('ascii').trim()); }
        }
        child.stdout.on('data', read); child.once('error', fail);
        void closed.then(() => { clearTimeout(timer); fail(); });
      });
      if (find(id,owner) !== panel) throw new Error('授权已撤销');
      panel.connection = endpoint({connection:value});
      return {revision:panel.revision};
    } catch {
      if (find(id,owner) === panel) await stop(panel);
      throw new Error('本地授权未完成，请检查运行依赖或重新选择文档');
    }
  }
  function run(id: string, owner: string, invocation?: {name:string;args:Record<string,unknown>;revision:string}, signal?:AbortSignal) {
    const panel = find(id,owner);
    if (!panel?.connection || (invocation && invocation.revision !== panel.revision)) throw new Error('授权已失效，请在本会话重新授权');
    return host.run(panel.revision,panel.connection,join(data,'plugin-data',id),invocation,signal);
  }
  return { grant, run, revision:(id:string,owner:string) => find(id,owner)?.revision,
    revoke:(id:string,owner:string) => { const panel=find(id,owner); return panel ? stop(panel) : Promise.resolve(); },
    clear:(id?:string) => Promise.all([...panels.values()].filter(p => !id || p.id===id).map(stop)) };
}
