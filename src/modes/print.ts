import { runAgent } from "../agent/loop.js";
import { type AgentEvent, DEFAULT_MAX_TURNS } from "../agent/types.js";
import { CodeAiError, errorMessage, isAbortError } from "../errors.js";
import type { PermissionManager } from "../permissions/types.js";
import type { Provider } from "../providers/types.js";
import type { Tool } from "../tools/types.js";
import type { Message } from "../types.js";

export type CompactionEvent = Extract<AgentEvent, { type: "compaction" }>;

export interface PrintOptions {
  provider: Provider;
  model: string;
  prompt: string;
  /** Messages to replay before the new prompt, for session resume. */
  history?: readonly Message[];
  system?: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  tools?: readonly Tool[];
  permissions?: PermissionManager;
  cwd?: string;
  maxTurns?: number;
  /** Effective context window in tokens; compaction triggers at 75%. */
  contextLimit?: number;
  /** Recent messages kept verbatim after compaction. */
  compactionKeep?: number;
  /** Called for every message appended to the conversation, for persistence. */
  onMessage?: (message: Message) => void | Promise<void>;
  /** Called when older messages were replaced by a summary. */
  onCompaction?: (event: CompactionEvent) => void | Promise<void>;
}

export interface PrintIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/**
 * Stream one agent run to stdout. Tool activity and failures go to stderr so
 * the reply stays pipeable. Returns a process exit code:
 * 0 success, 1 unexpected failure or turn limit, 2 usage/provider failure,
 * 130 interrupted.
 */
export async function runPrint(options: PrintOptions, io: PrintIO): Promise<number> {
  let wroteText = false;
  let endsWithNewline = true;
  let maxTurnsReached = false;
  let maxTurns = DEFAULT_MAX_TURNS;

  const userMessage: Message = {
    role: "user",
    content: [{ type: "text", text: options.prompt }],
  };
  const messages: Message[] = [...(options.history ?? []), userMessage];

  try {
    if (options.onMessage !== undefined) await options.onMessage(userMessage);

    for await (const event of runAgent({
      provider: options.provider,
      model: options.model,
      messages,
      ...(options.system !== undefined ? { system: options.system } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.tools !== undefined && options.tools.length > 0 ? { tools: options.tools } : {}),
      ...(options.permissions !== undefined ? { permissions: options.permissions } : {}),
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      ...(options.maxTurns !== undefined ? { maxTurns: options.maxTurns } : {}),
      ...(options.contextLimit !== undefined ? { contextLimit: options.contextLimit } : {}),
      ...(options.compactionKeep !== undefined ? { compactionKeep: options.compactionKeep } : {}),
    })) {
      switch (event.type) {
        case "start":
          maxTurns = event.maxTurns;
          break;

        case "text_delta":
          io.stdout(event.text);
          wroteText = true;
          if (event.text.length > 0) {
            endsWithNewline = event.text.endsWith("\n");
          }
          break;

        case "tool_start": {
          const detail = summarizeInput(event.input);
          io.stderr(
            detail.length > 0 ? `[tool] ${event.name} ${detail}\n` : `[tool] ${event.name}\n`,
          );
          break;
        }

        case "tool_end":
          io.stderr(
            event.isError
              ? `[tool error] ${event.name}: ${summarizeText(event.content)}\n`
              : `[tool done] ${event.name}\n`,
          );
          break;

        case "compaction":
          io.stderr(
            `[compaction] summarized ${event.removedMessages} messages: ${event.tokensBefore} → ${event.tokensAfter} tokens\n`,
          );
          if (options.onCompaction !== undefined) await options.onCompaction(event);
          break;

        case "assistant_message":
          if (options.onMessage !== undefined) await options.onMessage(event.message);
          break;

        case "tool_results":
          if (options.onMessage !== undefined) await options.onMessage(event.message);
          break;

        case "done":
          if (event.stopReason === "max_turns") maxTurnsReached = true;
          break;

        default:
          break;
      }
    }
  } catch (error) {
    if (wroteText && !endsWithNewline) io.stdout("\n");
    if (isAbortError(error)) {
      io.stderr("code_ai: interrupted\n");
      return 130;
    }
    io.stderr(`code_ai: ${errorMessage(error)}\n`);
    return error instanceof CodeAiError ? 2 : 1;
  }

  if (wroteText && !endsWithNewline) io.stdout("\n");
  if (maxTurnsReached) {
    io.stderr(`code_ai: reached the maximum of ${maxTurns} turns.\n`);
    return 1;
  }
  return 0;
}

function summarizeInput(input: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(input) ?? "";
  } catch {
    return "";
  }
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
}

function summarizeText(text: string): string {
  const first = text.split(/\r?\n/u, 1)[0] ?? "";
  if (first.length === 0) return "(no output)";
  return first.length > 160 ? `${first.slice(0, 157)}...` : first;
}
