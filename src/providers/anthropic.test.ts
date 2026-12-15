import assert from "node:assert/strict";
import test from "node:test";
import { captureFetch, jsonResponse, sseResponse } from "../../scripts/http-fixtures.js";
import { ProviderError } from "../errors.js";
import type { Message, StreamEvent, ToolDefinition } from "../types.js";
import { AnthropicProvider, sanitizeAnthropicSchema, toAnthropicMessages } from "./anthropic.js";
import type { CompletionOptions, FetchLike, Provider } from "./types.js";

async function collect(provider: Provider, options: CompletionOptions): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of provider.stream(options)) events.push(event);
  return events;
}

function makeProvider(fetchImpl: FetchLike): AnthropicProvider {
  return new AnthropicProvider({ apiKey: "test-key", fetchImpl });
}

function makeOptions(overrides: Partial<CompletionOptions> = {}): CompletionOptions {
  return {
    model: "claude-sonnet-4-5",
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    ...overrides,
  };
}

function event(name: string, body: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(body)}\n\n`;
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

test("streams text deltas, aggregates usage, and maps the request", async () => {
  const { fetchImpl, requests } = captureFetch(
    sseResponse([
      event("message_start", {
        type: "message_start",
        message: { id: "msg_1", usage: { input_tokens: 12, output_tokens: 1 } },
      }),
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Hel" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "lo" },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 0 }),
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 5 },
      }),
      event("message_stop", { type: "message_stop" }),
    ]),
  );

  const events = await collect(
    makeProvider(fetchImpl),
    makeOptions({ system: "You are helpful.", maxTokens: 100, temperature: 0.2 }),
  );

  assert.deepEqual(events, [
    { type: "text_delta", text: "Hel" },
    { type: "text_delta", text: "lo" },
    { type: "usage", usage: { inputTokens: 12, outputTokens: 5, totalTokens: 17 } },
    { type: "finish", reason: "stop" },
  ]);

  const request = requests[0];
  assert.ok(request);
  assert.equal(request.url, "https://api.anthropic.com/v1/messages");
  const headers = new Headers(request.init.headers);
  assert.equal(headers.get("x-api-key"), "test-key");
  assert.equal(headers.get("anthropic-version"), "2023-06-01");

  const body = request.body as Record<string, unknown>;
  assert.equal(body.model, "claude-sonnet-4-5");
  assert.equal(body.max_tokens, 100);
  assert.equal(body.system, "You are helpful.");
  assert.equal(body.temperature, 0.2);
  assert.equal(body.stream, true);
});

test("normalizes streamed tool calls and preserves partial arguments", async () => {
  const { fetchImpl } = captureFetch(
    sseResponse([
      event("message_start", {
        type: "message_start",
        message: { usage: { input_tokens: 10, output_tokens: 1 } },
      }),
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"path":' },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '"a.txt"}' },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 0 }),
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 6 },
      }),
      event("message_stop", { type: "message_stop" }),
    ]),
  );

  const events = await collect(makeProvider(fetchImpl), makeOptions());

  assert.deepEqual(events, [
    { type: "tool_call_start", id: "toolu_1", name: "read" },
    { type: "tool_call_delta", id: "toolu_1", argsDelta: '{"path":' },
    { type: "tool_call_delta", id: "toolu_1", argsDelta: '"a.txt"}' },
    { type: "tool_call_end", id: "toolu_1", args: '{"path":"a.txt"}' },
    { type: "usage", usage: { inputTokens: 10, outputTokens: 6, totalTokens: 16 } },
    { type: "finish", reason: "tool_calls" },
  ]);
});

test("uses an initial tool input when the stream carries no JSON deltas", async () => {
  const { fetchImpl } = captureFetch(
    sseResponse([
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_2", name: "ls", input: { path: "." } },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 0 }),
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
      }),
      event("message_stop", { type: "message_stop" }),
    ]),
  );

  const events = await collect(makeProvider(fetchImpl), makeOptions());
  assert.deepEqual(events, [
    { type: "tool_call_start", id: "toolu_2", name: "ls" },
    { type: "tool_call_end", id: "toolu_2", args: '{"path":"."}' },
    { type: "finish", reason: "tool_calls" },
  ]);
});

test("converts tool history, errors, and schemas into the Anthropic format", async () => {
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
        {
          type: "tool_result",
          toolUseId: "call_1",
          name: "read",
          content: "permission denied",
          isError: true,
        },
        { type: "text", text: "Try another file." },
      ],
    },
  ];

  const { fetchImpl, requests } = captureFetch(
    sseResponse([
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "ok" },
      }),
      event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }),
    ]),
  );

  await collect(makeProvider(fetchImpl), makeOptions({ messages, tools: [readTool] }));

  const body = requests[0]?.body as Record<string, unknown>;
  const sent = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
  assert.deepEqual(
    sent.map((message) => message.role),
    ["user", "assistant", "user"],
  );
  assert.deepEqual(sent[1]?.content[1], {
    type: "tool_use",
    id: "call_1",
    name: "read",
    input: { path: "a.txt" },
  });
  assert.deepEqual(sent[2]?.content[0], {
    type: "tool_result",
    tool_use_id: "call_1",
    content: "permission denied",
    is_error: true,
  });
  assert.deepEqual(sent[2]?.content[1], { type: "text", text: "Try another file." });

  const tools = body.tools as Array<{
    name: string;
    description: string;
    input_schema: Record<string, unknown>;
  }>;
  assert.equal(tools[0]?.name, "read");
  assert.deepEqual(tools[0]?.input_schema.required, ["path"]);
});

test("merges consecutive messages with the same role", () => {
  const result = toAnthropicMessages([
    { role: "user", content: [{ type: "text", text: "one" }] },
    { role: "user", content: [{ type: "text", text: "two" }] },
    { role: "assistant", content: [{ type: "text", text: "answer" }] },
  ]);

  assert.deepEqual(result, [
    {
      role: "user",
      content: [
        { type: "text", text: "one" },
        { type: "text", text: "two" },
      ],
    },
    { role: "assistant", content: [{ type: "text", text: "answer" }] },
  ]);
});

test("sanitizes schemas and fills empty object schemas", () => {
  const schema = sanitizeAnthropicSchema({
    type: "object",
    $schema: "https://json-schema.org/draft/2020-12/schema",
    default: {},
    properties: {
      nested: { type: "object" },
      mode: { type: "string", default: "fast", enum: ["fast", "slow"] },
    },
    required: ["nested"],
  });

  assert.equal("$schema" in schema, false);
  assert.equal("default" in schema, false);
  assert.deepEqual(schema.properties, {
    nested: { type: "object", properties: {} },
    mode: { type: "string", enum: ["fast", "slow"] },
  });
});

test("clamps max tokens and defaults to a bounded output size", async () => {
  const clamp = captureFetch(
    sseResponse([
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "ok" },
      }),
      event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }),
    ]),
  );

  await collect(makeProvider(clamp.fetchImpl), makeOptions({ maxTokens: 500_000 }));
  const clamped = clamp.requests[0];
  assert.ok(clamped);
  assert.equal((clamped.body as Record<string, unknown>).max_tokens, 64_000);

  const fallback = captureFetch(
    sseResponse([
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "ok" },
      }),
      event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }),
    ]),
  );
  await collect(makeProvider(fallback.fetchImpl), makeOptions({ model: "claude-unknown" }));
  const fallbackRequest = fallback.requests[0];
  assert.ok(fallbackRequest);
  assert.equal((fallbackRequest.body as Record<string, unknown>).max_tokens, 8_192);
});

test("rejects invalid sampling and token values", async () => {
  const provider = new AnthropicProvider({
    apiKey: "k",
    fetchImpl: () => assert.fail("fetch must not be called"),
  });

  await assert.rejects(
    collect(provider, makeOptions({ temperature: 3 })),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_temperature",
  );
  await assert.rejects(
    collect(provider, makeOptions({ maxTokens: 0 })),
    (error: unknown) => error instanceof ProviderError && error.code === "invalid_max_tokens",
  );
});

test("maps max_tokens to a length finish and cached usage", async () => {
  const { fetchImpl } = captureFetch(
    sseResponse([
      event("message_start", {
        type: "message_start",
        message: {
          usage: {
            input_tokens: 5,
            output_tokens: 1,
            cache_read_input_tokens: 100,
            cache_creation_input_tokens: 7,
          },
        },
      }),
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "partial" },
      }),
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "max_tokens" },
        usage: { output_tokens: 9 },
      }),
    ]),
  );

  const events = await collect(makeProvider(fetchImpl), makeOptions());
  assert.deepEqual(events, [
    { type: "text_delta", text: "partial" },
    {
      type: "usage",
      usage: {
        inputTokens: 112,
        outputTokens: 9,
        totalTokens: 121,
        cachedInputTokens: 100,
      },
    },
    { type: "finish", reason: "length" },
  ]);
});

test("reports HTTP failures with actionable classification", async () => {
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

  const missing = captureFetch(jsonResponse({ error: { message: "no model" } }, 404));
  await assert.rejects(
    collect(makeProvider(missing.fetchImpl), makeOptions({ model: "nope" })),
    /Model or endpoint not found/,
  );
});

test("surfaces in-stream errors, refusals, malformed JSON, and empty responses", async () => {
  const overloaded = captureFetch(
    sseResponse([
      event("error", {
        type: "error",
        error: { type: "overloaded_error", message: "try later" },
      }),
    ]),
  );
  await assert.rejects(
    collect(makeProvider(overloaded.fetchImpl), makeOptions()),
    (error: unknown) => error instanceof ProviderError && error.retryable,
  );

  const refusal = captureFetch(
    sseResponse([
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "I cannot" },
      }),
      event("message_delta", { type: "message_delta", delta: { stop_reason: "refusal" } }),
    ]),
  );
  await assert.rejects(collect(makeProvider(refusal.fetchImpl), makeOptions()), /refused/);

  const malformed = captureFetch(sseResponse(["data: {nope\n\n"]));
  await assert.rejects(collect(makeProvider(malformed.fetchImpl), makeOptions()), /invalid JSON/);

  const empty = captureFetch(
    sseResponse([
      event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }),
    ]),
  );
  await assert.rejects(collect(makeProvider(empty.fetchImpl), makeOptions()), /empty response/);
});

test("rejects tool calls without an id or name", async () => {
  const noId = captureFetch(
    sseResponse([
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", name: "read", input: {} },
      }),
    ]),
  );
  await assert.rejects(collect(makeProvider(noId.fetchImpl), makeOptions()), /without an ID/);

  const noName = captureFetch(
    sseResponse([
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_3", input: {} },
      }),
    ]),
  );
  await assert.rejects(collect(makeProvider(noName.fetchImpl), makeOptions()), /without a name/);
});

test("refuses a pre-aborted request", async () => {
  const controller = new AbortController();
  controller.abort();
  const provider = new AnthropicProvider({
    apiKey: "k",
    fetchImpl: () => assert.fail("fetch must not be called"),
  });

  await assert.rejects(
    collect(provider, makeOptions({ signal: controller.signal })),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
});

test("lists models with catalogue defaults and authenticated headers", async () => {
  const { fetchImpl, requests } = captureFetch(
    jsonResponse({
      data: [
        { id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" },
        { id: "claude-experimental" },
      ],
    }),
  );

  const models = await makeProvider(fetchImpl).listModels();
  assert.deepEqual(models, [
    {
      id: "claude-experimental",
      provider: "anthropic",
      name: "claude-experimental",
      contextWindow: 200_000,
      maxOutputTokens: 64_000,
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
    },
  ]);

  assert.match(requests[0]?.url ?? "", /\/v1\/models\?limit=1000$/);
  assert.equal(new Headers(requests[0]?.init.headers).get("x-api-key"), "test-key");
});
