#!/usr/bin/env node
/**
 * Phase E / E1 — the live-smoke gate.
 *
 * The repository already has eleven `*-live.mjs` tests that talk to real models and real services. What was
 * missing is the gate: a single entry point that
 *   - does NOTHING by default (no request, no cost, exit 0),
 *   - needs an explicit `--live` plus a call ceiling (`--max-calls`) and a cost ceiling (`--max-cost-usd`)
 *     before it will send anything,
 *   - refuses an unknown flag instead of ignoring it,
 *   - names every verification debt from 方案 v3 §11.7 and says what each one needs,
 *   - and really checks the one debt that can be settled on this machine: whether a hook child process
 *     writes to the C-drive TEMP.
 *
 * Nothing here reads a credential from the environment; the live checks, when they are enabled, run the
 * existing `*-live.mjs` files as child processes so each one keeps its own setup.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHILD_TEMP_KEYS, cents, childTempVerdict, mayContinue, reportedCost, tempPathKey } from './live-smoke-lib.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const node = process.execPath;

/** Every verification debt of 方案 v3 §11.7, with what settling it needs. */
const DEBTS = [
  { id: 'auto-model-switch', title: '是否真会自动切换模型（Q4 / R-044）；supervisor mode:auto 是否真会升档',
    needs: '需要真实模型：只有真实路由才能观察是否换档', live: true },
  { id: 'provider-templates', title: 'provider-templates.ts 里的旧模型名是否仍可用；各 provider 的实际路由与可用性',
    needs: '需要外部服务：要逐个 provider 发起真实请求', live: true },
  { id: 'child-temp', title: 'user-hooks.ts 的 hook 子进程是否写 C 盘 TEMP（A1 之后应已关闭）',
    needs: '本机可验证：在子进程中运行 childEnv，逐项核对三项临时路径', live: false },
  { id: 'skills-mcp', title: 'skills 与 MCP 的外部实际可用性；错误签名与 RD 正则是否等价（R-116）',
    needs: '需要外部服务：MCP 服务器与外部 skill 目录', live: true },
  { id: 'inferred-counterfactuals', title: '指南里所有标「（推断）」的反事实预期',
    needs: '需要真实模型：要逐条构造反事实并观察', live: true },
];

const USAGE = `live-smoke: 默认不发起任何请求。

用法：
  node scripts/live-smoke.mjs                     # 只列出检查项，不发起任何请求（exit 0）
  node scripts/live-smoke.mjs --check-child-temp  # 只跑本机可验证的那一项（不发请求）
  node scripts/live-smoke.mjs --live --max-calls=3 --max-cost-usd=0.5
                                                  # 真正发起请求；两个上限都必须给

上限：
  --max-calls=N        最多运行 N 个 live 用例文件（默认 3）
  --max-cost-usd=X     累计费用上限。每个用例启动前检查累计：已达上限则不再启动（exit 2）。
                       单个用例的花费只有跑完才知道，所以某个用例自身把累计推过上限是拦不住的；
                       这种情况同样 exit 2，并报告真实累计与超出金额。

费用口径：
  每个用例必须自己打印一行 cost_usd=<数字>。没有这一行的用例，其费用记为 unknown；
  累计一旦含 unknown，门禁就停下（exit 4），不会在不知道花了多少的情况下继续。
  累计按整数美分相加，不按浮点。
  某个用例非零退出，门禁停下（exit 3）。
  --tests-dir=PATH     只给测试用：换一个目录当用例来源；仍然需要 --live 与两个上限。
`;

function parse(argv) {
  const out = { live: false, maxCalls: 0, maxCost: null, checkChildTemp: false, help: false, testsDir: null };
  for (const arg of argv) {
    if (arg === '--live') out.live = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--check-child-temp') out.checkChildTemp = true;
    else if (arg.startsWith('--max-calls=')) out.maxCalls = Number(arg.slice('--max-calls='.length));
    else if (arg.startsWith('--max-cost-usd=')) out.maxCost = Number(arg.slice('--max-cost-usd='.length));
    else if (arg.startsWith('--tests-dir=')) out.testsDir = arg.slice('--tests-dir='.length);
    else { console.error(`live-smoke: 未知参数 ${arg}（不忽略未知参数）\n\n${USAGE}`); process.exit(2); }
  }
  return out;
}

/** Probe the hook environment in a child and compare it with the caller's configured paths. */
async function checkChildTemp() {
  const script = join(root, 'src/chat/child-env.ts');
  if (!existsSync(script)) { console.error('child-temp: FAIL (src/chat/child-env.ts 不存在)'); return 1; }
  const probe = `import { childEnv } from ${JSON.stringify(new URL('../src/chat/child-env.ts', import.meta.url).href)};
const env = childEnv(process.env);
console.log(JSON.stringify({ TEMP: env.TEMP, TMP: env.TMP, TMPDIR: env.TMPDIR }));`;
  const policy = { windows: process.platform === 'win32', systemDrive: process.env.SystemDrive };
  try {
    const { scratchRoot, writeDataRoot } = await import('../src/security/write-roots.ts');
    const fallback = scratchRoot();
    const data = writeDataRoot();
    // childEnv creates scratch and cache directories. Refuse unsafe roots before starting the probe.
    if (!tempPathKey(data, policy) || !tempPathKey(fallback, policy)) {
      console.error(`child-temp: FAIL (应用数据根或临时目录无效或位于系统盘：${data}、${fallback})`);
      return 1;
    }
    for (const key of CHILD_TEMP_KEYS) {
      const configured = process.env[key];
      if (configured !== undefined && !tempPathKey(configured, policy)) {
        console.error(`child-temp: FAIL (${key} 配置无效或位于系统盘：${configured})`);
        return 1;
      }
    }
    const text = execFileSync(node, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', probe], { encoding: 'utf8', cwd: root, timeout: 60000 });
    const temps = JSON.parse(text);
    for (const key of CHILD_TEMP_KEYS) console.log(`child-temp: ${key}=${temps?.[key] ?? '未报告'}`);
    const verdict = childTempVerdict(temps, process.env, { ...policy, fallback });
    if (!verdict.ok) { console.error(`child-temp: FAIL (${verdict.reason})`); return 1; }
    console.log(`child-temp: PASS (${verdict.reason})`);
    return 0;
  } catch (error) {
    console.error(`child-temp: FAIL (${String(error?.message ?? error).split('\n')[0]})`);
    return 1;
  }
}

const args = parse(process.argv.slice(2));
if (args.help) { console.log(USAGE); process.exit(0); }

// The one local check runs without --live: it sends nothing.
if (args.checkChildTemp) process.exit(await checkChildTemp());

if (!args.live) {
  console.log('live-smoke: 没有发起任何请求。以下检查项需要 --live 与两个上限：\n');
  for (const debt of DEBTS) console.log(`  - ${debt.id}: ${debt.title}\n      ${debt.needs}`);
  console.log(`\n本机可验证的一项：node scripts/live-smoke.mjs --check-child-temp\n\n${USAGE}`);
  process.exit(0);
}

if (!(args.maxCalls > 0) || args.maxCost === null || !(args.maxCost >= 0)) {
  console.error(`live-smoke: --live 需要 --max-calls=N（N>0）与 --max-cost-usd=X（X>=0）两个上限。\n\n${USAGE}`);
  process.exit(2);
}

const testsDir = args.testsDir ?? join(root, 'tests');
const liveFiles = existsSync(testsDir)
  ? readdirSync(testsDir, { recursive: true, encoding: 'utf8' })
      .filter(f => typeof f === 'string' && f.endsWith('-live.mjs'))
      .sort()
      .map(f => join(testsDir, f))
  : [];
const selected = liveFiles.slice(0, args.maxCalls);
console.log(`live-smoke: --live 已启用；上限 ${args.maxCalls} 个用例 / $${args.maxCost}；候选 ${selected.length} 个，按顺序运行，任一停止条件命中即停。`);
for (const file of selected) console.log(`  ${file}`);
console.log('live-smoke: 本脚本不读取任何凭据；真实请求由各 *-live.mjs 用例自己发起，每个用例必须打印 cost_usd=<数字>。');

// Serial, with a stop before every file: the gate never starts a file it cannot afford or account for.
// The running total is kept in integer cents: 0.2 + 0.3 + 0.1 is 0.6000000000000001 in binary floating
// point, which is exactly the kind of hair a budget must not be decided on.
let spentCents = 0;
const dollars = (c) => (c / 100).toFixed(2);
for (const [index, file] of selected.entries()) {
  const gate = mayContinue({ spent: spentCents / 100, ceiling: args.maxCost });
  if (!gate.ok) {
    console.log(`live-smoke: 停止。${gate.reason}；已运行 ${index} 个用例。`);
    process.exit(gate.exitCode);
  }
  console.log(`live-smoke: 运行 ${index + 1}/${selected.length} ${file}`);
  let stdout = '';
  try {
    stdout = execFileSync(node, ['--disable-warning=ExperimentalWarning', file], { encoding: 'utf8', cwd: root, timeout: 20 * 60 * 1000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const code = typeof error?.status === 'number' ? error.status : 1;
    const partial = String(error?.stdout ?? '');
    const partialCost = reportedCost(partial);
    console.error(`live-smoke: 用例失败，退出码 ${code}：${file}${partialCost === null ? '' : `（它报告 cost_usd=${partialCost}）`}`);
    process.exit(3);
  }
  const cost = reportedCost(stdout);
  if (cost === null) {
    console.log(`live-smoke: 已运行 ${index + 1} 个用例，花费 $${dollars(spentCents)}。`);
    console.error(`live-smoke: 停止。${file} 没有打印 cost_usd=<数字>，累计费用含 unknown，不能确认仍在 --max-cost-usd 之内。`);
    process.exit(4);
  }
  spentCents += cents(cost);
  console.log(`live-smoke:   cost_usd=${cost}；累计 $${dollars(spentCents)}`);
}
const final = mayContinue({ spent: spentCents / 100, ceiling: args.maxCost });
console.log(`live-smoke: 完成 ${selected.length} 个用例，共花费 $${dollars(spentCents)}（上限 $${args.maxCost}）。`);
process.exit(final.ok || selected.length === 0 ? 0 : 2);
