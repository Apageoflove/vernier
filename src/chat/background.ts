/** background_shell: long-running commands (dev servers, watchers) started per conversation, with logs, status and tree kill. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { agentDeniedRoots, requireBash, isInsidePath, isWindows } from '../platform.ts';
import { childEnv } from './child-env.ts';
import { physicalPath, resolveToolPath } from './permissions.ts';
import { withShellPrelude } from './shell-env.ts';
import type { ToolDefinition } from './types.ts';

import { getPowerShellConfig, getShellConfig, getShellEnv, killProcessTree } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';

export const BACKGROUND_TOOL = 'background_shell';
export const MAX_BACKGROUND_PER_CONVERSATION = 5;

type Entry = {
  id: string; command: string; cwd: string; pid: number | null; log: string; startedAt: string; endedAt?: string;
  status: 'running' | 'exited' | 'stopped'; exitCode: number | null; child: ChildProcess;
};

export type BackgroundShells = {
  /** The tool for one conversation; `project` is read at call time so a moved conversation uses its new directory. */
  tool(conversationId: string, project: () => string, shell: () => 'powershell' | 'bash'): ToolDefinition;
  list(conversationId: string): Array<Omit<Entry, 'child'>>;
  kill(conversationId: string): void;
  killAll(): void;
};

const readyPattern = /\b(ready|listening|started|compiled|watching)\b|Local:|https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::\])/i;

export function createBackgroundShells(options: { runtime: string; max?: number; readyWaitMs?: number }): BackgroundShells {
  const max = options.max ?? MAX_BACKGROUND_PER_CONVERSATION;
  const readyWaitMs = options.readyWaitMs ?? 5000;
  const byConversation = new Map<string, Map<string, Entry>>();
  let counter = 0;
  let exitHook = false;

  const running = (id: string) => [...(byConversation.get(id)?.values() ?? [])].filter((e) => e.status === 'running');

  function killSync(pid: number) {
    try {
      if (isWindows) spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 5000, env: childEnv(process.env) });
      else process.kill(-pid, 'SIGKILL');
    } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  }

  function stop(entry: Entry, sync = false) {
    if (entry.status !== 'running' || !entry.pid) return;
    entry.status = 'stopped';entry.endedAt=new Date().toISOString();
    if (sync) killSync(entry.pid); else killProcessTree(entry.pid);
  }

  function onExit() { for (const map of byConversation.values()) for (const entry of map.values()) stop(entry, true); }

  function tail(file: string, lines: number): string {
    let size = 0;
    try { size = statSync(file).size; } catch { return ''; }
    const length = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, 'r');
    try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
    const text = buffer.toString('utf8').replace(/\r\n/g, '\n');
    return text.trimEnd().split('\n').slice(-lines).join('\n');
  }

  function describe(entry: Entry): string {
    const state = entry.status === 'running' ? '运行中' : entry.status === 'stopped' ? '已停止' : `已退出（退出码 ${entry.exitCode ?? '未知'}）`;
    return `${entry.id}｜${state}｜pid ${entry.pid ?? '-'}｜${entry.cwd}｜${entry.command.slice(0, 200)}`;
  }

  async function start(conversationId: string, project: string, shell: 'powershell' | 'bash', command: string, cwdArg: string | undefined): Promise<string> {
    if (!command.trim()) throw new Error('start 需要 command');
    const cwd = cwdArg ? resolveToolPath(project, cwdArg) : project;
    const physical = physicalPath(cwd) ?? cwd;
    if (!isInsidePath(physicalPath(project) ?? project, physical)) throw new Error(`cwd 必须在项目目录内：${cwd}`);
    if (agentDeniedRoots(options.runtime).read.some((root) => isInsidePath(root, physical))) throw new Error('cwd 不能是执衡自身的数据目录');
    try { if (!statSync(physical).isDirectory()) throw new Error(); } catch { throw new Error(`cwd 不存在或不是目录：${cwd}`); }
    if (running(conversationId).length >= max) throw new Error(`每个会话最多同时运行 ${max} 个后台进程；先用 stop 停掉不需要的（list 查看）`);
    const id = `bg${++counter}`;
    const dir = join(options.runtime, 'chat', 'bg', conversationId.replace(/[^A-Za-z0-9_-]/g, '_'));
    mkdirSync(dir, { recursive: true });
    const log = join(dir, `${id}.log`);
    const config = shell === 'powershell' ? getPowerShellConfig() : getShellConfig(requireBash());
    const fd = openSync(log, 'a');
    let child: ChildProcess;
    try {
      child = spawn(config.shell, [...config.args, withShellPrelude(shell, command, physical)], {
        cwd: physical, detached: !isWindows, env: childEnv(getShellEnv()), stdio: ['ignore', fd, fd], windowsHide: true,
      });
    } catch (error) {
      throw new Error(`${config.shell}: ${(error as Error).message}`, { cause: error });
    } finally { closeSync(fd); }
    child.unref();
    const entry: Entry = { id, command, cwd: physical, pid: child.pid ?? null, log, startedAt: new Date().toISOString(), status: 'running', exitCode: null, child };
    // Register before yielding so concurrent starts count this slot and teardown can stop it.
    let map = byConversation.get(conversationId);
    if (!map) { map = new Map(); byConversation.set(conversationId, map); }
    map.set(id, entry);
    if (!exitHook) { exitHook = true; process.once('exit', onExit); }
    let spawnError = '';
    child.once('error', (error) => { spawnError = error.message; if (entry.status === 'running') entry.status = 'exited'; });
    child.once('exit', (code) => { entry.exitCode = code;entry.endedAt??=new Date().toISOString(); if (entry.status === 'running') entry.status = 'exited'; });
    try {
      await once(child, 'spawn');
    } catch (error) {
      map.delete(id);
      if (!map.size) byConversation.delete(conversationId);
      throw new Error(`${config.shell}: ${(error as Error).message}`, { cause: error });
    }
    const until = Date.now() + readyWaitMs;
    while (Date.now() < until && entry.status === 'running' && !readyPattern.test(tail(log, 50))) await new Promise((r) => setTimeout(r, 150));
    if (spawnError) throw new Error(`启动失败：${spawnError}`);
    const head = entry.status === 'running'
      ? `已在后台启动 ${id}（pid ${entry.pid}）。用 background_shell 的 logs 查看输出，stop 停止。`
      : `${id} 已经结束（退出码 ${entry.exitCode ?? '未知'}）。`;
    return `${head}\n${describe(entry)}\n--- 日志末尾 ---\n${tail(log, 30) || '（暂无输出）'}`;
  }

  return {
    tool(conversationId, project, shell) {
      return {
        name: BACKGROUND_TOOL,
        label: '后台命令',
        description: [
          '在后台运行长时间不退出的命令（dev server、watch、本地服务等），立即返回，不阻塞本轮。',
          'action=start：command 必填，cwd 可选（必须在项目目录内）；返回 id 和最初的日志。',
          'action=status 或 logs：id 必填，lines 可选（默认 40，最多 400），返回状态和日志末尾。',
          'action=stop：停止 id 对应的进程及其子进程。action=list：列出本会话的后台进程。',
          `每个会话最多同时运行 ${max} 个；会话释放或执衡退出时全部停止。普通一次性命令仍用 shell 工具。`,
        ].join('\n'),
        parameters: Type.Object({
          action: Type.Union([Type.Literal('start'), Type.Literal('status'), Type.Literal('logs'), Type.Literal('stop'), Type.Literal('list')]),
          command: Type.Optional(Type.String()),
          cwd: Type.Optional(Type.String()),
          id: Type.Optional(Type.String()),
          lines: Type.Optional(Type.Number()),
        }),
        execute: async (_toolCallId, params) => {
          const p = params as { action: string; command?: string; cwd?: string; id?: string; lines?: number };
          const text = (body: string) => ({ content: [{ type: 'text' as const, text: body }], details: {} });
          if (p.action === 'start') return text(await start(conversationId, project(), shell(), String(p.command ?? ''), p.cwd));
          if (p.action === 'list') {
            const all = [...(byConversation.get(conversationId)?.values() ?? [])];
            return text(all.length ? all.map(describe).join('\n') : '本会话没有后台进程。');
          }
          const entry = p.id ? byConversation.get(conversationId)?.get(p.id) : undefined;
          if (!entry) throw new Error(`没有这个后台进程：${p.id ?? '（未提供 id）'}`);
          if (p.action === 'stop') { stop(entry); return text(`已停止 ${entry.id}。\n${describe(entry)}`); }
          const lines = Math.max(1, Math.min(400, Math.round(Number(p.lines ?? 40)) || 40));
          return text(`${describe(entry)}\n--- 日志末尾 ---\n${tail(entry.log, lines) || '（暂无输出）'}`);
        },
      };
    },
    list(conversationId) {
      return [...(byConversation.get(conversationId)?.values() ?? [])].map(({ child: _child, ...rest }) => rest);
    },
    kill(conversationId) {
      for (const entry of byConversation.get(conversationId)?.values() ?? []) stop(entry);
    },
    killAll() {
      for (const map of byConversation.values()) for (const entry of map.values()) stop(entry, true);
    },
  };
}
