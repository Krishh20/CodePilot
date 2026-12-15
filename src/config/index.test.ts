import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { loadConfig } from "./index.js";

async function writeSettings(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value), "utf8");
}

test("returns defaults when no settings files exist", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-config-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    await mkdir(cwd, { recursive: true });
    const config = await loadConfig({ cwd, home, env: {} });

    assert.equal(config.provider, undefined);
    assert.equal(config.model, undefined);
    assert.equal(config.maxTokens, undefined);
    assert.equal(config.temperature, undefined);
    assert.equal(config.maxTurns, undefined);
    assert.equal(config.systemPrompt, undefined);
    assert.deepEqual(config.permissions, []);
    assert.equal(config.codeAiHome, join(home, ".code_ai"));
    assert.equal(config.sessionDir, join(home, ".code_ai", "sessions"));
    assert.deepEqual(config.files, {
      global: join(home, ".code_ai", "settings.json"),
      project: join(cwd, ".code_ai", "settings.json"),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("applies global, project, then environment precedence", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-config-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    await writeSettings(join(home, ".code_ai", "settings.json"), {
      provider: "mock",
      model: "global-model",
      maxTokens: 1000,
      maxTurns: 4,
      systemPrompt: "global prompt",
    });
    await writeSettings(join(cwd, ".code_ai", "settings.json"), {
      model: "project-model",
      maxTokens: 2000,
      systemPrompt: "project prompt",
    });

    const config = await loadConfig({
      cwd,
      home,
      env: { CODE_AI_MODEL: "env-model", CODE_AI_MAX_TURNS: "7" },
    });

    assert.equal(config.provider, "mock");
    assert.equal(config.model, "env-model");
    assert.equal(config.maxTokens, 2000);
    assert.equal(config.maxTurns, 7);
    assert.equal(config.systemPrompt, "project prompt");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loads .env but lets existing shell variables win", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-config-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    await mkdir(cwd, { recursive: true });
    await writeFile(
      join(cwd, ".env"),
      "CODE_AI_MODEL=dotenv-model\nGEMINI_API_KEY=dotenv-key\n",
      "utf8",
    );

    const env: NodeJS.ProcessEnv = {};
    const fromFile = await loadConfig({ cwd, home, env });
    assert.equal(fromFile.model, "dotenv-model");
    assert.equal(env.GEMINI_API_KEY, "dotenv-key");
    assert.equal(fromFile.files.dotenv, join(cwd, ".env"));

    const shellEnv: NodeJS.ProcessEnv = { CODE_AI_MODEL: "shell-model" };
    const fromShell = await loadConfig({ cwd, home, env: shellEnv });
    assert.equal(fromShell.model, "shell-model");
    assert.equal(shellEnv.GEMINI_API_KEY, "dotenv-key");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps global permission grants and only project denials", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-config-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    await writeSettings(join(home, ".code_ai", "settings.json"), {
      permissions: { allow: ["bash"], deny: ["write"] },
    });
    await writeSettings(join(cwd, ".code_ai", "settings.json"), {
      permissions: { allow: ["edit"], deny: ["bash"] },
    });

    const config = await loadConfig({ cwd, home, env: {} });

    assert.deepEqual(config.permissions, [
      { source: "global", tool: "bash", decision: "allow" },
      { source: "global", tool: "write", decision: "deny" },
      { source: "project", tool: "bash", decision: "deny" },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("honors CODE_AI_HOME with home expansion", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-config-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    await mkdir(cwd, { recursive: true });

    const expanded = await loadConfig({ cwd, home, env: { CODE_AI_HOME: "~/custom" } });
    assert.equal(expanded.codeAiHome, join(home, "custom"));
    assert.equal(expanded.sessionDir, join(home, "custom", "sessions"));

    const relative = await loadConfig({ cwd, home, env: { CODE_AI_HOME: "state" } });
    assert.equal(relative.codeAiHome, join(cwd, "state"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
