import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const DOOR = { x: 1, y: 64, z: 0 };
const COW = {
  id: 7,
  name: "cow",
  type: "animal",
  isValid: true,
  position: { x: 1, y: 64, z: 0 },
  height: 1.4,
};

function interactTransport(options: Parameters<typeof createActionTransport>[0] = {}) {
  return createActionTransport({
    blocks: [block("oak_door", DOOR, { props: { open: false } })],
    items: [
      { name: "stone", count: 4, slot: 36 },
      { name: "wheat", count: 3, slot: 37 },
    ],
    entities: [{ ...COW }],
    ...options,
  });
}

test("interact rejects contradictory item arguments and unreadable entity positions", async (t) => {
  await t.test("empty item string", async () => {
    const transport = interactTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.interact({
      target: { kind: "block", position: DOOR },
      item: "",
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "invalid_input");
    await adapter.shutdown();
  });

  await t.test("slot with empty hand", async () => {
    const transport = interactTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.interact({
      target: { kind: "block", position: DOOR },
      item: null,
      inventorySlot: 36,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "invalid_input");
    await adapter.shutdown();
  });

  await t.test("entity position unreadable", async () => {
    const transport = interactTransport({
      entities: [{ ...COW, position: { x: Number.NaN, y: 64, z: 0 } }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.interact({
      target: { kind: "entity", entityId: 7 },
      item: null,
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "target_unreadable");
    await adapter.shutdown();
  });
});

test("interact reports SDK failures without retrying either target kind", async (t) => {
  await t.test("block activation throws", async () => {
    const transport = interactTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.activateThrows = true;
    const result = await adapter.actions.interact({
      target: { kind: "block", position: DOOR },
      item: null,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "sdk_error");
    assert.equal(bot.getBlock(DOOR)?.props.open, false);
    assert.equal(bot.calls.filter((call) => call.method === "activateBlock").length, 1);
    await adapter.shutdown();
  });

  await t.test("entity activation throws", async () => {
    const transport = interactTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.activateThrows = true;
    const result = await adapter.actions.interact({
      target: { kind: "entity", entityId: 7 },
      item: null,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "sdk_error");
    await adapter.shutdown();
  });

  await t.test("empty hand cannot be prepared", async () => {
    const transport = interactTransport({
      items: Array.from({ length: 9 }, (_, index) => ({ name: "stone", count: 64, slot: 36 + index })),
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.heldItem = bot.items[0];
    bot.unequipThrows = true;
    const result = await adapter.actions.interact({
      target: { kind: "block", position: DOOR },
      item: null,
    });
    assert.equal(result.status, "unknown");
    assert.equal(result.stopReason, "sdk_error");
    assert.equal(methods(bot).includes("unequip"), true);
    assert.equal(methods(bot).includes("activateBlock"), false);
    await adapter.shutdown();
  });

  await t.test("entity disappears during the interaction", async () => {
    const transport = interactTransport();
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.removeEntityOnActivate = true;
    const result = await adapter.actions.interact({
      target: { kind: "entity", entityId: 7 },
      item: "wheat",
      inventorySlot: 37,
    });
    assert.equal(result.status, "completed");
    assert.ok(result.observedEffects.some((effect) => effect.observed === null));
    assert.equal(methods(bot).includes("mount"), false);
    await adapter.shutdown();
  });
});

test("use_item rejects an unreachable block and an equip that does not take effect", async (t) => {
  await t.test("out of reach", async () => {
    const transport = createActionTransport({
      position: { x: 8.5, y: 64, z: 8.5 },
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "snowball", count: 4, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const result = await adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "block", position: DOOR },
    });
    assert.equal(result.status, "rejected");
    assert.equal(result.stopReason, "out_of_reach");
    await adapter.shutdown();
  });

  await t.test("equip not confirmed", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "snowball", count: 4, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.failEquip = true;
    const result = await adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "self" },
    });
    // The equip call was invoked and may have written `held_item_slot`; it
    // cannot be reported as a pure pre-dispatch rejection.
    assert.equal(result.status, "failed");
    assert.equal(result.sdkOutcome, "returned");
    assert.equal(result.stopReason, "item_equip_unconfirmed");
    assert.equal(result.effectsKnown, true);
    assert.equal(methods(bot).includes("activateItem"), false);
    await adapter.shutdown();
  });
});

test("use_item reports SDK failures and unreadable effects", async (t) => {
  await t.test("activateItem throws", async () => {
    const transport = createActionTransport({
      items: [{ name: "snowball", count: 4, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.activateItem = () => {
      throw new Error("activate failed");
    };
    const result = await adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "self" },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "sdk_error");
    await adapter.shutdown();
  });

  await t.test("block activation throws", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "snowball", count: 4, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.activateThrows = true;
    const result = await adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "block", position: DOOR },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "sdk_error");
    assert.equal(bot.getBlock(DOOR)?.props.open, false);
    await adapter.shutdown();
  });

  await t.test("block readback unavailable after use", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "snowball", count: 4, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const original = bot.blockAt.bind(bot);
    const originalActivateBlock = bot.activateBlock.bind(bot);
    let afterUse = false;
    bot.activateBlock = async (targetBlock: Parameters<typeof originalActivateBlock>[0]) => {
      await originalActivateBlock(targetBlock);
      afterUse = true;
    };
    bot.blockAt = (position: { x: number; y: number; z: number }) => {
      if (afterUse && position.x === DOOR.x && position.y === DOOR.y && position.z === DOOR.z) {
        throw new Error("world gone");
      }
      return original(position);
    };
    const result = await adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "block", position: DOOR },
    });
    assert.equal(result.status, "unknown");
    assert.equal(result.stopReason, "readback_unknown");
    assert.equal(result.effectsKnown, false);
    await adapter.shutdown();
  });
});
