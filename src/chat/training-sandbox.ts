/** Packaged offline critic. Only compiled predicates and the fixed evaluator enter a fresh MXC container. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync,
  realpathSync, writeFileSync } from 'node:fs';
import { win32 as path } from 'node:path';
import { runWindowsMxc } from '../execution/windows-mxc.ts';
import { compileCase, proposeCandidates, replayCandidates, replayPolicy, uniqueCases, type proposePolicy } from './training-replay.ts';

const nodePath = path.normalize('E:/LLMLocal/mcp/runtime/node/node.exe');
const nodeDigest = 'b3094d0b49f9ad602262a9921551737bb97637c05dd357a06ae98188d7290aa3';
const tempRoot = path.normalize('E:/agent/codex/tmp');
const desktopExecutor = path.join(tempRoot, 'trutina-desktop/tools/wxc-exec.exe');
const policy = new URL('./training-replay.ts', import.meta.url);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
// These two historical hashes differ only by the checkout's line endings.
const historical = new Set(['1667b461ec156fba3c8624d40c6a8b7dd07383704e287f4341ba4d184d9e800e',
  'eb9e7ad92057b3c21f0ba2f222a87ac1176e0bc1540de44309634e28984d93d0']);
const restrictions = { canSpawn: false, canWrite: false, canReadProfile: false } as const;
type Items = Parameters<typeof uniqueCases>[0];
export type TrainingBundle = {
  evaluator: string; sandbox: typeof restrictions;
  samples: ReturnType<typeof uniqueCases>; proposal: ReturnType<typeof proposeCandidates>; result: ReturnType<typeof replayCandidates>;
};

/** Reject aliases and junctions before creating anything beneath a path, including its intermediate directories. */
function physical(value: string | undefined, file = false) {
  if (!value || !/^[a-z]:[\\/]/iu.test(value) || /[:<>"|?*\x00-\x1f]/u.test(value.slice(2))) throw Error('训练路径无效');
  const parts = value.slice(3).split(/[\\/]/u);
  if (parts.some(part => !part || /[. ]$/u.test(part))) throw Error('训练路径无效');
  let current = path.parse(value).root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (!info || info.isSymbolicLink() || (file && index === parts.length - 1
      ? !info.isFile() || info.nlink !== 1 : !info.isDirectory()) || path.relative(current, realpathSync.native(current))) {
      throw Error('训练路径不存在、经过链接或已重定向');
    }
  }
  return current;
}

/** Electron's executable is not the approved Node. Hash the fixed file through one handle on every invocation. */
function pinnedNode() {
  const file = physical(nodePath, true);
  const fd = openSync(file, 'r');
  try {
    const before = fstatSync(fd, { bigint: true });
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (;;) {
      const count = readSync(fd, buffer);
      if (!count) break;
      hash.update(buffer.subarray(0, count));
    }
    const after = lstatSync(file, { bigint: true });
    if (hash.digest('hex') !== nodeDigest || after.nlink !== 1n || before.ino !== after.ino
      || before.dev !== after.dev || before.size !== after.size || before.ctimeNs !== after.ctimeNs) {
      throw Error('训练 Node 指纹不符');
    }
    return file;
  } finally { closeSync(fd); }
}

/** The desktop profile may live on another drive. Only the verified temp parent may host a training run. */
function trainingRoot() {
  const desktop = process.env.HARNESS_DESKTOP === '1';
  const supplied = desktop ? process.env.TEMP : process.env.HARNESS_DATA_ROOT;
  if (!supplied || !/^e:[\\/]agent[\\/]codex[\\/]tmp[\\/]/iu.test(supplied)) throw Error('训练临时区越界');
  const checked = physical(supplied);
  const parent = desktop ? path.dirname(checked) : checked;
  const rel = path.relative(tempRoot, parent);
  if (!rel || path.isAbsolute(rel) || rel.startsWith('..')) throw Error('训练临时区越界');
  return physical(mkdtempSync(path.join(parent, 'critic-')));
}

/** Recompute the entire offline receipt. Historical v1 is readable but cannot enter the v2 ledger. */
export function verifyReplay(value: unknown) {
  const { evaluator, proposal, samples: input } = value as {
    evaluator: string; proposal: TrainingBundle['proposal'] | ReturnType<typeof proposePolicy>; samples: TrainingBundle['samples'];
  };
  const legacy = !('candidates' in proposal);
  if (legacy) assert.ok(historical.has(evaluator), '旧批次评分器指纹不符');
  else assert.equal(evaluator, sha(readFileSync(policy)));
  const samples = legacy ? input.map(compileCase) : uniqueCases(input);
  const result = legacy ? replayPolicy(samples, proposal) : replayCandidates(samples, proposal);
  assert.deepEqual(value, { samples, proposal, sandbox: restrictions, result, evaluator });
  return result;
}

/** The only worker entry point. Neither the executable nor loader flags come from training input. */
export async function runTraining(items: Items): Promise<TrainingBundle> {
  if (arguments.length !== 1 || process.platform !== 'win32' || process.arch !== 'x64') throw Error('训练参数或运行平台无效');
  const samples = uniqueCases(items);
  const proposal = proposeCandidates(samples);
  const executor = physical(process.env.HARNESS_WINDOWS_MXC_EXE ?? desktopExecutor, true);
  const executable = pinnedNode();
  const runtimeRoot = trainingRoot();
  const inputs = path.join(runtimeRoot, 'in'), scratch = path.join(runtimeRoot, 'tmp');
  mkdirSync(inputs);
  mkdirSync(scratch);
  const source = readFileSync(policy);
  writeFileSync(path.join(physical(inputs), 'critic.ts'), source, { flag: 'wx' });
  writeFileSync(path.join(inputs, 'sample.json'), JSON.stringify({ samples, proposal }), { flag: 'wx' });
  // MXC rewrites TEMP/TMP. Restore only this invocation's empty scratch, before importing the evaluator.
  const scratchPrelude = 'data:text/javascript,' + encodeURIComponent([
    'const dir = process.env.TMPDIR;',
    'if (dir !== ' + JSON.stringify(physical(scratch)) + ') throw Error("Invalid training scratch");',
    'process.env.TEMP = dir; process.env.TMP = dir;',
  ].join('\n'));
  const code = [
    "import {readFileSync} from 'node:fs';",
    "import {replayCandidates} from './critic.ts';",
    "const {samples,proposal}=JSON.parse(readFileSync('sample.json','utf8'));",
    "const sandbox={canSpawn:process.permission.has('child'),canWrite:process.permission.has('fs.write'),",
    "canReadProfile:process.permission.has('fs.read', process.env.USERPROFILE)};",
    "console.log(JSON.stringify({sandbox,result:replayCandidates(samples,proposal)}))",
  ].join('\n');
  const response = await runWindowsMxc({ executor, executable, runtimeRoot, cwd: inputs, readRoots: [inputs], scratch,
    argv: ['--import', scratchPrelude, '--permission', '--allow-fs-read=' + inputs, '--input-type=module', '-e', code],
    timeoutMs: 10_000 });
  if (response.exitCode) throw Error('隔离评分失败');
  const { sandbox, result } = JSON.parse(response.stdout);
  const bundle: TrainingBundle = { samples, proposal, sandbox, result, evaluator: sha(source) };
  verifyReplay(bundle);
  return bundle;
}
