export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
  /**
   * Opaque provider signature that must be echoed back on the next request.
   * Gemini uses this for thought signatures on function calls.
   */
  signature?: string;
}

export interface ToolResultBlock {
  type: "tool_result";
  toolUseId: string;
  content: string;
  isError?: boolean;
  /** Tool name, used by providers that require it for result correlation. */
  name?: string;
}

export type ContentBlock = TextBlock | ToolUseBlock | ToolResultBlock;

export type MessageRole = "user" | "assistant";

export interface Message {
  role: MessageRole;
  content: ContentBlock[];
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
}

export type FinishReason = "stop" | "tool_calls" | "length" | "error";

export interface JsonSchema {
  type?: string;
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  [key: string]: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
}

export type StreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "tool_call_start"; id: string; name: string }
  | { type: "tool_call_delta"; id: string; argsDelta: string }
  | { type: "tool_call_end"; id: string; args: string; signature?: string }
  | { type: "usage"; usage: Usage }
  | { type: "finish"; reason: FinishReason };

export function getTextFromBlocks(blocks: readonly ContentBlock[]): string {
  return blocks
    .filter((block): block is TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export function getTextContent(message: Message): string {
  return getTextFromBlocks(message.content);
}
