import assert from "node:assert/strict";
import test from "node:test";
import type { StreamEvent } from "../types.js";
import { createMockProvider } from "./mock.js";
import type { CompletionOptions, Provider } from "./types.js";

async function collect(provider: Provider, options: CompletionOptions): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of provider.stream(options)) events.push(event);
  return events;
}

function options(overrides: Partial<CompletionOptions> = {}): CompletionOptions {
  return {
    model: "mock-echo",
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    ...overrides,
  };
}

test("streams scripted turns in order and records requests", async () => {
  const first: readonly StreamEvent[] = [
    { type: "text_delta", text: "first" },
    { type: "finish", reason: "stop" },
  ];
  const second: readonly StreamEvent[] = [
    { type: "usage", usage: { inputTokens: 3, outputTokens: 4 } },
    { type: "finish", reason: "stop" },
  ];

  const provider = createMockProvider([{ events: first }, { events: second }]);

  assert.deepEqual(await collect(provider, options()), first);
  assert.deepEqual(await collect(provider, options()), second);
  assert.equal(provider.requests.length, 2);
});

test("falls back to an echo when the script is exhausted", async () => {
  const provider = createMockProvider([]);
  const events = await collect(provider, options());
  assert.equal(events[0]?.type, "text_delta");
  if (events[0]?.type === "text_delta") {
    assert.match(events[0].text, /\[mock\] hello/);
  }
  assert.deepEqual(events.at(-1), { type: "finish", reason: "stop" });
});

test("rejects immediately when aborted", async () => {
  const provider = createMockProvider();
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    collect(provider, options({ signal: controller.signal })),
    (error: unknown) => error instanceof DOMException && error.name === "AbortError",
  );
});
