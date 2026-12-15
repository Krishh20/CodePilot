import assert from "node:assert/strict";
import test from "node:test";
import { createTuiState, formatToolDetail, reduceTui, type TuiState } from "./state.js";

function submit(state: TuiState, prompt: string): TuiState {
  return reduceTui(state, { type: "submit", prompt });
}

test("submit adds a user entry and enters the running state", () => {
  const state = submit(createTuiState(), "  hello  ");

  assert.equal(state.status, "running");
  assert.equal(state.input, "");
  assert.equal(state.entries.length, 1);
  assert.deepEqual(state.entries[0], { id: 1, kind: "user", text: "hello" });
});

test("blank submissions are ignored", () => {
  const state = submit(createTuiState(), "   ");
  assert.deepEqual(state, createTuiState());
});

test("text deltas accumulate into one streaming assistant entry", () => {
  let state = submit(createTuiState(), "hello");
  state = reduceTui(state, { type: "text_delta", text: "Hel" });
  state = reduceTui(state, { type: "text_delta", text: "lo" });

  assert.equal(state.entries.length, 2);
  assert.deepEqual(state.entries[1], {
    id: 2,
    kind: "assistant",
    text: "Hello",
    streaming: true,
  });
});

test("tool entries close the current text stream and update on completion", () => {
  let state = submit(createTuiState(), "read");
  state = reduceTui(state, { type: "text_delta", text: "Reading." });
  state = reduceTui(state, {
    type: "tool_start",
    id: "call_1",
    name: "read",
    input: { path: "README.md" },
  });

  const assistant = state.entries[1];
  assert.equal(assistant?.kind, "assistant");
  if (assistant?.kind === "assistant") assert.equal(assistant.streaming, false);

  const tool = state.entries[2];
  assert.equal(tool?.kind, "tool");
  if (tool?.kind === "tool") {
    assert.equal(tool.status, "running");
    assert.equal(tool.callId, "call_1");
    assert.equal(tool.detail, '{"path":"README.md"}');
  }

  state = reduceTui(state, {
    type: "tool_end",
    id: "call_1",
    name: "read",
    content: "# code_ai\n",
    isError: false,
  });

  const finished = state.entries[2];
  assert.equal(finished?.kind, "tool");
  if (finished?.kind === "tool") {
    assert.equal(finished.status, "done");
    assert.equal(finished.output, "# code_ai\n");
  }
});

test("text after a tool starts a new assistant entry", () => {
  let state = submit(createTuiState(), "go");
  state = reduceTui(state, { type: "tool_start", id: "c1", name: "ls", input: {} });
  state = reduceTui(state, { type: "text_delta", text: "Done." });

  assert.equal(state.entries.length, 3);
  assert.equal(state.entries[2]?.kind, "assistant");
});

test("done records usage and returns to idle", () => {
  let state = submit(createTuiState(), "hello");
  state = reduceTui(state, { type: "text_delta", text: "Hi" });
  state = reduceTui(state, {
    type: "done",
    turns: 2,
    usage: { inputTokens: 10, outputTokens: 4 },
  });

  assert.equal(state.status, "idle");
  assert.equal(state.turns, 2);
  assert.deepEqual(state.usage, { inputTokens: 10, outputTokens: 4 });
  const assistant = state.entries[1];
  assert.equal(assistant?.kind, "assistant");
  if (assistant?.kind === "assistant") assert.equal(assistant.streaming, false);
});

test("errors and interruptions close the stream and return to idle", () => {
  const errored = reduceTui(submit(createTuiState(), "x"), {
    type: "error",
    message: "boom",
  });
  assert.equal(errored.status, "idle");
  assert.deepEqual(errored.entries.at(-1), {
    id: 2,
    kind: "info",
    text: "boom",
    tone: "error",
  });

  const interrupted = reduceTui(submit(createTuiState(), "x"), { type: "interrupted" });
  assert.equal(interrupted.status, "idle");
  assert.deepEqual(interrupted.entries.at(-1), {
    id: 2,
    kind: "info",
    text: "Interrupted.",
    tone: "info",
  });
});

test("input and reset actions update the editable state", () => {
  let state = reduceTui(createTuiState(), { type: "input", value: "/help" });
  assert.equal(state.input, "/help");

  state = reduceTui(state, { type: "submit", prompt: "/help" });
  state = reduceTui(state, { type: "reset" });
  assert.equal(state.input, "");
  assert.equal(state.entries.length, 0);
  assert.equal(state.nextId, 2);
});

test("tool detail is bounded", () => {
  const detail = formatToolDetail({ text: "x".repeat(500) });
  assert.ok(detail.length <= 120);
  assert.ok(detail.endsWith("..."));
  assert.equal(formatToolDetail({ path: "a" }), '{"path":"a"}');
});
