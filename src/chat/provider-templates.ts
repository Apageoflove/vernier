/** Built-in provider templates for custom model providers (base URLs, wire API, suggested models). */
import type { ModelInfo, ProviderTemplateId } from "./types.ts";

export type SuggestedModel = { id: string; vision?: boolean; reasoning?: boolean };

export type ProviderTemplate = {
  id: ProviderTemplateId;
  name: string;
  api: ModelInfo["api"];
  /** Empty only for "custom", where the user must type one. */
  baseUrl: string;
  requiresKey: boolean;
  suggestedModels: SuggestedModel[];
  /** Other wire formats the same vendor documents, e.g. its Anthropic-compatible entry. */
  alternatives: Array<{ api: ModelInfo["api"]; baseUrl: string }>;
  /** Where the base URL and model names were taken from. */
  source: string;
  /** Official page that documents the base URL (checked 2026-12). */
  docs: string;
};

const ZCODE = "ZCode docs/working-memory/provider-refactor/design-v2/builtin-provider-inventory.md";

/** Ordered for display; "custom" is last. */
export const PROVIDER_TEMPLATES: readonly ProviderTemplate[] = [
  {
    id: "openai", name: "OpenAI", api: "openai-responses", baseUrl: "https://api.openai.com/v1", requiresKey: true,
    suggestedModels: [{ id: "gpt-6-astra", reasoning: true, vision: true }, { id: "gpt-5.6-sol", reasoning: true, vision: true }, { id: "gpt-5.6", reasoning: true, vision: true }],
    alternatives: [{ api: "openai-completions", baseUrl: "https://api.openai.com/v1" }],
    source: ZCODE, docs: "https://platform.openai.com/docs/api-reference",
  },
  {
    id: "anthropic", name: "Anthropic", api: "anthropic-messages", baseUrl: "https://api.anthropic.com", requiresKey: true,
    suggestedModels: [{ id: "claude-opus-5", reasoning: true, vision: true }, { id: "claude-sonnet-5", reasoning: true, vision: true }, { id: "claude-haiku-4-5-20251001", vision: true }],
    alternatives: [],
    source: `${ZCODE}（ZCode 写作 https://api.anthropic.com/v1；pi 的 anthropic-messages 自己拼 /v1/messages，所以这里去掉 /v1）`,
    docs: "https://docs.anthropic.com/en/api/overview",
  },
  {
    id: "deepseek", name: "DeepSeek", api: "openai-completions", baseUrl: "https://api.deepseek.com", requiresKey: true,
    suggestedModels: [{ id: "deepseek-v4-flash", reasoning: true }, { id: "deepseek-v4-pro", reasoning: true }, { id: "deepseek-flash", reasoning: true }],
    alternatives: [{ api: "anthropic-messages", baseUrl: "https://api.deepseek.com/anthropic" }],
    source: `官方文档 base_url 为 https://api.deepseek.com（对话 POST /chat/completions）；模型名来自 ${ZCODE}`,
    docs: "https://api-docs.deepseek.com/",
  },
  {
    id: "zhipu", name: "智谱 BigModel", api: "openai-completions", baseUrl: "https://open.bigmodel.cn/api/paas/v4", requiresKey: true,
    suggestedModels: [{ id: "GLM-5.3", reasoning: true }, { id: "GLM-5.3-Flash", reasoning: true }, { id: "GLM-5V-Turbo", vision: true }],
    alternatives: [{ api: "anthropic-messages", baseUrl: "https://open.bigmodel.cn/api/anthropic" }],
    source: `${ZCODE}（bigmodel-standard-api）；与官方 OpenAI 兼容文档一致`,
    docs: "https://docs.bigmodel.cn/cn/guide/develop/openai/introduction",
  },
  {
    id: "moonshot", name: "Moonshot Kimi", api: "openai-completions", baseUrl: "https://api.moonshot.cn/v1", requiresKey: true,
    suggestedModels: [{ id: "kimi-k3", reasoning: true }, { id: "kimi-k2.7-code" }, { id: "kimi-k2.6" }],
    alternatives: [{ api: "anthropic-messages", baseUrl: "https://api.moonshot.cn/anthropic" }],
    source: `中国站官方地址（国际站为 https://api.moonshot.ai/v1）；模型名和 Anthropic 兼容地址来自 ${ZCODE}`,
    docs: "https://platform.kimi.com/docs/api/chat",
  },
  {
    id: "dashscope", name: "阿里云百炼 DashScope", api: "openai-completions", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", requiresKey: true,
    suggestedModels: [{ id: "qwen3.8-max", reasoning: true }, { id: "qwen3.8-flash", reasoning: true }, { id: "qwen3-vl-plus", vision: true }],
    alternatives: [{ api: "anthropic-messages", baseUrl: "https://dashscope.aliyuncs.com/apps/anthropic" }],
    source: `官方文档：北京地域 OpenAI 兼容地址（官方也推荐业务空间专属域名 {WorkspaceId}.cn-beijing.maas.aliyuncs.com/compatible-mode/v1；国际站为 dashscope-intl.aliyuncs.com）；模型名来自 ${ZCODE}`,
    docs: "https://help.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope",
  },
  {
    id: "siliconflow", name: "硅基流动 SiliconFlow", api: "openai-completions", baseUrl: "https://api.siliconflow.cn/v1", requiresKey: true,
    suggestedModels: [{ id: "deepseek-ai/DeepSeek-V4.1-Flash", reasoning: true }, { id: "zai-org/GLM-5.3-Flash", reasoning: true }],
    alternatives: [],
    source: "官方文档地址（国际站为 https://api.siliconflow.com/v1）。模型名取自本机 Magpie 目录 siliconflow/* 条目，保存前建议拉取 /models 核对",
    docs: "https://docs.siliconflow.cn/cn/api-reference/chat-completions/chat-completions",
  },
  {
    id: "openrouter", name: "OpenRouter", api: "openai-completions", baseUrl: "https://openrouter.ai/api/v1", requiresKey: true,
    suggestedModels: [{ id: "openai/gpt-5.6-sol", reasoning: true, vision: true }, { id: "anthropic/claude-sonnet-5", reasoning: true, vision: true }],
    alternatives: [{ api: "anthropic-messages", baseUrl: "https://openrouter.ai/api" }],
    source: `OpenRouter 官方 OpenAI 兼容入口；Anthropic 兼容客户端用 https://openrouter.ai/api（${ZCODE}），列为备选`,
    docs: "https://openrouter.ai/docs/quickstart",
  },
  {
    id: "volcengine", name: "火山方舟 Volcengine Ark", api: "openai-completions", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", requiresKey: true,
    suggestedModels: [],
    alternatives: [],
    source: "官方文档 base_url（北京地域）。方舟的模型名通常是用户自己的接入点 ID，需要手动添加",
    docs: "https://www.volcengine.com/docs/82379/1330626",
  },
  {
    id: "minimax", name: "MiniMax", api: "openai-completions", baseUrl: "https://api.minimax.cn/v1", requiresKey: true,
    suggestedModels: [{ id: "MiniMax-M3", reasoning: true }, { id: "MiniMax-M2.7", reasoning: true }],
    alternatives: [{ api: "anthropic-messages", baseUrl: "https://api.minimax.cn/anthropic" }],
    source: `中国站官方 OpenAI 兼容地址（国际站为 https://api.minimax.io/v1）；模型名来自 ${ZCODE}`,
    docs: "https://platform.minimax.cn/docs/api-reference/text-openai-api",
  },
  {
    id: "ollama", name: "Ollama（本机）", api: "openai-completions", baseUrl: "http://127.0.0.1:11434/v1", requiresKey: false,
    suggestedModels: [],
    alternatives: [],
    source: "Ollama 默认端口 11434 的 OpenAI 兼容入口；本地已拉取的模型通过 /models 自动发现",
    docs: "https://docs.ollama.com/api/openai-compatibility",
  },
  {
    id: "gemini", name: "Google Gemini", api: "openai-completions", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", requiresKey: true,
    suggestedModels: [],
    alternatives: [],
    source: "Gemini API 官方 OpenAI 兼容入口（chat/completions 与 models）",
    docs: "https://ai.google.dev/gemini-api/docs/openai",
  },
  {
    id: "custom", name: "自定义", api: "openai-completions", baseUrl: "", requiresKey: false,
    suggestedModels: [], alternatives: [],
    source: "用户自填", docs: "",
  },
];

/** Look up one template by id. */
export function getProviderTemplate(id: string): ProviderTemplate | null {
  return PROVIDER_TEMPLATES.find((template) => template.id === id) ?? null;
}
