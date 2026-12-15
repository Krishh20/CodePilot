import assert from "node:assert/strict";
import test from "node:test";
import { jsonResponse } from "../../scripts/http-fixtures.js";
import { ProviderError } from "../errors.js";
import { AnthropicProvider } from "./anthropic.js";
import { GroqProvider } from "./groq.js";
import { createProvider, DEFAULT_MODEL_ID, getDefaultModel, getModelInfo } from "./index.js";
import { MockProvider } from "./mock.js";

test("returns the default model and model metadata", () => {
  assert.equal(getDefaultModel().id, DEFAULT_MODEL_ID);
  assert.equal(getDefaultModel().provider, "gemini");
  assert.equal(getModelInfo(DEFAULT_MODEL_ID)?.contextWindow, 1_000_000);
  assert.equal(getDefaultModel("mock").id, "mock-echo");
  assert.equal(getDefaultModel("anthropic").id, "claude-sonnet-4-5");
  assert.equal(getDefaultModel("groq").id, "llama-3.3-70b-versatile");
});

test("creates an explicit mock provider without an API key", () => {
  const provider = createProvider({ provider: "mock" });
  assert.ok(provider instanceof MockProvider);
});

test("infers the provider from the model id", () => {
  assert.ok(createProvider({ model: "mock-echo" }) instanceof MockProvider);
  assert.equal(
    createProvider({ model: "claude-opus-4-1", env: { ANTHROPIC_API_KEY: "k" } }).id,
    "anthropic",
  );
  assert.equal(
    createProvider({ model: "claude-future-1", env: { ANTHROPIC_API_KEY: "k" } }).id,
    "anthropic",
  );
  assert.equal(
    createProvider({ model: "llama-3.3-70b-versatile", env: { GROQ_API_KEY: "k" } }).id,
    "groq",
  );
  assert.equal(
    createProvider({ model: "openai/gpt-oss-120b", env: { GROQ_API_KEY: "k" } }).id,
    "groq",
  );
});

test("reads CODE_AI_PROVIDER from the supplied environment", () => {
  assert.ok(createProvider({ env: { CODE_AI_PROVIDER: "MOCK" } }) instanceof MockProvider);
  assert.equal(
    createProvider({ env: { CODE_AI_PROVIDER: "anthropic", ANTHROPIC_API_KEY: "k" } }).id,
    "anthropic",
  );
  assert.equal(createProvider({ env: { CODE_AI_PROVIDER: "groq", GROQ_API_KEY: "k" } }).id, "groq");
});

test("an explicit provider wins over the environment", () => {
  const provider = createProvider({ provider: "mock", env: { CODE_AI_PROVIDER: "gemini" } });
  assert.ok(provider instanceof MockProvider);
});

test("rejects an unknown provider with a helpful error", () => {
  assert.throws(
    () => createProvider({ env: { CODE_AI_PROVIDER: "bogus" } }),
    (error: unknown) =>
      error instanceof ProviderError &&
      error.code === "unknown_provider" &&
      /Available providers: gemini, anthropic, groq, mock/.test(error.message),
  );
});

test("fails clearly when a provider API key is missing", () => {
  assert.throws(
    () => createProvider({ provider: "gemini", env: {} }),
    (error: unknown) =>
      error instanceof ProviderError &&
      error.code === "missing_api_key" &&
      /GEMINI_API_KEY/.test(error.message),
  );
  assert.throws(
    () => createProvider({ provider: "anthropic", env: {} }),
    (error: unknown) =>
      error instanceof ProviderError &&
      error.code === "missing_api_key" &&
      /ANTHROPIC_API_KEY/.test(error.message),
  );
  assert.throws(
    () => createProvider({ provider: "groq", env: {} }),
    (error: unknown) =>
      error instanceof ProviderError &&
      error.code === "missing_api_key" &&
      /GROQ_API_KEY/.test(error.message),
  );
});

test("treats a blank API key as missing", () => {
  assert.throws(
    () => createProvider({ provider: "anthropic", env: { ANTHROPIC_API_KEY: "   " } }),
    /ANTHROPIC_API_KEY/,
  );
});

test("uses GOOGLE_API_KEY as a fallback for Gemini", () => {
  const provider = createProvider({ provider: "gemini", env: { GOOGLE_API_KEY: "google-key" } });
  assert.equal(provider.id, "gemini");
});

test("honors an explicit API key and base URL", () => {
  const provider = createProvider({
    provider: "gemini",
    apiKey: "explicit",
    baseUrl: "https://example.test/v1beta",
  });
  assert.equal(provider.id, "gemini");
});

test("creates Anthropic and Groq providers from environment keys", () => {
  const anthropic = createProvider({ provider: "anthropic", env: { ANTHROPIC_API_KEY: "a" } });
  assert.ok(anthropic instanceof AnthropicProvider);

  const groq = createProvider({ provider: "groq", env: { GROQ_API_KEY: "g" } });
  assert.ok(groq instanceof GroqProvider);
});

test("uses provider base URL environment variables", async () => {
  const anthropic = createProvider({
    provider: "anthropic",
    env: {
      ANTHROPIC_API_KEY: "a",
      CODE_AI_ANTHROPIC_BASE_URL: "https://anthropic-proxy.test",
    },
    fetch: (input) => {
      assert.equal(String(input), "https://anthropic-proxy.test/v1/models?limit=1000");
      return Promise.resolve(jsonResponse({ data: [] }));
    },
  });
  assert.ok(anthropic instanceof AnthropicProvider);
  assert.deepEqual(await anthropic.listModels(), []);

  const groq = createProvider({
    provider: "groq",
    env: {
      GROQ_API_KEY: "g",
      CODE_AI_GROQ_BASE_URL: "https://groq-proxy.test/openai/v1",
    },
    fetch: (input) => {
      assert.equal(String(input), "https://groq-proxy.test/openai/v1/models");
      return Promise.resolve(jsonResponse({ data: [] }));
    },
  });
  assert.ok(groq instanceof GroqProvider);
  assert.deepEqual(await groq.listModels(), []);
});

test("prefers the supplied environment over process.env", () => {
  const original = process.env.CODE_AI_PROVIDER;
  process.env.CODE_AI_PROVIDER = "gemini";
  try {
    assert.ok(createProvider({ env: { CODE_AI_PROVIDER: "mock" } }) instanceof MockProvider);
  } finally {
    if (original === undefined) delete process.env.CODE_AI_PROVIDER;
    else process.env.CODE_AI_PROVIDER = original;
  }
});
