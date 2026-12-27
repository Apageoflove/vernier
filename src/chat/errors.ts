/** Classify model request failures and compute how long to wait before resuming a rate-limited or overloaded turn. */

export type ModelErrorKind = 'rate_limit' | 'quota' | 'overloaded' | 'network' | 'auth' | 'context_length' | 'invalid_request' | 'unknown';

const rules: Array<[ModelErrorKind, RegExp]> = [
  ['context_length', /context.?(length|window)|maximum context|too many tokens|prompt is too long|tokens? exceed|context_length_exceeded|(?<![0-9])413(?![0-9])|上下文.*(超|过长)/i],
  ['auth', /(?<![0-9])(401|403)(?![0-9])|unauthori[sz]ed|forbidden|invalid.{0,10}api.?key|authentication|permission denied|鉴权|认证失败/i],
  // These are retry hints only. A string cannot attest a billing pool or authorize a transfer.
  ['quota', /(?:^|\bhttp\s+)402\b|status_code["':=\s]+(?:1008|2053)\b|insufficient_quota|credit_balance_exhausted|(?:organization|project|api_key)_(?:spend|usage)_limit_exceeded|quota (?:exceeded|exhausted)|exceeded your (current )?quota|out of budget|billing_hard_limit_reached|insufficient (balance|credit)|余额不足|额度(?:已)?(?:用尽|耗尽|不足)/i],
  ['rate_limit', /status_code["':=\s]+1002\b|(?<![0-9])429(?![0-9])|rate.?limit|too many requests|throttl|限流|请求过于频繁/i],
  ['overloaded', /(?<![0-9])(529|503|502|504|500)(?![0-9])|overloaded|server_busy|at capacity|high demand|temporarily unavailable|service unavailable|internal server error|过载|繁忙/i],
  ['network', /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|socket hang up|network|connection (reset|closed|refused|error)|stream (disconnected|ended|was interrupted)|timed? ?out/i],
  ['invalid_request', /(?<![0-9])(400|404|422)(?![0-9])|invalid request|bad request|invalid_request_error|model not found|does not exist/i],
];

/** Narrow Magpie upstream rejection. Never relay arbitrary 400s (for example malformed tool payloads). */
export function missingUpstream(message: string): boolean {
  return /^magpie API error \(400\):/i.test(message) &&
    /\bmodel id\s*:\s*[^,\r\n]{1,200},\s*has no provider supported\b/i.test(message);
}

export function classifyModelError(message: string | null | undefined): ModelErrorKind {
  const text = String(message ?? '');
  for (const [kind, pattern] of rules) if (pattern.test(text)) return kind;
  return 'unknown';
}

export const errorKindLabel: Record<ModelErrorKind, string> = {
  rate_limit: '限流', quota: '额度用尽', overloaded: '服务过载', network: '网络错误', auth: '鉴权失败',
  context_length: '上下文超长', invalid_request: '请求无效', unknown: '未知错误',
};

/** Kinds worth waiting out on the same model. */
export function isWaitable(kind: ModelErrorKind): boolean { return kind === 'rate_limit' || kind === 'overloaded'; }

/** Retry-After hint inside an error text ("retry-after: 12", "retry after 30s", "try again in 2m"), in ms. */
export function retryAfterMs(message: string | null | undefined, now = Date.now()): number | null {
  const text = String(message ?? '');
  const date = /retry-after["':=\s]+([a-z]{3}, \d{2} [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT)\b/i.exec(text);
  if (date) {
    const time = Date.parse(date[1]);
    if (Number.isFinite(time)) return Math.max(0, time-now);
  }
  const match = /retry[- _]?after(?:[- _]?ms)?["':=\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|m|min|minutes?)?/i.exec(text)
    ?? /(?:try again|retry) in\s+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?|m|min|minutes?)?/i.exec(text);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isFinite(value) || value < 0) return null;
  const unit = (match[2] ?? (/retry[- _]?after[- _]?ms/i.test(match[0]) ? 'ms' : 's')).toLowerCase();
  const ms = unit === 'ms' ? value : unit.startsWith('m') ? value * 60_000 : value * 1000;
  // Below timer resolution, use the nominal backoff. A fractional hint must never buy another attempt.
  return ms<1?0:Math.ceil(ms);
}

/** Exponential backoff: base, 2×base, 4×base … capped at `max`. */
export function backoffMs(attempt: number, baseMs: number, maxMs = 5 * 60_000): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}
