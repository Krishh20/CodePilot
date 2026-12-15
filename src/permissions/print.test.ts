import assert from "node:assert/strict";
import test from "node:test";
import { readOnlyPermissions } from "./index.js";
import { createPrintPermissionManager, PrintPermissionManager } from "./print.js";

const readRequest = { toolName: "read", mutating: false, input: {} };
const bashRequest = { toolName: "bash", mutating: true, input: { command: "ls" } };

test("allows read-only tools without --yolo", () => {
  const permissions = createPrintPermissionManager(false);
  assert.deepEqual(permissions.check(readRequest), { type: "allow" });
});

test("denies mutating tools without --yolo", () => {
  const permissions = new PrintPermissionManager(false);
  const decision = permissions.check(bashRequest);

  assert.equal(decision.type, "deny");
  if (decision.type === "deny") {
    assert.match(decision.reason, /--yolo/);
    assert.match(decision.reason, /bash/);
  }
});

test("allows mutating tools with --yolo", () => {
  const permissions = new PrintPermissionManager(true);
  assert.deepEqual(permissions.check(bashRequest), { type: "allow" });
});

test("the fallback policy allows reads and denies mutations", async () => {
  assert.deepEqual(await readOnlyPermissions.check(readRequest), { type: "allow" });

  const decision = await readOnlyPermissions.check(bashRequest);
  assert.equal(decision.type, "deny");
  if (decision.type === "deny") {
    assert.match(decision.reason, /no approval handler/);
  }
});

test("honors settings grants while keeping project allows inert", () => {
  const permissions = createPrintPermissionManager(false, [
    { source: "global", tool: "bash", decision: "allow" },
    { source: "project", tool: "write", decision: "deny" },
    { source: "project", tool: "edit", decision: "allow" },
  ]);

  assert.deepEqual(permissions.check(bashRequest), { type: "allow" });

  const deniedWrite = permissions.check({
    toolName: "write",
    mutating: true,
    input: { path: "x", content: "y" },
  });
  assert.equal(deniedWrite.type, "deny");
  if (deniedWrite.type === "deny") assert.match(deniedWrite.reason, /project policy/);

  const deniedEdit = permissions.check({
    toolName: "edit",
    mutating: true,
    input: {},
  });
  assert.equal(deniedEdit.type, "deny");
  if (deniedEdit.type === "deny") assert.match(deniedEdit.reason, /--yolo/);
});
