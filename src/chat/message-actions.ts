import type { Turn } from './types.ts';

/** Resolve the history and pi leaf before any conversation or file mutations. */
export function planMessageAction(active: Turn[], all: Turn[], input: Record<string, unknown>) {
  const target = all.find(t => t.id === input.turnId);
  const mode = input.mode;
  if (!target || !['edit', 'regenerate', 'retract', 'switch'].includes(String(mode))) throw new Error('无效的消息操作');
  if (target.hidden && mode !== 'switch') throw new Error('请选择当前分支的一轮');
  if (mode === 'edit' && (typeof input.text !== 'string' || (!input.text.trim() &&
      !(Array.isArray(input.attachments) && input.attachments.length)))) throw new Error('请输入编辑后的消息');
  let leaf = target.piLeafBefore;
  let visible = active.slice(0, active.findIndex(t => t.id === target.id));
  if (mode === 'switch') {
    let tip = target;
    for (;;) {
      const child = all.findLast(t => t.parentTurnId === tip.id);
      if (!child) break;
      tip = child;
    }
    leaf = tip.piLeafAfter;
    visible = [tip];
    for (let parent = tip.parentTurnId; parent;) {
      const turn = all.find(t => t.id === parent);
      if (!turn) throw new Error('分支历史不完整');
      visible.unshift(turn); parent = turn.parentTurnId;
    }
    // Older turns predate parentTurnId. This immutable prefix is shared by later branches.
    const oldest = visible[0];
    if (oldest.parentTurnId === undefined) visible.unshift(...active.slice(0, active.findIndex(t => t.id === oldest.id)));
  }
  if (leaf === undefined) throw new Error('这轮来自旧版本，只能撤销文件改动');
  if (input.messageId !== undefined && !target.messages?.some(m => m.id === input.messageId) && input.messageId !== target.id) throw new Error('找不到这条消息');
  return { target, mode, visible, branchLeaf: leaf };
}
