import type { PermissionManager } from "../permissions/types.js";
import type { Provider, ProviderId } from "../providers/types.js";
import type { Tool } from "../tools/types.js";
import type { FinishReason, Message, Usage } from "../types.js";

export const DEFAULT_MAX_TURNS = 20;

export interface AgentOptions {
  provider: Provider;
  model: string;
  /** Conversation history, ending with the newest user message. */
  messages: readonly Message[];
  system?: string;
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  tools?: readonly Tool[];
  /** Defaults to a read-only policy when omitted. */
  permissions?: PermissionManager;
  /** Defaults to the current working directory. */
  cwd?: string;
  /** Maximum provider turns, including tool-result follow-ups. Defaults to 20. */
  maxTurns?: number;
  /**
   * Effective context window in tokens. Compaction triggers at 75% of this.
   * Defaults to the model catalogue value; `0` or less disables compaction.
   */
  contextLimit?: number;
  /** Recent messages kept verbatim after a compaction. Defaults to 6. */
  compactionKeep?: number;
}

export type AgentStopReason = "completed" | "max_turns";

export type AgentEvent =
  | {
      type: "start";
      provider: ProviderId;
      model: string;
      tools: readonly string[];
      maxTurns: number;
    }
  | { type: "turn_start"; turn: number }
  | { type: "text_delta"; text: string }
  | { type: "usage"; usage: Usage }
  | { type: "assistant_message"; message: Message; turn: number }
  | {
      type: "compaction";
      summary: string;
      tokensBefore: number;
      tokensAfter: number;
      /** Messages replaced by the summary. */
      removedMessages: number;
      /** The new history: summary message followed by the verbatim tail. */
      messages: readonly Message[];
    }
  | { type: "tool_start"; id: string; name: string; input: unknown }
  | { type: "tool_end"; id: string; name: string; content: string; isError: boolean }
  | { type: "tool_results"; message: Message; turn: number }
  | {
      type: "done";
      /** Text from the final assistant turn. */
      text: string;
      finishReason: FinishReason;
      stopReason: AgentStopReason;
      /** Summed usage across every provider call in the run. */
      usage?: Usage;
      /** Full history, including assistant messages and tool results. */
      messages: readonly Message[];
      turns: number;
    };
