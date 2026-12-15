import assert from "node:assert/strict";
import test from "node:test";
import { parseSSE, type SseMessage } from "./sse.js";

async function* fromChunks(
  chunks: readonly (string | Uint8Array)[],
): AsyncGenerator<string | Uint8Array> {
  for (const chunk of chunks) yield chunk;
}

async function collect(chunks: readonly (string | Uint8Array)[]): Promise<SseMessage[]> {
  const messages: SseMessage[] = [];
  for await (const message of parseSSE(fromChunks(chunks))) messages.push(message);
  return messages;
}

test("parses an event split at every byte boundary, including split UTF-8", async () => {
  const payload = 'data: {"text":"héllo 🚀"}\n\n';
  const bytes = new TextEncoder().encode(payload);

  for (let split = 1; split < bytes.length; split += 1) {
    const messages = await collect([bytes.slice(0, split), bytes.slice(split)]);
    assert.equal(messages.length, 1, `split at ${split}`);
    assert.equal(messages[0]?.data, '{"text":"héllo 🚀"}');
  }
});

test("handles CRLF, named events, and multi-line data", async () => {
  const messages = await collect([
    "event: delta\r\ndata: line one\r\ndata: line two\r\n\r\n",
    "data: [DONE]\r\n\r\n",
  ]);

  assert.deepEqual(messages, [{ event: "delta", data: "line one\nline two" }, { data: "[DONE]" }]);
});

test("ignores comments and supports fields without a space", async () => {
  const messages = await collect([": keepalive\n", "data:hello\n\n"]);
  assert.deepEqual(messages, [{ data: "hello" }]);
});

test("dispatches a final message without a trailing blank line", async () => {
  const messages = await collect(["data: tail"]);
  assert.deepEqual(messages, [{ data: "tail" }]);
});

test("ignores event-only blocks without data", async () => {
  const messages = await collect(["event: ping\n\n"]);
  assert.deepEqual(messages, []);
});

test("handles multiple events in one chunk", async () => {
  const messages = await collect(["data: one\n\ndata: two\n\n"]);
  assert.deepEqual(messages, [{ data: "one" }, { data: "two" }]);
});
