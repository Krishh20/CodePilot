import assert from "node:assert/strict";
import test from "node:test";
import type { Tool } from "../tools/types.js";
import { buildSystemPrompt, promptTools } from "./system.js";

const tool = (name: string, description: string): Tool => ({
  name,
  description,
  inputSchema: { type: "object", properties: {} },
  mutating: false,
  async execute() {
    return { content: "" };
  },
});

test("builds a deterministic prompt with environment, rules, and tools", () => {
  const prompt = buildSystemPrompt({
    cwd: "D:\\repo",
    platform: "win32",
    now: new Date("2026-12-11T10:00:00.000Z"),
    tools: [
      { name: "read", description: "Read a file." },
      { name: "bash", description: "Run a command." },
    ],
  });

  assert.match(prompt, /You are code_ai/);
  assert.match(prompt, /Working directory: D:\\repo/);
  assert.match(prompt, /Platform: win32/);
  assert.match(prompt, /Date: 2026-12-11/);
  assert.match(prompt, /- read: Read a file\./);
  assert.match(prompt, /- bash: Run a command\./);
  assert.match(prompt, /Never claim you ran a command/);
  assert.equal(prompt.endsWith("\n"), true);
  assert.equal(prompt.includes("Additional instructions"), false);
});

test("appends custom instructions without duplicating whitespace", () => {
  const prompt = buildSystemPrompt({
    cwd: "/repo",
    platform: "linux",
    now: new Date("2026-12-11T10:00:00.000Z"),
    custom: "  Follow CONTRIBUTING.md.  ",
  });

  assert.match(prompt, /Additional instructions:\nFollow CONTRIBUTING\.md\./);
  assert.equal(prompt.includes("   Follow"), false);
});

test("omits the tool section when no tools are available", () => {
  const prompt = buildSystemPrompt({
    cwd: "/repo",
    platform: "linux",
    now: new Date("2026-12-11T10:00:00.000Z"),
    tools: [],
  });

  assert.equal(prompt.includes("Available tools:"), false);
});

test("converts tools to prompt entries", () => {
  assert.deepEqual(promptTools([tool("read", "Read a file.")]), [
    { name: "read", description: "Read a file." },
  ]);
});
