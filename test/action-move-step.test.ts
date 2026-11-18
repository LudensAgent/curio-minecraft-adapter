import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

function floor(
  from: { x: number; z: number },
  to: { x: number; z: number },
  y = 63
) {
  const blocks = [];
  for (let x = Math.min(from.x, to.x); x <= Math.max(from.x, to.x); x += 1) {
    for (let z = Math.min(from.z, to.z); z <= Math.max(from.z, to.z); z += 1) {
      blocks.push(block("stone", { x, y, z }));
    }
  }
  return blocks;
}

test("move_step validates every bounded input before invoking the SDK", async () => {
  const cases = [
    { label: "bad direction", request: { direction: "X", distance: 1 } },
    { label: "nan distance", request: { direction: "N", distance: Number.NaN } },
    { label: "zero distance", request: { direction: "N", distance: 0 } },
    { label: "too far", request: { direction: "N", distance: 9 } },
    { label: "bad duration", request: { direction: "N", distance: 1, maxDurationMs: 50 } },
    { label: "bad timeout", request: { direction: "N", distance: 1, timeoutMs: 0 } },
  ] as const;

  for (const item of cases) {
    const transport = createActionTransport({ blocks: floor({ x: 0, z: -3 }, { x: 0, z: 1 }) });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.moveStep(item.request as never);
    assert.equal(result.status, "rejected", item.label);
    assert.equal(result.stopReason, item.label === "bad timeout" ? "invalid_input" : "invalid_input");
    assert.equal(bot.controls.forward, false);
    assert.equal(methods(bot).includes("look"), false, item.label);
    await adapter.shutdown();
  }
});

test("move_step refuses an ungrounded body instead of inventing a jump", async () => {
  const transport = createActionTransport({ onGround: false });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.moveStep({ direction: "N", distance: 1 });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "not_grounded");
  assert.equal(bot.controls.forward, false);
  assert.equal(methods(bot).includes("jump"), false);
  await adapter.shutdown();
});

test("move_step completes only with measured displacement and a read support", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -4 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const before = bot.getPosition();

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 1,
    maxDurationMs: 2000,
  });

  assert.equal(result.status, "completed");
  assert.equal(result.stopReason, null);
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.effectsKnown, true);
  assert.ok(result.beforeCaptureId);
  assert.ok(result.afterCaptureId);
  const after = bot.getPosition();
  assert.ok(before.z - after.z >= 0.85, `expected northward travel, got ${before.z - after.z}`);
  assert.equal(bot.controls.forward, false);
  assert.ok(result.controlState?.releaseConfirmed);
  assert.deepEqual(
    result.expectedEffects.map((effect) => effect.kind),
    ["self.position", "self.on_ground"]
  );
  assert.ok(result.observedEffects.some((effect) => effect.kind === "world.support_block"));
  assert.equal(methods(bot).includes("dig"), false);
  assert.equal(methods(bot).includes("placeBlock"), false);
  assert.equal(methods(bot).includes("jump"), false);
  assert.equal(methods(bot).includes("clearControlStates"), false);
  await adapter.shutdown();
});

test("move_step reports a blocked stop with no invented route", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -4 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.autoMove = false;

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 1,
    maxDurationMs: 700,
  });

  assert.equal(result.status, "failed");
  assert.equal(result.stopReason, "blocked");
  assert.equal(result.attribution, "observed_but_unattributed");
  assert.equal(bot.controls.forward, false);
  assert.equal(methods(bot).includes("clearControlStates"), false);
  await adapter.shutdown();
});

test("move_step stops before a missing support edge or a hazard", async (t) => {
  await t.test("edge", async () => {
    const blocks = [
      ...floor({ x: 0, z: 0 }, { x: 0, z: 0 }),
      block("air", { x: 0, y: 63, z: -1 }, { boundingBox: "empty", diggable: false }),
    ];
    const transport = createActionTransport({ blocks });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.moveStep({
      direction: "N",
      distance: 1,
      maxDurationMs: 1200,
    });

    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "edge");
    assert.ok(bot.getPosition().z > 0.3, "must not step off the observed edge");
    await adapter.shutdown();
  });

  await t.test("hazard", async () => {
    const blocks = [...floor({ x: 0, z: 0 }, { x: 0, z: 0 })];
    blocks.push(block("lava", { x: 0, y: 64, z: -1 }, { boundingBox: "empty" }));
    const transport = createActionTransport({ blocks });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.moveStep({
      direction: "N",
      distance: 1,
      maxDurationMs: 1200,
    });

    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "hazard");
    assert.ok(bot.getPosition().z > 0.3, "must not step into lava");
    await adapter.shutdown();
  });
});

test("move_step cancellation releases forward and reports actual partial travel", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -6 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const controller = new AbortController();

  const pending = adapter.actions.moveStep({
    direction: "N",
    distance: 5,
    maxDurationMs: 5000,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "aborted");
  assert.equal(bot.controls.forward, false);
  assert.equal(result.controlState?.releaseConfirmed, true);
  const travelled = (result.observedEffects[0]?.observed as { travelled?: number } | undefined)
    ?.travelled;
  assert.ok((travelled ?? 0) > 0.05);
  await adapter.shutdown();
});

test("move_step timeout stops at the runtime bound and releases controls", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -10 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 8,
    maxDurationMs: 5000,
    timeoutMs: 200,
  });

  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "timeout");
  assert.equal(bot.controls.forward, false);
  await adapter.shutdown();
});

test("a connection end during movement stops the segment without a replay", async () => {
  const transport = createActionTransport({
    blocks: floor({ x: 0, z: -6 }, { x: 0, z: 1 }),
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const pending = adapter.actions.moveStep({
    direction: "N",
    distance: 5,
    maxDurationMs: 5000,
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  bot.emit("end", "server closed");
  const result = await pending;

  assert.ok(result.status === "partial" || result.status === "cancelled");
  assert.equal(result.stopReason, "connection_lost");
  assert.equal(bot.controls.forward, false);
  assert.equal(transport.calls.length, 1);
  await adapter.shutdown();
});
