import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs, UsageError } from "./args.js";

test("returns no options for an empty command line", () => {
  assert.deepEqual(parseArgs([]), {
    help: false,
    version: false,
    yolo: false,
    tui: false,
    continue: false,
  });
});

test("detects help and version flags", () => {
  assert.equal(parseArgs(["--help"]).help, true);
  assert.equal(parseArgs(["-h"]).help, true);
  assert.equal(parseArgs(["--version"]).version, true);
  assert.equal(parseArgs(["-v"]).version, true);
});

test("joins positional words into one prompt", () => {
  assert.equal(parseArgs(["write", "a", "haiku"]).prompt, "write a haiku");
  assert.equal(parseArgs(["  padded  "]).prompt, "padded");
});

test("keeps a quoted prompt intact", () => {
  assert.equal(parseArgs(["explain this repository"]).prompt, "explain this repository");
});

test("parses model options in all supported forms", () => {
  assert.equal(parseArgs(["--model", "gemini-4-neon", "hi"]).model, "gemini-4-neon");
  assert.equal(parseArgs(["--model=gemini-4-neon", "hi"]).model, "gemini-4-neon");
  assert.equal(parseArgs(["-m", "mock-echo", "hi"]).model, "mock-echo");
});

test("parses and normalizes the provider option", () => {
  assert.equal(parseArgs(["--provider", "mock", "hi"]).provider, "mock");
  assert.equal(parseArgs(["--provider=GEMINI", "hi"]).provider, "gemini");
});

test("rejects an unknown provider", () => {
  assert.throws(
    () => parseArgs(["--provider", "bogus", "hi"]),
    (error: unknown) =>
      error instanceof UsageError && /Unknown provider 'bogus'/.test(error.message),
  );
});

test("parses the yolo flag", () => {
  assert.equal(parseArgs(["--yolo", "hi"]).yolo, true);
});

test("parses the tui flag", () => {
  assert.equal(parseArgs(["--tui", "hi"]).tui, true);
  assert.equal(parseArgs(["--tui"]).prompt, undefined);
});

test("parses context limits in both forms", () => {
  assert.equal(parseArgs(["--context-limit", "4096", "hi"]).contextLimit, 4096);
  assert.equal(parseArgs(["--context-limit=200000", "hi"]).contextLimit, 200000);
});

test("rejects invalid context limits", () => {
  for (const value of ["0", "-5", "1.5", "abc"]) {
    assert.throws(
      () => parseArgs([`--context-limit=${value}`, "hi"]),
      (error: unknown) => error instanceof UsageError && /positive integer/.test(error.message),
      `expected '${value}' to be rejected`,
    );
  }
});

test("parses session and continue flags", () => {
  assert.equal(parseArgs(["--session", "refactor", "hi"]).session, "refactor");
  assert.equal(parseArgs(["--session=refactor", "hi"]).session, "refactor");
  assert.equal(parseArgs(["-s", "refactor", "hi"]).session, "refactor");
  assert.equal(parseArgs(["--continue", "hi"]).continue, true);
  assert.equal(parseArgs(["-c", "hi"]).continue, true);
});

test("rejects invalid session ids", () => {
  for (const id of ["../escape", "a/b", "a b", "."]) {
    assert.throws(
      () => parseArgs(["--session", id, "hi"]),
      (error: unknown) => error instanceof UsageError && /Invalid session id/.test(error.message),
      `expected '${id}' to be rejected`,
    );
  }
});

test("rejects combining --continue and --session", () => {
  assert.throws(
    () => parseArgs(["--continue", "--session", "one", "hi"]),
    (error: unknown) => error instanceof UsageError && /cannot be combined/.test(error.message),
  );
});

test("supports -- for prompts that begin with a dash", () => {
  assert.equal(parseArgs(["--", "--not-an-option", "please"]).prompt, "--not-an-option please");
});

test("treats a lone dash as prompt text", () => {
  assert.equal(parseArgs(["-"]).prompt, "-");
});

test("collects options that appear after the prompt", () => {
  const options = parseArgs(["hello", "--model", "mock-echo"]);
  assert.equal(options.prompt, "hello");
  assert.equal(options.model, "mock-echo");
});

test("lets later value flags win", () => {
  const options = parseArgs(["-m", "first", "--model", "second", "hi"]);
  assert.equal(options.model, "second");
});

test("rejects unknown options", () => {
  assert.throws(
    () => parseArgs(["--nope"]),
    (error: unknown) =>
      error instanceof UsageError && /Unknown option '--nope'/.test(error.message),
  );
});

test("rejects missing or empty option values", () => {
  for (const argv of [
    ["--model"],
    ["--model", "--yolo"],
    ["--model", "   "],
    ["--model="],
    ["--provider"],
    ["--provider", "--yolo"],
    ["--provider", "   "],
    ["--provider="],
    ["--session"],
    ["--session", "--yolo"],
    ["--session", "   "],
    ["--session="],
    ["--context-limit"],
    ["--context-limit", "--yolo"],
    ["--context-limit", "   "],
    ["--context-limit="],
  ]) {
    assert.throws(
      () => parseArgs(argv),
      (error: unknown) => error instanceof UsageError && /requires a value/.test(error.message),
      `expected ${argv.join(" ")} to fail`,
    );
  }
});

test("treats whitespace-only prompts as absent", () => {
  assert.equal(parseArgs(["   "]).prompt, undefined);
});
