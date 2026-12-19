/** Which shared memory entries an assistant-side conversation may see once the user has excluded projects. */
import { isInsidePath } from "../platform.ts";
import { assistantSettings } from "./assistant-settings.ts";
import type { EntryMeta } from "./memory.ts";
import type { ConversationContext } from "./types.ts";

/**
 * Entry filter for the desktop assistant, its rooms and IM channels; null means every entry is visible (coding mode,
 * or no excluded projects). Entries written from a conversation in an excluded project stay out of these prompts.
 */
export function sharedMemoryFilter(ctx: Pick<ConversationContext, "conversation" | "settings" | "store">): ((meta: EntryMeta | null) => boolean) | null {
  const origin = ctx.conversation.origin ?? "user";
  if (!origin.startsWith("assistant") && !origin.startsWith("bot:")) return null;
  const excluded = assistantSettings(ctx.settings).excludedProjects;
  if (!excluded.length) return null;
  return (meta) => {
    if (!meta || (!meta.project && !meta.conversationId)) return true;
    const project = meta.project ?? ctx.store.getConversation(meta.conversationId!)?.project;
    // The source conversation is gone and no project was recorded, so it may have been an excluded one.
    if (!project) return false;
    return !excluded.some((root) => isInsidePath(root, project));
  };
}
