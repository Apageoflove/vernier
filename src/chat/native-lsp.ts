/** A single-document LSP connection. Every request and publication belongs to this child generation. */
import { spawn } from 'node:child_process';
import { minimalChildEnv } from './child-env.ts';
import { killProcessTree } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/utils/shell.js';
const MAX_FRAME = 4 * 1024 * 1024;
type Message = Record<string, any>;
type Publication = {
  diagnostics: Message[];
  versioned: boolean;
};
// A noisy server can send hundreds of hints before the single failing diagnostic.
// Keep source order within each severity and bound serialized details, not the search.
export function diagnosticWindow(rows:readonly Message[]) {
  const errors:Message[]=[],rest:Message[]=[];
  for(const row of rows){
    if(!row||typeof row.message!=='string')throw Error('invalid LSP diagnostic');
    const bucket=row.severity===1?errors:rest;
    if(bucket.length<200)bucket.push(row);
  }
  return [...errors,...rest].slice(0,200).map(d=>({
    message:d.message.slice(0,4096),range:d.range,severity:d.severity,source:d.source,code:d.code,
  }));
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((accept, decline) => { resolve = accept; reject = decline; });
  return { promise, resolve, reject };
}
function waiter<T>(ms: number, label: string) {
  const gate = deferred<T>();
  const timer = setTimeout(() => gate.reject(Error(`${label} timeout`)), ms);
  return { ...gate, promise: gate.promise.finally(() => clearTimeout(timer)) };
}
export function startLanguageServer(entry: string, cwd: string, timeout: number) {
  // The server keeps its own state under cwd, but its temp and cache never leave the F drive.
  const env: NodeJS.ProcessEnv = minimalChildEnv({ HOME: cwd, USERPROFILE: cwd, XDG_CACHE_HOME: cwd, XDG_CONFIG_HOME: cwd, XDG_DATA_HOME: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, ELECTRON_RUN_AS_NODE: "1" });
  const child = spawn(process.execPath, [entry, '--stdio'], { cwd, env, stdio: 'pipe', windowsHide: true, detached: process.platform !== 'win32' });
  // ChildProcess.close includes stdio EOF, which can outlive the server process.
  const exited = deferred<void>();
  let processEnded = false;
  function finishProcess(error: Error) {
    processEnded = true;
    fail(error);
    exited.resolve();
  }
  async function waitForExit(ms: number) {
    if (processEnded) return true;
    const deadline = waiter<void>(ms, 'language server exit');
    exited.promise.then(deadline.resolve);
    try { await deadline.promise; return true; } catch { return false; }
  }
  let buffer = Buffer.alloc(0), next = 0, initialized = false, closing = false;
  let failure: Error | undefined, shutdown: Promise<void> | undefined;
  const requests = new Map<number, ReturnType<typeof waiter<Message | null>>>();
  let document: {
    uri: string;
    text: string;
    version: number;
    firstOpen: boolean;
    result?: Publication;
  } | undefined;
  let publication: ReturnType<typeof waiter<Publication>> | undefined;
  let syncKind = 0;
  function fail(error: Error) {
    failure ??= error;
    for (const request of requests.values())
      request.reject(failure);
    publication?.reject(failure);
  }
  child.stderr.resume();
  child.once('error', error => {
    if (child.pid === undefined) finishProcess(error);
    else fail(error);
  });
  child.stdin.on('error', fail);
  child.once('exit', () => finishProcess(Error('language server exited')));
  function send(message: Message) {
    if (failure)
      throw failure;
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
    child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
  }
  async function request(method: string, params?: Message, ms = timeout) {
    const id = ++next, reply = waiter<Message | null>(ms, method);
    requests.set(id, reply);
    try {
      send({ id, method, params });
    }
    catch (error) {
      reply.reject(error);
    }
    try {
      return await reply.promise;
    }
    finally {
      requests.delete(id);
    }
  }
  function receive(msg: Message) {
    if (msg.jsonrpc !== '2.0')
      throw Error('invalid JSON-RPC version');
    if (typeof msg.method !== 'string') {
      const req = requests.get(msg.id);
      if (msg.error)
        req?.reject(Error(`language server request failed (${msg.error.code})`));
      else
        req?.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined) {
      if (msg.method === 'workspace/configuration' && Array.isArray(msg.params?.items))
        send({ id: msg.id, result: msg.params.items.map(() => null) });
      else
        send({ id: msg.id, error: { code: -32601, message: 'Unsupported client method' } });
      return;
    }
    if (closing || msg.method !== 'textDocument/publishDiagnostics' || !document)
      return;
    const { uri, version, diagnostics } = msg.params ?? {};
    if (uri !== document.uri || (version != null && version !== document.version) || !Array.isArray(diagnostics))
      return;
    // A versionless event on a reused stream cannot be correlated with an edit.
    if (version == null && !document.firstOpen)
      return;
    const result = { versioned: version != null, diagnostics: diagnosticWindow(diagnostics) };
    document.result = result;
    publication?.resolve(result);
  }
  child.stdout.on('data', (chunk: Buffer) => {
    if (failure)
      return;
    try {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end > 8192 || (end < 0 && buffer.length > 8192))
          throw Error('invalid LSP header');
        if (end < 0)
          break;
        const lengths = [...buffer.subarray(0, end).toString('ascii').matchAll(/^Content-Length:\s*(\d+)\s*$/gim)];
        const length = Number(lengths[0]?.[1]);
        if (lengths.length !== 1 || length < 1 || length > MAX_FRAME)
          throw Error('invalid LSP content length');
        const start = end + 4;
        if (buffer.length < start + length)
          break;
        receive(JSON.parse(buffer.subarray(start, start + length).toString('utf8')));
        buffer = buffer.subarray(start + length);
      }
    }
    catch (error) {
      fail(error instanceof Error ? error : Error('invalid LSP message'));
      void close().catch(fail);
    }
  });
  async function initialize() {
    const result = await request('initialize', { processId: process.pid, rootUri: null, workspaceFolders: null, capabilities: { textDocument: { publishDiagnostics: { versionSupport: true } }, workspace: { configuration: true } }, initializationOptions: { provideFormatter: false, handledSchemaProtocols: [] } });
    const sync = result?.capabilities?.textDocumentSync;
    syncKind = typeof sync === 'number' ? sync : sync?.change;
    if (![1, 2].includes(syncKind) || sync?.openClose === false)
      throw Error('language server does not support document synchronization');
    send({ method: 'initialized', params: {} });
    initialized = true;
  }
  async function diagnose(uri: string, languageId: string, text: string, version: number) {
    if (!initialized)
      await initialize();
    if (document?.version === version && document.uri === uri && document.text !== text)
      throw Error('document changed without an LSP version increment');
    if (document?.version === version && document.uri === uri && document.result)
      return document.result;
    const previous = document;
    document = { uri, text, version, firstOpen: !previous };
    const waiting = waiter<Publication>(timeout, 'publishDiagnostics');
    publication = waiting;
    try {
      if (!previous)
        send({ method: 'textDocument/didOpen', params: { textDocument: { uri, version, languageId, text } } });
      else {
        const lines = previous.text.split(/\r\n|\r|\n/);
        const range = syncKind === 2 ? { start: { line: 0, character: 0 }, end: { line: lines.length - 1, character: lines.at(-1)!.length } } : undefined;
        send({ method: 'textDocument/didChange', params: { textDocument: { uri, version }, contentChanges: [{ range, text }] } });
      }
    }
    catch (error) {
      waiting.reject(error);
    }
    try {
      await waiting.promise;
      return document.result!;
    }
    finally {
      publication = undefined;
    }
  }
  function close() {
    if (shutdown)
      return shutdown;
    closing = true;
    shutdown = (async () => {
      const cancelled = Error('language server closed');
      for (const request of requests.values()) request.reject(cancelled);
      publication?.reject(cancelled);
      if (initialized && !failure) {
        try {
          if (document)
            send({ method: 'textDocument/didClose', params: { textDocument: { uri: document.uri } } });
          await request('shutdown', undefined, 400);
          send({ method: 'exit' });
        }
        catch { /* the server is killed below when a graceful shutdown fails */ }
      }
      try {
        child.stdin.end();
        if (await waitForExit(400)) return;
        if (!processEnded && child.pid) killProcessTree(child.pid);
        if (await waitForExit(1500)) return;
        if (!processEnded) child.kill('SIGKILL');
        if (!await waitForExit(400)) throw Error('Language server exit could not be confirmed');
      } finally {
        fail(cancelled);
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
      }
    })();
    return shutdown;
  }
  return { diagnose, close, reusable(uri: string, version: number) { return !closing && !failure && (!document || (document.uri === uri && (document.version === version || document.result?.versioned === true))); } };
}
