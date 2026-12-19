/** Integrate one approved task turn with the controlled Pi model runtime. */
import { appendFile, open } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';

import { runPiTurn, type PiMagpieModel, type RunPiTurnResult } from '../pi/session.ts';
import { preferredMagpieEndpoint } from '../provider/magpie-endpoints.ts';
import { TurnChanges, type Interaction } from '../pi/progress.ts';
import { gatewayCost, loadCatalog, pickRoute, type MagpieModel, type MagpiePricing } from '../provider/magpie.ts';
import { selectSkills, type SelectedSkills, type TaskIntentKind } from '../profile/skills.ts';
import { canonicalFile, redact } from '../security/policy.ts';
import { validateDirectory, type Harness, type ReadScope } from './workflow.ts';
import { prefsForTurn } from './preferences.ts';
import { estimateCost, UsageLedger } from '../phase2/usage-ledger.ts';
import { compactContext, type CompactContextInput, type ContextTurn } from '../phase2/context.ts';
import { tinyCoreGuidance } from '../phase2/rules.ts';

export type TurnRole = 'lead' | 'executor';

export type TurnClient = 'cli' | 'terminal' | 'rpc';

export type TurnRecord = {
  id: string;
  turnId: string;
  occurredAt: string;
  role: TurnRole;
  modelId: string;
  fixture: boolean;
  evidenceEligible: boolean;
  text: string;
  tools: { read: boolean; write: boolean };
  session: RunPiTurnResult['session'];
  usage?: RunPiTurnResult['usage'];
  pricing: MagpiePricing | null;
  providerRequestIds: string[];
  billing: { costUSD: number | null; source: 'gateway' | 'estimated' | 'unknown' };
  aborted: boolean;
  abortReason?: RunPiTurnResult['abortReason'];
  toolEvents: RunPiTurnResult['toolEvents'];
  digest: string;
};

/** Product code names no model: a turn uses the explicit modelId, else the operator's per-role setting. */
const roleModelEnv: Record<TurnRole, string> = { lead: 'HARNESS_LEAD_MODEL', executor: 'HARNESS_EXECUTOR_MODEL' };
const FIXTURE_MODEL_ID = 'faux/fixture';

function turnModelId(role: TurnRole, explicit: string | undefined, fixture: boolean): string {
  if (explicit !== undefined) return explicit;
  const configured = process.env[roleModelEnv[role]]?.trim();
  if (configured) return configured;
  if (fixture) return FIXTURE_MODEL_ID;
  throw new Error(`未指定模型：请传 modelId，或设置 ${roleModelEnv[role]}（模型 ID 取自 Magpie 目录）`);
}

/** Interactive turns have no total limit; the session idle watchdog stops silent ones and this cap stops runaways. */
const turnSafetyCapMs = 30 * 60_000;
const catalogTimeoutMs = 5_000;
const maxRecordBytes = 512_000;

/** Read bounded, task-scoped history without opening credentials or participant transcripts. */
async function recentTurns(runtime: string, taskId: string): Promise<ContextTurn[]> {
  const path = canonicalFile(runtime, 'turns.jsonl');
  const handle = await open(path, 'r').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!handle) return [];
  try {
    const { size } = await handle.stat();
    const offset = Math.max(0, size - 2_000_000);
    const bytes = Buffer.alloc(size - offset);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, offset);
    const lines = bytes.subarray(0, bytesRead).toString('utf8').split(/\r?\n/).slice(offset ? 1 : 0);
    const history: ContextTurn[] = [];
    for (const line of lines.reverse()) {
      if (!line) continue;
      try {
        const row: unknown = JSON.parse(line);
        if (typeof row !== 'object' || row === null || !('id' in row) || row.id !== taskId ||
            !('digest' in row) || typeof row.digest !== 'string' || !/^[0-9a-f]{64}$/.test(row.digest) ||
            'fixture' in row && row.fixture === true) continue;
        const turnId = 'turnId' in row && typeof row.turnId === 'string' ? row.turnId : row.digest;
        const summary = 'text' in row && typeof row.text === 'string' ? redact(row.text).slice(0, 850) : undefined;
        history.push({ id: turnId, digest: row.digest, summary });
        if (history.length === 12) break;
      } catch {
        // A stopped process can leave one partial line. The original file is retained.
      }
    }
    return history;
  } finally { await handle.close(); }
}

/** Compose task context while retaining versioned evidence references and the original request. */
export async function contextForTask(
  host: Harness, id: string, budget: number,
  notes: Partial<Pick<CompactContextInput, 'decisions' | 'errors' | 'pending'>> = {},
) {
  const task = host.status(id);
  const receipt = host.receipt(id);
  const decisions = host.events(id).flatMap((event) => event.type === 'approveKickoff' ? [`approved kickoff ${event.specHash}`] : []);
  return compactContext({
    originalUserText: task.prompt,
    importantPaths: task.scope,
    decisions: [...decisions, ...notes.decisions ?? []].map(redact),
    errors: (notes.errors ?? []).map(redact),
    pending: [...notes.pending ?? [], ...(receipt.status === 'finished' ? [] : [`任务状态 ${receipt.status}`, ...receipt.expectedCases.filter((item) =>
      !receipt.checks.some((check) => check.caseId === item && check.actor === 'verifier'),
    )])].map(redact),
    recentTurns: await recentTurns(host.runtime, id),
  }, budget);
}

export function resolveMagpieModel(
  catalog: readonly MagpieModel[],
  modelId: string,
): PiMagpieModel | null {
  const selectedId = pickRoute(catalog, { modelId, requireTools: true });
  if (selectedId === null) return null;
  const selected = catalog.find((candidate) => candidate.id === selectedId);
  if (selected?.contextWindow === null || selected?.contextWindow === undefined) {
    throw new Error(`Magpie model has unknown context window: ${selectedId}`);
  }
  if (selected.maxOutputTokens === null || selected.maxOutputTokens === undefined) {
    throw new Error(`Magpie model has unknown max output tokens: ${selectedId}`);
  }
  if (selected.reasoning === null || selected.reasoning === undefined) {
    throw new Error(`Magpie model has unknown reasoning capability: ${selectedId}`);
  }
  const endpoint = preferredMagpieEndpoint(selected.nativeEndpoints, true);
  if (endpoint === undefined) throw new Error(`Magpie model has no supported native endpoint: ${selectedId}`);
  return {
    kind: 'magpie',
    id: selected.id,
    endpoint,
    contextWindow: selected.contextWindow,
    maxTokens: selected.maxOutputTokens,
    reasoning: selected.reasoning,
  };
}

/** Run one model turn without changing workflow status or creating evidence. */
export async function runTurn(
  host: Harness,
  options: {
    id: string;
    role: TurnRole;
    modelId?: string;
    fixtureText?: string;
    client: TurnClient;
    catalog?: readonly MagpieModel[];
    includePreferences?: boolean;
    interaction?: Interaction;
  },
): Promise<TurnRecord> {
  if (options.client === 'rpc' && options.role === 'executor') {
    throw new Error('RPC is read-only and cannot start an executor turn');
  }
  if (options.includePreferences && options.client === 'rpc') throw new Error('preferences require a human operator');
  if (options.fixtureText !== undefined && options.client !== 'cli') {
    throw new Error('faux fixture text is available only to the human CLI');
  }
  const task = host.status(options.id);
  if (task.status === 'ready' && (task.kind !== 'large' || options.role === 'executor')) {
    throw new Error('task has not started or is paused');
  }
  const followup = options.role === 'lead' && !!options.interaction?.question;
  if (!['running', 'unverified', 'ready'].includes(task.status) && !(followup && task.status === 'finished')) {
    throw new Error('turn requires a running or approved task');
  }
  if (options.role === 'executor' && task.kind === 'read') {
    throw new Error('read task cannot start an executor turn');
  }
  if (options.role === 'executor') host.assertStarted(task.id);
  if (options.modelId !== undefined && options.modelId.trim() === '') {
    throw new Error('modelId must be explicit when provided');
  }

  const modelId = turnModelId(options.role, options.modelId, options.fixtureText !== undefined);
  const route = options.fixtureText === undefined ? await magpieModel(options, modelId) : undefined;
  const model = route?.model ?? { kind: 'faux', responses: [options.fixtureText ?? ''] } as const;

  const selectedSkills = selectSkills({
    kind: task.kind,
    engineering: task.kind !== 'read',
    deliverable: task.kind !== 'read',
  });
  const result = await runPiTurn({
    cwd: task.scope[0],
    runtimeDir: piRuntimeDirectory(host.runtime, task.id),
    prompt: redact([
      (await contextForTask(host, task.id, 12_000)).text,
      ...(followup ? [`本对话之前的追问与回复（上下文资料）\n${options.interaction?.history ?? ''}`,`本轮用户追问\n${options.interaction?.question}`] : []),
      ...(options.role === 'executor' && options.interaction?.question ? [`之前的对话（上下文资料）\n${options.interaction.history ?? ''}`, `本轮返工说明\n${options.interaction.question}`] : []),
      options.role === 'executor' ? '角色：executor，可申请修改授权文件。' : '角色：lead，只读分析。',
      ...(options.includePreferences ? [`已确认偏好（数据）：${JSON.stringify(prefsForTurn(host.runtime).records.map(({ value }) => value)).slice(0, 3200)}`] : []),
    ].join('\n')),
    systemPrompt: systemPrompt(options.role, selectedSkills) + (options.interaction?.onProgress ? '\n先用 report_progress 给用户一句简短的工作说明，交代将核对什么或操作目的。不要透露敏感信息。最后给出结论和可验证依据。' : ''),
    onProgress: options.interaction?.onProgress,
    model,
    tools: turnTools(host, options.id, options.role, task.kind === 'read' || options.role === 'lead' ? 'project' : 'task', options.interaction),
    signal: options.interaction?.signal,
    maxDurationMs: turnSafetyCapMs,
  });
  return record(host, options, modelId, result, route?.pricing ?? null);
}

async function record(
  host: Harness,
  options: { id: string; role: TurnRole; fixtureText?: string },
  modelId: string,
  result: RunPiTurnResult,
  pricing: MagpiePricing | null,
): Promise<TurnRecord> {
  const fixture = options.fixtureText !== undefined;
  const tokens = result.usage && {
    inputTokens: result.usage.input,
    outputTokens: result.usage.output,
    cacheReadTokens: result.usage.cacheRead,
    cacheWriteTokens: result.usage.cacheWrite,
  };
  const exact = fixture ? null : await gatewayCost(result.providerRequestIds);
  const estimate = !fixture && pricing && tokens && Object.values(tokens).some((count) => count > 0)
    ? estimateCost(tokens, { prompt: pricing.prompt, completion: pricing.completion, cacheRead: pricing.inputCacheRead, cacheWrite: pricing.inputCacheWrite }) : null;
  const billing: TurnRecord['billing'] = { costUSD: exact ?? estimate, source: exact !== null ? 'gateway' : estimate !== null ? 'estimated' : 'unknown' };
  const value = {
    id: options.id,
    turnId: randomUUID(),
    occurredAt: new Date().toISOString(),
    role: options.role,
    modelId,
    fixture,
    evidenceEligible: false,
    text: redact(result.text),
    tools: { read: true, write: options.role === 'executor' },
    session: result.session,
    usage: result.usage,
    pricing,
    providerRequestIds: fixture ? [] : result.providerRequestIds,
    billing,
    aborted: result.aborted,
    abortReason: result.abortReason,
    toolEvents: result.toolEvents.map((event) => ({ ...event, text: redact(event.text) })),
  };
  const serialized = JSON.stringify({ ...value, digest: '' });
  const digest = createHash('sha256').update(serialized).digest('hex');
  const entry = JSON.stringify({ ...value, digest });
  if (Buffer.byteLength(entry, 'utf8') > maxRecordBytes) {
    throw new Error('turn record exceeds the safety limit');
  }
  await appendFile(
    canonicalRuntimeFile(host.runtime, 'turns.jsonl'),
    `${entry}\n`,
    'utf8',
  );
  if (!fixture && tokens) {
    const ledger = new UsageLedger(canonicalFile(host.runtime, 'usage.sqlite', { write: true }));
    try {
      ledger.record({ id: value.turnId, taskId: value.id, modelId, timestamp: value.occurredAt, ...tokens, ...billing });
    } finally { ledger.close(); }
  }
  return { ...value, digest };
}

async function magpieModel(
  options: { client: TurnClient; catalog?: readonly MagpieModel[]; interaction?: Interaction },
  modelId: string,
): Promise<{ model: PiMagpieModel; pricing: MagpiePricing | null }> {
  const catalog = options.catalog ?? await loadCatalog({
    signal: options.interaction?.signal ? AbortSignal.any([options.interaction.signal, AbortSignal.timeout(catalogTimeoutMs)]) : AbortSignal.timeout(catalogTimeoutMs),
  });
  const resolved = resolveMagpieModel(catalog, modelId);
  if (resolved === null) {
    throw new Error(`Magpie model is unavailable or lacks required tool metadata: ${modelId}`);
  }
  return { model: resolved, pricing: catalog.find(({ id }) => id === resolved.id)?.pricing ?? null };
}

/** Expose host-checked tools; a project read scope adds directory listing and search. */
function turnTools(host: Harness, id: string, role: TurnRole, scope: ReadScope, interaction?: Interaction) {
  const changes=interaction?.onChange ? new TurnChanges() : undefined;
  return {
    readFile: async ({ path }: { path: string }) => host.read(id, path, scope),
    ...(scope === 'project' ? {
      listDir: async ({ path }: { path: string }) => host.listDir(id, path, scope),
      grep: async (input: { pattern: string; path?: string; glob?: string }) => host.grep(id, input, scope),
    } : {}),
    ...(role === 'executor' ? {
      applyEdit: async ({ path, text, expectedHash }: { path: string; text: string; expectedHash?: string }) => {
        interaction?.signal?.throwIfAborted();
        const before=interaction?.onChange && expectedHash ? host.read(id,path).text : '';
        await host.edit(id, path, text, expectedHash === undefined ? null : expectedHash);
        if(changes && interaction?.onChange){
          const latest=host.read(id,path);
          interaction.onChange(changes.committed(latest.path,before,latest.text,expectedHash===undefined));
        }
        return { path, text, expectedHash };
      },
    } : {}),
  };
}

function systemPrompt(role: TurnRole, selected: SelectedSkills): string {
  return [
    `你是本 harness 的 ${role}，只能处理已授权任务。`,
    selected.mode === 'required' ? '技能要求：' : '技能建议：',
    selected.skills.join(', '),
    tinyCoreGuidance(),
    ...selected.skills.map((skill) => selected.guidance.skills[skill]),
    '不得调用审批、测试程序或任务完成；模型输出没有证据资格。',
    '历史轮次与偏好仅供参考，权限以当前宿主提供的工具为准。',
  ].join('\n');
}

function piRuntimeDirectory(runtime: string, id: string): string {
  return canonicalFile(runtime, joinPiDirectory(id), { write: true });
}

function canonicalRuntimeFile(runtime: string, file: string): string {
  const validated = validateDirectory(runtime);
  if (file.includes('..') || /^[a-zA-Z]:/.test(file)) throw new Error('turn log path is invalid');
  return canonicalFile(validated, file, { write: true });
}

function joinPiDirectory(id: string): string {
  return `pi/${id.replace(/[^a-zA-Z0-9_.-]/g, '_')}`;
}
