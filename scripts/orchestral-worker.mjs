// One short-lived, secret-free Orchestral node. The host alone owns bytes and provider access.
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const hex = /^[0-9a-f]{64}$/;
const limit = 16384;

/** Bound memory before decoding JSON; only the host's private stdin is accepted. */
async function* frames() {
  let data = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    data = Buffer.concat([data, chunk]);
    for (let i; (i = data.indexOf(10)) >= 0;) {
      if (i > limit) throw Error('oversize');
      yield JSON.parse(data.subarray(0, i).toString('utf8'));
      data = data.subarray(i + 1);
    }
    if (data.length > limit) throw Error('oversize');
  }
  if (data.length) throw Error('partial');
}

/** Persist only runtime metadata in this shot's private working directory. */
function ledger(db, { nextJobState, mintNext }) {
  db.exec(`PRAGMA busy_timeout=1000;
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, k TEXT NOT NULL, status TEXT NOT NULL, doc TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS canonical ON jobs(k) WHERE status IN ('queued','running','done');
    CREATE TABLE IF NOT EXISTS assets(ctx TEXT, id TEXT, handle TEXT, doc TEXT,
      PRIMARY KEY(ctx,id), UNIQUE(ctx,handle));`);
  /** Keep lookup and mutation inside one writer transaction across processes. */
  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  /** Return a defensive snapshot of one stored document. */
  function read(sql, ...args) {
    const row = db.prepare(sql).get(...args);
    return row ? JSON.parse(row.doc) : null;
  }
  const get = id => read('SELECT doc FROM jobs WHERE id=?', id);
  const find = key => read("SELECT doc FROM jobs WHERE k=? AND status IN ('queued','running','done')", key);
  /** Insert a new canonical job or return the existing owner. */
  function insert(job, dedupe) {
    return transaction(() => {
      const old = dedupe && find(job.idempotencyKey);
      if (old) return old;
      db.prepare('INSERT INTO jobs VALUES (?,?,?,?)').run(job.id, job.idempotencyKey, job.status, JSON.stringify(job));
      return job;
    });
  }
  /** Only Orchestral's legal state transitions may win a cancellation race. */
  function change(id, patch, expected) {
    return transaction(() => {
      const old = get(id);
      if (!old) throw Error('JOB_NOT_FOUND');
      if (expected && old.status !== expected) return false;
      const next = { ...old, ...patch };
      if (!nextJobState(old.status, next.status).ok) throw Error('JOB_STORE_ILLEGAL_TRANSITION');
      return db.prepare('UPDATE jobs SET status=?,doc=? WHERE id=? AND status=?')
        .run(next.status, JSON.stringify(next), id, old.status).changes === 1;
    });
  }
  const store = {
    insert: async job => { insert(job, false); },
    insertIfAbsent: async job => insert(job, true),
    get: async id => get(id),
    findByIdempotencyKey: async key => find(key),
    update: async (id, patch) => { change(id, patch); },
    conditionalUpdate: async (id, patch, expected) => change(id, patch, expected),
    /** Restrict each query to the requested runtime/session filters. */
    async query(filter = {}) {
      return db.prepare('SELECT doc FROM jobs').all().map(row => JSON.parse(row.doc)).filter(j =>
        (!filter.status || filter.status.includes(j.status)) && (!filter.patternId || j.patternId === filter.patternId)
        && (!filter.sessionId || j.sessionId === filter.sessionId) && (!filter.since || j.createdAt >= filter.since));
    },
  };
  const assets = {
    /** This single-pattern runtime only records validated, referenceable video products. */
    async record(ctx, ann) {
      return transaction(() => {
        const old = read('SELECT doc FROM assets WHERE ctx=? AND id=?', ctx, ann.assetId);
        if (old) return old;
        const priorCount = db.prepare('SELECT COUNT(*) AS n FROM assets WHERE ctx=?').get(ctx).n;
        const { handle, seq } = mintNext({ priorCount, modality: ann.modality, assetId: ann.assetId });
        const row = { ...ann, handle, seq, contextId: ctx, referenceable: true, createdAt: Date.now() };
        db.prepare('INSERT INTO assets VALUES (?,?,?,?)').run(ctx, ann.assetId, handle, JSON.stringify(row));
        return row;
      });
    },
    /** Recover references without loading any provider URLs or media bytes. */
    async listContext(ctx, filter = {}) {
      return db.prepare('SELECT doc FROM assets WHERE ctx=? ORDER BY rowid').all(ctx)
        .map(r => JSON.parse(r.doc)).filter(a => !filter.origins || filter.origins.includes(a.origin));
    },
  };
  return { store, assets };
}

/** Register just one real atomic pattern and bind its call to a single host receipt. */
async function execute(api, db) {
  const input = frames();
  const { value: start } = await input.next();
  const { requestId, prompt, modelId } = start;
  if (start.v !== 1 || start.kind !== 'start' || start.seq !== 1 || !hex.test(requestId)
    || typeof prompt !== 'string' || !prompt.trim() || typeof modelId !== 'string' || !modelId || modelId.length > 240)
    throw Error('bad request');
  const { store, assets } = ledger(db, api);
  const registry = new api.PatternRegistry();
  const pattern = api.createTextToVideoPattern();
  registry.register(pattern);
  let seq = 0, runtimeId, observed;
  const send = (kind, extra = {}) => process.stdout.write(JSON.stringify({ v: 1, requestId, seq: ++seq, kind, runtimeId, ...extra }) + '\n');
  /** Never transmit a prompt, key, file path or URL from a child back to the connector. */
  async function call(effective, ctx, events) {
    if (effective.prompt !== prompt || !runtimeId || seq !== 0) throw Error('unexpected dispatch');
    const time = Date.now();
    send('dispatch');
    const { value: ack } = await input.next();
    if (ack?.v !== 1 || ack.requestId !== requestId || ack.seq !== 2) throw Error('bad receipt');
    if (ack.kind === 'cancel') {
      await runtime.cancelJob(runtimeId);
      throw Error('cancelled');
    }
    if (ctx.signal.aborted || ack.kind !== 'asset' || !hex.test(ack.assetId)) throw Error('bad asset');
    const asset = await assets.record(requestId, { assetId: ack.assetId, modality: 'video', origin: 'workflow', batchId: runtimeId });
    events.onArtifact({ kind: 'video', uri: 'urn:sha256:' + asset.assetId, mime: 'video/mp4' });
    return { output: { modality: 'video', assets: [{ modality: 'video', assetId: asset.assetId }],
      latencyMs: Math.max(0, Date.now() - time), provider: 'host', model: modelId, cost: null } };
  }
  const model = { provider: 'host', modelId, capabilities: [pattern.id], inputs: ['text'], outputs: ['video'], tags: [], call };
  const router = api.createDefaultCapabilityRouter({ getModels: cap => cap === pattern.id ? [model] : [] });
  /** Subscribe before dispatch. Deduplicated rows do not run onJobCreated. */
  function subscribe(id) {
    runtimeId = id;
    runtime.subscribe(id, ev => { if (ev.type === 'job:artifact') observed = ev.artifact.uri; });
  }
  const runtime = new api.InlineRuntime({ registry, router, store, onJobCreated: subscribe, fallbackDepth: 0, outputValidation: 'strict' });
  const job = await runtime.submitJob({ patternId: pattern.id, input: { prompt }, sessionId: requestId, idempotencyKey: requestId });
  if (!runtimeId) subscribe(job.id);
  const snapshot = await runtime.pollJob(runtimeId);
  if (snapshot.status === 'cancelled') return send('cancelled');
  if (snapshot.status !== 'done' || snapshot.input.prompt !== prompt || snapshot.output.model !== modelId) throw Error('unfinished');
  const assetId = snapshot.output.assets[0].assetId;
  const ref = (await assets.listContext(requestId)).find(a => a.assetId === assetId);
  if (!ref || (seq && observed !== 'urn:sha256:' + assetId)) throw Error('missing artifact');
  send('done', { assetId, handle: ref.handle });
}

try {
  const api = await import(pathToFileURL(process.argv[2]).href);
  const db = new DatabaseSync('inline.sqlite');
  try { await execute(api, db); }
  finally { db.close(); }
} catch {
  process.stderr.write('orchestral_dispatch_failed\n');
  process.exitCode = 1;
} finally { process.stdin.destroy(); }
