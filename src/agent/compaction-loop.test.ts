import assert from "node:assert/strict";
import test from "node:test";
import { abortError } from "../errors.js";
import { createMockProvider } from "../providers/mock.js";
import type { CompletionOptions, Provider } from "../providers/types.js";
import type { Message, StreamEvent } from "../types.js";
import { runAgent } from "./loop.js";
import type { AgentEvent } from "./types.js";

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}

function history(count = 5): Message[] {
  return Array.from({ length: count }, (_value, index) =>
    index % 2 === 0
      ? user(`question ${index} ${"q".repeat(100)}`)
      : assistant(`answer ${index} ${"a".repeat(100)}`),
  );
}

async function collect(options: Parameters<typeof runAgent>[0]): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of runAgent(options)) events.push(event);
  return events;
}

test("compacts before the provider call and continues with the summary", async () => {
  const provider = createMockProvider([
    {
      events: [
        { type: "text_delta", text: "Summary of earlier work." },
        { type: "usage", usage: { inputTokens: 5, outputTokens: 1 } },
        { type: "finish", reason: "stop" },
      ],
    },
    {
      events: [
        { type: "text_delta", text: "final answer" },
        { type: "usage", usage: { inputTokens: 10, outputTokens: 2 } },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);

  const events = await collect({
    provider,
    model: "mock-echo",
    messages: history(),
    contextLimit: 100,
    compactionKeep: 2,
  });

  const compaction = events.find((event) => event.type === "compaction");
  assert.ok(compaction);
  assert.equal(compaction?.type, "compaction");
  if (compaction?.type !== "compaction") return;
  assert.equal(compaction.summary, "Summary of earlier work.");
  assert.equal(compaction.removedMessages, 3);
  assert.equal(compaction.messages.length, 3);

  assert.equal(provider.requests.length, 2);
  assert.match(provider.requests[0]?.system ?? "", /compact the conversation/);
  assert.deepEqual(provider.requests[1]?.messages, compaction.messages);

  const done = events.at(-1);
  assert.equal(done?.type, "done");
  if (done?.type !== "done") return;
  assert.equal(done.text, "final answer");
  assert.equal(done.messages.length, 4);
  assert.deepEqual(done.messages.slice(0, 3), compaction.messages);
  assert.deepEqual(done.usage, { inputTokens: 15, outputTokens: 3 });
});

test("does not compact below the threshold", async () => {
  const provider = createMockProvider([
    {
      events: [
        { type: "text_delta", text: "ok" },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);

  const events = await collect({
    provider,
    model: "mock-echo",
    messages: history(),
    contextLimit: 1_000_000,
  });

  assert.equal(
    events.some((event) => event.type === "compaction"),
    false,
  );
  assert.equal(provider.requests.length, 1);
});

test("compaction failure leaves the original history intact", async () => {
  const inner = createMockProvider([
    {
      events: [
        { type: "text_delta", text: "still works" },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);
  let calls = 0;
  const provider: Provider = {
    id: "mock",
    label: "Mock",
    async *stream(options: CompletionOptions): AsyncGenerator<StreamEvent, void, void> {
      calls += 1;
      if (calls === 1) throw new Error("summarizer unavailable");
      yield* inner.stream(options);
    },
  };

  const messages = history();
  const events = await collect({
    provider,
    model: "mock-echo",
    messages,
    contextLimit: 100,
    compactionKeep: 2,
  });

  assert.equal(
    events.some((event) => event.type === "compaction"),
    false,
  );
  const done = events.at(-1);
  assert.equal(done?.type, "done");
  if (done?.type !== "done") return;
  assert.equal(done.messages.length, messages.length + 1);
  assert.deepEqual(done.messages.slice(0, messages.length), messages);
});

test("cancellation during summarization aborts the run", async () => {
  const provider: Provider = {
    id: "mock",
    label: "Mock",
    // biome-ignore lint/correctness/useYield: this stream fails before yielding
    async *stream(): AsyncGenerator<never, void, void> {
      throw abortError();
    },
  };

  await assert.rejects(
    collect({
      provider,
      model: "mock-echo",
      messages: history(),
      contextLimit: 100,
      compactionKeep: 2,
    }),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );
});
