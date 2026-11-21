import assert from "node:assert/strict";
import test from "node:test";

import {
  blockNameOf,
  blockPropertiesOf,
  blockReadback,
  blockStateIdOf,
  cellKey,
  countDelta,
  countSignature,
  describeError,
  entityNameOf,
  findEntity,
  findInventoryItem,
  finiteNumber,
  inventoryItems,
  isIntegerCell,
  inventorySignature,
  isRecord,
  normalizeYaw,
  readBlock,
  readEquipmentSlot,
  selfEyePosition,
  selfHorizontalSpeed,
  selfPosition,
  selfRotation,
  landingStateOf,
  vec3Of,
} from "../src/actions/targets.ts";

test("scalar and vector readers never turn malformed values into zero", () => {
  assert.equal(finiteNumber(1.5), 1.5);
  assert.equal(finiteNumber(Number.NaN), null);
  assert.equal(finiteNumber("1"), null);
  assert.equal(isRecord({}), true);
  assert.equal(isRecord([]), false);
  assert.equal(isRecord(null), false);

  assert.deepEqual(vec3Of({ x: 1, y: 2, z: 3 }), { x: 1, y: 2, z: 3 });
  assert.equal(vec3Of(null), null);
  assert.equal(vec3Of({ x: 1, y: 2 }), null);
  assert.equal(vec3Of({ x: Number.NaN, y: 2, z: 3 }), null);

  assert.equal(isIntegerCell({ x: 1, y: 2, z: 3 }), true);
  assert.equal(isIntegerCell({ x: 1.5, y: 2, z: 3 }), false);
  assert.equal(isIntegerCell(null), false);
  assert.equal(cellKey({ x: 1, y: 2, z: 3 }), "1,2,3");
});

test("block readers preserve unknown identity and properties", () => {
  assert.equal(blockNameOf({ name: "stone" }), "stone");
  assert.equal(blockNameOf({ name: "" }), null);
  assert.equal(blockNameOf(null), null);
  assert.equal(blockNameOf(7), null);

  assert.equal(blockStateIdOf({ stateId: 4 }), 4);
  assert.equal(blockStateIdOf({ stateId: Number.NaN }), null);
  assert.equal(blockStateIdOf(null), null);

  assert.deepEqual(blockPropertiesOf({ getProperties: () => ({ open: true }) }), { open: true });
  assert.equal(blockPropertiesOf({ getProperties: () => "no" }), null);
  assert.equal(
    blockPropertiesOf({
      getProperties: () => {
        throw new Error("broken");
      },
    }),
    null
  );
  assert.equal(blockPropertiesOf({}), null);

  assert.deepEqual(blockReadback({ name: "stone", stateId: 1 })?.name, "stone");
  assert.deepEqual(blockReadback({ name: "air" }), { name: "air" });
  assert.equal(blockReadback(42), null);
  assert.equal(blockReadback({}), null);
});

test("readBlock distinguishes unavailable, unloaded, failed and observed reads", () => {
  assert.deepEqual(readBlock({}, { x: 0, y: 0, z: 0 }), {
    status: "unknown",
    diagnostic: "bot.blockAt is unavailable",
  });
  assert.deepEqual(
    readBlock({ blockAt: () => null }, { x: 0, y: 0, z: 0 }),
    { status: "not_loaded" }
  );
  const failure = readBlock(
    {
      blockAt: () => {
        throw new Error("broken");
      },
    },
    { x: 0, y: 0, z: 0 }
  );
  assert.equal(failure.status, "unknown");
  assert.match(failure.diagnostic, /broken/);
  assert.deepEqual(
    readBlock({ blockAt: () => ({ name: "stone" }) }, { x: 0, y: 0, z: 0 }),
    { status: "observed", block: { name: "stone" } }
  );
});

test("inventory readers keep unreadable, empty and partial inventories separate", () => {
  assert.equal(inventoryItems({})?.length ?? 0, 0);
  assert.equal(inventoryItems({ inventory: null }), null);
  assert.equal(inventoryItems({ inventory: {} }), null);
  assert.equal(
    inventoryItems({
      inventory: {
        items: () => {
          throw new Error("broken");
        },
      },
    }),
    null
  );
  assert.equal(inventoryItems({ inventory: { items: () => ({}) } }), null);
  const items = inventoryItems({
    inventory: { items: () => [{ name: "stone", count: 1, slot: 1 }, 42, null] },
  });
  assert.equal(items?.length, 1);

  const bot = { inventory: { items: () => [{ name: "stone", count: 2, slot: 4 }] } };
  assert.deepEqual(findInventoryItem(bot, "stone"), { item: { name: "stone", count: 2, slot: 4 } });
  assert.deepEqual(findInventoryItem(bot, "stone", 4), { item: { name: "stone", count: 2, slot: 4 } });
  assert.deepEqual(findInventoryItem(bot, "stone", 5), { reason: "inventory_slot_empty" });
  assert.deepEqual(findInventoryItem(bot, "dirt", 4), { reason: "inventory_slot_mismatch" });
  assert.deepEqual(findInventoryItem(bot, "dirt"), { reason: "missing_item" });
  assert.deepEqual(findInventoryItem({}, "stone"), { reason: "inventory_unreadable" });

  assert.equal(readEquipmentSlot({ inventory: null }, "head"), null);
  assert.equal(readEquipmentSlot({ inventory: { slots: {} } }, "head"), null);
  assert.equal(
    (readEquipmentSlot(
      { inventory: { slots: [null, null, null, null, null, { name: "helmet" }] } },
      "head"
    ) as { name?: string } | null)?.name,
    "helmet"
  );
});

test("inventory signatures distinguish unreadable inventories from empty ones", () => {
  assert.equal(inventorySignature(null), null);
  assert.equal(inventorySignature(new Map()), "[]");
  assert.equal(inventorySignature(new Map([["stone", 2]])), '[["stone",2]]');
});

test("count signatures and deltas stay explicit about unreadable counts", () => {
  const bot = {
    inventory: {
      items: () => [
        { name: "stone", count: 2 },
        { name: "stone", count: 1 },
        { name: "dirt", count: 4 },
      ],
    },
  };
  assert.deepEqual([...(countSignature(bot)?.entries() ?? [])], [
    ["stone", 3],
    ["dirt", 4],
  ]);
  assert.equal(
    countSignature({ inventory: { items: () => [{ name: "stone", count: Number.NaN }] } }),
    null
  );
  assert.equal(countSignature({}), null);
  assert.deepEqual(countDelta(null, new Map()), []);
  assert.deepEqual(countDelta(new Map([["stone", 2]]), new Map([["stone", 1], ["dirt", 3]])), [
    { item: "dirt", before: 0, after: 3, delta: 3 },
    { item: "stone", before: 2, after: 1, delta: -1 },
  ]);
});

test("entity and self readers keep missing fields unknown", () => {
  assert.equal(entityNameOf({ name: "cow" }), "cow");
  assert.equal(entityNameOf({ name: "" }), null);
  assert.equal(entityNameOf(null), null);
  assert.equal(findEntity({ entities: null }, 1), null);
  assert.equal(findEntity({ entities: { 1: 42 } }, 1), null);
  assert.equal(findEntity({ entities: { 1: { id: 1, name: "cow" } } }, 1)?.name, "cow");

  assert.equal(selfPosition({}), null);
  assert.deepEqual(selfPosition({ entity: { position: { x: 1, y: 2, z: 3 } } }), { x: 1, y: 2, z: 3 });
  assert.equal(selfEyePosition({ entity: { position: { x: 1, y: 2, z: 3 } } }), null);
  assert.deepEqual(
    selfEyePosition({ entity: { position: { x: 1, y: 2, z: 3 }, eyeHeight: 1.5 } }),
    { x: 1, y: 3.5, z: 3 }
  );
  assert.equal(selfRotation({ entity: { yaw: 1 } }), null);
  assert.deepEqual(selfRotation({ entity: { yaw: 1, pitch: 2 } }), { yaw: 1, pitch: 2 });

  assert.equal(selfHorizontalSpeed({}), null);
  assert.equal(selfHorizontalSpeed({ entity: {} }), null);
  assert.equal(
    selfHorizontalSpeed({ entity: { velocity: { x: 3, y: 9, z: 4 } } }),
    5
  );
  assert.deepEqual(landingStateOf({}, null), {
    onGround: null,
    supportStatus: null,
  });
  assert.deepEqual(landingStateOf({ entity: { onGround: false } }, null), {
    onGround: false,
    supportStatus: null,
  });
});

test("yaw normalization and error descriptions stay bounded", () => {
  assert.equal(normalizeYaw(0), 0);
  assert.ok(Math.abs(normalizeYaw(Math.PI) + Math.PI) < 1e-9);
  assert.ok(Math.abs(normalizeYaw(-3 * Math.PI) + Math.PI) < 1e-9);
  assert.equal(describeError(new Error("boom")), "Error: boom");
  assert.equal(describeError("boom"), "boom");
  assert.equal(
    describeError({
      toString: () => {
        throw new Error("no text");
      },
    }),
    "unknown error"
  );
});
