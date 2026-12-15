import assert from "node:assert/strict";
import test from "node:test";
import { captureFetch, jsonResponse, sseResponse } from "../../scripts/http-fixtures.js";
import { ProviderError } from "../errors.js";
import type { Message, StreamEvent, ToolDefinition } from "../types.js";
import { GeminiProvider, sanitizeSchema, toGeminiContents } from "./gemini.js";
import type { CompletionOptions, FetchLike, Provider } from "./types.js";

async function collect(provider: Provider, options: CompletionOptions): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of provider.stream(options)) events.push(event);
  return events;
}

function makeProvider(fetchImpl: FetchLike): GeminiProvider {
  return new GeminiProvider({
    apiKey: "test-key",
    fetchImpl,
    idFactory: () => "call_generated",
  });
}

function makeOptions(overrides: Partial<CompletionOptions> = {}): CompletionOptions {
  return {
    model: "gemini-4-hydrogen",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...overrides,
  };
}

const readTool: ToolDefinition = {
  name: "read",
  description: "Read a file",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", description: "File path" } },
    required: ["path"],
    additionalProperties: false,
  },
};

test("streams text deltas, normalized usage, and a stop finish", async () => {
  const { fetchImpl, requests } = captureFetch(
    sseResponse([
      'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Hel',
      'lo"}]}}]}\n\ndata: {"candidates":[{"content":{"parts":[{"text":", world"}]},',
      '"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,',
      '"candidatesTokenCount":5,"thoughtsTokenCount":2,"totalTokenCount":19}}\n\n',
      "data: [DONE]\n\n",
    ]),
  );

  const events = await collect(
    makeProvider(fetchImpl),
    makeOptions({ system: "You are helpful.", maxTokens: 100, temperature: 0.2 }),
  );

  assert.deepEqual(events, [
    { type: "text_delta", text: "Hello" },
    { type: "text_delta", text: ", world" },
    {
      type: "usage",
      usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19, reasoningTokens: 2 },
    },
    { type: "finish", reason: "stop" },
  ]);

  const request = requests[0];
  assert.ok(request);
  assert.match(request.url, /\/models\/gemini-4-hydrogen:streamGenerateContent\?alt=sse$/);
  assert.equal(new Headers(request.init.headers).get("x-goog-api-key"), "test-key");

  const body = request.body as Record<string, unknown>;
  assert.deepEqual(body.systemInstruction, { parts: [{ text: "You are helpful." }] });
  const config = body.generationConfig as Record<string, unknown>;
  assert.equal(config.maxOutputTokens, 100);
  assert.equal("temperature" in config, false, "Gemini 4 must not receive sampling params");
});

test("passes temperature for models that support sampling", async () => {
  const { fetchImpl, requests } = captureFetch(
    sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
    ]),
  );

  await collect(
    makeProvider(fetchImpl),
    makeOptions({ model: "gemini-3.5-flash-lite", temperature: 0.4 }),
  );

  const body = requests[0]?.body as Record<string, unknown>;
  const config = body.generationConfig as Record<string, unknown>;
  assert.equal(config.temperature, 0.4);
});

test("normalizes function calls with IDs, arguments, and thought signatures", async () => {
  const { fetchImpl } = captureFetch(
    sseResponse([
      'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{',
      '"name":"read","args":{"path":"package.json"},"id":"call_1"},',
      '"thoughtSignature":"sig_abc"}]},"finishReason":"STOP"}]}\n\n',
    ]),
  );

  const events = await collect(makeProvider(fetchImpl), makeOptions());

  assert.deepEqual(events, [
    { type: "tool_call_start", id: "call_1", name: "read" },
    { type: "tool_call_delta", id: "call_1", argsDelta: '{"path":"package.json"}' },
    {
      type: "tool_call_end",
      id: "call_1",
      args: '{"path":"package.json"}',
      signature: "sig_abc",
    },
    { type: "finish", reason: "tool_calls" },
  ]);
});

test("synthesizes a tool-call ID when Gemini omits one", async () => {
  const { fetchImpl } = captureFetch(
    sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"ls","args":{}}}]},',
      '"finishReason":"STOP"}]}\n\n',
    ]),
  );

  const events = await collect(makeProvider(fetchImpl), makeOptions());

  assert.deepEqual(events, [
    { type: "tool_call_start", id: "call_generated", name: "ls" },
    { type: "tool_call_end", id: "call_generated", args: "{}" },
    { type: "finish", reason: "tool_calls" },
  ]);
});

test("converts tool history, schemas, and signatures for the request", async () => {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "Read package.json" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Reading." },
        {
          type: "tool_use",
          id: "call_1",
          name: "read",
          input: { path: "package.json" },
          signature: "sig_abc",
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          toolUseId: "call_1",
          name: "read",
          content: "file contents",
        },
      ],
    },
  ];

  const { fetchImpl, requests } = captureFetch(
    sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"done"}]},"finishReason":"STOP"}]}\n\n',
    ]),
  );

  await collect(
    makeProvider(fetchImpl),
    makeOptions({ messages, tools: [readTool], system: "SYSTEM" }),
  );

  const body = requests[0]?.body as Record<string, unknown>;
  const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
  assert.deepEqual(
    contents.map((content) => content.role),
    ["user", "model", "user"],
  );

  const callPart = contents[1]?.parts[1];
  assert.ok(callPart);
  assert.deepEqual(callPart.functionCall, {
    name: "read",
    args: { path: "package.json" },
    id: "call_1",
  });
  assert.equal(callPart.thoughtSignature, "sig_abc");

  const resultPart = contents[2]?.parts[0];
  assert.ok(resultPart);
  assert.deepEqual(resultPart.functionResponse, {
    name: "read",
    response: { result: "file contents" },
    id: "call_1",
  });

  const tools = body.tools as Array<{
    functionDeclarations: Array<{ parameters: Record<string, unknown> }>;
  }>;
  const parameters = tools[0]?.functionDeclarations[0]?.parameters;
  assert.ok(parameters);
  assert.equal("additionalProperties" in parameters, false);
  assert.deepEqual(parameters.required, ["path"]);
});

test("sanitizes unsupported schema keywords and fills empty object schemas", () => {
  const schema = sanitizeSchema({
    type: "object",
    $schema: "https://json-schema.org/draft/2020-12/schema",
    additionalProperties: false,
    properties: {
      nested: { type: "object" },
      empty: { type: "string", default: "x" },
    },
    required: ["nested"],
  });

  assert.equal("$schema" in schema, false);
  assert.equal("additionalProperties" in schema, false);
  assert.deepEqual(schema.properties, {
    nested: { type: "object", properties: {} },
    empty: { type: "string" },
  });
});

test("rejects a tool result without a resolvable tool name", () => {
  assert.throws(
    () =>
      toGeminiContents([
        {
          role: "user",
          content: [{ type: "tool_result", toolUseId: "missing", content: "result" }],
        },
      ]),
    (error: unknown) =>
      error instanceof ProviderError && /no matching tool name/.test(error.message),
  );
});

test("maps MAX_TOKENS to a length finish", async () => {
  const { fetchImpl } = captureFetch(
    sseResponse([
      'data: {"candidates":[{"content":{"parts":[{"text":"partial"}]},"finishReason":"MAX_TOKENS"}]}\n\n',
    ]),
  );

  const events = await collect(makeProvider(fetchImpl), makeOptions());
  assert.deepEqual(events, [
    { type: "text_delta", text: "partial" },
    { type: "finish", reason: "length" },
  ]);
});

test("reports HTTP authentication failures with an actionable message", async () => {
  const { fetchImpl } = captureFetch(
    jsonResponse({ error: { code: 401, message: "API key not valid" } }, 401),
  );

  await assert.rejects(collect(makeProvider(fetchImpl), makeOptions()), (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.status, 401);
    assert.match(error.message, /Authentication failed/);
    return true;
  });
});

test("marks 429 and 5xx errors as retryable", async () => {
  const { fetchImpl } = captureFetch(jsonResponse({ error: { message: "quota" } }, 429));
  await assert.rejects(collect(makeProvider(fetchImpl), makeOptions()), (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.retryable, true);
    return true;
  });

  const server = captureFetch(jsonResponse({ error: { message: "unavailable" } }, 503));
  await assert.rejects(
    collect(makeProvider(server.fetchImpl), makeOptions()),
    (error: unknown) => error instanceof ProviderError && error.retryable,
  );
});

test("reports 404 model errors", async () => {
  const { fetchImpl } = captureFetch(
    jsonResponse({ error: { message: "models/nope is not found" } }, 404),
  );
  await assert.rejects(
    collect(makeProvider(fetchImpl), makeOptions({ model: "nope" })),
    /Model or endpoint not found/,
  );
});

test("surfaces in-stream Gemini errors", async () => {
  const { fetchImpl } = captureFetch(
    sseResponse(['data: {"error":{"code":429,"message":"quota exceeded"}}\n\n']),
  );

  await assert.rejects(collect(makeProvider(fetchImpl), makeOptions()), (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.status, 429);
    assert.equal(error.retryable, true);
    assert.match(error.message, /stream error/);
    return true;
  });
});

test("rejects blocked prompts and safety finishes", async () => {
  const blocked = captureFetch(
    sseResponse([
      'data: {"promptFeedback":{"blockReason":"SAFETY","blockReasonMessage":"unsafe"}}\n\n',
    ]),
  );
  await assert.rejects(
    collect(makeProvider(blocked.fetchImpl), makeOptions()),
    /blocked the prompt/,
  );

  const safety = captureFetch(
    sseResponse([
      'data: {"candidates":[{"finishReason":"SAFETY","finishMessage":"bad content"}]}\n\n',
    ]),
  );
  await assert.rejects(
    collect(makeProvider(safety.fetchImpl), makeOptions()),
    /SAFETY: bad content/,
  );
});

test("rejects malformed JSON and empty responses", async () => {
  const malformed = captureFetch(sseResponse(["data: {nope\n\n"]));
  await assert.rejects(collect(makeProvider(malformed.fetchImpl), makeOptions()), /invalid JSON/);

  const empty = captureFetch(sseResponse(['data: {"candidates":[]}\n\n']));
  await assert.rejects(collect(makeProvider(empty.fetchImpl), makeOptions()), /empty response/);
});

test("lists models and filters unsupported generation methods", async () => {
  const { fetchImpl, requests } = captureFetch(
    jsonResponse({
      models: [
        {
          name: "models/gemini-test",
          displayName: "Gemini Test",
          inputTokenLimit: 1000,
          outputTokenLimit: 100,
          supportedGenerationMethods: ["generateContent"],
        },
        {
          name: "models/embedding-test",
          supportedGenerationMethods: ["embedContent"],
        },
      ],
    }),
  );

  const models = await makeProvider(fetchImpl).listModels();
  assert.deepEqual(models, [
    {
      id: "gemini-test",
      provider: "gemini",
      name: "Gemini Test",
      contextWindow: 1000,
      maxOutputTokens: 100,
      supportsTools: true,
      supportsSampling: true,
    },
  ]);
  assert.match(requests[0]?.url ?? "", /\/models\?pageSize=1000$/);
});
