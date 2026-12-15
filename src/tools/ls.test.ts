import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isAbortError } from "../errors.js";
import { LsTool } from "./ls.js";

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-ls-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const tool = new LsTool();

test("lists directories first and includes hidden files", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "README.md"), "readme");
    await writeFile(join(dir, ".env"), "secret");

    const result = await tool.execute({}, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.equal(result.content, "d src/\nf .env\nf README.md");
  });
});

test("lists a subdirectory", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "src"));
    await writeFile(join(dir, "src", "index.ts"), "code");

    const result = await tool.execute({ path: "src" }, { cwd: dir });

    assert.equal(result.content, "f index.ts");
  });
});

test("reports an empty directory", async () => {
  await withTempDir(async (dir) => {
    await mkdir(join(dir, "empty"));

    const result = await tool.execute({ path: "empty" }, { cwd: dir });

    assert.equal(result.content, "(empty directory)");
  });
});

test("rejects a file and paths outside the working directory", async () => {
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

test("validates ls arguments", async () => {
  const cases: unknown[] = [null, { path: 1 }, { path: "" }];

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
