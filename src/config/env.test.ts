import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodeAiError } from "../errors.js";
import { applyDotenvFile, parseDotenv, readEnvSettings } from "./env.js";

test("parses dotenv lines, comments, quotes, and exports", () => {
  const values = parseDotenv(
    [
      "\uFEFF# comment",
      "",
      "PLAIN=value",
      "export EXPORTED = spaced ",
      'DOUBLE="line\\nbreak"',
      "SINGLE='keep \\n literal'",
      "COMMENT=value # trailing comment",
      "EMPTY=",
      "not a valid line",
      "9INVALID=x",
    ].join("\n"),
  );

  assert.equal(values.get("PLAIN"), "value");
  assert.equal(values.get("EXPORTED"), "spaced");
  assert.equal(values.get("DOUBLE"), "line\nbreak");
  assert.equal(values.get("SINGLE"), "keep \\n literal");
  assert.equal(values.get("COMMENT"), "value");
  assert.equal(values.get("EMPTY"), "");
  assert.equal(values.has("not a valid line"), false);
  assert.equal(values.has("9INVALID"), false);
});

test("applies .env without overriding the existing environment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-dotenv-"));
  try {
    const path = join(dir, ".env");
    await writeFile(path, "A=from-file\nB=from-file\n", "utf8");
    const env: NodeJS.ProcessEnv = { A: "from-shell" };

    assert.equal(await applyDotenvFile(path, env), true);
    assert.deepEqual(env, { A: "from-shell", B: "from-file" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("returns false when the .env file is missing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-dotenv-"));
  try {
    assert.equal(await applyDotenvFile(join(dir, ".env"), {}), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reads settings from environment variables", () => {
  assert.deepEqual(
    readEnvSettings({
      CODE_AI_PROVIDER: "MOCK",
      CODE_AI_MODEL: "mock-echo",
      CODE_AI_MAX_TOKENS: "2048",
      CODE_AI_TEMPERATURE: "0.7",
      CODE_AI_MAX_TURNS: "9",
      CODE_AI_CONTEXT_LIMIT: "64000",
      CODE_AI_SYSTEM_PROMPT: "  Be precise.  ",
    }),
    {
      provider: "mock",
      model: "mock-echo",
      maxTokens: 2048,
      temperature: 0.7,
      maxTurns: 9,
      contextLimit: 64_000,
      systemPrompt: "Be precise.",
    },
  );
});

test("ignores blank environment variables", () => {
  assert.deepEqual(
    readEnvSettings({
      CODE_AI_PROVIDER: "  ",
      CODE_AI_MODEL: "",
      CODE_AI_MAX_TOKENS: " ",
    }),
    {},
  );
});

test("rejects invalid environment values", () => {
  const cases: Array<Record<string, string>> = [
    { CODE_AI_PROVIDER: "bogus" },
    { CODE_AI_MAX_TOKENS: "0" },
    { CODE_AI_MAX_TOKENS: "many" },
    { CODE_AI_TEMPERATURE: "-1" },
    { CODE_AI_TEMPERATURE: "3" },
    { CODE_AI_MAX_TURNS: "1.5" },
    { CODE_AI_CONTEXT_LIMIT: "0" },
    { CODE_AI_CONTEXT_LIMIT: "many" },
  ];

  for (const env of cases) {
    assert.throws(
      () => readEnvSettings(env),
      (error: unknown) => error instanceof CodeAiError && error.code === "invalid_environment",
      `expected ${JSON.stringify(env)} to be rejected`,
    );
  }
});
