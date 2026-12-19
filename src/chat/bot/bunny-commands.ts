/** Handle private Bunny commands only after gateway admission, allowlisting and chat attestation. */
import type { Bunny } from '../bunny.ts';

export const BUNNY_HELP = [
  'Bunny 私聊命令',
  '/library 查看已绑定的空间、分派和产物',
  '/spaces 查看空间，/assignments 查看分派，/artifacts 查看产物出处',
  '/bunny run <分派ID> 只读运行，稍后用 /library 查看进度',
  '/new 后用 /handoff <分派ID> 在本会话接续，再手动运行',
].join('\n');

type BunnyCommand =
  | { kind: 'help' | 'library' | 'spaces' | 'assignments' | 'artifacts' }
  | { kind: 'run' | 'handoff'; assignmentId: string };

const status: Record<string, string> = {
  pending: '待运行', running: '运行中', review: '待复核', unconfirmed: '未确认', failed: '未取得可复核结果',
};

/** Reserve the command family even for malformed requests so these never become model instructions. */
export function parseBunnyCommand(text: string): BunnyCommand | null {
  const [head, ...args] = text.trim().split(/\s+/);
  const name = head?.split('@')[0]?.toLowerCase();
  if (name === '/library' || name === '/spaces' || name === '/assignments' || name === '/artifacts') {
    if (args.length) return { kind: 'help' };
    if (name === '/library') return { kind: 'library' };
    if (name === '/spaces') return { kind: 'spaces' };
    if (name === '/assignments') return { kind: 'assignments' };
    return { kind: 'artifacts' };
  }
  if (name !== '/bunny' && name !== '/handoff') return null;
  if (name === '/bunny' && args.shift()?.toLowerCase() !== 'run') return { kind: 'help' };
  const id = args[0];
  if (args.length !== 1 || !id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) return { kind: 'help' };
  return { kind: name === '/handoff' ? 'handoff' : 'run', assignmentId: id };
}

/** Return pointers rather than broadcasting model text, memory or tool output over IM. */
export function handleBunnyCommand(service: Bunny, conversationId: string, command: BunnyCommand): string {
  if (command.kind === 'help') return BUNNY_HELP;
  try {
    const scope = service.botScope(conversationId);
    if (command.kind === 'run') {
      const job = service.start({ ...scope, assignmentId: command.assignmentId });
      // The durable library shows failure; do not send asynchronous results to a possibly changed recipient.
      void job.result.catch(() => {});
      return '已提交只读任务。请用 /library 查看进度。';
    }
    const view = service.library(scope);
    if (command.kind === 'handoff') {
      const source = view.assignments.find(a => a.id === command.assignmentId);
      if (!source) return '分派不可用。';
      service.handoff({ ...scope, assignmentId: source.id, conversationId: source.conversationId, toConversationId: conversationId });
      return '已接续。发送 /bunny run ' + source.id + ' 继续运行。';
    }
    const all = command.kind === 'library';
    const lines = ['Bunny 资料库'];
    if (all || command.kind === 'spaces') {
      for (const s of view.spaces) lines.push('空间 · ' + s.name);
    }
    if (all || command.kind === 'assignments') {
      for (const a of view.assignments) {
        const label = a.stale ? '事项已变更' : a.conversationId !== conversationId ? '需交接' : status[a.status];
        lines.push('分派 · ' + a.title + ' · ' + label + '\n' + a.id);
      }
    }
    if (all || command.kind === 'artifacts') {
      for (const b of view.artifacts) lines.push('产物 · ' + b.assignmentId + ' · 轮次 ' + b.turnId + ' · ' + b.blockId);
    }
    return lines.length === 1 ? '当前没有可见记录。' : lines.join('\n');
  } catch {
    return 'Bunny 暂不可用。请检查项目、私聊绑定、分派和会话状态。';
  }
}
