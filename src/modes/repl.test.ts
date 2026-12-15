import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { parseArgs } from "../cli/args.js";
import { createSessionPermissionManager, type PermissionPrompter } from "../permissions/index.js";
import { createMockProvider, type MockProvider } from "../providers/mock.js";
import { type AgentRuntime, createAgentRuntime } from "../runtime.js";
import { createConsoleReplIO, createReplPrompter, type ReplIO, runRepl } from "./repl.js";

class ScriptedReplIO implements ReplIO {
  readonly prompts: string[] = [];
  output = "";
  errors = "";
  closed = false;
  private readonly lines: Array<string | undefined>;

  constructor(lines: Array<string | undefined>) {
    this.lines = [...lines];
  }

  async read(prompt: string): Promise<string | undefined> {
    this.prompts.push(prompt);
    return this.lines.shift();
  }

  write(text: string): void {
    this.output += text;
  }

  error(text: string): void {
    this.errors += text;
  }

  close(): void {
    this.closed = true;
  }
}

const neverPrompt: PermissionPrompter = {
  ask() {
    throw new Error("permission prompt was not expected");
  },
};

async function makeRuntime(autoSession = true): Promise<{ runtime: AgentRuntime; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "code-ai-repl-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  await mkdir(cwd, { recursive: true });

  const runtime = await createAgentRuntime(parseArgs(["--provider", "mock"]), {
    cwd,
    homeDir: home,
    env: { CODE_AI_PROVIDER: "mock" },
    autoSession,
  });

  return { runtime, root };
}

test("runs prompts, reuses history, and persists the session", async () => {
  const { runtime, root } = await makeRuntime();
  const io = new ScriptedReplIO(["first", "second", undefined]);
  const permissions = createSessionPermissionManager(neverPrompt);
  try {
    const code = await runRepl({ runtime, permissions, io });

    assert.equal(code, 0);
    assert.match(io.output, /code_ai REPL — mock\/mock-echo/);
    assert.match(io.output, /\[mock\] first/);
    assert.match(io.output, /\[mock\] second/);
    assert.equal(io.errors, "");

    const provider = runtime.provider as MockProvider;
    assert.equal(provider.requests.length, 2);
    assert.equal(provider.requests[1]?.messages.length, 3);

    assert.notEqual(runtime.sessionId, undefined);
    assert.notEqual(runtime.store, undefined);
    const loaded = await runtime.store?.load(runtime.sessionId ?? "");
    assert.equal(loaded?.messages.length, 4);
    assert.deepEqual(
      loaded?.messages.map((message) => message.role),
      ["user", "assistant", "user", "assistant"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("slash commands render reports and exit without calling the model", async () => {
  const { runtime, root } = await makeRuntime();
  const io = new ScriptedReplIO(["/help", "/session", "/tools", "/permissions", "/exit"]);
  try {
    const code = await runRepl({
      runtime,
      permissions: createSessionPermissionManager(neverPrompt),
      io,
    });

    assert.equal(code, 0);
    assert.match(io.output, /Commands:/);
    assert.match(io.output, /Session: /);
    assert.match(io.output, /read \(read-only\)/);
    assert.match(io.output, /No session permission grants/);
    assert.equal(io.errors, "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("/new starts a fresh persistent session and clears history", async () => {
  const { runtime, root } = await makeRuntime();
  const io = new ScriptedReplIO(["/new", "hello", undefined]);
  const original = runtime.sessionId;
  try {
    const code = await runRepl({
      runtime,
      permissions: createSessionPermissionManager(neverPrompt),
      io,
    });

    assert.equal(code, 0);
    const match = /Started session ([A-Za-z0-9._-]+)\./.exec(io.output);
    assert.notEqual(match, null);
    const fresh = match?.[1] ?? "";
    assert.notEqual(fresh, original);

    const loaded = await runtime.store?.load(fresh);
    assert.equal(loaded?.messages.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unknown commands report an error and keep the REPL alive", async () => {
  const { runtime, root } = await makeRuntime();
  const io = new ScriptedReplIO(["/wat", undefined]);
  try {
    assert.equal(
      await runRepl({
        runtime,
        permissions: createSessionPermissionManager(neverPrompt),
        io,
      }),
      0,
    );
    assert.match(io.errors, /Unknown command '\/wat'/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an already-aborted signal stops before reading", async () => {
  const { runtime, root } = await makeRuntime();
  const io = new ScriptedReplIO([]);
  const controller = new AbortController();
  controller.abort();
  try {
    assert.equal(
      await runRepl({
        runtime,
        permissions: createSessionPermissionManager(neverPrompt),
        io,
        signal: controller.signal,
      }),
      0,
    );
    assert.match(io.errors, /interrupted/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the prompter maps answers to permission decisions", async () => {
  const io = new ScriptedReplIO(["a", "yes", "n", "what", undefined]);
  const prompter = createReplPrompter(io);
  const request = {
    toolName: "bash",
    mutating: true,
    input: { command: "npm test" },
    description: "Run a shell command.",
  };

  assert.deepEqual(await prompter.ask(request), { type: "allow_session" });
  assert.deepEqual(await prompter.ask(request), { type: "allow" });
  assert.deepEqual(await prompter.ask(request), { type: "deny" });
  assert.deepEqual(await prompter.ask(request), {
    type: "deny",
    reason: "Tool 'bash' was not approved.",
  });
  assert.deepEqual(await prompter.ask(request), {
    type: "deny",
    reason: "Tool 'bash' was not approved.",
  });
  assert.match(io.prompts[0] ?? "", /Permission required: bash/);
  assert.match(io.prompts[0] ?? "", /npm test/);
});

test("a mock provider script can drive REPL turns", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-repl-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  await mkdir(cwd, { recursive: true });
  const cli = parseArgs(["--provider", "mock"]);
  const runtime = await createAgentRuntime(cli, {
    cwd,
    homeDir: home,
    env: { CODE_AI_PROVIDER: "mock" },
    autoSession: false,
  });
  // Replace the provider so the run is deterministic without touching disk.
  runtime.provider = createMockProvider([
    {
      events: [
        { type: "text_delta", text: "one\n" },
        { type: "finish", reason: "stop" },
      ],
    },
  ]);
  const io = new ScriptedReplIO(["hello", undefined]);
  try {
    assert.equal(
      await runRepl({
        runtime,
        permissions: createSessionPermissionManager(neverPrompt),
        io,
      }),
      0,
    );
    assert.match(io.output, /one/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("compaction replaces history and records the summary in the session", async () => {
  const { runtime, root } = await makeRuntime();
  try {
    runtime.provider = createMockProvider([
      {
        events: [
          { type: "text_delta", text: "Summary of earlier work." },
          { type: "finish", reason: "stop" },
        ],
      },
      {
        events: [
          { type: "text_delta", text: "fresh answer\n" },
          { type: "finish", reason: "stop" },
        ],
      },
    ]);
    runtime.contextLimit = 100;
    runtime.history = Array.from({ length: 9 }, (_value, index) => ({
      role: index % 2 === 0 ? "user" : "assistant",
      content: [{ type: "text", text: `m${index} ${"x".repeat(100)}` }],
    }));
    const io = new ScriptedReplIO(["go on", undefined]);

    const code = await runRepl({
      runtime,
      permissions: createSessionPermissionManager(neverPrompt),
      io,
    });

    assert.equal(code, 0);
    assert.match(io.errors, /\[compaction\] summarized 4 messages: \d+ → \d+ tokens/);
    assert.match(io.output, /fresh answer/);

    const loaded = await runtime.store?.load(runtime.sessionId ?? "");
    assert.ok(loaded);
    assert.equal(loaded?.messages.length, 8);
    assert.match(
      loaded?.messages[0]?.content[0]?.type === "text" ? loaded.messages[0].content[0].text : "",
      /^\[Previous conversation summary\]: Summary of earlier work\./,
    );
    assert.equal(loaded?.messages.at(-1)?.role, "assistant");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function fakeTty(): PassThrough & { isTTY: boolean } {
  const stream = new PassThrough() as PassThrough & { isTTY: boolean };
  stream.isTTY = true;
  return stream;
}

test("cancelRead settles a pending console question", async () => {
  const input = fakeTty();
  const output = fakeTty();
  const io = createConsoleReplIO({ input, output, error: new PassThrough() });

  try {
    const reading = io.read("code_ai> ");
    io.cancelRead?.();
    assert.equal(await reading, undefined);
  } finally {
    io.close?.();
  }
});

test("close settles a pending console question instead of hanging", async () => {
  const input = fakeTty();
  const output = fakeTty();
  const io = createConsoleReplIO({ input, output, error: new PassThrough() });

  const reading = io.read("code_ai> ");
  io.close?.();
  assert.equal(await reading, undefined);
});

test("an aborted turn signal settles a pending console question", async () => {
  const input = fakeTty();
  const output = fakeTty();
  const io = createConsoleReplIO({ input, output, error: new PassThrough() });

  const turn = new AbortController();
  io.setSignal?.(turn.signal);
  try {
    const reading = io.read("code_ai> ");
    turn.abort();
    assert.equal(await reading, undefined);
  } finally {
    io.setSignal?.(undefined);
    io.close?.();
  }
});

test("idle Ctrl+C cancels the read and ends the REPL", async () => {
  const { runtime, root } = await makeRuntime(false);
  let interrupt: (() => void) | undefined;
  const lines: Array<string | undefined> = [];
  let reads = 0;
  const io: ReplIO = {
    read: async () => {
      reads += 1;
      interrupt?.();
      return lines.shift();
    },
    write: () => undefined,
    error: () => undefined,
    onInterrupt: (handler) => {
      interrupt = handler;
      return () => {
        interrupt = undefined;
      };
    },
  };

  try {
    assert.equal(
      await runRepl({
        runtime,
        permissions: createSessionPermissionManager(neverPrompt),
        io,
      }),
      0,
    );
    assert.equal(reads, 1);
    assert.equal(interrupt, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
