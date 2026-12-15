import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { render } from "ink-testing-library";
import { createElement } from "react";
import { parseArgs } from "../cli/args.js";
import { createSessionPermissionManager } from "../permissions/index.js";
import { createMockProvider } from "../providers/mock.js";
import { type AgentRuntime, createAgentRuntime } from "../runtime.js";
import { TuiApp } from "./app.js";
import { PermissionBroker } from "./permission.js";

const denyPrompt = {
  ask() {
    return { type: "deny" as const, reason: "not expected" };
  },
};

async function makeRuntime(autoSession = false): Promise<{ runtime: AgentRuntime; root: string }> {
  const root = await mkdtemp(join(tmpdir(), "code-ai-tui-"));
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

async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test("the TUI renders a streamed mock reply from an initial prompt", async () => {
  const { runtime, root } = await makeRuntime();
  try {
    const instance = render(
      createElement(TuiApp, {
        runtime,
        permissions: createSessionPermissionManager(denyPrompt),
        broker: new PermissionBroker(),
        initialPrompt: "hello",
      }),
    );

    await waitFor(() => instance.lastFrame()?.includes("[mock] hello") === true, "the mock reply");
    const frame = instance.lastFrame() ?? "";
    assert.match(frame, /> hello/);
    assert.match(frame, /mock\/mock-echo/);

    instance.unmount();
    instance.cleanup();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the TUI shows a permission modal and continues after denial", async () => {
  const { runtime, root } = await makeRuntime();
  try {
    runtime.provider = createMockProvider([
      {
        events: [
          { type: "tool_call_start", id: "call_1", name: "bash" },
          {
            type: "tool_call_end",
            id: "call_1",
            args: JSON.stringify({ command: "echo hello" }),
          },
          { type: "finish", reason: "tool_calls" },
        ],
      },
      {
        events: [
          { type: "text_delta", text: "Continuing without the tool.\n" },
          { type: "finish", reason: "stop" },
        ],
      },
    ]);

    const broker = new PermissionBroker();
    const instance = render(
      createElement(TuiApp, {
        runtime,
        permissions: createSessionPermissionManager(broker),
        broker,
        initialPrompt: "run the command",
      }),
    );

    await waitFor(
      () => instance.lastFrame()?.includes("Permission required: bash") === true,
      "the permission modal",
    );
    assert.match(instance.lastFrame() ?? "", /\[y\].*allow once/);

    instance.stdin.write("n");

    await waitFor(
      () => instance.lastFrame()?.includes("Continuing without the tool.") === true,
      "the follow-up turn",
    );
    assert.match(instance.lastFrame() ?? "", /Permission denied/);

    instance.unmount();
    instance.cleanup();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the TUI compacts long history, shows a notice, and records it", async () => {
  const { runtime, root } = await makeRuntime(true);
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
      role: index % 2 === 0 ? ("user" as const) : ("assistant" as const),
      content: [{ type: "text" as const, text: `m${index} ${"x".repeat(100)}` }],
    }));

    const instance = render(
      createElement(TuiApp, {
        runtime,
        permissions: createSessionPermissionManager(denyPrompt),
        broker: new PermissionBroker(),
        initialPrompt: "go on",
      }),
    );

    await waitFor(
      () => instance.lastFrame()?.includes("Context compacted") === true,
      "the compaction notice",
    );
    await waitFor(
      () => instance.lastFrame()?.includes("fresh answer") === true,
      "the follow-up answer",
    );
    await waitFor(() => instance.lastFrame()?.includes("1 turn") === true, "the completed turn");

    instance.unmount();
    instance.cleanup();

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

test("the TUI handles slash commands from typed input", async () => {
  const { runtime, root } = await makeRuntime();
  try {
    const instance = render(
      createElement(TuiApp, {
        runtime,
        permissions: createSessionPermissionManager(denyPrompt),
        broker: new PermissionBroker(),
      }),
    );

    instance.stdin.write("/help");
    await waitFor(() => instance.lastFrame()?.includes("/help") === true, "typed input");
    instance.stdin.write("\r");

    await waitFor(() => instance.lastFrame()?.includes("Commands:") === true, "the help text");
    assert.match(instance.lastFrame() ?? "", /\/permissions/);

    instance.unmount();
    instance.cleanup();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
