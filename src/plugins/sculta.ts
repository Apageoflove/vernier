// Host-facing offline Sculta adapter: one serial lease per scene with verified crash replay.
import { digest, pipeSource } from './sculta-checks.ts';
import { ScultaMcp, type ScultaEngine } from './sculta-mcp.ts';
import { ScultaStore, identifier, type ScultaRevision, type ScultaScene } from './sculta-store.ts';

export { scultaIdentity } from './sculta-mcp.ts';
export type { ScultaEngine, ScultaLaunch, ScultaProcess, ScultaDiagnostics } from './sculta-mcp.ts';
export type { ScultaRevision, ScultaFile } from './sculta-store.ts';
export type { ScultaUnit } from './sculta-checks.ts';

export type ScultaStep = 'load' | 'replay' | 'checkpoint' | 'evaluate' | 'inspect' | 'preview' | 'export' | 'verify' | 'commit';
export interface ScultaOptions extends ScultaScene {
  engine: ScultaEngine; size?: number; idleMs?: number; onProgress?: (step: ScultaStep, jobId: string) => void;
}
export interface ScultaRequest { sceneId: string; jobId: string; baseRevision: number; signal?: AbortSignal }
export interface ScultaEval extends ScultaRequest { script: string; size?: number }
export interface ScultaInspect extends ScultaRequest { part?: string }
export interface ScultaExport extends ScultaInspect { formats?: readonly ('png' | 'glb')[]; size?: number }
export interface ScultaTx extends ScultaRequest {
  action: 'checkpoint' | 'undo' | 'reset' | 'rollback'; targetRevision?: number;
}

const tails = new Map<string, Promise<void>>();
type State = ScultaRevision | undefined;

/** Only allow known request fields; never silently ignore raw paths or engine overrides. */
function fields(request: ScultaRequest, allowed: string[]) {
  const keys = ['sceneId','jobId','baseRevision','signal', ...allowed];
  if (!request || Object.keys(request).some(k => !keys.includes(k)) || !identifier(request.jobId)
    || !Number.isSafeInteger(request.baseRevision) || request.baseRevision < 0
    || (request.signal !== undefined && !(request.signal instanceof AbortSignal))) throw Error('invalid_request');
}

/** Quad views require a bounded even side length. */
function checkedSize(size: number) {
  if (!Number.isInteger(size) || size < 128 || size > 1024 || size % 2) throw Error('invalid_size');
  return size;
}

/** Bind one explicit host-selected installation and project scene. Raw paths remain host-only. */
export class ScultaAdapter {
  #config: ScultaOptions;
  #store: ScultaStore;
  #client?: ScultaMcp;
  #loaded?: string;
  #life = new AbortController();
  #idle?: NodeJS.Timeout;
  #readOnly = false;

  /** Construction does not read the engine or start a process. */
  constructor(options: ScultaOptions) {
    if (typeof options?.engine?.launch !== 'function') throw Error('isolation_required');
    const idleMs = options.idleMs ?? 60000;
    if (!Number.isInteger(idleMs) || idleMs < 1 || idleMs > 3600000) throw Error('invalid_timeout');
    this.#config = {...options, idleMs, size:checkedSize(options.size ?? 512),
      engine:{...options.engine, node:{...options.engine.node}}};
    this.#store = new ScultaStore(this.#config);
  }

  /** The revision is the host's monotonic commit number, not the engine's volatile counter. */
  get revision() { return this.#store.latest(); }

  /** Local host-only verified history remains available after replay divergence. */
  read(revision = this.revision) { return this.#store.read(revision); }

  /** Stop queued and running work; a new adapter can reopen the same committed scene. */
  close() {
    this.#life.abort();
    this.#discard();
  }

  /** Release a possibly poisoned session without touching durable state. */
  #discard() {
    clearTimeout(this.#idle);
    this.#client?.close();
    this.#client = undefined;
    this.#loaded = undefined;
  }

  /** Emit real steps only. No synthetic percentages and no mutable engine references. */
  #notify(step: ScultaStep, jobId: string) {
    this.#config.onProgress?.(step, jobId);
  }

  /** Serialize by canonical directory across all adapters in this host. Check revision at dequeue. */
  async #run<T>(request: ScultaRequest, work: (current: State, signal: AbortSignal) => Promise<T>): Promise<T> {
    if (request.sceneId !== this.#config.sceneId) throw Error('invalid_scene');
    const signal = AbortSignal.any([this.#life.signal, ...(request.signal ? [request.signal] : [])]);
    if (signal.aborted) throw Error('cancelled');
    const key = this.#store.scene.toLowerCase();
    let cancel!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(Error('cancelled'));
      signal.addEventListener('abort', cancel, {once:true});
    });
    const result = (tails.get(key) ?? Promise.resolve()).then(async () => {
      if (signal.aborted) throw Error('cancelled');
      if (this.#readOnly) throw Error('read_only');
      if (request.baseRevision !== this.revision) throw Error('stale_revision');
      clearTimeout(this.#idle);
      try {
        this.#notify('load', request.jobId);
        const current = request.baseRevision ? this.read(request.baseRevision) : undefined;
        return await work(current, signal);
      } catch (err) {
        // This also rolls back successful eval followed by failed lint, export or disk checks.
        this.#discard();
        throw err;
      } finally {
        if (this.#client) this.#idle = setTimeout(() => this.#discard(), this.#config.idleMs).unref();
      }
    });
    const tail = result.then(() => {}, () => {});
    tails.set(key, tail);
    void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    try { return await Promise.race([result, aborted]); }
    finally { signal.removeEventListener('abort', cancel); }
  }

  /** Rebuild volatile geometry from edit boundaries and compare the actual serialized mesh. */
  async #session(state: State, signal: AbortSignal, jobId: string) {
    if (this.#client && !this.#client.closed && this.#loaded === state?.manifest.sha256) return this.#client;
    this.#discard();
    const {engine, unit} = this.#config;
    const client = this.#client = await ScultaMcp.open(engine, this.#store.scene, signal);
    if (state?.scripts.length) {
      this.#notify('replay', jobId);
      for (const script of state.scripts) await client.apply(script, unit, signal);
      const out = await client.export(unit, state.size, signal);
      if (digest(out.glb) !== state.glb?.sha256 || digest(out.png) !== state.png?.sha256) {
        this.#readOnly = true;
        throw Error('replay_mismatch');
      }
    }
    this.#loaded = state?.manifest.sha256;
    return client;
  }

  /** Execute only strict host-unit Pipe, then check lint and both artifacts before commit. */
  async eval(input: ScultaEval) {
    const req = {...input};
    fields(req, ['script','size']);
    pipeSource(req.script, this.#config.unit);
    const size = checkedSize(req.size === undefined ? this.#config.size! : req.size);
    return this.#run(req, async (current, signal) => {
      const scripts = [...(current?.scripts ?? []), req.script];
      if (scripts.length > 64 || Buffer.byteLength(scripts.join('\n')) > 262120) throw Error('scene_limit');
      const client = await this.#session(current, signal, req.jobId);
      this.#notify('checkpoint', req.jobId);
      await client.apply(req.script, this.#config.unit, signal, () => this.#notify('evaluate', req.jobId));
      this.#notify('inspect', req.jobId);
      this.#notify('preview', req.jobId);
      const out = await client.export(this.#config.unit, size, signal);
      this.#notify('verify', req.jobId);
      this.#notify('commit', req.jobId);
      if (signal.aborted) throw Error('cancelled');
      const revision = this.#store.commit(req.baseRevision, req.jobId, 'eval', scripts, size, out);
      this.#loaded = revision.manifest.sha256;
      return revision;
    });
  }

  /** Request fresh diagnostics and optional part features for the current version. */
  async inspect(input: ScultaInspect) {
    const req = {...input};
    fields(req, ['part']);
    return this.#run(req, async (current, signal) => {
      if (!current?.glb) throw Error('empty_scene');
      const client = await this.#session(current, signal, req.jobId);
      this.#notify('inspect', req.jobId);
      const diagnostics = await client.inspect(this.#config.unit, signal);
      if (diagnostics.engineRevision !== current.scripts.length) throw Error('stale_revision');
      const part = req.part === undefined ? undefined : await client.inspectPart(req.part, signal);
      return {revision:current.revision, jobId:req.jobId, diagnostics, part};
    });
  }

  /** Return verified bytes to the authorized broker; never export directly to a caller path. */
  async export(input: ScultaExport) {
    const req = {...input};
    fields(req, ['part','formats','size']);
    const formats = req.formats === undefined ? ['png','glb'] : req.formats;
    if (!Array.isArray(formats) || !formats.length || formats.length > 2 || [...formats].some(f => f !== 'png' && f !== 'glb'))
      throw Error('invalid_format');
    const png = formats.includes('png'), glb = formats.includes('glb');
    const size = checkedSize(req.size === undefined ? this.#config.size! : req.size);
    return this.#run(req, async (current, signal) => {
      if (!current?.glb) throw Error('empty_scene');
      const client = await this.#session(current, signal, req.jobId);
      this.#notify('export', req.jobId);
      const out = await client.export(this.#config.unit, size, signal, req.part);
      if (req.part === undefined && digest(out.glb) !== current.glb.sha256) throw Error('stale_export');
      return {revision:current.revision, jobId:req.jobId, diagnostics:out.diagnostics,
        png:png ? out.png : undefined, glb:glb ? out.glb : undefined};
    });
  }

  /** Restore by verified replay; old revision numbers never become writable again. */
  async tx(input: ScultaTx) {
    const req = {...input};
    fields(req, ['action','targetRevision']);
    if (!['checkpoint','rollback','undo','reset'].includes(req.action)
      || (req.action === 'rollback' ? !Number.isSafeInteger(req.targetRevision) || req.targetRevision! < 1
        || req.targetRevision! >= req.baseRevision : req.targetRevision !== undefined)) throw Error('invalid_transaction');
    return this.#run(req, async (current, signal) => {
      if (!current) throw Error('empty_scene');
      if (req.action === 'checkpoint') {
        const client = await this.#session(current, signal, req.jobId);
        await client.checkpoint(signal);
        return current;
      }
      const target = req.action === 'rollback' ? req.targetRevision! : req.action === 'undo' ? current.revision - 1 : 0;
      const state = target ? this.read(target) : undefined;
      this.#discard();
      const size = state?.size ?? this.#config.size!;
      const client = state?.glb ? await this.#session(state, signal, req.jobId) : undefined;
      const out = client ? await client.export(this.#config.unit, size, signal) : undefined;
      if (signal.aborted) throw Error('cancelled');
      const restored = this.#store.commit(current.revision, req.jobId, req.action, state?.scripts ?? [], size, out);
      this.#loaded = restored.manifest.sha256;
      return restored;
    });
  }
}
