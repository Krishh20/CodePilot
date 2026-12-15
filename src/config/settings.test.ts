import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodeAiError } from "../errors.js";
import { mergeSettings, parseSettings, readSettingsFile } from "./settings.js";

test("parses a complete settings object", () => {
  const settings = parseSettings(
    {
      provider: "MOCK",
      model: "mock-echo",
      maxTokens: 4096,
      temperature: 0.4,
      maxTurns: 12,
      contextLimit: 100_000,
      systemPrompt: "Be concise.",
      permissions: { allow: ["bash"], deny: ["write", "*"] },
    },
    "test",
  );

  assert.deepEqual(settings, {
    provider: "mock",
    model: "mock-echo",
    maxTokens: 4096,
    temperature: 0.4,
    maxTurns: 12,
    contextLimit: 100_000,
    systemPrompt: "Be concise.",
    permissions: { allow: ["bash"], deny: ["write", "*"] },
  });
});

test("accepts an empty settings object", () => {
  assert.deepEqual(parseSettings({}, "test"), {});
});

test("rejects unknown keys and invalid values", () => {
  const cases: unknown[] = [
    [],
    "settings",
    { unknown: true },
    { provider: "bogus" },
    { provider: 3 },
    { model: "" },
    { maxTokens: 0 },
    { maxTokens: 2.5 },
    { maxTurns: -1 },
    { contextLimit: 0 },
    { contextLimit: 2.5 },
    { temperature: 3 },
    { temperature: "hot" },
    { systemPrompt: "   " },
    { permissions: [] },
    { permissions: { other: [] } },
    { permissions: { allow: "bash" } },
    { permissions: { allow: [""] } },
    { permissions: { deny: [3] } },
  ];

  for (const value of cases) {
    assert.throws(
      () => parseSettings(value, "test.json"),
      (error: unknown) => error instanceof CodeAiError && error.code === "invalid_settings",
      `expected ${JSON.stringify(value)} to be rejected`,
    );
  }
});

test("merges layers with later values winning", () => {
  assert.deepEqual(
    mergeSettings([
      { provider: "gemini", model: "gemini-4-neon", maxTurns: 5, contextLimit: 200_000 },
      { model: "gemini-4-carbon", temperature: 0.1 },
      { provider: "mock", contextLimit: 64_000 },
    ]),
    {
      provider: "mock",
      model: "gemini-4-carbon",
      maxTurns: 5,
      temperature: 0.1,
      contextLimit: 64_000,
    },
  );
});

test("reads a settings file and treats a missing file as empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-settings-"));
  try {
    const path = join(dir, "settings.json");
    assert.equal(await readSettingsFile(path), undefined);

    await writeFile(path, JSON.stringify({ model: "mock-echo" }), "utf8");
    const file = await readSettingsFile(path);
    assert.deepEqual(file, { path, settings: { model: "mock-echo" } });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reports invalid JSON with the file path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-settings-"));
  try {
    const path = join(dir, "settings.json");
    await writeFile(path, "{ not json", "utf8");

    await assert.rejects(
      () => readSettingsFile(path),
      (error: unknown) =>
        error instanceof CodeAiError &&
        error.code === "invalid_settings_json" &&
        error.message.includes(path),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
