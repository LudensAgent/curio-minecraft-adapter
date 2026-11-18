import assert from "node:assert/strict";
import test from "node:test";

import {
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

test("look rejects non-finite angles and an unsupported transport", async (t) => {
  await t.test("non-finite yaw", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.look({ yaw: Number.NaN, pitch: 0 });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "invalid_input");
    assert.equal(methods(bot).includes("look"), false);
    await adapter.shutdown();
  });

  await t.test("pitch outside the legal range", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.look({ yaw: 0, pitch: Math.PI });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "invalid_input");
    await adapter.shutdown();
  });

  await t.test("transport without look", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    Object.defineProperty(bot, "look", { value: undefined, configurable: true });
    const result = await adapter.actions.look({ yaw: 0, pitch: 0.1 });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "unsupported");
    await adapter.shutdown();
  });
});

test("look reports an unreadable or mismatched pose instead of claiming success", async (t) => {
  await t.test("unreadable", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.entity = { position: { x: 0.5, y: 64, z: 0.5 } };
    bot.look = async () => undefined;
    Object.defineProperty(bot, "waitForTicks", { value: undefined, configurable: true });
    const result = await adapter.actions.look({ yaw: 0.5, pitch: 0.2 });
    assert.equal(result.status, "unknown");
    assert.equal(result.stopReason, "pose_unreadable");
    assert.equal(result.effectsKnown, false);
    await adapter.shutdown();
  });

  await t.test("mismatch", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.lookYawOffset = 0.5;
    const result = await adapter.actions.look({ yaw: 0.5, pitch: 0.2 });
    assert.equal(result.status, "unknown");
    assert.equal(result.stopReason, "pose_mismatch");
    assert.equal(result.observedOutcome, "not_observed");
    await adapter.shutdown();
  });
});

test("look normalizes yaw and does not require waitForTicks", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  Object.defineProperty(bot, "waitForTicks", { value: undefined, configurable: true });

  const result = await adapter.actions.look({ yaw: (3 * Math.PI) / 2, pitch: 0.1 });
  assert.equal(result.status, "completed");
  assert.ok(Math.abs((bot.entity.yaw as number) + Math.PI / 2) < 0.001);
  assert.equal(methods(bot).includes("waitForTicks"), false);
  await adapter.shutdown();
});

test("look surfaces an SDK error as an unconfirmed started action", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.lookThrows = true;

  const result = await adapter.actions.look({ yaw: 0.5, pitch: 0.1 });
  assert.equal(result.status, "unknown");
  assert.equal(result.sdkOutcome, "threw");
  assert.equal(result.stopReason, "sdk_error");
  assert.equal(result.effectsKnown, false);
  await adapter.shutdown();
});

test("look cancellation during the tick wait is reported as cancelled", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.waitForTicks = () => new Promise(() => undefined);
  const controller = new AbortController();

  const pending = adapter.actions.look({ yaw: 0.5, pitch: 0.1, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "completed");
  assert.equal(result.stopReason, null);
  assert.equal(result.sdkOutcome, "unknown");
  assert.equal(result.observedOutcome, "confirmed");
  assert.ok(result.diagnostics.some((entry) => /interrupted/.test(entry)));
  await adapter.shutdown();
});

test("press_keys rejects an over-long timeout and an unsupported transport", async (t) => {
  await t.test("timeout bound", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.pressKeys({
      keys: { forward: true },
      durationMs: 100,
      timeoutMs: 16_000,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "invalid_input");
    assert.equal(methods(bot).includes("setControlState"), false);
    await adapter.shutdown();
  });

  await t.test("unsupported transport", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    Object.defineProperty(bot, "setControlState", { value: undefined, configurable: true });
    const result = await adapter.actions.pressKeys({
      keys: { forward: true },
      durationMs: 100,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "unsupported");
    await adapter.shutdown();
  });
});
