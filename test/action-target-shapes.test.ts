import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

test("block targets without a name or state are rejected as unreadable", async (t) => {
  await t.test("missing name", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.blockAt = () => ({ position: { x: 2, y: 63, z: 0 }, stateId: 1 });
    const result = await adapter.actions.mineCell({ position: { x: 2, y: 63, z: 0 } });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "target_unreadable");
    await adapter.shutdown();
  });

  await t.test("missing state id", async () => {
    const transport = createActionTransport({
      blocks: [block("stone", { x: 2, y: 63, z: 0 })],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const stone = bot.getBlock({ x: 2, y: 63, z: 0 });
    assert.ok(stone);
    Object.defineProperty(stone, "stateId", { value: undefined, configurable: true });
    const result = await adapter.actions.mineCell({
      position: { x: 2, y: 63, z: 0 },
      expectedStateId: 1,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "target_mismatch");
    await adapter.shutdown();
  });

  await t.test("missing properties reader", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", { x: 1, y: 64, z: 0 }, { props: { open: false } })],
      items: [{ name: "stone", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const door = bot.getBlock({ x: 1, y: 64, z: 0 });
    assert.ok(door);
    Object.defineProperty(door, "getProperties", { value: undefined, configurable: true });

    const result = await adapter.actions.interact({
      target: { kind: "block", position: { x: 1, y: 64, z: 0 } },
      item: "stone",
      inventorySlot: 36,
    });
    assert.equal(result.status, "unknown");
    await adapter.shutdown();
  });
});

test("empty inventory slots and missing inventory objects are distinguished", async (t) => {
  await t.test("empty requested slot", async () => {
    const transport = createActionTransport({
      items: [{ name: "shield", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.equip({
      item: "shield",
      destination: "off-hand",
      inventorySlot: 40,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_slot_empty");
    await adapter.shutdown();
  });

  await t.test("missing inventory object", async () => {
    const transport = createActionTransport({
      items: [{ name: "shield", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    Object.defineProperty(bot, "inventory", { value: null, configurable: true });
    const result = await adapter.actions.equip({ item: "shield", destination: "off-hand" });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_unreadable");
    await adapter.shutdown();
  });
});

test("a malformed entity collection is not scanned for a substitute target", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  Object.defineProperty(bot, "entities", { value: null, configurable: true });

  const result = await adapter.actions.hitEntity({ entityId: 7 });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "entity_gone");
  assert.equal(bot.calls.filter((call) => call.method === "attack").length, 0);
  await adapter.shutdown();
});

test("a missing self position rejects bounded movement instead of guessing a start", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.entity = { ...bot.entity, position: null };

  const result = await adapter.actions.moveStep({ direction: "N", distance: 1 });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "invalid_input");
  await adapter.shutdown();
});
