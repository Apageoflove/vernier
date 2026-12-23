import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { rec, type Sink } from './engine-stream.ts';
import type { ToolDefinition, TodoItem } from './types.ts';

export function todoTool(sink: () => Sink | null): ToolDefinition {
  const status = Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('completed'), Type.Literal('done'), Type.Literal('open')]);
  return {
    name: 'todo_write',
    label: '任务清单',
    description: '创建或更新当前任务的待办清单。状态用 pending、in_progress 或 completed。每次调用传入完整清单；给每项一个简短稳定的 id，改名、重新排序和更新状态时沿用原 id。三步以上的任务先列计划，并在推进时更新状态。',
    parameters: Type.Object({ items: Type.Array(Type.Object({ id: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })), text: Type.String({ minLength: 1 }), status }), { maxItems: 50 }) }),
    execute: async (_id, params) => {
      const raw = rec(params)?.items;
      const ids = new Set<string>();
      const items: TodoItem[] = (Array.isArray(raw) ? raw : []).flatMap((item) => {
        const r = rec(item);
        if (!r || typeof r.text !== 'string' || !r.text.trim()) return [];
        const s = r.status === 'done' ? 'completed' :
          r.status === 'in_progress' || r.status === 'completed' ? r.status : 'pending';
        const id = typeof r.id === 'string' ? r.id.trim().slice(0, 80) : '';
        const unique = id && !ids.has(id);
        if (unique) ids.add(id);
        return [{ ...(unique ? { id } : {}), text: r.text.trim().slice(0, 300), status: s }];
      });
      const target = sink();
      const prior = target?.get('todo');
      const samePlan = prior?.kind === 'todo' && prior.items.length === items.length &&
        prior.items.every((item, index) => item.id === items[index]?.id && item.text === items[index]?.text);
      const previous = prior?.kind === 'todo' ? (samePlan ? prior.previous : prior.items) : undefined;
      target?.upsert({ kind: 'todo', id: 'todo', items, ...(previous ? { previous } : {}) });
      const doneCount = items.filter((i) => i.status === 'completed').length;
      return { content: [{ type: 'text', text: `已更新任务清单（${doneCount}/${items.length} 完成）。` }], details: {} };
    },
  };
}
