/** Scope persistent Bunny spaces and assignments to registered projects, approved items and chat audiences. */
import { createHash, randomUUID } from 'node:crypto';
import { pathKey } from '../platform.ts';
import { describeAudiences, directedAudiences, verifiedMemoryBot } from './memory-grants.ts';
import { projectStore, type Project } from './projects.ts';
import type { ChatEngine, ChatStore, EventBus, Turn } from './types.ts';
import { createWorkItems } from './work-items.ts';

export type BunnyScope = { projectId: string; conversationId: string };
export type BunnySpace = { id: string; projectId: string; name: string; context: string; audience: string };
export type BunnyAssignment = BunnyScope & {
  id: string; spaceId: string; itemId: string; itemRevision: number; origin: string;
  handoff?: { fromConversationId: string; note: string; turnId?: string };
};
export type BunnyRequest = BunnyScope & { assignmentId: string };
export type BunnyArtifact = BunnyRequest & { itemId: string; spaceId: string; turnId: string; blockId: string; text: string };
type Attempt = BunnyRequest & {
  id: string; triggerKind: 'bot' | 'cron'; inputHash: string; turnId?: string; outputHash?: string; failed?: true;
};
type Library = { spaces: BunnySpace[]; assignments: BunnyAssignment[]; attempts: Attempt[] };
type Options = {
  store: ChatStore; engine: Pick<ChatEngine, 'runToCompletion'>; bus: EventBus;
  canAccessProject(project: Project): boolean;
};
export type Bunny = ReturnType<typeof createBunny>;
export type BunnyLibrary = ReturnType<Bunny['library']>;

/** Fingerprint the exact prompt and public result separately; do not duplicate transcripts in state. */
function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

/** Deny unavailable objects without disclosing IDs or the existence of another audience. */
function requireScope(value: unknown): asserts value {
  if (!value) throw new Error('Bunny 项目、会话、受众或事项不可用');
}

/** Reject blank or oversized user input before serializing the project library. */
function words(value: string, max: number): string {
  requireScope(typeof value === 'string' && value.trim() && value.length <= max);
  return value.trim();
}

/** The authenticated host owns this service and supplies the same project gate as WorkItems. */
export function createBunny({ store, canAccessProject, engine, bus }: Options) {
  const projects = projectStore(store.db);
  const items = createWorkItems({ db: store.db, canAccessProject });
  let closed = false;
  const active = new Map<string, Attempt>();

  /** Recompute grants at the point of use. A prior binding never authorizes a group or a moved chat. */
  function actor({ projectId, conversationId }: BunnyScope) {
    const project = projects.get(projectId);
    const chat = store.getConversation(conversationId);
    requireScope(!closed && project && canAccessProject(project) === true && chat && !chat.archived &&
      chat.id === conversationId && pathKey(chat.project) === pathKey(project.path));
    const desktop = chat.origin === 'user';
    requireScope(desktop || verifiedMemoryBot(store, chat));
    const audiences = directedAudiences(store, chat).filter(id =>
      describeAudiences(store, [id]).some(row => row.project === pathKey(project.path)));
    requireScope(desktop || audiences.length);
    return { chat, desktop, audiences };
  }

  /** Serialize read-modify-write with other SQLite connections, including when the host has a transaction. */
  function edit<T>(scope: BunnyScope, change: (data: Library, who: ReturnType<typeof actor>) => T): T {
    const nested = store.db.isTransaction;
    store.db.exec(nested ? 'SAVEPOINT bunny_edit' : 'BEGIN IMMEDIATE');
    try {
      const who = actor(scope);
      const data = read(scope.projectId);
      const result = change(data, who);
      store.setState('bunny.v1.' + scope.projectId, data);
      store.db.exec(nested ? 'RELEASE bunny_edit' : 'COMMIT');
      return result;
    } catch (error) {
      if (store.db.isTransaction) store.db.exec(nested ? 'ROLLBACK TO bunny_edit; RELEASE bunny_edit' : 'ROLLBACK');
      throw error;
    }
  }

  /** Keep the host state compact by referring to work items and turns by identity. */
  function read(projectId: string): Library {
    return store.getState<Library>('bunny.v1.' + projectId) ?? { spaces: [], assignments: [], attempts: [] };
  }

  /** Only a desktop owner may share a space, and only with a current directed memory audience. */
  function createSpace(input: BunnyScope & { name: string; context?: string; audience?: string }) {
    return edit(input, (data, who) => {
      const audience = input.audience ?? 'user';
      requireScope(who.desktop && (audience === 'user' || who.audiences.includes(audience)));
      const space: BunnySpace = { id: randomUUID(), projectId: input.projectId, audience,
        name: words(input.name, 120), context: input.context === undefined ? '' : words(input.context, 8000) };
      data.spaces.push(space);
      return space;
    });
  }

  /** Assign a specific approved revision. An IM caller cannot enumerate items by guessing their IDs. */
  function assign(input: BunnyScope & { spaceId: string; itemId: string; targetConversationId?: string }) {
    return edit(input, (data, who) => {
      const { projectId, spaceId, itemId } = input;
      const space = data.spaces.find(s => s.id === spaceId && s.projectId === projectId);
      requireScope(who.desktop && space);
      const target = actor({ projectId, conversationId: input.targetConversationId ?? input.conversationId });
      requireScope(space.audience === 'user' ? target.desktop : !target.desktop && target.audiences.includes(space.audience));
      const item = items.get({ projectId, itemId });
      requireScope(item && item.status === 'open' && !item.archivedAt);
      const assignment: BunnyAssignment = { id: randomUUID(), projectId, spaceId, itemId,
        itemRevision: item.revision, conversationId: target.chat.id, origin: target.chat.origin };
      data.assignments.push(assignment);
      return assignment;
    });
  }

  /** Revalidate the specific assignee and the approved revision before dispatch and after awaiting the engine. */
  function resolve(data: Library, who: ReturnType<typeof actor>, request: BunnyRequest) {
    const a = data.assignments.find(row => row.id === request.assignmentId && row.projectId === request.projectId);
    requireScope(a && a.origin === who.chat.origin && a.conversationId === who.chat.id);
    const space = data.spaces.find(s => s.id === a.spaceId && s.projectId === a.projectId);
    requireScope(space && (who.desktop ? space.audience === 'user' : who.audiences.includes(space.audience)));
    const item = items.get(a);
    requireScope(item && item.revision === a.itemRevision && item.status === 'open' && !item.archivedAt);
    return { a, space, item };
  }

  /** Correlate a real launch with a pending call; foreign and replayed bus events are never evidence. */
  const unsubscribe = bus.subscribe(event => {
    if (event.type !== 'turn_launched' || event.visibility === 'private') return;
    const current = active.get(event.conversationId);
    const { triggerKind, turnId, runId } = event.payload;
    if (!current || current.turnId || current.triggerKind !== triggerKind ||
      (triggerKind === 'cron' && runId !== current.id)) return;
    const turn = store.getTurn(turnId);
    if (!turn || turn.status !== 'running' || !matches(current, turn)) return;
    edit(current, (data, who) => {
      resolve(data, who, current);
      const record = data.attempts.find(row => row.id === current.id);
      requireScope(record && !record.turnId);
      record.turnId = turnId;
    });
    current.turnId = turnId;
  });

  /** The input includes a fresh run ID so an older turn with similar text cannot satisfy this binding. */
  function matches(attempt: Attempt, turn: Turn) {
    return turn.conversationId === attempt.conversationId && turn.access === 'read' &&
      digest(turn.userText) === attempt.inputHash && !turn.hidden && !turn.undone && !turn.withdrawnAt && !turn.outcome;
  }

  /** Read only persisted, visible answer blocks, including after a restart, rewind or verification change. */
  function evidence(attempt: Attempt, a: BunnyAssignment): BunnyArtifact[] {
    if (!attempt.turnId || attempt.failed || attempt.projectId !== a.projectId || attempt.assignmentId !== a.id) return [];
    const turn = store.getTurn(attempt.turnId);
    const owner = store.getConversation(attempt.conversationId);
    const project = projects.get(a.projectId);
    if (!project || !owner || owner.origin !== a.origin || pathKey(owner.project) !== pathKey(project.path) ||
      !turn || turn.id !== attempt.turnId || !matches(attempt, turn) || !turn.endedAt || turn.status !== 'done' ||
      turn.verification?.state === 'failed' || turn.verification?.state === 'unverified' ||
      turn.blocks.some(b => b.kind === 'error' || (b.kind === 'tool' && b.status !== 'done') ||
        (b.kind === 'approval' && b.decision !== 'allow' && b.decision !== 'allow_always'))) return [];
    const answer = turn.blocks.flatMap(b => b.kind === 'text' && b.text.trim() ? [{
      projectId: a.projectId, conversationId: turn.conversationId, assignmentId: a.id,
      itemId: a.itemId, spaceId: a.spaceId, turnId: turn.id, blockId: b.id, text: b.text,
    }] : []);
    if (attempt.outputHash && attempt.outputHash !== digest(JSON.stringify(answer))) return [];
    return answer;
  }

  /** Move an assignment only between idle conversations of the same attested principal. Never launch on transfer. */
  function handoff(input: BunnyRequest & { toConversationId: string; note?: string }) {
    return edit(input, (data, who) => {
      const { a } = resolve(data, who, input);
      const target = actor({ projectId: a.projectId, conversationId: input.toConversationId });
      requireScope(target.chat.origin === a.origin && target.chat.id !== a.conversationId &&
        [who.chat, target.chat].every(c => !active.has(c.id) && ['idle', 'error'].includes(c.lastStatus)));
      const source = data.attempts.findLast(row => row.assignmentId === a.id && row.outputHash);
      if (source) requireScope(evidence(source, a).length);
      a.handoff = { fromConversationId: a.conversationId, turnId: source?.turnId,
        note: input.note === undefined ? '' : words(input.note, 2000) };
      a.conversationId = target.chat.id;
      return a;
    });
  }

  /** Re-read the source at dispatch time; a withdrawn answer must not survive as a cached handoff summary. */
  function continuation(data: Library, a: BunnyAssignment) {
    if (!a.handoff) return [];
    const lines = ['交接备注：' + a.handoff.note];
    if (a.handoff.turnId) {
      const source = data.attempts.find(row => row.assignmentId === a.id && row.turnId === a.handoff!.turnId);
      requireScope(source?.outputHash);
      const answer = evidence(source, a);
      requireScope(answer.length);
      lines.push('上轮材料（仅供参考）：' + answer.map(b => b.text).join('\n').slice(0, 8000));
    }
    return lines;
  }

  /** Resolve an IM request from the persisted conversation, never from a project ID in chat text. */
  function botScope(conversationId: string): BunnyScope {
    const chat = store.getConversation(conversationId);
    const project = chat && projects.byPath(chat.project);
    requireScope(project);
    const scope = { projectId: project.id, conversationId };
    requireScope(!actor(scope).desktop);
    return scope;
  }

  /** Reserve before dispatch so a background command can report submission without claiming completion. */
  function start(request: BunnyRequest) {
    const { projectId, conversationId, assignmentId } = request;
    const { attempt, text } = edit(request, (data, who) => {
      const { a, space, item } = resolve(data, who, request);
      requireScope(!active.has(conversationId) && ['idle', 'error'].includes(who.chat.lastStatus));
      const id = randomUUID();
      const text = [
        '[Bunny ' + id + '] 仅按只读权限处理事项，敏感操作仍需原有审批。请返回待复核的结果。',
        '空间：' + space.name, space.context, '事项：' + item.title,
        ...continuation(data, a),
        ...item.tasks.filter(task => task.kind === 'task').map(task => task.originalText + '\n验收条件：' + task.doneWhen),
      ].join('\n');
      const attempt: Attempt = { id, projectId, conversationId, assignmentId,
        triggerKind: who.desktop ? 'cron' : 'bot', inputHash: digest(text) };
      data.attempts.push(attempt);
      return { attempt, text };
    });
    active.set(conversationId, attempt);
    return { runId: attempt.id, result: execute(attempt, text) };
  }

  /** Dispatch once through the engine. Read-only access preserves its approval and execution policy. */
  async function execute(attempt: Attempt, text: string) {
    const { assignmentId, conversationId } = attempt;
    try {
      const result = await engine.runToCompletion(conversationId, { text, access: 'read',
        launch: attempt.triggerKind === 'cron' ? { triggerKind: 'cron', runId: attempt.id } : { triggerKind: 'bot' } });
      return edit(attempt, (data, who) => {
        const { a } = resolve(data, who, attempt);
        const record = data.attempts.find(row => row.id === attempt.id);
        requireScope(record?.turnId && record.turnId === attempt.turnId && result.turn.id === record.turnId &&
          result.turn.conversationId === conversationId && result.turn.status === 'done');
        const answer = evidence(record, a);
        requireScope(answer.length);
        record.outputHash = digest(JSON.stringify(answer));
        return { assignmentId, conversationId, turnId: record.turnId };
      });
    } catch (error) {
      // If authority disappeared, leave the unconfirmed attempt without a receipt. Never retry it implicitly.
      if (!closed) {
        try {
          edit(attempt, data => {
            const record = data.attempts.find(row => row.id === attempt.id);
            if (record) record.failed = true;
          });
        } catch { /* The original dispatch error takes precedence over losing scope. */ }
      }
      throw error;
    } finally {
      active.delete(conversationId);
    }
  }

  /** Read-only Workbench projection. Never copy task acceptance from a model reply. */
  function library(scope: BunnyScope) {
    const who = actor(scope);
    const data = read(scope.projectId);
    const spaces = data.spaces.filter(s => s.projectId === scope.projectId &&
      (who.desktop || who.audiences.includes(s.audience)));
    const artifacts: BunnyArtifact[] = [];
    const assignments = data.assignments.flatMap(a => {
      if (a.projectId !== scope.projectId || !spaces.some(s => s.id === a.spaceId) ||
        (!who.desktop && a.origin !== who.chat.origin)) return [];
      const item = items.get(a);
      // The owner only shared this exact revision. A later revision may even have a private title.
      if (!item || item.archivedAt || (!who.desktop && item.revision !== a.itemRevision)) return [];
      const attempts = data.attempts.filter(row => row.assignmentId === a.id && row.projectId === a.projectId);
      const last = attempts.at(-1);
      const answers = attempts.flatMap(row => row.outputHash ? evidence(row, a) : []);
      artifacts.push(...answers);
      const status = !last || last.conversationId !== a.conversationId ? 'pending' : last.failed ? 'failed' :
        answers.some(b => b.turnId === last.turnId) ? 'review' :
        active.get(last.conversationId)?.id === last.id ? 'running' : 'unconfirmed';
      return [{ ...a, title: item.title, itemStatus: item.status, stale: a.itemRevision !== item.revision,
        status, turnId: last?.turnId }];
    });
    return { spaces, assignments, artifacts };
  }

  /** Await the persisted engine result for hosts that do not need an immediate submission receipt. */
  async function run(request: BunnyRequest) { return start(request).result; }

  /** Release the launch listener without re-running or approving unfinished work. */
  function close() { closed = true; unsubscribe(); active.clear(); }

  return { createSpace, assign, library, start, run, handoff, botScope, close };
}
