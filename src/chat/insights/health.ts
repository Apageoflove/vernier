/**
 * 容量与环境体检: disk space, Magpie reachability, auto/* route state, CPU, memory, runtime size and database size.
 * Every probe is injectable so tests never touch the network or wait on real CPU samples.
 */
import { existsSync } from 'node:fs';
import { opendir, stat, statfs } from 'node:fs/promises';
import os from 'node:os';
import { basename, join, parse, resolve } from 'node:path';
import { isLoopbackHost } from '../proxy.ts';
import type { InsightsDeps, SectionHandle } from './index.ts';

export type HealthLevel = 'ok' | 'warn' | 'error' | 'skip';
export type HealthItem = { id: string; title: string; level: HealthLevel; detail: string; hint: string };
export type HealthReport = { checkedAt: string; level: HealthLevel; durationMs: number; items: HealthItem[] };
type DiskSpace = { bavail: number; bsize: number; blocks: number };
type MagpieStatus = { directOnly?:boolean; gateway: string; lastAttemptAt: string | null; lastSuccessAt: string | null; lastError: string | null };

export type HealthProbes = {
  now?: () => number;
  /** Volume roots to check; defaults to the runtime volume plus E:\ and F:\ when present. */
  drives?: () => string[];
  statfs?: (path: string) => Promise<DiskSpace>;
  fetch?: typeof fetch;
  /** CPU busy fraction 0..1 over a short window. */
  cpuSample?: () => Promise<{ busy: number; cores: number }>;
  memory?: () => { free: number; total: number };
  platform?: NodeJS.Platform;
  walkLimit?: number;
  cacheMs?: number;
  magpieTimeoutMs?: number;
  /** A running auto/* turn older than this is reported as possibly hung. */
  stuckTurnMs?: number;
};

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const DISK_WARN = 2 * GB;
const DISK_ERROR = 300 * MB;
const CPU_WARN = 0.85;
const FALLBACK_GATEWAY = 'http://127.0.0.1:3425';
const RANK: Record<HealthLevel, number> = { skip: 0, ok: 1, warn: 2, error: 3 };

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '未知';
  if (bytes >= GB) return `${(bytes / GB).toFixed(bytes >= 100 * GB ? 0 : 1)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(bytes >= 100 * MB ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

const worst = (levels: HealthLevel[]): HealthLevel =>
  levels.reduce<HealthLevel>((a, b) => (RANK[b] > RANK[a] ? b : a), levels.length ? 'skip' : 'ok');
const errorText = (error: unknown) => {
  if (error instanceof Error) {
    const code = (error.cause as { code?: unknown } | undefined)?.code ?? (error as NodeJS.ErrnoException).code;
    return `${error.message}${typeof code === 'string' ? `（${code}）` : ''}`.slice(0, 200);
  }
  return String(error).slice(0, 200);
};
const ago = (ms: number) => ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} 秒前` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} 分钟前` : `${(ms / 3_600_000).toFixed(1)} 小时前`;

function defaultDrives(runtime: string, platform: NodeJS.Platform): string[] {
  const roots = [parse(resolve(runtime)).root];
  if (platform === 'win32') for (const root of ['E:\\', 'F:\\']) if (existsSync(root)) roots.push(root);
  const seen = new Set<string>();
  return roots.filter(root => { const key = root.toLowerCase().replace(/\//g, '\\'); if (seen.has(key)) return false; seen.add(key); return true; });
}

async function defaultCpuSample(): Promise<{ busy: number; cores: number }> {
  const snap = () => os.cpus().reduce((acc, cpu) => {
    const t = cpu.times;
    acc.idle += t.idle; acc.total += t.user + t.nice + t.sys + t.irq + t.idle;
    return acc;
  }, { idle: 0, total: 0 });
  const first = snap();
  await new Promise<void>(done => setTimeout(done, 500));
  const second = snap();
  const total = second.total - first.total;
  return { busy: total > 0 ? Math.min(1, Math.max(0, 1 - (second.idle - first.idle) / total)) : 0, cores: os.cpus().length };
}

/** Existing cleanup candidates on a volume, so the hint names real folders. */
function cleanupCandidates(root: string, runtime: string): string[] {
  const candidates = [join(root, 'harness', 'tmp'), join(runtime, 'tmp')];
  return candidates.filter(path => path.toLowerCase().startsWith(root.toLowerCase()) && existsSync(path));
}

async function checkDisk(root: string, deps: InsightsDeps, read: (path: string) => Promise<DiskSpace>): Promise<HealthItem> {
  const name = root.replace(/[\\/]+$/, '') || root;
  const id = `disk:${name.toLowerCase()}`;
  const title = `磁盘 ${name} 剩余空间`;
  const space = await read(root);
  const free = space.bavail * space.bsize;
  const total = space.blocks * space.bsize;
  const percent = total > 0 ? ` / 共 ${formatBytes(total)}（${((free / total) * 100).toFixed(1)}%）` : '';
  const level: HealthLevel = free < DISK_ERROR ? 'error' : free < DISK_WARN ? 'warn' : 'ok';
  const places = cleanupCandidates(root, deps.runtime);
  const where = places.length ? `清理 ${places.join('、')} 下的旧构建和测试临时目录` : `清理 ${name} 上的旧构建、缓存和临时文件`;
  const hint = level === 'ok' ? '' : level === 'error'
    ? `空间严重不足，写入可能失败。立即${where}，并暂停大体积构建或视频任务`
    : `${where}；避免在该盘并行跑多个构建`;
  return { id, title, level, detail: `剩余 ${formatBytes(free)}${percent}`, hint };
}

function magpieStatusOf(deps: InsightsDeps): MagpieStatus | null {
  const candidate = deps.models as { magpieStatus?: () => MagpieStatus };
  return typeof candidate.magpieStatus === 'function' ? candidate.magpieStatus() : null;
}

async function checkMagpie(deps: InsightsDeps, fetcher: typeof fetch, timeoutMs: number, signal: AbortSignal, now: () => number): Promise<HealthItem> {
  const title = 'Magpie 网关';
  const status=magpieStatusOf(deps);
  if(status?.directOnly)return {id:'magpie',title,level:'skip',detail:'仅直连模式已关闭网关探测',hint:''};
  const gateway = (status?.gateway ?? process.env.HARNESS_MAGPIE_URL ?? FALLBACK_GATEWAY).trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
  let url: URL | null = null;
  try { url = new URL(`${gateway}/v1/models`); } catch { /* reported below without echoing the configured value */ }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    return { id: 'magpie', title, level: 'warn', detail: '网关地址无效', hint: '检查 HARNESS_MAGPIE_URL 是否是未内嵌凭据的 http 或 https 地址' };
  }
  if (!isLoopbackHost(url.hostname)) {
    return { id: 'magpie', title, level: 'skip', detail: `跳过（非本机）：${url.origin}`, hint: '体检只探测本机网关，远程网关请在其所在机器上检查' };
  }
  const started = now();
  try {
    const response = await fetcher(url, { headers: { accept: 'application/json' }, redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
    const latency = now() - started;
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return { id: 'magpie', title, level: 'error', detail: `${url.origin} 返回 HTTP ${response.status}`,
        hint: '在 Magpie 中检查网关日志和上游账号状态，必要时重启 Magpie' };
    }
    const text = await response.text();
    let count = 0, autos = 0;
    try {
      const payload = JSON.parse(text.length > 5_000_000 ? '{}' : text) as { data?: unknown };
      if (Array.isArray(payload.data)) {
        count = payload.data.length;
        autos = payload.data.filter(m => typeof (m as { id?: unknown })?.id === 'string' && (m as { id: string }).id.startsWith('auto/')).length;
      }
    } catch { /* counted as an empty catalog below */ }
    if (!count) return { id: 'magpie', title, level: 'warn', detail: `在线（${latency} ms），但模型列表为空或无法解析`, hint: '在 Magpie 中检查已启用的上游与模型路由' };
    const slow = latency > 1500;
    return { id: 'magpie', title, level: slow ? 'warn' : 'ok', detail: `在线，${latency} ms，${count} 个模型（auto/* ${autos} 个）`,
      hint: slow ? 'Magpie 响应偏慢，检查本机 CPU 占用或 Magpie 日志中的阻塞请求' : '' };
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return { id: 'magpie', title, level: 'error', detail: timedOut ? `${url.origin} 在 ${timeoutMs / 1000} 秒内无响应` : `${url.origin} 不可达：${errorText(error)}`,
      hint: timedOut ? 'Magpie 可能卡住：在 Magpie 中查看是否有挂起的请求，必要时重启 Magpie' : `启动 Magpie（${url.host}），或在环境变量 HARNESS_MAGPIE_URL 中改成正确地址` };
  }
}

function checkAutoRoutes(deps: InsightsDeps, now: number, stuckMs: number): HealthItem {
  const title = 'auto/* 路由';
  const details: string[] = [];
  const hints: string[] = [];
  const levels: HealthLevel[] = [];
  const catalog = deps.models.list();
  const autos = catalog.filter(m => m.id.startsWith('auto/'));
  const status = magpieStatusOf(deps);
  if(status?.directOnly)return {id:'auto-routes',title,level:'skip',detail:'仅直连模式不依赖网关路由',hint:''};
  const error = status?.lastError ?? deps.models.lastError?.() ?? null;
  const refreshing = !catalog.length && !error && !!status?.lastAttemptAt && !status.lastSuccessAt
    && now - Date.parse(status.lastAttemptAt) < 30_000;
  if (autos.length) { details.push(`目录中有 ${autos.length} 个 auto/* 路由`); levels.push('ok'); }
  else if (refreshing) { details.push('正在获取模型目录'); levels.push('ok'); }
  else if (catalog.some(m => m.toolCall) && !deps.settings().defaultModelId?.startsWith('auto/')) {
    details.push('可直接选择模型，目录未启用 auto/* 路由'); levels.push('ok');
  }
  else { details.push('目录中没有 auto/* 路由'); hints.push('在 Magpie 中检查 auto 路由是否启用，然后在设置里刷新模型目录'); levels.push('warn'); }
  if (status && !refreshing) {
    if (status.lastSuccessAt) {
      const age = now - Date.parse(status.lastSuccessAt);
      details.push(`上次目录刷新成功：${ago(age)}`);
      if (age > 10 * 60_000) { levels.push('warn'); hints.push('模型目录超过 10 分钟没有刷新成功，确认 Magpie 在线'); }
    } else if (status.lastAttemptAt) details.push('本次启动后目录尚未刷新成功');
    else details.push('本次启动尚未刷新目录（使用缓存）');
  }
  if (error) { details.push(error); levels.push('warn'); hints.push('在 Magpie 中检查 /v1/models 是否正常返回'); }
  const preferred = deps.settings().defaultModelId;
  if (!refreshing && preferred && !deps.models.get(preferred)) {
    details.push(`默认模型 ${preferred} 不在目录中`); levels.push('warn'); hints.push('在设置中改选目录里存在的默认模型，或在 Magpie 中恢复该路由');
  }
  try {
    const rows = deps.store.db.prepare(`SELECT json_extract(json, '$.status') AS status, started_at AS startedAt FROM turns
      WHERE started_at >= ? AND json_extract(json, '$.modelId') LIKE 'auto/%'`).all(new Date(now - 2 * 3_600_000).toISOString()) as { status: string; startedAt: string }[];
    const stuck = rows.filter(r => r.status === 'running' && now - Date.parse(r.startedAt) > stuckMs).length;
    const failed = rows.filter(r => r.status === 'error' || r.status === 'incomplete').length;
    if (stuck) {
      details.push(`${stuck} 个 auto/* 轮次已运行超过 ${Math.round(stuckMs / 60_000)} 分钟`); levels.push('warn');
      hints.push('auto 路由可能挂起：在 Magpie 中检查 auto 路由的上游状态，停止该轮后改用具体模型重试');
    }
    if (failed >= 3 && failed * 2 >= rows.length) {
      details.push(`近 2 小时 auto/* 轮次失败 ${failed}/${rows.length}`); levels.push('warn');
      hints.push('auto 路由近期失败率高：在 Magpie 中检查路由日志，或临时切换到具体模型');
    } else if (rows.length) details.push(`近 2 小时 auto/* 轮次 ${rows.length} 个，失败 ${failed} 个`);
  } catch { /* turns table is optional for this check */ }
  return { id: 'auto-routes', title, level: worst(levels), detail: details.join('；'), hint: hints.join('；') };
}

async function checkCpu(sample: () => Promise<{ busy: number; cores: number }>): Promise<HealthItem> {
  const { busy, cores } = await sample();
  const level: HealthLevel = busy > CPU_WARN ? 'warn' : 'ok';
  return { id: 'cpu', title: 'CPU 负载', level, detail: `占用 ${Math.round(busy * 100)}%（${cores} 核）`,
    hint: level === 'ok' ? '' : 'CPU 负载过高：关闭并行构建、测试或索引进程，等负载下降后再派发重任务' };
}

function checkMemory(read: () => { free: number; total: number }): HealthItem {
  const { free, total } = read();
  const ratio = total > 0 ? free / total : 1;
  const level: HealthLevel = free < 500 * MB ? 'error' : free < 1.5 * GB || ratio < 0.1 ? 'warn' : 'ok';
  return { id: 'memory', title: '内存剩余', level, detail: `可用 ${formatBytes(free)} / 共 ${formatBytes(total)}（${(ratio * 100).toFixed(0)}%）`,
    hint: level === 'ok' ? '' : '关闭不用的应用和浏览器标签，减少并行子代理或本地模型' };
}

/** Bounded breadth-first walk; stops after `limit` files and reports the partial sum as an estimate. */
export async function measureDirectory(root: string, limit: number): Promise<{ bytes: number; files: number; truncated: boolean; top: { name: string; bytes: number }[] }> {
  let bytes = 0, files = 0, truncated = false;
  const top = new Map<string, number>();
  const queue: { path: string; top: string | null }[] = [{ path: root, top: null }];
  while (queue.length && !truncated) {
    const current = queue.shift()!;
    let dir;
    try { dir = await opendir(current.path); } catch { continue; }
    const pending: { path: string; top: string }[] = [];
    for await (const entry of dir) {
      const path = join(current.path, entry.name);
      const owner = current.top ?? entry.name;
      if (entry.isDirectory()) queue.push({ path, top: owner });
      else if (entry.isFile()) {
        if (files + pending.length >= limit) { truncated = true; break; }
        pending.push({ path, top: owner });
      }
    }
    for (let i = 0; i < pending.length; i += 64) {
      const sizes = await Promise.all(pending.slice(i, i + 64).map(f => stat(f.path).then(s => s.size, () => 0)));
      sizes.forEach((size, j) => { const owner = pending[i + j]!.top; bytes += size; top.set(owner, (top.get(owner) ?? 0) + size); });
    }
    files += pending.length;
  }
  return { bytes, files, truncated, top: [...top].map(([name, size]) => ({ name, bytes: size })).sort((a, b) => b.bytes - a.bytes).slice(0, 3) };
}

async function checkRuntime(runtime: string, limit: number, platform: NodeJS.Platform): Promise<HealthItem> {
  const size = await measureDirectory(runtime, limit);
  const details = [`${size.truncated ? '至少 ' : ''}${formatBytes(size.bytes)}，${size.files.toLocaleString('zh-CN')} 个文件${size.truncated ? `（达到 ${limit} 个文件上限，为估算）` : ''}`];
  if (size.top.length) details.push(`最大子目录：${size.top.map(t => `${t.name} ${formatBytes(t.bytes)}`).join('、')}`);
  const levels: HealthLevel[] = ['ok'];
  const hints: string[] = [];
  if (platform === 'win32' && /^c:/i.test(resolve(runtime))) {
    levels.push('warn'); hints.push('runtime 位于系统盘 C:，按规则数据应放在 F:\\harness 或 E: 下，请迁移数据目录');
  }
  if (size.bytes > 20 * GB) {
    levels.push('warn'); hints.push(`runtime 超过 20 GB：清理 ${size.top[0]?.name ?? '最大的子目录'} 中的旧检查点、快照和缓存`);
  }
  return { id: 'runtime-size', title: `runtime 目录体积（${basename(runtime) || runtime}）`, level: worst(levels), detail: details.join('；'), hint: hints.join('；') };
}

async function checkDatabase(deps: InsightsDeps): Promise<HealthItem> {
  const db = deps.store.db as { location?: () => string | null };
  const file = (typeof db.location === 'function' ? db.location() : null) || join(deps.runtime, 'chat', 'chat.sqlite');
  const sizeOf = (path: string) => stat(path).then(s => s.size, () => 0);
  const [main, wal] = await Promise.all([sizeOf(file), sizeOf(`${file}-wal`)]);
  const levels: HealthLevel[] = ['ok'];
  const hints: string[] = [];
  if (main > 2 * GB) { levels.push('warn'); hints.push('数据库超过 2 GB：归档或删除不用的对话'); }
  if (wal > 512 * MB) { levels.push('warn'); hints.push('WAL 文件过大：关闭并重新启动执衡，让 SQLite 完成检查点'); }
  return { id: 'database', title: '数据库文件', level: worst(levels), detail: `${basename(file)} ${formatBytes(main)}${wal ? `，WAL ${formatBytes(wal)}` : ''}`, hint: hints.join('；') };
}

/** One full check; probes run concurrently and a probe that throws becomes a skipped item instead of failing the report. */
export async function runHealthCheck(deps: InsightsDeps, probes: HealthProbes = {}, signal: AbortSignal = new AbortController().signal): Promise<HealthReport> {
  const now = probes.now ?? Date.now;
  const started = now();
  const platform = probes.platform ?? process.platform;
  const guard = (id: string, title: string, run: () => HealthItem | Promise<HealthItem>): Promise<HealthItem> =>
    Promise.resolve().then(run).catch(error => ({ id, title, level: 'skip' as const, detail: `检查失败：${errorText(error)}`, hint: '' }));
  const drives = (probes.drives ?? (() => defaultDrives(deps.runtime, platform)))();
  const readDisk = probes.statfs ?? ((path: string) => statfs(path));
  const items = await Promise.all([
    ...drives.map(root => guard(`disk:${root.toLowerCase()}`, `磁盘 ${root} 剩余空间`, () => checkDisk(root, deps, readDisk))),
    guard('magpie', 'Magpie 网关', () => checkMagpie(deps, probes.fetch ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args)), probes.magpieTimeoutMs ?? 3000, signal, now)),
    guard('auto-routes', 'auto/* 路由', () => checkAutoRoutes(deps, now(), probes.stuckTurnMs ?? 10 * 60_000)),
    guard('cpu', 'CPU 负载', () => checkCpu(probes.cpuSample ?? defaultCpuSample)),
    guard('memory', '内存剩余', () => checkMemory(probes.memory ?? (() => ({ free: os.freemem(), total: os.totalmem() })))),
    guard('runtime-size', 'runtime 目录体积', () => checkRuntime(deps.runtime, probes.walkLimit ?? 20_000, platform)),
    guard('database', '数据库文件', () => checkDatabase(deps)),
  ]);
  return { checkedAt: new Date(now()).toISOString(), level: worst(items.map(i => i.level)), durationMs: Math.max(0, now() - started), items };
}

export function createHealthSection(deps: InsightsDeps, probes: HealthProbes = {}): SectionHandle {
  const now = probes.now ?? Date.now;
  const cacheMs = probes.cacheMs ?? 30_000;
  const shutdown = new AbortController();
  let cached: { at: number; report: HealthReport } | null = null;
  let inflight: Promise<HealthReport> | null = null;
  let startup: Promise<void> | null = null;

  function run(): Promise<HealthReport> {
    if (inflight) return inflight;
    inflight = runHealthCheck(deps, probes, shutdown.signal)
      .then(report => { cached = { at: now(), report }; return report; })
      .finally(() => { inflight = null; });
    return inflight;
  }

  return {
    get: () => (cached && now() - cached.at < cacheMs ? cached.report : run()),
    async post(action) {
      if (action !== 'run') throw Object.assign(new Error('没有这个操作'), { status: 404 });
      // A check already running started after the click's predecessor finished, so it counts as fresh.
      return run();
    },
    start() {
      startup = run().then(report => {
        if (shutdown.signal.aborted) return;
        const root = parse(resolve(deps.runtime)).root;
        const id = `disk:${(root.replace(/[\\/]+$/, '') || root).toLowerCase()}`;
        const disk = report.items.find(item => item.id === id);
        if (disk?.level === 'warn' || disk?.level === 'error') {
          deps.bus.emit({ type: 'disk_space', conversationId: '', visibility: 'session', payload: {
            level: disk.level, summary: `会话数据盘${disk.detail.split(' / ')[0]}`,
          } });
        }
        const flagged = report.items.filter(item => item.level === 'warn' || item.level === 'error');
        if (!flagged.length) return;
        const errorCount = flagged.filter(item => item.level === 'error').length;
        deps.bus.emit({ type: 'insights_health', conversationId: '', visibility: 'session', payload: {
          checkedAt: report.checkedAt, level: errorCount ? 'error' : 'warn', warnCount: flagged.length - errorCount, errorCount,
          summary: flagged.map(item => `${item.title}：${item.detail}`).join('；').slice(0, 240),
        } });
      }).catch(() => undefined);
    },
    async close() {
      shutdown.abort();
      await startup;
    },
  };
}
