import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { HELP_TEXT, main, VERSION } from "./main.js";
import { SessionStore } from "./session/index.js";

function capture(): {
  io: { stdout: (text: string) => void; stderr: (text: string) => void };
  out: () => string;
  err: () => string;
} {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    },
    out: () => stdout,
    err: () => stderr,
  };
}

function withEnv<T>(updates: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(updates)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return fn().finally(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("prints help when run without arguments", async () => {
  const output = capture();
  const code = await main([], output.io);

  assert.equal(code, 0);
  assert.equal(output.out(), HELP_TEXT);
  assert.equal(output.err(), "");
});

test("prints help and version", async () => {
  const help = capture();
  assert.equal(await main(["--help"], help.io), 0);
  assert.equal(help.out(), HELP_TEXT);

  const version = capture();
  assert.equal(await main(["--version"], version.io), 0);
  assert.equal(version.out(), `${VERSION}\n`);
});

test("reports an unknown option as a usage error", async () => {
  const output = capture();
  const code = await main(["--nope"], output.io);

  assert.equal(code, 2);
  assert.equal(output.out(), "");
  assert.equal(
    output.err(),
    "code_ai: Unknown option '--nope'.\nRun 'code_ai --help' for usage.\n",
  );
});

test("reports a missing prompt when only flags are supplied", async () => {
  const output = capture();
  const code = await main(["--provider", "mock"], output.io);

  assert.equal(code, 2);
  assert.equal(output.out(), "");
  assert.equal(output.err(), "code_ai: no prompt provided.\nRun 'code_ai --help' for usage.\n");
});

test("streams a reply with the mock provider", async () => {
  const output = capture();
  const code = await main(["--provider", "mock", "hello"], output.io);

  assert.equal(code, 0);
  assert.equal(output.out(), "[mock] hello\n");
  assert.equal(output.err(), "");
});

test("uses the provider default model and accepts an explicit model", async () => {
  const byDefault = capture();
  assert.equal(await main(["--provider", "mock", "hello"], byDefault.io), 0);

  const explicit = capture();
  assert.equal(await main(["--provider", "mock", "--model", "mock-echo", "hello"], explicit.io), 0);
  assert.equal(explicit.out(), "[mock] hello\n");
});

test("rejects an unknown provider", async () => {
  const output = capture();
  const code = await main(["--provider", "bogus", "hello"], output.io);

  assert.equal(code, 2);
  assert.match(output.err(), /Unknown provider 'bogus'/);
});

test("reports a missing Gemini key cleanly", async () => {
  const output = capture();
  const code = await withEnv({ GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined }, () =>
    main(["--provider", "gemini", "hello"], output.io),
  );

  assert.equal(code, 2);
  assert.equal(output.out(), "");
  assert.match(output.err(), /GEMINI_API_KEY/);
});

test("reports a missing Anthropic or Groq key cleanly", async () => {
  const anthropic = capture();
  assert.equal(
    await main(["--provider", "anthropic", "hello"], anthropic.io, undefined, { env: {} }),
    2,
  );
  assert.equal(anthropic.out(), "");
  assert.match(anthropic.err(), /ANTHROPIC_API_KEY/);

  const groq = capture();
  assert.equal(
    await main(["--provider", "groq", "hello"], groq.io, undefined, {
      env: { CODE_AI_PROVIDER: "groq" },
    }),
    2,
  );
  assert.equal(groq.out(), "");
  assert.match(groq.err(), /GROQ_API_KEY/);
});

test("returns 130 when the signal is already aborted", async () => {
  const output = capture();
  const controller = new AbortController();
  controller.abort();

  const code = await main(["--provider", "mock", "hello"], output.io, controller.signal);

  assert.equal(code, 130);
  assert.equal(output.out(), "");
  assert.equal(output.err(), "code_ai: interrupted\n");
});

async function writeSettings(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(value), "utf8");
}

test("loads provider and model from project settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-main-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    await writeSettings(join(cwd, ".code_ai", "settings.json"), {
      provider: "mock",
      model: "mock-echo",
    });
    const output = capture();

    const code = await main(["hello"], output.io, undefined, { cwd, homeDir: home, env: {} });

    assert.equal(code, 0);
    assert.equal(output.out(), "[mock] hello\n");
    assert.equal(output.err(), "");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("lets environment variables override project settings", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-main-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    await writeSettings(join(cwd, ".code_ai", "settings.json"), { provider: "gemini" });
    const output = capture();

    const code = await main(["hello"], output.io, undefined, {
      cwd,
      homeDir: home,
      env: { CODE_AI_PROVIDER: "mock" },
    });

    assert.equal(code, 0);
    assert.equal(output.out(), "[mock] hello\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loads a project .env without overriding the shell", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-main-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    await mkdir(cwd, { recursive: true });
    await writeFile(join(cwd, ".env"), "CODE_AI_PROVIDER=mock\nCODE_AI_MODEL=mock-echo\n", "utf8");
    const output = capture();

    const code = await main(["from dotenv"], output.io, undefined, { cwd, homeDir: home, env: {} });

    assert.equal(code, 0);
    assert.equal(output.out(), "[mock] from dotenv\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports invalid settings as a configuration error", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-main-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    await mkdir(join(cwd, ".code_ai"), { recursive: true });
    await writeFile(join(cwd, ".code_ai", "settings.json"), "{ broken", "utf8");
    const output = capture();

    const code = await main(["hello"], output.io, undefined, { cwd, homeDir: home, env: {} });

    assert.equal(code, 2);
    assert.match(output.err(), /Invalid JSON in settings file/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("creates, persists, and resumes a session", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-main-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  const options = { cwd, homeDir: home, env: { CODE_AI_PROVIDER: "mock" } };
  try {
    const first = capture();
    assert.equal(await main(["--session", "s1", "first"], first.io, undefined, options), 0);
    assert.equal(first.out(), "[mock] first\n");
    assert.equal(first.err(), "[session] s1\n");

    const sessionPath = join(home, ".code_ai", "sessions", "s1.jsonl");
    const raw = await readFile(sessionPath, "utf8");
    assert.match(raw, /"type":"session_info"/);
    assert.match(raw, /"provider":"mock"/);

    const second = capture();
    assert.equal(await main(["--session", "s1", "second"], second.io, undefined, options), 0);
    assert.equal(second.out(), "[mock] second\n");
    assert.equal(second.err(), "[session] s1\n");

    const store = new SessionStore({ directory: join(home, ".code_ai", "sessions") });
    const loaded = await store.load("s1");
    assert.equal(loaded.messages.length, 4);
    assert.equal(loaded.messages[0]?.role, "user");
    assert.equal(loaded.messages[1]?.role, "assistant");
    assert.equal(loaded.messages[2]?.role, "user");
    assert.equal(loaded.messages[3]?.role, "assistant");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports when --continue has no saved session", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-main-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    await mkdir(cwd, { recursive: true });
    const output = capture();

    const code = await main(["--continue", "hello"], output.io, undefined, {
      cwd,
      homeDir: home,
      env: { CODE_AI_PROVIDER: "mock" },
    });

    assert.equal(code, 2);
    assert.match(output.err(), /No saved sessions found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a bare interactive invocation starts the REPL and auto-creates a session", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-main-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  let stdout = "";
  let stderr = "";
  let closed = false;
  const lines: Array<string | undefined> = [undefined];
  try {
    const code = await main(
      ["--provider", "mock"],
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: (text) => {
          stderr += text;
        },
      },
      undefined,
      {
        cwd,
        homeDir: home,
        env: { CODE_AI_PROVIDER: "mock" },
        interactive: true,
        replIO: {
          read: async () => lines.shift(),
          write: (text) => {
            stdout += text;
          },
          error: (text) => {
            stderr += text;
          },
          close: () => {
            closed = true;
          },
        },
      },
    );

    assert.equal(code, 0);
    assert.match(stdout, /code_ai REPL/);
    assert.match(stdout, /Session: /);
    assert.equal(stderr, "");
    assert.equal(closed, true);

    const store = new SessionStore({ directory: join(home, ".code_ai", "sessions") });
    assert.equal((await store.list()).length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an interactive terminal with a prompt still uses print mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-main-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  try {
    const output = capture();
    const code = await main(["--provider", "mock", "hello"], output.io, undefined, {
      cwd,
      homeDir: home,
      env: { CODE_AI_PROVIDER: "mock" },
      interactive: true,
    });

    assert.equal(code, 0);
    assert.equal(output.out(), "[mock] hello\n");
    assert.equal(output.err(), "");

    const store = new SessionStore({ directory: join(home, ".code_ai", "sessions") });
    assert.equal((await store.list()).length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("--tui rejects non-interactive streams before starting", async () => {
  const output = capture();
  const streams = {
    stdin: { isTTY: false } as unknown as NodeJS.ReadableStream,
    stdout: { isTTY: false } as unknown as NodeJS.WritableStream,
    stderr: { isTTY: false } as unknown as NodeJS.WritableStream,
  };

  const code = await main(["--tui"], output.io, undefined, {
    env: { CODE_AI_PROVIDER: "mock" },
    tuiStreams: streams,
  });

  assert.equal(code, 2);
  assert.match(output.err(), /requires an interactive terminal/);
});

test("--continue resumes the newest session for the directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "code-ai-main-"));
  const cwd = join(root, "project");
  const home = join(root, "home");
  let tick = 0;
  const now = (): Date => new Date(Date.UTC(2026, 11, 11, 10, 0, tick++));
  const options = { cwd, homeDir: home, env: { CODE_AI_PROVIDER: "mock" }, now };
  try {
    const first = capture();
    assert.equal(await main(["--session", "older", "old"], first.io, undefined, options), 0);
    const second = capture();
    assert.equal(await main(["--session", "newer", "new"], second.io, undefined, options), 0);

    const resumed = capture();
    assert.equal(await main(["--continue", "again"], resumed.io, undefined, options), 0);
    assert.equal(resumed.out(), "[mock] again\n");
    assert.equal(resumed.err(), "[session] newer\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
