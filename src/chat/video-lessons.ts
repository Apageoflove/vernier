import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { addApprovedLesson, withLock } from './memory.ts';
import { readProjectRecord } from './video.ts';
import type { ChatStore } from './types.ts';

type Status = 'pending' | 'approving' | 'approved' | 'rejected';
const error = (status: number, message: string) => Object.assign(new Error(message), { status });

export function videoLessons(runtime: string, store: ChatStore, projectsRoot: () => string) {
  function transition(key: string, from: Status, to: Status) {
    const next = JSON.stringify(to), previous = JSON.stringify(from);
    // A missing row is pending. Each comparison and update is one SQLite statement.
    if (from === 'pending') store.db.prepare(`INSERT INTO state(key,json) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET json=excluded.json WHERE state.json=?`).run(key, next, previous);
    else store.db.prepare('UPDATE state SET json=? WHERE key=? AND json=?').run(next, key, previous);
    return store.getState<Status>(key);
  }
  function list(conversationId: string, slug: string) {
    const record = readProjectRecord(store, slug);
    if (!record || record.conversationId !== conversationId) throw error(404, '找不到这个视频项目');
    let raw: string;
    try {
      const expected = join(realpathSync(projectsRoot()), slug);
      const file = join(expected, 'qa', 'lessons-proposed.md');
      if (relative(expected, realpathSync(record.dir)) || relative(file, realpathSync(file))) throw error(409, '建议文件不在原项目目录内');
      const stat = statSync(file);
      if (!stat.isFile() || stat.size > 128 * 1024) throw error(409, '建议文件必须是 128 KiB 以内的文本文件');
      raw = readFileSync(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    // A Markdown list item or standalone paragraph is one decision, including continuation lines.
    const paragraphs = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split(/\n\s*\n|\n(?=\s*(?:[-*+] |\d+[.)] |#{1,6} ))/);
    const texts = paragraphs.map(p => p.replace(/^#{1,6} .*$/gm, '').trim().replace(/^(?:[-*+] |\d+[.)] )/, '').trim()).filter(Boolean);
    return [...new Set(texts)].map(text => {
      const id = createHash('sha256').update(JSON.stringify([conversationId, slug, text])).digest('hex');
      const status = store.getState<Status>('video:lesson:' + id) ?? 'pending';
      return { id, text, status };
    });
  }
  return {
    list,
    decide(conversationId: string, slug: string, id: string, decision: 'approve' | 'reject') {
      const key = 'video:lesson:' + id;
      return withLock(runtime + ':' + key, async () => {
        const proposal = list(conversationId, slug).find(p => p.id === id);
        if (!proposal) throw error(409, '建议已变更，请重新查看');
        const status = decision === 'approve' ? 'approved' : 'rejected';
        if (proposal.status === status) return proposal;
        if (proposal.status !== 'pending' && !(proposal.status === 'approving' && decision === 'approve')) throw error(409, '这条建议已处理');
        if (decision === 'approve') {
          const project = readProjectRecord(store, slug)!.dir;
          // Persist consent before the file write so a process restart can safely replay it.
          const claimed = transition(key, 'pending', 'approving');
          if (claimed === 'approved') return { ...proposal, status: claimed };
          if (claimed !== 'approving') throw error(409, '这条建议已处理');
          try {
            await addApprovedLesson(runtime, proposal.text, { project, conversationId, lessonId: id });
          } catch (e) {
            // Validation and ownership conflicts require a new decision. I/O errors may be retried.
            const failure = e as { status?: number; code?: string };
            if (!failure.code && (failure.status === 400 || failure.status === 409)) transition(key, 'approving', 'pending');
            throw e;
          }
        }
        if (transition(key, decision === 'approve' ? 'approving' : 'pending', status) !== status) throw error(409, '这条建议已处理');
        return { ...proposal, status };
      });
    },
  };
}
