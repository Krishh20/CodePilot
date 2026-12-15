import assert from "node:assert/strict";
import test from "node:test";
import { createDefaultTools } from "./index.js";

test("registers every default tool once", () => {
  const tools = createDefaultTools();
  const names = tools.map((tool) => tool.name);

  assert.deepEqual(names, [
    "read",
    "write",
    "edit",
    "ls",
    "find",
    "grep",
    "bash",
    "git_status",
    "git_log",
    "git_diff",
  ]);
  assert.equal(new Set(names).size, names.length);
});

test("marks only workspace-changing tools as mutating", () => {
  const mutating = createDefaultTools()
    .filter((tool) => tool.mutating)
    .map((tool) => tool.name)
    .sort();

  assert.deepEqual(mutating, ["bash", "edit", "write"]);
});
