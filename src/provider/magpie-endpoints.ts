/** Native endpoint preference shared by the chat catalog and the legacy task host. */
export const MAGPIE_API_ORDER = ['openai-responses', 'anthropic-messages', 'openai-completions'] as const;
export type MagpieEndpoint = typeof MAGPIE_API_ORDER[number];

const native = new Map<string, MagpieEndpoint>([
  ['/v1/responses', 'openai-responses'],
  ['/v1/messages', 'anthropic-messages'],
  ['/v1/chat/completions', 'openai-completions'],
]);

export function preferredMagpieEndpoint(endpoints: readonly unknown[], strict = false): MagpieEndpoint | undefined {
  const supported = new Set<MagpieEndpoint>();
  for (const value of endpoints) {
    const mapped = typeof value === 'string' ? native.get(value) : undefined;
    if (mapped) supported.add(mapped);
    else if (strict) throw new Error('Magpie model has unsupported native endpoint metadata');
    else if (MAGPIE_API_ORDER.some(api => api === value)) supported.add(value as MagpieEndpoint);
  }
  return MAGPIE_API_ORDER.find(api => supported.has(api));
}
