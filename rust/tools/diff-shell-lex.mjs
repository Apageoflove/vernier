// Live differential test: the Rust binding (rust/target/vernier_node.node) against the
// TypeScript implementation (src/chat/shell-lex.ts), on seeded pseudo-random input.
//
//   node --disable-warning=ExperimentalWarning rust/tools/diff-shell-lex.mjs
//        [--seed N] [--count N] [--bench] [--dump FILE] [--self-test]
//
// Every input is run through all four functions; lexShell is compared for both dialects.
// Prints seed, input count and mismatch count. On a mismatch the input is shrunk to a minimal
// reproduction, printed as a code unit array, and the process exits non-zero.
//   --bench      also time TS and the binding on the same inputs (record only, not a gate)
//   --dump FILE  write the inputs as binary (u32 count, then u32 length + u16 LE units each) so
//                the Rust core can be timed on the very same batch (examples/bench.rs)
//   --self-test  compare against a deliberately broken binding and require that the mismatch is
//                detected and shrunk; proves the harness can fail
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const require = createRequire(import.meta.url);
const ts = await import(new URL('../../src/chat/shell-lex.ts', import.meta.url).href);
const native = require(fileURLToPath(new URL('../target/vernier_node.node', import.meta.url)));

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined) throw new Error(`${name} needs a value`);
  return value;
}
const SEED = Number(option('--seed', '0x5eed1217')) >>> 0;
const COUNT = Number(option('--count', '200000'));
const BENCH = process.argv.includes('--bench');
const DUMP = option('--dump', null);
const SELF_TEST = process.argv.includes('--self-test');
if (!Number.isInteger(COUNT) || COUNT <= 0) throw new Error('--count must be a positive integer');

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Alphabet biased towards everything the scanner branches on.
const HOT = ['"', "'", '`', '\\', '$', '(', ')', '{', '}', '<', '>', '&', '|', ';', '#', '@', '\n', '\r', ' ', '\t'];
const WARM = [
  'a', 'b', 'x', 'Z', '0', '1', '2', '9', '_', ':', '-', '=', '/', '.', 'n', 't', 'r', 'v', 'f', 'e',
  '\r\n', '&&', '||', '2>&1', '&>', '>>', '<#', '#>', "@'", "'@", '@"', '"@', '$(', '${', "''",
  // every \s flavour, plus look-alikes that are not \s
  '\u000b', '\u000c', '\u00a0', '\u1680', '\u2000', '\u2005', '\u200a', '\u2028', '\u2029', '\u202f', '\u205f',
  '\u3000', '\ufeff', '\u0085', '\u200b', '\u180e',
  // smart quotes, non-ASCII BMP, non-BMP pairs
  '\u2018', '\u2019', '\u201c', '\u201d', '\u00e9', '\u4e2d', '\u0660', '\ud83d\ude00', '\ud840\udc00', '\udbff\udfff',
  // lone surrogates
  '\ud800', '\udbff', '\udc00', '\udfff', '\ud83d', '\ude00',
  '\u0000', '\uffff',
];

function generate(seed, count) {
  const random = mulberry32(seed);
  const inputs = new Array(count);
  for (let n = 0; n < count; n++) {
    const shape = random();
    const target = shape < 0.1 ? Math.floor(random() * 4) : shape < 0.85 ? Math.floor(random() * 33) : Math.floor(random() * 161);
    const arbitraryShare = random() < 0.2 ? 0.25 : 0;
    let s = '';
    while (s.length < target) {
      const pick = random();
      if (pick < arbitraryShare) s += String.fromCharCode(Math.floor(random() * 0x10000));
      else if (pick < 0.62) s += HOT[Math.floor(random() * HOT.length)];
      else s += WARM[Math.floor(random() * WARM.length)];
    }
    inputs[n] = s;
  }
  return inputs;
}

const DIALECTS = ['bash', 'powershell'];
/** The comparisons made for every input: [label, implementation => result]. */
const PROBES = [
  ['splitShellSegmentsConservative', (impl, s) => impl.splitShellSegmentsConservative(s)],
  ['tokenizeShellSegmentConservative', (impl, s) => impl.tokenizeShellSegmentConservative(s)],
  ['dialectOfTool', (impl, s) => impl.dialectOfTool(s)],
  ...DIALECTS.map((dialect) => [`lexShell[${dialect}]`, (impl, s) => impl.lexShell(s, dialect)]),
];

const units = (s) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i));

/** Greedy chunk removal (ddmin style) down to a 1-minimal input that still mismatches. */
function shrink(input, stillFails) {
  let current = input;
  let chunk = Math.max(1, current.length >> 1);
  while (chunk >= 1) {
    let removed = false;
    for (let start = 0; start < current.length; ) {
      const candidate = current.slice(0, start) + current.slice(start + chunk);
      if (candidate.length < current.length && stillFails(candidate)) { current = candidate; removed = true; }
      else start += chunk;
    }
    if (!removed) chunk >>= 1;
  }
  return current;
}

function compare(candidate, inputs, label) {
  const mismatches = [];
  let comparisons = 0;
  const step = Math.max(1, Math.floor(inputs.length / 10));
  for (let n = 0; n < inputs.length; n++) {
    const s = inputs[n];
    for (const [name, run] of PROBES) {
      comparisons++;
      if (!isDeepStrictEqual(run(candidate, s), run(ts, s))) {
        if (mismatches.length < 5) mismatches.push({ index: n, name, run, input: s });
        else mismatches.total = (mismatches.total ?? 5) + 1;
      }
    }
    if ((n + 1) % step === 0) console.log(`  [${label}] ${n + 1}/${inputs.length} inputs, mismatches so far: ${mismatches.total ?? mismatches.length}`);
  }
  return { comparisons, mismatches, total: mismatches.total ?? mismatches.length };
}

function report(candidate, mismatches) {
  for (const { index, name, run, input } of mismatches) {
    const minimal = shrink(input, (s) => !isDeepStrictEqual(run(candidate, s), run(ts, s)));
    console.error(`MISMATCH ${name} at input #${index}`);
    console.error(`  original units (${input.length}): ${JSON.stringify(units(input))}`);
    console.error(`  minimal  units (${minimal.length}): ${JSON.stringify(units(minimal))}`);
    console.error(`  typescript: ${JSON.stringify(run(ts, minimal))}`);
    console.error(`  rust:       ${JSON.stringify(run(candidate, minimal))}`);
  }
}

const inputs = generate(SEED, COUNT);
const totalUnits = inputs.reduce((sum, s) => sum + s.length, 0);
const illFormed = inputs.reduce((sum, s) => sum + (s.isWellFormed() ? 0 : 1), 0);
console.log(`seed=0x${SEED.toString(16)} inputs=${COUNT} codeUnits=${totalUnits} illFormedInputs=${illFormed} dialects=${DIALECTS.join(',')}`);

if (SELF_TEST) {
  // A binding that is wrong in exactly one way: it drops U+2028 before lexing.
  const broken = { ...native, lexShell: (s, dialect) => native.lexShell(s.replaceAll('\u2028', ''), dialect) };
  const { mismatches, total } = compare(broken, inputs, 'self-test');
  if (total === 0) { console.error('SELF-TEST FAILED: the injected fault was not detected'); process.exit(1); }
  const first = mismatches[0];
  const minimal = shrink(first.input, (s) => !isDeepStrictEqual(first.run(broken, s), first.run(ts, s)));
  console.log(`self-test: injected fault detected ${total} times; first shrunk from ${first.input.length} to ${minimal.length} unit(s): ${JSON.stringify(units(minimal))}`);
  if (minimal.length > 2 || !minimal.includes('\u2028')) { console.error('SELF-TEST FAILED: shrinking did not isolate the fault'); process.exit(1); }
  console.log('SELF-TEST OK');
  process.exit(0);
}

const { comparisons, mismatches, total } = compare(native, inputs, 'diff');
console.log(`seed=0x${SEED.toString(16)} inputs=${COUNT} comparisons=${comparisons} mismatches=${total}`);
if (total > 0) {
  report(native, mismatches);
  console.error(`DIFF FAILED: ${total} mismatch(es)`);
  process.exit(1);
}

if (DUMP) {
  const buffer = Buffer.alloc(4 + inputs.length * 4 + totalUnits * 2);
  let offset = buffer.writeUInt32LE(inputs.length, 0);
  for (const s of inputs) {
    offset = buffer.writeUInt32LE(s.length, offset);
    for (let i = 0; i < s.length; i++) offset = buffer.writeUInt16LE(s.charCodeAt(i), offset);
  }
  writeFileSync(DUMP, buffer);
  console.log(`dumped ${inputs.length} inputs (${buffer.length} bytes) to ${DUMP}`);
}

if (BENCH) {
  // Record only. Same inputs, same five calls per input; results are discarded.
  const time = (impl) => {
    let sink = 0;
    const started = process.hrtime.bigint();
    for (const s of inputs) for (const [, run] of PROBES) sink += run(impl, s).length ?? 0;
    return { ms: Number(process.hrtime.bigint() - started) / 1e6, sink };
  };
  const rounds = 3;
  for (const [label, impl] of [['typescript', ts], ['binding', native]]) {
    const samples = [];
    for (let round = 0; round < rounds; round++) samples.push(time(impl).ms);
    console.log(`bench ${label}: ${samples.map((ms) => ms.toFixed(1)).join(' / ')} ms (${rounds} rounds, ${COUNT} inputs x ${PROBES.length} calls)`);
  }
}
console.log('DIFF OK');
