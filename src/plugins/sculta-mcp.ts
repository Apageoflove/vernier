// One pinned, per-scene stdio MCP connection. No fallback spawn, HTTP, SDK or shell.
import type { RestrictedChild as ChildProcessWithoutNullStreams } from './restricted-process.ts';
import { mkdtempSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { checkGeometry, digest, pipeSource, regular, rejectDiagnostic, safeDirectory, type ScultaUnit } from './sculta-checks.ts';
import { validateGlb, validatePng } from './sculta-artifacts.ts';

export interface ScultaProcess {
  executable: string; args: string[]; cwd: string; env: Record<string, string>; signal: AbortSignal;
}
/** The host must deny network, descendants and unrelated files, and set process resource limits. */
export type ScultaLaunch = (spec: ScultaProcess) => ChildProcessWithoutNullStreams;
export interface ScultaEngine {
  node: { path: string; sha256: string }; packageDir: string; version: string;
  launch: ScultaLaunch; timeoutMs?: number;
}
export interface ScultaDiagnostics { inspection: string; lint: string; engineRevision: number }
const protocol = '2024-11-05';
// Include the mandatory static bridge import in integrity verification. Never expose that export type.
const pins = {
  'package.json': 'ed7fa2ec1a215048500ecc644c008154f466f1b759b74d8957a1fda13852e694',
  'bin/sculta-mcp.mjs': 'e87ba71789b8b8f676a3424e2a2fcc6fecf62d0dee52cecae3ee0b5a47e52333',
  'bin/blend-bridge.mjs': '9f8b418bbf7d0de92163ad35a6faa56eee1bb7aea4526274c2a24229baa4d327',
  'lib/index.mjs': 'eecd38c5bc1cb002d975226c5b183742c88e2f9a5ef33950736a6eb42202dc48',
  'lib/edge.mjs': 'b574a9d5308c22339c494366ed87b747cd96a2fd8945eb0ec1d7c33252fb29ec',
  'wasm/sculta.wasm': '99728b5e7cccdb0b49d97c7e4a3a3cc87de1f0144f1cde79ea4b8bb22e640945',
};
export const scultaIdentity = Object.freeze({version:'0.4.6', protocol, packageSha256:digest(JSON.stringify(pins)),
  wasmSha256:pins['wasm/sculta.wasm']});

/** Verify the local runtime and every module reachable from the selected MCP entry. */
function launchSpec(engine: ScultaEngine, cwd: string, signal: AbortSignal): ScultaProcess {
  try {
    const pkg = safeDirectory(engine.packageDir, true);
    const node = engine.node.path;
    if (engine.version !== scultaIdentity.version || !/^[ef]:[\\/]/iu.test(node) || basename(node).toLowerCase() !== 'node.exe'
      || digest(regular(node, 256 * 1024 * 1024, true)) !== engine.node.sha256.toLowerCase()) throw Error();
    for (const [file, expected] of Object.entries(pins))
      if (digest(regular(join(pkg, file), 4 * 1024 * 1024, true)) !== expected) throw Error();
    const env: Record<string,string> = { HARNESS_PROTECT_SYSTEM_DRIVE: '1', NODE_DISABLE_COMPILE_CACHE: '1' };
    for (const key of ['HOME','USERPROFILE','APPDATA','LOCALAPPDATA','TEMP','TMP','TMPDIR','XDG_CACHE_HOME','npm_config_cache'])
      env[key] = cwd;
    const args = ['--permission', '--allow-fs-read=' + pkg, '--allow-fs-read=' + cwd, '--allow-fs-write=' + cwd,
      join(pkg, 'bin/sculta-mcp.mjs'), '--root', cwd];
    return {executable:resolve(node), args, cwd, env, signal};
  } catch { throw Error('untrusted_engine'); }
}

/** Check session-specific selectors before putting them on the wire. */
function checkPart(part: string) {
  if (typeof part !== 'string' || !/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/u.test(part)) throw Error('invalid_part');
}

interface Pending { id: number; finish: (error?: Error, data?: unknown) => void }

/** Single in-flight RPC, bounded newline framing and fail-closed child lifetime. */
export class ScultaMcp {
  #seq = 0;
  #pending?: Pending;
  #chunks: Buffer[] = [];
  #length = 0;
  #life = new AbortController();
  #child: ChildProcessWithoutNullStreams;
  #cwd: string;
  #timeout: number;
  #revision = 0;

  /** Attach stream listeners before sending the first request. */
  private constructor(engine: ScultaEngine, cwd: string) {
    this.#cwd = cwd;
    this.#timeout = engine.timeoutMs ?? 5000;
    if (!Number.isInteger(this.#timeout) || this.#timeout < 1 || this.#timeout > 30000) throw Error('invalid_timeout');
    const child = this.#child = engine.launch(launchSpec(engine, cwd, this.#life.signal));
    const fail = () => this.close();
    child.on('error', fail).once('exit', fail).once('close', fail);
    child.stdin.on('error', fail);
    child.stderr.on('error', fail).resume();
    child.stdout.on('error', fail).once('end', fail).on('data', (chunk: Buffer) => this.#read(chunk));
  }

  /** Allocate an empty working root for this connection only after explicit host selection. */
  static async open(engine: ScultaEngine, scene: string, signal: AbortSignal): Promise<ScultaMcp> {
    if (typeof engine?.launch !== 'function') throw Error('isolation_required');
    if (signal.aborted) throw Error('cancelled');
    const cwd = safeDirectory(mkdtempSync(join(safeDirectory(scene), 'mcp-')));
    const client = new ScultaMcp(engine, cwd);
    try {
      const hello = await client.#rpc('initialize', {protocolVersion:protocol, capabilities:{},
        clientInfo:{name:'trutina', version:'1'}}, signal);
      if (hello?.protocolVersion !== protocol || hello.serverInfo?.name !== 'sculta-mcp'
        || hello.serverInfo.version !== engine.version || !hello.capabilities?.tools) throw Error('protocol_mismatch');
      client.#child.stdin.write(JSON.stringify({jsonrpc:'2.0', method:'notifications/initialized'}) + '\n');
      const list = await client.#rpc('tools/list', {}, signal);
      if (!Array.isArray(list?.tools) || list.tools.map((x: {name:string}) => x.name).sort().join() !== 'eval,export,inspect,tx')
        throw Error('protocol_mismatch');
      return client;
    } catch (err) { client.close(); throw err; }
  }

  /** A crashed or cancelled child must never be reused. */
  get closed() { return this.#life.signal.aborted; }

  /** End stdin and escalate if the isolated engine is blocked inside WASM. */
  close(reason = 'process_closed') {
    if (this.closed) return;
    this.#pending?.finish(Error(reason));
    this.#life.abort();
    this.#child.stdin.end();
    const child = this.#child;
    if (child.exitCode === null && child.signalCode === null) {
      const timer = setTimeout(() => { child.kill('SIGKILL'); }, 150);
      timer.unref();
      child.once('close', () => clearTimeout(timer));
    }
  }

  /** Consume precisely one bounded response for the matching integer request ID. */
  #read(chunk: Buffer) {
    if (this.closed) return;
    this.#length += chunk.length;
    if (!this.#pending || this.#length > 8 * 1024 * 1024) return this.close('protocol_error');
    const end = chunk.indexOf(10);
    this.#chunks.push(chunk);
    if (end < 0) return;
    try {
      const msg = JSON.parse(Buffer.concat(this.#chunks).toString('utf8'));
      this.#chunks = [];
      this.#length = 0;
      if (end !== chunk.length - 1 || msg.jsonrpc !== '2.0' || msg.id !== this.#pending.id || msg.error || !msg.result)
        throw Error();
      this.#pending.finish(undefined, msg.result);
    } catch { this.close('protocol_error'); }
  }

  /** Bind cancellation and a deadline to each RPC, including initial negotiation. */
  #rpc(method: string, params: object, signal: AbortSignal): Promise<any> {
    if (signal.aborted) { this.close(); throw Error('cancelled'); }
    if (this.closed || this.#pending) throw Error('process_closed');
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      const cancel = () => this.close('cancelled');
      const timer = setTimeout(() => this.close('mcp_timeout'), this.#timeout);
      signal.addEventListener('abort', cancel, {once:true});
      this.#pending = {id, finish: (error, data) => {
        this.#pending = undefined;
        signal.removeEventListener('abort', cancel);
        clearTimeout(timer);
        if (error) reject(error); else resolve(data);
      }};
      try { this.#child.stdin.write(JSON.stringify({jsonrpc:'2.0', id, method, params}) + '\n'); }
      catch { this.close(); }
    });
  }

  /** The four official tools stay private. Never relay client-supplied paths or raw error messages. */
  async #call(name: 'eval' | 'inspect' | 'export' | 'tx', args: object, signal: AbortSignal) {
    const r = await this.#rpc('tools/call', {name, arguments:args}, signal);
    const text: string = r.content?.[0]?.text;
    if (r.content?.[0]?.type !== 'text' || typeof text !== 'string' || text.length > 262144) throw Error('protocol_error');
    if (/boolean_approximate/iu.test(text)) throw Error('boolean_approximate');
    if (r.isError !== false || /^ERR:/mu.test(text)) throw Error(name + '_failed');
    return {text, image:r.content[1]};
  }

  /** Save the pre-edit engine checkpoint, then insist on a new strictly linted revision. */
  async apply(script: string, unit: ScultaUnit, signal: AbortSignal, onEval?: () => void): Promise<ScultaDiagnostics> {
    const code = pipeSource(script, unit);
    await this.checkpoint(signal);
    onEval?.();
    const reply = await this.#call('eval', {code, strict:true}, signal);
    if (!reply.text.startsWith('OK ')) throw Error('eval_failed');
    const result = await this.inspect(unit, signal);
    rejectDiagnostic(reply.text);
    if (result.engineRevision !== this.#revision + 1) throw Error('stale_revision');
    this.#revision = result.engineRevision;
    return result;
  }

  /** In-memory checkpoints supplement immutable durable host revisions. */
  async checkpoint(signal: AbortSignal) {
    const result = await this.#call('tx', {action:'checkpoint',tag:'trutina'}, signal);
    if (!result.text.startsWith("OK checkpoint 'trutina' saved")) throw Error('checkpoint_failed');
  }

  /** Check both independently generated observations instead of trusting eval success. */
  async inspect(unit: ScultaUnit, signal: AbortSignal, exported = false): Promise<ScultaDiagnostics> {
    const inspection = (await this.#call('inspect', {}, signal)).text;
    const lint = (await this.#call('inspect', {lint:true}, signal)).text;
    const engineRevision = checkGeometry(inspection, lint, unit, exported);
    return {inspection, lint, engineRevision};
  }

  /** Retrieve one bounded part description without exposing topic or tool injection. */
  async inspectPart(part: string, signal: AbortSignal) {
    checkPart(part);
    const {text} = await this.#call('inspect', {part}, signal);
    if (!text.startsWith('- ' + part + ': ')) throw Error('invalid_part');
    rejectDiagnostic(text);
    return text;
  }

  /** Export only a fresh inline-matched quad preview and a self-contained binary scene. */
  async export(unit: ScultaUnit, size: number, signal: AbortSignal, part?: string) {
    if (!Number.isInteger(size) || size < 128 || size > 1024 || size % 2) throw Error('invalid_size');
    if (part !== undefined) checkPart(part);
    const dir = safeDirectory(mkdtempSync(join(safeDirectory(this.#cwd), 'r' + this.#revision + '-')));
    const paths = ['quad.png','scene.glb'].map(name => join(basename(dir), name));
    const {text,image} = await this.#call('export', {paths, size, view:'quad', ...(part ? {part} : {scene:true})}, signal);
    const diagnostics = await this.inspect(unit, signal, true);
    if (diagnostics.engineRevision !== this.#revision || !text.startsWith('OK rendered ') || !text.includes('\nOK exported '))
      throw Error('stale_export');
    const png = regular(join(dir, 'quad.png'), 5 * 1024 * 1024);
    const glb = regular(join(dir, 'scene.glb'), 32 * 1024 * 1024);
    if (image?.type !== 'image' || image.mimeType !== 'image/png' || image.data !== png.toString('base64'))
      throw Error('preview_mismatch');
    validatePng(png, size);
    validateGlb(glb, unit);
    return {png, glb, diagnostics};
  }
}
