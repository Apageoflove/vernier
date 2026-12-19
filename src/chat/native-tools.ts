/** Host-owned tools: code graph lookup, document conversion and loopback browser checks. Each reports which engine actually ran. */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import { getToolPath } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/utils/tools-manager.js';
import { dataRoot, findPlaywrightRoot, findPython, findTool, isInsidePath } from '../platform.ts';
import { localChromium } from '../workbench/preview-chromium.ts';
import { decide, physicalPath } from './permissions.ts';
import { childEnv } from './child-env.ts';
import type { ChatExtension, ConversationContext, ToolDefinition } from './types.ts';

const run = promisify(execFile);
const OUTPUT_LIMIT = 24_000;
const clip = (text: string, limit = OUTPUT_LIMIT) => text.length > limit ? text.slice(0, limit) + `\n…（已截断，原输出 ${text.length} 字符）` : text;
const reply = (text: string, details: Record<string, unknown>, isError = false) => ({ content: [{ type: 'text' as const, text }], details, ...(isError ? { isError: true } : {}) });

/** Paths come from the model, so they go through the same read rule as the built-in read tool. */
function readable(ctx: ConversationContext, project: string, path: string): string {
  const target = resolve(project, path);
  const verdict = decide({ tool: 'read', args: { path: target }, project, mode: ctx.conversation.permission, access: ctx.access(), protectedRoots: ctx.settings.protectedRoots, runtime: ctx.runtime });
  if (verdict.decision !== 'allow') throw new Error(`不能读取 ${path}：${verdict.reason}`);
  return target;
}

export function codegraphBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const local = join(dataRoot(env), 'tools', 'codegraph', process.platform === 'win32' ? 'codegraph.cmd' : 'codegraph');
  return findTool('HARNESS_CODEGRAPH', ['codegraph'], existsSync(local) ? local : process.platform === 'win32' ? 'F:/harness/tools/codegraph/codegraph.cmd' : null, env);
}

const graphOps = ['query', 'callers', 'callees', 'impact', 'affected'] as const;
type GraphOp = typeof graphOps[number];
const quoteRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function ripgrep(project: string, args: string[], signal?: AbortSignal) {
  const rg = getToolPath('rg');
  if (!rg) throw new Error('找不到本地 rg');
  try {
    const { stdout } = await run(rg, ['--no-config', '--line-number', '--color', 'never', '--max-columns', '240', '--glob', '!node_modules', '--glob', '!.git', ...args, '--', '.'], { cwd: project, windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, signal, env: childEnv(process.env) });
    return stdout;
  } catch (error) {
    if ((error as { code?: number }).code === 1) return '';
    throw error;
  }
}

/** Text search fallback: reports definitions and call sites only, never a call graph. */
export async function graphFallback(project: string, op: GraphOp, target: string, signal?: AbortSignal): Promise<string> {
  if (op === 'callees') return '没有 CodeGraph 索引，文本检索无法可靠列出被调用方。可以先读该函数的源码。';
  if (op === 'affected') {
    const names = target.split(/\s+/).filter(Boolean).map(f => f.replace(/\\/g, '/').split('/').pop()!.replace(/\.[^.]+$/, ''));
    if (!names.length) return '请给出改动的文件。';
    const hits = await ripgrep(project, ['--files-with-matches', '--glob', '*{test,spec}*', '-e', names.map(n => `['"/]${quoteRegex(n)}(\\.[a-z]+)?['"]`).join('|')], signal);
    return hits.trim() ? `按文件名引用找到的候选测试（未追踪传递依赖）：\n${hits.trim()}` : '没有找到直接引用这些文件的测试。';
  }
  const symbol = quoteRegex(target.trim());
  const definitions = await ripgrep(project, ['-e', `\\b(function|class|interface|type|const|let|var|def|fn|struct|enum)\\s+${symbol}\\b`], signal);
  if (op === 'query') return definitions.trim() ? `定义位置：\n${definitions.trim()}` : `没有找到 ${target} 的定义。`;
  const calls = await ripgrep(project, ['-e', `\\b${symbol}\\s*\\(`], signal);
  const sites = calls.split('\n').filter(line => line && !new RegExp(`\\b(function|def|fn)\\s+${symbol}\\b`).test(line));
  return [definitions.trim() ? `定义位置：\n${definitions.trim()}` : `没有找到 ${target} 的定义。`, sites.length ? `文本匹配的调用处（可能包含同名符号）：\n${sites.slice(0, 80).join('\n')}` : '没有找到调用处。'].join('\n\n');
}

function codeGraphTool(ctx: ConversationContext): ToolDefinition {
  return {
    name: 'code_graph', label: '代码结构检索', annotations: { readOnlyHint: true },
    description: '查询当前项目的代码结构：query 找符号定义，callers 找调用方，callees 找被调用方，impact 看改动影响面，affected 根据改动文件找候选测试。项目已建 CodeGraph 索引时用索引，否则回退到 ripgrep 文本检索并标明来源。affected 的结果是候选测试，不代表覆盖或通过。',
    parameters: Type.Object({ op: Type.Union(graphOps.map(op => Type.Literal(op))), target: Type.String({ minLength: 1, maxLength: 2000, description: '符号名；affected 时为空格分隔的文件路径' }), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })) }),
    async execute(_id, params, signal) {
      const { op, target, limit } = params as { op: GraphOp; target: string; limit?: number };
      const project = ctx.conversation.project;
      try {
        readable(ctx, project, '.');
        const binary = codegraphBinary();
        const indexed = existsSync(join(project, process.env.CODEGRAPH_DIR || '.codegraph'));
        if (binary && indexed) {
          const files = op === 'affected' ? target.split(/\s+/).filter(Boolean).map(f => { readable(ctx, project, f); return isAbsolute(f) ? relative(project, f) : f; }) : [target];
          const args = [op, ...files, '--json', ...(limit && op !== 'affected' && op !== 'impact' ? ['--limit', String(limit)] : [])];
          try {
            const { stdout } = await run(binary, args, { cwd: project, windowsHide: true, timeout: 60_000, maxBuffer: 8 * 1024 * 1024, signal, shell: /\.cmd$/i.test(binary),
              env: childEnv(process.env, { CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_PROMPT_HOOK: '1' }) });
            return reply(`来源：CodeGraph 索引\n${clip(stdout.trim())}`, { engine: 'codegraph', op });
          } catch (error) {
            const fallback = await graphFallback(project, op, target, signal);
            return reply(`CodeGraph 查询失败（${(error as Error).message.split('\n')[0]}），以下为 ripgrep 文本检索结果：\n${clip(fallback)}`, { engine: 'ripgrep', op, codegraphError: true });
          }
        }
        const reason = !binary ? '未安装 CodeGraph' : '项目尚未建 CodeGraph 索引（用户可在项目目录运行 codegraph init）';
        return reply(`来源：ripgrep 文本检索（${reason}）\n${clip(await graphFallback(project, op, target, signal))}`, { engine: 'ripgrep', op });
      } catch (error) {
        return reply(`代码检索失败：${(error as Error).message}`, { engine: null, op }, true);
      }
    },
  };
}

export function markitdownHome(env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [env.HARNESS_MARKITDOWN_HOME, join(dataRoot(env), 'tools', 'markitdown'), process.platform === 'win32' ? 'F:/harness/tools/markitdown' : undefined];
  return candidates.find((path): path is string => Boolean(path) && existsSync(join(path!, 'markitdown'))) ?? null;
}
const documentTypes = new Set(['.pdf', '.docx', '.pptx', '.xlsx', '.xls', '.doc', '.ppt', '.html', '.htm', '.csv', '.epub', '.msg']);

function readDocumentTool(ctx: ConversationContext): ToolDefinition {
  return {
    name: 'read_document', label: '读取文档', annotations: { readOnlyHint: true },
    description: '把项目内的 PDF、Word、PowerPoint、Excel、HTML 等文档转换为 Markdown 读取，不修改原件。表格、公式和图片可能转换失真，结论涉及这些内容时回看原件。纯文本和代码文件请用 read。',
    parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 4000 }), offset: Type.Optional(Type.Integer({ minimum: 0, description: '从第几个字符开始，用于分段读取长文档' })) }),
    async execute(_id, params, signal) {
      const { path, offset = 0 } = params as { path: string; offset?: number };
      try {
        const file = readable(ctx, ctx.conversation.project, path);
        if (!existsSync(file)) throw new Error('文件不存在');
        if (!documentTypes.has(extname(file).toLowerCase())) throw new Error('这个文件类型请直接用 read 读取');
        const home = markitdownHome();
        const python = findPython();
        if (!home || !python) return reply('MarkItDown 未安装，无法转换文档。需要把 markitdown 安装到执衡数据目录的 tools/markitdown。', { engine: null, available: false }, true);
        const { stdout } = await run(python, ['-X', 'utf8', '-m', 'markitdown', file], { windowsHide: true, timeout: 120_000, maxBuffer: 32 * 1024 * 1024, signal,
          env: childEnv(process.env, { PYTHONPATH: home, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' }) });
        const window = 40_000;
        const part = stdout.slice(offset, offset + window);
        const more = offset + window < stdout.length ? `\n\n（共 ${stdout.length} 字符，继续读取请传 offset=${offset + window}）` : '';
        return reply(`来源：MarkItDown 转换 ${file}。表格、公式和图片以原件为准。\n\n${part}${more}`, { engine: 'markitdown', path: file, characters: stdout.length });
      } catch (error) {
        return reply(`文档读取失败：${(error as Error).message.split('\n')[0]}`, { engine: 'markitdown' }, true);
      }
    },
  };
}

const loopback = (url: URL) => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);

/** Only pages served from this machine or files inside the project; every other request from the page is blocked. */
export function browserTarget(raw: string, project: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { url = pathToFileURL(resolve(project, raw)); }
  if (url.protocol === 'file:') {
    const path = decodeURIComponent(url.pathname.replace(/^\/([a-zA-Z]:)/, '$1'));
    if (!isInsidePath(project, resolve(path))) throw new Error('只能打开项目内的本地文件');
    return url;
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !loopback(url)) throw new Error('只能打开本机地址（127.0.0.1、localhost）或项目内的文件');
  if (url.username || url.password) throw new Error('地址不能携带凭据');
  return url;
}

function browserCheckTool(ctx: ConversationContext): ToolDefinition {
  return {
    name: 'browser_check', label: '浏览器验收',
    description: '用独立的无界面浏览器打开本机地址或项目内的 HTML 文件，等待指定文字出现，可选点击一个按钮或链接，返回页面标题、HTTP 状态、控制台错误、失败请求和截图。页面发往外网的请求会被拦截。用于验证本地 Web 改动能否打开、操作后是否报错。',
    parameters: Type.Object({ url: Type.String({ minLength: 1, maxLength: 2000 }), waitForText: Type.Optional(Type.String({ maxLength: 200 })), click: Type.Optional(Type.String({ maxLength: 200, description: '要点击的按钮或链接的可见文字' })), screenshot: Type.Optional(Type.Boolean()) }),
    async execute(_id, params, signal) {
      const { url: raw, waitForText, click, screenshot = true } = params as { url: string; waitForText?: string; click?: string; screenshot?: boolean };
      let browser: { close(): Promise<void> } | undefined;
      let profile: string | undefined;
      const abort = () => { void browser?.close().catch(() => undefined); };
      try {
        const target = browserTarget(raw, ctx.conversation.project);
        const root = findPlaywrightRoot();
        const executablePath = localChromium();
        if (!root || !executablePath) return reply('本机没有可用的 Playwright Chromium，无法进行浏览器验收。', { engine: null, available: false }, true);
        const { chromium } = await import(pathToFileURL(join(root, 'playwright', 'node_modules', 'playwright', 'index.mjs')).href);
        const profiles = join(ctx.runtime, 'cache', 'browser-check');
        await mkdir(profiles, { recursive: true });
        profile = await mkdtemp(join(profiles, 'chromium-'));
        const context = await chromium.launchPersistentContext(profile, { executablePath, headless: true,
          viewport: { width: 1280, height: 800 }, serviceWorkers: 'block', args: ['--disable-background-networking', '--no-first-run'] });
        browser = context;
        signal?.addEventListener('abort', abort, { once: true });
        signal?.throwIfAborted();
        const blocked: string[] = [], failed: string[] = [], consoleErrors: string[] = [], pageErrors: string[] = [];
        await context.route('**/*', (route: { request(): { url(): string }; abort(): Promise<void>; continue(): Promise<void> }) => {
          const next = route.request().url();
          let allowed = /^(data|blob|about):/.test(next);
          try {
            const u = new URL(next);
            const file = u.protocol === 'file:' && target.protocol === 'file:' ? physicalPath(fileURLToPath(u)) : null;
            allowed ||= u.protocol === 'file:' ? Boolean(file && isInsidePath(ctx.conversation.project, file)) : loopback(u);
          } catch { /* invalid URL stays blocked */ }
          if (allowed) return route.continue();
          if (blocked.length < 20) blocked.push(next.slice(0, 200));
          return route.abort();
        });
        const page = context.pages()[0] ?? await context.newPage();
        // Requests this tool aborted surface as net::ERR_FAILED; they are listed under blocked requests instead.
        page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error' && !(blocked.length && m.text().includes('net::ERR_FAILED')) && consoleErrors.length < 30) consoleErrors.push(m.text().slice(0, 300)); });
        page.on('pageerror', (e: Error) => { if (pageErrors.length < 30) pageErrors.push(e.message.slice(0, 300)); });
        page.on('response', (r: { status(): number; url(): string }) => { if (r.status() >= 400 && failed.length < 30) failed.push(`${r.status()} ${r.url().slice(0, 200)}`); });
        page.on('requestfailed', (r: { url(): string; failure(): { errorText: string } | null }) => { const reason = r.failure()?.errorText ?? ''; if (!reason.includes('ERR_FAILED') && failed.length < 30) failed.push(`${reason} ${r.url().slice(0, 200)}`); });
        const response = await page.goto(target.href, { waitUntil: 'load', timeout: 30_000 });
        if (waitForText) await page.getByText(waitForText).first().waitFor({ timeout: 15_000 });
        if (click) {
          const control = page.getByRole('button', { name: click }).or(page.getByRole('link', { name: click })).first();
          await control.click({ timeout: 10_000 });
          await page.waitForTimeout(800);
        }
        const title = await page.title();
        const lines = [
          `来源：本机无界面 Chromium（${target.protocol === 'file:' ? '项目文件' : target.origin}）`,
          `标题：${title || '（无）'} · HTTP ${response?.status() ?? '无响应'}`,
          waitForText ? `已出现文字：${waitForText}` : '',
          click ? `已点击：${click}` : '',
          `控制台错误 ${consoleErrors.length} 条${consoleErrors.length ? '：\n' + consoleErrors.join('\n') : ''}`,
          `页面异常 ${pageErrors.length} 条${pageErrors.length ? '：\n' + pageErrors.join('\n') : ''}`,
          `失败请求 ${failed.length} 条${failed.length ? '：\n' + failed.join('\n') : ''}`,
          blocked.length ? `已拦截的外部请求 ${blocked.length} 条：\n${blocked.join('\n')}` : '',
        ].filter(Boolean);
        const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [{ type: 'text', text: lines.join('\n') }];
        if (screenshot) content.push({ type: 'image', data: (await page.screenshot({ type: 'png' })).toString('base64'), mimeType: 'image/png' });
        const clean = !consoleErrors.length && !pageErrors.length && !failed.length && (response?.ok() ?? target.protocol === 'file:');
        return { content, details: { engine: 'chromium', status: response?.status() ?? null, consoleErrors: consoleErrors.length, pageErrors: pageErrors.length, failed: failed.length, blocked: blocked.length, clean } };
      } catch (error) {
        return reply(`浏览器验收失败：${(error as Error).message.split('\n')[0]}`, { engine: 'chromium' }, true);
      } finally {
        signal?.removeEventListener('abort', abort);
        await browser?.close().catch(() => undefined);
        if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 2 }).catch(() => undefined);
      }
    },
  };
}

/** Native tools are offered to desktop coding chats only; assistant, bot and automation conversations keep their own tool sets. */
export function nativeToolsExtension(): ChatExtension {
  return {
    name: 'native-tools',
    tools(ctx) {
      if (ctx.conversation.origin !== 'user') return [];
      const tools = [codeGraphTool(ctx), readDocumentTool(ctx)];
      return ctx.access() === 'read' ? tools : [...tools, browserCheckTool(ctx)];
    },
  };
}
