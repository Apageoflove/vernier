import { createRequire } from 'node:module';
import type { ForecastLeg } from './adaptive-cost.ts';
import type { StepUsage } from './types.ts';

type Amount = { requests: number; tokens: number; microUSD: number };
type ReceiptState = {
  previous: boolean; same: boolean; capped: boolean; allowCeiling: boolean; missing: boolean;
  modelMatches: boolean; measured: boolean; reservedTokens: number; reservedMicros: number;
  tokens: number; micros: number;
};

type Route = {
  tier: number; metered: boolean; family: string; utility: number; merit: number; band: number;
  price: number | undefined; samples: number; successes: number; lastFailure: boolean;
  general: number | undefined; metrics: Array<number | undefined>;
};

interface Kernel {
  KERNEL_ABI: number;
  continuationOffsets(body:string): [number, number];
  memoryBuckets(vector:Float32Array): number[];
  memorySimilarity(query:Float32Array,rows:readonly Float32Array[]): number;
  continuationSplice(body:string,chunk:string,child:boolean): number | null;
  handoffDue(tokens:number,window:number,last?:number,size?:number): boolean;
  contextKeep(header:string, turns:string[], budget:number):number;
  estimateTokens(text:string):number;
  SearchIndex: new (width: number) => {project(batch: readonly Float32Array[]): Uint32Array};
  dotBatch(rows: Uint8Array[], queries: readonly Float32Array[]): Float64Array;
  forecastPeers(tariff: NonNullable<ForecastLeg['tariff']>, rows: Float64Array): Float64Array;
  forecast(legs: readonly ForecastLeg[]): {
    micros: number;
    stages: [number, number, number, number, number, number];
    components: [number, number, number, number, number];
    assumed: string[];
  } | null;
  settlement(steps: readonly StepUsage[], expected: number): number | null;
  permitsDebit(limit: Amount, protectedMain: Amount, spent: Amount, held: Amount, debit: Amount, main: boolean): boolean;
  receiptOutcome(state: ReceiptState): 'duplicate' | 'conflict' | 'ceiling' | 'frozen' | 'settled';
  selectRoute(rows: Route[], qualityFirst: boolean, specialist: boolean): {
    primary: number; alternate?: number; first: number[]; omitted: number;
  } | null;
  ShellPolicy: new (direct: string[]) => { needsIsolation(command: string, dialect: string): boolean };
  PassageScorer: new (center: Float32Array, direction: Float32Array,
    queries: Array<{ topic: Float32Array; corrected: Float32Array }>,
    background?: Float32Array, subject?: Float32Array) => {
      score(bytes: Uint8Array): { topics: number[]; corrected: number[]; background?: number; subject?: number } | null;
    };
}

const modules = ['shell','alignment','index','context','scan','cost','budget','routing'] as const;
type Module = typeof modules[number];
const enabled = new Set<string>();
for (const option of process.execArgv) {
  const mode = /^--conditions=vernier-rust(?:-(.*))?$/.exec(option);
  if (!mode) continue;
  if (mode[1] === undefined) modules.forEach(name => enabled.add(name));
  else if (mode[1] === 'fast') ['shell','alignment','index','context','scan'].forEach(name => enabled.add(name));
  else if (modules.some(name => name === mode[1])) enabled.add(mode[1]);
  else throw new Error('未知的 Rust 模块 ' + mode[1]);
}
function loadKernel(): Readonly<Kernel> | undefined {
  if (!enabled.size) return;
  const binding: Kernel = createRequire(import.meta.url)('../../rust/target/vernier_node.node');
  const required = ['ShellPolicy', 'forecast', 'forecastPeers', 'settlement', 'permitsDebit', 'receiptOutcome',
    'selectRoute', 'PassageScorer', 'SearchIndex','dotBatch','contextKeep','estimateTokens',
    'continuationOffsets','continuationSplice','handoffDue','memoryBuckets','memorySimilarity'] as const;
  if (binding.KERNEL_ABI !== 2 || required.some(name => typeof binding[name] !== 'function')) {
    throw new Error('Rust 内核版本不匹配，请按当前平台重新构建原生模块，参见 rust/NOTES.txt');
  }
  return Object.freeze(binding);
}

export const nativeKernel = loadKernel();
export const kernelFor = (name: Module) => enabled.has(name) ? nativeKernel : undefined;
