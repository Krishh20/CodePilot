import type { Message, StreamEvent, ToolDefinition } from "../types.js";

export const PROVIDER_IDS = ["gemini", "anthropic", "groq", "mock"] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export function isProviderId(value: string): value is ProviderId {
  return (PROVIDER_IDS as readonly string[]).includes(value);
}

export interface ModelInfo {
  /** Provider-specific model identifier, e.g. `gemini-4-hydrogen`. */
  id: string;
  provider: ProviderId;
  /** Human-readable label for UIs. */
  name: string;
  /** Total context window in tokens. */
  contextWindow: number;
  /** Maximum output tokens per response. */
  maxOutputTokens: number;
  supportsTools: boolean;
  /** Gemini 4 and 3.6+ ignore sampling parameters. */
  supportsSampling: boolean;
  default?: boolean;
}

export interface CompletionOptions {
  model: string;
  messages: readonly Message[];
  system?: string;
  tools?: readonly ToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface Provider {
  readonly id: ProviderId;
  readonly label: string;
  stream(options: CompletionOptions): AsyncGenerator<StreamEvent, void, void>;
  listModels?(signal?: AbortSignal): Promise<ModelInfo[]>;
}

export interface MockTurn {
  events: readonly StreamEvent[];
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface CreateProviderOptions {
  provider?: ProviderId;
  /** Overrides the provider API key from the environment (useful in tests). */
  apiKey?: string;
  /** Overrides the provider base URL (useful for proxies and tests). */
  baseUrl?: string;
  /** Overrides the global fetch implementation (useful in tests). */
  fetch?: FetchLike;
  /** Scripted responses for the mock provider. */
  mockScript?: readonly MockTurn[];
  /** Used to infer the provider when `provider` is omitted. */
  model?: string;
  /** Environment source for keys, base URLs, and provider inference. */
  env?: NodeJS.ProcessEnv;
}
