import assert from "node:assert/strict";
import test from "node:test";
import { PermissionBroker } from "./permission.js";

const request = {
  toolName: "bash",
  mutating: true,
  input: { command: "npm test" },
  description: "Run a shell command.",
};

test("ask exposes a pending request and resolves with the answer", async () => {
  const broker = new PermissionBroker();
  let changes = 0;
  const unsubscribe = broker.subscribe(() => {
    changes += 1;
  });

  const decision = broker.ask(request);
  assert.equal(broker.getSnapshot()?.request.toolName, "bash");

  broker.respond({ type: "allow_session" });
  assert.deepEqual(await decision, { type: "allow_session" });
  assert.equal(broker.getSnapshot(), undefined);
  assert.equal(changes, 2);

  unsubscribe();
  broker.respond({ type: "allow" });
  assert.equal(changes, 2);
});

test("cancel denies the pending request", async () => {
  const broker = new PermissionBroker();
  const decision = broker.ask(request);

  broker.cancel("Stopped by the user.");

  assert.deepEqual(await decision, { type: "deny", reason: "Stopped by the user." });
  assert.equal(broker.getSnapshot(), undefined);
});

test("cancel without a pending request is a no-op", () => {
  const broker = new PermissionBroker();
  assert.doesNotThrow(() => broker.cancel());
});

test("a second concurrent request is rejected", async () => {
  const broker = new PermissionBroker();
  const first = broker.ask(request);

  await assert.rejects(broker.ask({ ...request, toolName: "write" }), /already pending/);

  broker.respond({ type: "allow" });
  assert.deepEqual(await first, { type: "allow" });
});

test("snapshots stay referentially stable between changes", () => {
  const broker = new PermissionBroker();
  assert.equal(broker.getSnapshot(), broker.getSnapshot());

  void broker.ask(request);
  const pending = broker.getSnapshot();
  assert.equal(pending, broker.getSnapshot());

  broker.cancel();
  assert.equal(broker.getSnapshot(), undefined);
});
