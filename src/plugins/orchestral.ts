// Host-side shot orchestration: validated plans, one private runtime per dispatch and durable local receipts.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkMedia, decodeVideo, encodeVideo, launchTool, verifyTool, type MediaContext,
  type OrchestralLaunch, type OrchestralTool } from './orchestral-media.ts';
import { obtainClip, type OrchestralProvider, type OrchestralShot, type ShotRequest } from './orchestral-provider.ts';

export { createOrchestralProvider } from './orchestral-provider.ts';
export type { OrchestralProvider, OrchestralShot, OrchestralTransport, OrchestralReply } from './orchestral-provider.ts';
export type { OrchestralProcess, OrchestralLaunch, OrchestralTool } from './orchestral-media.ts';

export interface OrchestralPlan {
  jobId: string; modelId: string; shots: readonly OrchestralShot[]; baseJobId?: string; redoShotId?: string;
}
export interface OrchestralHost {
  /** An existing, trusted, project-scoped directory. Never use a path taken from the plan. */
  root: string;
  signal: AbortSignal;
  tools: Record<'node' | 'worker' | 'bundle' | 'ffmpeg' | 'ffprobe', OrchestralTool>;
  launch: OrchestralLaunch;
  provider?: OrchestralProvider;
  onProgress?: (progress: { jobId: string; phase: 'shots' | 'composing' | 'validating'; completed: number; total: number }) => void;
}
export interface OrchestralAsset { path: string; sha256: string; seconds: number }
export interface OrchestralClip extends OrchestralAsset {
  id: string; providerTaskId: string; runtimeId: string; handle: string;
}
export interface OrchestralResult { jobId: string; shots: OrchestralClip[]; video: OrchestralAsset }
const identifier = /^[a-zA-Z0-9_-]{1,96}$/;
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');

/** Reject any plan that cannot be represented by the one reviewed media profile. */
function validate(plan: OrchestralPlan) {
  const id = (v: unknown) => typeof v === 'string' && identifier.test(v);
  const seen = new Set<string>();
  if (!id(plan?.jobId) || typeof plan.modelId !== 'string' || !/^[A-Za-z0-9._:/-]{1,200}$/.test(plan.modelId)
    || !Array.isArray(plan.shots) || !plan.shots.length || plan.shots.length > 12) throw Error('invalid_plan');
  let seconds = 0;
  const layout = plan.shots.map(s => {
    if (!id(s?.id) || seen.has(s.id) || typeof s.prompt !== 'string' || !s.prompt.trim() || Buffer.byteLength(s.prompt) > 2000
      || !Number.isInteger(s.seconds) || s.seconds < 1 || s.seconds > 8) throw Error('invalid_plan');
    seen.add(s.id);
    seconds += s.seconds;
    return { id: s.id, digest: hash(JSON.stringify([plan.modelId, s.prompt, s.seconds])) };
  });
  if (seconds > 24) throw Error('invalid_plan');
  if ((plan.redoShotId !== undefined || plan.baseJobId !== undefined) &&
    (!id(plan.baseJobId) || !id(plan.redoShotId) || plan.jobId === plan.baseJobId || !seen.has(plan.redoShotId!)))
    throw Error('invalid_redo');
  const signature = hash(JSON.stringify([layout, plan.baseJobId, plan.redoShotId]));
  return { seconds, layout, signature };
}

/** Keep the host database outside child working directories; validate it before opening. */
function openLedger(root: string) {
  if (!/^e:[\\/]/i.test(root) || root.slice(2).includes(':') || resolve(root).length < 5
    || !existsSync(root) || !lstatSync(root).isDirectory() || realpathSync.native(root).toLowerCase() !== resolve(root).toLowerCase())
    throw Error('unsafe_root');
  const path = join(root, 'orchestral.sqlite');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const entry = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (entry && (!entry.isFile() || entry.nlink !== 1)) throw Error('unsafe_root');
  }
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY, signature TEXT NOT NULL, layout TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS products(job TEXT, shot TEXT, doc TEXT NOT NULL, PRIMARY KEY(job,shot));`);
  return db;
}

/** Resolve only host-minted names; a database value can never supply a path to FFmpeg. */
function cached<T extends OrchestralAsset>(db: DatabaseSync, root: string, job: string, shot: string, seconds: number) {
  const row = db.prepare('SELECT doc FROM products WHERE job=? AND shot=?').get(job, shot);
  if (!row) return;
  try {
    const { name, ...meta } = JSON.parse(String(row.doc));
    if (!uuid.test(name) || meta.seconds !== seconds || (shot && meta.id !== shot)) throw Error();
    const path = join(root, name + '.mp4');
    if (!lstatSync(path).isFile()) throw Error();
    const fd = openSync(path, 'r');
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8_388_608) throw Error();
      const bytes = readFileSync(fd);
      if (hash(bytes) !== meta.sha256) throw Error();
      return { asset: { ...meta, path } as T, bytes };
    } finally { closeSync(fd); }
  } catch { throw Error('corrupt_asset'); }
}

/** Commit only fully decoded bytes; preserve every previously published candidate on redo. */
function record(db: DatabaseSync, root: string, job: string, shot: string, bytes: Buffer, meta: { seconds: number } & Record<string, unknown>) {
  const name = randomUUID();
  const doc = { ...meta, name, sha256: hash(bytes) };
  writeFileSync(join(root, name + '.mp4'), bytes, { flag: 'wx', flush: true });
  db.prepare('INSERT INTO products VALUES (?,?,?)').run(job, shot, JSON.stringify(doc));
}

/** Reject overlong protocol messages before JSON parsing, including a truncated final line. */
async function* messages(stream: AsyncIterable<Buffer>) {
  let rest = Buffer.alloc(0);
  for await (const chunk of stream) {
    rest = Buffer.concat([rest, chunk]);
    if (rest.length > 4096) throw Error('worker_protocol');
    for (let at; (at = rest.indexOf(10)) !== -1;) {
      const line = rest.subarray(0, at);
      rest = rest.subarray(at + 1);
      try { yield JSON.parse(line.toString('utf8')); } catch { throw Error('worker_protocol'); }
    }
  }
  if (rest.length) throw Error('worker_protocol');
}

/** Bridge one runtime call. Only the immutable, approved host shot can reach the connector. */
async function dispatch(db: DatabaseSync, host: OrchestralHost, ctx: MediaContext, shot: ShotRequest) {
  const { requestId, modelId, prompt, seconds } = shot;
  const watchdog = AbortSignal.timeout(22_000);
  const signal = AbortSignal.any([watchdog, host.signal]);
  const cwd = mkdtempSync(join(host.root, 'inline-'));
  const child = launchTool({ ...ctx, cwd }, host.tools.node,
    ['--disable-warning=ExperimentalWarning', host.tools.worker.path, host.tools.bundle.path], watchdog);
  let exited = false;
  const exit = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => { exited = true; resolve(code === 0); });
  });
  child.stdin.on('error', () => {});
  child.stderr.resume();
  const kill = () => { if (!exited) child.kill(); };
  const cancel = () => { setTimeout(kill, 300).unref(); };
  watchdog.addEventListener('abort', kill, { once: true });
  host.signal.addEventListener('abort', cancel, { once: true });
  const frame = (seq: number, kind: string, fields = {}) => JSON.stringify({ v: 1, requestId, seq, kind, ...fields }) + '\n';
  let runtimeId = '', handle = '', assetId = '', providerTaskId = '', bytes: Buffer | undefined;
  let pixels: Buffer | undefined;
  try {
    child.stdin.write(frame(1, 'start', { prompt, modelId, seconds }));
    let sequence = 0;
    for await (const msg of messages(child.stdout)) {
      if (msg?.v !== 1 || msg.requestId !== requestId || msg.seq !== ++sequence || !uuid.test(msg.runtimeId))
        throw Error('worker_protocol');
      if (sequence === 1 && msg.kind === 'dispatch') {
        runtimeId = msg.runtimeId;
        if (!host.provider) throw Error('missing_key');
        const clip = await obtainClip(db, shot, host.provider, signal);
        bytes = clip.bytes;
        providerTaskId = clip.taskId;
        pixels = await decodeVideo(ctx, bytes, seconds);
        assetId = hash(bytes);
        child.stdin.end(frame(2, 'asset', { assetId }));
      } else if (sequence === 2 && msg.kind === 'done' && msg.runtimeId === runtimeId
          && msg.assetId === assetId && msg.handle === 'video_1') {
        handle = msg.handle;
      } else throw Error('worker_protocol');
    }
    if (host.signal.aborted) throw Error('cancelled');
    if (!await exit || !handle || !bytes || !pixels) throw Error('worker_failed');
    record(db, host.root, shot.jobId, shot.id, bytes, { id: shot.id, seconds, providerTaskId, runtimeId, handle });
    return pixels;
  } catch (error) {
    if (!child.stdin.writableEnded && !exited) child.stdin.end(frame(2, 'cancel'));
    const grace = setTimeout(kill, 300);
    await exit;
    clearTimeout(grace);
    throw error;
  } finally {
    watchdog.removeEventListener('abort', kill);
    host.signal.removeEventListener('abort', cancel);
    kill();
  }
}

/** Run one authorized plan, returning only locally validated artifacts for the host publisher. */
export async function runOrchestral(input: OrchestralPlan, host: OrchestralHost): Promise<OrchestralResult> {
  const plan = structuredClone(input);
  const { layout, signature, seconds } = validate(plan);
  const { jobId, baseJobId, redoShotId, shots, modelId } = plan;
  const check = () => { if (host.signal.aborted) throw Error('cancelled'); };
  check();
  const db = openLedger(host.root);
  try {
    const row = (id: string) => db.prepare('SELECT * FROM plans WHERE id=?').get(id);
    if (baseJobId) {
      const base = JSON.parse(String(row(baseJobId)?.layout ?? '[]'));
      if (base.length !== layout.length || layout.some(({ id, digest }, i) =>
        base[i]?.id !== id || (id !== redoShotId && digest !== base[i].digest))) throw Error('invalid_redo');
      // A fresh key is only a redo of a previously completed shot. Never bypass an unknown charge.
      if (!db.prepare('SELECT 1 FROM products WHERE job=? AND shot=?').get(baseJobId, redoShotId!))
        throw Error('invalid_redo');
    }
    db.prepare('INSERT OR IGNORE INTO plans VALUES (?,?,?)').run(jobId, signature, JSON.stringify(layout));
    if (row(jobId)?.signature !== signature) throw Error('plan_conflict');
    const load = (s: OrchestralShot) => cached<OrchestralClip>(db, host.root, jobId, s.id, s.seconds);
    // Preflight every reused asset before issuing even one new billable request.
    const previous = shots.map(s => {
      const own = load(s);
      if (own || !baseJobId || s.id === redoShotId) return own;
      const old = cached<OrchestralClip>(db, host.root, baseJobId, s.id, s.seconds);
      if (!old) throw Error('invalid_redo');
      db.prepare('INSERT OR IGNORE INTO products SELECT ?,shot,doc FROM products WHERE job=? AND shot=?')
        .run(jobId, baseJobId, s.id);
      return old;
    });
    const video = () => cached<OrchestralAsset>(db, host.root, jobId, '', seconds)?.asset;
    const existing = video();
    if (existing) {
      if (previous.some(x => !x)) throw Error('corrupt_asset');
      return { jobId, video: existing, shots: previous.map(x => x!.asset) };
    }
    if (!host.launch) throw Error('isolation_required');
    if (previous.some(x => !x)) {
      for (const tool of [host.tools.node, host.tools.worker, host.tools.bundle]) verifyTool(tool);
      if (!host.provider) throw Error('missing_key');
    }
    const ctx = { cwd: mkdtempSync(join(host.root, 'render-')), tools: host.tools, launch: host.launch, signal: host.signal };
    await checkMedia(ctx);
    const frames: Buffer[] = [];
    const clips: OrchestralClip[] = [];
    const report = (phase: 'shots' | 'composing' | 'validating') =>
      host.onProgress?.({ jobId, phase, completed: clips.length, total: shots.length });
    for (const [i, shot] of shots.entries()) {
      check();
      const { id, prompt, seconds } = shot;
      const requestId = hash(JSON.stringify([jobId, signature, id]));
      const old = previous[i];
      frames.push(old ? await decodeVideo(ctx, old.bytes, seconds)
        : await dispatch(db, host, ctx, { id, prompt, seconds, requestId, jobId, modelId }));
      clips.push((old ?? load(shot))!.asset);
      report('shots');
    }
    check();
    report('composing');
    const result = await encodeVideo(ctx, Buffer.concat(frames), seconds);
    report('validating');
    await decodeVideo(ctx, result, seconds);
    check();
    record(db, host.root, jobId, '', result, { seconds });
    return { jobId, shots: clips, video: video()! };
  } finally { db.close(); }
}
