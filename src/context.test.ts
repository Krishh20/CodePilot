import assert from "node:assert/strict";
import test from "node:test";
import {
  createSummaryMessage,
  estimateMessagesTokens,
  estimateMessageTokens,
  findSafeSplit,
  MESSAGE_OVERHEAD_TOKENS,
  SUMMARY_PREFIX,
  shouldCompact,
} from "./context.js";
import type { Message } from "./types.js";

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}

function toolCall(id: string): Message {
  return {
    role: "assistant",
    content: [{ type: "tool_use", id, name: "read", input: { path: "a.txt" } }],
  };
}

function toolResult(id: string): Message {
  return {
    role: "user",
    content: [{ type: "tool_result", toolUseId: id, name: "read", content: "contents" }],
  };
}

test("summary messages use the canonical prefix", () => {
  const message = createSummaryMessage("did things");
  assert.deepEqual(message, {
    role: "user",
    content: [{ type: "text", text: `${SUMMARY_PREFIX}: did things` }],
  });
});

test("estimates include per-message overhead and text", () => {
  const text = "x".repeat(37);
  assert.equal(estimateMessageTokens(user(text)), MESSAGE_OVERHEAD_TOKENS + 10);
  assert.equal(estimateMessagesTokens([]), 0);
  assert.equal(
    estimateMessagesTokens([user(text), assistant("")]),
    MESSAGE_OVERHEAD_TOKENS + 10 + MESSAGE_OVERHEAD_TOKENS,
  );
});

test("tool blocks contribute more than their names alone", () => {
  const estimate = estimateMessageTokens(toolCall("call_1"));
  assert.ok(estimate > MESSAGE_OVERHEAD_TOKENS + 8);
});

test("findSafeSplit keeps the requested tail", () => {
  const messages = Array.from({ length: 10 }, (_value, index) => user(`m${index}`));
  assert.equal(findSafeSplit(messages, 4), 6);
  assert.equal(findSafeSplit(messages, 1), 9);
  assert.equal(findSafeSplit(messages, 100), 0);
});

test("findSafeSplit never starts the tail with an orphaned tool result", () => {
  const messages: Message[] = [
    user("start"),
    toolCall("call_1"),
    toolResult("call_1"),
    assistant("done"),
    user("next"),
    assistant("ok"),
  ];

  // A naive keep of 4 would split at index 2 (the tool result).
  assert.equal(findSafeSplit(messages, 4), 1);
});

test("findSafeSplit keeps at least one message", () => {
  const messages = [user("only")];
  assert.equal(findSafeSplit(messages, 0), 0);
  assert.equal(findSafeSplit(messages, 6), 0);
});

test("compaction triggers at 75% of the context limit", () => {
  const messages = Array.from({ length: 8 }, (_value, index) => user(`${index}${"x".repeat(40)}`));

  assert.equal(shouldCompact(messages, 10_000, undefined), false);
  // estimate ~ 8 * (4 + 11) = 120 tokens; 75% of 100 is 75.
  assert.equal(shouldCompact(messages, 100, undefined), true);
});

test("provider-reported input tokens can trigger compaction", () => {
  const messages = Array.from({ length: 8 }, () => user("short"));
  assert.equal(shouldCompact(messages, 1_000, undefined), false);
  assert.equal(shouldCompact(messages, 1_000, 900), true);
});

test("compaction stays off below the retained tail size", () => {
  const messages = Array.from({ length: 7 }, () => user("x".repeat(100)));
  assert.equal(shouldCompact(messages, 1, undefined, 6), false);
  assert.equal(shouldCompact(messages, 0, 1_000_000), false);
});
