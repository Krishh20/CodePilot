import {
  CHARS_PER_TOKEN,
  createSummaryMessage,
  DEFAULT_COMPACTION_KEEP_MESSAGES,
  DEFAULT_SUMMARY_MAX_TOKENS,
  estimateMessagesTokens,
  findSafeSplit,
} from "../context.js";
import { isAbortError } from "../errors.js";
import type { Provider } from "../providers/types.js";
import type { Message, Usage } from "../types.js";

const MAX_TEXT_CHARS = 4_000;
const MAX_TOOL_INPUT_CHARS = 1_000;
const MAX_TOOL_RESULT_CHARS = 2_000;
const MIN_TRANSCRIPT_CHARS = 4_000;

const SUMMARY_SYSTEM_PROMPT = `You compact the conversation history of a terminal coding agent. Write a concise summary that lets another assistant continue the same task without rereading the transcript.

Keep:
- the user's goals, constraints, and preferences;
- decisions and the reasons behind them;
- files inspected or changed, with paths;
- commands run and their important results;
- errors, failures, and how they were resolved;
- what is still unfinished and the next concrete step.

Use short bullet points. Do not invent details that are not in the transcript.`;

export interface CompactionOptions {
  provider: Provider;
  model: string;
  messages: readonly Message[];
  /** Effective context window in tokens, used to bound the summarizer input. */
  contextWindow: number;
  /** Recent messages kept verbatim. Defaults to 6. */
  keepMessages?: number;
  /** Output cap for the summary. Defaults to 500. */
  summaryMaxTokens?: number;
  signal?: AbortSignal;
}

export interface CompactionResult {
  summary: string;
  /** Summary message followed by the verbatim tail. */
  messages: Message[];
  tokensBefore: number;
  tokensAfter: number;
  removedMessages: number;
  usage?: Usage;
}

/**
 * Replace older messages with a provider-generated summary. Returns undefined
 * when there is nothing safe to summarize, when the provider fails, or when the
 * result would not shrink the conversation. Cancellation is never swallowed.
 */
export async function compactHistory(
  options: CompactionOptions,
): Promise<CompactionResult | undefined> {
  const keep = options.keepMessages ?? DEFAULT_COMPACTION_KEEP_MESSAGES;
  const split = findSafeSplit(options.messages, keep);
  if (split <= 0) return undefined;

  const older = options.messages.slice(0, split);
  const tail = options.messages.slice(split);
  const transcript = buildTranscript(older, options.contextWindow);
  if (transcript.trim().length === 0) return undefined;

  const tokensBefore = estimateMessagesTokens(options.messages);

  let summary = "";
  let usage: Usage | undefined;
  try {
    for await (const event of options.provider.stream({
      model: options.model,
      system: SUMMARY_SYSTEM_PROMPT,
      messages: [{ role: "user", content: [{ type: "text", text: transcript }] }],
      maxTokens: options.summaryMaxTokens ?? DEFAULT_SUMMARY_MAX_TOKENS,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })) {
      if (event.type === "text_delta") summary += event.text;
      else if (event.type === "usage") usage = event.usage;
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    return undefined;
  }

  const trimmed = summary.trim();
  if (trimmed.length === 0) return undefined;

  const messages = [createSummaryMessage(trimmed), ...tail];
  const tokensAfter = estimateMessagesTokens(messages);
  if (tokensAfter >= tokensBefore) return undefined;

  return {
    summary: trimmed,
    messages,
    tokensBefore,
    tokensAfter,
    removedMessages: older.length,
    ...(usage !== undefined ? { usage } : {}),
  };
}

/**
 * Render the summarized portion as plain text for the summarizer call. Long
 * blocks are capped and the oldest messages are dropped first when the whole
 * transcript would not fit comfortably in the context window.
 */
export function buildTranscript(messages: readonly Message[], contextWindow: number): string {
  const maxChars = Math.max(
    MIN_TRANSCRIPT_CHARS,
    Math.floor(Math.max(1, contextWindow) * CHARS_PER_TOKEN * 0.5),
  );
  const rendered = messages.map(renderMessage);

  let start = rendered.length;
  let size = 0;
  for (let index = rendered.length - 1; index >= 0; index -= 1) {
    const piece = rendered[index] ?? "";
    if (size + piece.length > maxChars && start < rendered.length) break;
    start = index;
    size += piece.length + 2;
  }

  let selected = rendered.slice(start);
  const only = selected[0];
  if (selected.length === 1 && only !== undefined && only.length > maxChars) {
    selected = [`[start of message truncated]\n${only.slice(-maxChars)}`];
  }

  const omitted = start;
  const notice =
    omitted > 0 ? `[${omitted} earlier message${omitted === 1 ? "" : "s"} omitted]\n\n` : "";
  return `${notice}${selected.join("\n\n")}`;
}

function renderMessage(message: Message): string {
  const lines: string[] = [message.role === "user" ? "User:" : "Assistant:"];
  for (const block of message.content) {
    switch (block.type) {
      case "text":
        if (block.text.trim().length > 0) lines.push(truncate(block.text, MAX_TEXT_CHARS));
        break;
      case "tool_use":
        lines.push(
          `[tool call] ${block.name} ${truncate(safeJson(block.input), MAX_TOOL_INPUT_CHARS)}`,
        );
        break;
      case "tool_result": {
        const label = block.isError === true ? "tool error" : "tool result";
        lines.push(
          `[${label}] ${block.name ?? block.toolUseId}: ${truncate(
            block.content,
            MAX_TOOL_RESULT_CHARS,
          )}`,
        );
        break;
      }
    }
  }
  return lines.join("\n");
}

function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}
