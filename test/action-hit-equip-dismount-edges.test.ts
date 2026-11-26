import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const COW = {
  id: 7,
  name: "cow",
  type: "animal",
  isValid: true,
  position: { x: 1, y: 64, z: 0 },
  height: 1.4,
};

const AIR = block("air", { x: 0, y: 65, z: 0 }, { boundingBox: "empty", diggable: false });

test("hit_entity rejects an unreadable position and an unknown line of sight", async (t) => {
  await t.test("position unreadable", async () => {
    const transport = createActionTransport({
      entities: [{ ...COW, position: { x: Number.NaN, y: 64, z: 0 } }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.hitEntity({ entityId: 7 });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "target_unreadable");
    assert.equal(methods(bot).includes("attack"), false);
    await adapter.shutdown();
  });

  await t.test("line of sight unknown", async () => {
    const transport = createActionTransport({ entities: [{ ...COW }] });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.hitEntity({ entityId: 7 });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "line_of_sight_unknown");
    assert.equal(methods(bot).includes("attack"), false);
    await adapter.shutdown();
  });

  await t.test("timeout while confirming the effect", async () => {
    const transport = createActionTransport({ entities: [{ ...COW }], blocks: [AIR] });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.attackHasNoEffect = true;
    const result = await adapter.actions.hitEntity({ entityId: 7, timeoutMs: 120 });
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "timeout");
    assert.equal(result.sdkOutcome, "returned");
    assert.equal(bot.calls.filter((call) => call.method === "attack").length, 1);
    await adapter.shutdown();
  });
});

test("equip rejects invalid destinations and reports SDK failures", async (t) => {
  await t.test("invalid destination", async () => {
    const transport = createActionTransport({
      items: [{ name: "shield", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.equip({
      item: "shield",
      destination: "tail" as never,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "invalid_input");
    assert.equal(methods(bot).includes("equip"), false);
    await adapter.shutdown();
  });

  await t.test("ambiguous stacks", async () => {
    const transport = createActionTransport({
      items: [
        { name: "shield", count: 1, slot: 38 },
        { name: "shield", count: 1, slot: 39, durabilityUsed: 6 },
      ],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.equip({ item: "shield", destination: "off-hand" });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "inventory_slot_required");
    await adapter.shutdown();
  });

  await t.test("SDK equip failure", async () => {
    const transport = createActionTransport({
      items: [{ name: "shield", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.equipThrows = true;
    const result = await adapter.actions.equip({
      item: "shield",
      destination: "off-hand",
      inventorySlot: 38,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "sdk_error");
    assert.equal(result.sdkOutcome, "threw");
    await adapter.shutdown();
  });

  await t.test("cancellation during equip", async () => {
    const transport = createActionTransport({
      items: [{ name: "shield", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.hangEquip = true;
    const controller = new AbortController();
    const pending = adapter.actions.equip({
      item: "shield",
      destination: "off-hand",
      inventorySlot: 38,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    const result = await pending;
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "aborted");
    assert.equal(result.sdkOutcome, "unknown");
    assert.equal(result.effectsKnown, true);
    assert.equal(result.observedOutcome, "not_observed");
    await adapter.shutdown();
  });
});

test("dismount reports SDK failure and interruption separately", async (t) => {
  await t.test("SDK failure", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.vehicle = { ...COW };
    bot.dismountThrows = true;
    const result = await adapter.actions.dismount({});
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "sdk_error");
    assert.notEqual(bot.vehicle, null);
    await adapter.shutdown();
  });

  await t.test("timeout while still riding", async () => {
    const transport = createActionTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.vehicle = { ...COW };
    bot.failDismount = true;
    const result = await adapter.actions.dismount({ timeoutMs: 200 });
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "timeout");
    assert.equal(result.observedOutcome, "not_observed");
    assert.equal(result.effectsKnown, true);
    assert.notEqual(bot.vehicle, null);
    await adapter.shutdown();
  });
});


test("equip reports completed when the destination readback confirms the item despite an SDK throw", async () => {
  const transport = createActionTransport({
    items: [{ name: "shield", count: 1, slot: 38 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.equipAppliesThenThrows = true;

  const result = await adapter.actions.equip({
    item: "shield",
    destination: "offhand" as never,
    inventorySlot: 38,
  });
  // Re-run with the legal destination; the invalid one above must reject.
  assert.equal(result.status, "rejected");

  const applied = await adapter.actions.equip({
    item: "shield",
    destination: "hand",
    inventorySlot: 38,
  });
  assert.equal(applied.status, "completed");
  assert.equal(applied.observedOutcome, "confirmed");
  assert.equal(applied.sdkOutcome, "threw");
  assert.equal(bot.heldItem?.name, "shield");
  await adapter.shutdown();
});


test("dismount reports completed when the vehicle was cleared despite an SDK throw", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.vehicle = { ...COW };
  bot.dismountClearsThenThrows = true;

  const result = await adapter.actions.dismount({});
  assert.equal(result.status, "completed");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.sdkOutcome, "threw");
  assert.ok(result.diagnostics.some((entry) => /SDK error/.test(entry)));
  assert.equal(bot.vehicle, null);
  await adapter.shutdown();
});


test("equip reads the destination back when the SDK call is interrupted after applying", async () => {
  const transport = createActionTransport({
    items: [{ name: "shield", count: 1, slot: 38 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.equipAppliesThenHangs = true;
  const controller = new AbortController();

  const pending = adapter.actions.equip({
    item: "shield",
    destination: "hand",
    inventorySlot: 38,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "completed");
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(result.sdkOutcome, "unknown");
  assert.equal(bot.heldItem?.name, "shield");
  assert.ok(result.diagnostics.some((entry) => /interruption/.test(entry)));
  await adapter.shutdown();
});
