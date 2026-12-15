import { randomUUID } from "node:crypto";
import { abortError, ProviderError } from "../errors.js";
import type { JsonSchema, Message, StreamEvent, ToolDefinition, Usage } from "../types.js";
import { fetchJson, type JsonHttpRequest, postSse, type SseHttpRequest } from "./http.js";
import { getModelInfo } from "./models.js";
import type { CompletionOptions, FetchLike, ModelInfo, Provider } from "./types.js";

const DEFAULT_BASE_URL = "https://api.groq.com/openai/v1";
const DEFAULT_MAX_OUTPUT_TOKENS = 8_192;
const DEFAULT_CONTEXT_WINDOW = 131_072;

export interface GroqProviderOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  /** Injectable ID generator for deterministic tests. */
  idFactory?: () => string;
}

interface GroqFunctionCall {
  name?: string;
  arguments?: string;
}

interface GroqToolCall {
  index?: number;
  id?: string;
  type?: string;
  function?: GroqFunctionCall;
}

interface GroqDelta {
  role?: string;
  content?: string | null;
  tool_calls?: GroqToolCall[];
}

interface GroqChoice {
  index?: number;
  delta?: GroqDelta;
  finish_reason?: string | null;
}

interface GroqUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
}

interface GroqChunk {
  choices?: GroqChoice[];
  usage?: GroqUsage;
  error?: { message?: string; type?: string; code?: string | number };
}

export interface GroqMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface GroqRequestBody {
  model: string;
  messages: GroqMessage[];
  stream: true;
  stream_options: { include_usage: true };
  tools?: Array<{
    type: "function";
    function: { name: string; description: string; parameters: Record<string, unknown> };
  }>;
  max_tokens?: number;
  temperature?: number;
}

interface GroqModel {
  id?: string;
  active?: boolean;
  context_window?: number;
}

interface GroqModelsResponse {
  data?: GroqModel[];
}

interface PendingToolCall {
  id: string;
  name: string;
  args: string;
  started: boolean;
}

export class GroqProvider implements Provider {
  readonly id = "groq" as const;
  readonly label = "Groq";

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly idFactory: () => string;

  constructor(options: GroqProviderOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new ProviderError("A Groq API key is required", {
        provider: "Groq",
        code: "missing_api_key",
      });
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl;
    this.idFactory = options.idFactory ?? (() => `call_${randomUUID()}`);
  }

  async *stream(options: CompletionOptions): AsyncGenerator<StreamEvent, void, void> {
    if (options.signal?.aborted) throw abortError();

    const modelInfo = getModelInfo(options.model);
    const body = toGroqRequest(options, modelInfo);
    const request: SseHttpRequest = {
      url: `${this.baseUrl}/chat/completions`,
      headers: { authorization: `Bearer ${this.apiKey}` },
      body,
      provider: this.label,
    };
    if (options.signal) request.signal = options.signal;
    if (this.fetchImpl) request.fetchImpl = this.fetchImpl;

    const pending = new Map<number, PendingToolCall>();
    const order: number[] = [];
    let sawContent = false;
    let toolCallCount = 0;
    let finishReason: string | undefined;
    let usage: Usage | undefined;

    for await (const message of postSse(request)) {
      if (message.data.trim() === "[DONE]") break;

      const chunk = parseChunk(message.data);
      if (chunk.error) {
        const type = chunk.error.type ?? "";
        const code = chunk.error.code;
        throw new ProviderError(
          `Groq stream error${type.length > 0 ? ` (${type})` : ""}: ${
            chunk.error.message ?? "unknown error"
          }`,
          {
            provider: this.label,
            code: "stream_error",
            retryable:
              type === "rate_limit_exceeded" ||
              type === "server_error" ||
              code === 429 ||
              code === "429",
          },
        );
      }

      if (chunk.usage) usage = normalizeUsage(chunk.usage);

      const choice = chunk.choices?.[0];
      if (choice === undefined) continue;

      const delta = choice.delta;
      if (typeof delta?.content === "string" && delta.content.length > 0) {
        sawContent = true;
        yield { type: "text_delta", text: delta.content };
      }

      for (const call of delta?.tool_calls ?? []) {
        const index = typeof call.index === "number" ? call.index : 0;
        let entry = pending.get(index);
        if (entry === undefined) {
          entry = { id: "", name: "", args: "", started: false };
          pending.set(index, entry);
          order.push(index);
        }

        if (typeof call.id === "string" && call.id.length > 0 && entry.id.length === 0) {
          entry.id = call.id;
        }
        if (
          typeof call.function?.name === "string" &&
          call.function.name.length > 0 &&
          entry.name.length === 0
        ) {
          entry.name = call.function.name;
        }
        if (typeof call.function?.arguments === "string") {
          entry.args += call.function.arguments;
        }

        if (!entry.started && entry.name.length > 0) {
          toolCallCount += 1;
          sawContent = true;
          if (entry.id.length === 0) entry.id = this.idFactory();
          entry.started = true;
          yield { type: "tool_call_start", id: entry.id, name: entry.name };
          if (entry.args.length > 0) {
            yield { type: "tool_call_delta", id: entry.id, argsDelta: entry.args };
          }
          continue;
        }

        if (
          entry.started &&
          typeof call.function?.arguments === "string" &&
          call.function.arguments.length > 0
        ) {
          yield { type: "tool_call_delta", id: entry.id, argsDelta: call.function.arguments };
        }
      }

      if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
        finishReason = choice.finish_reason;
      }
    }

    for (const index of order) {
      const call = pending.get(index);
      if (call === undefined || !call.started) continue;
      pending.delete(index);
      yield {
        type: "tool_call_end",
        id: call.id,
        args: call.args.length > 0 ? call.args : "{}",
      };
    }

    if (usage !== undefined) yield { type: "usage", usage };

    if (toolCallCount > 0) {
      yield { type: "finish", reason: "tool_calls" };
      return;
    }

    if (finishReason === "length") {
      yield { type: "finish", reason: "length" };
      return;
    }

    if (finishReason === "content_filter") {
      throw new ProviderError("Groq filtered the response for policy reasons", {
        provider: this.label,
        code: "content_filter",
      });
    }

    if (!sawContent) {
      throw new ProviderError("Groq returned an empty response", {
        provider: this.label,
        code: "empty_response",
      });
    }

    yield { type: "finish", reason: "stop" };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const request: JsonHttpRequest = {
      url: `${this.baseUrl}/models`,
      headers: { authorization: `Bearer ${this.apiKey}` },
      provider: this.label,
    };
    if (signal) request.signal = signal;
    if (this.fetchImpl) request.fetchImpl = this.fetchImpl;

    const response = await fetchJson<GroqModelsResponse>(request);
    const models: ModelInfo[] = [];
    for (const model of response.data ?? []) {
      if (typeof model.id !== "string" || model.id.length === 0) continue;
      if (model.active === false) continue;
      const info = getModelInfo(model.id);
      models.push({
        id: model.id,
        provider: "groq",
        name: info?.name ?? model.id,
        contextWindow:
          positive(model.context_window) ?? info?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        maxOutputTokens: info?.maxOutputTokens ?? 32_768,
        supportsTools: true,
        supportsSampling: true,
      });
    }
    return models.sort((a, b) => a.id.localeCompare(b.id));
  }
}

export function toGroqRequest(
  options: CompletionOptions,
  modelInfo: ModelInfo | undefined,
): GroqRequestBody {
  const body: GroqRequestBody = {
    model: options.model,
    messages: toGroqMessages(options.messages, options.system),
    stream: true,
    stream_options: { include_usage: true },
  };

  if (options.tools && options.tools.length > 0) {
    body.tools = options.tools.map(toGroqTool);
  }

  if (options.maxTokens !== undefined) {
    body.max_tokens = resolveMaxTokens(options.maxTokens, modelInfo);
  }

  if (options.temperature !== undefined) {
    if (
      !Number.isFinite(options.temperature) ||
      options.temperature < 0 ||
      options.temperature > 2
    ) {
      throw new ProviderError("temperature must be between 0 and 2", {
        provider: "Groq",
        code: "invalid_temperature",
      });
    }
    body.temperature = options.temperature;
  }

  return body;
}

export function toGroqMessages(
  messages: readonly Message[],
  system: string | undefined,
): GroqMessage[] {
  const converted: GroqMessage[] = [];
  if (system !== undefined && system.trim().length > 0) {
    converted.push({ role: "system", content: system });
  }

  for (const message of messages) {
    if (message.role === "assistant") {
      const text = textOf(message);
      const toolCalls: NonNullable<GroqMessage["tool_calls"]> = [];
      for (const block of message.content) {
        if (block.type !== "tool_use") continue;
        toolCalls.push({
          id: block.id,
          type: "function",
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        });
      }

      if (text.length === 0 && toolCalls.length === 0) continue;
      const assistant: GroqMessage = {
        role: "assistant",
        content: text.length > 0 ? text : null,
      };
      if (toolCalls.length > 0) assistant.tool_calls = toolCalls;
      converted.push(assistant);
      continue;
    }

    // Tool results are separate `tool` messages in the OpenAI format. Any text
    // in the same internal message follows them as an ordinary user message.
    let hasToolResults = false;
    for (const block of message.content) {
      if (block.type !== "tool_result") continue;
      hasToolResults = true;
      converted.push({
        role: "tool",
        tool_call_id: block.toolUseId,
        content: block.content,
      });
    }

    const text = textOf(message);
    if (text.length > 0) {
      converted.push({ role: "user", content: text });
    } else if (!hasToolResults) {
    }
  }

  return converted;
}

export function normalizeGroqSchema(schema: JsonSchema): Record<string, unknown> {
  const result: Record<string, unknown> = { ...schema };

  if (isRecord(schema.properties)) {
    const properties: Record<string, unknown> = {};
    for (const [name, child] of Object.entries(schema.properties)) {
      if (isRecord(child)) properties[name] = normalizeGroqSchema(child as JsonSchema);
    }
    result.properties = properties;
  }
  if (isRecord(schema.items)) {
    result.items = normalizeGroqSchema(schema.items as JsonSchema);
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    const value = schema[key];
    if (Array.isArray(value)) {
      result[key] = value.filter(isRecord).map((child) => normalizeGroqSchema(child as JsonSchema));
    }
  }

  if (result.type === undefined && result.properties !== undefined) {
    result.type = "object";
  }
  if (result.type === "object" && result.properties === undefined) {
    result.properties = {};
  }

  return result;
}

function toGroqTool(tool: ToolDefinition): {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
} {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: normalizeGroqSchema(tool.inputSchema),
    },
  };
}

function textOf(message: Message): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function resolveMaxTokens(requested: number, modelInfo: ModelInfo | undefined): number {
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new ProviderError("maxTokens must be a positive finite number", {
      provider: "Groq",
      code: "invalid_max_tokens",
    });
  }
  const modelLimit = modelInfo?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  return Math.min(Math.floor(requested), modelLimit);
}

function parseChunk(data: string): GroqChunk {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new ProviderError(`Groq returned invalid JSON: ${data.slice(0, 200)}`, {
      provider: "Groq",
      code: "invalid_json",
    });
  }
  if (!isRecord(parsed)) {
    throw new ProviderError("Groq returned a non-object response", {
      provider: "Groq",
      code: "invalid_response",
    });
  }
  return parsed as GroqChunk;
}

function normalizeUsage(raw: GroqUsage): Usage {
  const inputTokens = asNumber(raw.prompt_tokens);
  const outputTokens = asNumber(raw.completion_tokens);
  const usage: Usage = { inputTokens, outputTokens };
  if (typeof raw.total_tokens === "number") usage.totalTokens = raw.total_tokens;
  const cached = positive(raw.prompt_tokens_details?.cached_tokens);
  if (cached !== undefined) usage.cachedInputTokens = cached;
  return usage;
}

function positive(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function asNumber(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
