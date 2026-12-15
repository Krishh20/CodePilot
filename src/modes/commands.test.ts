import assert from "node:assert/strict";
import test from "node:test";
import type { SessionStore } from "../session/index.js";
import { createDefaultTools } from "../tools/index.js";
import {
  isSlashCommand,
  permissionsReport,
  runSlashCommand,
  type SlashCommandHost,
  sessionReport,
  toolsReport,
} from "./commands.js";

function host(overrides: Partial<SlashCommandHost> = {}): SlashCommandHost {
  const base: SlashCommandHost = {
    provider: "mock",
    model: "mock-echo",
    cwd: "D:/work",
    tools: createDefaultTools(),
    history: [],
    sessionId: undefined,
    store: undefined,
    permissions: {
      listSessionGrants: () => [],
      clearSessionGrants: () => undefined,
    },
    createSession: async () => undefined,
  };
  return Object.assign(base, overrides);
}

test("ordinary prompts are not commands", async () => {
  assert.equal(isSlashCommand("hello"), false);
  assert.equal(isSlashCommand("  /help"), true);
  assert.equal(await runSlashCommand("hello", host()), undefined);
});

test("help and exit are handled", async () => {
  const help = await runSlashCommand("/help", host());
  assert.match(help?.output ?? "", /\/session/);
  assert.match(help?.output ?? "", /\/exit/);

  assert.deepEqual(await runSlashCommand("/exit", host()), { exit: true });
  assert.deepEqual(await runSlashCommand("/quit", host()), { exit: true });
});

test("unknown commands return an actionable error", async () => {
  const result = await runSlashCommand("/wat", host());
  assert.match(result?.error ?? "", /Unknown command '\/wat'/);
  assert.match(result?.error ?? "", /\/help/);
});

test("session reports explain ephemeral runs", () => {
  const report = sessionReport(host());
  assert.match(report, /Sessions are not enabled/);
  assert.match(report, /D:\/work/);
  assert.match(report, /mock-echo/);
});

test("session reports include the active file", () => {
  const store = {
    pathFor: (id: string) => `D:/sessions/${id}.jsonl`,
  } as unknown as SessionStore;
  const report = sessionReport(
    host({ sessionId: "s1", store, history: [{ role: "user", content: [] }] }),
  );

  assert.match(report, /Session: s1/);
  assert.match(report, /Messages: 1/);
  assert.match(report, /D:\/sessions\/s1\.jsonl/);
});

test("tools are listed with mutation markers", () => {
  const report = toolsReport(createDefaultTools());
  assert.match(report, /read \(read-only\)/);
  assert.match(report, /bash \(mutating\)/);
  assert.equal(toolsReport([]), "No tools are configured.");
});

test("permission reports handle grants and the empty case", () => {
  assert.match(permissionsReport([]), /No session permission grants/);
  assert.match(permissionsReport(["bash", "write"]), /- bash/);
});

test("new creates a session, resets history, and clears grants", async () => {
  let cleared = 0;
  let created = 0;
  const result = await runSlashCommand(
    "/new",
    host({
      permissions: {
        listSessionGrants: () => ["bash"],
        clearSessionGrants: () => {
          cleared += 1;
        },
      },
      createSession: async () => {
        created += 1;
        return "fresh";
      },
    }),
  );

  assert.equal(created, 1);
  assert.equal(cleared, 1);
  assert.deepEqual(result, {
    output: "Started session fresh.",
    resetHistory: true,
    sessionId: "fresh",
  });
});

test("new falls back to resetting an ephemeral conversation", async () => {
  const result = await runSlashCommand("/new", host());
  assert.match(result?.output ?? "", /Sessions are not enabled/);
  assert.equal(result?.resetHistory, true);
  assert.equal(result?.sessionId, undefined);
});
