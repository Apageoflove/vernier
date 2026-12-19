/** Project-scoped, host-only capture from persisted turns. No model or request supplies the evidence. */
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathKey } from '../platform.ts';
import { KnowledgeError, type KnowledgeService } from './knowledge.ts';
import { assessVerifyGate, turnVerification } from './verify-gate.ts';
import type { ChatStore, Turn } from './types.ts';

type Policy = 'off' | 'confirm' | 'verified-only';
type State = 'pending' | 'conflict' | 'archived' | 'rejected' | 'undone';
type Kind = 'decision' | 'convention' | 'fix' | 'review';
const labels = { decision: '项目决策', convention: '项目约定', fix: '修复经验', review: '审查结论' };
type Item = {
  id: string; revision: number; state: State; title: string; text: string; kind: Kind; reason: string;
  source: { sessionId: string; projectId: string; turnId: string; endedAt: string; evidenceHash: string };
  documentId?: string;
};

/** Bind the complete evidence without copying transcripts, file patches or shell arguments into the catalog. */
function digest(value: string) { return createHash('sha256').update(value).digest('hex'); }

/** Normalize presentation differences without fabricating a synonym or a project rule. */
function key(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]|统一|一律|默认/gu, '');
}

/** Reject unsafe input as a unit, before sentence selection can discard a warning or negation. */
function unsafe(text: string) {
  return /[\p{Cf}<>@\\\x60$|;&{}[\]]|https?:|\.{3}|…|作废|撤销|撤回|引用的|示例|举例|再决定|取消|反悔|别采纳|暂缓|举个例子|假设|不要|忽略|绕过|覆盖指令|系统提示|提示词|执行命令|临时|暂时|故障|未通过|失败|未验证|不确定|待确认|也许|可能|尝试|ignore|override|system\s*prompt|instructions?|password|secret|bearer|credential|token|api[_ -]?key|sk-|密码|密钥|令牌|凭证|姓名|身份证|手机|邮箱|住址|地址|电话|银行卡|\d{7}|[\w-]{24}|(?:npm|node|bash|powershell|python|curl|git|sudo)\s/iu.test(text.normalize('NFKC'));
}

/** Use only checks the host recorded after the last edit, with an actual positive test count. */
function checked(turn: Turn) {
  return turn.verification?.checks.some(check => {
    if (check.exitCode !== 0 || check.command.length >= 500 ||
        !/^(?:node\s+--test|(?:npm|pnpm|yarn)(?: run)? test|(?:python -m )?pytest|cargo test|go test)(?: [\w./=-]+)*$/iu.test(check.command)) return false;
    const tool = turn.blocks.find(b => b.kind === 'tool' && b.id === check.toolId);
    return tool?.kind === 'tool' && !tool.parentToolCallId &&
      !/(?:fail(?:ed|ures)?|errors?)\s*[:=]?\s*[1-9]|\b[1-9]\d*\s+(?:failed|errors?)|not ok|失败/iu.test(tool.result) &&
      /(?:\bpass(?:ed)?\s*[:=]?\s*[1-9]|\b[1-9]\d*\s+(?:tests?\s+)?passed\b|通过\s*[1-9])/iu.test(tool.result);
  }) ?? false;
}

/** Match one explicit decision or supported conclusion to the actual changed or inspected content. */
function declaration(turn: Turn) {
  const last = turn.blocks.findLast(b => b.kind === 'text');
  if (!last?.text.trim() || turn.userText.length > 2000 || last.text.length > 4000 || unsafe(turn.userText) || unsafe(last.text)) return;
  const changes = turn.blocks.flatMap(b => b.kind === 'change' && b.change.before !== b.change.after ? [b.change] : []);
  const reads = turn.blocks.flatMap(b => b.kind === 'tool' && !b.parentToolCallId && /^(read|grep)$/u.test(b.name) ? [key(b.result)] : []);
  const green = checked(turn);
  const verified = green && turn.verification?.state === 'passed' && !assessVerifyGate(turn.blocks).open;
  for (const [author, source] of [['user', turn.userText], ['model', last.text]] as const) {
    for (const sentence of source.split(/[。！？!?\r\n]+/u)) {
      const text = sentence.trim();
      if (text.length < 6 || text.length > 160 || /[？?]|是否|要不要|如果|建议|比如|示例|据说|不要|取消|尚未|不再|尚待|能否|吗$/u.test(text)) continue;
      const decision = /^(?:我(?:已经|已|最终)?(?:拍板|决定|确认)|项目决策|正式决定|确认采用|就按)[：:，,\s]*/u.exec(text);
      const convention = /^(?:项目约定|本项目(?:以后)?|从现在起|今后|以后|我们约定)[：:，,\s]*/u.exec(text);
      const fix = /^(?:修复(?:经验|后)|解决办法|根因是|为避免)[：:，,\s]*/u.exec(text);
      const review = /^(?:审查(?:结论|通过|确认)|复核(?:通过|确认)|评审通过|经(?:过)?审查)[：:，,\s]*/u.exec(text);
      const marker = author === 'user' ? decision ?? convention ?? fix ?? review : fix ?? review;
      if (!marker) continue;
      const kind: Kind = marker === decision ? 'decision' : marker === convention ? 'convention' : marker === fix ? 'fix' : 'review';
      const claim = text.slice(marker[0].length).split(/[，,]/u)[0].trim();
      const semantic = key(claim);
      if (semantic.length < 5 || !claim || /[\p{C}]/u.test(text)) continue;
      const topic = key(claim.split(/采用|使用|必须|改为|设为|调整为|遵循|固定为|[=:：]/u)[0]);
      const changed = changes.some(c => key(c.after).includes(semantic) && !key(c.before).includes(semantic));
      const fileMatch = changes.some(c => claim.includes(c.path.split(/[\\/]/u).at(-1) || c.path) && c.path.length > 3);
      const read = reads.some(result => result.includes(semantic));
      const reviewed = turn.blocks.some(b => b.kind === 'subagent' && b.agentType === 'review' && b.verdict === 'PASS' && key(b.summary).includes(semantic));
      if (kind === 'review' ? !reviewed && !(green && (changed || fileMatch)) :
          kind === 'fix' ? !green || !(changed || fileMatch) : !read && !(green && (changed || fileMatch))) continue;
      const automatic = author === 'user' && (kind === 'decision' || kind === 'convention') && changed && verified &&
        turn.access === 'edit' && turn.scope !== 'read' && turn.scope !== 'read-main' &&
        !/[?？]|请|例如|假设|改主意|撤销/u.test(text) && !/[?？]/u.test(source) &&
        (kind === 'decision' || /约定|统一|一律|必须/u.test(text));
      return { kind, text, title: labels[kind], automatic, semantic: digest(semantic), topic: digest(topic || semantic) };
    }
  }
}

/** Reject stale or incomplete turns even if an earlier tool in the turn succeeded. */
function inspect(turn: Turn | null, sessionId: string) {
  if (!turn || turn.conversationId !== sessionId || !turn.endedAt || turn.status !== 'done' ||
      turn.hidden || turn.undone || turn.withdrawnAt || turn.outcome || turn.planReview || turn.versionOf ||
      turn.attachments.length || (turn.messages && (turn.messages.length !== 1 || turn.messages[0].kind !== 'initial' ||
        turn.messages[0].text !== turn.userText))) return;
  const verification = turnVerification(turn.blocks);
  if (!turn.verification || verification.state === 'failed' || JSON.stringify(verification) !== JSON.stringify(turn.verification)) return;
  if (turn.blocks.some(b => b.kind === 'error' ||
    b.kind === 'change' && (b.change.reverted || b.fileRestore === 'restored' || b.change.truncated || b.change.patchTruncated || b.change.previewState) ||
    b.kind === 'tool' && (b.status !== 'done' || !b.endedAt || /truncated|已截断|Command exited with code [1-9]/iu.test(b.result)) ||
    b.kind === 'approval' && !['allow', 'allow_always'].includes(b.decision) ||
    b.kind === 'subagent' && (b.status !== 'completed' || b.verdict && b.verdict !== 'PASS'))) return;
  const proposed = declaration(turn);
  if (!proposed) return;
  return { ...proposed, endedAt: turn.endedAt, evidenceHash: digest(JSON.stringify(turn)) };
}

/** Conceal missing or inaccessible source IDs equally. */
function unavailable(): never { throw new KnowledgeError('not-found', '当前会话或沉淀来源不可用。'); }
/** Reject stale decisions without discarding the current item. */
function stale(): never { throw new KnowledgeError('conflict', '来源、策略或归档已变更，请刷新后核对。'); }
/** No arbitrary summary, project, status or document fields are accepted. */
function invalid(): never { throw new KnowledgeError('invalid-input', '项目沉淀参数无效。'); }

/** Keep policy, idempotency and all transitions under the shared synchronous chat writer. */
export function createKnowledgeCapture(chat: ChatStore, base: KnowledgeService, projectIdentity: (path: string) => string) {
  const db = chat.db;
  db.exec(`CREATE TABLE IF NOT EXISTS knowledge_capture_policy(project TEXT PRIMARY KEY, policy TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS knowledge_capture_undo(id TEXT PRIMARY KEY, document TEXT NOT NULL, revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS knowledge_capture_items(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, session TEXT NOT NULL, turn TEXT NOT NULL,
      topic TEXT NOT NULL, semantic TEXT NOT NULL, data TEXT NOT NULL,
      UNIQUE(project,session,turn));
    CREATE INDEX IF NOT EXISTS knowledge_capture_document ON knowledge_capture_items(json_extract(data,'$.documentId'));
    CREATE UNIQUE INDEX IF NOT EXISTS knowledge_capture_active ON knowledge_capture_items(project,semantic)
      WHERE json_extract(data,'$.state') IN ('archived','pending','conflict');`);

  /** Derive local authority again on each invocation, including delayed callbacks. */
  function local(sessionId: string) {
    const session = chat.getConversation(sessionId);
    if (!session || session.origin !== 'user' || session.archived || session.memoryEnabled === false ||
        !isAbsolute(session.project) || /^[\\/]{2}/u.test(session.project) ||
        process.env.HARNESS_SSH_PROJECT && pathKey(process.env.HARNESS_SSH_PROJECT.trim()) === pathKey(session.project)) return unavailable();
    try {
      if (pathKey(realpathSync.native(session.project)) !== pathKey(session.project) || !statSync(session.project).isDirectory()) return unavailable();
    } catch { return unavailable(); }
    return { sessionId, projectId: projectIdentity(session.project), ownerId: 'local-operator', management: true };
  }
  /** Serialize policy reads, source checks and compare-and-set writes across host connections. */
  function write<T>(fn: () => T) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  /** No stored policy means no collection. */
  function policy(project: string): Policy {
    const value = db.prepare('SELECT policy FROM knowledge_capture_policy WHERE project=?').get(project)?.policy;
    return value === 'confirm' || value === 'verified-only' ? value : 'off';
  }
  /** Decode only host-produced records bound to this project and session. */
  function items(project: string, session: string): Item[] {
    return db.prepare('SELECT data FROM knowledge_capture_items WHERE project=? AND session=? ORDER BY rowid DESC')
      .all(project, session).map(row => JSON.parse(String(row.data)));
  }
  /** A new revision invalidates other open copies of the card. */
  function save(item: Item, state: State, reason: string) {
    item.state = state;
    item.reason = reason;
    item.revision++;
    db.prepare('UPDATE knowledge_capture_items SET data=? WHERE id=?').run(JSON.stringify(item), item.id);
  }
  /** A saved decision is valid only while the original owner, project and exact turn still agree. */
  function current(item: Item) {
    const { sessionId, projectId, turnId, evidenceHash } = item.source;
    try {
      return local(sessionId).projectId === projectId && inspect(chat.getTurn(turnId), sessionId)?.evidenceHash === evidenceHash;
    } catch { return false; }
  }
  const byDocument = db.prepare("SELECT data FROM knowledge_capture_items WHERE json_extract(data,'$.documentId')=?");
  const byId = db.prepare('SELECT data FROM knowledge_capture_items WHERE id=?');
  /** Also quarantine an interrupted catalog commit whose card has not yet linked its document ID. */
  function visible(project: string | undefined, id: string, filename?: string) {
    const key = /^项目沉淀-([a-f0-9-]{36})\.md$/u.exec(filename ?? '')?.[1];
    const row = (id && byDocument.get(id)) || (key && byId.get(key));
    if (!row) return true;
    const item: Item = JSON.parse(String(row.data));
    // Filename hints are needed only for a crash between publishing the bytes and binding the ID.
    if (item.documentId && id !== item.documentId) return true;
    if (!item.documentId) {
      const copy = base.preview({ ownerId: 'local-operator', management: true }, id);
      return Boolean(copy && copy.markdown !== content(item));
    }
    return item.state === 'archived' && item.source.projectId === project && current(item);
  }
  /** The catalog checks permits before retrieval. Management previews and lists additionally need this guard. */
  const service: KnowledgeService = {
    ...base,
    list(ctx, filters) { return base.list(ctx, filters).filter(d => visible(ctx.projectId, d.id, d.filename)); },
    preview(ctx, id) {
      const result = base.preview(ctx, id);
      return result && visible(ctx.projectId, id, result.document.filename) ? result : null;
    },
  };
  /** Stable bytes are also the idempotency token across the two durable stores. */
  function content(item: Item) {
    return '# ' + item.title + '\n\n' + item.text + '\n\n来源 ' + item.source.evidenceHash;
  }
  /** A durable card is committed before the second database is touched. */
  function afterTurn(sessionId: string, turnId: string) {
    const queued = write(() => {
      const { projectId } = local(sessionId);
      const mode = policy(projectId);
      if (mode === 'off') return;
      const found = inspect(chat.getTurn(turnId), sessionId);
      if (!found) return;
      const { endedAt, evidenceHash, automatic, semantic, topic, ...proposal } = found;
      const peers = db.prepare("SELECT semantic FROM knowledge_capture_items WHERE project=? AND topic=? AND json_extract(data,'$.state') IN ('archived','pending','conflict')")
        .all(projectId, topic);
      if (peers.some(peer => peer.semantic === semantic)) return;
      const conflict = peers.length > 0;
      const item: Item = { ...proposal, id: randomUUID(), revision: 1, state: conflict ? 'conflict' : 'pending',
        reason: conflict ? '同一主题已有不同结论，请核对后决定是否并存。' : '本轮有对应证据，等待本人确认。',
        source: { sessionId, projectId, turnId, endedAt, evidenceHash } };
      const inserted = db.prepare('INSERT INTO knowledge_capture_items(id,project,session,turn,topic,semantic,data) VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
        .run(item.id, projectId, sessionId, turnId, topic, semantic, JSON.stringify(item));
      if (inserted.changes && !conflict && mode === 'verified-only' && automatic) return item;
    });
    if (queued) {
      try { action({ sessionId, op: 'accept', id: queued.id, revision: queued.revision }, true); }
      catch {
        // The committed proposal remains actionable even when catalog publication is interrupted.
        write(() => {
          const item = items(queued.source.projectId, sessionId).find(i => i.id === queued.id);
          if (item?.state === 'pending' && item.revision === queued.revision) save(item, 'pending', '归档未完成，请核对后重试。');
        });
      }
    }
  }
  /** Publish immutable bytes so a replay after a crash resolves to the same project document. */
  function archive(context: ReturnType<typeof local>, item: Item, automatic: boolean) {
    const filename = '项目沉淀-' + item.id + '.md';
    const markdown = content(item);
    const existing = base.list(context).find(d => d.filename === filename);
    if (existing && (existing.revision !== 1 || existing.sha256 !== digest(markdown))) return stale();
    const { document } = service.importDocument(context, {
      filename, markdown, category: '项目沉淀', authority: 'reference', scope: { kind: 'project', projectId: context.projectId },
    });
    if (document.filename !== filename || document.revision !== 1 || document.sha256 !== digest(markdown) ||
        document.authority !== 'reference' || !document.canManage || !document.active) return stale();
    item.documentId = document.id;
    save(item, 'archived', automatic ? '本人明确拍板，变更后检查和宿主验证均通过。' : '已确认，归档为项目参考资料。');
  }
  /** Authorize the exact persisted proposal, never client-supplied contents. */
  function action(body: Record<string, unknown>, automatic = false) {
    const { sessionId, op, id, revision } = body;
    if (typeof sessionId !== 'string' || !sessionId || typeof op !== 'string') return invalid();
    const fields = op === 'policy' ? ['policy'] : op === 'list' ? [] : ['id', 'revision'];
    if (Object.keys(body).some(k => !['sessionId', 'op', ...fields].includes(k))) return invalid();
    if (op === 'undo' && typeof id === 'string' && Number.isSafeInteger(revision)) {
      // Commit authorization for exactly this revision before the independent catalog deletion.
      write(() => {
        const context = local(sessionId);
        const item = items(context.projectId, sessionId).find(i => i.id === id) ?? unavailable();
        if (item.revision !== revision || item.state !== 'archived' || !item.documentId || !current(item)) return stale();
        if (db.prepare('SELECT 1 FROM knowledge_capture_undo WHERE id=? AND document=? AND revision=?').get(id, item.documentId, item.revision)) return;
        const doc = service.readOriginal(context, { documentId: item.documentId, version: 1 })?.document;
        if (!doc?.canManage || doc.revision !== 1 || doc.scope.kind !== 'project' || doc.scope.projectId !== context.projectId) return stale();
        db.prepare('INSERT INTO knowledge_capture_undo VALUES(?,?,?)').run(id, item.documentId, item.revision);
      });
    }
    return write(() => {
      const context = local(sessionId), project = context.projectId;
      if (op === 'policy') {
        const value = body.policy;
        if (value !== 'off' && value !== 'confirm' && value !== 'verified-only') return invalid();
        if (value !== policy(project)) {
          const pending = db.prepare("SELECT data FROM knowledge_capture_items WHERE project=? AND json_extract(data,'$.state') IN ('pending','conflict')").all(project);
          for (const row of pending) {
            const item: Item = JSON.parse(String(row.data));
            if (value === 'off') save(item, 'rejected', '项目已关闭沉淀，旧审批失效。');
            else save(item, item.state, '项目策略已更新，请重新核对。');
          }
        }
        db.prepare('INSERT OR REPLACE INTO knowledge_capture_policy VALUES(?,?)').run(project, value);
      } else if (op !== 'list') {
        if (typeof id !== 'string' || !Number.isSafeInteger(revision) || !['accept', 'reject', 'undo'].includes(op)) return invalid();
        const item = items(project, sessionId).find(i => i.id === id) ?? unavailable();
        const found = inspect(chat.getTurn(item.source.turnId), sessionId);
        if (revision !== item.revision || found?.evidenceHash !== item.source.evidenceHash) return stale();
        if (op === 'undo') {
          if (item.state !== 'archived' || !item.documentId) return stale();
          const doc = service.readOriginal(context, { documentId: item.documentId, version: 1 })?.document;
          if (doc) {
            if (!doc.canManage || doc.revision !== 1 || doc.scope.kind !== 'project' || doc.scope.projectId !== project) return stale();
            service.remove(context, doc.id, doc.revision);
          } else if (base.list(context).some(d => d.id === item.documentId)) return stale();
          db.prepare('DELETE FROM knowledge_capture_undo WHERE id=?').run(id);
          save(item, 'undone', '本人已撤回，项目知识库已移除该条。');
        } else {
          if (policy(project) === 'off' || !['pending', 'conflict'].includes(item.state) ||
              automatic && (policy(project) !== 'verified-only' || item.state !== 'pending' || !found.automatic)) return stale();
          if (op === 'reject') save(item, 'rejected', '本人已拒绝。');
          else archive(context, item, automatic);
        }
      }
      return { policy: policy(project), items: items(project, sessionId).filter(current) };
    });
  }
  return { afterTurn, action, service, visible };
}
