import assert from "node:assert/strict";
import { test } from "node:test";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";

test("float guard owns jump across look and airborne bobbing, then releases on dry footing", async (t) => {
  const transport = createActionTransport({ blocks: [block("air", { x: 0, y: 64, z: 0 })] });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  const capabilities = createMinecraftCapabilities({ body: adapter });
  assert.equal((await adapter.actions.floatGuard!({ state: "hold" })).stopReason, "not_in_water");

  bot.entity.isInWater = true;
  bot.entity.onGround = false;
  const hold = await adapter.actions.floatGuard!({ state: "hold" });
  assert.equal(hold.status, "completed", hold.summary);
  assert.equal(bot.controls.jump, true);
  assert.equal(capabilities.playerStatus().floating, true);
  assert.deepEqual(adapter.captureSnapshot().observations.find(({ key }) => key === "self.floating")?.value,
    { type: "boolean", value: true });

  bot.entity.isInWater = false;
  bot.emit("physicsTick");
  await adapter.actions.look({ yaw: 1, pitch: 0 });
  assert.equal(adapter.actions.floating, true);
  assert.equal(bot.controls.jump, true);

  bot.entity.onGround = true;
  bot.emit("physicsTick");
  assert.equal(adapter.actions.floating, false);
  assert.equal(bot.controls.jump, false);
  assert.equal(bot.listenerCount("physicsTick"), 0);
  const release = await adapter.actions.floatGuard!({ state: "release" });
  assert.deepEqual(release.observedEffects[0]?.observed, {
    floating: false, wasFloating: false, heldDurationMs: 0, releaseReason: "dry_ground",
  });
});

test("float guard releases at its ceiling, on abort, on mount and when movement takes over", async (t) => {
  for (const reason of ["timeout", "aborted", "mounted", "superseded", "explicit"] as const) {
    await t.test(reason, async (t) => {
      let now = 0;
      const cell = { x: 0, y: 64, z: 0 };
      const transport = createActionTransport({ blocks: [block("water", cell)] });
      const adapter = createActionAdapter(transport, { now: () => now });
      t.after(() => adapter.shutdown());
      const bot = await startActionAdapter(adapter, transport);
      bot.entity.isInWater = false;
      bot.entity.onGround = true;
      const controller = new AbortController();
      if (reason === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
      const floatGuard = adapter.actions.floatGuard!;
      assert.equal((await floatGuard({ state: "hold", maxDurationMs: 1_000, signal: controller.signal })).status, "completed");
      bot.emit("physicsTick");
      assert.equal(adapter.actions.floating, true, "wet feet keep the guard active");
      now = 250;
      if (reason === "timeout") {
        t.mock.timers.tick(999);
        assert.equal(bot.controls.jump, true);
        t.mock.timers.tick(1);
      } else if (reason === "aborted") controller.abort();
      else if (reason === "mounted") {
        bot.vehicle = { id: 2, name: "boat", type: "object", isValid: true, position: cell };
        bot.emit("physicsTick");
      } else if (reason === "superseded") {
        const from = bot.calls.length;
        await adapter.actions.pressKeys({ keys: { jump: true }, durationMs: 50 });
        assert.deepEqual(bot.calls.slice(from).filter(({ method }) => method === "setControlState").map(({ args }) => args),
          [["jump", false], ["jump", true], ["jump", false]]);
      }
      const release = await floatGuard({ state: "release" });
      assert.deepEqual(release.observedEffects[0]?.observed, {
        floating: false, wasFloating: reason === "explicit", heldDurationMs: reason === "explicit" ? 250 : 0, releaseReason: reason,
      });
      assert.equal(bot.controls.jump, false);
      assert.equal(bot.listenerCount("physicsTick"), 0);
    });
  }
});

test("float guard swaps abort signals on renewal and clears on owner death", async (t) => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.entity.isInWater = true;
  const floatGuard = adapter.actions.floatGuard!;
  const first = new AbortController();
  assert.equal((await floatGuard({ state: "hold", signal: first.signal })).status, "completed");
  assert.equal((await floatGuard({ state: "hold" })).status, "completed");
  first.abort();
  assert.equal(bot.controls.jump, true);
  assert.equal(bot.listenerCount("physicsTick"), 1);
  bot.emit("death");
  assert.equal(adapter.actions.floating, false);
  assert.equal(bot.controls.jump, false);
  assert.equal(bot.listenerCount("physicsTick"), 0);
});

test("float guard rejects invalid inputs and uses unknown when jump release throws", async (t) => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.entity.isInWater = true;
  const floatGuard = adapter.actions.floatGuard!;
  for (const maxDurationMs of [999, 1_000.5, 120_001]) {
    assert.equal((await floatGuard({ state: "hold", maxDurationMs })).stopReason, "invalid_input");
  }
  const controller = new AbortController();
  assert.equal((await floatGuard({ state: "hold", maxDurationMs: 120_000, signal: controller.signal })).status, "completed");
  bot.failControlRelease = true;
  controller.abort();
  assert.equal(adapter.actions.floating, null);
  const observation = adapter.captureSnapshot().observations.find(({ key }) => key === "self.floating");
  assert.equal(observation?.status, "unknown");
  assert.equal(observation?.value, undefined);
  assert.equal(bot.listenerCount("physicsTick"), 0);
  assert.ok(adapter.readActionDiagnostics().some(({ kind, actionType }) =>
    kind === "control_release_unconfirmed" && actionType === "float_guard"));
  bot.failControlRelease = false;
  assert.equal((await floatGuard({ state: "release" })).status, "completed");
  await adapter.shutdown();
  assert.equal(adapter.captureSnapshot().observations.some(({ key }) => key === "self.floating"), false);
});

test("float guard cleans up a failed jump press and cancellation during dispatch", async (t) => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  bot.entity.isInWater = true;
  const floatGuard = adapter.actions.floatGuard!;

  const admitted = new AbortController();
  const pending = floatGuard({ state: "hold", signal: admitted.signal });
  admitted.abort();
  assert.equal((await pending).stopReason, "aborted");
  assert.equal(bot.controls.jump, false);

  bot.failControlPress = "jump";
  const failed = await floatGuard({ state: "hold" });
  assert.equal(failed.stopReason, "sdk_error");
  assert.equal(adapter.actions.floating, false);
  assert.equal(bot.controls.jump, false);
  bot.failControlPress = null;

  const duringPress = new AbortController();
  const setControl = bot.setControlState.bind(bot);
  bot.setControlState = (key, held) => {
    setControl(key, held);
    if (key === "jump" && held) duringPress.abort();
  };
  assert.equal((await floatGuard({ state: "hold", signal: duringPress.signal })).stopReason, "aborted");
  assert.equal(adapter.actions.floating, false);
  assert.equal(bot.controls.jump, false);
  assert.equal(bot.listenerCount("physicsTick"), 0);

  Object.defineProperty(bot, "setControlState", { value: undefined });
  assert.equal((await floatGuard({ state: "hold" })).stopReason, "unsupported");
});
