import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseArgs } from "./cli/args.js";
import { CodeAiError } from "./errors.js";
import { createAgentRuntime } from "./runtime.js";
import { createSessionStore } from "./session/index.js";

async function temporaryProject(): Promise<{ root: string; cwd: string; home: string }> {
  const root = await mkdtemp(join(tmpdir(), "code-ai-runtime-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  await mkdir(cwd, { recursive: true });
  return { root, cwd, home };
}

test("creates an automatic session for interactive modes", async () => {
  const { root, cwd, home } = await temporaryProject();
  try {
    const runtime = await createAgentRuntime(parseArgs(["--provider", "mock"]), {
      cwd,
      homeDir: home,
      env: { CODE_AI_PROVIDER: "mock" },
      autoSession: true,
    });

    assert.equal(runtime.provider.id, "mock");
    assert.equal(runtime.model, "mock-echo");
    assert.equal(runtime.tools.length, 10);
    assert.match(runtime.system, new RegExp(escapeRegExp(cwd)));
    assert.notEqual(runtime.sessionId, undefined);
    assert.notEqual(runtime.store, undefined);
    assert.deepEqual(runtime.history, []);

    const info = await runtime.store?.load(runtime.sessionId ?? "");
    assert.equal(info?.info.cwd, cwd);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("print mode stays ephemeral without session flags", async () => {
  const { root, cwd, home } = await temporaryProject();
  try {
    const runtime = await createAgentRuntime(parseArgs(["--provider", "mock", "hi"]), {
      cwd,
      homeDir: home,
      env: { CODE_AI_PROVIDER: "mock" },
    });

    assert.equal(runtime.sessionId, undefined);
    assert.equal(runtime.store, undefined);
    assert.deepEqual(runtime.history, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--session resumes existing history", async () => {
  const { root, cwd, home } = await temporaryProject();
  try {
    const store = createSessionStore({ directory: join(home, ".code_ai", "sessions") });
    await store.create({ id: "s1", cwd, provider: "mock", model: "mock-echo" });
    await store.appendMessage("s1", {
      role: "user",
      content: [{ type: "text", text: "old turn" }],
    });

    const runtime = await createAgentRuntime(parseArgs(["--session", "s1", "new"]), {
      cwd,
      homeDir: home,
      env: { CODE_AI_PROVIDER: "mock" },
    });

    assert.equal(runtime.sessionId, "s1");
    assert.equal(runtime.history.length, 1);
    assert.equal(runtime.history[0]?.role, "user");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--continue without a saved session is a clear error", async () => {
  const { root, cwd, home } = await temporaryProject();
  try {
    await assert.rejects(
      createAgentRuntime(parseArgs(["--continue", "hi"]), {
        cwd,
        homeDir: home,
        env: { CODE_AI_PROVIDER: "mock" },
      }),
      (error: unknown) => error instanceof CodeAiError && error.code === "session_not_found",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loads configuration and permissions into the runtime", async () => {
  const { root, cwd, home } = await temporaryProject();
  try {
    await mkdir(join(home, ".code_ai"), { recursive: true });
    await writeFile(
      join(home, ".code_ai", "settings.json"),
      JSON.stringify({ provider: "mock", permissions: { allow: ["bash"] } }),
      "utf8",
    );

    const runtime = await createAgentRuntime(parseArgs(["hi"]), {
      cwd,
      homeDir: home,
      env: {},
    });

    assert.equal(runtime.config.provider, "mock");
    assert.deepEqual(runtime.config.permissions, [
      { source: "global", tool: "bash", decision: "allow" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resolves the context limit from CLI, settings, and the model catalogue", async () => {
  const { root, cwd, home } = await temporaryProject();
  try {
    const byModel = await createAgentRuntime(parseArgs(["--provider", "mock"]), {
      cwd,
      homeDir: home,
      env: { CODE_AI_PROVIDER: "mock" },
      autoSession: false,
    });
    assert.equal(byModel.contextLimit, 128_000);

    const byCli = await createAgentRuntime(
      parseArgs(["--provider", "mock", "--context-limit", "4096"]),
      {
        cwd,
        homeDir: home,
        env: { CODE_AI_PROVIDER: "mock" },
        autoSession: false,
      },
    );
    assert.equal(byCli.contextLimit, 4096);

    const byEnv = await createAgentRuntime(parseArgs(["--provider", "mock"]), {
      cwd,
      homeDir: home,
      env: { CODE_AI_PROVIDER: "mock", CODE_AI_CONTEXT_LIMIT: "64000" },
      autoSession: false,
    });
    assert.equal(byEnv.contextLimit, 64_000);

    await mkdir(join(home, ".code_ai"), { recursive: true });
    await writeFile(
      join(home, ".code_ai", "settings.json"),
      JSON.stringify({ provider: "mock", contextLimit: 32_000 }),
      "utf8",
    );

    const bySettings = await createAgentRuntime(parseArgs([]), {
      cwd,
      homeDir: home,
      env: {},
      autoSession: false,
    });
    assert.equal(bySettings.contextLimit, 32_000);

    const cliWins = await createAgentRuntime(parseArgs(["--context-limit=2048"]), {
      cwd,
      homeDir: home,
      env: {},
      autoSession: false,
    });
    assert.equal(cliWins.contextLimit, 2048);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("selects Anthropic and Groq from the injected environment", async () => {
  const { root, cwd, home } = await temporaryProject();
  try {
    const anthropic = await createAgentRuntime(parseArgs(["--provider", "anthropic"]), {
      cwd,
      homeDir: home,
      env: { ANTHROPIC_API_KEY: "test-key" },
    });
    assert.equal(anthropic.provider.id, "anthropic");
    assert.equal(anthropic.model, "claude-sonnet-4-5");
    assert.equal(anthropic.contextLimit, 200_000);

    const groq = await createAgentRuntime(parseArgs([]), {
      cwd,
      homeDir: home,
      env: { CODE_AI_PROVIDER: "groq", GROQ_API_KEY: "test-key" },
    });
    assert.equal(groq.provider.id, "groq");
    assert.equal(groq.model, "llama-3.3-70b-versatile");
    assert.equal(groq.contextLimit, 131_072);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports a missing provider key from the runtime", async () => {
  const { root, cwd, home } = await temporaryProject();
  try {
    await assert.rejects(
      createAgentRuntime(parseArgs(["--provider", "groq"]), {
        cwd,
        homeDir: home,
        env: {},
      }),
      (error: unknown) =>
        error instanceof CodeAiError &&
        /GROQ_API_KEY/.test(error.message) &&
        (error as { code?: string }).code === "missing_api_key",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
