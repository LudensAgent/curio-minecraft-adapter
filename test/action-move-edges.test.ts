import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

function floor(from: { x: number; z: number }, to: { x: number; z: number }) {
  const blocks = [];
  for (let x = Math.min(from.x, to.x); x <= Math.max(from.x, to.x); x += 1) {
    for (let z = Math.min(from.z, to.z); z <= Math.max(from.z, to.z); z += 1) {
      blocks.push(block("stone", { x, y: 63, z }));
    }
  }
  return blocks;
}

test("move_step rejects an over-long timeout, an unsupported transport and riding", async (t) => {
  await t.test("timeout bound", async () => {
    const transport = createActionTransport({ blocks: floor({ x: 0, z: -3 }, { x: 0, z: 1 }) });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.moveStep({
      direction: "N",
      distance: 1,
      timeoutMs: 9000,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "invalid_input");
    assert.equal(methods(bot).includes("look"), false);
    await adapter.shutdown();
  });

  await t.test("unsupported transport", async () => {
    const transport = createActionTransport({ blocks: floor({ x: 0, z: -3 }, { x: 0, z: 1 }) });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    Object.defineProperty(bot, "setControlState", { value: undefined, configurable: true });
    const result = await adapter.actions.moveStep({ direction: "N", distance: 1 });
    // The look write precedes the missing-control check.
    assert.equal(result.status, "unknown");
    assert.equal(result.stopReason, "unsupported");
    assert.equal(result.effectsKnown, false);
    await adapter.shutdown();
  });

  await t.test("transport without look", async () => {
    const transport = createActionTransport({ blocks: floor({ x: 0, z: -3 }, { x: 0, z: 1 }) });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    Object.defineProperty(bot, "look", { value: undefined, configurable: true });
    const result = await adapter.actions.moveStep({ direction: "N", distance: 1 });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "unsupported");
    await adapter.shutdown();
  });

  await t.test("riding", async () => {
    const transport = createActionTransport({ blocks: floor({ x: 0, z: -3 }, { x: 0, z: 1 }) });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.vehicle = {
      id: 9,
      name: "oak_boat",
      type: "object",
      isValid: true,
      position: { x: 0.5, y: 64, z: 0.5 },
      height: 0.6,
    };
    const result = await adapter.actions.moveStep({ direction: "N", distance: 1 });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "riding");
    await adapter.shutdown();
  });
});

test("move_step stops with a structured reason when terrain or the body becomes unreadable", async (t) => {
  await t.test("terrain unknown", async () => {
    const transport = createActionTransport({
      blocks: [block("stone", { x: 0, y: 63, z: 0 })],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.moveStep({
      direction: "N",
      distance: 1,
      maxDurationMs: 1200,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "terrain_unknown");
    assert.equal(bot.controls.forward, false);
    await adapter.shutdown();
  });

  await t.test("hazard under the feet", async () => {
    const blocks = [
      ...floor({ x: 0, z: 0 }, { x: 0, z: 0 }),
      block("lava", { x: 0, y: 64, z: 0 }, { boundingBox: "empty" }),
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
    assert.equal(result.stopReason, "hazard");
    assert.equal(bot.controls.forward, false);
    await adapter.shutdown();
  });

  await t.test("position unreadable mid-action", async () => {
    const transport = createActionTransport({
      blocks: floor({ x: 0, z: -8 }, { x: 0, z: 1 }),
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const timer = setTimeout(() => {
      bot.entity = { ...bot.entity, position: null };
    }, 100);

    const result = await adapter.actions.moveStep({
      direction: "N",
      distance: 5,
      maxDurationMs: 3000,
    });
    clearTimeout(timer);
    assert.equal(result.status, "unknown");
    assert.equal(result.stopReason, "position_unreadable");
    assert.equal(result.effectsKnown, false);
    assert.equal(bot.controls.forward, false);
    await adapter.shutdown();
  });

  await t.test("time limit with partial travel", async () => {
    const transport = createActionTransport({
      blocks: floor({ x: 0, z: -8 }, { x: 0, z: 1 }),
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.moveStep({
      direction: "N",
      distance: 8,
      maxDurationMs: 200,
    });
    assert.equal(result.status, "partial");
    assert.equal(result.stopReason, "time_limit");
    assert.equal(bot.controls.forward, false);
    await adapter.shutdown();
  });
});
