import { abortError, ProviderError } from "../errors.js";
import type { JsonSchema, Message, StreamEvent, ToolDefinition, Usage } from "../types.js";
import { fetchJson, type JsonHttpRequest, postSse, type SseHttpRequest } from "./http.js";
import { getModelInfo } from "./models.js";
import type { CompletionOptions, FetchLike, ModelInfo, Provider } from "./types.js";

const DEFAULT_BASE_URL = "https://api.anthropic.com";
const DEFAULT_API_VERSION = "2023-06-01";
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
const DEFAULT_CONTEXT_WINDOW = 200_000;

export interface AnthropicProviderOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  /** Anthropic API version header. Defaults to `2023-06-01`. */
  apiVersion?: string;
}

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

interface AnthropicContentBlock {
  type?: string;
  id?: string;
  name?: string;
  text?: string;
  input?: unknown;
}

interface AnthropicDelta {
  type?: string;
  text?: string;
  partial_json?: string;
  stop_reason?: string | null;
}

interface AnthropicChunk {
  type?: string;
  index?: number;
  message?: {
    usage?: AnthropicUsage;
    stop_reason?: string | null;
  };
  content_block?: AnthropicContentBlock;
  delta?: AnthropicDelta;
  usage?: AnthropicUsage;
  error?: { type?: string; message?: string };
}

interface AnthropicMessage {
  role: "user" | "assistant";
  content: Record<string, unknown>[];
}

export interface AnthropicRequestBody {
  model: string;
  max_tokens: number;
  messages: AnthropicMessage[];
  system?: string;
  tools?: Array<{ name: string; description: string; input_schema: Record<string, unknown> }>;
  temperature?: number;
  stream: true;
}

interface AnthropicModel {
  id?: string;
  display_name?: string;
}

interface AnthropicModelsResponse {
  data?: AnthropicModel[];
}

interface PendingToolCall {
  id: string;
  name: string;
  args: string;
  completeArgs: boolean;
}

export class AnthropicProvider implements Provider {
  readonly id = "anthropic" as const;
  readonly label = "Anthropic";

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly apiVersion: string;
  private readonly fetchImpl: FetchLike | undefined;

  constructor(options: AnthropicProviderOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new ProviderError("An Anthropic API key is required", {
        provider: "Anthropic",
        code: "missing_api_key",
      });
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.apiVersion = options.apiVersion ?? DEFAULT_API_VERSION;
    this.fetchImpl = options.fetchImpl;
  }

  async *stream(options: CompletionOptions): AsyncGenerator<StreamEvent, void, void> {
    if (options.signal?.aborted) throw abortError();

    const modelInfo = getModelInfo(options.model);
    const body = toAnthropicRequest(options, modelInfo);

    const request: SseHttpRequest = {
      url: `${this.baseUrl}/v1/messages`,
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": this.apiVersion,
      },
      body,
      provider: this.label,
    };
    if (options.signal) request.signal = options.signal;
    if (this.fetchImpl) request.fetchImpl = this.fetchImpl;

    const pending = new Map<number, PendingToolCall>();
    let sawContent = false;
    let toolCallCount = 0;
    let stopReason: string | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
    let sawUsage = false;

    for await (const message of postSse(request)) {
      if (message.data.trim() === "[DONE]") break;

      const chunk = parseChunk(message.data);
      if (chunk.type === "error") {
        const type = chunk.error?.type ?? "unknown";
        throw new ProviderError(
          `Anthropic stream error${chunk.error?.type ? ` (${chunk.error.type})` : ""}: ${
            chunk.error?.message ?? "unknown error"
          }`,
          {
            provider: this.label,
            code: "stream_error",
            retryable:
              type === "rate_limit_error" || type === "overloaded_error" || type === "api_error",
          },
        );
      }

      if (chunk.type === "message_start") {
        if (chunk.message?.usage) {
          sawUsage = true;
          applyUsage(chunk.message.usage, (usage) => {
            inputTokens = usage.input;
            outputTokens = usage.output;
            cacheReadTokens = usage.cacheRead;
            cacheCreationTokens = usage.cacheCreation;
          });
        }
        if (hasStopReason(chunk.message?.stop_reason)) stopReason = chunk.message.stop_reason;
        continue;
      }

      if (chunk.type === "content_block_start") {
        const block = chunk.content_block;
        if (block?.type === "tool_use") {
          if (typeof block.id !== "string" || block.id.length === 0) {
            throw new ProviderError("Anthropic returned a tool call without an ID", {
              provider: this.label,
              code: "malformed_tool_call",
            });
          }
          if (typeof block.name !== "string" || block.name.length === 0) {
            throw new ProviderError("Anthropic returned a tool call without a name", {
              provider: this.label,
              code: "malformed_tool_call",
            });
          }

          const index = blockIndex(chunk);
          if (!pending.has(index)) {
            toolCallCount += 1;
            sawContent = true;
            const initialInput =
              isRecord(block.input) && Object.keys(block.input).length > 0
                ? JSON.stringify(block.input)
                : undefined;
            pending.set(index, {
              id: block.id,
              name: block.name,
              args: initialInput ?? "",
              completeArgs: initialInput !== undefined,
            });
            yield { type: "tool_call_start", id: block.id, name: block.name };
          }
          continue;
        }

        if (block?.type === "text" && typeof block.text === "string" && block.text.length > 0) {
          sawContent = true;
          yield { type: "text_delta", text: block.text };
        }
        continue;
      }

      if (chunk.type === "content_block_delta") {
        const delta = chunk.delta;
        if (
          delta?.type === "text_delta" &&
          typeof delta.text === "string" &&
          delta.text.length > 0
        ) {
          sawContent = true;
          yield { type: "text_delta", text: delta.text };
          continue;
        }

        if (delta?.type === "input_json_delta" && typeof delta.partial_json === "string") {
          const call = pending.get(blockIndex(chunk));
          if (call === undefined || call.completeArgs) continue;
          call.args += delta.partial_json;
          if (delta.partial_json.length > 0) {
            yield { type: "tool_call_delta", id: call.id, argsDelta: delta.partial_json };
          }
        }
        continue;
      }

      if (chunk.type === "content_block_stop") {
        const index = blockIndex(chunk);
        const call = pending.get(index);
        if (call !== undefined) {
          pending.delete(index);
          yield {
            type: "tool_call_end",
            id: call.id,
            args: call.args.length > 0 ? call.args : "{}",
          };
        }
        continue;
      }

      if (chunk.type === "message_delta") {
        if (hasStopReason(chunk.delta?.stop_reason)) stopReason = chunk.delta.stop_reason;
        if (chunk.usage) {
          sawUsage = true;
          applyUsage(chunk.usage, (usage) => {
            outputTokens = usage.output;
          });
        }
      }
    }

    // A truncated stream can omit content_block_stop. Emit ends for started
    // calls so the loop can validate the partial arguments instead of hanging.
    for (const call of pending.values()) {
      yield {
        type: "tool_call_end",
        id: call.id,
        args: call.args.length > 0 ? call.args : "{}",
      };
    }

    if (sawUsage) {
      const totalInput = inputTokens + cacheReadTokens + cacheCreationTokens;
      const usage: Usage = {
        inputTokens: totalInput,
        outputTokens,
        totalTokens: totalInput + outputTokens,
      };
      if (cacheReadTokens > 0) usage.cachedInputTokens = cacheReadTokens;
      yield { type: "usage", usage };
    }

    if (toolCallCount > 0) {
      yield { type: "finish", reason: "tool_calls" };
      return;
    }

    if (stopReason === "max_tokens") {
      yield { type: "finish", reason: "length" };
      return;
    }

    if (stopReason === "refusal") {
      throw new ProviderError("Anthropic refused to complete the request", {
        provider: this.label,
        code: "refusal",
      });
    }

    if (!sawContent) {
      throw new ProviderError("Anthropic returned an empty response", {
        provider: this.label,
        code: "empty_response",
      });
    }

    yield { type: "finish", reason: "stop" };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const request: JsonHttpRequest = {
      url: `${this.baseUrl}/v1/models?limit=1000`,
      headers: {
        "x-api-key": this.apiKey,
        "anthropic-version": this.apiVersion,
      },
      provider: this.label,
    };
    if (signal) request.signal = signal;
    if (this.fetchImpl) request.fetchImpl = this.fetchImpl;

    const response = await fetchJson<AnthropicModelsResponse>(request);
    const models: ModelInfo[] = [];
    for (const model of response.data ?? []) {
      if (typeof model.id !== "string" || model.id.length === 0) continue;
      const info = getModelInfo(model.id);
      models.push({
        id: model.id,
        provider: "anthropic",
        name: model.display_name ?? info?.name ?? model.id,
        contextWindow: info?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        maxOutputTokens: info?.maxOutputTokens ?? 64_000,
        supportsTools: true,
        supportsSampling: true,
      });
    }
    return models.sort((a, b) => a.id.localeCompare(b.id));
  }
}

export function toAnthropicRequest(
  options: CompletionOptions,
  modelInfo: ModelInfo | undefined,
): AnthropicRequestBody {
  const body: AnthropicRequestBody = {
    model: options.model,
    max_tokens: resolveMaxTokens(options.maxTokens, modelInfo),
    messages: toAnthropicMessages(options.messages),
    stream: true,
  };

  if (options.system && options.system.trim().length > 0) {
    body.system = options.system;
  }

  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools.map(toAnthropicTool);
  }

  if (options.temperature !== undefined) {
    if (
      !Number.isFinite(options.temperature) ||
      options.temperature < 0 ||
      options.temperature > 2
    ) {
      throw new ProviderError("temperature must be between 0 and 2", {
        provider: "Anthropic",
        code: "invalid_temperature",
      });
    }
    body.temperature = options.temperature;
  }

  return body;
}

export function toAnthropicMessages(messages: readonly Message[]): AnthropicMessage[] {
  const converted: AnthropicMessage[] = [];

  for (const message of messages) {
    const content: Record<string, unknown>[] = [];

    for (const block of message.content) {
      if (block.type === "text") {
        if (block.text.length > 0) content.push({ type: "text", text: block.text });
        continue;
      }

      if (block.type === "tool_use") {
        content.push({
          type: "tool_use",
          id: block.id,
          name: block.name,
          input: toToolInput(block.input),
        });
        continue;
      }

      const result: Record<string, unknown> = {
        type: "tool_result",
        tool_use_id: block.toolUseId,
        content: block.content,
      };
      if (block.isError === true) result.is_error = true;
      content.push(result);
    }

    if (content.length === 0) continue;

    const last = converted.at(-1);
    if (last && last.role === message.role) {
      last.content.push(...content);
    } else {
      converted.push({ role: message.role, content });
    }
  }

  return converted;
}

export function sanitizeAnthropicSchema(schema: JsonSchema): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;

    if (key === "properties" && isRecord(value)) {
      const properties: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(value)) {
        if (isRecord(child)) properties[name] = sanitizeAnthropicSchema(child as JsonSchema);
      }
      result.properties = properties;
      continue;
    }

    if (key === "items" && isRecord(value)) {
      result.items = sanitizeAnthropicSchema(value as JsonSchema);
      continue;
    }

    if ((key === "anyOf" || key === "oneOf" || key === "allOf") && Array.isArray(value)) {
      result[key] = value
        .filter(isRecord)
        .map((child) => sanitizeAnthropicSchema(child as JsonSchema));
      continue;
    }

    result[key] = value;
  }

  if (result.type === undefined && result.properties !== undefined) {
    result.type = "object";
  }
  if (result.type === "object" && result.properties === undefined) {
    result.properties = {};
  }

  return result;
}

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "$ref",
  "$defs",
  "definitions",
  "default",
  "const",
  "examples",
]);

function toAnthropicTool(tool: ToolDefinition): {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
} {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: sanitizeAnthropicSchema(tool.inputSchema),
  };
}

function resolveMaxTokens(requested: number | undefined, modelInfo: ModelInfo | undefined): number {
  const modelLimit = modelInfo?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (requested === undefined) return Math.min(modelLimit, DEFAULT_MAX_OUTPUT_TOKENS);
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new ProviderError("maxTokens must be a positive finite number", {
      provider: "Anthropic",
      code: "invalid_max_tokens",
    });
  }
  return Math.min(Math.floor(requested), modelLimit);
}

function toToolInput(input: unknown): Record<string, unknown> {
  if (isRecord(input)) return input;
  if (input === undefined || input === null) return {};
  return { value: input };
}

function parseChunk(data: string): AnthropicChunk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new ProviderError(`Anthropic returned invalid JSON: ${data.slice(0, 200)}`, {
      provider: "Anthropic",
      code: "invalid_json",
    });
  }
  if (!isRecord(parsed)) {
    throw new ProviderError("Anthropic returned a non-object response", {
      provider: "Anthropic",
      code: "invalid_response",
    });
  }
  return parsed as AnthropicChunk;
}

function applyUsage(
  raw: AnthropicUsage,
  assign: (usage: {
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
  }) => void,
): void {
  assign({
    input: asNumber(raw.input_tokens),
    output: asNumber(raw.output_tokens),
    cacheRead: asNumber(raw.cache_read_input_tokens),
    cacheCreation: asNumber(raw.cache_creation_input_tokens),
  });
}

function blockIndex(chunk: AnthropicChunk): number {
  return typeof chunk.index === "number" && Number.isFinite(chunk.index) ? chunk.index : 0;
}

function hasStopReason(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

function asNumber(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
