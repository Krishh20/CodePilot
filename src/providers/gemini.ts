import { randomUUID } from "node:crypto";
import { abortError, ProviderError, type ProviderErrorOptions } from "../errors.js";
import type { JsonSchema, Message, StreamEvent, ToolDefinition, Usage } from "../types.js";
import { fetchJson, type JsonHttpRequest, postSse, type SseHttpRequest } from "./http.js";
import { getModelInfo } from "./models.js";
import type { CompletionOptions, FetchLike, ModelInfo, Provider } from "./types.js";

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";
const SAMPLING_OMITTED = /^gemini-(?:4|3\.[6-9])/;

const ERROR_FINISH_REASONS = new Set([
  "SAFETY",
  "RECITATION",
  "LANGUAGE",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "MALFORMED_FUNCTION_CALL",
  "MISSING_THOUGHT_SIGNATURE",
  "MALFORMED_RESPONSE",
  "UNEXPECTED_TOOL_CALL",
  "TOO_MANY_TOOL_CALLS",
  "OTHER",
]);

export interface GeminiProviderOptions {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
  /** Injectable ID generator for deterministic tests. */
  idFactory?: () => string;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    name?: string;
    args?: unknown;
    id?: string;
  };
  functionResponse?: {
    name?: string;
    response?: unknown;
    id?: string;
  };
}

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiCandidate {
  content?: {
    role?: string;
    parts?: GeminiPart[];
  };
  finishReason?: string;
  finishMessage?: string;
}

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
}

interface GeminiResponse {
  candidates?: GeminiCandidate[];
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
  };
  usageMetadata?: GeminiUsageMetadata;
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
}

interface GeminiModel {
  name?: string;
  displayName?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
}

interface GeminiModelsResponse {
  models?: GeminiModel[];
}

interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface GeminiRequestBody {
  contents: GeminiContent[];
  systemInstruction?: { parts: GeminiPart[] };
  tools?: { functionDeclarations: GeminiFunctionDeclaration[] }[];
  generationConfig?: Record<string, unknown>;
}

export class GeminiProvider implements Provider {
  readonly id = "gemini" as const;
  readonly label = "Gemini";

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly idFactory: () => string;

  constructor(options: GeminiProviderOptions) {
    if (options.apiKey.trim().length === 0) {
      throw new ProviderError("A Gemini API key is required", {
        provider: "Gemini",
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
    const body = toGeminiRequest(options, modelInfo);

    const request: SseHttpRequest = {
      url: `${this.baseUrl}/models/${encodeURIComponent(options.model)}:streamGenerateContent?alt=sse`,
      headers: { "x-goog-api-key": this.apiKey },
      body,
      provider: this.label,
    };
    if (options.signal) request.signal = options.signal;
    if (this.fetchImpl) request.fetchImpl = this.fetchImpl;

    let sawContent = false;
    let toolCallCount = 0;
    let finishReason: string | undefined;
    let finishMessage: string | undefined;
    let pendingSignature: string | undefined;
    const seenCallIds = new Set<string>();

    for await (const message of postSse(request)) {
      if (message.data.trim() === "[DONE]") break;

      const chunk = parseChunk(message.data);
      if (chunk.error) {
        const errorOptions: ProviderErrorOptions = {
          provider: this.label,
          code: "stream_error",
          retryable: chunk.error.code === 429 || (chunk.error.code ?? 0) >= 500,
        };
        if (typeof chunk.error.code === "number") errorOptions.status = chunk.error.code;
        throw new ProviderError(
          `Gemini stream error${typeof chunk.error.code === "number" ? ` (${chunk.error.code})` : ""}: ${
            chunk.error.message ?? "unknown error"
          }`,
          errorOptions,
        );
      }

      if (chunk.promptFeedback?.blockReason) {
        const detail = chunk.promptFeedback.blockReasonMessage
          ? `: ${chunk.promptFeedback.blockReasonMessage}`
          : "";
        throw new ProviderError(
          `Gemini blocked the prompt (${chunk.promptFeedback.blockReason})${detail}`,
          {
            provider: this.label,
            code: "prompt_blocked",
          },
        );
      }

      const candidate = chunk.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        if (typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0) {
          pendingSignature = part.thoughtSignature;
        }

        if (part.thought !== true && typeof part.text === "string" && part.text.length > 0) {
          sawContent = true;
          yield { type: "text_delta", text: part.text };
        }

        if (part.functionCall) {
          const call = part.functionCall;
          if (typeof call.name !== "string" || call.name.length === 0) {
            throw new ProviderError("Gemini returned a function call without a name", {
              provider: this.label,
              code: "malformed_tool_call",
            });
          }

          const id = typeof call.id === "string" && call.id.length > 0 ? call.id : this.idFactory();
          if (seenCallIds.has(id)) continue;
          seenCallIds.add(id);

          sawContent = true;
          toolCallCount += 1;
          const args = JSON.stringify(isRecord(call.args) ? call.args : {});

          yield { type: "tool_call_start", id, name: call.name };
          if (args !== "{}") yield { type: "tool_call_delta", id, argsDelta: args };

          const end: Extract<StreamEvent, { type: "tool_call_end" }> = {
            type: "tool_call_end",
            id,
            args,
          };
          const signature = pendingSignature ?? part.thoughtSignature;
          if (signature !== undefined) end.signature = signature;
          pendingSignature = undefined;
          yield end;
        }
      }

      if (typeof candidate?.finishReason === "string" && candidate.finishReason.length > 0) {
        finishReason = candidate.finishReason;
        if (typeof candidate.finishMessage === "string" && candidate.finishMessage.length > 0) {
          finishMessage = candidate.finishMessage;
        }
      }

      if (chunk.usageMetadata) {
        yield { type: "usage", usage: normalizeUsage(chunk.usageMetadata) };
      }
    }

    if (finishReason && ERROR_FINISH_REASONS.has(finishReason)) {
      throw new ProviderError(
        `Gemini stopped with ${finishReason}${finishMessage ? `: ${finishMessage}` : ""}`,
        {
          provider: this.label,
          code: "finish_error",
        },
      );
    }

    if (toolCallCount > 0) {
      yield { type: "finish", reason: "tool_calls" };
      return;
    }

    if (finishReason === "MAX_TOKENS") {
      yield { type: "finish", reason: "length" };
      return;
    }

    if (!sawContent) {
      throw new ProviderError("Gemini returned an empty response", {
        provider: this.label,
        code: "empty_response",
      });
    }

    yield { type: "finish", reason: "stop" };
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    const request: JsonHttpRequest = {
      url: `${this.baseUrl}/models?pageSize=1000`,
      headers: { "x-goog-api-key": this.apiKey },
      provider: this.label,
    };
    if (signal) request.signal = signal;
    if (this.fetchImpl) request.fetchImpl = this.fetchImpl;

    const response = await fetchJson<GeminiModelsResponse>(request);
    const models: ModelInfo[] = [];
    for (const model of response.models ?? []) {
      if (!model.name || !model.supportedGenerationMethods?.includes("generateContent")) continue;
      const id = model.name.replace(/^models\//, "");
      models.push({
        id,
        provider: "gemini",
        name: model.displayName ?? id,
        contextWindow: model.inputTokenLimit ?? 1_000_000,
        maxOutputTokens: model.outputTokenLimit ?? 65_536,
        supportsTools: true,
        supportsSampling: !SAMPLING_OMITTED.test(id),
      });
    }
    return models.sort((a, b) => a.id.localeCompare(b.id));
  }
}

export function toGeminiRequest(
  options: CompletionOptions,
  modelInfo: ModelInfo | undefined,
): GeminiRequestBody {
  const body: GeminiRequestBody = {
    contents: toGeminiContents(options.messages),
  };

  if (options.system && options.system.trim().length > 0) {
    body.systemInstruction = { parts: [{ text: options.system }] };
  }

  if (options.tools && options.tools.length > 0) {
    body.tools = [{ functionDeclarations: options.tools.map(toFunctionDeclaration) }];
  }

  const generationConfig: Record<string, unknown> = {};
  if (options.maxTokens !== undefined) {
    if (!Number.isFinite(options.maxTokens) || options.maxTokens <= 0) {
      throw new ProviderError("maxTokens must be a positive finite number", {
        provider: "Gemini",
        code: "invalid_max_tokens",
      });
    }
    const limit = modelInfo?.maxOutputTokens ?? options.maxTokens;
    generationConfig.maxOutputTokens = Math.min(Math.floor(options.maxTokens), limit);
  }

  if (options.temperature !== undefined) {
    if (
      !Number.isFinite(options.temperature) ||
      options.temperature < 0 ||
      options.temperature > 2
    ) {
      throw new ProviderError("temperature must be between 0 and 2", {
        provider: "Gemini",
        code: "invalid_temperature",
      });
    }
    const supportsSampling = modelInfo?.supportsSampling ?? !SAMPLING_OMITTED.test(options.model);
    if (supportsSampling) generationConfig.temperature = options.temperature;
  }

  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  return body;
}

export function toGeminiContents(messages: readonly Message[]): GeminiContent[] {
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_use") toolNames.set(block.id, block.name);
    }
  }

  const contents: GeminiContent[] = [];

  for (const message of messages) {
    const parts: GeminiPart[] = [];

    for (const block of message.content) {
      if (block.type === "text") {
        if (block.text.length > 0) parts.push({ text: block.text });
        continue;
      }

      if (block.type === "tool_use") {
        const functionCall: NonNullable<GeminiPart["functionCall"]> = {
          name: block.name,
          args: toToolArgs(block.input),
        };
        if (block.id.length > 0) functionCall.id = block.id;
        const part: GeminiPart = { functionCall };
        if (block.signature) part.thoughtSignature = block.signature;
        parts.push(part);
        continue;
      }

      const name =
        block.name && block.name.length > 0 ? block.name : toolNames.get(block.toolUseId);
      if (!name) {
        throw new ProviderError(
          `Cannot convert tool result '${block.toolUseId}': no matching tool name was found`,
          { provider: "Gemini", code: "invalid_history" },
        );
      }

      const functionResponse: NonNullable<GeminiPart["functionResponse"]> = {
        name,
        response: block.isError ? { error: block.content } : { result: block.content },
      };
      if (block.toolUseId.length > 0) functionResponse.id = block.toolUseId;
      parts.push({ functionResponse });
    }

    if (parts.length === 0) continue;

    const role: GeminiContent["role"] = message.role === "assistant" ? "model" : "user";
    const last = contents.at(-1);
    if (last && last.role === role) {
      last.parts.push(...parts);
    } else {
      contents.push({ role, parts });
    }
  }

  return contents;
}

export function sanitizeSchema(schema: JsonSchema): Record<string, unknown> {
  const result: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(schema)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(key)) continue;

    if (key === "properties" && isRecord(value)) {
      const properties: Record<string, unknown> = {};
      for (const [name, child] of Object.entries(value)) {
        if (isRecord(child)) properties[name] = sanitizeSchema(child as JsonSchema);
      }
      result.properties = properties;
      continue;
    }

    if (key === "items" && isRecord(value)) {
      result.items = sanitizeSchema(value as JsonSchema);
      continue;
    }

    if ((key === "anyOf" || key === "oneOf" || key === "allOf") && Array.isArray(value)) {
      result[key] = value.filter(isRecord).map((child) => sanitizeSchema(child as JsonSchema));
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
  "additionalProperties",
  "default",
  "const",
  "examples",
]);

function toFunctionDeclaration(tool: ToolDefinition): GeminiFunctionDeclaration {
  return {
    name: tool.name,
    description: tool.description,
    parameters: sanitizeSchema(tool.inputSchema),
  };
}

function toToolArgs(input: unknown): Record<string, unknown> {
  if (isRecord(input)) return input;
  if (input === undefined || input === null) return {};
  return { value: input };
}

function parseChunk(data: string): GeminiResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new ProviderError(`Gemini returned invalid JSON: ${data.slice(0, 200)}`, {
      provider: "Gemini",
      code: "invalid_json",
    });
  }
  if (!isRecord(parsed)) {
    throw new ProviderError("Gemini returned a non-object response", {
      provider: "Gemini",
      code: "invalid_response",
    });
  }
  return parsed as GeminiResponse;
}

function normalizeUsage(raw: GeminiUsageMetadata): Usage {
  const inputTokens = asNumber(raw.promptTokenCount);
  const reasoningTokens = asNumber(raw.thoughtsTokenCount);
  const outputTokens = asNumber(raw.candidatesTokenCount) + reasoningTokens;

  const usage: Usage = { inputTokens, outputTokens };
  if (typeof raw.totalTokenCount === "number") usage.totalTokens = raw.totalTokenCount;
  if (reasoningTokens > 0) usage.reasoningTokens = reasoningTokens;
  if (asNumber(raw.cachedContentTokenCount) > 0) {
    usage.cachedInputTokens = asNumber(raw.cachedContentTokenCount);
  }
  return usage;
}

function asNumber(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
