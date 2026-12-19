import { randomUUID } from 'node:crypto';
import { decode, encode, ERROR, fingerprint, MAX_PENDING, send, TOOL_NAME } from './ipc.mjs';
import { launch, prepareLaunch, samePath } from './launch.mjs';

export async function startWriter(options) {
  const { model, tools, handlers, startupMs = 10_000, abortGraceMs = 5_000, signal, onEvent = () => {} } = options;
  if (![startupMs, abortGraceMs].every(ms => Number.isSafeInteger(ms) && ms > 0 && ms < 2 ** 31)) {
    throw new Error('Invalid writer startup or abort grace duration');
  }
  if (typeof handlers?.model !== 'function' || typeof model?.id !== 'string' || !model.id ||
      !Array.isArray(tools) || tools.some(tool => !TOOL_NAME.test(tool.name ?? '') ||
        typeof tool.name !== 'string' || !tool.parameters || typeof tool.parameters !== 'object')) {
    throw new Error('Writer requires a model handler, public model descriptor, and exact tool definitions');
  }
  const names = tools.map(tool => tool.name);
  if (new Set(names).size !== names.length || (names.length && typeof handlers.tool !== 'function')) {
    throw new Error('Duplicate writer tool name or missing tool handler');
  }
  // Copy only public model fields. Tool definitions are declarative JSON and must omit executable callbacks.
  const { id, name, reasoning, input, contextWindow, maxTokens, thinkingLevelMap } = model;
  const publicModel = { id, name, reasoning, input, contextWindow, maxTokens, thinkingLevelMap };
  const config = decode(encode('config', { model: publicModel, tools }));
  signal?.throwIfAborted();
  const layout = await prepareLaunch(options);
  const failures = [];
  for (const candidate of layout.candidates) {
    if (signal?.aborted) break;
    try {
      return await connect(await launch(layout, candidate), layout, {
        model: config.model, tools: config.tools, names, handlers, startupMs, abortGraceMs, signal, onEvent, failures, systemPrompt: options.systemPrompt, thinkingLevel: options.thinkingLevel,
      });
    } catch (error) { failures.push(`${candidate}: ${ERROR(error)}`); }
  }
  await layout.release();
  signal?.throwIfAborted();
  throw new Error(`Writer launch failed closed (${failures.join(' | ')})`);
}

async function connect({ child, executable, flags }, layout, options) {
  const { model, tools, names, handlers, startupMs, abortGraceMs, signal, onEvent, failures, systemPrompt, thinkingLevel } = options;
  const nonce = randomUUID();
  const config = { sdk: layout.sdk, adapter: layout.adapter, sessionDir: layout.directory, sessionFile: layout.file,
    readPaths: layout.readPaths, model, tools, systemPrompt, thinkingLevel };
  const configHash = fingerprint(config);
  const boot = Promise.withResolvers();
  boot.promise.catch(() => {});
  const closed = Promise.withResolvers();
  const commands = new Map();
  let nextCommand = 0;
  let nextBridge = 0;
  let ready;
  let run;
  let fatal;
  let closing;
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  const startupTimer = setTimeout(() => fail(new Error('Writer handshake timed out')), startupMs);

  function fail(error) {
    if (fatal) return;
    fatal = error;
    clearTimeout(startupTimer);
    boot.reject(error);
    for (const command of commands.values()) command.reject(error);
    if (run) {
      clearTimeout(run.timer);
      clearTimeout(run.grace);
      run.controller.abort(error);
      run.reject(error);
    }
    child.kill();
  }
  child.on('error', fail);
  child.on('close', (code, signal) => {
    if (!closing || code !== 0 || commands.size) fail(new Error(`Writer exited (${code ?? signal}) ${stderr.trim()}`));
    closed.resolve({ code, signal });
  });

  function command(method, args = {}) {
    if (fatal) return Promise.reject(fatal);
    if (commands.size >= MAX_PENDING) return Promise.reject(new Error('Writer command limit exceeded'));
    const id = ++nextCommand;
    const result = Promise.withResolvers();
    const timer = setTimeout(() => fail(new Error(`Writer ${method} acknowledgement timed out`)), startupMs);
    commands.set(id, result);
    try { send(child, 'command', { id, method, args }).catch(fail); } catch (error) { fail(error); }
    return result.promise.finally(() => clearTimeout(timer));
  }

  function cancel(active, reason) {
    if (!active.reason && !active.drained) {
      active.reason = reason;
      active.grace = setTimeout(() => fail(new Error(`Writer ${reason} drain timed out`)), abortGraceMs);
      if (!active.outcome) command('abort', { runId: active.id }).catch(fail);
      active.controller.abort(new Error(`Writer ${reason}`));
    }
    return active.promise;
  }

  function bridge(active, frame) {
    if (frame.id !== nextBridge + 1 || !['model', 'tool', 'hook'].includes(frame.kind) ||
        typeof handlers[frame.kind] !== 'function' || active.pending.size >= MAX_PENDING) {
      throw new Error('Invalid writer bridge request');
    }
    nextBridge = frame.id;
    let requestId = `${active.id}:bridge:${frame.id}`;
    if (frame.kind === 'tool') {
      const { name, toolCallId } = frame.payload ?? {};
      if (!names.includes(name) || typeof toolCallId !== 'string' || !toolCallId.length || toolCallId.length > 512 ||
          active.toolIds.has(toolCallId)) throw new Error('Invalid or duplicate writer tool call');
      active.toolIds.add(toolCallId);
      requestId = `${active.id}:tool:${toolCallId}`;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([active.controller.signal, controller.signal]);
    const reply = (type, fields) => signal.aborted ? undefined : send(child, type, { id: frame.id, runId: active.id, ...fields });
    const operation = { controller };
    let finished = false;
    let pendingUpdate = false;
    active.pending.set(frame.id, operation);
    operation.done = Promise.resolve().then(async () => {
      let value;
      let error;
      try {
        signal.throwIfAborted();
        value = await handlers[frame.kind](frame.payload, {
          requestId, runId: active.id, sessionId: ready.sessionId, deadline: active.deadline, signal,
          async emit(update) {
            if (finished || pendingUpdate) throw new Error('Writer bridge updates must be awaited in order');
            pendingUpdate = true;
            try { await reply('bridge_update', { value: update }); }
            finally { pendingUpdate = false; }
          },
        });
        if (pendingUpdate) throw new Error('Writer bridge returned with an update pending');
        if (!signal.aborted) encode('bridge_result', { id: frame.id, runId: active.id, ok: true, value });
      } catch { error = 'Host bridge request failed'; }
      finished = true;
      await reply('bridge_result', error === undefined ? { ok: true, value } : { ok: false, error });
    }).finally(() => active.pending.delete(frame.id));
    operation.done.catch(fail);
  }

  child.on('message', wire => {
    if (fatal) return;
    try {
      const frame = decode(wire);
      if (frame.type === 'boot_error') throw new Error(`Writer bootstrap: ${frame.error}`);
      if (frame.type === 'ready') {
        if (ready || frame.nonce !== nonce || frame.configHash !== configHash || frame.pid !== child.pid ||
            frame.pid === process.pid || !samePath(frame.executable, executable) || frame.electron !== Boolean(process.versions.electron) ||
            !/^v\d+\.\d+\.\d+/.test(frame.nodeVersion) || frame.permission !== true ||
            !samePath(frame.sessionFile, layout.file) || typeof frame.sessionId !== 'string' || !frame.sessionId ||
            JSON.stringify(frame.tools?.slice().sort()) !== JSON.stringify(names.slice().sort())) {
          throw new Error('Writer launch attestation mismatch');
        }
        ready = Object.freeze({ pid: frame.pid, executable, nodeVersion: frame.nodeVersion, sessionId: frame.sessionId,
          sessionFile: layout.file, tools: Object.freeze([...frame.tools]), permission: true,
          launchDiagnostics: Object.freeze([...failures]) });
        clearTimeout(startupTimer);
        boot.resolve(ready);
        return;
      }
      if (!ready) throw new Error('Writer frame arrived before handshake');
      if (frame.type === 'response') {
        const command = commands.get(frame.id);
        if (!command) throw new Error('Unexpected writer response');
        commands.delete(frame.id);
        if (frame.ok === true) command.resolve(frame.value);
        else command.reject(new Error(frame.error));
        return;
      }
      const active = run;
      if (!active || frame.runId !== active.id || active.outcome || frame.sessionId !== ready.sessionId) {
        throw new Error('Unexpected writer run frame');
      }
      switch (frame.type) {
        case 'bridge_request': bridge(active, frame); break;
        case 'bridge_cancel': active.pending.get(frame.id)?.controller.abort(); break;
        case 'event': onEvent(frame.event, { runId: active.id, sessionId: ready.sessionId }); break;
        case 'agent_settled': {
          if (!['completed', 'aborted', 'failed'].includes(frame.status)) throw new Error('Invalid writer settlement');
          active.outcome = frame;
          Promise.all([...active.pending.values()].map(operation => operation.done)).then(() => {
            if (fatal) return;
            active.drained = true;
            clearTimeout(active.timer);
            clearTimeout(active.grace);
            const expired = frame.status === 'aborted' && Date.now() >= active.deadline;
            active.resolve({ runId: active.id, sessionId: ready.sessionId,
              status: active.reason ?? (expired ? 'timed_out' : frame.status), error: frame.error });
          }, fail);
          break;
        }
        default: throw new Error('Unexpected writer frame');
      }
    } catch (error) { fail(error); }
  });

  const cancelStartup = () => fail(new Error('Writer startup cancelled'));
  signal?.addEventListener('abort', cancelStartup, { once: true });
  try {
    signal?.throwIfAborted();
    await send(child, 'init', { nonce, config, flags });
    await boot.promise;
  } catch (error) {
    fail(error);
    await closed.promise;
    throw new Error(`${ERROR(error)}${stderr.trim() ? `; ${stderr.trim()}` : ''}`);
  } finally {
    signal?.removeEventListener('abort', cancelStartup);
  }

  function activeRun(runId) {
    if (!run || run.id !== runId) throw new Error('Unknown writer run');
    return run;
  }

  return {
    ready,
    state: () => command('get_state'),
    async prompt(text, { deadline }) {
      if (closing || run || fatal) throw fatal ?? new Error('Writer requires previous run settlement');
      const delay = deadline - Date.now();
      if (!Number.isSafeInteger(deadline) || delay <= 0 || delay >= 2 ** 31 || typeof text !== 'string' || !text.length) {
        throw new Error('Writer prompt requires text and an absolute child run deadline');
      }
      const active = { ...Promise.withResolvers(), id: randomUUID(), deadline, pending: new Map(), toolIds: new Set(),
        controller: new AbortController() };
      encode('command', { id: nextCommand + 1, method: 'prompt', args: { runId: active.id, text, deadline } });
      active.promise.catch(() => {});
      run = active;
      active.timer = setTimeout(() => cancel(active, 'timed_out').catch(() => {}), delay);
      try { return await command('prompt', { runId: active.id, text, deadline }); }
      catch (error) { clearTimeout(active.timer); if (!fatal) run = undefined; throw error; }
    },
    steer(runId, text) {
      const active = activeRun(runId);
      if (active.reason || active.outcome) throw new Error('Writer run no longer accepts steering');
      encode('command', { id: nextCommand + 1, method: 'steer', args: { runId, text } });
      return command('steer', { runId, text });
    },
    abort: runId => cancel(activeRun(runId), 'aborted'),
    async settle(runId) {
      const active = activeRun(runId);
      const outcome = await active.promise;
      if (run === active) run = undefined;
      return outcome;
    },
    close() {
      closing ??= (async () => {
        try {
          if (run && !fatal) await cancel(run, 'aborted');
          if (!fatal) await command('shutdown');
        } catch (error) { fail(error); }
        const timer = setTimeout(() => fail(new Error('Writer shutdown timed out')), abortGraceMs);
        try {
          const exit = await closed.promise;
          if (run) await Promise.allSettled([...run.pending.values()].map(operation => operation.done));
          if (fatal) throw fatal;
          return exit;
        } finally { clearTimeout(timer); await layout.release(); }
      })();
      return closing;
    },
  };
}