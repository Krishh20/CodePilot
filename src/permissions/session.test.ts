import assert from "node:assert/strict";
import test from "node:test";
import { PermissionPolicy } from "./policy.js";
import { SessionPermissionManager } from "./session.js";
import type { PermissionPromptDecision, PermissionPrompter, PermissionRequest } from "./types.js";

const read: PermissionRequest = { toolName: "read", mutating: false, input: {} };
const bash: PermissionRequest = {
  toolName: "bash",
  mutating: true,
  input: { command: "ls" },
  description: "Run a shell command.",
};
const write: PermissionRequest = {
  toolName: "write",
  mutating: true,
  input: { path: "x", content: "y" },
};

function scripted(decisions: readonly PermissionPromptDecision[]): {
  prompter: PermissionPrompter;
  requests: PermissionRequest[];
} {
  const requests: PermissionRequest[] = [];
  let index = 0;
  return {
    requests,
    prompter: {
      ask(request) {
        requests.push(request);
        const decision = decisions[index];
        index += 1;
        if (decision === undefined) throw new Error("unexpected permission prompt");
        return decision;
      },
    },
  };
}

test("never prompts for read-only tools", async () => {
  const prompter: PermissionPrompter = {
    ask() {
      throw new Error("read-only tools must not prompt");
    },
  };
  const permissions = new SessionPermissionManager(prompter);

  assert.deepEqual(await permissions.check(read), { type: "allow" });
});

test("allow applies only to the current call", async () => {
  const { prompter, requests } = scripted([{ type: "allow" }, { type: "allow" }]);
  const permissions = new SessionPermissionManager(prompter);

  assert.deepEqual(await permissions.check(bash), { type: "allow" });
  assert.deepEqual(await permissions.check(bash), { type: "allow" });
  assert.equal(requests.length, 2);
  assert.equal(permissions.hasSessionGrant("bash"), false);
});

test("allow_session remembers the tool until cleared", async () => {
  const { prompter, requests } = scripted([{ type: "allow_session" }, { type: "allow_session" }]);
  const permissions = new SessionPermissionManager(prompter);

  assert.deepEqual(await permissions.check(bash), { type: "allow" });
  assert.deepEqual(await permissions.check(bash), { type: "allow" });
  assert.equal(requests.length, 1);
  assert.equal(permissions.hasSessionGrant("bash"), true);
  assert.deepEqual(permissions.listSessionGrants(), ["bash"]);

  permissions.clearSessionGrants();
  assert.equal(permissions.hasSessionGrant("bash"), false);
  assert.deepEqual(await permissions.check(bash), { type: "allow" });
  assert.equal(requests.length, 2);
});

test("allow_session is scoped to one tool name", async () => {
  const { prompter, requests } = scripted([{ type: "allow_session" }, { type: "deny" }]);
  const permissions = new SessionPermissionManager(prompter);

  assert.deepEqual(await permissions.check(bash), { type: "allow" });
  const decision = await permissions.check(write);
  assert.equal(decision.type, "deny");
  assert.equal(requests.length, 2);
  assert.deepEqual(permissions.listSessionGrants(), ["bash"]);
});

test("deny uses the prompt reason or a default", async () => {
  const first = scripted([{ type: "deny", reason: "not in this repo" }]);
  const permissions = new SessionPermissionManager(first.prompter);
  const denied = await permissions.check(bash);
  assert.equal(denied.type, "deny");
  if (denied.type === "deny") assert.equal(denied.reason, "not in this repo");

  const second = scripted([{ type: "deny" }]);
  const defaulted = await new SessionPermissionManager(second.prompter).check(bash);
  assert.equal(defaulted.type, "deny");
  if (defaulted.type === "deny") assert.match(defaulted.reason, /denied by the user/);
});

test("policy allows and denials bypass the prompt", async () => {
  const prompter: PermissionPrompter = {
    ask() {
      throw new Error("policy decisions must not prompt");
    },
  };

  const allowed = new SessionPermissionManager(prompter, {
    policy: new PermissionPolicy({
      grants: [{ source: "global", tool: "bash", decision: "allow" }],
    }),
  });
  assert.deepEqual(await allowed.check(bash), { type: "allow" });

  const denied = new SessionPermissionManager(prompter, {
    policy: new PermissionPolicy({
      grants: [{ source: "project", tool: "bash", decision: "deny" }],
    }),
  });
  const decision = await denied.check(bash);
  assert.equal(decision.type, "deny");
  if (decision.type === "deny") assert.match(decision.reason, /project policy/);
});

test("a project allow does not bypass the prompt", async () => {
  const { prompter, requests } = scripted([{ type: "allow" }]);
  const permissions = new SessionPermissionManager(prompter, {
    policy: new PermissionPolicy({
      grants: [{ source: "project", tool: "bash", decision: "allow" }],
    }),
  });

  assert.deepEqual(await permissions.check(bash), { type: "allow" });
  assert.equal(requests.length, 1);
});

test("passes the full request to the prompter and supports async answers", async () => {
  const requests: PermissionRequest[] = [];
  const prompter: PermissionPrompter = {
    async ask(request) {
      requests.push(request);
      return { type: "allow" };
    },
  };

  const permissions = new SessionPermissionManager(prompter);
  assert.deepEqual(await permissions.check(bash), { type: "allow" });
  assert.deepEqual(requests[0], bash);
});
