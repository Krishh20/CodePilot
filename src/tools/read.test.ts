import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isAbortError } from "../errors.js";
import { ReadTool } from "./read.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-read-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const tool = new ReadTool();

test("reads a file with numbered lines", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "notes.txt"), "first\nsecond\nthird\n");

    const result = await tool.execute({ path: "notes.txt" }, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.equal(result.content, "     1\tfirst\n     2\tsecond\n     3\tthird");
  });
});

test("pages through a file with offset and limit", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "lines.txt"), "a\nb\nc\nd\n");

    const result = await tool.execute({ path: "lines.txt", offset: 2, limit: 2 }, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.match(result.content, / {5}2\tb\n {5}3\tc/);
    assert.doesNotMatch(result.content, / {5}4\t/);
    assert.match(result.content, /truncated after 2 line/);
  });
});

test("does not report truncation when the file ends exactly at the limit", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "lines.txt"), "a\nb\nc\n");

    const result = await tool.execute({ path: "lines.txt", offset: 2, limit: 2 }, { cwd: dir });

    assert.equal(result.content, "     2\tb\n     3\tc");
  });
});

test("reports when the offset is beyond the end of the file", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "lines.txt"), "only\n");

    const result = await tool.execute({ path: "lines.txt", offset: 10 }, { cwd: dir });

    assert.match(result.content, /no lines/);
    assert.match(result.content, /1 line/);
  });
});

test("reports an empty file", async () => {
  await withTempDir(async (dir) => {
    await writeFile(join(dir, "empty.txt"), "");

    const result = await tool.execute({ path: "empty.txt" }, { cwd: dir });

    assert.equal(result.content, "(empty file)");
    assert.equal(result.isError, undefined);
  });
});

test("reads an absolute path inside the working directory", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "absolute.txt");
    await writeFile(file, "inside\n");

    const result = await tool.execute({ path: file }, { cwd: dir });

    assert.equal(result.content, "     1\tinside");
  });
});

test("rejects paths outside the working directory", async () => {
  await withTempDir(async (dir) => {
    const result = await tool.execute({ path: "../outside.txt" }, { cwd: dir });

    assert.equal(result.isError, true);
    assert.match(result.content, /outside the working directory/);
  });
});

test("reports missing files and directories", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "folder"));

    const missing = await tool.execute({ path: "nope.txt" }, { cwd: dir });
    assert.equal(missing.isError, true);
    assert.match(missing.content, /File not found/);

    const directory = await tool.execute({ path: "folder" }, { cwd: dir });
    assert.equal(directory.isError, true);
    assert.match(directory.content, /directory/);
  });
});

test("validates read arguments", async () => {
  const cases: unknown[] = [
    null,
    {},
    { path: "" },
    { path: { value: "x" } },
    { path: "x", offset: 0 },
    { path: "x", offset: 1.5 },
    { path: "x", limit: 0 },
    { path: "x", limit: 5001 },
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
    tool.execute({ path: "anything.txt" }, { cwd: resolve("."), signal: controller.signal }),
    isAbortError,
  );
});
