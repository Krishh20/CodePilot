import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isAbortError } from "../errors.js";
import { WriteTool } from "./write.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-write-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const tool = new WriteTool();

test("creates a file and its parent directories", async () => {
  await withTempDir(async (dir) => {
    const result = await tool.execute({ path: "src/notes.txt", content: "hello\n" }, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.match(result.content, /^Created src\/notes\.txt \(6 bytes\)\.$/);
    assert.equal(await readFile(join(dir, "src", "notes.txt"), "utf8"), "hello\n");
  });
});

test("replaces an existing file", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "notes.txt"), "old");

    const result = await tool.execute({ path: "notes.txt", content: "" }, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.match(result.content, /^Updated notes\.txt \(0 bytes\)\.$/);
    assert.equal(await readFile(join(dir, "notes.txt"), "utf8"), "");
  });
});

test("rejects writes outside the working directory", async () => {
  await withTempDir(async (dir) => {
    const result = await tool.execute({ path: "../escape.txt", content: "no" }, { cwd: dir });

    assert.equal(result.isError, true);
    assert.match(result.content, /outside the working directory/);
  });
});

test("rejects writing over a directory", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "folder"));

    const result = await tool.execute({ path: "folder", content: "no" }, { cwd: dir });

    assert.equal(result.isError, true);
    assert.match(result.content, /directory/);
  });
});

test("validates write arguments", async () => {
  const cases: unknown[] = [
    null,
    {},
    { path: "" },
    { path: 1, content: "x" },
    { path: "x" },
    { path: "x", content: 1 },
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
    tool.execute({ path: "x.txt", content: "x" }, { cwd: resolve("."), signal: controller.signal }),
    isAbortError,
  );
});
