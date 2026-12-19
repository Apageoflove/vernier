/**
 * Phase E / E1: the live-smoke gate.
 *
 * The plan asks for a live-smoke suite with an explicit `--live` switch, a cost and call ceiling, and "off by
 * default". Eleven `*-live.mjs` tests already exist in the repository and can be run by hand; what was missing
 * is the gate that stops them from running by accident and from spending without a bound.
 *
 * Contract for `scripts/live-smoke.mjs`:
 *   - without `--live` it runs NOTHING: it prints what it would do and exits 0 (a no-op is a success);
 *   - with `--live` it refuses unless a call ceiling is given (`--max-calls`, default 3) and a cost ceiling
 *     (`--max-cost-usd`); an unknown flag is refused rather than ignored;
 *   - the checks are named and each one says what it needs; the five verification debts of 方案 v3 §11.7 are
 *     all listed, and the ones that need a real model or an external service are marked as such;
 *   - the one debt that can be settled locally — whether a hook child process writes to the C-drive TEMP —
 *     is an actual check: it spawns a real child through `childEnv` and asserts the child's temp location.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, parse } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';

const root = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const script = join(root, 'scripts', 'live-smoke.mjs');
const node = process.execPath;

/** Invoke the gate without changing the test process's own environment. */
function run(args: string[], env = process.env): { status: number; out: string } {
  try {
    const out = execFileSync(node, ['--disable-warning=ExperimentalWarning', script, ...args], { encoding: 'utf8', cwd: root, env, timeout: 60000 });
    return { status: 0, out };
  } catch (error) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

test('E1-01 the gate exists and does nothing without --live', () => {
  assert.ok(existsSync(script), 'scripts/live-smoke.mjs exists');
  const { status, out } = run([]);
  assert.equal(status, 0, `a default run must be a no-op success, got ${status}: ${out}`);
  assert.match(out, /--live/u, 'it says how to opt in');
  assert.match(out, /不会发起任何请求|没有发起任何请求|no request/u, 'it says nothing was sent');
});

test('E1-02 --live refuses to run without a ceiling', () => {
  const { status, out } = run(['--live']);
  assert.notEqual(status, 0, '--live alone must not start spending');
  assert.match(out, /--max-calls|--max-cost/u, 'it names the ceiling it needs');
});

test('E1-03 an unknown flag is refused, not ignored', () => {
  const { status, out } = run(['--live', '--max-calls=1', '--max-cost-usd=0', '--yolo']);
  assert.notEqual(status, 0, 'an unknown flag must not be silently ignored');
  assert.match(out, /--yolo/u, 'it names the flag it refused');
});

test('E1-04 the five verification debts of 11.7 are all named, with what each needs', () => {
  const source = readFileSync(script, 'utf8');
  for (const topic of ['自动切换模型', 'provider-templates', 'C 盘', 'skills', '推断']) {
    assert.ok(source.includes(topic), `the gate lists the "${topic}" debt`);
  }
  // Every debt id must be present, and each one must still carry a `needs:` note that is more than a label:
  // the point of the list is to tell a reader what settling the debt would cost.
  const ids = [...source.matchAll(/\{\s*id:\s*'([a-z0-9-]+)'/gu)].map(m => m[1]!);
  assert.deepEqual(ids.sort(), ['auto-model-switch', 'child-temp', 'inferred-counterfactuals', 'provider-templates', 'skills-mcp'].sort(),
    `the gate lists exactly the five debts of 11.7, got ${ids.join(', ')}`);
  const needs = [...source.matchAll(/needs:\s*'([^']*)'/gu)].map(m => m[1]!);
  assert.equal(needs.length, 5, 'every debt carries a needs note');
  for (const note of needs) assert.ok(note.length >= 16, `a needs note must say something real: "${note}"`);
  // The two that cannot be settled here must say so, rather than pretending to check them.
  assert.ok(needs.some(n => n.includes('需要真实模型')), 'the model debt says it needs a real model');
  assert.ok(needs.some(n => n.includes('需要外部服务')), 'the service debt says it needs an external service');
});

/** Keep the real child probe and its write roots under the caller's authorized test volume. */
function tempProbeFixture(t: TestContext) {
  const base = realpathSync(process.env.HARNESS_TEST_TMP ?? tmpdir());
  if (process.platform === 'win32') {
    const drive = parse(base).root.slice(0, 2).toUpperCase();
    assert.match(drive, /^[A-Z]:$/u);
    assert.notEqual(drive, 'C:', 'configure the probe fixture on an authorized non-C drive');
    assert.notEqual(drive, (process.env.SystemDrive || 'C:').slice(0, 2).toUpperCase());
  }
  const workspace = mkdtempSync(join(base, 'live-smoke-temp-'));
  assert.equal(dirname(realpathSync(workspace)), base);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const data = join(workspace, 'data'), tmp = join(workspace, 'tmp'), testTmp = join(data, 'testtmp');
  mkdirSync(testTmp, { recursive: true });
  mkdirSync(tmp);
  return {
    workspace, tmp,
    env: { ...process.env, HARNESS_WRITE_ROOT: workspace, HARNESS_DATA_ROOT: data, HARNESS_TEST_TMP: testTmp,
      TEMP: tmp, TMP: tmp, TMPDIR: tmp },
  };
}

test('E1-05 a real child reports every configured temp path on the authorized volume', t => {
  const fixture = tempProbeFixture(t);
  const alternateSpelling = process.platform === 'win32' ? fixture.tmp.toLowerCase().replaceAll('\\', '/') + '/' : fixture.tmp + '/';
  const { status, out } = run(['--check-child-temp'], { ...fixture.env, TMPDIR: alternateSpelling });
  assert.equal(status, 0, `the child-temp check failed: ${out}`);
  assert.match(out, /child-temp: (?:PASS|ok)/u, 'the check reports a result');
  const reported = [...out.matchAll(/^child-temp: (TEMP|TMP|TMPDIR)=([^\r\n]+)$/gmu)].map(m => [m[1], m[2]]);
  assert.deepEqual(reported, ['TEMP', 'TMP', 'TMPDIR'].map(key => [key, fixture.tmp]));
});

test('E1-05b a real child fails when one absolute config points to a different path on the same volume', t => {
  const fixture = tempProbeFixture(t);
  const wrong = join(fixture.workspace, 'other-temp');
  const { status, out } = run(['--check-child-temp'], { ...fixture.env, TMP: wrong });
  assert.equal(status, 1, out);
  assert.match(out, /child-temp: FAIL \(.*\bTMP\b/u);
  assert.ok(out.includes(wrong), out);
  assert.ok(out.includes(`child-temp: TMP=${fixture.tmp}`), out);
});

type Verdict = { ok: boolean; reason: string; bad: string[] };
type TempPaths = Partial<Record<'TEMP' | 'TMP' | 'TMPDIR', string>>;
type Lib = {
  cents(usd: number): number;
  childTempVerdict(reported: TempPaths, configured: TempPaths, options: { windows: boolean; systemDrive?: string; fallback?: string }): Verdict;
  mayContinue(state: { spent: number | null; ceiling: number }): { ok: boolean; exitCode?: number; reason?: string };
  reportedCost(stdout: string): number | null;
};
async function loadLib(): Promise<Lib> {
  // The library is plain ESM without a declaration file; the shape is spelled out in `Lib` so the strict
  // check still covers every use of it, instead of pulling --allowJs in for one import.
  // @ts-expect-error the .mjs library has no .d.ts; `Lib` is its contract for these tests
  return await import('../../scripts/live-smoke-lib.mjs') as Lib;
}

test('E1-07 the verdict rejects system, wrong, missing and malformed paths', async () => {
  const { childTempVerdict } = await loadLib();
  const fallback = 'F:\\harness\\tmp';
  const options = { windows: true, fallback };
  const paths = { TEMP: fallback, TMP: fallback, TMPDIR: fallback };
  assert.equal(childTempVerdict(paths, {}, options).ok, true, 'the known application scratch root is the fallback');
  const cPath = 'C:\\Users\\someone\\AppData\\Local\\Temp';
  const cDrive = childTempVerdict({ ...paths, TEMP: cPath }, { TEMP: cPath }, options);
  assert.equal(cDrive.ok, false, 'even explicit C-drive configuration must fail');
  assert.match(cDrive.reason, /TEMP.*C:/u);
  assert.equal(childTempVerdict(paths, {}, { ...options, systemDrive: 'F:' }).ok, false);
  assert.equal(childTempVerdict({}, {}, options).ok, false, 'no reported temp must fail');
  assert.equal(childTempVerdict({ TEMP: fallback, TMP: fallback }, {}, options).ok, false, 'a missing field must fail');
  assert.equal(childTempVerdict(paths, {}, { windows: true }).ok, false, 'no trusted fallback must fail');
  for (const malformed of ['', 'tmp', 'F:tmp', '\\\\server\\share\\tmp', 'D:\\tmp', 'F:\\other\\tmp']) {
    assert.equal(childTempVerdict({ ...paths, TMP: malformed }, {}, options).ok, false, malformed);
  }
  assert.equal(childTempVerdict(paths, { TMP: '' }, options).ok, false, 'an invalid explicit path cannot use the fallback');
});

test('E1-07b the verdict compares each field to its own normalized Windows config', async () => {
  const { childTempVerdict } = await loadLib();
  const configured = { TEMP: 'E:/Authorized/tmp/', TMP: 'E:/Authorized/work/../cache', TMPDIR: 'E:/Authorized/scratch' };
  const reported = { TEMP: 'e:\\authorized\\tmp', TMP: 'e:\\authorized\\cache', TMPDIR: 'e:\\authorized\\scratch' };
  assert.equal(childTempVerdict(reported, configured, { windows: true }).ok, true);
  assert.equal(childTempVerdict({ ...reported, TMP: reported.TMPDIR, TMPDIR: reported.TMP }, configured, { windows: true }).ok, false);
  assert.equal(childTempVerdict(reported, { ...configured, TMP: 'E:cache' }, { windows: true }).ok, false);
});

test('E1-06 a default run spawns nothing and reads no credential', () => {
  // Behaviour, not source shape: the default run must not enter the live branch, and the gate must never
  // read an API key or secret from the environment.
  const source = readFileSync(script, 'utf8');
  assert.ok(!/process\.env\.[A-Z_]*(?:API_KEY|SECRET|TOKEN)/u.test(source), 'it reads no credential from the environment');
  const { status, out } = run(['--help']);
  assert.equal(status, 0, 'the help path is a no-op success');
  assert.match(out, /默认不发起任何请求/u, 'the gate states that it sends nothing by default');
  assert.ok(!out.includes('live-smoke: --live 已启用'), 'the default path never enters the live branch');
});

// The execution path is verified with synthetic `*-live.mjs` fixtures in a temp directory: a fixture is
// an ordinary script that appends a line to a marker file and prints its cost. Nothing here reaches a
// model, so the only thing under test is the gate's accounting and its stops.
type Fixtures = { dir: string; markers: string };

function fixtureDir(): Fixtures {
  const dir = mkdtempSync(join(tmpdir(), 'live-smoke-gate-'));
  const markers = join(dir, 'markers.txt');
  const fixture = (name: string, costLine: string) =>
    writeFileSync(join(dir, name), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(markers)}, '${name}\\n');\nconsole.log(${JSON.stringify(costLine)});\n`);
  fixture('a-live.mjs', 'cost_usd=0.2');
  fixture('b-live.mjs', 'cost_usd=0.3');
  fixture('c-live.mjs', 'cost_usd=0.3');
  return { dir, markers };
}

function ran(fx: Fixtures): string[] {
  return existsSync(fx.markers) ? readFileSync(fx.markers, 'utf8').split('\n').filter(Boolean) : [];
}

function runLive(fx: Fixtures, args: string[]): { status: number; out: string; ran: string[] } {
  const result = run([...args, `--tests-dir=${fx.dir}`]);
  return { ...result, ran: ran(fx) };
}

/** A fresh fixture directory per scenario, so marker files never accumulate across two runs. */
function withFixtures(args: string[]): { status: number; out: string; ran: string[] } {
  const fx = fixtureDir();
  try {
    return runLive(fx, args);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
}

test('E1-08 --live runs the files serially and stops at --max-calls', () => {
  const fx = fixtureDir();
  try {
    const { status, out, ran: started } = runLive(fx, ['--live', '--max-calls=2', '--max-cost-usd=1']);
    assert.equal(status, 0, out);
    assert.deepEqual(started, ['a-live.mjs', 'b-live.mjs'], 'exactly the first two files run, in order');
    assert.match(out, /累计 \$0\.50/u, 'the spend is summed and reported');
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('E1-09 --live never starts a file once the running total has reached --max-cost-usd', () => {
  // A file's cost is only known after it ran, so the gate checks the total BEFORE each file: once the
  // total has reached the ceiling, nothing further starts. A file that itself crosses the ceiling
  // cannot be prevented (its cost was unknown), but it is reported as a stop, not a success.
  const fx = fixtureDir();
  try {
    const atCeiling = runLive(fx, ['--live', '--max-calls=3', '--max-cost-usd=0.5']);
    assert.notEqual(atCeiling.status, 0, 'reaching the ceiling is reported, not silently green');
    assert.deepEqual(atCeiling.ran, ['a-live.mjs', 'b-live.mjs'], 'a and b sum to exactly 0.5; c never starts');
    assert.match(atCeiling.out, /上限|ceiling|budget/u, 'it says why it stopped');

    const crossed = withFixtures(['--live', '--max-calls=3', '--max-cost-usd=0.6']);
    assert.equal(crossed.status, 2, 'a file that crosses the ceiling is a stop, not a pass');
    assert.deepEqual(crossed.ran, ['a-live.mjs', 'b-live.mjs', 'c-live.mjs'], 'c started because 0.5 was still under 0.6');
    assert.match(crossed.out, /\$0\.80/u, 'the overrun is reported with the real total');
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('E1-10 a file that reports no cost makes the total unknown, and the gate refuses to continue on an unknown total', () => {
  const fx = fixtureDir();
  writeFileSync(join(fx.dir, 'd-live.mjs'), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(fx.markers)}, 'd-live.mjs\\n');\nconsole.log('done, no cost line');\n`);
  writeFileSync(join(fx.dir, 'e-live.mjs'), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(fx.markers)}, 'e-live.mjs\\n');\nconsole.log('cost_usd=0.1');\n`);
  try {
    const { status, out, ran: started } = runLive(fx, ['--live', '--max-calls=5', '--max-cost-usd=1']);
    assert.notEqual(status, 0, 'an unknown cost is not a pass');
    assert.deepEqual(started, ['a-live.mjs', 'b-live.mjs', 'c-live.mjs', 'd-live.mjs'], 'it stops at the file that reported no cost and never starts e');
    assert.match(out, /unknown|未知/u, 'it says the total is unknown');
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('E1-11 a failing live file stops the run; later files never start', () => {
  const fx = fixtureDir();
  writeFileSync(join(fx.dir, 'b-live.mjs'), `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(fx.markers)}, 'b-live.mjs\\n');\nconsole.log('cost_usd=0.3');\nprocess.exit(3);\n`);
  try {
    const { status, out, ran: started } = runLive(fx, ['--live', '--max-calls=3', '--max-cost-usd=5']);
    assert.notEqual(status, 0, 'a failing live file fails the gate');
    assert.deepEqual(started, ['a-live.mjs', 'b-live.mjs'], 'c never starts after b fails');
    assert.match(out, /exit 3|退出码 3/u, 'it reports the exit code');
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('E1-12 --tests-dir alone never runs anything: --live and both ceilings are still required', () => {
  const fx = fixtureDir();
  try {
    const noLive = run([`--tests-dir=${fx.dir}`, '--max-calls=3', '--max-cost-usd=5']);
    assert.equal(noLive.status, 0, 'without --live it is still the listing no-op');
    assert.ok(!existsSync(fx.markers), 'no fixture ran');
    const onlyLive = run([`--tests-dir=${fx.dir}`, '--live']);
    assert.notEqual(onlyLive.status, 0, 'without ceilings it still refuses');
    assert.ok(!existsSync(fx.markers), 'still no fixture ran');
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test('E1-13 the budget is decided in cents, not in binary floating point', async () => {
  // 0.2 + 0.3 + 0.1 is 0.6000000000000001 as a double: a naive `>=` would call a $0.6 ceiling reached
  // only "after the fact", and 0.1 + 0.2 is 0.30000000000000004, which would already "reach" $0.3.
  // Both edges are pinned here against the pure decision, with synthetic numbers.
  const lib = await loadLib();
  let spent = 0;
  for (const cost of [0.2, 0.3, 0.1]) spent += lib.cents(cost);
  assert.equal(spent, 60, 'three costs sum to exactly sixty cents');
  assert.equal(lib.mayContinue({ spent: spent / 100, ceiling: 0.6 }).ok, false, 'a total that lands exactly on the ceiling stops');
  assert.equal(lib.mayContinue({ spent: spent / 100, ceiling: 0.61 }).ok, true, 'one cent of headroom continues');
  assert.equal(lib.mayContinue({ spent: 0.1 + 0.2, ceiling: 0.3 }).ok, false, '0.1 + 0.2 reaches $0.3 exactly');
  assert.equal(lib.mayContinue({ spent: 0.1 + 0.2, ceiling: 0.31 }).ok, true, 'and does not overshoot it');
  assert.equal(lib.reportedCost('ran\ncost_usd = 0.25\n'), 0.25, 'spaces around the equals sign are tolerated');
  assert.equal(lib.reportedCost('cost_usd=abc'), null, 'a non-numeric cost is unknown, not zero');
  assert.equal(lib.reportedCost('cost_usd=-1'), null, 'a negative cost is unknown, not zero');
  assert.equal(lib.reportedCost('cost_usd=0'), 0, 'a genuine zero is a known zero');
  assert.equal(lib.reportedCost('cost_usd=0.1\nfinal cost_usd=0.4'), 0.4, 'when a file reports twice, the last figure is the one it stands by');
  assert.equal(lib.reportedCost(''), null, 'no output is an unknown cost');
  const unknown = lib.mayContinue({ spent: null, ceiling: 5 });
  assert.equal(unknown.ok, false, 'an unknown total is never allowed to continue, however high the ceiling');
  assert.equal(unknown.exitCode, 4, 'and it is reported with its own exit code');
  assert.equal(lib.mayContinue({ spent: 0, ceiling: 0 }).ok, false, 'a zero ceiling stops before the first file');
  assert.equal(lib.cents(1.005), 100, 'cents are whole units; a third decimal is not a budget anyone set');
  // A cost is rounded to the cent, so 0.596 is sixty cents and reaches a $0.6 ceiling; a raw double
  // comparison would let it through by four tenths of a cent.
  assert.equal(lib.mayContinue({ spent: 0.596, ceiling: 0.6 }).ok, false, 'half a cent rounds up to the ceiling');
  assert.equal(lib.mayContinue({ spent: 0.594, ceiling: 0.6 }).ok, true, 'and just under it stays under');
});
