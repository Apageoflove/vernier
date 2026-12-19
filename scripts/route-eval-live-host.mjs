/** Preserve the historical fixtures and ledger replay, with no live command-line transport. */
import { setTimeout as wait } from 'node:timers/promises';

const gateway = 'http://127.0.0.1:3425';
const fixedPaths = {
  'engine-timeout': 'src/chat/engine.ts',
  'guard-null': 'src/chat/guard.ts',
  'readme-routing': 'README.md',
};

/** Guard the host test and write scopes against edits to the scenario’s arbitrary data. */
export function bindCandidatePaths(scenario) {
  const file = Object.hasOwn(fixedPaths, scenario.id) ? fixedPaths[scenario.id] : null;
  const test = 'tests/chat/' + scenario.id + '.test.ts';
  const expected = ['node', '--disable-warning=ExperimentalWarning', '--test', '--test-timeout=8000', test];
  const command = scenario.verify?.command;
  if (!file || scenario.verifier !== scenario.id || scenario.files?.length !== 1 || scenario.files[0] !== file ||
      Object.keys(scenario.fixture ?? {}).join('') !== file ||
      !Array.isArray(command) || command.length !== expected.length || command.some((arg, i) => arg !== expected[i])) {
    throw new Error('场景与固定检查或产物路径不匹配');
  }
  return { ...scenario, candidateFiles: [file, test] };
}

/** Read a local Magpie endpoint with a finite deadline and no redirects. */
async function readGateway(path, params, fetcher) {
  const url = new URL(path, gateway);
  url.search = new URLSearchParams(params).toString();
  const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error('读取 Magpie 回执失败：HTTP ' + response.status);
  return response.json();
}

/** Poll only for the returned response ID in this benchmark’s own gateway ledger. */
export function createGatewayUsageLookup({ fetcher, agent, account, attempts = 6, checkTrace = false }) {
  if (typeof fetcher !== 'function' || fetcher === globalThis.fetch) throw new Error('仅支持注入历史回放账本');
  return async function lookup(responseId, session) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const data = await readGateway('/v1/magpie/usage/requests', { agent, limit: 20, offset: 0 }, fetcher);
      if (!Array.isArray(data.rows)) throw new Error('Magpie 账本返回格式无效');
      const matches = data.rows.filter(row => row.response_id === responseId);
      if (matches.length > 1 || (matches.length && matches[0].providerAccount !== account)) {
        throw new Error('Magpie 账本的请求标识重复或账号不一致');
      }
      if (matches.length === 1) {
        if (!checkTrace) return matches[0];
        const { route } = await readGateway('/v1/magpie/route', { session }, fetcher);
        if (route?.done && Array.isArray(route.tries) && route.tries.length > 0) {
          return { ...matches[0], retried: Boolean(matches[0].retried || route.tries.length > 1 || route.tries[0]?.fail) };
        }
      }
      if (attempt + 1 < attempts) await wait(250);
    }
    return null;
  };
}

/** Old CLI flags cannot carry a frozen paired slot, a bound budget or a one-use ticket. */
export async function createLiveRouteHost() {
  throw new Error('旧入口仅支持历史回放和离线规划，正式采集需要生产引擎、绑定预算与一次验收票');
}
