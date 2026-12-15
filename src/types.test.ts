import assert from "node:assert/strict";
import test from "node:test";
import { getTextContent, type Message } from "./types.js";

test("getTextContent joins text blocks and ignores tool blocks", () => {
  const message: Message = {
    role: "assistant",
    content: [
      { type: "text", text: "first" },
      { type: "tool_use", id: "call_1", name: "read", input: { path: "a.txt" } },
      { type: "text", text: "second" },
    ],
  };
  assert.equal(getTextContent(message), "first\nsecond");
});

test("getTextContent returns an empty string when there is no text", () => {
  assert.equal(getTextContent({ role: "user", content: [] }), "");
});
