import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { isAbortError } from "../errors.js";
import { GitDiffTool, GitLogTool, GitStatusTool } from "./git.js";

const hasGit = spawnSync("git", ["--version"], { stdio: "ignore" }).status === 0;

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-git-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runGit(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout;
}

async function withRepo<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  return withTempDir(async (dir) => {
    runGit(dir, ["init", "--quiet"]);
    runGit(dir, ["config", "user.name", "Code AI Test"]);
    runGit(dir, ["config", "user.email", "code-ai@example.test"]);
    runGit(dir, ["config", "commit.gpgsign", "false"]);
    runGit(dir, ["config", "core.autocrlf", "false"]);
    await writeFile(join(dir, "tracked.txt"), "one\n");
    await writeFile(join(dir, "other.txt"), "other\n");
    runGit(dir, ["add", "tracked.txt", "other.txt"]);
    runGit(dir, ["commit", "--quiet", "-m", "initial commit"]);
    return fn(dir);
  });
}

const statusTool = new GitStatusTool();
const logTool = new GitLogTool();
const diffTool = new GitDiffTool();

test("git_status shows the branch and modified files", { skip: !hasGit }, async () => {
  await withRepo(async (dir) => {
    await writeFile(join(dir, "tracked.txt"), "two\n");

    const result = await statusTool.execute({}, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.match(result.content, /^## /);
    assert.match(result.content, /M tracked\.txt/);
  });
});

test("git_log shows recent commits", { skip: !hasGit }, async () => {
  await withRepo(async (dir) => {
    const result = await logTool.execute({}, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.match(result.content, /initial commit/);
  });
});

test("git_log honors count and reports an empty repository", { skip: !hasGit }, async () => {
  await withRepo(async (dir) => {
    runGit(dir, ["commit", "--quiet", "--allow-empty", "-m", "second commit"]);

    const limited = await logTool.execute({ count: 1 }, { cwd: dir });
    assert.equal(limited.isError, undefined);
    assert.match(limited.content, /second commit/);
    assert.doesNotMatch(limited.content, /initial commit/);
  });

  await withTempDir(async (dir) => {
    runGit(dir, ["init", "--quiet"]);

    const result = await logTool.execute({}, { cwd: dir });

    assert.equal(result.isError, undefined);
    assert.equal(result.content, "(no commits)");
  });
});

test("git_diff shows unstaged changes and supports staged and path filters", {
  skip: !hasGit,
}, async () => {
  await withRepo(async (dir) => {
    await writeFile(join(dir, "tracked.txt"), "two\n");
    await writeFile(join(dir, "other.txt"), "changed\n");

    const unstaged = await diffTool.execute({}, { cwd: dir });
    assert.equal(unstaged.isError, undefined);
    assert.match(unstaged.content, /-one/);
    assert.match(unstaged.content, /\+two/);
    assert.match(unstaged.content, /other\.txt/);

    const filtered = await diffTool.execute({ path: "tracked.txt" }, { cwd: dir });
    assert.equal(filtered.isError, undefined);
    assert.match(filtered.content, /tracked\.txt/);
    assert.doesNotMatch(filtered.content, /other\.txt/);

    runGit(dir, ["add", "tracked.txt"]);
    const unstagedAfterStage = await diffTool.execute({ path: "tracked.txt" }, { cwd: dir });
    assert.equal(unstagedAfterStage.content, "(no changes)");

    const staged = await diffTool.execute({ staged: true }, { cwd: dir });
    assert.equal(staged.isError, undefined);
    assert.match(staged.content, /\+two/);
  });
});

test("git_diff rejects paths outside the working directory", { skip: !hasGit }, async () => {
  await withRepo(async (dir) => {
    const result = await diffTool.execute({ path: "../outside.txt" }, { cwd: dir });

    assert.equal(result.isError, true);
    assert.match(result.content, /outside the working directory/);
  });
});

test("git_status reports a non-repository clearly", { skip: !hasGit }, async () => {
  await withTempDir(async (dir) => {
    const result = await statusTool.execute({}, { cwd: dir });

    assert.equal(result.isError, true);
    assert.match(result.content, /not a git repository/i);
  });
});

test("validates Git tool arguments", { skip: !hasGit }, async () => {
  const status = await statusTool.execute("invalid", { cwd: resolve(".") });
  assert.equal(status.isError, true);

  const logCases: unknown[] = [null, { count: 0 }, { count: 101 }, { count: 1.5 }, { count: "10" }];
  for (const input of logCases) {
    const result = await logTool.execute(input, { cwd: resolve(".") });
    assert.equal(result.isError, true, `expected ${JSON.stringify(input)} to fail`);
  }

  const diffCases: unknown[] = [null, { staged: "yes" }, { path: 1 }, { path: "" }];
  for (const input of diffCases) {
    const result = await diffTool.execute(input, { cwd: resolve(".") });
    assert.equal(result.isError, true, `expected ${JSON.stringify(input)} to fail`);
  }
});

test("throws on an aborted signal", { skip: !hasGit }, async () => {
  const controller = new AbortController();
  controller.abort();
  const context = { cwd: resolve("."), signal: controller.signal };

  await assert.rejects(statusTool.execute({}, context), isAbortError);
  await assert.rejects(logTool.execute({}, context), isAbortError);
  await assert.rejects(diffTool.execute({}, context), isAbortError);
});
