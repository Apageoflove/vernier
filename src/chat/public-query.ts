import {redact} from '../security/policy.ts';

// Run the same checks before granting permission and again at the network boundary.
export function safePublicQuery(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 180 || redact(value) !== value) return false;
  if (/[\u0000-\u001f\u007f]|(?:https?:\/\/|file:|[a-z]:[\\/]|\\\\|@|\b(?:bearer|api[_ -]?key|password|access[_ -]?token|private[_ -]?key)\b)/i.test(value)) return false;
  if (/\b(?:BSA[A-Za-z0-9_-]{16,}|sk-[a-z0-9_-]{14,}|gh[pousr]_[a-z0-9_]{15,}|localhost|[\w.-]+\.(?:internal|local|corp)\b|10\.\d+\.|192\.168\.|127\.0\.|172\.(?:1[6-9]|2\d|3[01])\.)/i.test(value)) return false;
  return !/(?:^|[\s"'(])(?:~?\/|\.{1,2}\/)|(?:^|\s)(?:cookie|secret|token|auth(?:orization)?)\s*[:=]/iu.test(value);
}
