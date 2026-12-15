import { ProviderError } from "../errors.js";
import { AnthropicProvider } from "./anthropic.js";
import { GeminiProvider, type GeminiProviderOptions } from "./gemini.js";
import { GroqProvider } from "./groq.js";
import { MockProvider } from "./mock.js";
import { getDefaultModel, getModelInfo } from "./models.js";
import {
  type CreateProviderOptions,
  isProviderId,
  PROVIDER_IDS,
  type Provider,
  type ProviderId,
} from "./types.js";

export { AnthropicProvider } from "./anthropic.js";
export { GeminiProvider } from "./gemini.js";
export { GroqProvider } from "./groq.js";
export { createMockProvider, MockProvider } from "./mock.js";
export {
  DEFAULT_MODEL_ID,
  getContextWindow,
  getDefaultModel,
  getModelInfo,
  MODELS,
} from "./models.js";
export type {
  CompletionOptions,
  CreateProviderOptions,
  FetchLike,
  MockTurn,
  ModelInfo,
  Provider,
  ProviderId,
} from "./types.js";

function parseProviderId(value: string | undefined): ProviderId | undefined {
  if (!value || value.trim().length === 0) return undefined;
  const normalized = value.trim().toLowerCase();
  if (isProviderId(normalized)) return normalized;
  throw new ProviderError(
    `Unknown provider '${value}'. Available providers: ${PROVIDER_IDS.join(", ")}.`,
    {
      provider: "config",
      code: "unknown_provider",
    },
  );
}

function inferProviderFromModel(model: string | undefined): ProviderId | undefined {
  if (!model) return undefined;
  const info = getModelInfo(model);
  if (info) return info.provider;

  const normalized = model.trim().toLowerCase();
  if (normalized.startsWith("gemini")) return "gemini";
  if (normalized.startsWith("claude")) return "anthropic";
  if (normalized.startsWith("mock")) return "mock";
  if (
    /^(?:llama|meta-llama|mistral|mixtral|gemma|qwen|deepseek|kimi|moonshot|openai\/)/u.test(
      normalized,
    )
  ) {
    return "groq";
  }
  return undefined;
}

function apiKeyFor(provider: ProviderId, env: NodeJS.ProcessEnv): string | undefined {
  switch (provider) {
    case "gemini":
      return env.GEMINI_API_KEY ?? env.GOOGLE_API_KEY;
    case "anthropic":
      return env.ANTHROPIC_API_KEY;
    case "groq":
      return env.GROQ_API_KEY;
    case "mock":
      return undefined;
  }
}

function baseUrlFor(provider: ProviderId, env: NodeJS.ProcessEnv): string | undefined {
  switch (provider) {
    case "gemini":
      return env.CODE_AI_GEMINI_BASE_URL;
    case "anthropic":
      return env.CODE_AI_ANTHROPIC_BASE_URL;
    case "groq":
      return env.CODE_AI_GROQ_BASE_URL;
    case "mock":
      return undefined;
  }
}

function missingKeyError(provider: ProviderId): ProviderError {
  switch (provider) {
    case "gemini":
      return new ProviderError(
        "GEMINI_API_KEY (or GOOGLE_API_KEY) is not set. Set it in your environment, or use CODE_AI_PROVIDER=mock for offline use.",
        { provider: "Gemini", code: "missing_api_key" },
      );
    case "anthropic":
      return new ProviderError(
        "ANTHROPIC_API_KEY is not set. Set it in your environment, or use CODE_AI_PROVIDER=mock for offline use.",
        { provider: "Anthropic", code: "missing_api_key" },
      );
    case "groq":
      return new ProviderError(
        "GROQ_API_KEY is not set. Set it in your environment, or use CODE_AI_PROVIDER=mock for offline use.",
        { provider: "Groq", code: "missing_api_key" },
      );
    case "mock":
      return new ProviderError("The mock provider does not need an API key", {
        provider: "Mock",
        code: "missing_api_key",
      });
  }
}

/**
 * Create a provider from explicit options, then `CODE_AI_PROVIDER`, then the
 * model prefix, then the default model's provider. API keys and base URLs come
 * from the supplied environment so tests and runtimes do not depend on the
 * process-global environment.
 */
export function createProvider(options: CreateProviderOptions = {}): Provider {
  const env = options.env ?? process.env;
  const providerId =
    options.provider ??
    parseProviderId(env.CODE_AI_PROVIDER) ??
    inferProviderFromModel(options.model) ??
    getDefaultModel().provider;

  if (providerId === "mock") {
    return new MockProvider(options.mockScript ?? []);
  }

  const apiKey = options.apiKey ?? apiKeyFor(providerId, env);
  if (!apiKey || apiKey.trim().length === 0) {
    throw missingKeyError(providerId);
  }

  const baseUrl = options.baseUrl ?? baseUrlFor(providerId, env);

  if (providerId === "gemini") {
    const geminiOptions: GeminiProviderOptions = { apiKey };
    if (baseUrl) geminiOptions.baseUrl = baseUrl;
    if (options.fetch) geminiOptions.fetchImpl = options.fetch;
    return new GeminiProvider(geminiOptions);
  }

  const common = {
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(options.fetch ? { fetchImpl: options.fetch } : {}),
  };

  if (providerId === "anthropic") return new AnthropicProvider(common);
  return new GroqProvider(common);
}
