import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { abortError, CodeAiError } from "../errors.js";
import { PrintPermissionManager } from "../permissions/index.js";
import { createMockProvider } from "../providers/mock.js";
import type { Provider } from "../providers/types.js";
import { SessionStore } from "../session/index.js";
import { ReadTool, type Tool } from "../tools/index.js";
import type { Message, StreamEvent } from "../types.js";
import { type CompactionEvent, runPrint } from "./print.js";

function capture(): {
  io: { stdout: (text: string) => void; stderr: (text: string) => void };
  out: () => string;
  err: () => string;
} {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    out: () => stdout,
    err: () => stderr,
  };
}

test("streams the reply and adds a trailing newline", async () => {
  const provider = createMockProvider([
    {
      events: [
        { type: "text_delta", text: "Hello" },
        { type: "text_delta", text: " world" },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);
  const output = capture();

  const code = await runPrint({ provider, model: "mock-echo", prompt: "hi" }, output.io);

  assert.equal(code, 0);
  assert.equal(output.out(), "Hello world\n");
  assert.equal(output.err(), "");
});

test("does not duplicate an existing trailing newline", async () => {
  const provider = createMockProvider([
    {
      events: [
        { type: "text_delta", text: "Hi\n" },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);
  const output = capture();

  const code = await runPrint({ provider, model: "mock-echo", prompt: "hi" }, output.io);

  assert.equal(code, 0);
  assert.equal(output.out(), "Hi\n");
});

test("sends the prompt as a user message", async () => {
  const provider = createMockProvider();
  const output = capture();

  await runPrint(
    {
      provider,
      model: "mock-echo",
      prompt: "say hello",
      system: "Be brief.",
      maxTokens: 64,
    },
    output.io,
  );

  const request = provider.requests[0];
  if (request === undefined) assert.fail("expected a provider request");
  assert.equal(request.system, "Be brief.");
  assert.equal(request.maxTokens, 64);
  assert.deepEqual(request.messages, [
    { role: "user", content: [{ type: "text", text: "say hello" }] },
  ]);
});

test("reports provider errors with exit code 2", async () => {
  const provider: Provider = {
    id: "mock",
    label: "Failing",
    // biome-ignore lint/correctness/useYield: this stream fails before yielding
    async *stream(): AsyncGenerator<StreamEvent, void, void> {
      throw new CodeAiError("provider exploded", { code: "provider_failure" });
    },
  };
  const output = capture();

  const code = await runPrint({ provider, model: "mock-echo", prompt: "hi" }, output.io);

  assert.equal(code, 2);
  assert.equal(output.out(), "");
  assert.equal(output.err(), "code_ai: provider exploded\n");
});

test("reports unexpected errors with exit code 1", async () => {
  const provider: Provider = {
    id: "mock",
    label: "Failing",
    // biome-ignore lint/correctness/useYield: this stream fails before yielding
    async *stream(): AsyncGenerator<StreamEvent, void, void> {
      throw new Error("boom");
    },
  };
  const output = capture();

  const code = await runPrint({ provider, model: "mock-echo", prompt: "hi" }, output.io);

  assert.equal(code, 1);
  assert.equal(output.err(), "code_ai: boom\n");
});

test("logs tool activity to stderr and keeps the reply on stdout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-print-"));
  try {
    await writeFile(join(dir, "note.txt"), "print tool\n");
    const provider = createMockProvider([
      {
        events: [
          { type: "tool_call_start", id: "call-1", name: "read" },
          { type: "tool_call_end", id: "call-1", args: '{"path":"note.txt"}' },
          { type: "finish", reason: "tool_calls" },
        ],
      },
      {
        events: [
          { type: "text_delta", text: "Read it." },
          { type: "finish", reason: "stop" },
        ],
      },
    ]);
    const output = capture();

    const code = await runPrint(
      {
        provider,
        model: "mock-echo",
        prompt: "read the note",
        tools: [new ReadTool()],
        cwd: dir,
      },
      output.io,
    );

    assert.equal(code, 0);
    assert.equal(output.out(), "Read it.\n");
    assert.match(output.err(), /\[tool\] read \{"path":"note.txt"\}/);
    assert.match(output.err(), /\[tool done\] read/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("logs a denied mutating tool and keeps the turn alive", async () => {
  const bash: Tool = {
    name: "bash",
    description: "fake bash",
    inputSchema: { type: "object", properties: {} },
    mutating: true,
    async execute() {
      return { content: "should not run" };
    },
  };
  const provider = createMockProvider([
    {
      events: [
        { type: "tool_call_start", id: "call-1", name: "bash" },
        { type: "tool_call_end", id: "call-1", args: '{"command":"touch x"}' },
        { type: "finish", reason: "tool_calls" },
      ],
    },
    {
      events: [
        { type: "text_delta", text: "Denied." },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);
  const output = capture();

  const code = await runPrint(
    {
      provider,
      model: "mock-echo",
      prompt: "touch x",
      tools: [bash],
      permissions: new PrintPermissionManager(false),
    },
    output.io,
  );

  assert.equal(code, 0);
  assert.equal(output.out(), "Denied.\n");
  assert.match(output.err(), /\[tool error\] bash: Permission denied/);
});

test("returns exit code 1 when the turn budget is exhausted", async () => {
  const loop: Tool = {
    name: "loop",
    description: "fake loop",
    inputSchema: { type: "object", properties: {} },
    mutating: false,
    async execute() {
      return { content: "again" };
    },
  };
  const provider = createMockProvider([
    {
      events: [
        { type: "tool_call_start", id: "call-1", name: "loop" },
        { type: "tool_call_end", id: "call-1", args: "{}" },
        { type: "finish", reason: "tool_calls" },
      ],
    },
  ]);
  const output = capture();

  const code = await runPrint(
    {
      provider,
      model: "mock-echo",
      prompt: "loop",
      tools: [loop],
      maxTurns: 1,
    },
    output.io,
  );

  assert.equal(code, 1);
  assert.equal(output.out(), "");
  assert.match(output.err(), /reached the maximum of 1 turns/);
});

test("finishes partial output on abort and returns exit code 130", async () => {
  const provider: Provider = {
    id: "mock",
    label: "Aborting",
    async *stream(): AsyncGenerator<StreamEvent, void, void> {
      yield { type: "text_delta", text: "partial" };
      throw abortError();
    },
  };
  const output = capture();

  const code = await runPrint({ provider, model: "mock-echo", prompt: "hi" }, output.io);

  assert.equal(code, 130);
  assert.equal(output.out(), "partial\n");
  assert.equal(output.err(), "code_ai: interrupted\n");
});

test("replays history before the new prompt", async () => {
  const provider = createMockProvider();
  const output = capture();
  const history: Message[] = [
    { role: "user", content: [{ type: "text", text: "earlier" }] },
    { role: "assistant", content: [{ type: "text", text: "answer" }] },
  ];
  const recorded: Message[] = [];

  const code = await runPrint(
    {
      provider,
      model: "mock-echo",
      prompt: "next",
      history,
      onMessage: (message) => {
        recorded.push(message);
      },
    },
    output.io,
  );

  assert.equal(code, 0);
  const request = provider.requests[0];
  if (request === undefined) assert.fail("expected a provider request");
  assert.deepEqual(request.messages, [
    ...history,
    { role: "user", content: [{ type: "text", text: "next" }] },
  ]);
  assert.equal(recorded.length, 2);
  assert.deepEqual(recorded[0], {
    role: "user",
    content: [{ type: "text", text: "next" }],
  });
  assert.equal(recorded[1]?.role, "assistant");
});

test("records tool results for session persistence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-print-"));
  try {
    await writeFile(join(dir, "note.txt"), "persisted\n", "utf8");
    const provider = createMockProvider([
      {
        events: [
          { type: "tool_call_start", id: "call-1", name: "read" },
          { type: "tool_call_end", id: "call-1", args: '{"path":"note.txt"}' },
          { type: "finish", reason: "tool_calls" },
        ],
      },
      {
        events: [
          { type: "text_delta", text: "Done." },
          { type: "finish", reason: "stop" },
        ],
      },
    ]);
    const output = capture();
    const recorded: Message[] = [];

    const code = await runPrint(
      {
        provider,
        model: "mock-echo",
        prompt: "read it",
        tools: [new ReadTool()],
        cwd: dir,
        onMessage: (message) => {
          recorded.push(message);
        },
      },
      output.io,
    );

    assert.equal(code, 0);
    assert.equal(recorded.length, 4);
    assert.equal(recorded[0]?.role, "user");
    assert.equal(recorded[1]?.role, "assistant");
    assert.equal(recorded[1]?.content[0]?.type, "tool_use");
    assert.equal(recorded[2]?.role, "user");
    assert.equal(recorded[2]?.content[0]?.type, "tool_result");
    assert.equal(recorded[3]?.role, "assistant");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compacts long history, reports it on stderr, and keeps the reply on stdout", async () => {
  const provider = createMockProvider([
    {
      events: [
        { type: "text_delta", text: "Earlier work summarized." },
        { type: "usage", usage: { inputTokens: 40, outputTokens: 5 } },
        { type: "finish", reason: "stop" },
      ],
    },
    {
      events: [
        { type: "text_delta", text: "Answer.\n" },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);
  const output = capture();
  const history: Message[] = Array.from({ length: 9 }, (_value, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text: `m${index} ${"x".repeat(100)}` }],
  }));
  const compactions: CompactionEvent[] = [];

  const code = await runPrint(
    {
      provider,
      model: "mock-echo",
      prompt: "continue",
      history,
      contextLimit: 100,
      compactionKeep: 2,
      onCompaction: (event) => {
        compactions.push(event);
      },
    },
    output.io,
  );

  assert.equal(code, 0);
  assert.equal(output.out(), "Answer.\n");
  assert.match(output.err(), /\[compaction\] summarized 8 messages: \d+ → \d+ tokens/);
  assert.equal(compactions.length, 1);
  assert.equal(compactions[0]?.summary, "Earlier work summarized.");
  assert.equal(compactions[0]?.messages.length, 3);
  assert.deepEqual(provider.requests[1]?.messages, compactions[0]?.messages);
});

test("persists a compaction through the print callbacks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-print-"));
  try {
    const store = new SessionStore({ directory: join(dir, "sessions") });
    await store.create({ id: "print", cwd: dir, provider: "mock", model: "mock-echo" });
    const provider = createMockProvider([
      {
        events: [
          { type: "text_delta", text: "Earlier work summarized." },
          { type: "finish", reason: "stop" },
        ],
      },
      {
        events: [
          { type: "text_delta", text: "Answer.\n" },
          { type: "finish", reason: "stop" },
        ],
      },
    ]);
    const output = capture();
    const history: Message[] = Array.from({ length: 9 }, (_value, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `m${index} ${"x".repeat(100)}` }],
    }));

    const code = await runPrint(
      {
        provider,
        model: "mock-echo",
        prompt: "continue",
        history,
        contextLimit: 100,
        compactionKeep: 2,
        onMessage: (message) => store.appendMessage("print", message),
        onCompaction: (event) =>
          store.appendCompaction("print", {
            summary: event.summary,
            tokensBefore: event.tokensBefore,
            tokensAfter: event.tokensAfter,
            retained: [...event.messages.slice(1)],
          }),
      },
      output.io,
    );

    assert.equal(code, 0);
    const loaded = await store.load("print");
    assert.equal(loaded.messages.length, 4);
    assert.match(
      loaded.messages[0]?.content[0]?.type === "text" ? loaded.messages[0].content[0].text : "",
      /^\[Previous conversation summary\]: Earlier work summarized\./,
    );
    assert.equal(loaded.messages.at(-1)?.role, "assistant");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reports a persistence callback failure as an error", async () => {
  const provider = createMockProvider();
  const output = capture();

  const code = await runPrint(
    {
      provider,
      model: "mock-echo",
      prompt: "hi",
      onMessage: () => {
        throw new CodeAiError("session disk full", { code: "session_write_failed" });
      },
    },
    output.io,
  );

  assert.equal(code, 2);
  assert.equal(output.out(), "");
  assert.equal(output.err(), "code_ai: session disk full\n");
});
