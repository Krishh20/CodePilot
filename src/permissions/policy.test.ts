import assert from "node:assert/strict";
import test from "node:test";
import { PermissionPolicy } from "./policy.js";
import type { PermissionRequest } from "./types.js";

const read = { toolName: "read", mutating: false, input: {} };
const bash = { toolName: "bash", mutating: true, input: { command: "ls" } };
const write = { toolName: "write", mutating: true, input: { path: "x", content: "y" } };

function expectDeny(decision: ReturnType<PermissionPolicy["check"]>, pattern: RegExp): void {
  assert.equal(decision.type, "deny");
  if (decision.type === "deny") assert.match(decision.reason, pattern);
}

test("allows read-only tools regardless of policy grants", () => {
  const policy = new PermissionPolicy({
    grants: [
      { source: "cli", tool: "*", decision: "deny" },
      { source: "project", tool: "read", decision: "deny" },
    ],
  });

  assert.deepEqual(policy.check(read), { type: "allow" });
});

test("denies mutating tools by default", () => {
  const policy = new PermissionPolicy();

  assert.equal(policy.evaluate(bash), undefined);
  expectDeny(policy.check(bash), /not permitted/);
});

test("honors global and CLI grants", () => {
  const global = new PermissionPolicy({
    grants: [{ source: "global", tool: "bash", decision: "allow" }],
  });
  assert.deepEqual(global.check(bash), { type: "allow" });
  expectDeny(global.check(write), /not permitted/);

  const cli = new PermissionPolicy({
    grants: [{ source: "cli", tool: "*", decision: "allow" }],
  });
  assert.deepEqual(cli.check(write), { type: "allow" });
});

test("gives CLI grants precedence over global and project grants", () => {
  const policy = new PermissionPolicy({
    grants: [
      { source: "project", tool: "bash", decision: "deny" },
      { source: "global", tool: "bash", decision: "deny" },
      { source: "cli", tool: "bash", decision: "allow" },
    ],
  });

  assert.deepEqual(policy.check(bash), { type: "allow" });
});

test("ignores project grants but honors project denials", () => {
  const projectAllow = new PermissionPolicy({
    grants: [{ source: "project", tool: "bash", decision: "allow" }],
  });
  assert.equal(projectAllow.evaluate(bash), undefined);
  expectDeny(projectAllow.check(bash), /not permitted/);

  const projectDeny = new PermissionPolicy({
    grants: [
      { source: "project", tool: "bash", decision: "deny" },
      { source: "cli", tool: "write", decision: "allow" },
    ],
  });
  expectDeny(projectDeny.check(bash), /project policy/);
  assert.deepEqual(projectDeny.check(write), { type: "allow" });
});

test("prefers an exact grant over a wildcard in the same source", () => {
  const policy = new PermissionPolicy({
    grants: [
      { source: "cli", tool: "*", decision: "allow" },
      { source: "cli", tool: "bash", decision: "deny" },
    ],
  });

  expectDeny(policy.check(bash), /cli policy/);
  assert.deepEqual(policy.check(write), { type: "allow" });
});

test("uses a custom fallback when no grant matches", () => {
  const policy = new PermissionPolicy({
    fallback: (request: PermissionRequest) => ({
      type: "deny",
      reason: `No rule for ${request.toolName}.`,
    }),
  });

  expectDeny(policy.check(bash), /No rule for bash/);
});
