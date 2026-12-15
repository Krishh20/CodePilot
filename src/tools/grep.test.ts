import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isAbortError } from "../errors.js";
import { GrepTool } from "./grep.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-grep-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seed(dir: string): Promise<void> {
  await mkdir(join(dir, "src"), { recursive: true });
  await mkdir(join(dir, "docs"), { recursive: true });
  await mkdir(join(dir, ".hidden"), { recursive: true });
  await writeFile(join(dir, "src", "a.ts"), "export const Alpha = 1;\nconst beta = 2;\n");
  await writeFile(join(dir, "src", "b.js"), "alpha beta\n");
  await writeFile(join(dir, "docs", "readme.md"), "nothing here\n");
  await writeFile(join(dir, ".hidden", "secret.ts"), "Alpha hidden\n");
  await writeFile(join(dir, "binary.bin"), "Alpha\u0000binary\n");
}

const tool = new GrepTool();

test("reports file, line, and text for matches", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute({ pattern: "Alpha" }, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.equal(result.content, "src/a.ts:1: export const Alpha = 1;");
  });
});

test("supports case-insensitive matching and skips hidden files", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute({ pattern: "alpha", ignoreCase: true }, { cwd: dir });

    assert.equal(result.content, "src/a.ts:1: export const Alpha = 1;\nsrc/b.js:1: alpha beta");
  });
});

test("filters files with include", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute(
      { pattern: "alpha", include: "*.js", ignoreCase: true },
      { cwd: dir },
    );

    assert.equal(result.content, "src/b.js:1: alpha beta");
  });
});

test("searches an explicit hidden file", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute(
      { pattern: "Alpha", path: ".hidden/secret.ts" },
      { cwd: dir },
    );

    assert.equal(result.content, ".hidden/secret.ts:1: Alpha hidden");
  });
});

test("skips binary files", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute({ pattern: "Alpha", path: "binary.bin" }, { cwd: dir });

    assert.equal(result.content, "(no matches)");
  });
});

test("caps matches and reports truncation", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute(
      { pattern: "alpha", ignoreCase: true, maxResults: 1 },
      { cwd: dir },
    );

    assert.equal(result.content, "src/a.ts:1: export const Alpha = 1;\n[truncated at 1 match(es)]");
  });
});

test("reports no matches", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute({ pattern: "nothing-matches-this" }, { cwd: dir });

    assert.equal(result.content, "(no matches)");
  });
});

test("reports an invalid regular expression", async () => {
  const result = await tool.execute({ pattern: "[" }, { cwd: resolve(".") });

  assert.equal(result.isError, true);
  assert.match(result.content, /Invalid regular expression/);
});

test("rejects paths outside the working directory", async () => {
  await withTempDir(async (dir) => {
    const result = await tool.execute({ pattern: "x", path: "../" }, { cwd: dir });

    assert.equal(result.isError, true);
    assert.match(result.content, /outside the working directory/);
  });
});

test("validates grep arguments", async () => {
  const cases: unknown[] = [
    null,
    {},
    { pattern: "" },
    { pattern: "x", path: 1 },
    { pattern: "x", include: 1 },
    { pattern: "x", ignoreCase: "yes" },
    { pattern: "x", maxResults: 0 },
    { pattern: "x", maxResults: 5001 },
  ];

  for (const input of cases) {
    const result = await tool.execute(input, { cwd: resolve(".") });
    assert.equal(result.isError, true, `expected ${JSON.stringify(input)} to fail`);
  }
});

test("throws on an aborted signal", async () => {
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    tool.execute({ pattern: "x" }, { cwd: resolve("."), signal: controller.signal }),
    isAbortError,
  );
});
