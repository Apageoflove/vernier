/** Project-scoped offline proposals. Only fresh MXC runs may append evidence, never caller-supplied bundles. */
import { createHmac } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { proposeCandidates, replayCandidates, uniqueCases } from './training-replay.ts';
import { runTraining, verifyReplay, type TrainingBundle } from './training-sandbox.ts';

type Items = Parameters<typeof uniqueCases>[0];
type Metadata = { version: string; expiresAt: number };
type Candidate = ReturnType<typeof proposeCandidates>['candidates'][number];
type Evaluation = ReturnType<typeof replayCandidates>['evaluations'][number];
type Entry = Metadata & {
  id: string; projectId: string; createdAt: number; evaluator: string;
  receivedCases: number; sandbox: TrainingBundle['sandbox'];
  candidate: Candidate; trial: Evaluation; samples: ReturnType<typeof uniqueCases>;
  rollbackPoint: { version: string; reference: string };
  bill: { requests: 0; tokens: 0; costUSD: 0 }; missing: string[];
};
type Event = { kind: 'propose'; entry: Entry } | { kind: 'revoke'; id: string; at: number };
type Options = { projectId: string; key: Uint8Array; now?: () => number };
const label = (s: unknown) => typeof s === 'string' && /^[a-z0-9][a-z0-9_.-]{0,127}$/iu.test(s);

/** Bind the caller's database to a trusted project ID and stable host key held outside that database. */
export function createTrainingLedger(db: DatabaseSync, options: Options) {
  const { projectId, now = Date.now } = options;
  if (!label(projectId) || !(options.key instanceof Uint8Array) || options.key.length !== 32) throw Error('项目标识或台账密钥无效');
  const key = Buffer.from(options.key);
  const mac = (value: unknown) => createHmac('sha256', key).update(JSON.stringify(['training-v2', projectId, value])).digest('hex');
  db.exec(`CREATE TABLE IF NOT EXISTS training_events(
    project TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, signature TEXT NOT NULL, PRIMARY KEY(project,seq));
    CREATE TABLE IF NOT EXISTS training_heads(project TEXT PRIMARY KEY, seq INTEGER NOT NULL, signature TEXT NOT NULL);`);

  /** Read the head and all events from a single snapshot. A corrupt stream never yields a partial view. */
  function read() {
    const entries = new Map<string, Entry>();
    const revoked = new Map<string, number>();
    const sources = new Set<string>();
    const head = db.prepare('SELECT seq,signature FROM training_heads WHERE project=?').get(projectId);
    let seq = 0, signature = mac('empty');
    for (const row of db.prepare('SELECT seq,body,signature FROM training_events WHERE project=? ORDER BY seq').iterate(projectId)) {
      seq++;
      const expected = mac([seq, signature, row.body]);
      if (row.seq !== seq || typeof row.body !== 'string' || row.signature !== expected) throw Error('台账完整性校验失败');
      signature = expected;
      const event = JSON.parse(row.body) as Event;
      if (event.kind === 'propose') {
        const entry = event.entry;
        if (entry.projectId !== projectId || entries.has(entry.id) || entry.candidate.sources.some(id => sources.has(id))) {
          throw Error('台账完整性校验失败');
        }
        entries.set(entry.id, entry);
        for (const source of entry.candidate.sources) sources.add(source);
      } else if (event.kind === 'revoke' && entries.has(event.id) && !revoked.has(event.id)) {
        revoked.set(event.id, event.at);
      } else throw Error('台账完整性校验失败');
    }
    if (head ? head.seq !== seq || head.signature !== mac(['head', seq, signature]) : seq !== 0) throw Error('台账完整性校验失败');
    return { entries, revoked, sources, seq, signature };
  }

  /** No transaction spans the external process. Recheck duplicates under the writer lock. */
  function transaction<T>(write: boolean, action: (state: ReturnType<typeof read>) => T): T {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = action(read());
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Chaining binds ordering, payload and project. The head detects a removed tail. */
  function append(state: ReturnType<typeof read>, event: Event) {
    const body = JSON.stringify(event);
    state.seq++;
    state.signature = mac([state.seq, state.signature, body]);
    db.prepare('INSERT INTO training_events(project,seq,body,signature) VALUES(?,?,?,?)')
      .run(projectId, state.seq, body, state.signature);
    db.prepare(`INSERT INTO training_heads(project,seq,signature) VALUES(?,?,?)
      ON CONFLICT(project) DO UPDATE SET seq=excluded.seq,signature=excluded.signature`)
      .run(projectId, state.seq, mac(['head', state.seq, state.signature]));
  }

  /** Compile before crossing the MXC boundary and recompute each result on the host before appending. */
  async function train(items: Items, meta: Metadata) {
    const { version, expiresAt } = meta;
    if (Object.keys(meta).sort().join() !== 'expiresAt,version' || !label(version)
      || !Number.isSafeInteger(expiresAt) || expiresAt <= now()) throw Error('策略版本或有效期无效');
    const unique = uniqueCases(items);
    const seen = transaction(false, state => state.sources);
    const samples = unique.filter(row => !seen.has(row.id));
    const summary = { receivedCases: items.length, uniqueCases: unique.length, inserted: 0, ids: [] as string[] };
    // Counterexamples are controls, not fresh evidence for a previously consumed adjustment.
    if (proposeCandidates(unique).candidates.every(c => c.sources.every(id => seen.has(id)))) return summary;
    const proposal = proposeCandidates(samples);
    const bundle = await runTraining(samples);
    const result = replayCandidates(samples, proposal);
    if (bundle.proposal.version !== 2 || JSON.stringify(bundle.samples) !== JSON.stringify(samples)
      || JSON.stringify(bundle.proposal) !== JSON.stringify(proposal)
      || JSON.stringify(verifyReplay(bundle)) !== JSON.stringify(result)
      || result.regressions || result.guarded !== result.reproduced) throw Error('隔离回放与宿主复算不匹配');
    return transaction(true, state => {
      const createdAt = now();
      if (createdAt >= expiresAt) throw Error('策略已过期');
      for (const [i, candidate] of proposal.candidates.entries()) {
        const trial = result.evaluations[i]!;
        if (candidate.sources.every(id => state.sources.has(id))) continue;
        if (candidate.sources.some(id => state.sources.has(id))) throw Error('来源已被并发批次记录，请重新回放');
        const id = mac(['candidate', version, candidate.id]);
        append(state, { kind: 'propose', entry: { id, version, expiresAt, createdAt, projectId,
          receivedCases: summary.receivedCases, sandbox: bundle.sandbox,
          candidate, trial, samples, evaluator: bundle.evaluator, missing: result.missing,
          rollbackPoint: { version, reference: candidate.reference }, bill: { requests: 0, tokens: 0, costUSD: 0 } } });
        summary.ids.push(id);
        summary.inserted++;
      }
      return summary;
    });
  }

  /** The critic measures recommendations only. This surface has no promotion or permission mutation operation. */
  function list() {
    return transaction(false, state => {
      const time = now();
      return [...state.entries.values()].map(entry => ({
        ...entry, revokedAt: state.revoked.get(entry.id) ?? null,
        status: state.revoked.has(entry.id) ? 'revoked' : time >= entry.expiresAt ? 'expired' : 'proposal-only',
        canApproveShadow: false as const, canActivate: false as const,
      }));
    });
  }

  /** Withdraw one recommendation while preserving its evidence and permanently consuming its sources. */
  function revoke(id: string) {
    return transaction(true, state => {
      if (!state.entries.has(id) || state.revoked.has(id)) return false;
      append(state, { kind: 'revoke', id, at: now() });
      return true;
    });
  }

  return { train, list, revoke };
}
