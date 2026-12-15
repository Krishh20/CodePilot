import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isAbortError } from "../errors.js";
import { FindTool } from "./find.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-find-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function seed(dir: string): Promise<void> {
  await mkdir(join(dir, "src", "nested"), { recursive: true });
  await mkdir(join(dir, "docs"), { recursive: true });
  await mkdir(join(dir, ".hidden"), { recursive: true });
  await writeFile(join(dir, "src", "a.ts"), "a");
  await writeFile(join(dir, "src", "b.js"), "b");
  await writeFile(join(dir, "src", "nested", "c.ts"), "c");
  await writeFile(join(dir, "docs", "readme.md"), "docs");
  await writeFile(join(dir, ".hidden", "d.ts"), "hidden");
}

const tool = new FindTool();

test("finds files by name at any depth and skips hidden entries", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute({ pattern: "*.ts" }, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.equal(result.content, "src/a.ts\nsrc/nested/c.ts");
  });
});

test("includes hidden entries when requested", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute({ pattern: "*.ts", includeHidden: true }, { cwd: dir });

    assert.equal(result.content, ".hidden/d.ts\nsrc/a.ts\nsrc/nested/c.ts");
  });
});

test("matches path globs without crossing segments", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute({ pattern: "src/*.ts" }, { cwd: dir });

    assert.equal(result.content, "src/a.ts");
  });
});

test("finds directories", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute({ type: "directory" }, { cwd: dir });

    assert.equal(result.content, "docs/\nsrc/\nsrc/nested/");
  });
});

test("caps results and reports truncation", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute({ pattern: "*.ts", maxResults: 1 }, { cwd: dir });

    assert.equal(result.content, "src/a.ts\n[truncated at 1 result(s)]");
  });
});

test("reports no matches", async () => {
  await withTempDir(async (dir) => {
    await seed(dir);

    const result = await tool.execute({ pattern: "*.rs" }, { cwd: dir });

    assert.equal(result.content, "(no matches)");
  });
});

test("rejects a file root and paths outside the working directory", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "file.txt"), "x");

    const file = await tool.execute({ path: "file.txt" }, { cwd: dir });
    assert.equal(file.isError, true);
    assert.match(file.content, /Not a directory/);

    const outside = await tool.execute({ path: "../" }, { cwd: dir });
    assert.equal(outside.isError, true);
    assert.match(outside.content, /outside the working directory/);
  });
});

test("validates find arguments", async () => {
  const cases: unknown[] = [
    null,
    { path: 1 },
    { pattern: 1 },
    { type: "symlink" },
    { maxResults: 0 },
    { maxResults: 5001 },
    { includeHidden: "yes" },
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
    tool.execute({}, { cwd: resolve("."), signal: controller.signal }),
    isAbortError,
  );
});
