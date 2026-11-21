import assert from "node:assert/strict";
import test from "node:test";

import {
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

test("press_keys rejects arbitrary controls and unbounded durations before the SDK", async () => {
  const cases = [
    { label: "arbitrary control", request: { keys: { attack: true }, durationMs: 100 } },
    { label: "non-boolean", request: { keys: { forward: "yes" }, durationMs: 100 } },
    { label: "empty keys", request: { keys: {}, durationMs: 100 } },
    { label: "all false", request: { keys: { forward: false }, durationMs: 100 } },
    { label: "too short", request: { keys: { forward: true }, durationMs: 49 } },
    { label: "too long", request: { keys: { forward: true }, durationMs: 10_001 } },
    { label: "float duration", request: { keys: { forward: true }, durationMs: 100.5 } },
  ] as const;

  for (const item of cases) {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.pressKeys(item.request as never);
    assert.equal(result.status, "rejected", item.label);
    assert.equal(result.stopReason, "invalid_input", item.label);
    assert.equal(methods(bot).includes("setControlState"), false, item.label);
    await adapter.shutdown();
  }
});

test("press_keys holds exactly the requested allowlisted keys and releases them", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const pending = adapter.actions.pressKeys({
    keys: { forward: true, jump: true, sneak: true },
    durationMs: 180,
  });
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(bot.controls.forward, true);
  assert.equal(bot.controls.jump, true);
  assert.equal(bot.controls.sneak, true);
  assert.equal(bot.controls.back, false);

  const result = await pending;
  assert.equal(result.status, "completed");
  assert.equal(result.stopReason, null);
  assert.equal(result.controlState?.releaseConfirmed, true);
  assert.deepEqual(result.controlState?.keys, ["forward", "jump", "sneak"]);
  assert.equal(bot.controls.forward, false);
  assert.equal(bot.controls.jump, false);
  assert.equal(bot.controls.sneak, false);
  assert.equal(methods(bot).includes("clearControlStates"), false);
  assert.deepEqual(
    result.expectedEffects.map((effect) => effect.kind),
    ["self.controls", "self.position"]
  );
  assert.ok(result.observedEffects.some((effect) => effect.kind === "self.controls"));
  const position = result.observedEffects.find(
    (effect) => effect.kind === "self.position"
  );
  assert.ok(position);
  const observed = position.observed as {
    onGround?: unknown;
    supportStatus?: unknown;
  };
  assert.equal(observed.onGround, true);
  assert.equal(observed.supportStatus, "not_loaded");
  const landing = result.observedEffects.find(
    (effect) => effect.kind === "self.landing"
  );
  assert.ok(landing);
  const landingObserved = landing.observed as {
    feet?: unknown;
    onGround?: unknown;
    supportStatus?: unknown;
  };
  assert.ok(landingObserved.feet);
  assert.equal(landingObserved.onGround, true);
  assert.equal(landingObserved.supportStatus, "not_loaded");
  await adapter.shutdown();
});

test("press_keys times out inside the runtime bound and still releases controls", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.pressKeys({
    keys: { forward: true },
    durationMs: 1000,
    timeoutMs: 120,
  });

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "timeout");
  assert.equal(bot.controls.forward, false);
  assert.equal(result.controlState?.releaseConfirmed, true);
  await adapter.shutdown();
});

test("an already aborted request never presses a key", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const controller = new AbortController();
  controller.abort();

  const result = await adapter.actions.pressKeys({
    keys: { forward: true },
    durationMs: 100,
    signal: controller.signal,
  });

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "aborted");
  assert.equal(result.startedAt, null);
  assert.equal(result.sdkOutcome, "not_invoked");
  assert.equal(methods(bot).includes("setControlState"), false);
  await adapter.shutdown();
});

test("a disconnect during the hold releases the keys and keeps the observed facts", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const pending = adapter.actions.pressKeys({
    keys: { forward: true, sneak: true },
    durationMs: 3000,
  });
  await new Promise((resolve) => setTimeout(resolve, 80));
  bot.emit("end", "server closed");
  const result = await pending;

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "connection_lost");
  assert.equal(bot.controls.forward, false);
  assert.equal(bot.controls.sneak, false);
  assert.equal(result.controlState?.releaseConfirmed, true);
  assert.equal(transport.calls.length, 1);
  await adapter.shutdown();
});
