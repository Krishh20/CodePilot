import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodeAiError } from "../errors.js";
import type { Message } from "../types.js";
import { isValidSessionId, SessionStore } from "./store.js";

const FIXED = new Date("2026-12-11T10:00:00.000Z");

function fixedNow(): Date {
  return new Date(FIXED);
}

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}

test("creates, appends, and reloads a session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const store = new SessionStore({ directory: dir, now: fixedNow });
    const created = await store.create({
      id: "session-1",
      cwd: "D:\\repo",
      provider: "mock",
      model: "mock-echo",
    });

    assert.equal(created.created, true);
    assert.equal(created.info.id, "session-1");
    assert.equal(created.info.createdAt, FIXED.toISOString());
    assert.equal(await store.exists("session-1"), true);

    await store.appendMessage("session-1", user("hello"));
    await store.appendMessage("session-1", assistant("hi"));
    await store.appendEntry("session-1", {
      type: "message",
      ts: FIXED.toISOString(),
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "checking" },
          {
            type: "tool_use",
            id: "call-1",
            name: "read",
            input: { path: "a.txt" },
            signature: "sig",
          },
        ],
      },
    });
    await store.appendEntry("session-1", {
      type: "message",
      ts: FIXED.toISOString(),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            toolUseId: "call-1",
            name: "read",
            content: "file",
            isError: false,
          },
        ],
      },
    });

    const loaded = await store.load("session-1");
    assert.deepEqual(loaded.info, created.info);
    assert.deepEqual(loaded.warnings, []);
    assert.equal(loaded.messages.length, 4);
    assert.deepEqual(loaded.messages[0], user("hello"));
    assert.deepEqual(loaded.messages[3], {
      role: "user",
      content: [
        { type: "tool_result", toolUseId: "call-1", name: "read", content: "file", isError: false },
      ],
    });

    const raw = await readFile(join(dir, "session-1.jsonl"), "utf8");
    assert.equal(raw.endsWith("\n"), true);
    assert.equal(raw.trim().split("\n").length, 5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("creating an existing id returns the stored session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const store = new SessionStore({ directory: dir, now: fixedNow });
    await store.create({ id: "same", cwd: "one", provider: "mock", model: "mock-echo" });
    const again = await store.create({
      id: "same",
      cwd: "two",
      provider: "gemini",
      model: "gemini-4-neon",
    });

    assert.equal(again.created, false);
    assert.equal(again.info.cwd, "one");
    assert.equal(again.info.provider, "mock");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("generates a unique id by default", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const store = new SessionStore({
      directory: dir,
      now: fixedNow,
      idFactory: (date) => `fixed-${date.getUTCFullYear()}`,
    });
    const created = await store.create({ cwd: ".", provider: "mock", model: "mock-echo" });
    assert.equal(created.info.id, "fixed-2026");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("default generated ids are valid and unique", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const store = new SessionStore({ directory: dir, now: fixedNow });
    const first = await store.create({ cwd: ".", provider: "mock", model: "mock-echo" });
    const second = await store.create({ cwd: ".", provider: "mock", model: "mock-echo" });

    assert.equal(isValidSessionId(first.info.id), true);
    assert.equal(isValidSessionId(second.info.id), true);
    assert.notEqual(first.info.id, second.info.id);
    assert.equal(first.info.id.startsWith("20261211-"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects unsafe session ids", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const store = new SessionStore({ directory: dir, now: fixedNow });
    for (const id of ["", ".", "..", "../escape", "a/b", "a\\b", "a".repeat(129)]) {
      assert.throws(
        () => store.pathFor(id),
        (error: unknown) => error instanceof CodeAiError && error.code === "invalid_session_id",
      );
      await assert.rejects(
        () => store.create({ id, cwd: ".", provider: "mock", model: "mock-echo" }),
        (error: unknown) => error instanceof CodeAiError && error.code === "invalid_session_id",
      );
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("skips malformed and unknown lines with warnings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const info = {
      type: "session_info",
      id: "mixed",
      cwd: ".",
      provider: "mock",
      model: "mock-echo",
      createdAt: FIXED.toISOString(),
    };
    const message = { type: "message", message: user("valid"), ts: FIXED.toISOString() };
    await writeFile(
      join(dir, "mixed.jsonl"),
      [
        JSON.stringify(info),
        "{ broken",
        JSON.stringify(message),
        JSON.stringify({ type: "future_entry" }),
        JSON.stringify({ type: "message", message: { role: "user" } }),
        '{"type":"message"',
      ].join("\n"),
      "utf8",
    );

    const store = new SessionStore({ directory: dir, now: fixedNow });
    const loaded = await store.load("mixed");

    assert.deepEqual(loaded.messages, [user("valid")]);
    assert.equal(loaded.warnings.length, 4);
    assert.match(loaded.warnings[0] ?? "", /line 2: invalid JSON/);
    assert.match(loaded.warnings[1] ?? "", /line 4: unrecognized/);
    assert.match(loaded.warnings[2] ?? "", /line 5: unrecognized/);
    assert.match(loaded.warnings[3] ?? "", /line 6: invalid JSON/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("requires a session_info record", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    await writeFile(
      join(dir, "no-info.jsonl"),
      `${JSON.stringify({ type: "message", message: user("hi"), ts: FIXED.toISOString() })}\n`,
      "utf8",
    );
    const store = new SessionStore({ directory: dir, now: fixedNow });

    await assert.rejects(
      () => store.load("no-info"),
      (error: unknown) => error instanceof CodeAiError && error.code === "invalid_session",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("appendCompaction records the retained tail for exact resume", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const store = new SessionStore({ directory: dir, now: fixedNow });
    await store.create({ id: "compact-tail", cwd: ".", provider: "mock", model: "mock-echo" });
    await store.appendMessage("compact-tail", user("old question"));
    await store.appendMessage("compact-tail", assistant("old answer"));

    const retained = [assistant("recent answer"), user("recent question")];
    await store.appendCompaction("compact-tail", {
      summary: "Older work is summarized.",
      tokensBefore: 900,
      tokensAfter: 120,
      retained,
    });
    await store.appendMessage("compact-tail", assistant("after compaction"));

    const loaded = await store.load("compact-tail");
    assert.deepEqual(loaded.messages, [
      {
        role: "user",
        content: [
          { type: "text", text: "[Previous conversation summary]: Older work is summarized." },
        ],
      },
      ...retained,
      assistant("after compaction"),
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compaction records may omit the retained tail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const store = new SessionStore({ directory: dir, now: fixedNow });
    await store.create({ id: "compact-legacy", cwd: ".", provider: "mock", model: "mock-echo" });
    await store.appendMessage("compact-legacy", user("old question"));
    await store.appendCompaction("compact-legacy", {
      summary: "Legacy summary.",
      tokensBefore: 10,
      tokensAfter: 5,
    });

    const loaded = await store.load("compact-legacy");
    assert.equal(loaded.messages.length, 1);
    assert.match(
      loaded.messages[0]?.content[0]?.type === "text" ? loaded.messages[0].content[0].text : "",
      /^\[Previous conversation summary\]: Legacy summary\./,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("compaction replaces earlier messages with a summary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const store = new SessionStore({ directory: dir, now: fixedNow });
    await store.create({ id: "compact", cwd: ".", provider: "mock", model: "mock-echo" });
    await store.appendMessage("compact", user("old question"));
    await store.appendMessage("compact", assistant("old answer"));
    await store.appendEntry("compact", {
      type: "compaction",
      summary: "We discussed the old question.",
      tokensBefore: 900,
      tokensAfter: 40,
      ts: FIXED.toISOString(),
    });
    await store.appendMessage("compact", user("new question"));

    const loaded = await store.load("compact");
    assert.deepEqual(loaded.messages, [
      {
        role: "user",
        content: [
          { type: "text", text: "[Previous conversation summary]: We discussed the old question." },
        ],
      },
      user("new question"),
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("repairs interrupted tool calls when loading", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const store = new SessionStore({ directory: dir, now: fixedNow });
    await store.create({ id: "repair", cwd: ".", provider: "mock", model: "mock-echo" });

    await store.appendMessage("repair", user("read it"));
    await store.appendMessage("repair", {
      role: "assistant",
      content: [
        { type: "text", text: "Reading." },
        { type: "tool_use", id: "call-1", name: "read", input: { path: "a.txt" } },
      ],
    });
    await store.appendEntry("repair", {
      type: "message",
      ts: FIXED.toISOString(),
      message: {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "orphan", content: "stale" }],
      },
    });

    const loaded = await store.load("repair");
    assert.deepEqual(loaded.messages, [user("read it"), assistant("Reading.")]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("lists sessions newest first and filters by working directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    let tick = 0;
    const now = (): Date => new Date(FIXED.getTime() + tick++ * 1000);
    const store = new SessionStore({ directory: dir, now });

    await store.create({ id: "first", cwd: "A", provider: "mock", model: "mock-echo" });
    await store.create({ id: "second", cwd: "B", provider: "mock", model: "mock-echo" });
    await store.create({ id: "third", cwd: "A", provider: "mock", model: "mock-echo" });
    await writeFile(join(dir, "broken.jsonl"), "not json\n", "utf8");
    await writeFile(join(dir, "ignored.txt"), "ignored", "utf8");

    const all = await store.list();
    assert.deepEqual(
      all.map((session) => session.id),
      ["third", "second", "first"],
    );

    const latestA = await store.latest("A");
    assert.equal(latestA?.id, "third");
    assert.equal(await store.latest("missing"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("reports missing sessions and refuses to append to them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "code-ai-sessions-"));
  try {
    const store = new SessionStore({ directory: dir, now: fixedNow });

    assert.equal(await store.exists("missing"), false);
    await assert.rejects(
      () => store.load("missing"),
      (error: unknown) => error instanceof CodeAiError && error.code === "session_not_found",
    );
    await assert.rejects(
      () => store.appendMessage("missing", user("hi")),
      (error: unknown) => error instanceof CodeAiError && error.code === "session_not_found",
    );
    assert.deepEqual(await store.list(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
