import assert from "node:assert/strict";
import test from "node:test";

import {
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

test("the action diagnostic ring stays bounded under repeated rejections", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  await startActionAdapter(adapter, transport);

  const holding = adapter.actions.pressKeys({ keys: { forward: true }, durationMs: 600 });
  for (let index = 0; index < 40; index += 1) {
    const rejected = await adapter.actions.look({ yaw: 0, pitch: 0.1 });
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.stopReason, "action_in_progress");
  }
  const diagnostics = adapter.readActionDiagnostics();
  assert.equal(diagnostics.length, 32);
  assert.ok(diagnostics.every((entry) => entry.kind === "concurrent_action_rejected"));

  await holding;
  await adapter.shutdown();
});

test("a dimension change during an action aborts it with environment_changed", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const pending = adapter.actions.pressKeys({ keys: { forward: true }, durationMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 80));
  bot.game.dimension = "the_nether";
  bot.emit("game");
  const result = await pending;

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "environment_changed");
  assert.equal(bot.controls.forward, false);
  assert.equal(adapter.readEnvironmentIdentity().dimension, "the_nether");
  assert.equal(adapter.readEnvironmentIdentity().sourceEpoch, 2);
  assert.ok(
    adapter
      .readActionDiagnostics()
      .some((entry) => entry.kind === "environment_changed_during_action")
  );
  await adapter.shutdown();
});

test("a receipt carries before/after captures, event identity and the action identity", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const first = await adapter.actions.look({ yaw: 0.2, pitch: 0.1 });
  const second = await adapter.actions.look({ yaw: 0.4, pitch: 0.1 });
  assert.notEqual(first.actionId, second.actionId);
  assert.match(first.actionId, /action:\d+$/);
  assert.ok(first.beforeCaptureId);
  assert.ok(first.afterCaptureId);
  assert.ok(first.evidenceRefs.includes(`capture:${first.beforeCaptureId as string}`));
  assert.ok(first.evidenceRefs.includes(`capture:${first.afterCaptureId as string}`));

  const holding = adapter.actions.pressKeys({ keys: { forward: true }, durationMs: 200 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  bot.emit("chat", "Steve", "hello");
  const observed = await holding;
  assert.equal(observed.sourceEventIds.length, 1);
  assert.match(observed.sourceEventIds[0], /:\d+$/);
  assert.equal(observed.eventSequences.length, 1);
  assert.ok((observed.eventSequences[0] ?? 0) >= 1);
  assert.ok(observed.evidenceRefs.some((ref) => ref.startsWith("event:")));

  await adapter.shutdown();
});


test("a connection loss between admission and the first side effect is not retried", async () => {
  const transport = createActionTransport();
  let armed = false;
  const adapter = createActionAdapter(transport, {
    now: () => {
      if (armed) {
        armed = false;
        transport.bots[0].emit("end", "test drop");
      }
      return Date.now();
    },
  });
  const bot = await startActionAdapter(adapter, transport);
  armed = true;

  const result = await adapter.actions.look({ yaw: 0.5, pitch: 0.1 });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "environment_changed");
  assert.equal(result.sdkOutcome, "unknown");
  assert.equal(bot.calls.filter((call) => call.method === "look").length, 0);
  await adapter.shutdown();
});
