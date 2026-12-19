/** Verified local multilingual E5 with tokenizer-budgeted passage windows. */
import { createHash } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalFile } from '../security/policy.ts';
import { trainAlignment, type KnowledgeAlignment } from './knowledge-alignment.ts';

export type KnowledgePassage = { input: string; start: number; end: number; tokens: number };
export type ContextChunk = { start: number; end: number; vector: Float32Array };

export interface KnowledgeEmbedder {
  /** Pool token rows after the entire authorized passage has been encoded. */
  lateChunks?(text: string, headings: readonly string[]): Promise<ContextChunk[]>;
  /** Optional in-memory scorer. The raw embedding layout and index key stay unchanged. */
  alignment?(modelId: string): Promise<KnowledgeAlignment | undefined>;
  /** UTF-16 offsets are relative to the original section, excluding the heading prefix. */
  passages?(text: string, headings: readonly string[]): Promise<KnowledgePassage[]>;
  /** Only the pinned local E5 distribution supports relative confidence calibration. */
  readonly calibration?: 'local-e5';
  id: string;
  dimensions: number;
  minSimilarity: number | ((query: string) => number);
  availability?(): 'pending' | 'model-missing' | 'model-error';
  embed(texts: readonly string[], kind: 'query' | 'passage'): Promise<readonly Float32Array[]>;
  close?(): void | Promise<void>;
}

// Design reference: AnythingLLM's workspace namespaces, cosine filtering and source mapping.
// MIT, Mintplex Labs Inc., b01447009150507ae0cfd1304e3492fcaf2a92d8.
// https://github.com/Mintplex-Labs/anything-llm/blob/b01447009150507ae0cfd1304e3492fcaf2a92d8/server/utils/vectorDbProviders/lance/index.js
// Independently implemented against the authorized SQLite catalog. No upstream source copied.
export const KNOWLEDGE_MODEL = {
  base: 'https://huggingface.co/intfloat/multilingual-e5-small',
  source: 'https://huggingface.co/Xenova/multilingual-e5-small/resolve/761b726dd34fb83930e26aab4e9ac3899aa1fa78',
  conversionRevision: '761b726dd34fb83930e26aab4e9ac3899aa1fa78',
  baseLicense: 'MIT',
  dimensions: 384,
  files: {
    'model_int8.onnx': { upstream: 'onnx/model_int8.onnx', bytes: 118054593, sha256: '4d24e2bc01a447951524466ef533e52944bf48509e6552810bcee1a2711cb02c' },
    'tokenizer.json': { upstream: 'tokenizer.json', bytes: 17082730, sha256: '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39' },
    'tokenizer_config.json': { upstream: 'tokenizer_config.json', bytes: 443, sha256: 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b' },
  },
} as const;

export const KNOWLEDGE_RUNTIME = {
  'onnxruntime-node': { version: '1.22.0', license: 'MIT', url: 'https://registry.npmjs.org/onnxruntime-node/-/onnxruntime-node-1.22.0.tgz', sha512: 'QaAqr7PFekrmEsmu1rpw7OxJYyG+iACjNHoNtQIVt9Oh7st8WDPIIUe6KhF9l35HVJTJd9CV1rePoPmKhSV26g==' },
  'onnxruntime-common': { version: '1.22.0', license: 'MIT', url: 'https://registry.npmjs.org/onnxruntime-common/-/onnxruntime-common-1.22.0.tgz', sha512: 'vcuaNWgtF2dGQu/EP5P8UI5rEPEYqXG2sPPe5j9lg2TY/biJF8eWklTMwlDO08iuXq48xJo0awqIpK5mPG+IxA==' },
  '@huggingface/tokenizers': { version: '0.2.0', license: 'Apache-2.0', url: 'https://registry.npmjs.org/@huggingface/tokenizers/-/tokenizers-0.2.0.tgz', sha512: 'LidMHe1FpcSYH4vcSjXooda34pC0M8m1gmDOv7SQi6Iv+ib1zX7J3sHBCC9/3FPCkn2k1b55FneVqMRxrr99pg==' },
} as const;

type Tokenizer = { encode(text: string, options: { add_special_tokens: boolean }): { ids: number[] } };

/** Give each paragraph its own heading context while retaining the original UTF-16 coordinate space. */
function passageWindows(tokenizer: Tokenizer, text: string, headings: readonly string[]): KnowledgePassage[] {
  if (!/\r?\n[ \t]*\r?\n/.test(text)) return encodeBounds(tokenizer,text,headings);
  const windows: KnowledgePassage[] = [];
  let start = 0;
  for (const gap of text.matchAll(/(?:\r?\n[ \t]*){2,}|$/g)) {
    const paragraph = text.slice(start,gap.index);
    if (paragraph.trim()) {
      for (const part of encodeBounds(tokenizer,paragraph,headings)) {
        windows.push({...part,start:part.start+start,end:part.end+start});
      }
      if (windows.length > 32) return encodeBounds(tokenizer,text,headings);
    }
    start = gap.index + gap[0].length;
  }
  return windows.length > 1 ? windows : encodeBounds(tokenizer,text,headings);
}

/** Measure the actual E5 input, including its prompt, headings and special tokens, before inference. */
function encodeBounds(tokenizer: Tokenizer, text: string, headings: readonly string[]): KnowledgePassage[] {
  const count = (input: string) => tokenizer.encode('passage: ' + input, {add_special_tokens:true}).ids.length;
  let title = headings.join(' / ');
  const whole = title + '\n' + text;
  const size = count(whole);
  if (size <= 512) return [{input:whole,start:0,end:text.length,tokens:size}];
  // Pathological title paths must not consume the entire body budget.
  while (count(title) > 64) {
    const points = Array.from(title);
    title = points.slice(Math.ceil(points.length / 2)).join('');
  }
  const offsets = [0];
  for (const char of text) offsets.push(offsets.at(-1)! + char.length);
  const windows: KnowledgePassage[] = [];
  const last = offsets.length - 1;
  let first = 0;
  while (first < last) {
    if (windows.length >= 32) throw Error('Too many passage windows');
    const start = offsets[first]!;
    const input = (end: number) => title + '\n' + text.slice(start,offsets[end]);
    // Keep every long-section evidence window short enough to display without clipping its tail.
    let end = Math.min(last,first + 240);
    if (count(input(end)) > 512) {
      let low = first, high = end;
      while (high - low > 1) {
        const mid = Math.floor((low + high) / 2);
        if (count(input(mid)) <= 512) low = mid; else high = mid;
      }
      end = low;
    }
    if (end <= first) throw Error('Passage cannot fit the model budget');
    const body = input(end), tokens = count(body);
    if (tokens > 512) throw Error('Passage exceeds the model budget');
    windows.push({input:body,start,end:offsets[end]!,tokens});
    if (end === last) break;
    first = end - Math.min(32,Math.floor((end - first) / 4));
  }
  // A short closing paragraph can be topically unrelated to a long preceding record.
  const tail = Math.max(text.trimEnd().lastIndexOf('\n'),text.trimEnd().slice(0,-1).search(/[。！？][^。！？]*$/u)) + 1;
  const final = windows.at(-1)!;
  if (windows.length < 32 && tail > final.start && text.slice(tail).trim()) {
    const input = title + '\n' + text.slice(tail);
    const tokens = count(input);
    const cut = tail + (text.codePointAt(tail)! > 0xffff ? 2 : 1);
    if (tokens <= 512 && cut < text.length && cut > (windows.at(-2)?.end ?? 0)) {
      const preceding = title + '\n' + text.slice(final.start,cut);
      const previousTokens = count(preceding);
      if (previousTokens <= 512) {
        windows[windows.length - 1] = {input:preceding,start:final.start,end:cut,tokens:previousTokens};
        windows.push({input,start:tail,end:text.length,tokens});
      }
    }
  }
  return windows;
}
interface OrtTensor { dims: readonly number[]; data: Float32Array | BigInt64Array }
interface OrtSession {
  inputNames: readonly string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
  release(): Promise<void>;
}
type Ort = {
  InferenceSession: { create(model: string, options: { executionProviders: ['cpu']; intraOpNumThreads: number; logSeverityLevel: number }): Promise<OrtSession> };
  Tensor: new (type: 'int64', values: BigInt64Array, dims: readonly number[]) => OrtTensor;
};
const packaged = fileURLToPath(new URL('../../knowledge-vector-runtime/', import.meta.url));
const modelFiles = Object.entries(KNOWLEDGE_MODEL.files);
const require = createRequire(import.meta.url);
const localModelId = `multilingual-e5-small/int8/${KNOWLEDGE_MODEL.conversionRevision}/windows-v3`;
let alignment: Promise<KnowledgeAlignment | undefined> | undefined;

async function hash(file: string): Promise<string> {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(file)) sha.update(chunk);
  return sha.digest('hex');
}

/** Runs the pinned model on the host CPU. Loading requires local artifacts and contains no network client. */
export function createLocalKnowledgeEmbedder(runtime: string): KnowledgeEmbedder {
  const installed = process.env.HARNESS_KNOWLEDGE_VECTOR_ROOT?.trim();
  const bundle = installed ? resolve(installed) : packaged;
  const packages = join(bundle, 'node_modules');
  const dimensions = KNOWLEDGE_MODEL.dimensions;
  let loaded: Promise<{ ort: Ort; session: OrtSession; tokenizer: Tokenizer }> | undefined;
  let failedAt = 0;
  let queue = Promise.resolve<unknown>(undefined);
  let closing = false;

  function describeModel(): [string, string][] {
    const directories = [canonicalFile(runtime, 'knowledge/model'), join(bundle, 'model')];
    for (const directory of directories) {
      const files = modelFiles.map(([name, info]) => ({ name, info, path: join(directory, name) }));
      if (files.every(file => {
        try { const stats = statSync(file.path); return stats.isFile() && stats.size === file.info.bytes; }
        catch { return false; }
      })) return files.map(file => [file.name, canonicalFile(directory, file.name)]);
    }
    return [];
  }
  function availability(): 'pending' | 'model-missing' | 'model-error' {
    try {
      if (!describeModel().length || !statSync(join(packages, 'onnxruntime-node', 'package.json')).isFile()) return 'model-missing';
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'model-missing' : 'model-error';
    }
    return failedAt && Date.now() - failedAt < 30_000 ? 'model-error' : 'pending';
  }
  async function initialize() {
    const paths = new Map(describeModel());
    if (!paths.size) throw new Error('E5 artifacts are missing');
    await Promise.all(modelFiles.map(async ([name, info]) => {
      if (await hash(paths.get(name)!) !== info.sha256) throw new Error('E5 artifact verification failed');
    }));
    for (const [name, expected] of Object.entries(KNOWLEDGE_RUNTIME)) {
      const manifest = JSON.parse(await readFile(join(packages, name, 'package.json'), 'utf8'));
      if (manifest.name !== name || manifest.version !== expected.version) throw new Error('Unexpected knowledge runtime version');
    }
    const ort = require(join(packages, 'onnxruntime-node')) as Ort;
    const { Tokenizer } = require(join(packages, '@huggingface', 'tokenizers', 'dist', 'tokenizers.cjs')) as {
      Tokenizer: new (json: unknown, config: unknown) => Tokenizer;
    };
    const tokenizer = new Tokenizer(JSON.parse(await readFile(paths.get('tokenizer.json')!, 'utf8')),
      JSON.parse(await readFile(paths.get('tokenizer_config.json')!, 'utf8')));
    const session = await ort.InferenceSession.create(paths.get('model_int8.onnx')!, {
      executionProviders: ['cpu'], intraOpNumThreads: 2, logSeverityLevel: 3,
    });
    return { ort, session, tokenizer };
  }
  /** Share the same verified tokenizer and CPU session for planning and inference. */
  function ready() {
    if (closing || availability() !== 'pending') throw new Error('Local knowledge model is unavailable');
    loaded ??= initialize().catch(error => { failedAt = Date.now(); loaded = undefined; throw error; });
    return loaded;
  }
  /** Mean-pool only the requested contextual token rows and normalize for cosine comparisons. */
  function pooled(data: Float32Array,start: number,end: number) {
    const mean = new Float32Array(dimensions);
    for (let i = start * dimensions; i < end * dimensions; i++) mean[i % dimensions]! += data[i]! / (end-start);
    const magnitude = Math.hypot(...mean);
    if (!Number.isFinite(magnitude) || magnitude <= 0) throw new Error('Invalid E5 embedding');
    return mean.map(item => item / magnitude);
  }

  /** Run one contextual pass per input, optionally exposing complete token rows for late pooling. */
  async function infer(texts: readonly string[], kind: 'query' | 'passage',
    inspect?: (data:Float32Array, ids:number[], tokenizer:Tokenizer)=>void) {
    const { session, ort, tokenizer } = await ready();
    const vectors: Float32Array[] = [];
    for (const text of texts) {
      const tokenIds = tokenizer.encode(`${kind}: ${text}`, { add_special_tokens: true }).ids;
      if (inspect && tokenIds.length > 512) continue;
      if (tokenIds.length > 512) tokenIds.splice(511, tokenIds.length - 511, tokenIds.at(-1)!);
      const size = tokenIds.length;
      const shape = [1, size];
      const mask = new BigInt64Array(size).fill(1n);
      const tensors: Record<string, OrtTensor> = {
        input_ids: new ort.Tensor('int64', BigInt64Array.from(tokenIds.map(BigInt)), shape),
        attention_mask: new ort.Tensor('int64', mask, shape),
      };
      if (session.inputNames.includes('token_type_ids')) tensors.token_type_ids = new ort.Tensor('int64', new BigInt64Array(size), shape);
      const { last_hidden_state: output } = await session.run(tensors);
      if (!output || output.dims[0] !== 1 || output.dims[1] !== size || output.dims[2] !== dimensions || !(output.data instanceof Float32Array)) {
        throw new Error('Unexpected E5 output');
      }
      if (inspect) inspect(output.data,tokenIds,tokenizer);
      else vectors.push(pooled(output.data,0,size));
    }
    return vectors;
  }
  return {
    id: localModelId, dimensions, availability, calibration: 'local-e5',
    async alignment(id) {
      if (id !== localModelId || this.id !== id || this.dimensions !== dimensions) return;
      await ready();
      alignment ??= trainAlignment(this).catch(() => undefined);
      return alignment;
    },
    async passages(text, headings) { return passageWindows((await ready()).tokenizer,text,headings); },
    async lateChunks(text,headings) {
      const chunks: ContextChunk[] = [];
      const prefix = headings.join(' / ') + '\n';
      const input = prefix + text;
      const next = queue.then(() => infer([input],'passage',(data,ids,tokenizer) => {
        // A tokenizer may merge punctuation across a boundary. Keep only verified token prefixes.
        function boundary(end: number) {
          const partial = tokenizer.encode('passage: ' + prefix + text.slice(0,end),{add_special_tokens:true}).ids;
          partial.pop();
          return partial.every((token,i)=>ids[i]===token) ? partial.length : -1;
        }
        let first = Math.max(1,boundary(0)), start = 0;
        const target = Math.max(64,Math.ceil(text.length/8));
        for (const stop of text.matchAll(/[。！？!?]+|\.(?=\s|$)|\r?\n+|$/gu)) {
          const end = stop.index+stop[0].length;
          if (end === start || (end < text.length && (end-start < target || chunks.length >= 7))) continue;
          const last = end === text.length ? ids.length-1 : boundary(end);
          if (last <= first) continue;
          chunks.push({start,end,vector:pooled(data,first,last)});
          first = last;
          start = end;
        }
      }));
      queue = next.catch(()=>{});
      await next;
      return chunks;
    },
    minSimilarity: query => /\p{Script=Han}/u.test(query) ? 0.835 : 0.815,
    embed(texts, kind) {
      const next = queue.then(() => infer(texts, kind));
      queue = next.catch(() => {});
      return next;
    },
    async close() { closing = true; await queue; await (await loaded)?.session.release(); },
  };
}
