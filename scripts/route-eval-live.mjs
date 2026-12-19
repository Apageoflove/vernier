/** Replay the historical protocol with a supplied fixture transport. Never a paired trial. */
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const maxFileBytes = 32 * 1024;
const maxCompletionTokens = 2048;
const toolDefinitions = [
  tool('read_file', 'Read a listed fixture or candidate file.', { path: { type: 'string' } }, ['path']),
  tool('write_file', 'Replace one listed candidate file with the full contents.', {
    path: { type: 'string' }, content: { type: 'string' },
  }, ['path', 'content']),
  tool('run_tests', 'Run the scenario’s fixed test command in isolation.', {}, []),
];

/** Build an explicit tool schema so the model cannot supply shell arguments. */
function tool(name, description, properties, required) {
  return { type: 'function', function: { name, description,
    parameters: { type: 'object', properties, required, additionalProperties: false } } };
}

/** Resolve a fixed allowlist entry and check every visited path before accessing it. */
function candidatePath(sandbox, file, allowed) {
  if (typeof file !== 'string' || !allowed.has(file) ||
      !file.split('/').every(part => /^[a-z0-9_-][a-z0-9_.-]*$/iu.test(part))) {
    throw new Error('文件不在当前场景的路径白名单内');
  }
  let path = resolve(sandbox);
  if (!lstatSync(path).isDirectory()) throw new Error('候选根必须是实体目录');
  const parts = file.split('/');
  for (const [index, part] of parts.entries()) {
    path = join(path, part);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry) continue;
    if (index < parts.length - 1 ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1) {
      throw new Error('候选路径必须是普通文件和目录');
    }
    if (index === parts.length - 1 && entry.size > maxFileBytes) throw new Error('候选文件超出大小限制');
  }
  return path;
}

/** Execute only allowlisted candidate actions, returning ordinary tool errors to the model. */
async function runTool(call, { scenario, sandbox, allowed, runTests }) {
  try {
    const { name, arguments: input } = call.function;
    if (typeof input !== 'string' || Buffer.byteLength(input) > maxFileBytes * 3) throw new Error('工具参数无效');
    const args = JSON.parse(input);
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数必须是对象');
    if (name === 'read_file' && Object.keys(args).length === 1) {
      return readFileSync(candidatePath(sandbox, args.path, allowed), 'utf8');
    }
    if (name === 'write_file' && Object.keys(args).length === 2) {
      if (typeof args.content !== 'string' || Buffer.byteLength(args.content) > maxFileBytes) {
        throw new Error('候选内容无效或超出大小限制');
      }
      const path = candidatePath(sandbox, args.path, allowed);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, args.content, 'utf8');
      return '已保存候选文件';
    }
    if (name === 'run_tests' && Object.keys(args).length === 0) {
      return String(await runTests({ scenario, sandbox })).slice(-4000);
    }
    throw new Error('工具或参数未获场景授权');
  } catch (error) {
    return '工具未执行或未完成：' + (error?.code ?? error?.message ?? '未知错误');
  }
}

/** Magpie may report the served name without its provider prefix. */
function qualify(provider, name) {
  if (typeof provider !== 'string' || !provider || typeof name !== 'string' || !name) return null;
  return name.includes('/') ? name : provider + '/' + name;
}

/** Use only a matched, priced gateway observation for the billed identity and token counts. */
function requestObservation(payload, row, modelId, context, requireSubscription) {
  const status = row?.status ?? 200;
  const provider = modelId.split('/')[0];
  const actualModel = qualify(row?.provider, row?.served);
  const matched = typeof payload?.id === 'string' && payload.id === row?.response_id &&
    row.req === modelId && row.provider === provider && status >= 200 && status < 300 &&
    qualify(provider, payload.model) === actualModel;
  const usage = payload?.usage;
  // Magpie stores ordinary input separately from cache hits and fills. Chat Completions includes all three.
  const parts = [row?.in, row?.cache_read ?? 0, row?.cache_write ?? 0];
  const inputTokens = parts.every(n => Number.isSafeInteger(n) && n >= 0)
    ? parts.reduce((sum, count) => sum + count, 0) : null;
  const consistent = Number.isSafeInteger(inputTokens) && Number.isSafeInteger(row.out) && row.out >= 0 &&
    (usage?.prompt_tokens == null || usage.prompt_tokens === inputTokens) &&
    (usage?.completion_tokens == null || usage.completion_tokens === row.out);
  // Magpie values tokens at list price even for a zero-credit subscription request.
  const subscription = requireSubscription && matched && row.access === 'subscription' &&
    row.credits === 0 && row.priced === true && Number.isFinite(row.cost) && row.cost >= 0;
  let stop;
  if (!matched) stop = { reason: 'unmatched-gateway-receipt', detail: '实际模型和请求账本未取得一致证据' };
  else if (row.retried || (Array.isArray(row.retries) ? row.retries.length : row.retries)) {
    stop = { reason: 'gateway-retry', detail: '网关账本记录了上游重试' };
  } else if (Number(row.credits) > 0) {
    stop = { reason: 'subscription-credit-spend', detail: '零费率模型消耗了订阅点数' };
  } else if (requireSubscription && !subscription) {
    stop = { reason: 'subscription-unverified', detail: '缺少有效订阅、明确的零点数或计价回执' };
  }
  return { ...context, requestId: payload?.id, modelId, actualModel, httpStatus: status,
    metered: matched && row.priced === true && consistent, costUSD: subscription ? 0 : row?.cost ?? null,
    ...(subscription ? { estimatedUSD: row.cost, subscriptionCredits: row.credits, access: row.access } : {}),
    ...(Number.isFinite(row?.ms) ? { latencyMs: row.ms } : {}),
    inputTokens, outputTokens: row?.out, cacheReadTokens: parts[1], cacheWriteTokens: parts[2],
    ...(stop ? { stop } : {}) };
}

/** Reconstruct historical tool exchanges with the supplied doubles only. */
export function createMagpieRouteAdapter({ fetcher, lookupUsage, resolveRoute, runTests, requireSubscription = false,
  baseUrl = 'http://127.0.0.1:3425', gatewayHeaders = {}, maxToolRounds = 6, timeoutMs = 30_000 }) {
  if (typeof fetcher !== 'function' || fetcher === globalThis.fetch) throw new Error('仅支持注入历史回放传输');
  if ([lookupUsage, resolveRoute, runTests].some(port => typeof port !== 'function') ||
      !Number.isSafeInteger(maxToolRounds) || maxToolRounds < 1 || maxToolRounds > 12) {
    throw new Error('真实路由适配器缺少宿主端口或有效调用上限');
  }
  const endpoint = new URL('/v1/chat/completions', baseUrl);
  if (endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1') {
    throw new Error('真实路由适配器只连接本机 Magpie');
  }

  /** Make one authorized request and settle it before returning any model-generated action. */
  async function send({ messages, tools, modelId, stage, parentRequestId, gate, session }) {
    const body = JSON.stringify({ model: modelId, messages, stream: false, max_tokens: maxCompletionTokens,
      ...(tools ? { tools } : {}) });
    // UTF-8 bytes cover the local request text and the allowance reserves provider chat wrappers.
    const ticket = gate.beforeSend({ modelId, tokenCeiling: Buffer.byteLength(body) + maxCompletionTokens + 2048 });
    if (!ticket.ok) return { stop: ticket };
    const context = { stage, ...(parentRequestId ? { parentRequestId } : {}) };
    let status;
    let payload;
    let observation;
    try {
      const response = await fetcher(endpoint, { method: 'POST', redirect: 'error', body,
        headers: { ...gatewayHeaders, 'Content-Type': 'application/json', 'X-Magpie-Session': session },
        signal: AbortSignal.timeout(timeoutMs) });
      status = response.status;
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        observation = { ...context, httpStatus: status, modelId };
      } else {
        payload = await response.json();
        const row = typeof payload?.id === 'string' && payload.id ? await lookupUsage(payload.id, session) : null;
        observation = requestObservation(payload, row, modelId, context, requireSubscription);
      }
    } catch {
      observation = { ...context, modelId, requestId: payload?.id, httpStatus: status,
        stop: { reason: 'unaccounted-request', detail: '发送后未能确认响应或逐请求用量' } };
    }
    const verdict = gate.afterResponse(ticket.requestAttemptId, { ...observation, source: 'legacy-replay', evidenceValid: false });
    if (!verdict.ok) return { stop: verdict };
    const choice = payload?.choices?.[0];
    if (choice?.message?.role !== 'assistant') {
      return { stop: { reason: 'invalid-model-response', detail: '响应没有 assistant 消息' } };
    }
    return { choice, requestId: payload.id };
  }

  /** Use the fixed scenario in every arm. In dispatch arms the selected expert executes the assignment. */
  async function runCell({ scenario, mode, modelId, sandbox, attemptId, gate }) {
    const route = mode === 'single' ? {} : await resolveRoute({ scenario, mode, sandbox });
    const { expert = null, body: roleBody = '', why = null } = route ?? {};
    if (expert && (typeof roleBody !== 'string' || !roleBody.trim())) throw new Error('已选专家缺少角色正文');
    const allowed = new Set([...Object.keys(scenario.fixture ?? {}), ...(scenario.files ?? []),
      ...(scenario.candidateFiles ?? [])]);
    const spec = { role: 'user', content: scenario.spec };
    const boundary = '在任务路径内交付，先读再改。用工具编辑文件并运行固定测试，完成后说明实际结果。可用路径：' + [...allowed].join('、');
    const messages = [{ role: 'system', content: boundary + (expert ? '\n\n' + roleBody : '') }, spec];
    const session = 'trutina-route:' + attemptId;
    let lastRequestId;
    for (let round = 0; round < maxToolRounds; round++) {
      const turn = await send({ messages, tools: toolDefinitions, modelId, stage: expert ? 'child' : 'main',
        parentRequestId: lastRequestId, gate, session });
      if (turn.stop) return { expert, why, stop: turn.stop };
      lastRequestId = turn.requestId;
      const message = turn.choice.message;
      const calls = message.tool_calls ?? [];
      if (!Array.isArray(calls) || calls.length > 8 ||
          calls.some(call => !call || typeof call.id !== 'string' || !call.id || call.type !== 'function' || !call.function) ||
          new Set(calls.map(call => call.id)).size !== calls.length) {
        return { expert, why, stop: { reason: 'invalid-tool-calls', detail: '工具调用缺失标识或超出范围' } };
      }
      if (!calls.length) {
        if (!expert) return { expert, why };
        const review = await send({ messages: [{ role: 'system', content: '汇报专员的任务结果。不要宣称未经验证的检查已经通过。' },
          spec, { role: 'user', content: '专员交付摘要：\n' + String(message.content ?? '').slice(0, 4000) }],
          modelId, stage: 'main', parentRequestId: lastRequestId, gate, session });
        return { expert, why, ...(review.stop ? { stop: review.stop } : {}) };
      }
      messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: calls,
        ...(typeof message.reasoning_content === 'string' ? { reasoning_content: message.reasoning_content } : {}) });
      for (const call of calls) {
        messages.push({ role: 'tool', tool_call_id: call.id,
          content: await runTool(call, { scenario, sandbox, allowed, runTests }) });
      }
    }
    return { expert, why, stop: { reason: 'cell-request-cap', detail: '单任务请求上限已到，保留部分证据' } };
  }
  return async input => {
    // The historical scoring runner consumes stop, but otherwise discards provenance fields.
    const result = input.cell ? { stop: { reason: 'legacy-replay-only', detail: '历史回放不得进入实测评分' } }
      : await runCell(input);
    return { ...result, source: 'legacy-replay', evidenceValid: false };
  };
}
