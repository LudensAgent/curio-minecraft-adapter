import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

test("malformed SDK block and inventory shapes stay unknown instead of becoming facts", async (t) => {
  await t.test("non-record block", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.blockAt = () => 42;

    const result = await adapter.actions.mineCell({ position: { x: 2, y: 63, z: 0 } });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "target_unreadable");
    await adapter.shutdown();
  });

  await t.test("non-array inventory items", async () => {
    const transport = createActionTransport({
      items: [{ name: "shield", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.inventory.items = () => ({}) as never;

    const result = await adapter.actions.equip({ item: "shield", destination: "off-hand" });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_unreadable");
    await adapter.shutdown();
  });

  await t.test("malformed item entries are not chosen", async () => {
    const transport = createActionTransport({
      items: [{ name: "shield", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.inventory.items = () => [42, null, "shield", { count: 2 }] as never;

    const result = await adapter.actions.equip({ item: "shield", destination: "off-hand" });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "missing_item");
    await adapter.shutdown();
  });

  await t.test("non-record properties", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", { x: 1, y: 64, z: 0 }, { props: { open: false } })],
      items: [{ name: "stone", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const door = bot.getBlock({ x: 1, y: 64, z: 0 });
    assert.ok(door);
    door.getProperties = () => "open" as never;

    const result = await adapter.actions.interact({
      target: { kind: "block", position: { x: 1, y: 64, z: 0 } },
      item: "stone",
      inventorySlot: 36,
    });
    assert.equal(result.status, "unknown");
    assert.equal(result.stopReason, "effect_unconfirmed");
    await adapter.shutdown();
  });

  await t.test("non-array equipment slots", async () => {
    const transport = createActionTransport({
      items: [{ name: "shield", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.inventory.slots = undefined as never;
    bot.equip = async () => undefined;

    const result = await adapter.actions.equip({
      item: "shield",
      destination: "off-hand",
      inventorySlot: 38,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "equip_unconfirmed");
    await adapter.shutdown();
  });

  await t.test("non-finite inventory counts make the effect unknown", async () => {
    const transport = createActionTransport({
      items: [{ name: "snowball", count: 4, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const original = bot.inventory.items.bind(bot.inventory);
    bot.inventory.items = () =>
      original().map((item) => ({ ...item, count: Number.NaN })) as never;

    const result = await adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "self" },
    });
    assert.equal(result.status, "unknown");
    assert.equal(result.stopReason, "readback_unknown");
    assert.equal(result.effectsKnown, false);
    await adapter.shutdown();
  });
});

test("missing eye or entity height remains explicit instead of inventing reach", async (t) => {
  await t.test("hit without an eye position", async () => {
    const transport = createActionTransport({
      entities: [
        {
          id: 7,
          name: "cow",
          type: "animal",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
          height: 1.4,
        },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.entity = { ...bot.entity, eyeHeight: null };

    const result = await adapter.actions.hitEntity({ entityId: 7 });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "target_unreadable");
    await adapter.shutdown();
  });

  await t.test("entity without a height still uses the default aim point", async () => {
    const transport = createActionTransport({
      entities: [
        {
          id: 7,
          name: "cow",
          type: "animal",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
        },
      ],
      blocks: [block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false })],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);

    const result = await adapter.actions.hitEntity({ entityId: 7 });
    assert.equal(result.status, "unknown");
    assert.equal(result.sdkOutcome, "returned");
    await adapter.shutdown();
  });
});

test("look accepts boundary angles and normalizes out-of-range yaw", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);

  const boundary = await adapter.actions.look({ yaw: Math.PI, pitch: Math.PI / 2 });
  assert.equal(boundary.status, "completed");
  assert.ok(Math.abs((bot.entity.yaw as number) + Math.PI) < 0.001);

  const wrapped = await adapter.actions.look({ yaw: -3 * Math.PI, pitch: -Math.PI / 2 });
  assert.equal(wrapped.status, "completed");
  assert.ok(Math.abs((bot.entity.yaw as number) + Math.PI) < 0.001);
  await adapter.shutdown();
});
