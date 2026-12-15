import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { abortError, CodeAiError, isAbortError } from "../errors.js";
import { PrintPermissionManager, readOnlyPermissions } from "../permissions/index.js";
import type { PermissionManager, PermissionRequest } from "../permissions/types.js";
import { createMockProvider } from "../providers/mock.js";
import { ReadTool, type Tool } from "../tools/index.js";
import type { Message, StreamEvent } from "../types.js";
import { runAgent } from "./loop.js";
import type { AgentEvent } from "./types.js";

async function collect(events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const collected: AgentEvent[] = [];
  for await (const event of events) collected.push(event);
  return collected;
}

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function toolTurn(
  id: string,
  name: string,
  args: unknown,
  signature?: string,
): { events: readonly StreamEvent[] } {
  const raw = JSON.stringify(args);
  return {
    events: [
      { type: "tool_call_start", id, name },
      { type: "tool_call_delta", id, argsDelta: raw },
      {
        type: "tool_call_end",
        id,
        args: raw,
        ...(signature !== undefined ? { signature } : {}),
      },
      { type: "finish", reason: "tool_calls" },
    ],
  };
}

function textTurn(
  text: string,
  usage?: { inputTokens: number; outputTokens: number },
): {
  events: readonly StreamEvent[];
} {
  return {
    events: [
      { type: "text_delta", text },
      ...(usage !== undefined ? [{ type: "usage" as const, usage }] : []),
      { type: "finish", reason: "stop" },
    ],
  };
}

function fakeTool(name: string, execute: Tool["execute"], overrides: Partial<Tool> = {}): Tool {
  return {
    name,
    description: `${name} tool`,
    inputSchema: { type: "object", properties: {} },
    mutating: false,
    execute,
    ...overrides,
  };
}

function findEvent<T extends AgentEvent["type"]>(
  events: readonly AgentEvent[],
  type: T,
): Extract<AgentEvent, { type: T }> {
  const event = events.find((candidate) => candidate.type === type);
  if (event === undefined || event.type !== type) {
    assert.fail(`expected a ${type} event`);
  }
  return event as Extract<AgentEvent, { type: T }>;
}

test("executes a read call and feeds the result into the next turn", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-loop-"));
  try {
    await writeFile(join(dir, "note.txt"), "hello tool\n");

    const provider = createMockProvider([
      toolTurn("call-1", "read", { path: "note.txt" }, "sig-1"),
      textTurn("The note says hello.", { inputTokens: 10, outputTokens: 4 }),
    ]);

    const events = await collect(
      runAgent({
        provider,
        model: "mock-echo",
        messages: [user("read the note")],
        tools: [new ReadTool()],
        cwd: dir,
      }),
    );

    const toolStart = findEvent(events, "tool_start");
    assert.equal(toolStart.name, "read");
    assert.deepEqual(toolStart.input, { path: "note.txt" });

    const toolEnd = findEvent(events, "tool_end");
    assert.equal(toolEnd.isError, false);
    assert.match(toolEnd.content, /hello tool/);

    assert.equal(provider.requests.length, 2);
    const followup = provider.requests[1];
    if (followup === undefined) assert.fail("expected a follow-up request");
    assert.equal(followup.messages.length, 3);

    const toolUse = followup.messages[1]?.content[0];
    if (toolUse?.type !== "tool_use") assert.fail("expected a tool_use block");
    assert.equal(toolUse.name, "read");
    assert.equal(toolUse.signature, "sig-1");
    assert.deepEqual(toolUse.input, { path: "note.txt" });

    const toolResult = followup.messages[2]?.content[0];
    if (toolResult?.type !== "tool_result") assert.fail("expected a tool_result block");
    assert.equal(toolResult.toolUseId, "call-1");
    assert.equal(toolResult.name, "read");
    assert.match(toolResult.content, /hello tool/);
    assert.equal(toolResult.isError, undefined);

    const done = findEvent(events, "done");
    assert.equal(done.stopReason, "completed");
    assert.equal(done.turns, 2);
    assert.equal(done.text, "The note says hello.");
    assert.deepEqual(done.usage, { inputTokens: 10, outputTokens: 4 });
    assert.equal(done.messages.length, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("assembles arguments streamed in fragments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-loop-"));
  try {
    await writeFile(join(dir, "frag.txt"), "fragmented\n");
    const provider = createMockProvider([
      {
        events: [
          { type: "tool_call_start", id: "call-1", name: "read" },
          { type: "tool_call_delta", id: "call-1", argsDelta: '{"path":' },
          { type: "tool_call_delta", id: "call-1", argsDelta: '"frag.txt"}' },
          { type: "tool_call_end", id: "call-1", args: "" },
          { type: "finish", reason: "tool_calls" },
        ],
      },
      textTurn("done"),
    ]);

    const events = await collect(
      runAgent({
        provider,
        model: "mock-echo",
        messages: [user("read it")],
        tools: [new ReadTool()],
        cwd: dir,
      }),
    );

    const toolEnd = findEvent(events, "tool_end");
    assert.equal(toolEnd.isError, false);
    assert.match(toolEnd.content, /fragmented/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("denies a mutating tool without --yolo and still finishes the turn", async () => {
  let executed = false;
  const bash = fakeTool(
    "bash",
    async () => {
      executed = true;
      return { content: "ran" };
    },
    { mutating: true },
  );
  const provider = createMockProvider([
    toolTurn("call-1", "bash", { command: "touch file" }),
    textTurn("I could not run that."),
  ]);

  const events = await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [user("touch a file")],
      tools: [bash],
      permissions: new PrintPermissionManager(false),
    }),
  );

  assert.equal(executed, false);
  const toolEnd = findEvent(events, "tool_end");
  assert.equal(toolEnd.isError, true);
  assert.match(toolEnd.content, /Permission denied/);
  assert.match(toolEnd.content, /--yolo/);

  const done = findEvent(events, "done");
  assert.equal(done.stopReason, "completed");
  assert.equal(done.text, "I could not run that.");
});

test("allows a mutating tool with --yolo", async () => {
  let received: unknown;
  const bash = fakeTool(
    "bash",
    async (input) => {
      received = input;
      return { content: "ran" };
    },
    { mutating: true },
  );
  const provider = createMockProvider([
    toolTurn("call-1", "bash", { command: "touch file" }),
    textTurn("Ran it."),
  ]);

  const events = await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [user("touch a file")],
      tools: [bash],
      permissions: new PrintPermissionManager(true),
    }),
  );

  assert.deepEqual(received, { command: "touch file" });
  const toolEnd = findEvent(events, "tool_end");
  assert.equal(toolEnd.isError, false);
  assert.equal(toolEnd.content, "ran");
});

test("passes tool details to the permission manager", async () => {
  let seen: PermissionRequest | undefined;
  const permissions: PermissionManager = {
    check(request) {
      seen = request;
      return { type: "deny", reason: "not now" };
    },
  };
  const bash = fakeTool("bash", async () => ({ content: "ran" }), {
    mutating: true,
    description: "Run a shell command.",
  });
  const provider = createMockProvider([
    toolTurn("call-1", "bash", { command: "echo hi" }),
    textTurn("Denied."),
  ]);

  await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [user("go")],
      tools: [bash],
      permissions,
    }),
  );

  assert.deepEqual(seen, {
    toolName: "bash",
    mutating: true,
    input: { command: "echo hi" },
    description: "Run a shell command.",
  });
});

test("denies mutating tools when no permission manager is supplied", async () => {
  let executed = false;
  const bash = fakeTool(
    "bash",
    async () => {
      executed = true;
      return { content: "ran" };
    },
    { mutating: true },
  );
  const provider = createMockProvider([
    toolTurn("call-1", "bash", { command: "echo hi" }),
    textTurn("Denied."),
  ]);

  const events = await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [user("go")],
      tools: [bash],
      permissions: readOnlyPermissions,
    }),
  );

  assert.equal(executed, false);
  const toolEnd = findEvent(events, "tool_end");
  assert.equal(toolEnd.isError, true);
  assert.match(toolEnd.content, /no approval handler/);
});

test("reports unknown tools without crashing", async () => {
  const read = fakeTool("read", async () => ({ content: "ok" }));
  const provider = createMockProvider([
    toolTurn("call-1", "missing", { anything: true }),
    textTurn("I do not know that tool."),
  ]);

  const events = await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [user("use the missing tool")],
      tools: [read],
    }),
  );

  const toolEnd = findEvent(events, "tool_end");
  assert.equal(toolEnd.isError, true);
  assert.match(toolEnd.content, /Unknown tool 'missing'/);
  assert.match(toolEnd.content, /read/);
});

test("reports invalid tool arguments without executing the tool", async () => {
  let executed = false;
  const echo = fakeTool("echo", async () => {
    executed = true;
    return { content: "ok" };
  });
  const provider = createMockProvider([
    {
      events: [
        { type: "tool_call_start", id: "call-1", name: "echo" },
        { type: "tool_call_end", id: "call-1", args: "{not json" },
        { type: "finish", reason: "tool_calls" },
      ],
    },
    textTurn("Bad arguments."),
  ]);

  const events = await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [user("call echo")],
      tools: [echo],
    }),
  );

  assert.equal(executed, false);
  const toolEnd = findEvent(events, "tool_end");
  assert.equal(toolEnd.isError, true);
  assert.match(toolEnd.content, /Invalid arguments for tool 'echo'/);

  const assistant = findEvent(events, "assistant_message");
  const block = assistant.message.content[0];
  if (block?.type !== "tool_use") assert.fail("expected a tool_use block");
  assert.deepEqual(block.input, {});
});

test("executes multiple tool calls sequentially in stream order", async () => {
  const order: string[] = [];
  const first = fakeTool("first", async () => {
    order.push("first");
    return { content: "one" };
  });
  const second = fakeTool("second", async () => {
    order.push("second");
    return { content: "two" };
  });
  const provider = createMockProvider([
    {
      events: [
        { type: "tool_call_start", id: "call-1", name: "first" },
        { type: "tool_call_end", id: "call-1", args: "{}" },
        { type: "tool_call_start", id: "call-2", name: "second" },
        { type: "tool_call_end", id: "call-2", args: "{}" },
        { type: "finish", reason: "tool_calls" },
      ],
    },
    textTurn("Both done."),
  ]);

  const events = await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [user("run both")],
      tools: [first, second],
    }),
  );

  assert.deepEqual(order, ["first", "second"]);
  const toolEnds = events.filter((event) => event.type === "tool_end");
  assert.deepEqual(
    toolEnds.map((event) => event.name),
    ["first", "second"],
  );

  const followup = provider.requests[1];
  if (followup === undefined) assert.fail("expected a follow-up request");
  const names = followup.messages[1]?.content.map((block) =>
    block.type === "tool_use" ? block.name : "",
  );
  assert.deepEqual(names, ["first", "second"]);
});

test("converts a thrown tool error into an error result", async () => {
  const broken = fakeTool("broken", async () => {
    throw new Error("kaboom");
  });
  const provider = createMockProvider([toolTurn("call-1", "broken", {}), textTurn("It failed.")]);

  const events = await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [user("break it")],
      tools: [broken],
    }),
  );

  const toolEnd = findEvent(events, "tool_end");
  assert.equal(toolEnd.isError, true);
  assert.match(toolEnd.content, /kaboom/);
  assert.equal(findEvent(events, "done").stopReason, "completed");
});

test("stops at maxTurns and reports it", async () => {
  let executions = 0;
  const loop = fakeTool("loop", async () => {
    executions += 1;
    return { content: "again" };
  });
  const provider = createMockProvider([
    toolTurn("call-1", "loop", {}),
    toolTurn("call-2", "loop", {}),
    textTurn("never reached"),
  ]);

  const events = await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [user("loop forever")],
      tools: [loop],
      maxTurns: 2,
    }),
  );

  assert.equal(executions, 2);
  assert.equal(provider.requests.length, 2);

  const done = findEvent(events, "done");
  assert.equal(done.stopReason, "max_turns");
  assert.equal(done.turns, 2);
  assert.equal(done.messages.length, 5);

  const last = done.messages.at(-1)?.content[0];
  if (last?.type !== "tool_result") assert.fail("expected a final tool result");
  assert.equal(last.content, "again");
});

test("propagates an abort raised during tool execution", async () => {
  const aborting = fakeTool("abort", async () => {
    throw abortError();
  });
  const provider = createMockProvider([toolTurn("call-1", "abort", {})]);

  await assert.rejects(
    collect(
      runAgent({
        provider,
        model: "mock-echo",
        messages: [user("abort")],
        tools: [aborting],
      }),
    ),
    isAbortError,
  );
});

test("rejects an incomplete tool call", async () => {
  const provider = createMockProvider([
    {
      events: [
        { type: "tool_call_start", id: "call-1", name: "read" },
        { type: "tool_call_delta", id: "call-1", argsDelta: '{"path":' },
        { type: "finish", reason: "tool_calls" },
      ],
    },
  ]);

  await assert.rejects(
    collect(
      runAgent({
        provider,
        model: "mock-echo",
        messages: [user("go")],
        tools: [new ReadTool()],
      }),
    ),
    (error: unknown) => error instanceof CodeAiError && error.code === "malformed_tool_call",
  );
});

test("rejects tool_calls finishes without any tool calls when tools exist", async () => {
  const provider = createMockProvider([{ events: [{ type: "finish", reason: "tool_calls" }] }]);

  await assert.rejects(
    collect(
      runAgent({
        provider,
        model: "mock-echo",
        messages: [user("go")],
        tools: [new ReadTool()],
      }),
    ),
    (error: unknown) =>
      error instanceof CodeAiError &&
      error.code === "malformed_tool_call" &&
      /emitted no tool calls/.test(error.message),
  );
});

test("rejects duplicate tool names", async () => {
  const first = fakeTool("same", async () => ({ content: "a" }));
  const second = fakeTool("same", async () => ({ content: "b" }));
  const provider = createMockProvider();

  await assert.rejects(
    collect(
      runAgent({
        provider,
        model: "mock-echo",
        messages: [user("go")],
        tools: [first, second],
      }),
    ),
    (error: unknown) => error instanceof CodeAiError && error.code === "duplicate_tool",
  );
});

test("rejects an invalid turn budget", async () => {
  const provider = createMockProvider();

  for (const maxTurns of [0, -1, 1.5]) {
    await assert.rejects(
      collect(runAgent({ provider, model: "mock-echo", messages: [user("go")], maxTurns })),
      (error: unknown) => error instanceof CodeAiError && error.code === "invalid_max_turns",
    );
  }
});

test("treats a throwing permission manager as a tool failure", async () => {
  const broken: PermissionManager = {
    check() {
      throw new Error("policy offline");
    },
  };
  const tool = fakeTool("read", async () => ({ content: "ok" }));
  const provider = createMockProvider([toolTurn("call-1", "read", {}), textTurn("No.")]);

  const events = await collect(
    runAgent({
      provider,
      model: "mock-echo",
      messages: [user("go")],
      tools: [tool],
      permissions: broken,
    }),
  );

  const toolEnd = findEvent(events, "tool_end");
  assert.equal(toolEnd.isError, true);
  assert.match(toolEnd.content, /policy offline/);
});
