import assert from "node:assert/strict";
import test from "node:test";

import {
  block,
  createActionAdapter,
  createActionTransport,
  methods,
  startActionAdapter,
} from "./fixtures/action-owner.ts";

const TARGET = { x: 2, y: 63, z: 0 };
const SUPPORT = { x: 0, y: 64, z: 0 };
const PLACE_TARGET = { x: 1, y: 64, z: 0 };
const DOOR = { x: 1, y: 64, z: 0 };

test("mine_cell rechecks the exact cell after an explicit tool equip", async () => {
  const transport = createActionTransport({
    blocks: [block("stone", TARGET), block("stone", { x: 0, y: 63, z: 0 })],
    items: [{ name: "iron_pickaxe", count: 1, slot: 38 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.afterEquip = () => bot.setBlock(block("dirt", TARGET));

  const result = await adapter.actions.mineCell({
    position: TARGET,
    tool: { item: "iron_pickaxe", inventorySlot: 38 },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.stopReason, "stale_target");
  assert.equal(result.sdkOutcome, "returned");
  assert.equal(methods(bot).includes("dig"), false);
  await adapter.shutdown();
});

test("place_cell rechecks the target and the support after the item equip", async (t) => {
  await t.test("target changed", async () => {
    const transport = createActionTransport({
      position: { x: 2.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", SUPPORT),
        block("air", PLACE_TARGET, { boundingBox: "empty", diggable: false }),
      ],
      items: [{ name: "stone", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.afterEquip = () => bot.setBlock(block("dirt", PLACE_TARGET));

    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
      inventorySlot: 36,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "stale_target");
    assert.equal(methods(bot).includes("placeBlock"), false);
    await adapter.shutdown();
  });

  await t.test("support changed", async () => {
    const transport = createActionTransport({
      position: { x: 2.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", SUPPORT),
        block("air", PLACE_TARGET, { boundingBox: "empty", diggable: false }),
      ],
      items: [{ name: "stone", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.afterEquip = () =>
      bot.setBlock(block("air", SUPPORT, { boundingBox: "empty", diggable: false }));

    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
      inventorySlot: 36,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "stale_support");
    assert.equal(methods(bot).includes("placeBlock"), false);
    await adapter.shutdown();
  });
});

test("interact rechecks the exact block and entity after preparing the hand", async (t) => {
  await t.test("block changed", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "stone", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.afterEquip = () => {
      const door = bot.getBlock(DOOR);
      if (door) door.props.open = true;
    };

    const result = await adapter.actions.interact({
      target: { kind: "block", position: DOOR },
      item: "stone",
      inventorySlot: 36,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "stale_target");
    assert.equal(methods(bot).includes("activateBlock"), false);
    await adapter.shutdown();
  });

  await t.test("entity gone", async () => {
    const transport = createActionTransport({
      items: [{ name: "wheat", count: 2, slot: 36 }],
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
    bot.afterEquip = () => {
      delete bot.entities[7];
    };

    const result = await adapter.actions.interact({
      target: { kind: "entity", entityId: 7 },
      item: "wheat",
      inventorySlot: 36,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "entity_gone");
    assert.equal(methods(bot).includes("activateEntity"), false);
    await adapter.shutdown();
  });
});

test("use_item rechecks its exact block target after the item equip", async () => {
  const transport = createActionTransport({
    blocks: [block("oak_door", DOOR, { props: { open: false } })],
    items: [{ name: "snowball", count: 2, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.afterEquip = () => bot.setBlock(block("stone", DOOR));

  const result = await adapter.actions.useItem({
    item: "snowball",
    inventorySlot: 36,
    target: { kind: "block", position: DOOR },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.stopReason, "stale_target");
  assert.equal(methods(bot).includes("activateBlock"), false);
  await adapter.shutdown();
});


test("mine_cell cancellation during the tool equip never starts the dig", async () => {
  const transport = createActionTransport({
    blocks: [block("stone", TARGET), block("stone", { x: 0, y: 63, z: 0 })],
    items: [{ name: "iron_pickaxe", count: 1, slot: 38 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.hangEquip = true;
  const controller = new AbortController();

  const pending = adapter.actions.mineCell({
    position: TARGET,
    tool: { item: "iron_pickaxe", inventorySlot: 38 },
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "aborted");
  assert.equal(result.sdkOutcome, "unknown");
  assert.equal(methods(bot).includes("dig"), false);
  await adapter.shutdown();
});


test("stale rechecks keep unreadable targets and supports unknown", async (t) => {
  await t.test("mine target readback fails after equip", async () => {
    const transport = createActionTransport({
      blocks: [block("stone", TARGET), block("stone", { x: 0, y: 63, z: 0 })],
      items: [{ name: "iron_pickaxe", count: 1, slot: 38 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.afterEquip = () => {
      bot.blockAt = () => {
        throw new Error("world gone");
      };
    };
    const result = await adapter.actions.mineCell({
      position: TARGET,
      tool: { item: "iron_pickaxe", inventorySlot: 38 },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "target_unreadable");
    assert.equal(result.effectsKnown, false);
    assert.equal(methods(bot).includes("dig"), false);
    await adapter.shutdown();
  });

  await t.test("place target readback fails after equip", async () => {
    const transport = createActionTransport({
      position: { x: 2.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", SUPPORT),
        block("air", PLACE_TARGET, { boundingBox: "empty", diggable: false }),
      ],
      items: [{ name: "stone", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const original = bot.blockAt.bind(bot);
    bot.afterEquip = () => {
      bot.blockAt = (position: { x: number; y: number; z: number }) => {
        if (position.x === PLACE_TARGET.x && position.y === PLACE_TARGET.y) throw new Error("gone");
        return original(position);
      };
    };
    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
      inventorySlot: 36,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "target_unreadable");
    assert.equal(result.effectsKnown, false);
    await adapter.shutdown();
  });

  await t.test("place support readback fails after equip", async () => {
    const transport = createActionTransport({
      position: { x: 2.5, y: 64, z: 0.5 },
      blocks: [
        block("stone", SUPPORT),
        block("air", PLACE_TARGET, { boundingBox: "empty", diggable: false }),
      ],
      items: [{ name: "stone", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const original = bot.blockAt.bind(bot);
    bot.afterEquip = () => {
      bot.blockAt = (position: { x: number; y: number; z: number }) => {
        if (position.x === SUPPORT.x && position.y === SUPPORT.y) throw new Error("gone");
        return original(position);
      };
    };
    const result = await adapter.actions.placeCell({
      position: PLACE_TARGET,
      item: "stone",
      support: SUPPORT,
      face: "east",
      inventorySlot: 36,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "support_unreadable");
    assert.equal(result.effectsKnown, false);
    await adapter.shutdown();
  });

  await t.test("interact block readback fails after equip", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "stone", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const original = bot.blockAt.bind(bot);
    bot.afterEquip = () => {
      bot.blockAt = (position: { x: number; y: number; z: number }) => {
        if (position.x === DOOR.x && position.y === DOOR.y) throw new Error("gone");
        return original(position);
      };
    };
    const result = await adapter.actions.interact({
      target: { kind: "block", position: DOOR },
      item: "stone",
      inventorySlot: 36,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "target_unreadable");
    await adapter.shutdown();
  });

  await t.test("interact entity moves out of reach after equip", async () => {
    const transport = createActionTransport({
      items: [{ name: "wheat", count: 2, slot: 36 }],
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
    bot.afterEquip = () => {
      const cow = bot.entities[7];
      if (cow) cow.position = { x: 12, y: 64, z: 0 };
    };
    const result = await adapter.actions.interact({
      target: { kind: "entity", entityId: 7 },
      item: "wheat",
      inventorySlot: 36,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "stale_target");
    assert.equal(methods(bot).includes("activateEntity"), false);
    await adapter.shutdown();
  });

  await t.test("interact entity position becomes unreadable after equip", async () => {
    const transport = createActionTransport({
      items: [{ name: "stone", count: 2, slot: 36 }],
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
    bot.afterEquip = () => {
      const cow = bot.entities[7];
      if (cow) cow.position = { x: Number.NaN, y: 64, z: 0 };
    };
    const result = await adapter.actions.interact({
      target: { kind: "entity", entityId: 7 },
      item: "stone",
      inventorySlot: 36,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "stale_target");
    await adapter.shutdown();
  });

  await t.test("use_item block readback fails after equip", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "snowball", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    const original = bot.blockAt.bind(bot);
    bot.afterEquip = () => {
      bot.blockAt = (position: { x: number; y: number; z: number }) => {
        if (position.x === DOOR.x && position.y === DOOR.y) throw new Error("gone");
        return original(position);
      };
    };
    const result = await adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "block", position: DOOR },
    });
    assert.equal(result.status, "failed");
    assert.equal(result.stopReason, "target_unreadable");
    assert.equal(result.effectsKnown, false);
    await adapter.shutdown();
  });
});
