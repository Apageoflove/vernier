/** Durable, branch-visible user requirements and their status history. */
import { manuscriptParts, requestsCoverage, coverageReport, coverageComplete, type ParagraphCoverage } from './paragraph-coverage.ts';
import { actionRequired, missingAnswers, numberedQuestions } from './numbered-questions.ts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ToolDefinition } from './types.ts';
import { visibleRequirementRows, type ReadSpecEvidence, type SpecEvidence } from './spec-evidence.ts';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';

const statuses = ['open', 'in_progress', 'done', 'blocked', 'dropped-by-user'] as const;
type Status = typeof statuses[number];
type LedgerErrorCode = 'REQUIREMENT_NOT_VISIBLE' | 'HOST_MANAGED_REQUIREMENT' | 'REQUIREMENT_CANCELLED' | 'INVALID_REQUIREMENT_TEXT' | 'INVALID_REQUIREMENT_STATUS' | 'REQUIREMENT_EVIDENCE_REQUIRED';

class LedgerUpdateError extends Error {
  constructor(code: LedgerErrorCode, message: string) { super(`[${code}] ${message}`); }
}
const agentUpdate = {
  id: Type.String({ minLength: 1 }),
  status: Type.Union(['open', 'in_progress', 'done', 'blocked', 'pending', 'completed'].map(value => Type.Literal(value))),
  evidence: Type.Optional(Type.String()),
};
export type Requirement = { action?: true; question?: number; kind?: 'paragraph-coverage'; id: string; revision?: number; specEvidence?: SpecEvidence[]; turnId: string | null; sourceMessageId: string; text: string; quote: string; status: Status; evidence: string; createdAt: string; updatedAt: string };
export function splitRequirements(text: string): string[] {
  return text.split(/\r?\n|[；;]|(?:^|\s)(?:\d+[.)、]|[-*])\s+|(?:[，,。]\s*)?(?:另外|还有|并且|以及)|[，,]\s*再|\balso\b|\band then\b/imu).map(s => s.trim()).filter(Boolean);
}
const ACTION = /改|修|写|加|删|做|建|实现|生成|运行|跑|测|部署|安装|配置|更新|替换|重构|优化|设计|整理|检查|帮我|请|分析|排查|调研|核实|搜索|对比|说明|总结|评估|\b(fix|add|write|make|build|create|implement|run|test|update|remove|delete|refactor|install|deploy|check|compare|investigate|explain|review|summarize)\b/iu;
/** Greetings and short questions with no requested action are conversation, not deliverables to track. */
export function isConversational(text: string) {
  const t = text.trim();
  if (!t || t.length > 60 || ACTION.test(t)) return false;
  return /[?？吗呢嘛]\s*$|谁|什么|怎么|哪|为何|为什么|多少|几|^(who|what|why|how|where|when|which)\b|^(hi|hello|hey|你好|您好|在吗|嗨|哈喽|谢谢|thanks?|ok|好的?|嗯)(?![a-z])/iu.test(t);
}
// Chit-chat captured by older builds stays in the database but is neither shown nor counted as work.
function legacyChat(i: Requirement) { return !i.question && !i.kind && !!i.turnId && i.status === 'open' && i.text === i.quote && isConversational(i.text); }
export function visibleRequirements(items: Requirement[]) { return items.filter(i => !legacyChat(i)); }
export function openRequirements(items: Requirement[]) {
  return items.filter(i => i.status !== 'done' && i.status !== 'dropped-by-user' && !legacyChat(i));
}
export function requirementPrompt(items: Requirement[], visibleUserText?: ReadonlySet<string>) {
  const open = openRequirements(items);
  if (!open.length) return '';
  function lineFor(item: Requirement) {
    const preview = visibleUserText?.has(item.text) ? '（见用户原文）' : item.text.length <= 160 ? item.text : item.text.slice(0, 159) + '…';
    return `${item.id} [${item.status}] ${preview}${item.kind ? ' (host checks numbered output)' : ''}`;
  }
  const first = lineFor(open[0]!);
  const lines = [first];
  let bytes = Buffer.byteLength(first) + 1;
  const recent: string[] = [];
  for (let index = open.length - 1; index > 0; index--) {
    const line = lineFor(open[index]!);
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > 1700) break;
    recent.push(line);
    bytes += size;
  }
  lines.push(...recent.reverse());
  if (lines.length < open.length) lines.push(`另有 ${open.length - lines.length} 项；用 ledger_read 分页查看。`);
  return `<requirements>\n${lines.join('\n')}\n</requirements>\nEarlier requests remain in scope. Use ledger_read for exact wording. Call ledger_update with specific evidence for completed items or a reason if blocked.`;
}
export function requirementLedger(db: DatabaseSync, readSpecEvidence?: ReadSpecEvidence) {
  db.exec(`CREATE TABLE IF NOT EXISTS chat_requirements (id TEXT PRIMARY KEY, conversation TEXT NOT NULL, turn TEXT, item TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS requirements_by_chat ON chat_requirements(conversation);
    CREATE TABLE IF NOT EXISTS chat_requirement_updates (requirement TEXT NOT NULL, turn TEXT, item TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS requirement_updates_by_item ON chat_requirement_updates(requirement);
    CREATE TRIGGER IF NOT EXISTS requirement_update_cleanup AFTER DELETE ON chat_requirements BEGIN DELETE FROM chat_requirement_updates WHERE requirement=OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS requirements_cleanup AFTER DELETE ON conversations BEGIN DELETE FROM chat_requirements WHERE conversation = OLD.id; END;`);
  const rows = db.prepare(`${visibleRequirementRows} AND r.conversation=? ORDER BY r.rowid`);
  /** A done claim is bound to a specific set of host receipts, never to a durable pass flag. */
  function acceptedRuns(item: Requirement) {
    const links = item.specEvidence ?? [];
    return links.every(link => link.acceptanceState === 'accepted' && link.runId &&
      link.requirementRevision === item.revision && link.receiptRevision === link.itemRevision)
      ? links.map(link => link.runId!).sort() : null;
  }
  /** Fail closed if a reader is missing, the task changed, or the workspace no longer matches the run. */
  function list(id: string): Requirement[] {
    const items: Requirement[] = rows.all(id).map(r => ({ revision: 1, ...JSON.parse(String(r.item)) }));
    if (!items.length || !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='work_item_requirement_links'").get()) return items;
    const linked = new Set(db.prepare(`SELECT DISTINCT l.requirement_id FROM work_item_requirement_links l
      JOIN chat_requirements r ON r.id=l.requirement_id WHERE r.conversation=?`).all(id).map(row => String(row.requirement_id)));
    if (!linked.size) return items;
    const evidence = new Map<string, SpecEvidence[]>();
    for (const entry of readSpecEvidence?.(id) ?? []) {
      const group = evidence.get(entry.requirementId);
      if (group) group.push(entry);
      else evidence.set(entry.requirementId, [entry]);
    }
    for (const item of items) {
      if (!linked.has(item.id)) continue;
      const previous = item.specEvidence?.map(entry => entry.runId).sort();
      item.specEvidence = evidence.get(item.id) ?? [];
      const current = acceptedRuns(item);
      if (item.status === 'done' && (!current?.length || JSON.stringify(previous) !== JSON.stringify(current))) {
        item.status = 'open';
        item.evidence = '';
      }
    }
    return items;
  }
  function add(id: string, turnId: string | null, sourceMessageId: string, text: string, kind?: Requirement['kind'], quote = text.trim(), question?: number, action=false) {
    if (!text.trim()) throw new Error('需求文本不能为空');
    const stamp = new Date().toISOString();
    const item: Requirement = { ...(question ? {question} : {}), ...(kind ? { kind } : {}), id: randomUUID(), revision: 1, turnId, sourceMessageId, text: text.trim(), quote, status: 'open', evidence: '', createdAt: stamp, updatedAt: stamp };
    if(action)item.action=true;
    db.prepare('INSERT INTO chat_requirements VALUES(?,?,?,?)').run(item.id, id, turnId, JSON.stringify(item));
    return item;
  }
  function prepare(item: Requirement | undefined, patch: Record<string, unknown>, user: boolean) {
    if (patch.status === 'completed') patch = {...patch,status:'done'};
    if (patch.status === 'pending') patch = {...patch,status:'open'};
    if (!item) throw new LedgerUpdateError('REQUIREMENT_NOT_VISIBLE', '找不到当前分支的需求。用 ledger_read 获取需求 ID。');
    if (item.kind === 'paragraph-coverage') throw new LedgerUpdateError('HOST_MANAGED_REQUIREMENT', '段号覆盖由引擎根据实际交付正文核验。请继续交付正文。');
    if (item.status === 'dropped-by-user' && !user) throw new LedgerUpdateError('REQUIREMENT_CANCELLED', '这项需求已由用户取消。请继续处理其他需求。');
    const wasDropped = item.status === 'dropped-by-user';
    if (patch.text !== undefined) {
      if (!user || typeof patch.text !== 'string' || !patch.text.trim()) throw new LedgerUpdateError('INVALID_REQUIREMENT_TEXT', '无效的需求文本。只有用户可以编辑需求原文。');
      item.text = patch.text.trim(); item.status = 'open'; item.evidence = '';
      if(item.question || item.action){
        if(actionRequired(item.text))item.action=true;
        else delete item.action;
      }
    }
    if (patch.status !== undefined) {
      if (!statuses.includes(patch.status as Status) || (!user && patch.status === 'dropped-by-user')) throw new LedgerUpdateError('INVALID_REQUIREMENT_STATUS', '无效的需求状态。代理可以使用 open、in_progress、done 或 blocked。');
      const evidence = typeof patch.evidence === 'string' ? patch.evidence.trim() : '';
      if ((patch.status === 'done' || patch.status === 'blocked') && !evidence) throw new LedgerUpdateError('REQUIREMENT_EVIDENCE_REQUIRED', '请提供完成证据或阻塞原因。如缺少实际证据，请先完成验证。');
      if (patch.status === 'done' && item.specEvidence && (patch.text !== undefined || !acceptedRuns(item)?.length)) {
        throw new LedgerUpdateError('REQUIREMENT_EVIDENCE_REQUIRED', '请先对当前需求修订的每个关联任务完成宿主验收。');
      }
      if (patch.text === undefined && item.status === patch.status && item.evidence === evidence) return {item, changed:false, revise:false};
      item.status = patch.status as Status; item.evidence = evidence;
    }
    return {item, changed:true, revise:patch.text !== undefined || wasDropped !== (item.status === 'dropped-by-user')};
  }
  function update(id: string, patch: Record<string, unknown>, user: boolean) {
    const change = prepare(list(id).find(i => i.id === patch.id), patch, user);
    return change.changed ? saveUpdate(id, change.item, change.revise) : change.item;
  }
  /** Allocate spec versions in the insert, including hidden branches so a fork cannot revive their receipts. */
  function saveUpdate(id: string, item: Requirement, revise = false) {
    // Only completion needs an immutable anchor. Other reads always rebuild their links from the host.
    if (item.status !== 'done') delete item.specEvidence;
    item.updatedAt = new Date().toISOString();
    const leaf = db.prepare(`SELECT id FROM turns WHERE conversation_id=? AND coalesce(json_extract(json,'$.hidden'),0)=0 ORDER BY rowid DESC LIMIT 1`).get(id);
    const turn = leaf ? String(leaf.id) : null;
    if (revise) {
      const saved = db.prepare(`INSERT INTO chat_requirement_updates
        SELECT ?, ?, json_set(?, '$.revision', coalesce(max(json_extract(item,'$.revision')),1)+1)
        FROM chat_requirement_updates WHERE requirement=? RETURNING item`).get(item.id, turn, JSON.stringify(item), item.id);
      return JSON.parse(String(saved!.item)) as Requirement;
    }
    db.prepare('INSERT INTO chat_requirement_updates VALUES(?,?,?)').run(item.id, turn, JSON.stringify(item));
    return item;
  }
  function tool(id: string): ToolDefinition {
    return { name: 'ledger_update', label: '更新需求',
      description: 'Update by id or submit updates together. Use open, in_progress, done (with evidence) or blocked (with reason). pending=open, completed=done. Self-reports do not verify work. Stop when only unchanged blockers remain.',
      parameters: Type.Object({ id:Type.Optional(agentUpdate.id), status:Type.Optional(agentUpdate.status),
        evidence:agentUpdate.evidence, updates:Type.Optional(Type.Array(Type.Object(agentUpdate),{minItems:1,maxItems:50})) }),
      async execute(_call, args) {
      const input = args as Record<string, unknown>;
      const batch = input.updates ?? [input];
      if (!Array.isArray(batch) || !batch.length || batch.length > 50 || (input.updates && ('id' in input || 'status' in input))) {
        throw new Error('请提交单项或 1–50 条 updates。');
      }
      db.exec('SAVEPOINT ledger_batch');
      try {
        const rows = new Map(list(id).map(item => [item.id,item]));
        const changes = batch.map(patch => {
          if (!patch || typeof patch.id !== 'string' || !patch.status || 'text' in patch) throw new Error('每项都需要 id 和 status。');
          const item = rows.get(patch.id);
          if(item?.action && ['completed','done'].includes(patch.status) && item.status!=='done'){
            throw new LedgerUpdateError('REQUIREMENT_EVIDENCE_REQUIRED','执行任务需要对应操作的宿主回执，不能用口头确认结案。');
          }
          rows.delete(patch.id); // Duplicate IDs would make the result order-dependent.
          return prepare(item, patch, false);
        });
        for (const change of changes) if (change.changed) saveUpdate(id,change.item,change.revise);
        db.exec('RELEASE ledger_batch');
        const text = changes.map(({item}) => item.id + ': ' + item.status).join('\n');
        return {content:[{type:'text',text}], details:{changed:changes.some(change=>change.changed)}};
      } catch (error) {
        db.exec('ROLLBACK TO ledger_batch; RELEASE ledger_batch');
        throw error;
      }
    } };
  }
  function readTool(id: string): ToolDefinition {
    return { name: 'ledger_read', label: '查看需求原文', description: 'List open requirement IDs in pages, or read exact wording, original quote, evidence and task receipts by visible ID. Follow next until null.',
      parameters: Type.Object({ id: Type.Optional(Type.String()), offset: Type.Optional(Type.Integer({ minimum: 0 })) }),
      annotations: { readOnlyHint: true }, async execute(_call, args) {
        const p = args as { id?: string; offset?: number };
        const offset = Math.max(0, p.offset ?? 0);
        const items = list(id);
        let result;
        if (p.id) {
          const item = items.find(i => i.id === p.id);
          if (!item) throw new Error('找不到当前分支的需求');
          // Advance text, original quote and proof together. Even a short task can have a long test receipt.
          const end = offset + 1500;
          const links = item.specEvidence ?? [];
          const linkStart = Math.floor(offset / 1500) * 10;
          result = { id: item.id, revision: item.revision, status: item.status, sourceMessageId: item.sourceMessageId,
            text: item.text.slice(offset, end), quote: item.quote.slice(offset, end),
            evidence: item.evidence.slice(offset, end), specEvidence: links.slice(linkStart, linkStart + 10),
            next: end < Math.max(item.text.length, item.quote.length, item.evidence.length) || linkStart + 10 < links.length ? end : null };
        } else {
          const open = openRequirements(items);
          result = { items: open.slice(offset, offset + 10).map(i => ({ id: i.id, status: i.status, preview: i.text.slice(0, 80) })), next: offset + 10 < open.length ? offset + 10 : null };
        }
        return { content: [{ type: 'text', text: JSON.stringify(result) }], details: {} };
      } };
  }
  // A discarded branch cannot contribute blockers to the active conversation.
  const blockedRows = db.prepare(`SELECT v.conversation, v.item FROM (${visibleRequirementRows}
    AND (r.turn IS NULL OR (coalesce(json_extract(t.json,'$.undone'),0)=0 AND json_extract(t.json,'$.withdrawnAt') IS NULL))
    AND (? IS NULL OR r.conversation=?)) v WHERE json_extract(v.item,'$.status')='blocked'`);
  function blockers(id?: string) {
    const result = new Map<string,string[]>();
    for (const row of blockedRows.all(id ?? null,id ?? null)) {
      const item = JSON.parse(String(row.item)) as Requirement;
      const key = String(row.conversation);
      if (!result.has(key)) result.set(key,[]);
      result.get(key)!.push((item.evidence || item.text).slice(0,240));
    }
    return result;
  }
  return { list, add, update, tool, readTool, blockers,
    recordAnswers(id:string,turnId:string,answer:string,previous:Record<string,number>={}) {
      const items=list(id).filter(r=>r.turnId===turnId && r.status!=='dropped-by-user' &&
        r.question && !r.action && !actionRequired(r.text) && !r.specEvidence && r.sourceMessageId===turnId);
      if (!items.length) return previous;
      const prompts=new Map(items.map(r=>[r.question!,r.text]));
      const missing=new Set(missingAnswers(answer,[...prompts.keys()],prompts));
      const answered={...previous};
      db.exec('SAVEPOINT answer_delivery');
      try {
        for (const item of items) {
          if (missing.has(item.question!) || item.status==='blocked') continue;
          answered[item.id]=item.revision??1;
          if(item.status!=='done') saveUpdate(id,{...item,status:'done',evidence:'已定位第 '+item.question+' 问答复，内容待独立核验'});
        }
        db.exec('RELEASE answer_delivery');
        return answered;
      } catch(error) {
        db.exec('ROLLBACK TO answer_delivery; RELEASE answer_delivery');
        throw error;
      }
    },
    recordCoverage(id: string, coverage: ParagraphCoverage) {
      const item = list(id).find(i => i.id === coverage.itemId);
      if (item?.kind !== 'paragraph-coverage') return;
      const status = coverageComplete(coverage) ? 'done' : 'open';
      const evidence = coverageReport(coverage);
      if (item.status !== status || item.evidence !== evidence) saveUpdate(id, { ...item, status, evidence });
    },
    capture(id: string, turn: string, source: string, text: string) {
      const { instruction, inline } = manuscriptParts(text);
      if (requestsCoverage(instruction)) {
        add(id, turn, source, '逐段回传校对正文（核验段号覆盖）', 'paragraph-coverage', instruction);
        // Keep independent deliverables on the normal checklist as well.
        for (const part of splitRequirements(instruction)) {
          if (part !== instruction && !/逐[段句]|校对|段号|段落号|编号|回传正文/u.test(part)) add(id, turn, source, part);
        }
        return;
      }
      const request = inline && /摘要|总结|概括|逐[段句]校对/u.test(instruction) ? instruction : text;
      const questions = numberedQuestions(request);
      if (questions) {
        const prior = list(id).filter(r => r.turnId === turn && r.sourceMessageId === source);
        for (const [index, part] of questions.items.entries()) {
          // Store the complete source once. Every sibling links to the same message.
          if (!prior.some(r => r.question === index+1)) add(id, turn, source, part, undefined, index===0?request:part, index+1, actionRequired(part));
        }
        for(const extra of questions.extras){
          if(!prior.some(row=>row.text===extra))add(id,turn,source,extra,undefined,extra,undefined,actionRequired(extra));
        }
        return;
      }
      for (const part of splitRequirements(request)) if (!isConversational(part)) add(id, turn, source, part);
    },
  };
}
