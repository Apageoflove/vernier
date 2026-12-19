/**
 * Build src/chat/model-meta.json from a models.dev api.json snapshot:
 *   node scripts/build-model-meta.mjs <api.json> [out]
 * Only context, output and capability flags are kept. Flags: 1 image input, 2 video input, 4 tool calls, 8 reasoning.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const [, , input, output = new URL('../src/chat/model-meta.json', import.meta.url)] = process.argv;
if (!input) { console.error('usage: node scripts/build-model-meta.mjs <api.json> [out]'); process.exit(2); }
const catalog = JSON.parse(readFileSync(input, 'utf8'));

/** Providers kept in full, in the order used to break ties in the global table (first-party vendors first). */
const PROVIDERS = [
  'deepseek', 'zhipuai', 'moonshotai-cn', 'moonshotai', 'alibaba-cn', 'alibaba', 'minimax-cn', 'minimax', 'volcengine',
  'siliconflow-cn', 'siliconflow', 'openrouter', 'openai', 'anthropic', 'google', 'xai', 'mistral', 'ollama-cloud', 'stepfun', 'xiaomi',
];

export function normalizeId(id) {
  let s = String(id).trim().toLowerCase();
  s = s.slice(s.lastIndexOf('/') + 1);
  s = s.replace(/:(free|beta|exacto|thinking|online|nitro|floor)$/, '');
  s = s.replace(/[-@](\d{8}|\d{4}-\d{2}-\d{2})$/, '').replace(/-latest$/, '');
  return s;
}

function entry(model) {
  const input = model.modalities?.input ?? [];
  const flags = (input.includes('image') ? 1 : 0) | (input.includes('video') ? 2 : 0) | (model.tool_call ? 4 : 0) | (model.reasoning ? 8 : 0);
  const context = Number.isFinite(model.limit?.context) && model.limit.context > 0 ? Math.floor(model.limit.context) : 0;
  const out = Number.isFinite(model.limit?.output) && model.limit.output > 0 ? Math.floor(model.limit.output) : 0;
  return [context, out, flags];
}

const providers = {};
for (const id of PROVIDERS) {
  const models = catalog[id]?.models;
  if (!models) continue;
  const table = {};
  for (const [modelId, model] of Object.entries(models)) {
    const e = entry(model);
    if (e[0] || e[1] || e[2]) table[modelId.toLowerCase()] = e;
  }
  providers[id] = table;
}

// Global table by normalized id: kept providers first, then every other provider; the first record wins.
const global = {};
const order = [...PROVIDERS, ...Object.keys(catalog).filter((id) => !PROVIDERS.includes(id)).sort()];
for (const id of order) {
  for (const [modelId, model] of Object.entries(catalog[id]?.models ?? {})) {
    const key = normalizeId(modelId);
    if (!key || global[key]) continue;
    const e = entry(model);
    if (e[0]) global[key] = e;
  }
}

const result = { source: 'https://models.dev/api.json', fetchedAt: new Date().toISOString().slice(0, 10), flags: { vision: 1, video: 2, toolCall: 4, reasoning: 8 }, providers, models: global };
writeFileSync(output, JSON.stringify(result) + '\n');
console.log(`providers ${Object.keys(providers).length}, global ${Object.keys(global).length}, bytes ${JSON.stringify(result).length}`);
