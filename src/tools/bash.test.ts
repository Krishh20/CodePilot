import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { isAbortError } from "../errors.js";
import { BashTool } from "./bash.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-bash-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeScript(dir: string, name: string, source: string): Promise<void> {
  await writeFile(join(dir, name), source);
}

const tool = new BashTool();

test("runs a command and captures stdout", async () => {
  await withTempDir(async (dir) => {
    await writeScript(dir, "hello.mjs", "console.log('hello');\n");

    const result = await tool.execute({ command: "node hello.mjs" }, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.equal(result.content, "stdout:\nhello");
  });
});

test("runs in the requested working directory", async () => {
  await withTempDir(async (dir) => {
    await writeScript(dir, "cwd.mjs", "console.log(process.cwd());\n");

    const result = await tool.execute({ command: "node cwd.mjs" }, { cwd: dir });

    const expected = (await realpath(dir)).toLowerCase();
    assert.ok(result.content.toLowerCase().includes(expected));
    assert.equal(result.isError, undefined);
  });
});

test("captures stderr without failing on a zero exit code", async () => {
  await withTempDir(async (dir) => {
    await writeScript(dir, "stderr.mjs", "console.error('oops');\n");

    const result = await tool.execute({ command: "node stderr.mjs" }, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.equal(result.content, "stderr:\noops");
  });
});

test("reports a non-zero exit code as an error", async () => {
  await withTempDir(async (dir) => {
    await writeScript(dir, "exit.mjs", "process.exit(3);\n");

    const result = await tool.execute({ command: "node exit.mjs" }, { cwd: dir });

    assert.equal(result.isError, true);
    assert.match(result.content, /\[exit code: 3\]/);
  });
});

test("reports no output when the command is silent", async () => {
  await withTempDir(async (dir) => {
    await writeScript(dir, "empty.mjs", "process.exit(0);\n");

    const result = await tool.execute({ command: "node empty.mjs" }, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.equal(result.content, "(no output)");
  });
});

test("times out and terminates a long-running command", async () => {
  await withTempDir(async (dir) => {
    await writeScript(dir, "slow.mjs", "setTimeout(() => {}, 5000);\n");

    const result = await tool.execute({ command: "node slow.mjs", timeoutMs: 100 }, { cwd: dir });

    assert.equal(result.isError, true);
    assert.match(result.content, /timed out after 100 ms/);
  });
});

test("truncates output at the configured byte limit", async () => {
  await withTempDir(async (dir) => {
    await writeScript(dir, "spam.mjs", "process.stdout.write('abcdefghijklmnop');\n");
    const limited = new BashTool({ maxOutputBytes: 8 });

    const result = await limited.execute({ command: "node spam.mjs" }, { cwd: dir });

    assert.equal(result.isError, true);
    assert.match(result.content, /abcdefgh/);
    assert.match(result.content, /output truncated at 8 bytes/);
  });
});

test("validates bash arguments", async () => {
  const cases: unknown[] = [
    null,
    {},
    { command: "" },
    { command: 12 },
    { command: "echo hi", timeoutMs: 0 },
    { command: "echo hi", timeoutMs: 1.5 },
    { command: "echo hi", timeoutMs: 700_000 },
  ];

  for (const input of cases) {
    const result = await tool.execute(input, { cwd: process.cwd() });
    assert.equal(result.isError, true, `expected ${JSON.stringify(input)} to fail`);
  }
});

test("throws when the signal is already aborted", async () => {
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    tool.execute({ command: "echo hi" }, { cwd: process.cwd(), signal: controller.signal }),
    isAbortError,
  );
});

test("rejects invalid tool options", () => {
  assert.throws(() => new BashTool({ maxOutputBytes: 0 }));
  assert.throws(() => new BashTool({ defaultTimeoutMs: 0 }));
  assert.throws(() => new BashTool({ defaultTimeoutMs: 1000, maxTimeoutMs: 500 }));
});

test("is marked as mutating", () => {
  assert.equal(tool.mutating, true);
});
