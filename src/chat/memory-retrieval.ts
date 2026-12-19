/** Support optional local embedding preparation without breaking synchronous FTS consumers. */
import { createHash } from 'node:crypto';
import { maxPairs, rerankPairs, type KnowledgeReranker } from './knowledge-rerank.ts';
import { asksForEvidence, supportsAnswer } from './answer-evidence.ts';
import { knowledgeTerms } from './knowledge-markdown.ts';
import { literalQuery, vectorSimilarity } from './knowledge-retrieval.ts';
import type { KnowledgeEmbedder } from './knowledge-vector.ts';

export interface MemoryCandidate {
  scope: string;
  id: string;
  type?: string;
  updated?: string;
  verifyBy?: string;
  sourceKind?: string;
  readText(): string;
}

/** Local rankers return positions in the authorized candidate list for this query. */
export interface LocalMemoryAdapter {
  prepare?(query: string, candidates: readonly MemoryCandidate[]): Promise<void>;
  ready?(query: string): boolean;
  rank(query: string, candidates: readonly MemoryCandidate[], limit: number): readonly number[];
}

export type RetrievalStatus = { mode: 'sqlite-fts' | 'local-adapter'; degraded: boolean };

type Source = Pick<MemoryCandidate,'scope'|'id'> & { text: string };
/** Share only the built-in encoder's content-addressed passage cache with the local index. */
export interface MemoryEncoder {
  capability: string;
  dimensions: number;
  query(text: string): Promise<Float32Array>;
  encode(row: Source): Promise<readonly Float32Array[]>;
  remember(row: Source, vectors: readonly Float32Array[]): void;
}

// An optional third-party prepare() must never grant access to a larger set of notes.
const encoders = new WeakMap<object, MemoryEncoder>();

/** Keep custom adapters and degraded FTS consumers on their original rendering path. */
export function builtInMemoryRetrieval(retrieval?: MemoryRetrieval) {
  return Boolean(retrieval?.preparable && encoders.has(retrieval));
}

/** Exact identifiers keep the lexical path and never trigger a vector build. */
export function memoryEncoder(retrieval: MemoryRetrieval, query: string) {
  return retrieval.preparable && !literalQuery(query).values.length ? encoders.get(retrieval) : undefined;
}

/** Keep fallback state local to this engine. */
export function createMemoryRetrieval(adapter?: LocalMemoryAdapter) {
  let degraded = false;
  const retrieval = {
    get preparable() { return Boolean(adapter?.prepare && !degraded); },
    /** An unavailable optional encoder must leave ordinary lexical search working. */
    async prepare(query: string, candidates: readonly MemoryCandidate[]) {
      if (adapter?.prepare && !degraded) {
        try { await adapter.prepare(query,candidates); }
        catch { degraded = true; }
      }
    },
    status(): RetrievalStatus { return { mode: adapter && !degraded ? 'local-adapter' : 'sqlite-fts', degraded }; },
    rank<T>(query: string, topics: T[], limit: number, candidate: (topic: T) => MemoryCandidate, fts: () => T[]): T[] {
      if (adapter && !degraded) {
        try {
          if (adapter.ready && !adapter.ready(query)) return fts();
          const indices = adapter.rank(query, topics.map(candidate), limit);
          const valid = [...new Set(indices)].filter(i => Number.isSafeInteger(i) && i >= 0 && i < topics.length);
          return valid.slice(0, limit).map(i => topics[i]!);
        } catch {
          // Keep this engine on FTS after an optional adapter failure.
          degraded = true;
        }
      }
      return fts();
    },
  };
  const encoder = adapter && encoders.get(adapter);
  if (encoder) encoders.set(retrieval, encoder);
  return retrieval;
}

export type MemoryRetrieval = ReturnType<typeof createMemoryRetrieval>;

/** Stated rules are priority references, never a substitute for a host permission check. */
export function statedConstraint(sourceKind:string|undefined,type:string|undefined,text:string) {
  if (sourceKind !== 'stated') return false;
  return type === 'constraint' || type === 'rule' || /(?:严禁|禁止|不得|必须|绝不|务必|不要|不允许|\b(?:never|always|must|do not|required)\b)/iu.test(text);
}

/** Keep short-lived content-addressed scores in RAM. The authoritative bodies stay in the memory ledger. */
export function createSemanticMemoryAdapter(model: KnowledgeEmbedder, reranker?: KnowledgeReranker): LocalMemoryAdapter {
  const passages = new Map<string,readonly Float32Array[]>();
  const prepared = new Map<string,{scores:Map<string,number>;pool:Set<string>;rejected?:Set<string>}>();
  const address=(row:MemoryCandidate)=>JSON.stringify([row.scope,row.id]);
  /** Bind each score to the exact authorized note, including its scope and current body. */
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const key = (candidate: Pick<MemoryCandidate,'scope'|'id'>,text: string) => digest(JSON.stringify([candidate.scope,candidate.id,text]));

  /** Keep eviction identical for newly computed and persisted passage views. */
  function cache(id: string, vectors: readonly Float32Array[]) {
    if (!passages.has(id) && passages.size >= 256) passages.delete(passages.keys().next().value!);
    passages.set(id, vectors);
  }

  let pending: { hash: string; vector: Float32Array } | undefined;
  /** Reuse the query vector between candidate lookup and its immediate rerank. */
  async function queryVector(text: string) {
    const [vector] = await model.embed([text],'query');
    if (!vector || vector.length !== model.dimensions || !vector.every(Number.isFinite)) throw Error('Invalid memory query vector');
    return vector;
  }

  /** A technical prefix can dominate a short sentence. Also score its body without changing the source. */
  async function encode(id: string,text: string) {
    const cached = passages.get(id);
    if (cached) return cached;
    const raw = text.slice(0,2048);
    const body = raw.replace(/^\s*\[?[A-Z][A-Z_-]{1,15}\d+\]?[ :|-]+(?:[A-Z][a-z]+ )?(?=\S+\s+\S+)/u,'');
    const inputs = [...new Set([raw,body])];
    const vectors = await model.embed(inputs,'passage');
    if (vectors.length !== inputs.length || vectors.some(row => row.length !== model.dimensions || !row.every(Number.isFinite))) {
      throw Error('Incomplete memory embedding');
    }
    cache(id,vectors);
    return vectors;
  }

  /** Use the same role-specific bilingual projection and verified encoder as the knowledge catalog. */
  async function prepare(query: string,candidates: readonly MemoryCandidate[]) {
    const selected = candidates.slice(0,32), pool = new Set(selected.map(address));
    if (literalQuery(query).values.length) {
      // Literal matches need no vectors, but the synchronous second read still needs its boundary.
      if (prepared.size >= 16) prepared.delete(prepared.keys().next().value!);
      prepared.set(digest(query), {scores:new Map(),pool});
      return;
    }
    const vector = pending?.hash === digest(query) ? pending.vector : await queryVector(query);
    pending = undefined;
    const alignment = await model.alignment?.(model.id);
    const compare = alignment?.modelId === model.id ? alignment.prepare([vector]) : undefined;
    const minimum = typeof model.minSimilarity === 'number' ? model.minSimilarity : model.minSimilarity(query);
    const scores = new Map<string,number>();
    const evidence: Array<{constraint:boolean; body:string; id:string; source:string; score:number; strong:boolean; consistent:boolean}> = [];
    const multiTerm = knowledgeTerms(query).length >= 2;
    for (const candidate of selected) {
      const text = candidate.readText(), id = key(candidate,text);
      const views: Array<{score:number;topic:number;cosine:number}> = [];
      for (const passage of await encode(id,text)) {
        const bytes = new Uint8Array(passage.buffer,passage.byteOffset,passage.byteLength);
        const aligned = compare?.(bytes);
        const cosine = Math.max(vectorSimilarity(bytes,vector),aligned?.corrected[0] ?? -1);
        const score = aligned ? 0.8 * aligned.topic + 0.2 * cosine : cosine;
        views.push({score,cosine,topic:aligned?.topic ?? cosine});
      }
      // Reward agreement with the intact source instead of ranking by an isolated suffix alone.
      const peak = Math.max(...views.map(view=>view.score));
      const mean = views.reduce((sum,view)=>sum+view.score,0) / views.length;
      evidence.push({constraint:statedConstraint(candidate.sourceKind,candidate.type,text),body:text.slice(0,2048),id,source:digest(text.normalize('NFC').replace(/\s+/gu,' ').trim()),score:(peak+mean)/2,
        strong:views.some(view => view.cosine >= minimum && (!compare || view.topic >= 0.27)),
        consistent:Boolean(compare && multiTerm && views.length > 1 && views.every(view=>view.topic >= 0.20 && view.cosine >= minimum-0.03)
          && views[1]!.topic > views[0]!.topic && views[1]!.topic >= 0.24 && views[1]!.cosine >= minimum-0.01)});
    }
    evidence.sort((a,b)=>b.score-a.score);
    const independent = new Set(evidence.map(row=>row.source)).size;
    for (const [i,row] of evidence.entries()) {
      // Only recover a borderline match with two agreeing views and separation from independent alternatives.
      const separated = i === 0 && independent >= 3 && row.score - evidence[1]!.score >= 0.025;
      if (row.strong || (row.consistent && separated)) scores.set(row.id,row.score);
    }
    const rejected = new Set<string>();
    if (reranker && asksForEvidence(query) && evidence.length) {
      // Rescore a bounded, already authorized shortlist. Never store bodies in the prepared cache.
      const batch = evidence.slice(0,maxPairs).map(({id,source,body})=>({item:{id,source},body}));
      try {
        const ordered = await rerankPairs(reranker,query,batch,item=>item.source);
        const confirmed = new Map(ordered.map(({item,score})=>[item.id,score]));
        for (const row of evidence) {
          // Retain the original admission rule for explicit user constraints.
          if (row.constraint) continue;
          const score = confirmed.get(row.id);
          if (score !== undefined) scores.set(row.id,score);
          else rejected.add(row.id);
        }
      } catch { /* An unavailable optional session must not disable the vector index. */ }
    }
    if (prepared.size >= 16) prepared.delete(prepared.keys().next().value!);
    prepared.set(digest(query),{scores,pool,rejected});
  }

  /** Never let recency admit a nonmatch or demote a user constraint because it is old. */
  function rank(query: string,candidates: readonly MemoryCandidate[],limit: number) {
    const literal = literalQuery(query), terms = knowledgeTerms(query).slice(0,64);
    const selection=prepared.get(digest(query)),scores=selection?.scores, now = Date.now();
    const rows = candidates.flatMap((candidate,i) => {
      if(selection&&!selection.pool.has(address(candidate)))return [];
      const text = candidate.readText();
      if (literal.values.length && !literal.matches(text)) return [];
      const words = new Set(knowledgeTerms(text));
      const coverage = terms.filter(term => words.has(term)).length / Math.max(terms.length,1);
      const lexical = literal.values.length ? 1 : coverage >= 0.5 ? coverage : 0;
      const id = key(candidate,text);
      const semantic = scores?.get(id) ?? 0;
      if ((!literal.values.length && !semantic) || (!lexical && !semantic)) return [];
      const hard = statedConstraint(candidate.sourceKind,candidate.type,text);
      // Preserve explicit constraints and direct identifier lookups regardless of question shape.
      if (!hard && selection?.rejected?.has(id)) return [];
      const supported = hard || Boolean(literal.values.length) || supportsAnswer(query,text.slice(0,2048));
      const stale = candidate.verifyBy && Date.parse(candidate.verifyBy) <= now;
      // An expired status is historical evidence, not an answer about current state.
      if (stale && !hard && candidate.type === 'state' && !literal.values.length && asksForEvidence(query)) return [];
      const age = Math.max(0,now - (Date.parse(candidate.updated ?? '') || 0));
      const prior = hard ? 0.25 : stale ? -0.15 : 0.045 / (1 + age / (90 * 86400000));
      const score = Math.max(lexical,semantic) + 0.2 * Math.min(lexical,semantic) + prior;
      return [{i,score,hard,supported,identity:JSON.stringify([candidate.scope,text.normalize('NFC').replace(/\s+/gu,' ').trim()])}];
    }).sort((a,b) => b.score-a.score || a.i-b.i);
    const seen = new Set<string>();
    // Never fill a missing attribute with a lower-ranked subject's value.
    const abstain = rows.find(row=>!row.hard)?.supported === false;
    return rows.filter(row => (row.hard || (!abstain && row.supported)) && !seen.has(row.identity) && seen.add(row.identity)).slice(0,limit).map(row => row.i);
  }
  const adapter: LocalMemoryAdapter = {prepare,rank,ready:query => literalQuery(query).values.length > 0 || prepared.has(digest(query))};
  encoders.set(adapter, {
    // Bump the version when passage trimming, projections or the serialized layout change.
    capability: digest(JSON.stringify(['memory-v1',model.id,model.dimensions,model.calibration,Boolean(model.alignment),
      typeof model.minSimilarity === 'number' ? model.minSimilarity : 'dynamic'])),
    dimensions: model.dimensions,
    async query(text) {
      const vector = await queryVector(text);
      pending = { hash: digest(text), vector };
      return vector;
    },
    encode: row => encode(key(row,row.text),row.text),
    remember: (row,vectors) => cache(key(row,row.text),vectors),
  });
  return adapter;
}
