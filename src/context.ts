import type { ContentBlock, Message } from "./types.js";

/** Rough characters-per-token ratio used for provider-agnostic estimation. */
export const CHARS_PER_TOKEN = 3.7;

/** Fixed per-message framing cost included in estimates. */
export const MESSAGE_OVERHEAD_TOKENS = 4;

/** Compact once the conversation reaches this share of the context window. */
export const COMPACTION_THRESHOLD_RATIO = 0.75;

/** Number of recent messages kept verbatim by default. */
export const DEFAULT_COMPACTION_KEEP_MESSAGES = 6;

/** Maximum output tokens requested from the summarizer. */
export const DEFAULT_SUMMARY_MAX_TOKENS = 500;

/**
 * Canonical prefix for the summary message. The session loader uses the same
 * helper, so a resumed conversation matches the compacted in-memory history.
 */
export const SUMMARY_PREFIX = "[Previous conversation summary]";

export function createSummaryMessage(summary: string): Message {
  return {
    role: "user",
    content: [{ type: "text", text: `${SUMMARY_PREFIX}: ${summary}` }],
  };
}

export function estimateMessageTokens(message: Message): number {
  let tokens = MESSAGE_OVERHEAD_TOKENS;
  for (const block of message.content) tokens += estimateBlockTokens(block);
  return tokens;
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

/**
 * Index where the verbatim tail begins. Moves the boundary earlier when the
 * tail would otherwise start with a tool result whose tool call is summarized
 * away, which would make the next provider request invalid.
 */
export function findSafeSplit(messages: readonly Message[], keepMessages: number): number {
  const total = messages.length;
  const keep = Math.max(1, Math.floor(keepMessages));
  let split = Math.max(0, total - keep);

  while (split > 0) {
    const message = messages[split];
    if (message === undefined || !startsWithToolResult(message)) break;
    split -= 1;
  }

  return split;
}

/** True when the estimated (or reported) context has crossed the threshold. */
export function shouldCompact(
  messages: readonly Message[],
  contextLimit: number,
  lastInputTokens: number | undefined,
  keepMessages = DEFAULT_COMPACTION_KEEP_MESSAGES,
): boolean {
  if (contextLimit <= 0) return false;
  if (messages.length <= keepMessages + 1) return false;

  const estimated = estimateMessagesTokens(messages);
  const effective = Math.max(estimated, lastInputTokens ?? 0);
  return effective >= contextLimit * COMPACTION_THRESHOLD_RATIO;
}

function startsWithToolResult(message: Message): boolean {
  return message.role === "user" && message.content.some((block) => block.type === "tool_result");
}

function estimateBlockTokens(block: ContentBlock): number {
  switch (block.type) {
    case "text":
      return estimateChars(block.text);
    case "tool_use":
      return estimateChars(block.name) + estimateChars(safeJson(block.input)) + 8;
    case "tool_result":
      return estimateChars(block.content) + 8;
  }
}

function estimateChars(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / CHARS_PER_TOKEN);
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}
