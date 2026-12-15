import assert from "node:assert/strict";
import test from "node:test";
import { CodeAiError } from "../errors.js";
import type { SessionPermissionManager } from "../permissions/index.js";
import type { AgentRuntime } from "../runtime.js";
import { PermissionBroker } from "./permission.js";
import { assertInteractiveTui, runTui, type TuiStreams } from "./run.js";

function streams(inputTty: boolean, outputTty: boolean): TuiStreams {
  return {
    stdin: { isTTY: inputTty } as unknown as NodeJS.ReadableStream,
    stdout: { isTTY: outputTty } as unknown as NodeJS.WritableStream,
    stderr: { isTTY: outputTty } as unknown as NodeJS.WritableStream,
  };
}

test("non-TTY streams are rejected with a clear error", () => {
  for (const value of [streams(false, false), streams(true, false), streams(false, true)]) {
    assert.throws(
      () => assertInteractiveTui(value),
      (error: unknown) =>
        error instanceof CodeAiError && /interactive terminal/.test(error.message),
    );
  }
});

test("a TTY input and output pass the guard", () => {
  assert.doesNotThrow(() => assertInteractiveTui(streams(true, true)));
});

test("runTui refuses to mount without a TTY", async () => {
  await assert.rejects(
    runTui({
      runtime: {} as AgentRuntime,
      permissions: {} as SessionPermissionManager,
      broker: new PermissionBroker(),
      streams: streams(false, false),
    }),
    (error: unknown) => error instanceof CodeAiError && error.code === "not_a_tty",
  );
});
