import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isAbortError } from "../errors.js";
import { EditTool } from "./edit.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-edit-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const tool = new EditTool();

test("replaces a unique match", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "file.txt"), "alpha beta gamma\n");

    const result = await tool.execute(
      { path: "file.txt", oldText: "beta", newText: "BETA" },
      { cwd: dir },
    );

    assert.equal(result.isError, undefined);
    assert.equal(result.content, "Replaced 1 occurrence(s) in file.txt.");
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "alpha BETA gamma\n");
  });
});

test("replaces every occurrence when replaceAll is true", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "file.txt"), "x x x");

    const result = await tool.execute(
      { path: "file.txt", oldText: "x", newText: "y", replaceAll: true },
      { cwd: dir },
    );

    assert.equal(result.isError, undefined);
    assert.equal(result.content, "Replaced 3 occurrence(s) in file.txt.");
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "y y y");
  });
});

test("deletes text with an empty replacement", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "file.txt"), "keep remove keep");

    const result = await tool.execute(
      { path: "file.txt", oldText: " remove", newText: "" },
      { cwd: dir },
    );

    assert.equal(result.isError, undefined);
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "keep keep");
  });
});

test("rejects an ambiguous match without replaceAll", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "file.txt"), "x x x");

    const result = await tool.execute(
      { path: "file.txt", oldText: "x", newText: "y" },
      { cwd: dir },
    );

    assert.equal(result.isError, true);
    assert.match(result.content, /appears 3 times/);
    assert.equal(await readFile(join(dir, "file.txt"), "utf8"), "x x x");
  });
});

test("reports missing text", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "file.txt"), "hello");

    const result = await tool.execute(
      { path: "file.txt", oldText: "missing", newText: "x" },
      { cwd: dir },
    );

    assert.equal(result.isError, true);
    assert.match(result.content, /not found/);
  });
});

test("reports no change when the text is identical", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "file.txt"), "hello");

    const result = await tool.execute(
      { path: "file.txt", oldText: "hello", newText: "hello" },
      { cwd: dir },
    );

    assert.equal(result.isError, undefined);
    assert.match(result.content, /No change/);
  });
});

test("rejects edits outside the working directory", async () => {
  await withTempDir(async (dir) => {
    const result = await tool.execute(
      { path: "../file.txt", oldText: "a", newText: "b" },
      { cwd: dir },
    );

    assert.equal(result.isError, true);
    assert.match(result.content, /outside the working directory/);
  });
});

test("validates edit arguments", async () => {
  const cases: unknown[] = [
    null,
    {},
    { path: "x" },
    { path: "", oldText: "a", newText: "b" },
    { path: "x", oldText: "", newText: "b" },
    { path: "x", oldText: "a", newText: 1 },
    { path: "x", oldText: "a", newText: "b", replaceAll: "yes" },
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
    tool.execute(
      { path: "x.txt", oldText: "a", newText: "b" },
      { cwd: resolve("."), signal: controller.signal },
    ),
    isAbortError,
  );
});
