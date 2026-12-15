import type { ContentBlock, Message } from "../types.js";

/**
 * Repair a replayed history so a partially written session still produces a
 * provider-valid conversation:
 * - orphaned tool results are dropped,
 * - tool uses with no result are removed (their text is kept),
 * - blocks in the wrong role are removed.
 */
export function sanitizeMessages(messages: readonly Message[]): Message[] {
  const cleaned: Message[] = [];
  const pending = new Set<string>();

  for (const message of messages) {
    if (message.role === "assistant") {
      const content: ContentBlock[] = [];
      for (const block of message.content) {
        if (block.type === "tool_result") continue;
        content.push(block);
        if (block.type === "tool_use") pending.add(block.id);
      }
      if (content.length > 0) cleaned.push({ role: "assistant", content });
      continue;
    }

    const content: ContentBlock[] = [];
    for (const block of message.content) {
      if (block.type === "tool_use") continue;
      if (block.type === "tool_result") {
        if (!pending.delete(block.toolUseId)) continue;
      }
      content.push(block);
    }
    if (content.length > 0) cleaned.push({ role: "user", content });
  }

  // A run interrupted between an assistant tool call and its result leaves a
  // dangling tool_use. Remove it so the next provider request is valid.
  if (pending.size > 0) {
    for (let index = cleaned.length - 1; index >= 0 && pending.size > 0; index -= 1) {
      const message = cleaned[index];
      if (message === undefined || message.role !== "assistant") continue;

      const content: ContentBlock[] = [];
      for (const block of message.content) {
        if (block.type === "tool_use" && pending.has(block.id)) {
          pending.delete(block.id);
          continue;
        }
        content.push(block);
      }

      if (content.length === 0) cleaned.splice(index, 1);
      else cleaned[index] = { role: "assistant", content };
    }
  }

  return cleaned;
}
