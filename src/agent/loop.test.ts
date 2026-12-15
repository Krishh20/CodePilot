import assert from "node:assert/strict";
import test from "node:test";
import { abortError, CodeAiError, isAbortError } from "../errors.js";
import { createMockProvider } from "../providers/mock.js";
import type { Provider } from "../providers/types.js";
import type { Message, StreamEvent } from "../types.js";
import { runAgent } from "./loop.js";
import type { AgentEvent } from "./types.js";

const hello: Message = { role: "user", content: [{ type: "text", text: "hello" }] };

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const collected: AgentEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

test("streams text deltas and finishes with the assistant message", async () => {
  const provider = createMockProvider([
    {
      events: [
        { type: "text_delta", text: "Hello" },
        { type: "text_delta", text: ", world" },
        { type: "usage", usage: { inputTokens: 4, outputTokens: 3 } },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);

  const events = await collect(runAgent({ provider, model: "mock-echo", messages: [hello] }));

  assert.deepEqual(
    events.map((event) => event.type),
    ["start", "turn_start", "text_delta", "text_delta", "usage", "assistant_message", "done"],
  );

  const assistant = events.find((event) => event.type === "assistant_message");
  if (assistant?.type !== "assistant_message") assert.fail("expected an assistant message");
  assert.deepEqual(assistant.message, {
    role: "assistant",
    content: [{ type: "text", text: "Hello, world" }],
  });

  const done = events.at(-1);
  if (done?.type !== "done") assert.fail("expected a done event");
  assert.equal(done.text, "Hello, world");
  assert.equal(done.finishReason, "stop");
  assert.deepEqual(done.usage, { inputTokens: 4, outputTokens: 3 });
  assert.equal(done.messages.length, 2);
  assert.deepEqual(done.messages[0], hello);
  assert.deepEqual(done.messages[1], assistant.message);

  assert.equal(provider.requests.length, 1);
  assert.equal(provider.requests[0]?.model, "mock-echo");
  assert.deepEqual(provider.requests[0]?.messages, [hello]);
});

test("forwards completion options to the provider", async () => {
  const provider = createMockProvider([{ events: [{ type: "finish", reason: "stop" }] }]);
  const controller = new AbortController();

  await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [hello],
      system: "Be brief.",
      maxTokens: 128,
      temperature: 0.2,
      signal: controller.signal,
    }),
  );

  const request = provider.requests[0];
  if (request === undefined) assert.fail("expected a provider request");
  assert.equal(request.model, "mock-echo");
  assert.equal(request.system, "Be brief.");
  assert.equal(request.maxTokens, 128);
  assert.equal(request.temperature, 0.2);
  assert.equal(request.signal, controller.signal);
  assert.deepEqual(request.messages, [hello]);
});

test("defaults to a stop finish when the provider omits a finish event", async () => {
  const provider = createMockProvider([{ events: [{ type: "text_delta", text: "truncated" }] }]);

  const events = await collect(runAgent({ provider, model: "mock-echo", messages: [hello] }));
  const done = events.at(-1);
  if (done?.type !== "done") assert.fail("expected a done event");
  assert.equal(done.finishReason, "stop");
  assert.equal(done.text, "truncated");
});

test("rejects a tool call when no tools are configured", async () => {
  const provider = createMockProvider([
    {
      events: [
        { type: "tool_call_start", id: "call-1", name: "read" },
        { type: "tool_call_end", id: "call-1", args: "{}" },
        { type: "finish", reason: "tool_calls" },
      ],
    },
  ]);

  await assert.rejects(
    collect(runAgent({ provider, model: "mock-echo", messages: [hello] })),
    (error: unknown) =>
      error instanceof CodeAiError &&
      error.code === "unexpected_tool_call" &&
      /no tools are configured/.test(error.message),
  );
});

test("rejects an empty conversation", async () => {
  const provider = createMockProvider();

  await assert.rejects(
    collect(runAgent({ provider, model: "mock-echo", messages: [] })),
    (error: unknown) => error instanceof CodeAiError && error.code === "empty_conversation",
  );
});

test("propagates abort signals", async () => {
  const provider = createMockProvider();
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    collect(
      runAgent({
        provider,
        model: "mock-echo",
        messages: [hello],
        signal: controller.signal,
      }),
    ),
    isAbortError,
  );
});

test("propagates provider errors", async () => {
  const provider: Provider = {
    id: "mock",
    label: "Failing",
    // biome-ignore lint/correctness/useYield: this stream fails before yielding
    async *stream(): AsyncGenerator<StreamEvent, void, void> {
      throw new CodeAiError("provider exploded", { code: "provider_failure" });
    },
  };

  await assert.rejects(
    collect(runAgent({ provider, model: "mock-echo", messages: [hello] })),
    (error: unknown) => error instanceof CodeAiError && error.code === "provider_failure",
  );
});

test("propagates an abort raised after partial text", async () => {
  const provider: Provider = {
    id: "mock",
    label: "Aborting",
    async *stream(): AsyncGenerator<StreamEvent, void, void> {
      yield { type: "text_delta", text: "partial" };
      throw abortError();
    },
  };

  const received: AgentEvent[] = [];
  await assert.rejects(
    (async () => {
      for await (const event of runAgent({ provider, model: "mock-echo", messages: [hello] })) {
        received.push(event);
      }
    })(),
    isAbortError,
  );
  assert.deepEqual(
    received.map((event) => event.type),
    ["start", "turn_start", "text_delta"],
  );
});
