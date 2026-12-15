import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isWithinRoot, OutsideRootError, resolveForWrite, resolveWithinRoot } from "./paths.js";

test("recognizes paths inside the root", () => {
  const root = resolve("workspace");

  assert.equal(isWithinRoot(root, root), true);
  assert.equal(isWithinRoot(root, join(root, "src", "index.ts")), true);
  assert.equal(isWithinRoot(root, resolve("elsewhere")), false);
  assert.equal(isWithinRoot(root, resolve("workspace-other", "file.ts")), false);
});

test("compares paths case-insensitively on Windows", () => {
  if (process.platform !== "win32") return;
  const root = resolve("workspace");
  assert.equal(isWithinRoot(root, root.toUpperCase()), true);
});

test("resolves files inside the root", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-paths-"));
  try {
    await mkdir(join(dir, "nested"));
    await writeFile(join(dir, "nested", "file.txt"), "ok");

    const resolved = await resolveWithinRoot(dir, "nested/file.txt");
    assert.equal(resolved, join(await realpath(dir), "nested", "file.txt"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects traversal before touching the filesystem", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-paths-"));
  try {
    await assert.rejects(
      resolveWithinRoot(dir, "../escape.txt"),
      (error: unknown) => error instanceof OutsideRootError,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolves a new file inside the root", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-paths-"));
  try {
    const resolved = await resolveForWrite(dir, "new/nested/file.txt");
    assert.equal(resolved, join(await realpath(dir), "new", "nested", "file.txt"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("resolves an existing file to its real path", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-paths-"));
  try {
    await writeFile(join(dir, "file.txt"), "ok");
    const resolved = await resolveForWrite(dir, "file.txt");
    assert.equal(resolved, join(await realpath(dir), "file.txt"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects writes outside the root and to the root itself", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-paths-"));
  try {
    await assert.rejects(
      resolveForWrite(dir, "../escape.txt"),
      (error: unknown) => error instanceof OutsideRootError,
    );
    await assert.rejects(
      resolveForWrite(dir, "."),
      (error: unknown) => error instanceof OutsideRootError,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects writes through a symlinked parent that leaves the root", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-paths-"));
  const outside = await mkdtemp(join(tmpdir(), "code-ai-outside-"));
  try {
    try {
      await symlink(outside, join(dir, "link"), process.platform === "win32" ? "junction" : "dir");
    } catch {
      return;
    }

    await assert.rejects(
      resolveForWrite(dir, "link/escape.txt"),
      (error: unknown) => error instanceof OutsideRootError,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
