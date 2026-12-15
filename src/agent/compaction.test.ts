import assert from "node:assert/strict";
import test from "node:test";
import { abortError } from "../errors.js";
import { createMockProvider } from "../providers/mock.js";
import type { Provider } from "../providers/types.js";
import type { Message, StreamEvent } from "../types.js";
import { buildTranscript, compactHistory } from "./compaction.js";

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}

function longHistory(count = 9): Message[] {
  return Array.from({ length: count }, (_value, index) =>
    index % 2 === 0 ? user(`question ${index} ${"x".repeat(400)}`) : assistant(`answer ${index}`),
  );
}

function throwingProvider(error: unknown): Provider {
  return {
    id: "mock",
    label: "Mock",
    // biome-ignore lint/correctness/useYield: this stream fails before yielding
    async *stream(): AsyncGenerator<StreamEvent, void, void> {
      throw error;
    },
  };
}

test("replaces older messages with a summary and keeps the tail", async () => {
  const messages = longHistory();
  const provider = createMockProvider([
    {
      events: [
        { type: "text_delta", text: "  Summary of the first three messages.  " },
        { type: "usage", usage: { inputTokens: 120, outputTokens: 8 } },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);

  const result = await compactHistory({
    provider,
    model: "mock-echo",
    messages,
    contextWindow: 128_000,
  });

  assert.notEqual(result, undefined);
  assert.equal(result?.removedMessages, 3);
  assert.equal(result?.summary, "Summary of the first three messages.");
  assert.equal(result?.messages.length, 7);
  assert.equal(result?.messages[0]?.role, "user");
  assert.match(
    result?.messages[0]?.content[0]?.type === "text" ? result.messages[0].content[0].text : "",
    /^\[Previous conversation summary\]: Summary/,
  );
  assert.deepEqual(result?.messages.slice(1), messages.slice(3));
  assert.ok((result?.tokensAfter ?? 0) < (result?.tokensBefore ?? 0));
  assert.deepEqual(result?.usage, { inputTokens: 120, outputTokens: 8 });

  const request = provider.requests[0];
  assert.ok(request);
  assert.equal(request?.maxTokens, 500);
  assert.match(request?.system ?? "", /compact the conversation/);
  assert.match(
    request?.messages[0]?.content[0]?.type === "text" ? request.messages[0].content[0].text : "",
    /Summary|question 0/,
  );
});

test("does nothing when the whole history fits in the retained tail", async () => {
  const provider = createMockProvider();
  const result = await compactHistory({
    provider,
    model: "mock-echo",
    messages: [user("one"), assistant("two")],
    contextWindow: 128_000,
  });
  assert.equal(result, undefined);
  assert.equal(provider.requests.length, 0);
});

test("skips compaction when the summarizer fails", async () => {
  const result = await compactHistory({
    provider: throwingProvider(new Error("network down")),
    model: "mock-echo",
    messages: longHistory(),
    contextWindow: 128_000,
  });
  assert.equal(result, undefined);
});

test("propagates cancellation instead of ignoring it", async () => {
  await assert.rejects(
    compactHistory({
      provider: throwingProvider(abortError()),
      model: "mock-echo",
      messages: longHistory(),
      contextWindow: 128_000,
    }),
    /aborted/i,
  );
});

test("skips an empty summary", async () => {
  const provider = createMockProvider([{ events: [{ type: "finish", reason: "stop" }] }]);
  const result = await compactHistory({
    provider,
    model: "mock-echo",
    messages: longHistory(),
    contextWindow: 128_000,
  });
  assert.equal(result, undefined);
});

test("skips a summary that would not shrink the conversation", async () => {
  const provider = createMockProvider([
    {
      events: [
        { type: "text_delta", text: "y".repeat(20_000) },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);
  const result = await compactHistory({
    provider,
    model: "mock-echo",
    messages: longHistory(),
    contextWindow: 128_000,
  });
  assert.equal(result, undefined);
});

test("buildTranscript renders text and tool activity", () => {
  const transcript = buildTranscript(
    [
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking the file." },
          { type: "tool_use", id: "c1", name: "read", input: { path: "a.txt" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "c1", name: "read", content: "hello", isError: false },
        ],
      },
    ],
    128_000,
  );

  assert.match(transcript, /Assistant:/);
  assert.match(transcript, /\[tool call\] read/);
  assert.match(transcript, /a\.txt/);
  assert.match(transcript, /\[tool result\] read: hello/);
});

test("buildTranscript drops the oldest messages when over the cap", () => {
  const messages = Array.from({ length: 10 }, (_value, index) =>
    user(`m${index} ${"z".repeat(1000)}`),
  );
  const transcript = buildTranscript(messages, 100);

  assert.match(transcript, /^\[]?\d* earlier message/);
  assert.match(transcript, /m9/);
  assert.ok(!transcript.includes("m0 "));
});

test("buildTranscript truncates a single oversized message", () => {
  const transcript = buildTranscript([user("s".repeat(10_000))], 100);
  assert.match(transcript, /^\[start of message truncated\]/);
  assert.ok(transcript.length < 4_100);
});
