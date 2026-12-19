import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export type ResearchScope = { projectId: string; sessionId: string; runId: string };
export type ResearchComparison = { input: string; budget: string; acceptance: string };
export type ResearchCandidate = {
  id: string; title: string; rationale: string; conditions: string; tradeoff: string;
  evidence: { kind: 'official' | 'experiment' | 'community'; source: string; observedAt: string; finding: string }[];
};
export type ResearchTrial = {
  status: 'passed' | 'failed' | 'blocked'; isolation: 'worktree' | 'synthetic';
  version: string; steps: string; result: string; gaps: string; evidence: string[];
};
export type ResearchPlanInput = {
  recommendation: string; rationale: string; scope: string; acceptance: string; resources: string; rollback: string; markdown: string; writePaths?: string[];
};
export type ResearchDecision = 'approve' | 'reject' | 'revise';
export type ResearchPlan = {
  version: number; filename: 'plan.md'; digest: string; markdown: string;
  /** Candidate id this plan recommends, kept so the page can match a trial to the approved version. */
  recommendation: string;
  decision?: { action: ResearchDecision; operatorId: string; at: string };
  previousExecution?: ResearchTaskState[];
  writePaths?: string[];
};
export type ResearchTask = {
  id: string; role: string; mode: 'read' | 'write' | 'verify'; dependsOn: string[]; tools: string[]; goal: string; acceptance: string;
  /** Project-relative files this task may change. Omitted means the whole approved plan scope, which serializes with every other write. */
  writePaths?: string[];
};
export type ResearchHandoff = { artifacts: string[]; conclusion: string; evidence: string[]; gaps: string[] };
export type ResearchReceipt = { status: 'passed' | 'failed' | 'cancelled'; handoff: ResearchHandoff };
export type ResearchTaskState = {
  task: ResearchTask; status: 'waiting' | 'running' | 'uncertain' | ResearchReceipt['status']; executionId?: string; receipt?: ResearchReceipt;
  /** Plan version and write domain this execution was authorized against; receipts stay bound to it. */
  bound?: { digest: string; writePaths?: string[] };
  /** Written by the host that authorized the dispatch, so the owner shown later is the one that really ran. */
  roleSource?: string;
};
export type ResearchWorkflow = {
  scope: ResearchScope; question: string; comparison: ResearchComparison;
  candidates: ResearchCandidate[]; trials: Record<string, ResearchTrial>; plans: ResearchPlan[]; tasks: ResearchTaskState[];
  status: 'research' | 'awaiting_approval' | 'approved' | 'rejected' | 'executing' | 'blocked' | 'completed' | 'cancelled'; updatedAt: string;
};
export type ResearchClaim = {
  scope: ResearchScope; digest: string; plan: string; task: ResearchTask;
  executionId: string; dependencies: Record<string, ResearchHandoff>; writePaths?: readonly string[];
  /** Write domain of this task alone, used to reject a file another active writer also claims. */
  taskWritePaths?: readonly string[];
};

export class ResearchWorkflowError extends Error {
  readonly status: 400 | 403 | 404 | 409;

  constructor(status: ResearchWorkflowError['status'], message: string) {
    super(message);
    this.status = status;
  }
}

function check(condition: unknown, message: string, status: ResearchWorkflowError['status'] = 400): asserts condition {
  if (!condition) throw new ResearchWorkflowError(status, message);
}

function text(value: unknown, label: string, max = 8_000): asserts value is string {
  check(typeof value === 'string' && value.trim().length > 0 && Buffer.byteLength(value) <= max
    && Buffer.from(value).toString('utf8') === value && !value.includes('\0'), `${label}无效`);
}

function key(value: unknown): asserts value is string {
  check(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(value), '标识无效');
}

function fields(value: unknown, names: string[]): void {
  check(value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.length && names.every(name => Object.hasOwn(value, name)), '调研请求字段无效');
}

function strings(values: unknown, label: string, min = 0): asserts values is string[] {
  check(Array.isArray(values) && values.length >= min && values.length <= 32, `${label}无效`);
  for (const value of values) text(value, label, 2_000);
}

function scopeFields({ projectId, sessionId, runId }: ResearchScope): [string, string, string] {
  text(projectId, '项目标识', 2_000);
  text(sessionId, '会话标识', 512);
  text(runId, '运行标识', 512);
  return [projectId, sessionId, runId];
}

function validateCandidates(candidates: ResearchCandidate[]): void {
  check(Array.isArray(candidates) && candidates.length >= 2 && candidates.length <= 12, '需要提交 2 至 12 个候选');
  const ids = new Set<string>();
  for (const candidate of candidates) {
    fields(candidate, ['id', 'title', 'rationale', 'conditions', 'tradeoff', 'evidence']);
    key(candidate.id);
    check(!ids.has(candidate.id), '候选 ID 重复');
    ids.add(candidate.id);
    for (const value of [candidate.title, candidate.rationale, candidate.conditions, candidate.tradeoff]) text(value, '候选说明', 2_000);
    check(Array.isArray(candidate.evidence) && candidate.evidence.length > 0 && candidate.evidence.length <= 12, '候选需要证据');
    for (const item of candidate.evidence) {
      fields(item, ['kind', 'source', 'observedAt', 'finding']);
      check(['official', 'experiment', 'community'].includes(item.kind), '证据类型无效');
      text(item.source, '证据来源', 2_000);
      text(item.observedAt, '证据日期', 64);
      check(Number.isFinite(Date.parse(item.observedAt)), '证据日期无效');
      text(item.finding, '证据结论', 2_000);
    }
  }
}

function currentPlan(workflow: ResearchWorkflow, digest?: string): ResearchPlan {
  const plan = workflow.plans.at(-1);
  check(plan && (digest === undefined || plan.digest === digest), '方案版本已变更，请重新读取 plan.md', 409);
  return plan;
}

function markdown(workflow: ResearchWorkflow, input: ResearchPlanInput, version: number): string {
  const { scope, candidates, trials, comparison } = workflow;
  const alternatives = candidates.map(candidate => {
    const trial = trials[candidate.id]!;
    return [`### ${candidate.title} (${candidate.id})`, candidate.rationale, `- 适用条件：${candidate.conditions}`,
      `- 主要代价：${candidate.tradeoff}`, ...candidate.evidence.map(item => `- ${item.kind} | ${item.observedAt} | ${item.source} | ${item.finding}`),
      `- 试跑：${trial.status} | ${trial.version} | ${trial.isolation}`, `- 步骤：${trial.steps}`,
      `- 结果：${trial.result}`, `- 未覆盖：${trial.gaps}`, ...trial.evidence.map(item => `- 试跑证据：${item}`)].join('\n');
  });
  return ['# 实施方案', `版本 ${version} · ${JSON.stringify(scope)}`, '## 疑点', workflow.question,
    '## 共同试跑条件', `- 输入：${comparison.input}\n- 预算：${comparison.budget}\n- 验收：${comparison.acceptance}`,
    '## 候选与证据', ...alternatives, '## 推荐', `${input.recommendation} · ${input.rationale}`,
    '## 实施范围', input.scope, ...(input.writePaths ? ['## 允许修改的文件', ...input.writePaths.map(path => '- ' + path)] : []), '## 验收', input.acceptance, '## 资源', input.resources, '## 回退', input.rollback,
    '## 实施说明', input.markdown].join('\n\n');
}

function paths(value: unknown, label: string): void {
  strings(value, label, 1);
  for (const path of value as string[]) check(path.split('/').every(part => part.length > 0 && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'
    && !/[\\:*?"<>|\s]$|[\\:*?"<>|\x00-\x1f]/.test(part) && !part.endsWith('.')), '请填写明确的项目相对文件路径');
}

/** Whether one project-relative path is covered by a declared write domain (exact file or directory prefix). */
function covers(domain: readonly string[], path: string): boolean {
  return domain.some(entry => path === entry || path.startsWith(entry + '/'));
}

/**
 * Two tasks may write at the same time only when both declare an explicit domain and those domains do not
 * intersect. An undeclared domain is the whole plan scope, so it conflicts with every other writer.
 */
function domainsDisjoint(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a || !b) return false;
  return a.every(entry => !covers(b, entry)) && b.every(entry => !covers(a, entry));
}

const hasUnsettledExecution = (entry: ResearchTaskState) => entry.status === 'running' || entry.status === 'uncertain';

function readyTasks(workflow: ResearchWorkflow): ResearchTaskState[] {
  if (!['approved', 'executing'].includes(workflow.status)) return [];
  const activeWriters = workflow.tasks.filter(entry => entry.task.mode === 'write' && hasUnsettledExecution(entry));
  const passed = new Set(workflow.tasks.filter(entry => entry.status === 'passed').map(entry => entry.task.id));
  return workflow.tasks.filter(({ task, status }) => status === 'waiting'
    && task.dependsOn.every(id => passed.has(id))
    && (task.mode !== 'write' || activeWriters.every(other => domainsDisjoint(task.writePaths, other.task.writePaths))));
}

function validateGraph(tasks: ResearchTask[]): void {
  check(Array.isArray(tasks) && tasks.length >= 2 && tasks.length <= 48, '任务图需要 2 至 48 个任务');
  const byId = new Map<string, ResearchTask>();
  for (const task of tasks) {
    fields(task, ['id', 'role', 'mode', 'dependsOn', 'tools', 'goal', 'acceptance', ...(task?.writePaths === undefined ? [] : ['writePaths'])]);
    key(task.id);
    key(task.role);
    check(!byId.has(task.id) && task.role.toLowerCase() !== 'orchestrator', '任务 ID 重复或角色不是叶子');
    check(['write', 'read', 'verify'].includes(task.mode), '任务模式无效');
    strings(task.dependsOn, '依赖');
    strings(task.tools, '工具');
    check(new Set(task.dependsOn).size === task.dependsOn.length && new Set(task.tools).size === task.tools.length, '任务依赖或工具重复');
    check(task.tools.every(tool => !/^(agent|research(?:_|-))/i.test(tool.trim())), '任务工具不能嵌套委派或修改工作流');
    text(task.goal, '任务目标');
    text(task.acceptance, '任务验收');
    if (task.writePaths !== undefined) {
      check(task.mode === 'write', '只有写任务可以声明可写文件');
      paths(task.writePaths, '任务可写文件');
    }
    byId.set(task.id, task);
  }
  const ancestors = new Map<string, Set<string>>();
  const visiting = new Set<string>();
  function visit(taskId: string): Set<string> {
    const known = ancestors.get(taskId);
    if (known) return known;
    const task = byId.get(taskId);
    check(task && !visiting.has(taskId), '任务依赖缺失或成环');
    visiting.add(taskId);
    const dependencies = new Set<string>();
    for (const dependency of task.dependsOn) {
      dependencies.add(dependency);
      for (const ancestor of visit(dependency)) dependencies.add(ancestor);
    }
    visiting.delete(taskId);
    ancestors.set(taskId, dependencies);
    return dependencies;
  }
  for (const task of tasks) visit(task.id);
  const writers = tasks.filter(task => task.mode === 'write');
  check(writers.length > 0 && writers.every(writer => tasks.some(task => task.mode === 'verify'
    && task.role.toLowerCase() !== writer.role.toLowerCase() && ancestors.get(task.id)!.has(writer.id))),
  '每个写任务都需要依赖其结果的独立验收任务');
}

function validateReceipt(receipt: ResearchReceipt): void {
  fields(receipt, ['status', 'handoff']);
  check(['passed', 'failed', 'cancelled'].includes(receipt.status), '回执状态无效');
  const { handoff } = receipt;
  fields(handoff, ['artifacts', 'conclusion', 'evidence', 'gaps']);
  text(handoff.conclusion, '交接结论');
  strings(handoff.artifacts, '产物');
  strings(handoff.evidence, '交接证据', receipt.status === 'passed' ? 1 : 0);
  strings(handoff.gaps, '未解决项');
}

/** One acceptance item as the product shows it: bound version, owner, receipt and what is still open. */
export type ResearchAcceptanceItem = {
  taskId: string; goal: string; acceptance: string; mode: ResearchTask['mode']; role: string;
  /** Where the role comes from; the host fills it in, the store never guesses. */
  roleSource: string; tools: string[];
  status: ResearchTaskState['status'];
  /** `delivered` is what a recorded receipt reports, `verified` is what the host confirmed; an unknown receipt is neither. */
  delivered: 'none' | 'reported'; verified: 'none' | 'passed' | 'failed' | 'cancelled' | 'unconfirmed';
  /** Operator confirmation still required before this item can count as delivered; empty once nothing is outstanding. */
  awaitingApproval: string[];
  executionId: string | null;
  /** Plan version and digest this execution was authorized against. */
  bound: { version: number; digest: string; writePaths: string[] | null } | null;
  writeDomain: string[] | null;
  receipt: { status: ResearchReceipt['status']; artifacts: string[]; conclusion: string; evidence: string[]; gaps: string[] } | null;
  dependsOn: { taskId: string; status: ResearchTaskState['status']; verified: ResearchAcceptanceItem['verified'] }[];
  /** The one thing an operator or the host must do next for this item; null once it passed. */
  next: string | null;
};

export type ResearchAcceptance = {
  runId: string; status: ResearchWorkflow['status']; question: string; updatedAt: string;
  comparison: ResearchComparison;
  /** Candidates with the trial that was actually recorded for each; a recommendation without a passed trial cannot be approved. */
  candidates: { id: string; title: string; rationale: string; tradeoff: string; recommended: boolean;
    evidence: ResearchCandidate['evidence']; trial: ResearchTrial | null }[];
  plan: { version: number; filename: 'plan.md'; digest: string; recommendation: string; decision: ResearchPlan['decision']; writePaths: string[] | null } | null;
  /** Superseded executions of earlier plan versions: their receipts are kept but never reused as current evidence. */
  superseded: { planVersion: number; taskId: string; status: ResearchTaskState['status']; verified: ResearchAcceptanceItem['verified'] }[];
  /** `pending` counts tasks that have not started yet, `unconfirmed` unknown receipts, `active` executions still awaiting a host receipt. */
  counts: { total: number; passed: number; failed: number; cancelled: number; pending: number; unconfirmed: number; active: number };
  items: ResearchAcceptanceItem[];
  /** First item the approved plan makes runnable, else the active item awaiting a receipt, else the first item that has not passed. */
  nextItemId: string | null;
  /** Operator moves available from the normal product route right now: approve | revise | reject | dispatch | cancel. */
  operatorActions: string[];
};

/**
 * Read-only projection of a persisted workflow. The host supplies role provenance so the page never invents
 * an owner; every other field comes from the durable state the receipts were written to.
 */
export function projectAcceptance(workflow: ResearchWorkflow, roleSource: (role: string) => string = () => '未登记'): ResearchAcceptance {
  const plan = workflow.plans.at(-1);
  const ready = readyTasks(workflow);
  const verifiedOf = (entry: ResearchTaskState): ResearchAcceptanceItem['verified'] => entry.status === 'passed' ? 'passed'
    : entry.status === 'failed' ? 'failed' : entry.status === 'cancelled' ? 'cancelled' : entry.status === 'uncertain' ? 'unconfirmed' : 'none';
  const items = workflow.tasks.map((entry): ResearchAcceptanceItem => {
    const { task, receipt } = entry;
    const dependencies = task.dependsOn.map(id => {
      const dependency = workflow.tasks.find(other => other.task.id === id);
      return { taskId: id, status: dependency?.status ?? 'waiting', verified: dependency ? verifiedOf(dependency) : 'none' };
    });
    const blockedBy = dependencies.filter(dependency => dependency.verified !== 'passed').map(dependency => dependency.taskId);
    const open = receipt?.handoff.gaps.length ? `未解决项：${receipt.handoff.gaps.join('；')}` : '';
    const next = entry.status === 'passed' ? null
      : entry.status === 'running' ? `等待宿主回执：${task.acceptance}`
      : entry.status === 'waiting' ? (blockedBy.length ? `等待依赖通过：${blockedBy.join('、')}`
          : ready.includes(entry) ? `可派发：${task.acceptance}`
          : workflow.status === 'blocked' ? '等待处理当前阻塞事项' : '等待其他写任务的写范围释放')
      : entry.status === 'uncertain' ? `回执待核实：${task.acceptance}`
      : `验收未通过${open ? `（${open}）` : ''}：${task.acceptance}`;
    const awaitingApproval: string[] = [];
    if (!entry.bound) awaitingApproval.push('尚未授权派发');
    else if (plan && entry.bound.digest !== plan.digest) awaitingApproval.push(`授权绑定的方案已被 ${plan.version} 版取代`);
    if (entry.status === 'running') awaitingApproval.push('等待宿主回执');
    // An unknown receipt is reconciled first; replay stays an operator decision after the lookup, never an automatic step.
    if (entry.status === 'uncertain') awaitingApproval.push('等待对账核实回执，再由操作者决定是否重放');
    if (entry.status === 'failed' && receipt?.handoff.gaps.length) awaitingApproval.push('等待操作者决定如何处理未解决项');
    return {
      taskId: task.id, goal: task.goal, acceptance: task.acceptance, mode: task.mode, role: task.role,
      roleSource: entry.roleSource ?? roleSource(task.role), tools: [...task.tools],
      status: entry.status, delivered: receipt ? 'reported' : 'none', verified: verifiedOf(entry),
      awaitingApproval,
      executionId: entry.executionId ?? null,
      bound: entry.bound && plan && entry.bound.digest === plan.digest ? { version: plan.version, digest: plan.digest, writePaths: entry.bound.writePaths ?? null } : null,
      writeDomain: task.writePaths ? [...task.writePaths] : null,
      receipt: receipt ? { status: receipt.status, artifacts: [...receipt.handoff.artifacts], conclusion: receipt.handoff.conclusion,
        evidence: [...receipt.handoff.evidence], gaps: [...receipt.handoff.gaps] } : null,
      dependsOn: dependencies, next,
    };
  });
  const count = (verified: ResearchAcceptanceItem['verified']) => items.filter(item => item.verified === verified).length;
  const nextTask = ready[0] ?? workflow.tasks.find(hasUnsettledExecution)
    ?? workflow.tasks.find(entry => entry.status === 'failed') ?? workflow.tasks.find(entry => entry.status !== 'passed');
  const actions = (status: ResearchWorkflow['status']): string[] => [
    ...(status === 'awaiting_approval' ? ['approve', 'revise', 'reject'] : []),
    ...(ready.length > 0 || (status === 'blocked' && workflow.tasks.some(entry => entry.status === 'uncertain')) ? ['dispatch'] : []),
    ...(['research', 'approved', 'executing', 'blocked'].includes(status) ? ['cancel'] : []),
  ];
  return {
    runId: workflow.scope.runId, status: workflow.status, question: workflow.question, updatedAt: workflow.updatedAt,
    comparison: { ...workflow.comparison },
    candidates: workflow.candidates.map(candidate => ({
      id: candidate.id, title: candidate.title, rationale: candidate.rationale, tradeoff: candidate.tradeoff,
      recommended: plan?.recommendation === candidate.id, evidence: [...candidate.evidence],
      trial: workflow.trials[candidate.id] ?? null,
    })),
    plan: plan ? { version: plan.version, filename: plan.filename, digest: plan.digest, recommendation: plan.recommendation,
      decision: plan.decision, writePaths: plan.writePaths ?? null } : null,
    superseded: workflow.plans.flatMap(previous => (previous.previousExecution ?? []).map(entry => ({
      planVersion: previous.version, taskId: entry.task.id, status: entry.status, verified: verifiedOf(entry) }))),
    counts: { total: items.length, passed: count('passed'), failed: count('failed'), cancelled: count('cancelled'),
      pending: items.filter(item => item.status === 'waiting').length, unconfirmed: count('unconfirmed'),
      active: items.filter(item => item.status === 'running').length },
    items, nextItemId: nextTask?.task.id ?? null, operatorActions: actions(workflow.status),
  };
}

/** The SQLite snapshot is the source of the downloadable plan.md and the execution cursor. */
export function createResearchWorkflow(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS research_workflows (
    project_id TEXT NOT NULL, session_id TEXT NOT NULL, run_id TEXT NOT NULL, state TEXT NOT NULL,
    updated_at TEXT NOT NULL, PRIMARY KEY(project_id, session_id, run_id)
  )`);
  const getRow = db.prepare('SELECT state FROM research_workflows WHERE project_id=? AND session_id=? AND run_id=?');
  const listRows = db.prepare('SELECT state FROM research_workflows WHERE project_id=? AND session_id=? ORDER BY updated_at DESC, run_id DESC');
  const save = db.prepare(`INSERT INTO research_workflows VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(project_id, session_id, run_id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at`);
  const get = (scope: ResearchScope): ResearchWorkflow | null => {
    const row = getRow.get(...scopeFields(scope));
    return row ? JSON.parse(String(row.state)) as ResearchWorkflow : null;
  };
  function store(workflow: ResearchWorkflow): ResearchWorkflow {
    workflow.updatedAt = new Date().toISOString();
    save.run(...scopeFields(workflow.scope), JSON.stringify(workflow), workflow.updatedAt);
    return workflow;
  }
  function transact<T>(operation: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function update<T>(scope: ResearchScope, change: (workflow: ResearchWorkflow) => T): T {
    return transact(() => {
      const workflow = get(scope);
      check(workflow, '找不到该运行的调研工作流', 404);
      const before = JSON.stringify(workflow);
      const result = change(workflow);
      if (before !== JSON.stringify(workflow)) store(workflow);
      return result;
    });
  }
  return {
    get,
    list(projectId: string, sessionId: string): ResearchWorkflow[] {
      const [project, session] = scopeFields({ projectId, sessionId, runId: '_' });
      return listRows.all(project, session).map(row => JSON.parse(String(row.state)) as ResearchWorkflow);
    },
    start(scope: ResearchScope, question: string, comparison: ResearchComparison): ResearchWorkflow {
      text(question, '调研疑点');
      fields(comparison, ['input', 'budget', 'acceptance']);
      for (const value of Object.values(comparison)) text(value, '对照条件');
      return transact(() => {
        const existing = get(scope);
        if (existing?.question === question && JSON.stringify(existing.comparison) === JSON.stringify(comparison)) return existing;
        check(!existing, '该运行已有调研工作流', 409);
        const [projectId, sessionId, runId] = scopeFields(scope);
        return store({ scope: { projectId, sessionId, runId }, question, comparison, candidates: [], trials: {},
          plans: [], tasks: [], status: 'research', updatedAt: '' });
      });
    },
    alternatives(scope: ResearchScope, candidates: ResearchCandidate[]): ResearchWorkflow {
      validateCandidates(candidates);
      return update(scope, workflow => {
        check(workflow.status === 'research', '请先退回调研阶段再修改候选', 409);
        if (JSON.stringify(workflow.candidates) !== JSON.stringify(candidates)) {
          workflow.candidates = candidates;
          workflow.trials = {};
        }
        return workflow;
      });
    },
    /** The host records an isolated trial or a documented blocker. */
    recordTrial(scope: ResearchScope, candidateId: string, trial: ResearchTrial, expectedCandidate?: ResearchCandidate): ResearchWorkflow {
      key(candidateId);
      fields(trial, ['status', 'isolation', 'version', 'steps', 'result', 'gaps', 'evidence']);
      check(['passed', 'failed', 'blocked'].includes(trial.status) && ['worktree', 'synthetic'].includes(trial.isolation), '试跑状态或隔离类型无效');
      for (const value of [trial.version, trial.steps, trial.result, trial.gaps]) text(value, '试跑说明');
      strings(trial.evidence, '试跑证据', 1);
      return update(scope, workflow => {
        check(workflow.status === 'research' && workflow.candidates.some(candidate => candidate.id === candidateId), '候选不在当前调研阶段', 409);
        if (expectedCandidate) check(JSON.stringify(expectedCandidate) === JSON.stringify(workflow.candidates.find(candidate => candidate.id === candidateId)), '候选已变更，请重新试跑', 409);
        workflow.trials[candidateId] = trial;
        return workflow;
      });
    },
    submitPlan(scope: ResearchScope, input: ResearchPlanInput): ResearchWorkflow {
      const required = ['recommendation', 'rationale', 'scope', 'acceptance', 'resources', 'rollback', 'markdown'] as const;
      fields(input, [...required, ...(input?.writePaths === undefined ? [] : ['writePaths'])]);
      for (const name of required) text(input[name], '方案内容', 32_768);
      if (input.writePaths !== undefined) paths(input.writePaths, '允许修改的文件');
      return update(scope, workflow => {
        // A settled failure or a finished version may be replaced; its receipts stay as superseded evidence, never as current ones.
        const settled = ['blocked', 'completed'].includes(workflow.status)
          && workflow.tasks.every(entry => !['running', 'uncertain'].includes(entry.status));
        check(settled || ['research', 'awaiting_approval', 'approved'].includes(workflow.status), '当前阶段不能替换方案', 409);
        check(workflow.candidates.length > 0 && workflow.candidates.every(candidate => Object.hasOwn(workflow.trials, candidate.id)), '请为所有候选记录试跑结果或阻塞依据', 409);
        check(Object.hasOwn(workflow.trials, input.recommendation) && workflow.trials[input.recommendation]?.status === 'passed', '推荐方案需要通过对照试跑', 409);
        const previous = workflow.plans.at(-1);
        if (previous && workflow.status !== 'research' && previous.markdown === markdown(workflow, input, previous.version)) return workflow;
        const version = workflow.plans.length + 1;
        const document = markdown(workflow, input, version);
        const digest = createHash('sha256').update(document, 'utf8').digest('hex');
        if (previous && workflow.tasks.length > 0) previous.previousExecution = workflow.tasks;
        workflow.plans.push({ version, filename: 'plan.md', digest, markdown: document, recommendation: input.recommendation,
          ...(input.writePaths ? { writePaths: [...input.writePaths] } : {}) });
        workflow.tasks = [];
        workflow.status = 'awaiting_approval';
        return workflow;
      });
    },
    submitGraph(scope: ResearchScope, digest: string, tasks: ResearchTask[]): ResearchWorkflow {
      text(digest, '方案摘要', 64);
      validateGraph(tasks);
      return update(scope, workflow => {
        const plan = currentPlan(workflow, digest);
        check(plan.decision?.action === 'approve', '正式实施需要当前方案的人工审批', 403);
        const existing = workflow.tasks.map(entry => entry.task);
        if (JSON.stringify(existing) === JSON.stringify(tasks)) return workflow;
        check(workflow.status === 'approved' && existing.length === 0, '已提交任务图', 409);
        workflow.tasks = tasks.map(task => ({ task, status: 'waiting' }));
        return workflow;
      });
    },
    /** Keep this callback in the trusted operator adapter. */
    decideAsOperator(scope: ResearchScope, digest: string, action: ResearchDecision, operatorId: string): ResearchWorkflow {
      text(digest, '方案摘要', 64);
      text(operatorId, '审批人', 512);
      check(['approve', 'reject', 'revise'].includes(action), '审批动作无效');
      return update(scope, workflow => {
        const plan = currentPlan(workflow, digest);
        if (plan.decision?.action === action) return workflow;
        check(workflow.status === 'awaiting_approval' && !plan.decision, '当前方案已处理', 409);
        plan.decision = { action, at: new Date().toISOString(), operatorId };
        workflow.status = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'research';
        return workflow;
      });
    },
    /** Claim one eligible task. Writers whose domains intersect stay serial; disjoint domains may run together. */
    claim(scope: ResearchScope, roleSource?: (role: string) => string): ResearchClaim | null {
      return update(scope, workflow => {
        if (!['approved', 'executing'].includes(workflow.status)) return null;
        const plan = currentPlan(workflow);
        check(plan.decision?.action === 'approve', '正式实施需要人工审批', 403);
        const [ready] = readyTasks(workflow);
        if (!ready) return null;
        ready.status = 'running';
        ready.executionId ??= randomUUID();
        ready.bound = { digest: plan.digest, ...(plan.writePaths ? { writePaths: [...plan.writePaths] } : {}) };
        if (roleSource) ready.roleSource = roleSource(ready.task.role);
        workflow.status = 'executing';
        const dependencies = Object.fromEntries(workflow.tasks.filter(entry => ready.task.dependsOn.includes(entry.task.id))
          .map(entry => [entry.task.id, entry.receipt!.handoff]));
        return { scope: workflow.scope, digest: plan.digest, plan: plan.markdown, task: ready.task, executionId: ready.executionId, dependencies,
          writePaths: plan.writePaths, ...(ready.task.writePaths ? { taskWritePaths: [...ready.task.writePaths] } : {}) };
      });
    },
    recordReceipt(scope: ResearchScope, executionId: string, receipt: ResearchReceipt | 'uncertain'): ResearchWorkflow {
      if (receipt !== 'uncertain') validateReceipt(receipt);
      return update(scope, workflow => {
        const entry = workflow.tasks.find(item => item.executionId === executionId);
        check(entry, '找不到该执行游标', 404);
        if (receipt === 'uncertain' ? entry.status === 'uncertain' : JSON.stringify(entry.receipt) === JSON.stringify(receipt)) return workflow;
        check(entry.status === 'running' || entry.status === 'uncertain', '该任务已有执行回执', 409);
        if (receipt === 'uncertain') entry.status = 'uncertain';
        else { entry.status = receipt.status; entry.receipt = receipt; }
        if (workflow.status !== 'cancelled') {
          workflow.status = workflow.tasks.every(item => item.status === 'passed') ? 'completed'
            : workflow.tasks.some(item => ['failed', 'uncertain', 'cancelled'].includes(item.status)) ? 'blocked' : 'executing';
        }
        return workflow;
      });
    },
    /** Call only after receipt lookup confirms replay is safe and the operation is idempotent. */
    requeueIdempotent(scope: ResearchScope, executionId: string): ResearchWorkflow {
      return update(scope, workflow => {
        const entry = workflow.tasks.find(item => item.executionId === executionId);
        check(workflow.status === 'blocked' && entry?.status === 'uncertain', '执行游标不允许重放', 409);
        entry.status = 'waiting';
        if (!workflow.tasks.some(item => ['failed', 'uncertain', 'cancelled'].includes(item.status))) workflow.status = 'executing';
        return workflow;
      });
    },
    cancelAsOperator(scope: ResearchScope): ResearchWorkflow {
      return update(scope, workflow => {
        if (workflow.status === 'cancelled') return workflow;
        check(!['completed', 'rejected'].includes(workflow.status), '该工作流已结束', 409);
        workflow.status = 'cancelled';
        for (const entry of workflow.tasks) if (entry.status === 'waiting') entry.status = 'cancelled';
        return workflow;
      });
    },
  };
}

export type ResearchWorkflowStore = ReturnType<typeof createResearchWorkflow>;
