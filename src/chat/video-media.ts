import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs';
import type { createPlugins } from '../plugins/market.ts';
import { samePath } from '../platform.ts';
import { settleMedia } from './video-controls.ts';
import { videoActive, isPaidMediaTool, mediaProjectsRoot, readProjectRecord, videoGate } from './video.ts';
import type { ConversationContext, ToolDefinition } from './types.ts';

type Plugins = ReturnType<typeof createPlugins>;
type Args = Record<string, string | number | boolean>;
const allowedField =
  /^(prompt|negative_prompt|text|model|model_id|task_id|asset_id|image_id|video_id|voice_id|duration|duration_seconds|aspect_ratio|width|height|fps|seed|resolution|style|format|quality|language)$/;
const freeTool =
  /^(?:(?:get|query|list)_(?:image|video|audio|voice|music|media)_(?:status|models|voices)|query_video_generation|get_voice|list_voices|(?:get|query)_(?:video_generation|generation_task)_status)$/i;
const paidTool = (plugin: string, tool: string) => isPaidMediaTool(`${plugin}:${tool}`);
const mediaTool = (plugin: string, tool: string) =>
  /^[\w.-]{1,96}$/.test(tool) && (paidTool(plugin, tool) || freeTool.test(tool));
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const result = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value) }],
  details: {},
});
const userTurn = (ctx: ConversationContext) =>
  ctx.access() === 'edit' && (!ctx.conversation.origin || ctx.conversation.origin === 'user');

function fields(schema: Record<string, unknown>) {
  const props = (schema.properties ?? {}) as Record<string, { type?: string }>;
  return Object.fromEntries(
    Object.entries(props)
      .filter(
        ([key, prop]) =>
          allowedField.test(key) && prop && ['string', 'number', 'integer', 'boolean'].includes(prop.type ?? ''),
      )
      .map(([key, prop]) => [key, prop.type!]),
  );
}
function readArgs(dir: string, file: string, schema: Record<string, unknown>): Args {
  if (!/^[a-z0-9][a-z0-9_-]{0,60}\.json$/.test(file)) throw Error('请使用 work/ 下的请求 JSON 文件名');
  const path = join(dir, 'work', file),
    stat = lstatSync(path);
  if (!samePath(realpathSync.native(path), path) || stat.nlink !== 1 || !stat.isFile() || stat.size > 16000)
    throw Error('请求文件无效');
  const raw = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('需要请求参数对象');
  const supported = fields(schema),
    args: Args = {};
  for (const key of Object.keys(raw).sort()) {
    if (!Object.hasOwn(supported, key)) throw Error('请求含有未声明或不支持的字段');
    const v = raw[key];
    if (supported[key] === 'integer' ? !Number.isSafeInteger(v) : typeof v !== supported[key])
      throw Error('字段类型不符');
    if (
      typeof v === 'string' &&
      (v.length > 4000 ||
        /(?:Bearer\s+|-----BEGIN .*PRIVATE KEY|\bsk-[\w-]{10}|(?:api[_-]?key|access[_-]?token|password)\s*[:=]|(?:https?|file|data):|[A-Z]:[\\/]|^[/\\])/i.test(
          v,
        ))
    )
      throw Error('字段含凭据、外部引用、路径或过长正文');
    if (typeof v === 'number' && !Number.isFinite(v)) throw Error('字段数值无效');
    args[key] = v;
  }
  if (
    !Array.isArray(schema.required ?? []) ||
    (schema.required as string[] | undefined)?.some((k) => !Object.hasOwn(args, k))
  )
    throw Error('缺少工具必需字段');
  return args;
}

export function createVideoMedia(plugins: Plugins) {
  const eligible = () =>
    plugins.list().filter((p) => p.installed && p.enabled && p.trusted && !p.missing.length && !p.localPanel);
  const providers = () =>
    eligible()
      .filter((p) => p.toolNames.some((t) => mediaTool(p.id, t) && !p.disabledTools.includes(t)))
      .map((p) => p.id);
  type Pending = {
    expires: number;
    project: string;
    cycle: string;
    owner: string;
    plugin: string;
    revision: string;
    tool: string;
    args: Args;
    price?: { upperBound: number; currency: string };
  };
  const pending = new Map<string, Pending>();
  async function discover(id: string, signal?: AbortSignal) {
    const entry = eligible().find((p) => p.id === id);
    if (!entry?.revision) throw Error('服务未启用、未配置或未获信任');
    const tools = (await plugins.run(id, undefined, signal)).tools ?? [];
    return { revision: entry.revision, tools: tools.filter((t) => mediaTool(id, t.name)) };
  }
  function childTools(ctx: ConversationContext, role: string, bound: () => string | null): ToolDefinition[] {
    if (!userTurn(ctx) || !['video-director', 'asset-generator'].includes(role)) return [];
    const discovery: ToolDefinition = {
      name: 'video_media_discover',
      label: '发现媒体工具',
      description: '发现已启用且已配置的媒体工具与字段。只查询 MCP 工具目录。',
      parameters: Type.Object({}),
      async execute(_id, _p, signal) {
        const found = [];
        for (const p of eligible()) {
          if (
            !p.source.includes('本地清单') &&
            !['minimax', 'flova', 'capcut', 'ffmpeg', 'blender'].includes(p.id) &&
            !providers().includes(p.id)
          )
            continue;
          try {
            const { tools } = await discover(p.id, signal);
            if (tools.length)
              found.push({
                plugin: p.id,
                tools: tools.map((t) => ({
                  name: t.name,
                  fields: fields(t.inputSchema),
                  required: t.inputSchema.required ?? [],
                })),
              });
          } catch {
            signal?.throwIfAborted();
          }
        }
        return result(found);
      },
    };
    if (role === 'video-director') return [discovery];
    return [
      discovery,
      {
        name: 'video_media_prepare',
        label: '准备媒体请求',
        description:
          '将此镜头所需的工具字段写入项目 work/ 中的单个 JSON 文件，然后提交文件名。把返回的 request 交主会话调用 video_media_dispatch。',
        parameters: Type.Object({ plugin: Type.String(), tool: Type.String(), file: Type.String() }),
        async execute(_id, p, signal) {
          const { plugin, tool, file } = p as { plugin: string; tool: string; file: string };
          const project = bound(),
            rec = project && readProjectRecord(ctx.store, project);
          if (
            !userTurn(ctx) ||
            !rec ||
            rec.conversationId !== ctx.conversation.id ||
            !samePath(rec.dir, join(mediaProjectsRoot(ctx.settings), project!))
          )
            throw Error('需要当前项目的素材角色');
          const { revision, tools } = await discover(plugin, signal),
            def = tools.find((t) => t.name === tool);
          if (!def) throw Error('未发现此媒体工具');
          const args = readArgs(rec.dir, file, def.inputSchema);
          const price = def._meta?.['harness/fixedPrice'] as Pending['price'];
          if (
            paidTool(plugin, tool) &&
            (!price ||
              typeof price.currency !== 'string' ||
              !Number.isFinite(price.upperBound) ||
              price.upperBound <= 0 ||
              !/^[\w\u4e00-\u9fff]{1,16}$/.test(price.currency))
          )
            throw Error('付费工具缺少可信的供应方费用上限');
          const request = randomUUID(),
            owner = ctx.conversation.id;
          const data = Object.entries(args).map(([field, v]) => ({
            field,
            bytes: Buffer.byteLength(JSON.stringify(v)),
            sha256: digest(JSON.stringify(v)),
          }));
          const manifest = {
            request,
            project,
            plugin,
            tool,
            destination: plugins.destination(plugin),
            revision,
            fields: data,
            payload_sha256: digest(JSON.stringify(args)),
            ...(paidTool(plugin, tool) ? { upperBound: price!.upperBound, currency: price!.currency } : {}),
            dispatched: false,
            sent_to_cloud: [],
          };
          for (const [id, item] of pending) if (item.expires <= Date.now()) pending.delete(id);
          if (pending.size >= 1024) throw Error('待确认请求过多');
          pending.set(request, {
            expires: Date.now() + 30 * 60_000,
            project: project!,
            cycle: rec.preview?.cycle ?? rec.preview?.at ?? '',
            owner,
            plugin,
            revision,
            tool,
            args,
            price,
          });
          ctx.store.setState(`video:media:${owner}:${request}`, manifest);
          return result(manifest);
        },
      },
    ];
  }
  function mainTools(ctx: ConversationContext): ToolDefinition[] {
    if (!userTurn(ctx)) return [];
    return [
      {
        name: 'video_media_dispatch',
        label: '审批并派发媒体请求',
        description: '按素材角色准备的清单逐次申请用户审批。只传 request 编号。',
        parameters: Type.Object({ request: Type.String() }),
        async execute(_id, p, signal) {
          const request = (p as { request: string }).request,
            plan = pending.get(request);
          if (!userTurn(ctx) || !plan || plan.owner !== ctx.conversation.id)
            throw Error('请求无效、已处理或不属于此对话');
          pending.delete(request);
          if (plan.expires <= Date.now()) throw Error('清单已过期，请重新准备');
          const key = `video:media:${plan.owner}:${request}`,
            manifest = ctx.store.getState<{ fields: unknown[]; payload_sha256: string }>(key)!;
          const target = `${plan.plugin}:${plan.tool}`;
          const operationId = digest(JSON.stringify([plan.cycle, target, manifest.payload_sha256]));
          let attempted = false;
          const beforeCall = () => {
            const rec = readProjectRecord(ctx.store, plan.project);
            if (
              !rec ||
              rec.conversationId !== plan.owner ||
              (rec.preview?.cycle ?? rec.preview?.at ?? '') !== plan.cycle ||
              !userTurn(ctx)
            )
              throw Error('项目确认已失效');
            if (paidTool(plan.plugin, plan.tool)) {
              const denied = videoGate(
                {
                  store: ctx.store,
                  conversationId: plan.owner,
                  root: mediaProjectsRoot(ctx.settings),
                  bound: plan.project,
                  role: 'asset-generator',
                  videoChild: true,
                  active: true,
                  pricing: () => ({ ...plan.price!, operationId }),
                },
                target,
                plan.args,
              );
              if (denied) throw Error(denied);
            }
            ctx.store.setState(key, {
              ...manifest,
              dispatched: null,
              sent_to_cloud: null,
              status: 'awaiting_receipt',
            });
            attempted = true;
          };
          try {
            const reply = await plugins.run(
              plan.plugin,
              { revision: plan.revision, name: plan.tool, args: plan.args, beforeCall },
              signal,
            );
            const structured = ('structuredContent' in reply ? reply.structuredContent : null) as {
              task_id?: unknown;
              cost?: unknown;
              currency?: unknown;
            } | null;
            const taskId =
              typeof structured?.task_id === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(structured.task_id)
                ? structured.task_id
                : undefined;
            let settled: number | undefined;
            if (
              paidTool(plan.plugin, plan.tool) &&
              typeof structured?.cost === 'number' &&
              structured.currency === plan.price?.currency
            ) {
              try {
                settleMedia(ctx.store, plan.project, target, operationId, structured.cost);
                settled = structured.cost;
              } catch {
                /* retain reservation until reconciled */
              }
            }
            const receipt = {
              ...manifest,
              task_id: taskId,
              settled,
              dispatched: true,
              sent_to_cloud: manifest.fields,
              status: reply.isError ? 'provider_error' : 'acknowledged',
            };
            ctx.store.setState(key, receipt);
            return { ...result(receipt), isError: reply.isError };
          } catch {
            const receipt = {
              ...manifest,
              dispatched: attempted ? null : false,
              sent_to_cloud: attempted ? null : [],
              status: attempted ? 'unconfirmed' : 'blocked',
            };
            ctx.store.setState(key, receipt);
            return { ...result(receipt), isError: true };
          }
        },
      },
    ];
  }
  function guardGeneric(ctx: ConversationContext, name: string, args: Record<string, unknown>) {
    return (
      name === 'plugin_call' &&
      typeof args.plugin === 'string' &&
      typeof args.tool === 'string' &&
      mediaTool(args.plugin, args.tool) &&
      videoActive(ctx)
    );
  }
  return { providers, childTools, mainTools, guardGeneric };
}
