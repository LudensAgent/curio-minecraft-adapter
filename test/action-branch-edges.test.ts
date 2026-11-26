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

test("mine cancellation survives an SDK stopDigging failure", async () => {
  const transport = createActionTransport({
    blocks: [
      block("stone", { x: 2, y: 63, z: 0 }),
      block("stone", { x: 0, y: 63, z: 0 }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.hangDig = true;
  bot.stopDiggingThrows = true;
  const controller = new AbortController();

  const pending = adapter.actions.mineCell({
    position: { x: 2, y: 63, z: 0 },
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "aborted");
  assert.equal(methods(bot).includes("stopDigging"), true);
  await adapter.shutdown();
});

test("place cancellation during the item equip does not place", async () => {
  const transport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: [
      block("stone", { x: 0, y: 64, z: 0 }),
      block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    ],
    items: [{ name: "stone", count: 2, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.hangEquip = true;
  const controller = new AbortController();

  const pending = adapter.actions.placeCell({
    position: { x: 1, y: 64, z: 0 },
    item: "stone",
    support: { x: 0, y: 64, z: 0 },
    face: "east",
    inventorySlot: 36,
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "aborted");
  assert.equal(methods(bot).includes("placeBlock"), false);
  await adapter.shutdown();
});

test("interact records an observed inventory change on a block interaction", async () => {
  const transport = createActionTransport({
    blocks: [block("oak_door", DOOR, { props: { open: false } })],
    items: [{ name: "stone", count: 2, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.activateBlockConsumes = true;

  const result = await adapter.actions.interact({
    target: { kind: "block", position: DOOR },
    item: "stone",
    inventorySlot: 36,
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.resourceChanges, [
    { item: "stone", before: 2, after: 1, delta: -1 },
  ]);
  assert.ok(result.observedEffects.some((effect) => effect.kind === "inventory.delta"));
  await adapter.shutdown();
});

test("interact and use_item report a timeout while confirming the effect", async (t) => {
  await t.test("entity interact", async () => {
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
    bot.hangActivate = true;
    const result = await adapter.actions.interact({
      target: { kind: "entity", entityId: 7 },
      item: null,
      timeoutMs: 150,
    });
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "timeout");
    await adapter.shutdown();
  });

  await t.test("block use_item", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "snowball", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.hangActivate = true;
    const result = await adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "block", position: DOOR },
      timeoutMs: 150,
    });
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "timeout");
    await adapter.shutdown();
  });
});

test("move_step reports an unconfirmed landing instead of completing", async () => {
  const blocks = [];
  for (let z = -3; z <= 1; z += 1) blocks.push(block("stone", { x: 0, y: 63, z }));
  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const original = bot.setControlState.bind(bot);
  bot.setControlState = (key: string, state: boolean) => {
    original(key as never, state);
    if (key === "forward" && state === false) bot.entity.onGround = false;
  };
  bot.entity.onGround = true;

  const result = await adapter.actions.moveStep({
    direction: "N",
    distance: 0.5,
    maxDurationMs: 1000,
  });
  assert.notEqual(result.status, "completed");
  assert.ok(result.diagnostics.some((entry) => /landing/.test(entry)));
  await adapter.shutdown();
});

test("block property readers that throw stay unknown instead of fabricating a state", async () => {
  const transport = createActionTransport({
    blocks: [block("oak_door", DOOR, { props: { open: false } })],
    items: [{ name: "stone", count: 2, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const door = bot.getBlock(DOOR);
  assert.ok(door);
  door.getProperties = () => {
    throw new Error("properties unavailable");
  };

  const result = await adapter.actions.interact({
    target: { kind: "block", position: DOOR },
    item: "stone",
    inventorySlot: 36,
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "effect_unconfirmed");
  await adapter.shutdown();
});


test("cancellation during the landing wait is surfaced as an interrupted action", async () => {
  const blocks = [];
  for (let z = -3; z <= 1; z += 1) blocks.push(block("stone", { x: 0, y: 63, z }));
  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const original = bot.setControlState.bind(bot);
  bot.setControlState = (key: string, state: boolean) => {
    original(key as never, state);
    if (key === "forward" && state === false) bot.entity.onGround = false;
  };
  bot.entity.onGround = true;
  const controller = new AbortController();

  const pending = adapter.actions.moveStep({
    direction: "N",
    distance: 0.25,
    maxDurationMs: 1000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 350);
  const result = await pending;

  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "aborted");
  assert.equal(result.effectsKnown, true);
  assert.equal(bot.controls.forward, false);
  await adapter.shutdown();
});

test("a target with no readable block API is a rejection, not an unknown success", async () => {
  const transport = createActionTransport({
    blocks: [block("stone", { x: 2, y: 63, z: 0 })],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  Object.defineProperty(bot, "blockAt", { value: undefined, configurable: true });

  const result = await adapter.actions.mineCell({ position: { x: 2, y: 63, z: 0 } });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "target_unreadable");
  await adapter.shutdown();
});

test("an unreadable inventory shape is reported as inventory_unreadable", async () => {
  const transport = createActionTransport({
    items: [{ name: "shield", count: 1, slot: 38 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  Object.defineProperty(bot, "inventory", { value: undefined, configurable: true });

  const result = await adapter.actions.equip({ item: "shield", destination: "off-hand" });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "inventory_unreadable");
  await adapter.shutdown();
});

test("a throwing error description is bounded to unknown error", async () => {
  const transport = createActionTransport({
    blocks: [block("stone", { x: 2, y: 63, z: 0 })],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.blockAt = () => {
    throw { toString: () => { throw new Error("no description"); } };
  };

  const result = await adapter.actions.mineCell({ position: { x: 2, y: 63, z: 0 } });
  assert.equal(result.status, "rejected");
  assert.equal(result.stopReason, "target_unreadable");
  assert.match(result.summary, /unknown error/);
  await adapter.shutdown();
});

test("interact and use_item cancellation during the item equip does not activate anything", async (t) => {
  await t.test("interact", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "stone", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.hangEquip = true;
    const controller = new AbortController();
    const pending = adapter.actions.interact({
      target: { kind: "block", position: DOOR },
      item: "stone",
      inventorySlot: 36,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    const result = await pending;
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "aborted");
    assert.equal(bot.calls.filter((call) => call.method === "activateBlock").length, 0);
    await adapter.shutdown();
  });

  await t.test("use_item", async () => {
    const transport = createActionTransport({
      items: [{ name: "snowball", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.hangEquip = true;
    const controller = new AbortController();
    const pending = adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "self" },
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 50);
    const result = await pending;
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "aborted");
    assert.equal(bot.calls.filter((call) => call.method === "activateItem").length, 0);
    await adapter.shutdown();
  });
});


test("an abort raised during the target check prevents the dig from being sent", async () => {
  const transport = createActionTransport({
    blocks: [
      block("stone", { x: 2, y: 63, z: 0 }),
      block("stone", { x: 0, y: 63, z: 0 }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const controller = new AbortController();
  bot.canDigBlock = () => {
    controller.abort();
    return true;
  };

  const result = await adapter.actions.mineCell({
    position: { x: 2, y: 63, z: 0 },
    signal: controller.signal,
  });

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "aborted");
  assert.equal(bot.calls.filter((call) => call.method === "dig").length, 0);
  await adapter.shutdown();
});


test("a synchronous SDK throw is converted to a failed receipt, not an unhandled rejection", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.look = () => {
    throw new Error("synchronous boom");
  };

  const result = await adapter.actions.look({ yaw: 0.2, pitch: 0.1 });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "sdk_error");
  assert.equal(result.sdkOutcome, "threw");
  await adapter.shutdown();
});

test("a non-SDK vehicle read failure after dismount is not swallowed", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  const entity = {
    id: 9,
    name: "oak_boat",
    type: "object",
    isValid: true,
    position: { x: 0.5, y: 64, z: 0.5 },
    height: 0.6,
  };
  let dismounted = false;
  Object.defineProperty(bot, "vehicle", {
    configurable: true,
    get() {
      if (dismounted) throw new Error("vehicle read failed");
      return entity;
    },
  });
  bot.dismount = () => { dismounted = true; };

  const result = await adapter.actions.dismount({});
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "sdk_error");
  await adapter.shutdown();
});


test("an effect completed just before cancellation is reported as completed", async () => {
  const transport = createActionTransport({
    blocks: [
      block("stone", { x: 2, y: 63, z: 0 }),
      block("stone", { x: 0, y: 63, z: 0 }),
    ],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.hangDig = true;
  bot.digCompletesOnStop = true;
  const controller = new AbortController();

  const pending = adapter.actions.mineCell({
    position: { x: 2, y: 63, z: 0 },
    signal: controller.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  controller.abort();
  const result = await pending;

  assert.equal(result.status, "completed");
  assert.equal(result.stopReason, null);
  assert.equal(result.observedOutcome, "confirmed");
  assert.equal(bot.getBlock({ x: 2, y: 63, z: 0 })?.name, "air");
  await adapter.shutdown();
});


test("cancellation during the placement readback keeps the observed target", async () => {
  const transport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: [
      block("stone", { x: 0, y: 64, z: 0 }),
      block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    ],
    items: [{ name: "stone", count: 2, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.placeChangesBlock = false;
  const controller = new AbortController();

  const pending = adapter.actions.placeCell({
    position: { x: 1, y: 64, z: 0 },
    item: "stone",
    support: { x: 0, y: 64, z: 0 },
    face: "east",
    inventorySlot: 36,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 100);
  const result = await pending;

  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "aborted");
  assert.equal(result.effectsKnown, true);
  assert.equal(bot.getBlock({ x: 1, y: 64, z: 0 })?.name, "air");
  await adapter.shutdown();
});


test("an SDK error while equipping for placement does not place", async () => {
  const transport = createActionTransport({
    position: { x: 2.5, y: 64, z: 0.5 },
    blocks: [
      block("stone", { x: 0, y: 64, z: 0 }),
      block("air", { x: 1, y: 64, z: 0 }, { boundingBox: "empty", diggable: false }),
    ],
    items: [{ name: "stone", count: 2, slot: 36 }],
  });
  const adapter = createActionAdapter(transport);
  const bot = await startActionAdapter(adapter, transport);
  bot.equipThrows = true;

  const result = await adapter.actions.placeCell({
    position: { x: 1, y: 64, z: 0 },
    item: "stone",
    support: { x: 0, y: 64, z: 0 },
    face: "east",
    inventorySlot: 36,
  });

  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "sdk_error");
  assert.equal(methods(bot).includes("placeBlock"), false);
  await adapter.shutdown();
});


test("interactions stop before activation when the connection interrupts an SDK equip", async (t) => {
  await t.test("block interact", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "stone", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.afterEquip = () => bot.emit("end", "drop");

    const result = await adapter.actions.interact({
      target: { kind: "block", position: DOOR },
      item: "stone",
      inventorySlot: 36,
    });
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "connection_lost");
    assert.equal(result.sdkOutcome, "unknown");
    assert.ok(methods(bot).includes("equip"), "the SDK started hand preparation");
    assert.equal(bot.calls.filter((call) => call.method === "activateBlock").length, 0);
    await adapter.shutdown();
  });

  await t.test("entity interact", async () => {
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
    bot.afterEquip = () => bot.emit("end", "drop");

    const result = await adapter.actions.interact({
      target: { kind: "entity", entityId: 7 },
      item: "wheat",
      inventorySlot: 36,
    });
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "connection_lost");
    assert.equal(result.sdkOutcome, "unknown");
    assert.ok(methods(bot).includes("equip"), "the SDK started hand preparation");
    assert.equal(bot.calls.filter((call) => call.method === "activateEntity").length, 0);
    await adapter.shutdown();
  });

  await t.test("block use_item", async () => {
    const transport = createActionTransport({
      blocks: [block("oak_door", DOOR, { props: { open: false } })],
      items: [{ name: "snowball", count: 2, slot: 36 }],
    });
    const adapter = createActionAdapter(transport);
    const bot = await startActionAdapter(adapter, transport);
    bot.afterEquip = () => bot.emit("end", "drop");

    const result = await adapter.actions.useItem({
      item: "snowball",
      inventorySlot: 36,
      target: { kind: "block", position: DOOR },
    });
    assert.equal(result.status, "cancelled");
    assert.equal(result.stopReason, "connection_lost");
    assert.equal(result.sdkOutcome, "unknown");
    assert.ok(methods(bot).includes("equip"), "the SDK started hand preparation");
    assert.equal(bot.calls.filter((call) => call.method === "activateBlock").length, 0);
    await adapter.shutdown();
  });
});
