/** Assistant mode settings: defaults and validation of untrusted patches. Kept free of heavy imports so store.ts can use it. */
import { isPlatformAbsolute, pathKey } from "../platform.ts";
import type { AssistantSettings, ChatSettings } from "./types.ts";

export function defaultAssistantSettings(): AssistantSettings {
  return { codingAccess: "summary", excludedProjects: [], digest: { enabled: false, time: "09:00", timeZone: "Asia/Shanghai", deliverToBot: false } };
}

/** Stored assistant settings with defaults for anything missing. */
export function assistantSettings(settings: Pick<ChatSettings, "assistant">): AssistantSettings {
  const base = defaultAssistantSettings();
  const stored = settings.assistant;
  if (!stored) return base;
  return { ...base, ...stored, excludedProjects: [...(stored.excludedProjects ?? [])], digest: { ...base.digest, ...(stored.digest ?? {}) } };
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function validZone(zone: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone: zone }); return true; } catch { return false; }
}

/** Merge an untrusted patch into assistant settings, dropping invalid fields. */
export function patchAssistantSettings(base: AssistantSettings | undefined, patch: unknown): AssistantSettings {
  const next = assistantSettings({ assistant: base });
  if (!isRecord(patch)) return next;
  if (patch.mainModelId === null) next.mainModelId = null;
  else if (typeof patch.mainModelId === 'string' && patch.mainModelId.trim() && patch.mainModelId.length <= 300 && !/[\x00-\x1f]/.test(patch.mainModelId))
    next.mainModelId = patch.mainModelId.trim();
  if (patch.codingAccess === "off" || patch.codingAccess === "summary" || patch.codingAccess === "full") next.codingAccess = patch.codingAccess;
  if (Array.isArray(patch.excludedProjects)) {
    const seen = new Set<string>();
    next.excludedProjects = patch.excludedProjects.filter((p): p is string => typeof p === "string" && isPlatformAbsolute(p.trim()))
      .map((p) => p.trim()).filter((p) => { const k = pathKey(p); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 200);
  }
  if (isRecord(patch.digest)) {
    const d = patch.digest;
    if (typeof d.enabled === "boolean") next.digest.enabled = d.enabled;
    if (typeof d.deliverToBot === "boolean") next.digest.deliverToBot = d.deliverToBot;
    if (typeof d.time === "string" && /^([01]?\d|2[0-3]):[0-5]\d$/.test(d.time.trim())) next.digest.time = d.time.trim().padStart(5, "0");
    if (typeof d.timeZone === "string" && validZone(d.timeZone)) next.digest.timeZone = d.timeZone;
  }
  return next;
}
