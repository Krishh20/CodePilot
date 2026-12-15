import assert from "node:assert/strict";
import test from "node:test";
import { captureFetch, jsonResponse, sseResponse } from "../../scripts/http-fixtures.js";
import { ProviderError } from "../errors.js";
import type { Message, StreamEvent, ToolDefinition } from "../types.js";
import { GroqProvider, normalizeGroqSchema, toGroqMessages, toGroqRequest } from "./groq.js";
import type { CompletionOptions, FetchLike, Provider } from "./types.js";

async function collect(provider: Provider, options: CompletionOptions): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of provider.stream(options)) events.push(event);
  return events;
}

function makeProvider(fetchImpl: FetchLike): GroqProvider {
  return new GroqProvider({
    apiKey: "test-key",
    fetchImpl,
    idFactory: () => "call_generated",
  });
}

function makeOptions(overrides: Partial<CompletionOptions> = {}): CompletionOptions {
  return {
    model: "llama-3.3-70b-versatile",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...overrides,
  };
}

function chunk(body: unknown): string {
  return `data: ${JSON.stringify(body)}\n\n`;
}

const readTool: ToolDefinition = {
  name: "read",
  description: "Read a file",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", description: "File path" } },
    required: ["path"],
  },
};

test("streams text and usage from the OpenAI-compatible endpoint", async () => {
  const { fetchImpl, requests } = captureFetch(
    sseResponse([
      chunk({
        id: "chat_1",
        choices: [{ index: 0, delta: { role: "assistant", content: "Hel" } }],
      }),
      chunk({ id: "chat_1", choices: [{ index: 0, delta: { content: "lo" } }] }),
      chunk({ id: "chat_1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      chunk({
        id: "chat_1",
        choices: [],
        usage: {
          prompt_tokens: 12,
          completion_tokens: 5,
          total_tokens: 17,
          prompt_tokens_details: { cached_tokens: 4 },
        },
      }),
      "data: [DONE]\n\n",
    ]),
  );

  const events = await collect(
    makeProvider(fetchImpl),
    makeOptions({ system: "You are helpful.", maxTokens: 100, temperature: 0.2 }),
  );

  assert.deepEqual(events, [
    { type: "text_delta", text: "Hel" },
    { type: "text_delta", text: "lo" },
    {
      type: "usage",
      usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17, cachedInputTokens: 4 },
    },
    { type: "finish", reason: "stop" },
  ]);

  const request = requests[0];
  assert.ok(request);
  assert.equal(request.url, "https://api.groq.com/openai/v1/chat/completions");
  assert.equal(new Headers(request.init.headers).get("authorization"), "Bearer test-key");

  const body = request.body as Record<string, unknown>;
  assert.equal(body.model, "llama-3.3-70b-versatile");
  assert.equal(body.stream, true);
  assert.deepEqual(body.stream_options, { include_usage: true });
  assert.equal(body.max_tokens, 100);
  assert.equal(body.temperature, 0.2);
  assert.deepEqual(body.messages, [
    { role: "system", content: "You are helpful." },
    { role: "user", content: "hi" },
  ]);
});

test("assembles streamed tool calls and closes them at the end", async () => {
  const { fetchImpl } = captureFetch(
    sseResponse([
      chunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  type: "function",
                  function: { name: "read", arguments: '{"path":' },
                },
              ],
            },
          },
        ],
      }),
      chunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }],
            },
          },
        ],
      }),
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
      chunk({
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
      }),
      "data: [DONE]\n\n",
    ]),
  );

  const events = await collect(makeProvider(fetchImpl), makeOptions());

  assert.deepEqual(events, [
    { type: "tool_call_start", id: "call_1", name: "read" },
    { type: "tool_call_delta", id: "call_1", argsDelta: '{"path":' },
    { type: "tool_call_delta", id: "call_1", argsDelta: '"a.txt"}' },
    { type: "tool_call_end", id: "call_1", args: '{"path":"a.txt"}' },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 6, totalTokens: 16 } },
    { type: "finish", reason: "tool_calls" },
  ]);
});

test("synthesizes a missing tool-call id", async () => {
  const { fetchImpl } = captureFetch(
    sseResponse([
      chunk({
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                { index: 0, type: "function", function: { name: "ls", arguments: "{}" } },
              ],
            },
          },
        ],
      }),
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
      "data: [DONE]\n\n",
    ]),
  );

  const events = await collect(makeProvider(fetchImpl), makeOptions());
  assert.deepEqual(events, [
    { type: "tool_call_start", id: "call_generated", name: "ls" },
    { type: "tool_call_delta", id: "call_generated", argsDelta: "{}" },
    { type: "tool_call_end", id: "call_generated", args: "{}" },
    { type: "finish", reason: "tool_calls" },
  ]);
});

test("converts tool history into assistant calls and tool messages", () => {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "Read a.txt" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "Reading." },
        { type: "tool_use", id: "call_1", name: "read", input: { path: "a.txt" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", toolUseId: "call_1", name: "read", content: "file contents" },
      ],
    },
    { role: "user", content: [{ type: "text", text: "Continue." }] },
  ];

  assert.deepEqual(toGroqMessages(messages, "SYS"), [
    { role: "system", content: "SYS" },
    { role: "user", content: "Read a.txt" },
    {
      role: "assistant",
      content: "Reading.",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read", arguments: '{"path":"a.txt"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "file contents" },
    { role: "user", content: "Continue." },
  ]);
});

test("adds multiple tool results and any trailing user text", () => {
  const messages: Message[] = [
    {
      role: "user",
      content: [
        { type: "tool_result", toolUseId: "a", content: "one" },
        { type: "tool_result", toolUseId: "b", content: "two", isError: true },
        { type: "text", text: "Both failed." },
      ],
    },
  ];

  assert.deepEqual(toGroqMessages(messages, undefined), [
    { role: "tool", tool_call_id: "a", content: "one" },
    { role: "tool", tool_call_id: "b", content: "two" },
    { role: "user", content: "Both failed." },
  ]);
});

test("normalizes tool schemas and fills empty objects", () => {
  const schema = normalizeGroqSchema({
    type: "object",
    properties: {
      nested: { type: "object" },
      list: { type: "array", items: { properties: { id: { type: "string" } } } },
    },
  });

  assert.deepEqual(schema, {
    type: "object",
    properties: {
      nested: { type: "object", properties: {} },
      list: {
        type: "array",
        items: { type: "object", properties: { id: { type: "string" } } },
      },
    },
  });
});

test("maps tool definitions into OpenAI function schemas", () => {
  const body = toGroqRequest(makeOptions({ tools: [readTool] }), undefined);
  assert.deepEqual(body.tools, [
    {
      type: "function",
      function: {
        name: "read",
        description: "Read a file",
        parameters: {
          type: "object",
          properties: { path: { type: "string", description: "File path" } },
          required: ["path"],
        },
      },
    },
  ]);
});

test("maps length finishes and rejects filtered content", async () => {
  const length = captureFetch(
    sseResponse([
      chunk({ choices: [{ index: 0, delta: { content: "partial" }, finish_reason: "length" }] }),
      "data: [DONE]\n\n",
    ]),
  );
  assert.deepEqual(await collect(makeProvider(length.fetchImpl), makeOptions()), [
    { type: "text_delta", text: "partial" },
    { type: "finish", reason: "length" },
  ]);

  const filtered = captureFetch(
    sseResponse([
      chunk({ choices: [{ index: 0, delta: { content: "no" }, finish_reason: "content_filter" }] }),
      "data: [DONE]\n\n",
    ]),
  );
  await assert.rejects(collect(makeProvider(filtered.fetchImpl), makeOptions()), /filtered/);
});

test("clamps max tokens to the catalogue limit", async () => {
  const { fetchImpl, requests } = captureFetch(
    sseResponse([
      chunk({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ]),
  );

  await collect(
    makeProvider(fetchImpl),
    makeOptions({ model: "llama-3.1-8b-instant", maxTokens: 500_000 }),
  );
  const request = requests[0];
  assert.ok(request);
  assert.equal((request.body as Record<string, unknown>).max_tokens, 8_192);
});

test("rejects invalid temperature and token values", async () => {
  const provider = new GroqProvider({
    apiKey: "k",
    fetchImpl: () => assert.fail("fetch must not be called"),
  });

  await assert.rejects(
    collect(provider, makeOptions({ temperature: 3 })),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_temperature",
  );
  await assert.rejects(
    collect(provider, makeOptions({ maxTokens: -1 })),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_max_tokens",
  );
});

test("reports HTTP failures and in-stream errors", async () => {
  const auth = captureFetch(jsonResponse({ error: { message: "bad key" } }, 401));
  await assert.rejects(collect(makeProvider(auth.fetchImpl), makeOptions()), (error: unknown) => {
    assert.ok(error instanceof ProviderError);
    assert.equal(error.status, 401);
    assert.match(error.message, /Authentication failed/);
    return true;
  });

  const rate = captureFetch(jsonResponse({ error: { message: "slow down" } }, 429));
  await assert.rejects(
    collect(makeProvider(rate.fetchImpl), makeOptions()),
    (error: unknown) => error instanceof ProviderError && error.retryable,
  );

  const stream = captureFetch(
    sseResponse([
      chunk({
        error: { message: "rate limited", type: "rate_limit_exceeded", code: "429" },
      }),
    ]),
  );
  await assert.rejects(
    collect(makeProvider(stream.fetchImpl), makeOptions()),
    (error: unknown) => error instanceof ProviderError && error.retryable,
  );
});

test("rejects malformed JSON and empty responses", async () => {
  const malformed = captureFetch(sseResponse(["data: {nope\n\n"]));
  await assert.rejects(collect(makeProvider(malformed.fetchImpl), makeOptions()), /invalid JSON/);

  const empty = captureFetch(
    sseResponse([
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ]),
  );
  await assert.rejects(collect(makeProvider(empty.fetchImpl), makeOptions()), /empty response/);
});

test("refuses a pre-aborted request", async () => {
  const controller = new AbortController();
  controller.abort();
  const provider = new GroqProvider({
    apiKey: "k",
    fetchImpl: () => assert.fail("fetch must not be called"),
  });

  await assert.rejects(
    collect(provider, makeOptions({ signal: controller.signal })),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
});

test("lists active models with catalogue defaults", async () => {
  const { fetchImpl, requests } = captureFetch(
    jsonResponse({
      data: [
        { id: "llama-3.3-70b-versatile", context_window: 131_072, active: true },
        { id: "llama-3.1-8b-instant", active: false },
        { id: "custom-model", context_window: 32_000 },
      ],
    }),
  );

  const models = await makeProvider(fetchImpl).listModels();
  assert.deepEqual(models, [
    {
      id: "custom-model",
      provider: "groq",
      name: "custom-model",
      contextWindow: 32_000,
      maxOutputTokens: 32_768,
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
    },
  ]);

  assert.match(requests[0]?.url ?? "", /\/openai\/v1\/models$/);
  assert.equal(new Headers(requests[0]?.init.headers).get("authorization"), "Bearer test-key");
});
