import assert from "node:assert/strict";
import test from "node:test";

import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";
import type { MinecraftObservation } from "../src/index.ts";

const NOW = 1_700_000_000_000;
const SERVER = "127.0.0.1:25565";
const REVISION = `minecraft-env:1:ready:overworld:${SERVER}`;

function slotItem(name: string, count: number) {
  return { name, count, maxDurability: null, durabilityUsed: null };
}

function inventorySlots(): Array<unknown> {
  const slots: Array<unknown> = Array.from({ length: 46 }, () => null);
  slots[36] = slotItem("oak_log", 3);
  return slots;
}

function block(name: string, x: number, y: number, z: number) {
  return { name, position: { x, y, z } };
}

function byKey(snapshot: {
  observations: readonly MinecraftObservation[];
}): Map<string, MinecraftObservation> {
  return new Map(snapshot.observations.map((observation) => [observation.key, observation]));
}

test("a ready capture is bounded, source-labelled, and preserves exact values", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    entity: {
      position: { x: 12.5, y: 64, z: -3.25 },
      velocity: { x: 0.1, y: 0, z: -0.2 },
      yaw: 0.5,
      pitch: -0.2,
      onGround: true,
      eyeHeight: 1.62,
      height: 1.8,
      isInWater: false,
      isInLava: false,
      elytraFlying: false,
    },
    vehicle: null,
    heldItem: { name: "oak_log", count: 3 },
    health: 18,
    food: 17,
    foodSaturation: 4.2,
    oxygenLevel: 20,
    isAlive: true,
    inventory: { slots: inventorySlots() },
    entities: {
      "7": {
        id: 7,
        name: "zombie",
        type: "hostile",
        position: { x: 14.5, y: 64, z: -1.25 },
      },
      "9": {
        id: 9,
        name: "cow",
        type: "passive",
        position: { x: 40, y: 64, z: 0 },
      },
    },
    blockAt: (position: { x: number; y: number; z: number }) =>
      block(
        position.y === 63 ? "stone" : "air",
        position.x,
        position.y,
        position.z
      ),
    blockAtCursor: () => block("oak_planks", 12, 65, -5),
    entityAtCursor: () => null,
  });

  const snapshot = adapter.captureSnapshot();

  assert.match(snapshot.captureId, /^minecraft-mineflayer:[0-9a-f-]{36}:1:1700000000000:1$/);
  assert.equal(snapshot.snapshotSeq, 1);
  assert.equal(snapshot.capturedAt, NOW);
  assert.equal(snapshot.sourceId, "minecraft-mineflayer");
  assert.equal(snapshot.sourceEpoch, 1);
  assert.equal(snapshot.environmentRevision, REVISION);
  assert.equal(snapshot.worldIdentity, SERVER);
  assert.equal(snapshot.dimension, "overworld");
  assert.equal(snapshot.onlineState, "online");
  assert.equal(snapshot.completeness, "complete");
  assert.deepEqual(snapshot.scope, {
    radius: 16,
    maxEntities: 24,
    maxInventorySlots: 46,
    observations: snapshot.observations.length,
    truncated: false,
    domains: ["environment", "self", "inventory", "entities", "blocks"],
  });

  const observations = byKey(snapshot);
  assert.equal(observations.size, snapshot.observations.length);
  assert.deepEqual(observations.get("environment.online_state")?.value, {
    type: "enum",
    value: "online",
    namespace: "minecraft",
  });
  assert.deepEqual(observations.get("environment.dimension")?.value, {
    type: "string",
    value: "overworld",
  });
  assert.deepEqual(observations.get("environment.game_version")?.value, {
    type: "string",
    value: "1.20.1",
  });
  assert.deepEqual(observations.get("environment.game_version_source")?.value, {
    type: "enum",
    value: "observed",
    namespace: "minecraft",
  });
  assert.deepEqual(observations.get("self.position")?.value, {
    type: "json",
    schemaId: "minecraft.vec3.v1",
    value: { x: 12.5, y: 64, z: -3.25 },
  });
  assert.equal(observations.get("self.position")?.origin, "local_sensor");
  assert.deepEqual(observations.get("self.eye_position")?.value, {
    type: "json",
    schemaId: "minecraft.vec3.v1",
    value: { x: 12.5, y: 65.62, z: -3.25 },
  });
  assert.deepEqual(observations.get("self.velocity")?.value, {
    type: "json",
    schemaId: "minecraft.vec3.v1",
    value: { x: 0.1, y: 0, z: -0.2 },
  });
  assert.deepEqual(observations.get("self.yaw")?.value, { type: "number", value: 0.5, unit: "radian" });
  assert.deepEqual(observations.get("self.pitch")?.value, { type: "number", value: -0.2, unit: "radian" });
  assert.deepEqual(observations.get("self.on_ground")?.value, { type: "boolean", value: true });
  assert.deepEqual(observations.get("self.health")?.value, { type: "number", value: 18 });
  assert.equal(observations.get("self.health")?.origin, "reported");
  assert.deepEqual(observations.get("self.food")?.value, { type: "number", value: 17 });
  assert.deepEqual(observations.get("self.food_saturation")?.value, { type: "number", value: 4.2 });
  assert.deepEqual(observations.get("self.oxygen")?.value, { type: "number", value: 20 });
  assert.deepEqual(observations.get("self.alive")?.value, { type: "boolean", value: true });
  assert.deepEqual(observations.get("self.in_water")?.value, { type: "boolean", value: false });
  assert.deepEqual(observations.get("self.in_lava")?.value, { type: "boolean", value: false });
  assert.deepEqual(observations.get("self.elytra_flying")?.value, {
    type: "boolean",
    value: false,
  });
  assert.deepEqual(observations.get("self.vehicle")?.value, {
    type: "json",
    schemaId: "minecraft.entity_ref.v1",
    value: null,
  });
  assert.deepEqual(observations.get("self.held_item")?.value, {
    type: "json",
    schemaId: "minecraft.inventory_slot.v1",
    value: { name: "oak_log", count: 3 },
  });

  assert.deepEqual(observations.get("inventory.slot.36")?.value, {
    type: "json",
    schemaId: "minecraft.inventory_slot.v1",
    value: { name: "oak_log", count: 3 },
  });
  assert.equal(observations.get("inventory.slot.36")?.origin, "reported");
  assert.deepEqual(observations.get("inventory.empty_slots")?.value, {
    type: "number",
    value: 45,
  });

  assert.deepEqual(observations.get("entity.7.type")?.value, {
    type: "string",
    value: "hostile",
  });
  assert.deepEqual(observations.get("entity.7.name")?.value, {
    type: "string",
    value: "zombie",
  });
  assert.deepEqual(observations.get("entity.7.position")?.value, {
    type: "json",
    schemaId: "minecraft.vec3.v1",
    value: { x: 14.5, y: 64, z: -1.25 },
  });
  const distance = observations.get("entity.7.distance")?.value;
  assert.equal(distance?.type, "number");
  assert.ok(distance.type === "number" && Math.abs(distance.value - Math.sqrt(8)) < 1e-9);
  assert.equal(observations.get("entity.7.distance")?.origin, "local_sensor");
  assert.equal(observations.has("entity.9.type"), false, "entities beyond the radius are not sampled");

  assert.deepEqual(observations.get("view.target_block")?.value, {
    type: "json",
    schemaId: "minecraft.block_hit.v1",
    value: { name: "oak_planks", position: { x: 12, y: 65, z: -5 } },
  });
  assert.equal(observations.get("view.target_block")?.origin, "current_view");
  assert.deepEqual(observations.get("view.target_entity")?.value, {
    type: "enum",
    value: "none",
    namespace: "minecraft",
  });
  assert.deepEqual(observations.get("world.support_block")?.value, {
    type: "string",
    value: "stone",
  });
  assert.equal(observations.get("world.support_block")?.origin, "local_sensor");
  assert.deepEqual(observations.get("world.body_cell_block")?.value, {
    type: "string",
    value: "air",
  });
  assert.deepEqual(observations.get("world.entities.count")?.value, {
    type: "number",
    value: 1,
  });
  assert.equal(snapshot.observations.every((observation) => observation.status === "observed"), true);
});

test("unavailable fields stay unknown and never become zero, false, or empty", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  Object.assign(transport.bots[0], {
    entity: {
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
    },
    blockAt: () => null,
  });

  const snapshot = adapter.captureSnapshot();
  const observations = byKey(snapshot);

  assert.equal(snapshot.completeness, "partial");
  for (const key of [
    "self.health",
    "self.food",
    "self.oxygen",
    "self.alive",
    "inventory.slots",
    "world.entities",
    "view.target_block",
  ]) {
    assert.equal(observations.get(key)?.status, "unknown", key);
    assert.equal("value" in (observations.get(key) ?? {}), false, `${key} must not carry a value`);
  }
  assert.equal(observations.get("world.support_block")?.status, "not_loaded");
  assert.equal(observations.get("world.body_cell_block")?.status, "not_loaded");
});

test("a capture outside a ready connection reports unavailable, not offline world facts", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });

  const idle = adapter.captureSnapshot();
  assert.equal(idle.onlineState, "offline");
  assert.equal(idle.completeness, "unavailable");
  assert.match(idle.captureId, /^minecraft-mineflayer:[0-9a-f-]{36}:0:1700000000000:1$/);
  const idleObservations = byKey(idle);
  assert.deepEqual(idleObservations.get("environment.online_state")?.value, {
    type: "enum",
    value: "offline",
    namespace: "minecraft",
  });
  for (const key of [
    "self.position",
    "self.eye_position",
    "self.health",
    "inventory.slots",
    "world.entities.count",
    "view.target_block",
  ]) {
    assert.equal(idleObservations.get(key)?.status, "not_loaded", key);
    assert.equal("value" in (idleObservations.get(key) ?? {}), false, key);
  }

  await start(adapter, transport);
  const closing = adapter.shutdown();
  transport.bots[0].emit("end");
  await closing;
  const ended = adapter.captureSnapshot();
  assert.equal(ended.sourceEpoch, 2);
  assert.equal(ended.onlineState, "offline");
  assert.equal(ended.completeness, "unavailable");
  assert.match(ended.captureId, /^minecraft-mineflayer:[0-9a-f-]{36}:2:1700000000000:2$/);
});

test("entity sampling is bounded by radius and count and reports truncation", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const entities: Record<string, unknown> = {};
  for (let index = 0; index < 100; index += 1) {
    entities[String(index)] = {
      id: index,
      name: `mob_${index}`,
      type: "passive",
      position: { x: 0.5 + index, y: 64, z: 0.5 },
    };
  }
  Object.assign(transport.bots[0], {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, onGround: true },
    entities,
    blockAt: () => block("stone", 0, 63, 0),
    blockAtCursor: () => null,
    entityAtCursor: () => null,
  });

  const snapshot = adapter.captureSnapshot({ radius: 16, maxEntities: 3 });
  const entityIds = new Set(
    snapshot.observations
      .filter((observation) => observation.subject.kind === "entity")
      .map((observation) => observation.subject.kind === "entity" ? observation.subject.entityId : "")
  );
  assert.deepEqual([...entityIds].sort(), ["0", "1", "2"]);
  assert.equal(snapshot.scope.truncated, true);
  assert.equal(snapshot.scope.radius, 16);
  assert.equal(snapshot.scope.maxEntities, 3);
  assert.equal(snapshot.completeness, "partial");

  assert.throws(() => adapter.captureSnapshot({ radius: 0 }), TypeError);
  assert.throws(() => adapter.captureSnapshot({ maxEntities: 65 }), TypeError);
});

test("a closing connection is unknown until the SDK confirms end", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);

  const closing = adapter.shutdown();
  const during = adapter.captureSnapshot();
  assert.equal(during.onlineState, "unknown");
  assert.equal(during.completeness, "unavailable");
  assert.equal(byKey(during).get("environment.online_state")?.value?.type, "enum");
  assert.equal(
    during.observations
      .filter((observation) => observation.status === "not_loaded")
      .every((observation) => observation.method === "connection.closing"),
    true
  );

  transport.bots[0].emit("end");
  await closing;
  const ended = adapter.captureSnapshot();
  assert.equal(ended.onlineState, "offline");
});

test("capture ids include an owner instance token and do not collide across owners", () => {
  const first = createAdapter(createTransport(), { now: () => NOW });
  const second = createAdapter(createTransport(), { now: () => NOW });
  const firstCapture = first.captureSnapshot();
  const secondCapture = second.captureSnapshot();
  assert.notEqual(firstCapture.captureId, secondCapture.captureId);
  assert.equal(firstCapture.captureId.split(":")[1]?.length, 36);
});


test("block sampling passes the locked SDK a Vec3 with floored()", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  await start(adapter, transport);
  const bot = transport.bots[0];
  const seen: unknown[] = [];
  Object.assign(bot, {
    entity: {
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
      height: 1.8,
    },
    inventory: { slots: inventorySlots() },
    entities: {},
    blockAt: (position: { x: number; y: number; z: number; floored?: unknown }) => {
      seen.push(position);
      if (typeof position.floored !== "function") {
        throw new TypeError("pos.floored is not a function");
      }
      return block("stone", position.x, position.y, position.z);
    },
    blockAtCursor: () => null,
    entityAtCursor: () => null,
  });

  const snapshot = adapter.captureSnapshot();
  const support = byKey(snapshot).get("world.support_block");
  const body = byKey(snapshot).get("world.body_cell_block");
  assert.equal(support?.status, "observed");
  assert.equal(body?.status, "observed");
  assert.ok(seen.length >= 2);
  assert.ok(
    seen.every((position) => typeof (position as { floored?: unknown }).floored === "function"),
    "every sampled block position must be a Vec3"
  );
  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("readBlocks is bounded, exact-position and keeps not_loaded distinct from air", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    entity: {
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
    },
    blockAt: (position: { x: number; y: number; z: number }) =>
      position.y === 200 ? null : block(position.y === 63 ? "stone" : "air", position.x, position.y, position.z),
  });

  const read = adapter.readBlocks([
    { x: 0, y: 63, z: 0 },
    { x: 0, y: 64, z: 0 },
    { x: 0, y: 200, z: 0 },
  ]);
  assert.equal(read.onlineState, "online");
  assert.equal(read.dimension, "overworld");
  assert.equal(read.facts[0]?.status, "observed");
  assert.equal(read.facts[0]?.block, "stone");
  assert.equal(read.facts[0]?.origin, "local_sensor");
  assert.equal(read.facts[1]?.block, "air");
  assert.equal(read.facts[2]?.status, "not_loaded");
  assert.equal(read.facts[2]?.block, null);
  assert.equal(Object.isFrozen(read), true);

  assert.throws(() => adapter.readBlocks([]), TypeError);
  assert.throws(
    () => adapter.readBlocks(Array.from({ length: 33 }, (_, index) => ({ x: index, y: 64, z: 0 }))),
    TypeError
  );
  assert.throws(() => adapter.readBlocks([{ x: 0.5, y: 64, z: 0 }]), TypeError);

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("readBlocks outside a ready connection reports unknown, never air", () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  const read = adapter.readBlocks([{ x: 0, y: 63, z: 0 }]);
  assert.equal(read.onlineState, "offline");
  assert.equal(read.dimension, "unknown");
  assert.equal(read.facts[0]?.status, "unknown");
  assert.equal(read.facts[0]?.block, null);
});

test("exact sampleCells add bounded local_sensor facts outside the proximity radius", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  Object.assign(transport.bots[0], {
    entity: {
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
    },
    blockAt: (position: { x: number; y: number; z: number }) =>
      block("diamond_ore", position.x, position.y, position.z),
  });
  const snapshot = adapter.captureSnapshot({
    sampleCells: [{ x: 40, y: 64, z: 40 }],
  });
  const fact = byKey(snapshot).get("world.sample_block.40,64,40");
  assert.equal(fact?.status, "observed");
  assert.equal(fact?.origin, "local_sensor");
  assert.deepEqual(fact?.value, { type: "string", value: "diamond_ore" });
  assert.equal(snapshot.scope.observations, snapshot.observations.length);

  assert.throws(
    () =>
      adapter.captureSnapshot({
        sampleCells: Array.from({ length: 17 }, (_, index) => ({ x: index, y: 64, z: 0 })),
      }),
    TypeError
  );
  assert.throws(
    () => adapter.captureSnapshot({ sampleCells: [{ x: 0.5, y: 64, z: 0 }] }),
    TypeError
  );

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("captureSnapshot emits bounded inventory.summary and nearby.summary aggregates", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const slots: unknown[] = Array.from({ length: 46 }, () => null);
  slots[36] = { name: "oak_log", count: 3 };
  slots[40] = { name: "rotten_flesh", count: 1 };
  Object.assign(transport.bots[0], {
    entity: {
      id: 1,
      position: { x: 10, y: 64, z: 20 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
    },
    inventory: { slots },
    entities: {
      1: { id: 1, name: "player", type: "player", position: { x: 10, y: 64, z: 20 } },
      42: {
        id: 42,
        name: "item",
        type: "object",
        position: { x: 11, y: 64, z: 20 },
        getDroppedItem: () => ({ name: "oak_planks", count: 4 }),
      },
      99: {
        id: 99,
        name: "cow",
        type: "mob",
        position: { x: 13, y: 64, z: 20 },
      },
    },
  });
  const snapshot = adapter.captureSnapshot();
  const map = byKey(snapshot);
  const invSummary = map.get("inventory.summary");
  assert.equal(invSummary?.status, "observed");
  assert.deepEqual(invSummary?.value, {
    type: "string",
    value: "oak_log x3 [s36], rotten_flesh x1 [s40] (34 empty, e.g. s9,s10)",
  });
  const nearbySummary = map.get("nearby.summary");
  assert.equal(nearbySummary?.status, "observed");
  assert.deepEqual(nearbySummary?.value, {
    type: "string",
    value: "item:oak_planksx4 id=42 @(11,64,20) 1.0m E; cow id=99 @(13,64,20) 3.0m E",
  });

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("nearby.summary still lists closest entities when a full inventory exhausts entityBudget", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  // Fill all 46 inventory slots so per-entity observation budget is tight/zero.
  const fullSlots: unknown[] = Array.from({ length: 46 }, (_, slot) => ({
    name: "cobblestone",
    count: 1,
    slot,
  }));
  Object.assign(transport.bots[0], {
    entity: {
      id: 1,
      position: { x: 10, y: 64, z: 20 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
    },
    inventory: { slots: fullSlots },
    entities: {
      1: { id: 1, name: "player", type: "player", position: { x: 10, y: 64, z: 20 } },
      77: {
        id: 77,
        name: "item",
        type: "object",
        position: { x: 11, y: 64, z: 20 },
        getDroppedItem: () => ({ name: "oak_log", count: 2 }),
      },
    },
  });
  const snapshot = adapter.captureSnapshot();
  const map = byKey(snapshot);
  const nearbySummary = map.get("nearby.summary");
  assert.equal(nearbySummary?.status, "observed");
  assert.deepEqual(nearbySummary?.value, {
    type: "string",
    value: "item:oak_logx2 id=77 @(11,64,20) 1.0m E",
  });

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("inventory.summary reports INVENTORY FULL when usable slots 9..44 are full even if slots 0..8 and 45 are empty", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const slots: unknown[] = Array.from({ length: 46 }, (_, slot) =>
    slot >= 9 && slot <= 44 ? { name: "cobbled_deepslate", count: 64, slot } : null
  );
  Object.assign(transport.bots[0], {
    entity: {
      id: 1,
      position: { x: 0.5, y: -56, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
    },
    inventory: { slots },
  });
  const snapshot = adapter.captureSnapshot();
  const map = byKey(snapshot);
  const invSummary = map.get("inventory.summary");
  assert.equal(invSummary?.status, "observed");
  assert.equal(invSummary?.value?.type, "string");
  assert.match(
    invSummary?.value?.type === "string" ? invSummary.value.value : "",
    /\(0 empty — INVENTORY FULL \(slots 9\.\.44\)/
  );
  assert.deepEqual(map.get("inventory.empty_slots")?.value, {
    type: "number",
    value: 10,
  });

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("oxygenLevel raw Minecraft air ticks (>20..300) normalize cleanly to 0..20 scale", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  Object.assign(transport.bots[0], {
    entity: {
      id: 1,
      position: { x: 0.5, y: 34, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      isInWater: true,
      eyeHeight: 1.62,
    },
    oxygenLevel: 283,
  });
  const snapshot = adapter.captureSnapshot();
  const map = byKey(snapshot);
  assert.deepEqual(map.get("self.oxygen")?.value, {
    type: "number",
    value: 19,
  });
  const summary = map.get("self.status_summary")?.value;
  assert.equal(summary?.type, "string");
  assert.match(summary?.type === "string" ? summary.value : "", /in_water \(oxygen 19\/20\)/);

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("self.status_summary reports food/20, saturation, and natural_regen=inactive when injured with food<18", async (t) => {
  const cases = [
    {
      label: "injured with food 17/20 reports natural_regen=inactive(food<18)",
      health: 2,
      food: 17,
      foodSaturation: 0,
      expectFood: /food=17\/20, sat=0\.0, natural_regen=inactive\(food<18\)/,
      expectInactive: true,
    },
    {
      label: "injured with food 18/20 does not report natural_regen=inactive",
      health: 10,
      food: 18,
      foodSaturation: 2.5,
      expectFood: /food=18\/20, sat=2\.5/,
      expectInactive: false,
    },
    {
      label: "full health with food 15/20 does not report natural_regen=inactive",
      health: 20,
      food: 15,
      foodSaturation: 0,
      expectFood: /food=15\/20, sat=0\.0/,
      expectInactive: false,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      Object.assign(transport.bots[0], {
        health: item.health,
        food: item.food,
        foodSaturation: item.foodSaturation,
      });
      const snapshot = adapter.captureSnapshot();
      const map = byKey(snapshot);
      const summary = map.get("self.status_summary")?.value;
      assert.equal(summary?.type, "string", item.label);
      const text = summary?.type === "string" ? summary.value : "";
      assert.match(text, item.expectFood, item.label);
      assert.equal(text.includes("natural_regen=inactive"), item.expectInactive, item.label);
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("anti-x-ray entity occlusion excludes underground and wall-sealed mobs while keeping visible and glass-adjacent mobs", async (t) => {
  const cases = [
    {
      label: "underground creeper beneath solid floor is omitted",
      entityPos: { x: 0.5, y: 58, z: 3.5 },
      blockAt: (x: number, y: number, z: number) =>
        y === 63 || y === 62
          ? { name: "stone", type: 1, position: { x, y, z } }
          : { name: "air", type: 0, position: { x, y, z } },
      expectVisible: false,
      asVehicle: false,
    },
    {
      label: "surface creeper in open air is included",
      entityPos: { x: 0.5, y: 64, z: 5.5 },
      blockAt: (x: number, y: number, z: number) =>
        y === 63
          ? { name: "grass_block", type: 2, position: { x, y, z } }
          : { name: "air", type: 0, position: { x, y, z } },
      expectVisible: true,
      asVehicle: false,
    },
    {
      label: "creeper behind 1-block low wall (head visible) is included",
      entityPos: { x: 0.5, y: 64, z: 4.5 },
      blockAt: (x: number, y: number, z: number) =>
        y === 63 || (z === 2 && y === 64)
          ? { name: "stone", type: 1, position: { x, y, z } }
          : { name: "air", type: 0, position: { x, y, z } },
      expectVisible: true,
      asVehicle: false,
    },
    {
      label: "creeper behind transparent glass wall is included",
      entityPos: { x: 0.5, y: 64, z: 4.5 },
      blockAt: (x: number, y: number, z: number) =>
        y === 63
          ? { name: "stone", type: 1, position: { x, y, z } }
          : z === 2 && y >= 64 && y <= 66
            ? { name: "glass", type: 20, position: { x, y, z } }
            : { name: "air", type: 0, position: { x, y, z } },
      expectVisible: true,
      asVehicle: false,
    },
    {
      label: "own vehicle remains included even when occluded by stone",
      entityPos: { x: 0.5, y: 58, z: 3.5 },
      blockAt: (x: number, y: number, z: number) =>
        y === 63 || y === 62
          ? { name: "stone", type: 1, position: { x, y, z } }
          : { name: "air", type: 0, position: { x, y, z } },
      expectVisible: true,
      asVehicle: true,
    },
    {
      label: "unloaded mid-ray blockAt returning null keeps entity visible",
      entityPos: { x: 0.5, y: 64, z: 4.5 },
      blockAt: (x: number, y: number, z: number) =>
        x === 0 && y === 65 && z === 0
          ? { name: "air", type: 0, position: { x, y, z } }
          : null,
      expectVisible: true,
      asVehicle: false,
    },
    {
      label: "unloaded eye cell returning null keeps entity visible",
      entityPos: { x: 0.5, y: 58, z: 3.5 },
      blockAt: (x: number, y: number, z: number) =>
        x === 0 && y === 65 && z === 0
          ? null
          : { name: "stone", type: 1, position: { x, y, z } },
      expectVisible: true,
      asVehicle: false,
    },
    {
      label: "opaque eye cell fails open and keeps entity visible",
      entityPos: { x: 0.5, y: 58, z: 3.5 },
      blockAt: (x: number, y: number, z: number) => ({
        name: "stone",
        type: 1,
        position: { x, y, z },
      }),
      expectVisible: true,
      asVehicle: false,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      const targetEntity = {
        id: 99,
        name: "creeper",
        type: "mob",
        position: item.entityPos,
        height: 1.7,
      };
      Object.assign(transport.bots[0], {
        entity: {
          id: 1,
          position: { x: 0.5, y: 64, z: 0.5 },
          velocity: { x: 0, y: 0, z: 0 },
          yaw: 0,
          pitch: 0,
          onGround: true,
          eyeHeight: 1.62,
        },
        vehicle: item.asVehicle ? targetEntity : null,
        entities: {
          1: { id: 1, name: "curio", type: "player", position: { x: 0.5, y: 64, z: 0.5 }, height: 1.8 },
          99: targetEntity,
        },
        blockAt: (pos: { x: number; y: number; z: number }) =>
          item.blockAt(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
      });
      const snapshot = adapter.captureSnapshot();
      const map = byKey(snapshot);
      const nearby = map.get("nearby.summary")?.value;
      const nearbyText = nearby?.type === "string" ? nearby.value : "";
      const entityCount = map.get("world.entities.count")?.value;
      assert.equal(nearbyText.includes("creeper"), item.expectVisible, item.label);
      assert.deepEqual(
        entityCount,
        { type: "number", value: item.expectVisible ? 1 : 0 },
        item.label
      );
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("self.status_summary includes down and open_floor drop facts in confined spaces and omits them in open terrain", async (t) => {
  const cases = [
    {
      label: "confined crack with 3 solid walls reports down and open_floor drop>=2",
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && y === 52 && z === 0) return { name: "cobblestone", type: 4, position: { x, y, z } };
        if (x === 0 && y === 53 && z === 1) return { name: "air", type: 0, position: { x, y, z } };
        if (x === 0 && y === 52 && z === 1) return { name: "air", type: 0, position: { x, y, z } };
        if (x === 0 && y === 51 && z === 1) return { name: "air", type: 0, position: { x, y, z } };
        if (x === 0 && y === 53 && z === 0) return { name: "air", type: 0, position: { x, y, z } };
        if (x === 0 && y === 54 && z === 0) return { name: "air", type: 0, position: { x, y, z } };
        return { name: "diorite", type: 1, position: { x, y, z } };
      },
      expectDown: "down(0,52,0):cobblestone",
      expectOpenFloor: "open_floor=[S(0,52,1):air(drop>=2)]",
    },
    {
      label: "confined crack with 1-block drop reports drop=1",
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && y === 52 && z === 0) return { name: "cobblestone", type: 4, position: { x, y, z } };
        if (x === 0 && y === 53 && z === 1) return { name: "air", type: 0, position: { x, y, z } };
        if (x === 0 && y === 52 && z === 1) return { name: "air", type: 0, position: { x, y, z } };
        if (x === 0 && y === 51 && z === 1) return { name: "stone", type: 1, position: { x, y, z } };
        if (x === 0 && y === 53 && z === 0) return { name: "air", type: 0, position: { x, y, z } };
        if (x === 0 && y === 54 && z === 0) return { name: "air", type: 0, position: { x, y, z } };
        return { name: "diorite", type: 1, position: { x, y, z } };
      },
      expectDown: "down(0,52,0):cobblestone",
      expectOpenFloor: "open_floor=[S(0,52,1):air(drop=1)]",
    },
    {
      label: "confined crack with unloaded y-2 cell reports drop=unknown (never fabricates drop=1)",
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && y === 52 && z === 0) return { name: "cobblestone", type: 4, position: { x, y, z } };
        if (x === 0 && y === 53 && z === 1) return { name: "air", type: 0, position: { x, y, z } };
        if (x === 0 && y === 52 && z === 1) return { name: "air", type: 0, position: { x, y, z } };
        if (x === 0 && y === 51 && z === 1) return null;
        if (x === 0 && y === 53 && z === 0) return { name: "air", type: 0, position: { x, y, z } };
        if (x === 0 && y === 54 && z === 0) return { name: "air", type: 0, position: { x, y, z } };
        return { name: "diorite", type: 1, position: { x, y, z } };
      },
      expectDown: "down(0,52,0):cobblestone",
      expectOpenFloor: "open_floor=[S(0,52,1):air(drop=unknown)]",
    },
    {
      label: "open surface omits feet_around, down, and open_floor",
      blockAt: (x: number, y: number, z: number) =>
        y <= 52
          ? { name: "grass_block", type: 2, position: { x, y, z } }
          : { name: "air", type: 0, position: { x, y, z } },
      expectDown: null,
      expectOpenFloor: null,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      Object.assign(transport.bots[0], {
        entity: {
          id: 1,
          position: { x: 0.5, y: 53, z: 0.5 },
          velocity: { x: 0, y: 0, z: 0 },
          yaw: 0,
          pitch: 0,
          onGround: true,
          eyeHeight: 1.62,
        },
        blockAt: (pos: { x: number; y: number; z: number }) =>
          item.blockAt(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
      });
      const snapshot = adapter.captureSnapshot();
      const summary = byKey(snapshot).get("self.status_summary")?.value;
      const text = summary?.type === "string" ? summary.value : "";
      if (item.expectDown === null) {
        assert.equal(text.includes("down("), false, text);
        assert.equal(text.includes("open_floor="), false, text);
      } else {
        assert.equal(text.includes(item.expectDown), true, text);
        assert.equal(text.includes(item.expectOpenFloor), true, text);
      }
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});


test("brightness observations report effective light, block/sky light, night attenuation, and zero-x-ray directional light_around", async (t) => {
  const cases = [
    {
      label: "underground cave with block=0 sky=0 reports 0/15 and detects lit tunnel to south without x-raying behind north wall",
      timeOfDay: 6_000,
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && y === 40 && z === 0) return { name: "air", type: 0, light: 0, skyLight: 0, position: { x, y, z } };
        if (x === 0 && y === 40 && z === -1) return { name: "stone", type: 1, light: 0, skyLight: 0, position: { x, y, z } };
        if (x === 0 && y === 40 && z === -2) return { name: "air", type: 0, light: 14, skyLight: 0, position: { x, y, z } };
        if (x === 0 && y === 40 && z >= 1 && z <= 3) return { name: "air", type: 0, light: z === 3 ? 11 : 4, skyLight: 0, position: { x, y, z } };
        return { name: "stone", type: 1, light: 0, skyLight: 0, position: { x, y, z } };
      },
      expectSummary: /light=0\/15 \(block=0, sky=0\)/,
      expectAround: "light_around=[S:11]",
      expectNoNorth: true,
      expectLightLevel: 0,
      expectBlockLight: 0,
      expectSkyLight: 0,
    },
    {
      label: "surface at midnight attenuates skyLight=15 down to 4/15 with night tag",
      timeOfDay: 18_000,
      blockAt: (x: number, y: number, z: number) =>
        y < 40
          ? { name: "grass_block", type: 2, light: 0, skyLight: 0, position: { x, y, z } }
          : { name: "air", type: 0, light: 0, skyLight: 15, position: { x, y, z } },
      expectSummary: /light=4\/15 \(block=0, sky=15, night\)/,
      expectAround: null,
      expectNoNorth: false,
      expectLightLevel: 4,
      expectBlockLight: 0,
      expectSkyLight: 15,
    },
    {
      label: "missing timeOfDay with skyLight>0 does not fabricate effective light",
      timeOfDay: undefined,
      blockAt: (x: number, y: number, z: number) =>
        y < 40
          ? { name: "grass_block", type: 2, light: 0, skyLight: 0, position: { x, y, z } }
          : { name: "air", type: 0, light: 2, skyLight: 15, position: { x, y, z } },
      expectSummary: /light=\(block=2, sky_exposure=15\)/,
      expectAround: null,
      expectNoNorth: false,
      expectLightLevel: null,
      expectBlockLight: 2,
      expectSkyLight: 15,
    },
  ] as const;

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      Object.assign(transport.bots[0], {
        entity: {
          id: 1,
          position: { x: 0.5, y: 40, z: 0.5 },
          velocity: { x: 0, y: 0, z: 0 },
          yaw: 0,
          pitch: 0,
          onGround: true,
          eyeHeight: 1.62,
        },
        ...(item.timeOfDay === undefined ? {} : { time: { timeOfDay: item.timeOfDay } }),
        blockAt: (pos: { x: number; y: number; z: number }) =>
          item.blockAt(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
      });
      const snapshot = adapter.captureSnapshot();
      const map = byKey(snapshot);
      const summary = map.get("self.status_summary")?.value;
      const text = summary?.type === "string" ? summary.value : "";
      assert.match(text, item.expectSummary, text);
      if (item.expectAround === null) {
        assert.equal(text.includes("light_around="), false, text);
      } else {
        assert.equal(text.includes(item.expectAround), true, text);
      }
      if (item.expectNoNorth) {
        assert.equal(text.includes("N:14"), false, "must not x-ray light behind solid stone wall");
      }
      assert.deepEqual(map.get("self.block_light")?.value, { type: "number", value: item.expectBlockLight });
      assert.deepEqual(map.get("self.sky_light")?.value, { type: "number", value: item.expectSkyLight });
      if (item.expectLightLevel === null) {
        assert.equal(map.get("self.light_level"), undefined);
      } else {
        assert.deepEqual(map.get("self.light_level")?.value, { type: "number", value: item.expectLightLevel });
      }
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("readCellLight unswaps prismarine-chunk 1.18+ byte-swapped light nibbles at negative coordinates", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  // Simulate prismarine-chunk 1.18+ ChunkColumn where loadParsedLight uses
  // BitArray.readBuffer, placing true light for local x=13 (-1171 & 15) at x^14=3.
  const fakeColumn = {
    minY: -64,
    blockLightSections: [],
    skyLightSections: [],
    loadParsedLight() {
      return "readBuffer";
    },
    getBlockLight(pos: { x: number; y: number; z: number }) {
      return pos.x === 3 && pos.y === 63 && pos.z === 14 ? 14 : 0;
    },
    getSkyLight(pos: { x: number; y: number; z: number }) {
      return pos.x === 3 && pos.y === 63 && pos.z === 14 ? 15 : 0;
    },
  };
  Object.assign(transport.bots[0], {
    entity: {
      id: 1,
      position: { x: -1170.5, y: 63, z: 398.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
    },
    time: { timeOfDay: 18_000 },
    world: {
      getColumn: (cx: number, cz: number) =>
        cx === (-1171 >> 4) && cz === (398 >> 4) ? fakeColumn : null,
    },
    blockAt: (pos: { x: number; y: number; z: number }) => ({
      name:
        Math.floor(pos.x) === -1171 &&
        Math.floor(pos.y) === 63 &&
        Math.floor(pos.z) === 398
          ? "torch"
          : "air",
      type: 0,
      // Raw blockAt mirrors the buggy 0/0 read before our unswap workaround.
      light: 0,
      skyLight: 0,
      position: {
        x: Math.floor(pos.x),
        y: Math.floor(pos.y),
        z: Math.floor(pos.z),
      },
    }),
  });
  const snapshot = adapter.captureSnapshot();
  const map = byKey(snapshot);
  const summary = map.get("self.status_summary")?.value;
  const text = summary?.type === "string" ? summary.value : "";
  assert.match(text, /light=14\/15 \(block=14, sky=15, night\)/, text);
  assert.deepEqual(map.get("self.light_level")?.value, { type: "number", value: 14 });
  assert.deepEqual(map.get("self.block_light")?.value, { type: "number", value: 14 });
  assert.deepEqual(map.get("self.sky_light")?.value, { type: "number", value: 15 });

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("self.status_summary annotates crop maturity age and farmland moisture in feet_around, nearby_blocks, and looking_at", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const blockMap = new Map<
    string,
    { readonly name: string; readonly props?: Record<string, unknown> }
  >([
    ["0,63,0", { name: "stone" }],
    ["0,64,0", { name: "air" }],
    ["0,65,0", { name: "air" }],
    // Adjacent immature wheat to the north and mature wheat to the east
    ["0,64,-1", { name: "wheat", props: { age: 0 } }],
    ["0,63,-1", { name: "farmland", props: { moisture: 7 } }],
    ["1,64,0", { name: "wheat", props: { age: 7 } }],
    ["1,63,0", { name: "farmland", props: { moisture: 0 } }],
    // Additional solid wall to trigger feet_around/down reporting
    ["-1,64,0", { name: "stone" }],
    // Farther visible carrots crop for nearby_blocks
    ["0,64,2", { name: "carrots", props: { age: 7 } }],
    ["0,63,2", { name: "farmland", props: { moisture: 7 } }],
  ]);
  const makeBlock = (x: number, y: number, z: number) => {
    const entry = blockMap.get(`${x},${y},${z}`) ?? { name: "air" };
    return {
      name: entry.name,
      type: entry.name === "air" ? 0 : 1,
      position: { x, y, z },
      ...(entry.props === undefined ? {} : { getProperties: () => entry.props }),
    };
  };
  Object.assign(transport.bots[0], {
    entity: {
      id: 1,
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0.5,
      pitch: -0.2,
      onGround: true,
      height: 1.8,
      eyeHeight: 1.62,
    },
    blockAt: (pos: { x: number; y: number; z: number }) =>
      makeBlock(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
    blockAtCursor: () => makeBlock(0, 64, -1),
  });
  const snapshot = adapter.captureSnapshot();
  const map = byKey(snapshot);
  const summary = map.get("self.status_summary")?.value;
  const text = summary?.type === "string" ? summary.value : "";
  assert.match(text, /N\(0,64,-1\):wheat\(age=0\/7\)/, text);
  assert.match(text, /E\(1,64,0\):wheat\(age=7\/7,mature\)/, text);
  assert.match(text, /nearby_blocks=\[.*carrots\(age=7\/7,mature\)@\(0,64,2\)/, text);
  assert.match(text, /looking_at=wheat\(age=0\/7\)@\(0,64,-1\)/, text);

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("readCellLight reconciles stale-zero chunk light from nearby unoccluded torches without x-raying through walls", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);

  const runCase = (
    blocks: ReadonlyMap<string, { readonly name: string; readonly light?: number; readonly skyLight?: number }>,
    pos: { readonly x: number; readonly y: number; readonly z: number }
  ) => {
    Object.assign(transport.bots[0], {
      entity: {
        id: 1,
        position: { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0,
        pitch: 0,
        onGround: true,
        eyeHeight: 1.62,
      },
      time: { timeOfDay: 18_000 },
      blockAt: (p: { x: number; y: number; z: number }) => {
        const entry = blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? {
          name: "air",
          light: 0,
          skyLight: 0,
        };
        return {
          name: entry.name,
          type: entry.name === "air" ? 0 : 1,
          light: entry.light ?? 0,
          skyLight: entry.skyLight ?? 0,
          position: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) },
        };
      },
    });
    const map = byKey(adapter.captureSnapshot());
    return {
      block: map.get("self.block_light")?.value,
      sky: map.get("self.sky_light")?.value,
      eff: map.get("self.light_level")?.value,
    };
  };

  // 1. Standing directly on a newly placed wall_torch whose chunk light is stale 0/0 -> 14.
  const onTorch = runCase(
    new Map([["-1173,59,396", { name: "wall_torch", light: 0, skyLight: 0 }]]),
    { x: -1173, y: 59, z: 396 }
  );
  assert.deepEqual(onTorch.block, { type: "number", value: 14 });
  assert.deepEqual(onTorch.eff, { type: "number", value: 14 });

  // 2. Standing in air with stale 0/0 next to a torch at S and lit open sky above -> block=13, sky=14.
  const nextToTorch = runCase(
    new Map([
      ["-1172,60,396", { name: "air", light: 0, skyLight: 0 }],
      ["-1172,60,397", { name: "torch", light: 0, skyLight: 0 }],
      ["-1172,61,396", { name: "air", light: 14, skyLight: 14 }],
    ]),
    { x: -1172, y: 60, z: 396 }
  );
  assert.deepEqual(nextToTorch.block, { type: "number", value: 13 });
  assert.deepEqual(nextToTorch.sky, { type: "number", value: 13 });

  // 3. Sealed dark cave with a torch behind an opaque stone wall -> stays 0/0 (zero x-ray).
  const sealedCave = new Map<string, { readonly name: string; readonly light?: number; readonly skyLight?: number }>();
  for (let dx = -3; dx <= 3; dx += 1) {
    for (let dy = -3; dy <= 3; dy += 1) {
      for (let dz = -3; dz <= 3; dz += 1) {
        sealedCave.set(`${dx},${30 + dy},${dz}`, { name: "stone", light: 0, skyLight: 0 });
      }
    }
  }
  sealedCave.set("0,30,0", { name: "air", light: 0, skyLight: 0 });
  sealedCave.set("2,30,0", { name: "torch", light: 14, skyLight: 0 });
  const inDark = runCase(sealedCave, { x: 0, y: 30, z: 0 });
  assert.deepEqual(inDark.block, { type: "number", value: 0 });
  assert.deepEqual(inDark.sky, { type: "number", value: 0 });
  assert.deepEqual(inDark.eff, { type: "number", value: 0 });

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("light snapshot bounds bot.blockAt calls via shared flat block cache and caches prismarine-chunk light loader detection", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);

  let blockAtCalls = 0;
  let loadParsedLightToStringCalls = 0;
  function fakeLoadParsedLight() {
    return "readBuffer";
  }
  fakeLoadParsedLight.toString = () => {
    loadParsedLightToStringCalls += 1;
    return "function loadParsedLight() { readBuffer(); }";
  };

  const fakeColumn = {
    minY: -64,
    blockLightSections: [],
    skyLightSections: [],
    loadParsedLight: fakeLoadParsedLight,
    getBlockLight: () => 0,
    getSkyLight: () => 0,
  };

  Object.assign(transport.bots[0], {
    entity: {
      id: 1,
      position: { x: 0.5, y: 40, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      eyeHeight: 1.62,
    },
    time: { timeOfDay: 6_000 },
    world: {
      getColumn: () => fakeColumn,
    },
    blockAt: (pos: { x: number; y: number; z: number }) => {
      blockAtCalls += 1;
      const y = Math.floor(pos.y);
      return {
        name: y < 40 ? "stone" : "air",
        type: y < 40 ? 1 : 0,
        light: 0,
        skyLight: 0,
        position: { x: Math.floor(pos.x), y, z: Math.floor(pos.z) },
      };
    },
  });

  const first = adapter.captureSnapshot({ includeNotableBlocks: false });
  const firstBlockAtCalls = blockAtCalls;
  assert.ok(first.observations.length > 0);
  // Bounded well below the pre-optimization ~1400 calls caused by duplicate
  // feet-light BFS and 24 overlapping light_around depth-3 BFS crawls.
  assert.ok(
    firstBlockAtCalls <= 150,
    `expected light snapshot blockAt calls <= 150, got ${firstBlockAtCalls}`
  );
  assert.equal(
    loadParsedLightToStringCalls,
    1,
    "prismarine-chunk 1.18+ readBuffer detection must be cached per function reference"
  );

  blockAtCalls = 0;
  adapter.captureSnapshot({ includeNotableBlocks: false });
  assert.ok(
    blockAtCalls <= 150,
    `expected second light snapshot blockAt calls <= 150, got ${blockAtCalls}`
  );
  assert.equal(
    loadParsedLightToStringCalls,
    1,
    "subsequent snapshots must reuse cached readBuffer detection without calling toString()"
  );

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});
