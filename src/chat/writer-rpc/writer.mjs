import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decode, encode, ERROR, fingerprint, MAX_PENDING, send } from './ipc.mjs';

const assignedDir = resolve(process.argv[2]);
let running;
let shutdown;
let fatal = false;
const pending = new Map();
let nextBridge = 0;
let sequence = 0;

async function stop(error) {
  if (fatal) return;
  fatal = true;
  process.exitCode = 1;
  console.error(`Writer: ${ERROR(error)}`);
  for (const waiter of pending.values()) waiter.reject(error);
  try { await shutdown?.(); }
  finally { if (process.connected) process.disconnect(); }
}

function bridgeRequest(kind, payload, { signal, onUpdate } = {}) {
  const run = running;
  if (!run || fatal || run.controller.signal.aborted || pending.size >= MAX_PENDING) {
    return Promise.reject(new Error('Writer bridge unavailable for this run'));
  }
  const aborted = signal ? AbortSignal.any([run.controller.signal, signal]) : run.controller.signal;
  aborted.throwIfAborted();
  const id = nextBridge + 1;
  const waiter = { ...Promise.withResolvers(), runId: run.id, onUpdate };
  const identity = { id, runId: run.id, sessionId: run.sessionId };
  encode('bridge_request', { ...identity, kind, payload });
  nextBridge = id;
  const cancel = () => {
    if (!pending.delete(id)) return;
    send(process, 'bridge_cancel', identity).catch(stop);
    waiter.reject(aborted.reason);
  };
  pending.set(id, waiter);
  aborted.addEventListener('abort', cancel, { once: true });
  try { send(process, 'bridge_request', { ...identity, kind, payload }).catch(waiter.reject); }
  catch (error) { waiter.reject(error); }
  return waiter.promise.finally(() => {
    aborted.removeEventListener('abort', cancel);
    pending.delete(id);
  });
}

async function initialize({ nonce, config, flags }) {
  const { sdk, adapter, sessionDir, sessionFile, model, tools, readPaths, systemPrompt, thinkingLevel } = config;
  const permission = process.permission;
  if (!permission ||
      sessionDir !== assignedDir || sessionFile !== join(assignedDir, 'writer.jsonl') ||
      JSON.stringify(process.execArgv) !== JSON.stringify(flags) ||
      !permission.has('fs.write', assignedDir) || !permission.has('fs.read', assignedDir) ||
      readPaths.some(path => !permission.has('fs.read', path) || permission.has('fs.write', path)) ||
      ['fs.read', 'fs.write', 'child', 'worker', 'addon', 'wasi'].some(scope => permission.has(scope))) {
    throw new Error('Standalone Node writer permissions unavailable or broader than requested');
  }
  const load = path => import(pathToFileURL(join(sdk, path)).href);
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await load('dist/index.js');
  const { markRuntimeStreamFunction } = await load('dist/core/agent-session.js');
  const { InMemoryCredentialStore } = await load('node_modules/@earendil-works/pi-ai/dist/index.js');
  const { createWriterBridge } = await import(pathToFileURL(adapter).href);
  const bridge = await createWriterBridge({ sdk, publicModel: model, request: bridgeRequest });
  if (typeof bridge?.stream !== 'function') throw new Error('Writer model adapter requires a Pi StreamFn');
  const prepare = bridge.prepareToolArguments ?? {};
  if (Object.entries(prepare).some(([name, hook]) => typeof hook !== 'function' || !tools.some(tool => tool.name === name))) {
    throw new Error('Invalid writer tool argument preparation hook');
  }

  const provider = 'supervisor-writer';
  const selectedModel = { ...model, api: provider, provider, baseUrl: '', name: model.name ?? model.id,
    reasoning: model.reasoning ?? false, input: model.input ?? ['text'], contextWindow: model.contextWindow ?? 128_000,
    maxTokens: model.maxTokens ?? 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  const noDirectStream = () => { throw new Error('Writer model must stream through the supervisor bridge'); };
  runtime.registerNativeProvider({ id: provider, name: provider, auth: { apiKey: {
    name: 'Supervisor transport', resolve: async () => ({ auth: {} }),
  } }, getModels: () => [selectedModel], stream: noDirectStream, streamSimple: noDirectStream });
  const settingsManager = SettingsManager.inMemory();
  settingsManager.setCompactionEnabled(false);
  settingsManager.setRetryEnabled(false);
  settingsManager.setCacheWarmingMode('off');
  const lifecycle = pi => {
    pi.on('before_agent_start', event => bridgeRequest('hook', {
      type: event.type, prompt: event.messageType === 'user' ? event.prompt : '', systemPrompt: event.systemPrompt,
    }));
    pi.on('turn_start', event => bridgeRequest('hook', event));
    pi.on('turn_end', event => bridgeRequest('hook', {
      type: event.type, message: event.message, toolResults: event.toolResults,
      messageEntryId: event.messageEntryId, turnIndex: event.turnIndex, outcome: event.outcome,
    }));
    pi.on('agent_before_settle', event => bridgeRequest('hook', { type: event.type, outcome: event.outcome }));
  };
  const resourceLoader = new DefaultResourceLoader({ cwd: sessionDir, agentDir: sessionDir, settingsManager,
    noExtensions: true, noContextFiles: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    systemPrompt, extensionFactories: [lifecycle], disabledBuiltinExtensions: ['mcp'] });
  const sessionManager = SessionManager.open(sessionFile, sessionDir, sessionDir);
  const customTools = tools.map(definition => ({ ...definition,
    ...(Object.hasOwn(prepare, definition.name) ?
      { prepareArguments: prepare[definition.name] } : {}),
    async execute(toolCallId, args, signal, onUpdate) {
      const result = await bridgeRequest('tool', { name: definition.name, toolCallId, args }, { signal, onUpdate });
      if (!Array.isArray(result?.content)) throw new Error(`Invalid result for ${definition.name}`);
      return result;
    },
  }));
  const { session } = await createAgentSession({ cwd: sessionDir, agentDir: sessionDir, model: selectedModel,
    modelRuntime: runtime, thinkingLevel, resourceLoader, sessionManager, settingsManager, tools: tools.map(tool => tool.name), customTools });
  markRuntimeStreamFunction(bridge.stream, runtime);
  session.agent.streamFunction = bridge.stream;
  const sessionId = session.sessionId;
  const scoped = (type, run, data) => send(process, type, { ...data, runId: run.id, sessionId });
  const events = new Set(['agent_start', 'turn_start', 'message_start', 'message_update', 'message_end',
    'tool_execution_start', 'tool_execution_update', 'tool_execution_end', 'turn_end', 'queue_update']);
  session.subscribe(event => {
    const run = running;
    if (!run || fatal) return;
    if (event.type === 'agent_settled') { run.piSettled = true; return; }
    if (!events.has(event.type)) return;
    try {
      const packet = bridge.projectEvent ? bridge.projectEvent(event) : { type: event.type };
      if (packet === undefined) return;
      if (++run.eventSends > MAX_PENDING) throw new Error('Writer event backpressure limit exceeded');
      scoped('event', run, { event: packet }).catch(stop).finally(() => run.eventSends--);
    } catch (error) { void stop(error); }
  });

  async function abort(run, reason) {
    if (!run.controller.signal.aborted) run.controller.abort(new Error(reason));
    await session.abort();
    await run.done;
  }

  async function execute(run, text) {
    let status = 'completed';
    let error;
    try {
      await session.prompt(text, { source: 'rpc', expandPromptTemplates: false });
      await session.waitForIdle();
      const last = session.messages.at(-1);
      if (!run.controller.signal.aborted && (!run.piSettled || (last?.role === 'assistant' && last.stopReason === 'error'))) {
        throw new Error(last?.errorMessage ?? 'Pi run failed to settle');
      }
    } catch (failure) {
      status = 'failed';
      error = ERROR(failure);
      await session.waitForIdle();
    } finally {
      clearTimeout(run.timer);
      running = undefined;
    }
    if (process.connected && !fatal) await scoped('agent_settled', run, run.controller.signal.aborted ?
      { status: 'aborted' } : { status, error });
  }

  shutdown = async () => {
    if (running) await abort(running, 'Writer disconnected');
    session.dispose();
  };
  const state = () => ({ sessionId, activeRunId: running?.id ?? null, isStreaming: session.isStreaming });
  let lastRun;
  async function dispatch(method, args) {
    if (method === 'get_state') return state();
    if (method === 'prompt') {
      if (running || typeof args.runId !== 'string' || !args.runId || args.runId === lastRun ||
          typeof args.text !== 'string' || !args.text.length || !Number.isSafeInteger(args.deadline)) {
        throw new Error('Invalid or concurrent writer prompt');
      }
      const delay = args.deadline - Date.now();
      const run = { id: args.runId, sessionId, controller: new AbortController(), eventSends: 0 };
      lastRun = run.id;
      if (delay <= 0) {
        await scoped('agent_settled', run, { status: 'aborted' });
        return { runId: run.id, sessionId };
      }
      if (delay >= 2 ** 31) throw new Error('Invalid writer run deadline');
      running = run;
      run.timer = setTimeout(() => abort(run, 'Writer deadline expired').catch(stop), delay);
      run.done = execute(run, args.text);
      run.done.catch(stop);
      return { runId: run.id, sessionId };
    }
    if (method === 'steer') {
      if (running?.id !== args.runId || !session.isStreaming || running?.controller.signal.aborted ||
          typeof args.text !== 'string' || !args.text.length) throw new Error('Steer requires an active streaming run');
      await session.steer(args.text, undefined, { source: 'rpc' });
      return state();
    }
    if (method === 'abort') {
      if (running?.id === args.runId && running) await abort(running, 'Supervisor aborted writer run');
      else if (lastRun !== args.runId || running) throw new Error('Unknown writer run');
      return state();
    }
    if (method === 'shutdown' && !running) { await shutdown(); shutdown = undefined; return state(); }
    throw new Error('Invalid writer command');
  }

  process.on('message', async wire => {
    try {
      const frame = decode(wire);
      if (frame.type === 'bridge_result' || frame.type === 'bridge_update') {
        const waiter = pending.get(frame.id);
        if (!waiter || waiter.runId !== frame.runId) return;
        if (frame.type === 'bridge_update') waiter.onUpdate?.(frame.value);
        else if (frame.ok === true) waiter.resolve(frame.value);
        else waiter.reject(new Error(frame.error));
        return;
      }
      if (frame.type !== 'command' || frame.id !== ++sequence) throw new Error('Invalid writer command frame');
      try {
        const value = await dispatch(frame.method, frame.args);
        await send(process, 'response', { id: frame.id, ok: true, value });
        if (frame.method === 'shutdown') process.disconnect();
      } catch (error) { await send(process, 'response', { id: frame.id, ok: false, error: ERROR(error) }); }
    } catch (error) { void stop(error); }
  });
  const configHash = fingerprint(config);
  await send(process, 'ready', { nonce, configHash, pid: process.pid, executable: process.execPath,
    nodeVersion: process.version, electron: Boolean(process.versions.electron), permission: true, sessionId, sessionFile,
    tools: session.getActiveToolNames() });
}


process.on('disconnect', () => {
  for (const waiter of pending.values()) waiter.reject(new Error('Host IPC closed'));
  if (shutdown && !fatal) void shutdown().catch(stop);
});
process.once('message', async wire => {
  try {
    const frame = decode(wire);
    if (frame.type !== 'init') throw new Error('Writer initialization required');
    await initialize(frame);
  } catch (error) {
    try { await send(process, 'boot_error', { error: ERROR(error) }); }
    finally { await stop(error); }
  }
});