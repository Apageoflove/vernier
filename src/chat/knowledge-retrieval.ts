/** 分割授权文本并对已通过访问检查的知识库候选进行排序。 */
import { knowledgeTerms, type KnowledgeSection } from './knowledge-markdown.ts';

/** 行号从一开始，偏移是含 BOM 的 UTF-16 左闭右开区间，与原文 slice 一致。 */
export function splitKnowledgeText(text: string): KnowledgeSection[] {
  const parts: KnowledgeSection[] = [];
  let line = 1;
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 768, text.length);
    if (end < text.length) {
      // 优先保留完整记录，超长单行才按字符截断。
      if (text[end - 1] === '\r' && text[end] === '\n') end--;
      const window = text.slice(start, end);
      const lastBreak = Math.max(window.lastIndexOf('\r'), window.lastIndexOf('\n'));
      if (lastBreak >= 0) end = start + lastBreak + 1;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    }
    const body = text.slice(start, end);
    const next = line + (body.match(/\r\n?|\n/g)?.length ?? 0);
    parts.push({ headingPath: [], startLine: line, endLine: next - Number(/[\r\n]$/.test(body)),
      startOffset: start, endOffset: end, text: body });
    line = next;
    start = end;
  }
  return parts;
}

interface Candidate {
  part: { id: string; document_id: string; heading_path: string; text: string; start_offset: number };
  row: { filename: string };
  phrase: number;
  similarity: number;
  focus?: number;
  topic?: number;
}

/** Parse technical literals once. Treat punctuation as data and never resolve a supplied path. */
export function literalQuery(query: string) {
  const input = query.normalize('NFKC').replaceAll('\\','/');
  const tokens = new Set<string>();
  const pattern = /(?:[A-Za-z]:)?\/?(?:[\p{L}\p{N}_.-]+\/)+[\p{L}\p{N}_.-]+|0[xX][a-fA-F0-9]{4,16}|[A-Za-z_$][\w$]*(?:(?:::|[.-])[\w$]+)*(?:\(\))?/gu;
  for (const [raw] of input.matchAll(pattern)) {
    const token = raw.replace(/\.$/,'').replace(/\(\)$/,'');
    if (raw.endsWith('()') || /\/|::|_|\w\.\w|[a-z][A-Z]|^[A-Z]{1,12}-?\d+|^E[A-Z]{3,}$|^0[xX]/.test(token)) tokens.add(token);
  }
  const values = [...tokens];
  /** Check the whole path/symbol, allowing ordinary sentence punctuation at its end. */
  function matches(text: string) {
    const source = text.normalize('NFKC').replaceAll('\\','/');
    return values.every(token => {
      for (let at = source.indexOf(token); at >= 0; at = source.indexOf(token,at+1)) {
        const end = at + token.length;
        if (/[\w$]/.test(source[at-1] ?? '') || /[\w$]/.test(source[end] ?? '')) continue;
        if (token.includes('/') && (source[at-1] === '/' || source[end] === '/' || (source[end] === '.' && /\w/.test(source[end+1] ?? '')))) continue;
        return true;
      }
      return false;
    });
  }
  return {values,matches};
}

/** Identifiers, literal paths and quoted fragments can justify exact lookup without an E5 match. */
export function exactLookup(needle: string, terms: readonly string[]) {
  return terms.some(t => t.startsWith('zqid')) || literalQuery(needle).values.length > 0 || /^["`“].+["`”]$/u.test(needle);
}

/** Reject disconnected echoes spread over separate sentences, even when a whole-paragraph vector is high. */
export function coherentEvidence(body: string, terms: readonly string[]) {
  if (terms.length < 3) return true;
  const sentences = body.split(/[.!?。！？\r\n]+/u).filter(text => text.trim());
  if (sentences.length < 2) return true;
  const seen = new Set<string>();
  for (const sentence of sentences) {
    const words = new Set(knowledgeTerms(sentence));
    const matched = terms.filter(term => words.has(term));
    if (matched.length >= 2) return true;
    if (matched[0]) seen.add(matched[0]);
  }
  return seen.size < 2;
}

export type PassageScore = { id: string; document: string; heading: string; similarity: number; focus?: number; topic?: number; subject?:number; background?:number;
  span?: { start: number; end: number } };

/** Correct the same-script advantage only when independent topic and raw semantic evidence agree.
 * A bounded margin restores cross-language recall without creating a term-based admission route.
 */
export function translationEvidence(query:string,passage:string,topic:number,cosine:number,minimum:number,floor:number) {
  if(![topic,cosine,minimum,floor].every(Number.isFinite)||topic<floor+0.03||cosine<minimum-0.03||literalQuery(query).values.length)return 0;
  const script=(v:string)=>{
    const sample=v.slice(0,1024);
    const han=sample.match(/\p{Script=Han}/gu)?.length??0;
    const latin=sample.match(/\p{Script=Latin}/gu)?.length??0;
    return han>=4&&han*2>=latin?1:latin>=12&&latin>han*3?-1:0;
  };
  if(script(query)*script(passage)!==-1)return 0;
  return Math.min(0.075,0.045+0.25*(topic-floor));
}

/** Require both an absolute topic match and separation from the typical independent source. */
export function topicSupport(peaks: Map<string,number>, bidirectional = false) {
  const values = [...peaks.values()].sort((a,b) => b-a);
  if (!values.length) return undefined;
  const middle = values[Math.floor(values.length / 2)]!;
  const leader = values[0]!;
  // With a separate reverse check, the first pass can retain close translations for verification.
  const floor = values.length >= 8 ? Math.max(0.24,middle+(bidirectional ? 0.05 : 0.065)) : 0.24;
  return { floor, leader, separated:leader >= floor && leader - (values[1] ?? 0) >= 0.025 };
}

/** Keep winning sections per heading and rank documents before loading any candidate body text. */
export function semanticPool() {
  const documents = new Map<string, Map<string, PassageScore[]>>();
  /** Preserve uncalibrated cosine order for other embedders and exact lookups. */
  const strength = (item: PassageScore) => item.topic ?? item.similarity;
  /** A repeated window cannot count as a second supporting section. */
  function offer(item: PassageScore) {
    let headings = documents.get(item.document);
    if (!headings) documents.set(item.document, headings = new Map());
    const group = headings.get(item.heading) ?? [];
    const previous = group.findIndex(p => p.id === item.id);
    if (previous >= 0 && strength(group[previous]!) >= strength(item)) return;
    if (previous >= 0) group.splice(previous,1);
    group.push(item);
    group.sort((a,b) => strength(b) - strength(a) || a.id.localeCompare(b.id));
    headings.set(item.heading,group.slice(0,3));
    if (headings.size > 8) {
      const weakest = [...headings].sort((a,b) => strength(a[1][0]!) - strength(b[1][0]!))[0]!;
      headings.delete(weakest[0]);
    }
  }
  /** Only the best sixteen permitted documents advance to detailed reranking. */
  function shortlist() {
    return [...documents.values()].map(groups => [...groups.values()]
      .sort((a,b) => strength(b[0]!) - strength(a[0]!)))
      .sort((a,b) => strength(b[0]![0]!) - strength(a[0]![0]!))
      .slice(0,16).flatMap(groups => groups.flat());
  }
  return {offer,shortlist};
}

/** Build a compact query and an optional topic view without translating or expanding user terms. */
export function retrievalQueries(needle: string, terms: readonly string[]) {
  if (terms.length < 3 || terms.some(term => term.startsWith('zqid'))) return { recall: [needle] };
  const compact = terms.join(' ') + (needle.match(/[?？!！]$/u)?.[0] ?? '');
  const recall = [...new Set([needle, compact])];
  // Longer content words reduce question-prefix echoes. Short or equally sized terms need no extra view.
  const lengths = terms.map(term => Array.from(term).length);
  const average = lengths.reduce((a, b) => a + b, 0) / terms.length;
  const focus = terms.filter((_, i) => lengths[i]! >= average);
  return { recall, focus: focus.length >= 2 && focus.length < terms.length ? focus.join(' ') : undefined };
}

/** Compare the stored little-endian unit vector with one query view. */
export function vectorSimilarity(bytes: Uint8Array, query: Float32Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let value = 0;
  for (let i = 0; i < query.length; i++) value += query[i]! * view.getFloat32(i * 4, true);
  return value;
}

/** Compare independent source hashes, so repeated chunks or mirrored files cannot manufacture consensus. */
export function semanticEvidence(peaks: Map<string, number[]>, minimum: number) {
  if (peaks.size < 8) return {};
  /** Measure isolation from the next document and the typical score in this query view. */
  function margin(view: number) {
    const scores = [...peaks].map(([hash, values]) => ({ hash, score: values[view]! })).sort((a, b) => b.score - a.score);
    const top = scores[0]!;
    const middle = (scores[Math.floor((scores.length - 1) / 2)]!.score + scores[Math.floor(scores.length / 2)]!.score) / 2;
    return { ...top, lead: top.score - scores[1]!.score, lift: top.score - middle };
  }
  const raw = margin(0), compact = margin(1);
  const same = raw.hash === compact.hash;
  const disagreement = !same || (peaks.values().next().value?.length === 3 && margin(2).hash !== raw.hash);
  if (disagreement && Math.max(raw.lead, compact.lead) < 0.01 && Math.max(raw.lift, compact.lift) < 0.025) {
    return { ambiguous: true };
  }
  // Both views must clear a narrow absolute band as well as the relative tests. Focus alone cannot recover a result.
  if (same && Math.min(raw.score, compact.score) >= minimum - 0.025 && Math.min(raw.lead, compact.lead) >= 0.005
      && raw.lead + compact.lead >= 0.024 && Math.min(raw.lift, compact.lift) >= 0.025 && raw.lift + compact.lift >= 0.060) {
    return { supported: raw.hash };
  }
  return {};
}

/** Keep the matching span inside a code-point bounded preview, even near the end of a record. */
export function evidenceSnippet(text: string, needle: string, terms: readonly string[]) {
  const compact = text.replace(/\s+/g, ' ').trim();
  const lower = compact.toLowerCase();
  let offset = lower.indexOf(needle.toLowerCase());
  if (offset < 0) {
    const positions = terms.map(term => lower.indexOf(term)).filter(index => index >= 0);
    offset = positions.length ? Math.min(...positions) : 0;
  }
  const chars = Array.from(compact);
  const start = Math.max(0, Math.min(chars.length - 240, Array.from(compact.slice(0, offset)).length - 48));
  return chars.slice(start, start + 240).join('');
}

/** Score only direct recall candidates. Authority and path matches never admit an unrelated section. */
export function rerankKnowledge<T extends Candidate>(candidates: Iterable<T>, terms: string[], needle: string,
  minimum: number, prior: (item: T) => number, semanticFirst = false) {
  const query = needle.toLowerCase();
  const ranked = Array.from(candidates, item => {
    const { part, phrase, similarity } = item;
    const headings: string[] = JSON.parse(part.heading_path);
    const path = new Set(knowledgeTerms(headings.join(' ')));
    const title = terms.filter(term => path.has(term)).length / terms.length;
    const exact = part.text.toLowerCase().includes(query);
    // Normalize cosine above the model's own cutoff instead of comparing raw E5 scores to token fractions.
    const strength = similarity ? Math.max(-1, ((item.focus ?? similarity) - minimum) / Math.max(1 - minimum, 0.001)) : 0;
    const lexical = phrase ? phrase + 0.2 * title + (exact ? 0.12 : 0) : 0;
    const semantic = item.topic !== undefined ? 0.8 * item.topic + 0.2 * similarity : similarity ? 0.55 + 0.45 * strength : 0;
    const score = (semanticFirst ? semantic + Math.min(0.045, lexical * 0.035)
      : Math.max(lexical, semantic) + 0.3 * Math.min(lexical, semantic)) + prior(item);
    return { item, score: Math.round(score * 10000) / 10000 };
  }).sort((a, b) => b.score - a.score || a.item.row.filename.localeCompare(b.item.row.filename)
    || a.item.part.start_offset - b.item.part.start_offset || a.item.part.id.localeCompare(b.item.part.id));
  // Equal passages in different documents retain distinct grants and provenance.
  const seen = new Set<string>(), documents = new Set<string>();
  const first: typeof ranked = [], further: typeof ranked = [];
  for (const entry of ranked) {
    // A semantic-only result with no independent topic support must win outright, never pad the tail.
    if (entry !== ranked[0] && entry.item.topic === undefined && !entry.item.phrase && entry.item.focus !== undefined && entry.item.focus < minimum) continue;
    const part = entry.item.part;
    const key = part.document_id + '\n' + part.text.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    (documents.has(part.document_id) ? further : first).push(entry);
    documents.add(part.document_id);
  }
  return first.concat(further);
}
