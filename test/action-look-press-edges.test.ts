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

test("look converts compass directions and world targets into Mineflayer radians and reports facing", async (t) => {
  await t.test("compass direction table", async () => {
    const cases = [
      { direction: "N", expectedYaw: 0, facing: "N(-Z)", pitch: undefined, expectedPitch: 0, tilt: "level" },
      { direction: "NE", expectedYaw: -Math.PI / 4, facing: "NE(+X,-Z)", pitch: undefined, expectedPitch: 0, tilt: "level" },
      { direction: "E", expectedYaw: -Math.PI / 2, facing: "E(+X)", pitch: 0.3, expectedPitch: 0.3, tilt: "up" },
      { direction: "SE", expectedYaw: (-3 * Math.PI) / 4, facing: "SE(+X,+Z)", pitch: -0.4, expectedPitch: -0.4, tilt: "down" },
      { direction: "S", expectedYaw: -Math.PI, facing: "S(+Z)", pitch: undefined, expectedPitch: 0, tilt: "level" },
      { direction: "SW", expectedYaw: (3 * Math.PI) / 4, facing: "SW(-X,+Z)", pitch: undefined, expectedPitch: 0, tilt: "level" },
      { direction: "W", expectedYaw: Math.PI / 2, facing: "W(-X)", pitch: undefined, expectedPitch: 0, tilt: "level" },
      { direction: "NW", expectedYaw: Math.PI / 4, facing: "NW(-X,-Z)", pitch: undefined, expectedPitch: 0, tilt: "level" },
    ] as const;

    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    for (const tc of cases) {
      const result = await adapter.actions.look({
        direction: tc.direction,
        ...(tc.pitch === undefined ? {} : { pitch: tc.pitch }),
      });
      assert.equal(result.status, "completed", tc.direction);
      const observedYaw = bot.entity.yaw as number;
      const yawDelta = Math.abs(
        (((observedYaw - tc.expectedYaw + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) - Math.PI
      );
      assert.ok(yawDelta < 0.001, `${tc.direction}: expected yaw ~${tc.expectedYaw}, got ${observedYaw}`);
      assert.ok(Math.abs((bot.entity.pitch as number) - tc.expectedPitch) < 0.001, tc.direction);
      assert.ok(result.summary.includes(`facing ${tc.facing}`), `${tc.direction}: ${result.summary}`);
      assert.ok(result.summary.includes(`(${tc.tilt})`), `${tc.direction}: ${result.summary}`);
    }
    await adapter.shutdown();
  });

  await t.test("world target derives Mineflayer yaw and pitch from eye position", async () => {
    const cases = [
      {
        label: "due south level (+Z)",
        eyeHeight: 1.62,
        target: { x: 0.5, y: 65.62, z: 10.5 },
        expectedYaw: Math.PI,
        expectedPitch: 0,
        facing: "S(+Z)",
        tilt: "level",
      },
      {
        label: "southeast and downward (+X, +Z, -Y)",
        eyeHeight: 1.62,
        target: { x: 4.5, y: 61.62, z: 4.5 },
        expectedYaw: (-3 * Math.PI) / 4,
        expectedPitch: Math.atan2(-4, Math.hypot(4, 4)),
        facing: "SE(+X,+Z)",
        tilt: "down",
      },
      {
        label: "straight up preserves current yaw",
        eyeHeight: 1.62,
        initialYaw: Math.PI / 2,
        target: { x: 0.5, y: 70.62, z: 0.5 },
        expectedYaw: Math.PI / 2,
        expectedPitch: Math.PI / 2,
        facing: "W(-X)",
        tilt: "up",
      },
      {
        label: "fallback eyeHeight 1.62 when entity.eyeHeight is absent",
        eyeHeight: undefined,
        target: { x: 0.5, y: 65.62, z: -9.5 },
        expectedYaw: 0,
        expectedPitch: 0,
        facing: "N(-Z)",
        tilt: "level",
      },
    ] as const;

    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    for (const tc of cases) {
      bot.entity = {
        position: { x: 0.5, y: 64, z: 0.5 },
        yaw: "initialYaw" in tc ? tc.initialYaw : 0,
        pitch: 0,
        ...(tc.eyeHeight === undefined ? {} : { eyeHeight: tc.eyeHeight }),
      };
      const result = await adapter.actions.look({ target: tc.target });
      assert.equal(result.status, "completed", tc.label);
      const observedYaw = bot.entity.yaw as number;
      const yawDelta = Math.abs(
        (((observedYaw - tc.expectedYaw + Math.PI) % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2) - Math.PI
      );
      assert.ok(yawDelta < 0.001, `${tc.label}: expected yaw ~${tc.expectedYaw}, got ${observedYaw}`);
      assert.ok(Math.abs((bot.entity.pitch as number) - tc.expectedPitch) < 0.001, tc.label);
      assert.ok(result.summary.includes(`facing ${tc.facing}`), `${tc.label}: ${result.summary}`);
      assert.ok(result.summary.includes(`(${tc.tilt})`), `${tc.label}: ${result.summary}`);
    }
    await adapter.shutdown();
  });

  await t.test("yaw without pitch defaults to level and rejects invalid selector combinations", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const levelNorth = await adapter.actions.look({ yaw: 0 });
    assert.equal(levelNorth.status, "completed");
    assert.equal(bot.entity.pitch, 0);
    assert.ok(levelNorth.summary.includes("facing N(-Z)"), levelNorth.summary);
    assert.ok(levelNorth.summary.includes("(level)"), levelNorth.summary);

    const rejections = [
      { label: "empty request", req: {} },
      { label: "pitch only", req: { pitch: 0 } },
      { label: "yaw and direction", req: { yaw: 0, direction: "S" as const } },
      { label: "direction and target", req: { direction: "S" as const, target: { x: 1, y: 65, z: 2 } } },
      { label: "target with pitch", req: { target: { x: 1, y: 65, z: 2 }, pitch: 0 } },
      { label: "invalid direction", req: { direction: "UP" as never } },
      { label: "non-finite target", req: { target: { x: Number.NaN, y: 65, z: 2 } } },
      { label: "target coinciding with eye", req: { target: { x: 0.5, y: 65.62, z: 0.5 } } },
    ] as const;

    bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62, yaw: 0, pitch: 0 };
    for (const tc of rejections) {
      const result = await adapter.actions.look(tc.req);
      assert.equal(result.status, "rejected", tc.label);
      assert.equal(result.stopReason, "invalid_input", tc.label);
    }

    bot.entity = {};
    const unreadablePos = await adapter.actions.look({ target: { x: 5, y: 65, z: 5 } });
    assert.equal(unreadablePos.status, "rejected");
    assert.equal(unreadablePos.stopReason, "invalid_input");

    await adapter.shutdown();
  });
});
