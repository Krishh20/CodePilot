import type { ModelInfo, ProviderId } from "./types.js";

export const DEFAULT_MODEL_ID = "gemini-4-hydrogen";

/** Fallback context window for models missing from the catalogue. */
export const DEFAULT_CONTEXT_WINDOW = 128_000;

/**
 * Static model catalogue used for defaults, context limits, and `--list-models`.
 * Gemini 4 and 3.6+ models ignore sampling parameters, hence `supportsSampling`.
 */
export const MODELS: readonly ModelInfo[] = [
  {
    id: "gemini-4-carbon",
    provider: "gemini",
    name: "Gemini 4 Carbon",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsSampling: false,
  },
  {
    id: "gemini-4-neon",
    provider: "gemini",
    name: "Gemini 4 Neon",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsSampling: false,
  },
  {
    id: DEFAULT_MODEL_ID,
    provider: "gemini",
    name: "Gemini 4 Hydrogen",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsSampling: false,
    default: true,
  },
  {
    id: "gemini-3.8-flash",
    provider: "gemini",
    name: "Gemini 3.8 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsSampling: false,
  },
  {
    id: "gemini-3.6-flash",
    provider: "gemini",
    name: "Gemini 3.6 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsSampling: false,
  },
  {
    id: "gemini-3.5-flash-lite",
    provider: "gemini",
    name: "Gemini 3.5 Flash-Lite",
    contextWindow: 1_000_000,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsSampling: true,
  },
  {
    id: "claude-sonnet-4-5",
    provider: "anthropic",
    name: "Claude Sonnet 4.5",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsTools: true,
    supportsSampling: true,
    default: true,
  },
  {
    id: "claude-opus-4-1",
    provider: "anthropic",
    name: "Claude Opus 4.1",
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    supportsTools: true,
    supportsSampling: true,
  },
  {
    id: "claude-haiku-4-5",
    provider: "anthropic",
    name: "Claude Haiku 4.5",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    supportsTools: true,
    supportsSampling: true,
  },
  {
    id: "llama-3.3-70b-versatile",
    provider: "groq",
    name: "Llama 3.3 70B Versatile",
    contextWindow: 131_072,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsSampling: true,
    default: true,
  },
  {
    id: "llama-3.1-8b-instant",
    provider: "groq",
    name: "Llama 3.1 8B Instant",
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsSampling: true,
  },
  {
    id: "openai/gpt-oss-120b",
    provider: "groq",
    name: "GPT-OSS 120B",
    contextWindow: 131_072,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsSampling: true,
  },
  {
    id: "mock-echo",
    provider: "mock",
    name: "Mock Echo",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    supportsTools: true,
    supportsSampling: true,
    default: true,
  },
];

export function getModelInfo(id: string): ModelInfo | undefined {
  return MODELS.find((model) => model.id === id);
}

/** Context window for a model id, falling back to a conservative default. */
export function getContextWindow(id: string): number {
  return getModelInfo(id)?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
}

export function getDefaultModel(provider?: ProviderId): ModelInfo {
  const candidates = provider ? MODELS.filter((model) => model.provider === provider) : MODELS;
  const model = candidates.find((candidate) => candidate.default) ?? candidates[0];
  if (!model) {
    throw new Error(`No models are configured for provider '${provider ?? "default"}'`);
  }
  return model;
}
