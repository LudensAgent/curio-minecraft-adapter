import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import test from "node:test";

import { createAdapter, createTransport, start } from "./fixtures/fake-transport.ts";
import { createSpatialHarness, snapshotOf } from "./fixtures/spatial-fixtures.ts";
import type { MinecraftObservation } from "../src/index.ts";
import {
  captureMinecraftSnapshot,
  readOverworldFeetLightSummary,
} from "../src/perception/snapshot.ts";
import {
  readMinecraftVisibilityPose,
  readMinecraftVisibilitySeam,
} from "../src/perception/visibility-seam.ts";

const NOW = 1_700_000_000_000;
const SERVER = "127.0.0.1:25565";
const REVISION = `minecraft-env:1:ready:overworld:${SERVER}`;

test("self.status_summary shows only an armed deflection guard", () => {
  for (const deflecting of [true, false, undefined]) {
    const snapshot = captureMinecraftSnapshot({
      bot: { health: 20 }, capturedAt: NOW, captureId: "deflect-status", snapshotSeq: 1,
      sourceId: "minecraft-mineflayer", sourceEpoch: 1, environmentRevision: REVISION,
      worldIdentity: SERVER, onlineState: "online", dimension: "overworld",
      observedGameVersion: "1.20.1", configuredGameVersion: "1.20.1", selfEntityId: null, deflecting,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.ok(status?.type === "string");
    assert.equal(status.value.includes("deflecting=true"), deflecting === true, String(deflecting));
  }
});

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
  assert.throws(() => adapter.captureSnapshot({ maxEntities: 129 }), TypeError);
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
    players: {
      Decision01: { username: "Decision01", gamemode: 3 },
      chatGPT: { username: "chatGPT", gamemode: 0 },
    },
    entities: {
      1: { id: 1, name: "player", type: "player", position: { x: 10, y: 64, z: 20 } },
      2: { id: 2, name: "player", type: "player", username: "Decision01", position: { x: 10.5, y: 64, z: 20 } },
      3: { id: 3, name: "player", type: "player", username: "§bchatGPT§r", position: { x: 12, y: 64, z: 20 } },
      4: { id: 4, name: "player", type: "player", username: "GhostCam", gamemode: 3, position: { x: 10.5, y: 64, z: 20 } },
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
    value: "player(chatGPT) id=3 @(12,64,20) 2.0m E; cow id=99 @(13,64,20) 3.0m E; item:oak_planksx4 id=42 @(11,64,20) 1.0m E",
  });

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("nearby.summary prioritizes threats and keeps enrichment beyond the nearest eight", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 },
    blockAt: ({ x, y, z }: { x: number; y: number; z: number }) =>
      block(y === 64 && x === 4 ? "oak_fence" : "air", x, y, z),
  });
  const rows = [
    { id: 15, name: "unknown_drop", type: "other", x: 1, getDroppedItem: () => ({ name: "bone", count: 2 }) },
    { id: 11, name: "item_stack", type: "other", x: 1.5 },
    { id: 12, name: "arrow", type: "other", x: 2 },
    { id: 13, name: "small_fireball", type: "object", x: 2.5 },
    { id: 14, name: "experience_orb", type: "orb", x: 3 },
    { id: 16, name: "unknown_projectile", type: "projectile", x: 3.5 },
    { id: 17, name: "cow", type: "animal", x: 4 },
    { id: 18, name: "boat", type: "other", kind: "Vehicles", x: 5 },
    { id: 23, name: "wither_skeleton", type: "hostile", x: 6 },
    { id: 20, name: "blaze", type: "mob", kind: "Hostile mobs", x: 6 },
    { id: 22, name: "player", type: "player", x: 7 },
    { id: 21, name: "minecraft:fireball", type: "object", x: 8 },
    { id: 24, name: "zombie", type: "hostile", x: 9, metadata: { 16: true },
      equipment: [{ name: "iron_sword" }, { name: "shield" }] },
  ];
  Object.assign(bot, {
    entities: Object.fromEntries(rows.map(({ x, ...entity }) => [entity.id, {
      ...entity, position: { x, y: 64, z: 0.5 }, height: 1.8,
    }])),
  });

  for (const maxEntities of [2, 24]) {
    const observed = byKey(adapter.captureSnapshot({ includeNotableBlocks: false, maxEntities }));
    const nearby = observed.get("nearby.summary")?.value;
    assert.ok(nearby?.type === "string");
    const entries = nearby.value.split("; ");
    // Threat-first, then distance: hostiles/player/fireball, then neutral mobs,
    // then clutter (all 13 fit inside the 16-entry summary cap).
    assert.deepEqual(entries.map((entry) => entry.match(/id=(\d+)/)?.[1]),
      ["20", "23", "22", "21", "24", "17", "18", "15", "11", "12", "13", "14", "16"],
      `maxEntities=${maxEntities}`);
    assert.match(entries[4]!, /\[behind=oak_fence@\(4,64,0\)\] \[baby\] \[offHand=shield\]/);
    assert.match(entries[7]!, /^item:bonex2 /);
    const entityNames = [...observed.keys()].filter((key) => /^entity\.\d+\.name$/.test(key));
    // The observation budget follows the same threat-first order, so the two
    // per-entity slots go to the nearest hostiles, not the nearest items.
    const expectedIds = maxEntities === 2
      ? [20, 23]
      : [20, 23, 22, 21, 24, 17, 18, 15, 11, 12, 13, 14, 16];
    assert.deepEqual(entityNames, expectedIds.map((id) => `entity.${id}.name`));
    if (maxEntities === 24) {
      assert.deepEqual(observed.get("entity.24.main_hand")?.value, { type: "string", value: "iron_sword" });
    }
  }
  const closing = adapter.shutdown();
  bot.emit("end", "client");
  await closing;
});

test("self.held_item_summary identifies the inventory entry only when the held slot is readable", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  await start(adapter, transport);
  const bot = transport.bots[0];
  const stack = { name: "obsidian", count: 7 };
  const slots: unknown[] = Array(46).fill(null);
  slots[38] = stack;
  Object.assign(bot, { inventory: { slots } });
  for (const [label, fields, expected] of [
    ["hotbar", { slot: 38 }, "obsidian x7 [s38, in inventory]; off-hand: empty"],
    ["omitted", {}, "obsidian x7; off-hand: empty"],
    ["fractional", { slot: 38.5 }, "obsidian x7; off-hand: empty"],
    ["negative", { slot: -1 }, "obsidian x7; off-hand: empty"],
    ["out of range", { slot: 46 }, "obsidian x7; off-hand: empty"],
  ] as const) {
    Object.assign(bot, { heldItem: { ...stack, ...fields } });
    const facts = byKey(adapter.captureSnapshot());
    assert.deepEqual(facts.get("self.held_item_summary")?.value, { type: "string", value: expected }, label);
    assert.deepEqual(facts.get("inventory.summary")?.value, {
      type: "string", value: "obsidian x7 [s38] (35 empty, e.g. s9,s10)",
    }, label);
  }
  const closing = adapter.shutdown();
  bot.emit("end", "client");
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

test("inventory.summary reports 0 empty slots in 9..44 factually even if slots 0..8 and 45 are empty", async () => {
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
  const summaryText = invSummary?.value?.type === "string" ? invSummary.value.value : "";
  assert.match(
    summaryText,
    /\(0 empty slots in 9\.\.44 \(existing partial stacks up to 64\/16 still absorb matching drops; 1 empty slot holds up to 64 of a new stackable item; mining\/tunneling works at 0 empty when unwanted drops do not need to be picked up\)\)$/
  );
  assert.doesNotMatch(summaryText, /INVENTORY FULL|toss or store/i);
  assert.deepEqual(map.get("inventory.empty_slots")?.value, {
    type: "number",
    value: 10,
  });

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("inventory.summary lists all occupied player slots across armor, main+hotbar, and off-hand without +N more truncation", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const slots: unknown[] = Array.from({ length: 46 }, (_, slot) => {
    if (slot >= 5 && slot <= 8) return { name: `armor_${slot}`, count: 1, slot };
    if (slot >= 9 && slot <= 44) return { name: `item_${slot}`, count: 2, slot };
    if (slot === 45) return { name: "shield", count: 1, slot };
    return null;
  });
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
    inventory: { slots },
  });
  const snapshot = adapter.captureSnapshot();
  const invSummary = byKey(snapshot).get("inventory.summary");
  assert.equal(invSummary?.status, "observed");
  const summaryText = invSummary?.value?.type === "string" ? invSummary.value.value : "";
  assert.doesNotMatch(summaryText, /\+\d+ more/);
  assert.match(summaryText, /armor_5 x1 \[s5\]/);
  assert.match(summaryText, /item_44 x2 \[s44\]/);
  assert.match(summaryText, /shield x1 \[s45 off-hand\]/);

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("self.status_summary and inventory.carried_edible_items report food nutrition totals and separate adverse foods", async () => {
  const foodsByName = {
    cooked_beef: { foodPoints: 8, saturation: 12.8 },
    bread: { foodPoints: 5, saturation: 6 },
    melon_slice: { foodPoints: 2, saturation: 1.2 },
    baked_potato: { foodPoints: 5, saturation: 6 },
    apple: { foodPoints: 4, saturation: 2.4 },
    carrot: { foodPoints: 3, saturation: 3.6 },
    plain_ration: { foodPoints: 3 },
    mystery_food: {},
    rotten_flesh: { foodPoints: 4, saturation: 0.8 },
    spider_eye: { foodPoints: 2, saturation: 3.2 },
    poisonous_potato: { foodPoints: 2, saturation: 1.2 },
    pufferfish: { foodPoints: 1, saturation: 0.2 },
  };
  const cases = [
    {
      label: "mixed safe foods ranked by effective quality + duplicate slots + off-hand + risky separated",
      slots: [
        [9, { name: "melon_slice", count: 2 }],
        [13, { name: "melon_slice", count: 3 }],
        [10, { name: "bread", count: 3 }],
        [45, { name: "cooked_beef", count: 4 }],
        [11, { name: "rotten_flesh", count: 6 }],
        [12, { name: "cobblestone", count: 64 }],
      ] as const,
      expectedStatus: "carried_food=57 foodPts/75.2 sat [cooked_beef x4 (+8/+12.8), bread x3 (+5/+6), melon_slice x5 (+2/+1.2)] (risky: rotten_flesh x6 [hunger, +4/+0.8])",
      expectedEdibleCount: 5,
    },
    {
      label: "only adverse foods keeps safe total at 0 and bounds >3 risky foods",
      slots: [
        [9, { name: "spider_eye", count: 2 }],
        [10, { name: "rotten_flesh", count: 3 }],
        [11, { name: "poisonous_potato", count: 1 }],
        [12, { name: "pufferfish", count: 1 }],
      ] as const,
      expectedStatus: "carried_food=0 foodPts/0 sat (risky: rotten_flesh x3 [hunger, +4/+0.8], spider_eye x2 [poison, +2/+3.2], poisonous_potato x1 [poison, +2/+1.2], +1 more)",
      expectedEdibleCount: 4,
    },
    {
      label: "more than 5 safe foods truncates display list while summing all nutrition and handles partial metadata",
      slots: [
        [9, { name: "cooked_beef", count: 1 }],
        [10, { name: "bread", count: 1 }],
        [11, { name: "baked_potato", count: 1 }],
        [12, { name: "apple", count: 1 }],
        [13, { name: "carrot", count: 1 }],
        [14, { name: "plain_ration", count: 2 }],
        [15, { name: "mystery_food", count: 1 }],
      ] as const,
      expectedStatus: "carried_food=31 foodPts/30.8 sat [cooked_beef x1 (+8/+12.8), baked_potato x1 (+5/+6), bread x1 (+5/+6), carrot x1 (+3/+3.6), apple x1 (+4/+2.4), +2 more]",
      expectedEdibleCount: 7,
    },
    {
      label: "no carried food reports 0 foodPts/0 sat",
      slots: [[9, { name: "cobblestone", count: 16 }]] as const,
      expectedStatus: "carried_food=0 foodPts/0 sat",
      expectedEdibleCount: 0,
    },
  ] as const;

  for (const c of cases) {
    const transport = createTransport();
    const adapter = createAdapter(transport, { now: () => NOW });
    await start(adapter, transport);
    const slots: unknown[] = Array.from({ length: 46 }, () => null);
    for (const [idx, item] of c.slots) slots[idx] = { ...item, slot: idx };
    Object.assign(transport.bots[0], {
      health: 18,
      food: 16,
      foodSaturation: 0,
      entity: { id: 1, position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62, onGround: true },
      inventory: { slots },
      registry: { foodsByName },
    });
    const map = byKey(adapter.captureSnapshot({ includeNotableBlocks: false, includePlayerStatus: true }));
    const status = map.get("self.status_summary")?.value;
    assert.ok(status?.type === "string", c.label);
    assert.ok(status.value.includes(c.expectedStatus), `${c.label}: ${status.value}`);
    const edible = map.get("inventory.carried_edible_items")?.value;
    assert.ok(edible?.type === "json" && Array.isArray(edible.value), c.label);
    assert.equal(edible.value.length, c.expectedEdibleCount, c.label);
    if (c.label.startsWith("mixed")) {
      const beef = edible.value.find((e: { name?: string }) => e.name === "cooked_beef");
      assert.deepEqual(beef, {
        slot: 45,
        name: "cooked_beef",
        count: 4,
        foodPoints: 8,
        saturation: 12.8,
        totalFoodPoints: 32,
        totalSaturation: 51.2,
      });
      const flesh = edible.value.find((e: { name?: string }) => e.name === "rotten_flesh");
      assert.equal(flesh?.adverseEffect, "hunger");
      const metrics = adapter.readResourceMetrics();
      assert.equal(metrics.hunger?.perUnit.cooked_beef, 8);
      assert.equal(metrics.saturation?.perUnit.cooked_beef, 12.8);
      assert.equal(metrics.hunger?.perUnit.rotten_flesh, undefined);
      assert.ok(metrics.hunger?.excludedItems?.includes("rotten_flesh"));
    }
    const closing = adapter.shutdown();
    transport.bots[0].emit("end", "client");
    await closing;
  }
});

test("self.status_summary and self.biome report observed biome from block.biome or bot.world.getBiome without fabricating", async () => {
  const cases = [
    {
      label: "direct block.biome.name",
      setup: (bot: Record<string, unknown>) => {
        bot.blockAt = () => ({ name: "air", biome: { id: 58, name: "warped_forest" } });
      },
      expectedBiome: "warped_forest",
      expectedMethod: "bot.blockAt.biome",
    },
    {
      label: "block.biome.id resolved via bot.registry.biomes stripping minecraft: prefix",
      setup: (bot: Record<string, unknown>) => {
        bot.registry = { biomes: { 34: { id: 34, name: " minecraft:nether_wastes " } } };
        bot.blockAt = () => ({ name: "air", biome: { id: 34, name: "" } });
      },
      expectedBiome: "nether_wastes",
      expectedMethod: "bot.blockAt.biome",
    },
    {
      label: "fallback to synchronous bot.world.getBiome numeric id with array biomes registry",
      setup: (bot: Record<string, unknown>) => {
        const biomes: Array<{ id: number; name: string }> = [];
        biomes[39] = { id: 39, name: "plains" };
        bot.registry = { biomes };
        bot.blockAt = () => ({ name: "air" });
        bot.world = { getBiome: () => 39 };
      },
      expectedBiome: "plains",
      expectedMethod: "bot.world.getBiome",
    },
    {
      label: "async or unavailable biome is omitted rather than fabricated",
      setup: (bot: Record<string, unknown>) => {
        bot.blockAt = () => null;
        bot.world = { getBiome: () => Promise.resolve(39) };
      },
      expectedBiome: null,
      expectedMethod: null,
    },
  ] as const;

  for (const c of cases) {
    const transport = createTransport();
    const adapter = createAdapter(transport, { now: () => NOW });
    await start(adapter, transport);
    const bot = transport.bots[0] as unknown as Record<string, unknown>;
    Object.assign(bot, {
      health: 20,
      food: 20,
      foodSaturation: 5,
      entity: { id: 1, position: { x: 6.5, y: 62, z: -30.5 }, eyeHeight: 1.62, onGround: true },
    });
    c.setup(bot);
    const map = byKey(adapter.captureSnapshot({ includeNotableBlocks: false }));
    const status = map.get("self.status_summary")?.value;
    assert.ok(status?.type === "string", c.label);
    const biomeObs = map.get("self.biome");
    if (c.expectedBiome === null) {
      assert.doesNotMatch(status.value, /\bbiome=/, c.label);
      assert.equal(biomeObs, undefined, c.label);
    } else {
      assert.ok(
        status.value.includes(`cell=(6,62,-31), biome=${c.expectedBiome}`),
        `${c.label}: ${status.value}`,
      );
      assert.deepEqual(biomeObs?.value, { type: "string", value: c.expectedBiome }, c.label);
      assert.equal(biomeObs?.method, c.expectedMethod, c.label);
    }
    const closing = adapter.shutdown();
    transport.bots[0].emit("end", "client");
    await closing;
  }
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

test("self.status_summary reports measured health, food and saturation at every injury level", async (t) => {
  const cases = [
    { label: "minor fall at 19 health", health: 19, food: 16, sat: "0.0", isAlive: true },
    { label: "just above 14 health", health: 14.1, food: 17, sat: "0.0", isAlive: true },
    { label: "exactly three hearts missing", health: 14, food: 17, sat: "0.0", isAlive: true },
    { label: "severe injury and low food", health: 2, food: 17, sat: "0.0", isAlive: true },
    { label: "food at regeneration threshold", health: 10, food: 18, sat: "2.5", isAlive: true },
    { label: "full health with low food", health: 20, food: 15, sat: "0.0", isAlive: true },
    { label: "zero health before the alive flag updates", health: 0, food: 10, sat: "0.0", isAlive: true },
    { label: "dead flag with a stale positive health value", health: 10, food: 10, sat: "0.0", isAlive: false },
    { label: "dead at zero health", health: 0, food: 10, sat: "0.0", isAlive: false },
  ];

  for (const item of cases) {
    await t.test(item.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      Object.assign(transport.bots[0], {
        health: item.health,
        food: item.food,
        foodSaturation: Number(item.sat),
        isAlive: item.isAlive,
      });
      const map = byKey(adapter.captureSnapshot());
      const summary = map.get("self.status_summary")?.value;
      assert.ok(summary?.type === "string");
      assert.deepEqual(map.get("self.health")?.value, { type: "number", value: item.health });
      const food = `food=${item.food}/20, sat=${item.sat}`;
      assert.ok(summary.value.includes(food), summary.value);
      assert.doesNotMatch(summary.value, /natural_regen/);
      assert.ok(summary.value.includes(`health=${item.health}/20`), summary.value);
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("self.status_summary reports armor points, toughness and occupied slots after food", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const bot = transport.bots[0];
  t.after(() => {
    const closing = adapter.shutdown();
    bot.emit("end", "client");
    return closing;
  });
  const diamondBoots = [null, null, null, "diamond_boots"];
  for (const [label, equipment, expected, attributes] of [
    ["mixed armor", ["iron_helmet", "chainmail_chestplate", "diamond_leggings", "golden_boots"],
      "armor=14/20 (toughness=2) [head:iron_helmet,torso:chainmail_chestplate,legs:diamond_leggings,feet:golden_boots]"],
    ["full leather", ["leather_helmet", "leather_chestplate", "leather_leggings", "leather_boots"],
      "armor=7/20 (toughness=0) [head:leather_helmet,torso:leather_chestplate,legs:leather_leggings,feet:leather_boots]"],
    ["full gold", ["golden_helmet", "golden_chestplate", "golden_leggings", "golden_boots"],
      "armor=11/20 (toughness=0) [head:golden_helmet,torso:golden_chestplate,legs:golden_leggings,feet:golden_boots]"],
    ["full chainmail", ["chainmail_helmet", "chainmail_chestplate", "chainmail_leggings", "chainmail_boots"],
      "armor=12/20 (toughness=0) [head:chainmail_helmet,torso:chainmail_chestplate,legs:chainmail_leggings,feet:chainmail_boots]"],
    ["full iron", ["iron_helmet", "iron_chestplate", "iron_leggings", "iron_boots"],
      "armor=15/20 (toughness=0) [head:iron_helmet,torso:iron_chestplate,legs:iron_leggings,feet:iron_boots]"],
    ["full diamond", ["diamond_helmet", "diamond_chestplate", "diamond_leggings", "diamond_boots"],
      "armor=20/20 (toughness=8) [head:diamond_helmet,torso:diamond_chestplate,legs:diamond_leggings,feet:diamond_boots]"],
    ["full netherite", ["netherite_helmet", "netherite_chestplate", "netherite_leggings", "netherite_boots"],
      "armor=20/20 (toughness=12) [head:netherite_helmet,torso:netherite_chestplate,legs:netherite_leggings,feet:netherite_boots]"],
    ["turtle shell", ["turtle_helmet"], "armor=2/20 (toughness=0) [head:turtle_helmet,torso:empty,legs:empty,feet:empty]"],
    ["partial equipment", [null, { name: "elytra" }, { name: " " }, slotItem("leather_boots", 1)],
      "armor=1/20 (toughness=0) [head:empty,torso:elytra,legs:empty,feet:leather_boots], carried_unequipped_armor=[head:iron_helmet@s9]"],
    ["elytra only", [null, "elytra"], "armor=0/20 (toughness=0) [head:empty,torso:elytra,legs:empty,feet:empty], carried_unequipped_armor=[head:iron_helmet@s9]"],
    ["chestplate in head slot", ["diamond_chestplate"], "armor=0/20 (toughness=0) [head:diamond_chestplate,torso:empty,legs:empty,feet:empty]"],
    ["decorative and unknown items", ["carved_pumpkin", "custom_chestplate"],
      "armor=0/20 (toughness=0) [head:carved_pumpkin,torso:custom_chestplate,legs:empty,feet:empty]"],
    ["empty slots", [null, null, null, null], "carried_unequipped_armor=[head:iron_helmet@s9]"],
    ["malformed slots", [7, { name: "" }, { name: 5 }, {}], "carried_unequipped_armor=[head:iron_helmet@s9]"],
    ["live modifiers in mixed order", diamondBoots, "armor=14.5/20 (toughness=6.56) [head:empty,torso:empty,legs:empty,feet:diamond_boots], carried_unequipped_armor=[head:iron_helmet@s9]", {
      "minecraft:generic.armor": { value: 8, modifiers: [
        { operation: 2, amount: 0.16 }, { operation: 1, amount: 0.25 }, { operation: 0, amount: 2 },
      ] },
      "generic.armor": { value: 1, modifiers: [] },
      "generic.armor_toughness": { value: 2, modifiers: [
        { operation: 2, amount: 0.5 }, { operation: 1, amount: 0.5 },
        { operation: 2, amount: 0.25 }, { operation: 1, amount: 0.25 },
      ] },
    }],
    ["upper defense and lower toughness limits", diamondBoots, "armor=30/20 (toughness=0) [head:empty,torso:empty,legs:empty,feet:diamond_boots], carried_unequipped_armor=[head:iron_helmet@s9]", {
      "generic.armor": { value: 25, modifiers: [{ operation: 0, amount: 10 }] },
      "minecraft:generic.armor_toughness": { value: 1, modifiers: [{ operation: 0, amount: -2 }] },
    }],
    ["lower defense and upper toughness limits with empty slots", [], "armor=0/20 (toughness=20), carried_unequipped_armor=[head:iron_helmet@s9]", {
      "generic.armor": { value: 3, modifiers: [{ operation: 0, amount: -4 }] },
      "generic.armor_toughness": { value: 12, modifiers: [{ operation: 2, amount: 1 }] },
    }],
    ["live defense without inventory or toughness", null, "armor=4.5/20 (toughness=0)", {
      "generic.armor": { value: 4.5, modifiers: [] },
    }],
    ["zero live attributes and empty slots", [], "carried_unequipped_armor=[head:iron_helmet@s9]", {
      "generic.armor": { value: 0, modifiers: [] }, "generic.armor_toughness": { value: 0, modifiers: [] },
    }],
    ["invalid defense falls back independently", diamondBoots, "armor=3/20 (toughness=4) [head:empty,torso:empty,legs:empty,feet:diamond_boots], carried_unequipped_armor=[head:iron_helmet@s9]", {
      "generic.armor": { value: "12", modifiers: [] }, "generic.armor_toughness": { value: 4, modifiers: [] },
    }],
    ["invalid operation discards earlier modifiers", diamondBoots, "armor=0/20 (toughness=2) [head:empty,torso:empty,legs:empty,feet:diamond_boots], carried_unequipped_armor=[head:iron_helmet@s9]", {
      "generic.armor": { value: 0, modifiers: [] },
      "generic.armor_toughness": { value: 1, modifiers: [{ operation: 0, amount: 3 }, { operation: 3, amount: 1 }] },
    }],
    ["non-finite amount and missing modifiers", diamondBoots, "armor=3/20 (toughness=2) [head:empty,torso:empty,legs:empty,feet:diamond_boots], carried_unequipped_armor=[head:iron_helmet@s9]", {
      "generic.armor": { value: 12, modifiers: [{ operation: 0, amount: NaN }] },
      "generic.armor_toughness": { value: 5 },
    }],
    ["malformed modifiers and empty slots", [], "carried_unequipped_armor=[head:iron_helmet@s9]", {
      "generic.armor": { value: 12, modifiers: [null] }, "generic.armor_toughness": { value: 5, modifiers: {} },
    }],
  ] as const) {
    await t.test(label, () => {
      const slots = inventorySlots();
      slots[4] = slots[9] = slotItem("iron_helmet", 1);
      slots[45] = slotItem("shield", 1);
      equipment?.forEach((item, index) => {
        slots[5 + index] = typeof item === "string" ? slotItem(item, 1) : item;
      });
      Object.assign(bot, {
        health: 10, food: 17, foodSaturation: 1.5,
        entity: { attributes }, inventory: equipment === null ? undefined : { slots },
      });
      const summary = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
      assert.ok(summary?.type === "string");
      const vitals = "health=10/20, food=17/20, sat=1.5";
      assert.equal(summary.value, expected === null ? vitals : `${vitals}, ${expected}`);
    });
  }

  // Dedicated carried_unequipped_armor ranking, durability, crafting-slot exclusion, and full-armor suppression.
  await t.test("carried_unequipped_armor surfaces best piece per empty slot with durability and ignores crafting slots", () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly setup: (slots: unknown[]) => void;
      readonly expected: string;
      readonly absent?: RegExp;
    }> = [
      {
        label: "empty feet with carried full-durability iron_boots in hotbar s43 (prefers higher defense & durability)",
        setup: (slots) => {
          slots[5] = slotItem("iron_helmet", 1);
          slots[6] = slotItem("iron_chestplate", 1);
          slots[7] = slotItem("iron_leggings", 1);
          slots[10] = { ...slotItem("leather_boots", 1), maxDurability: 65, durabilityUsed: 0 };
          slots[12] = { ...slotItem("iron_boots", 1), maxDurability: 195, durabilityUsed: 150 };
          slots[43] = { ...slotItem("iron_boots", 1), maxDurability: 195, durabilityUsed: 0 };
        },
        expected:
          "armor=13/20 (toughness=0) [head:iron_helmet,torso:iron_chestplate,legs:iron_leggings,feet:empty], carried_unequipped_armor=[feet:iron_boots(195/195)@s43]",
      },
      {
        label: "crafting grid slot 4 is ignored and does not trigger carried_unequipped_armor",
        setup: (slots) => {
          slots[4] = slotItem("diamond_boots", 1);
        },
        expected: "health=10/20, food=17/20, sat=1.5",
        absent: /carried_unequipped_armor|armor=/,
      },
      {
        label: "full 4-slot armor suppresses carried_unequipped_armor even when spare armor is carried",
        setup: (slots) => {
          slots[5] = slotItem("iron_helmet", 1);
          slots[6] = slotItem("iron_chestplate", 1);
          slots[7] = slotItem("iron_leggings", 1);
          slots[8] = slotItem("iron_boots", 1);
          slots[43] = { ...slotItem("diamond_boots", 1), maxDurability: 429, durabilityUsed: 0 };
        },
        expected:
          "armor=15/20 (toughness=0) [head:iron_helmet,torso:iron_chestplate,legs:iron_leggings,feet:iron_boots]",
        absent: /carried_unequipped_armor|empty/,
      },
    ];
    for (const c of cases) {
      const slots = inventorySlots();
      c.setup(slots);
      Object.assign(bot, { health: 10, food: 17, foodSaturation: 1.5, entity: {}, inventory: { slots } });
      const summary = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
      assert.ok(summary?.type === "string", c.label);
      assert.ok(summary.value.includes(c.expected), `${c.label}: expected "${c.expected}" in "${summary.value}"`);
      if (c.absent) assert.doesNotMatch(summary.value, c.absent, c.label);
    }
  });
});

test("self.max_health keeps the health-specific range and unknown status for malformed attributes", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const bot = transport.bots[0];
  t.after(() => {
    const closing = adapter.shutdown();
    bot.emit("end", "client");
    return closing;
  });
  for (const [label, attribute, expected] of [
    ["health minimum", { value: 20, modifiers: [{ operation: 0, amount: -22 }] }, 1],
    ["health maximum", { value: 800, modifiers: [{ operation: 2, amount: 1 }] }, 1024],
    ["malformed health modifier", { value: 20, modifiers: [{ amount: 4 }] }, null],
  ] as const) {
    bot.entity = { attributes: { "generic.max_health": attribute } };
    const health = byKey(adapter.captureSnapshot({ includePlayerStatus: true })).get("self.max_health");
    assert.equal(health?.status, expected === null ? "unknown" : "observed", label);
    assert.deepEqual(health?.value, expected === null ? undefined : { type: "number", value: expected }, label);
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
    ...[
      { y: 47, blockName: "deepslate", drop: "drop=5->deepslate" },
      { y: 49, blockName: "water", drop: "drop=3->water" },
      { y: 36, blockName: "deepslate", drop: "drop=16->deepslate" },
      { y: 35, blockName: "diamond_ore", drop: "drop>16(open)" },
      { y: 49, blockName: null, drop: "drop>=3(unknown)" },
    ].map(({ y: endY, blockName, drop }) => ({
      label: `confined ledge reports ${drop}`,
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && z === 1 && y <= 54) {
          if (y === endY && blockName === null) return null;
          return { name: y > endY ? "cave_air" : y === endY ? blockName : "diamond_ore", position: { x, y, z } };
        }
        const name = x === 0 && z === 0 && y >= 53 ? "air"
          : x === 0 && z === 0 && y === 52 ? "cobblestone" : "diorite";
        return { name, position: { x, y, z } };
      },
      expectDown: "down(0,52,0):cobblestone",
      expectOpenFloor: `open_floor=[S(0,52,1):cave_air(${drop})]`,
    })),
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


test("self.status_summary reports the horizontal body footprint across negative cell boundaries", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  for (const [label, x, y, z, expected] of [
    ["center", -153.5, 63, -47.5, undefined],
    ["exact boundary contact", -153.7, 63, -47.3, undefined],
    ["west overhang", -153.704, 63, -47.64, "body_cells=[(-155,63,-48),(-154,63,-48)]"],
    ["corner overhang", -172.90, 64, -47.01, "body_cells=[(-174,64,-48),(-174,64,-47),(-173,64,-48),(-173,64,-47)]"],
  ] as const) {
    Object.assign(transport.bots[0], { entity: { position: { x, y, z } } });
    const value = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
    assert.ok(value?.type === "string", label);
    assert.equal(value.value.match(/body_cells=\[[^\]]*\]/)?.[0], expected, label);
  }
  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("snapshot emits Overworld light= in self.status_summary without separate numeric light observations or light_around", async () => {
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
    time: { timeOfDay: 18_000 },
    blockAt: (pos: { x: number; y: number; z: number }) => ({
      name: Math.floor(pos.y) < 40 ? "grass_block" : "air",
      type: Math.floor(pos.y) < 40 ? 2 : 0,
      light: 12,
      skyLight: 15,
      position: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
    }),
  });
  const snapshot = adapter.captureSnapshot();
  const map = byKey(snapshot);
  const summary = map.get("self.status_summary")?.value;
  const text = summary?.type === "string" ? summary.value : "";
  assert.equal(map.get("self.block_light"), undefined);
  assert.equal(map.get("self.sky_light"), undefined);
  assert.equal(map.get("self.light_level"), undefined);
  assert.ok(text.includes("light=12/15 (block=12, sky=15, night)"), text);
  assert.equal(text.includes("light_around="), false, text);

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

test("findObservedBlocks stops checking sight at the nearest visible tie", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  await start(adapter, transport);
  const bot = transport.bots[0];
  t.after(() => {
    const closing = adapter.shutdown();
    bot.emit("end", "client");
    return closing;
  });
  const center = { x: 0, y: 65, z: 0 };
  for (const eyeZ of [0.5, -45.5]) {
    let paintingReads = 0;
    let readFarFace = false;
    Object.assign(bot, {
      entity: { position: { x: 0.5, y: 64, z: eyeZ }, eyeHeight: 1.62 },
      blockAt: ({ x, y, z }: typeof center, extraInfos = true) => {
        if (extraInfos) paintingReads++;
        if (x === 0 && y === 65 && z === 17) readFarFace = true;
        const ore = y === 65 && ((Math.abs(x) === 1 && z === 0) || (x === 0 && z === 16));
        return block(ore ? "iron_ore" : "air", x, y, z);
      },
    });
    assert.deepEqual(adapter.findObservedBlocks({ block: "iron_ore", center, maxRadius: 16, maxResults: 1 }),
      [{ x: -1, y: 65, z: 0 }]);
    assert.equal(readFarFace, false, "the far candidate's outer face is outside the scan sphere");
    assert.equal(paintingReads, 0);
  }
  Object.assign(bot, {
    entity: { position: { x: 4.5, y: 64, z: 0.5 }, eyeHeight: 1.62 },
    blockAt: ({ x, y, z }: typeof center) => {
      const ore = (x === 0 || x === 2) && y === 65 && z === 0;
      const shell = Math.abs(x) + Math.abs(y - 65) + Math.abs(z) === 1;
      return block(ore ? "iron_ore" : shell ? "stone" : "air", x, y, z);
    },
  });
  assert.deepEqual(adapter.findObservedBlocks({ block: "iron_ore", center, maxRadius: 3, maxResults: 1 }),
    [{ x: 2, y: 65, z: 0 }], "the nearer, buried ore does not consume the result limit");
  Object.assign(bot, {
    entity: { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 },
    blockAt: ({ x, y, z }: typeof center) => block("stone", x, y, z),
  });
  assert.deepEqual(adapter.findObservedBlocks({ block: "stone", center, maxRadius: 1, maxResults: 2 }), [center]);
});

test("nearby_blocks reports visible fluid sources even with closer flowing cells", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const bot = transport.bots[0];
  bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 };
  t.after(() => {
    const closing = adapter.shutdown();
    bot.emit("end", "client");
    return closing;
  });

  const plants = new Map([
    ["-1,-1", "wheat"], ["0,-1", "carrots"], ["1,-1", "potatoes"], ["-1,0", "beetroots"],
    ["1,0", "sugar_cane"], ["-1,1", "fern"], ["0,1", "grass"], ["1,1", "tall_grass"],
  ]);
  for (const fluid of ["water", "lava"]) {
    for (const scene of [
      { label: "nearest of two visible sources", sources: [3, 5], terrain: "air", visibleSource: true },
      { label: "flowing only", sources: [], terrain: "air", visibleSource: false },
      { label: "source behind stone", sources: [3], terrain: "wall", visibleSource: false },
      { label: "eye inside stone", sources: [3], terrain: "blocked eye", visibleSource: false },
      { label: "source in a crowded eight-entry summary", sources: [3], terrain: "plants", visibleSource: true },
      ...(fluid === "water"
        ? [{ label: "only water cells are loaded", sources: [3], terrain: "water", visibleSource: true }]
        : []),
    ]) {
      await t.test(`${fluid}: ${scene.label}`, () => {
        Object.assign(bot, {
          blockAt: ({ x, y, z }: { x: number; y: number; z: number }) => {
            if (scene.terrain === "water") {
              if (x !== 0 || y !== 65 || z < 0 || z > 4) return null;
              return { ...block(fluid, x, y, z), metadata: z === 3 ? 0 : 7 };
            }
            if (scene.terrain === "wall" && z === 2) return block("stone", x, y, z);
            if (scene.terrain === "blocked eye" && x === 0 && y === 65 && z === 0) return block("stone", x, y, z);
            if (x === 0 && y === 64 && scene.sources.includes(z)) {
              return { ...block(fluid, x, y, z), getProperties: () => ({ level: "0" }) };
            }
            // Ten flowing cells are closer than the source at (0,64,3).
            if ((x === 0 && y === 64 && z === -1) ||
                (Math.abs(x) <= 1 && Math.abs(y - 64) <= 1 && z === -2)) {
              return { ...block(fluid, x, y, z), getProperties: () => ({ level: 7 }) };
            }
            const plant = scene.terrain === "plants" && y === 65 ? plants.get(`${x},${z}`) : undefined;
            return block(plant ?? "air", x, y, z);
          },
        });
        const snapshot = adapter.captureSnapshot({ includeNotableBlockObservations: true });
        const summary = byKey(snapshot).get("self.status_summary")?.value;
        assert.ok(summary?.type === "string");
        const nearby = /nearby_blocks=\[([^\]]*)\]/.exec(summary.value)?.[1] ?? "";
        const submerged = scene.terrain === "water";
        const expected = scene.terrain === "blocked eye" ? [] :
          [[`${fluid}(flowing,level=7)`, submerged ? "0,65,0" : "0,64,-1"]];
        if (scene.visibleSource) expected.push([`${fluid}(source)`, submerged ? "0,65,3" : "0,64,3"]);
        if (scene.terrain === "plants") assert.equal(nearby.match(/@\(/g)?.length, 8);
        assert.deepEqual(nearby.match(/(?:water|lava)\([^)]+\)@\([^)]+\)/g)?.sort() ?? [],
          expected.map(([label, pos]) => `${label}@(${pos})`).sort());
        const notables = snapshot.observations.filter((obs) => obs.key.startsWith("world.notable_block.") &&
          (scene.terrain !== "plants" || (obs.value?.type === "string" && obs.value.value === fluid)));
        assert.deepEqual(notables.map((obs) => obs.key).sort(),
          expected.map(([, pos]) => `world.notable_block.${pos}`).sort());
        for (const obs of notables) assert.deepEqual(obs.value, { type: "string", value: fluid });
      });
    }
  }
});

test("fluid sight uses the slab state at the only exposed face and includes an enclosed eye cell", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport);
  await start(adapter, transport);
  const bot = transport.bots[0];
  bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 };
  t.after(() => {
    const closing = adapter.shutdown();
    bot.emit("end", "client");
    return closing;
  });
  for (const [aperture, sourceZ, visible] of [
    ["bottom", 2, true], ["double", 2, false], ["unloaded", 2, false], ["stone", 0, true],
  ] as const) {
    let sourcePaintingReads = 0;
    Object.assign(bot, {
      blockAt: ({ x, y, z }: { x: number; y: number; z: number }, extraInfos = true) => {
        if (x === 0 && y === 65) {
          if (z === sourceZ) {
            if (extraInfos) sourcePaintingReads++;
            return { ...block("water", x, y, z), metadata: 0 };
          }
          if (z === 0) return block("air", x, y, z);
          if (z === 1 && aperture !== "stone") {
            return aperture === "unloaded" ? null :
              { ...block("oak_slab", x, y, z), getProperties: () => ({ type: aperture }) };
          }
        }
        return block("stone", x, y, z);
      },
    });
    const snapshot = adapter.captureSnapshot({ includeNotableBlockObservations: true });
    assert.equal(byKey(snapshot).has(`world.notable_block.0,65,${sourceZ}`), visible, aperture);
    if (sourceZ === 2) assert.equal(sourcePaintingReads, 0, aperture);
  }
});

test("nearby_blocks and notable observations report the nearest visible bed half and respawn anchors", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const bot = transport.bots[0];
  bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 };
  t.after(() => {
    const closing = adapter.shutdown();
    bot.emit("end", "client");
    return closing;
  });

  const cells = new Map<string, ReturnType<typeof block> & { getProperties?: () => unknown }>([
    ["-3,64,0", { ...block("white_bed", -3, 64, 0), getProperties: () => ({ part: "foot", facing: "north" }) }],
    ["-3,64,-1", { ...block("white_bed", -3, 64, -1), getProperties: () => ({ part: "head", facing: "north" }) }],
    ["0,64,4", { ...block("red_bed", 0, 64, 4), getProperties: () => ({ part: "foot", facing: "south" }) }],
    ["0,64,5", { ...block("red_bed", 0, 64, 5), getProperties: () => ({ part: "head", facing: "south" }) }],
    ["2,64,0", block("respawn_anchor", 2, 64, 0)],
  ]);
  for (const [label, wall, expected] of [
    ["both beds visible", false, [["respawn_anchor", "2,64,0"], ["white_bed", "-3,64,0"], ["red_bed", "0,64,4"]]],
    ["red bed occluded", true, [["respawn_anchor", "2,64,0"], ["white_bed", "-3,64,0"]]],
  ] as const) {
    await t.test(label, () => {
      Object.assign(bot, {
        blockAt: ({ x, y, z }: { x: number; y: number; z: number }) => {
          if (wall && z === 2 && Math.abs(x) <= 1 && y >= 64 && y <= 66) return block("stone", x, y, z);
          return cells.get(`${x},${y},${z}`) ?? block("air", x, y, z);
        },
      });
      const snapshot = adapter.captureSnapshot({ includeNotableBlockObservations: true });
      const summary = byKey(snapshot).get("self.status_summary")?.value;
      assert.ok(summary?.type === "string");
      const nearby = /nearby_blocks=\[([^\]]*)\]/.exec(summary.value)?.[1] ?? "";
      assert.deepEqual(nearby.match(/(?:\w+_bed|respawn_anchor)@\([^)]+\)/g) ?? [],
        expected.map(([name, position]) => `${name}@(${position})`));
      const notables = snapshot.observations.filter((obs) => obs.key.startsWith("world.notable_block."));
      assert.deepEqual(notables.map(({ key, value }) => [key, value]),
        expected.map(([name, position]) => [`world.notable_block.${position}`, { type: "string", value: name }]));
    });
  }
});

test("nearby_blocks reports visible mineshaft blocks below a ledge and hides ore behind stone", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  Object.assign(transport.bots[0], {
    entity: {
      id: 1,
      position: { x: 0.5, y: 53, z: 0.5 },
      eyeHeight: 1.62,
    },
    blockAt: ({ x, y, z }: { x: number; y: number; z: number }) => {
      const name = y === 48 && z === 0 && x === 7 ? "rail"
        : y === 48 && z === 0 && x === 3 ? "cobweb"
        : y === 48 && z === 5 && x === 0 ? "diamond_ore"
        : z === 3 || (x === 0 && y === 52 && z === 0) ? "stone" : "air";
      return { name, position: { x, y, z } };
    },
  });
  const summary = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(summary?.type, "string");
  assert.match(summary.value, /nearby_blocks=\[[^\]]*rail@\(7,48,0\)/);
  assert.match(summary.value, /nearby_blocks=\[[^\]]*cobweb@\(3,48,0\)/);
  assert.doesNotMatch(summary.value, /diamond_ore/);
  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("light snapshot bounds bot.blockAt calls via shared flat block cache", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);

  let blockAtCalls = 0;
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
    blockAt: (pos: { x: number; y: number; z: number }) => {
      blockAtCalls += 1;
      const y = Math.floor(pos.y);
      return {
        name: y < 40 ? "stone" : "air",
        type: y < 40 ? 1 : 0,
        position: { x: Math.floor(pos.x), y, z: Math.floor(pos.z) },
      };
    },
  });

  const first = adapter.captureSnapshot({ includeNotableBlocks: false });
  assert.ok(first.observations.length > 0);
  assert.ok(
    blockAtCalls <= 100,
    `expected light snapshot blockAt calls <= 100, got ${blockAtCalls}`
  );

  blockAtCalls = 0;
  adapter.captureSnapshot({ includeNotableBlocks: false });
  assert.ok(
    blockAtCalls <= 100,
    `expected second light snapshot blockAt calls <= 100, got ${blockAtCalls}`
  );

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("self.status_summary reports compact adjacent step-up, low ceiling, drop depth, and overhead stone without needing 2 walls", async (t) => {
  const cases = [
    {
      label: "1-block step-up, low ceiling, >=2 drop, and overhead stone are reported",
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && y === 55 && z === 0) return { name: "stone", type: 1, position: { x, y, z } };
        if (x === 0 && y === 53 && z === -1) return { name: "cobblestone", type: 4, position: { x, y, z } };
        if (x === 1 && y === 54 && z === 0) return { name: "stone", type: 1, position: { x, y, z } };
        if (x === 0 && (y === 52 || y === 51) && z === 1) return { name: "air", type: 0, position: { x, y, z } };
        return y <= 52 ? { name: "grass_block", type: 2, position: { x, y, z } } : { name: "air", type: 0, position: { x, y, z } };
      },
      expectIncludes: [
        "N(0,53,-1):step_up(cobblestone)",
        "E(1,54,0):low_ceiling(stone)",
        "S(0,52,1):drop=2->grass_block",
        "up(0,55,0):stone",
      ],
      expectExcludes: ["feet_around=", "W("],
    },
    {
      label: "completely flat open surface emits neither adjacent= nor up(",
      blockAt: (x: number, y: number, z: number) =>
        y <= 52 ? { name: "grass_block", type: 2, position: { x, y, z } } : { name: "air", type: 0, position: { x, y, z } },
      expectIncludes: [],
      expectExcludes: ["adjacent=", "up("],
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
      const summary = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
      const text = summary?.type === "string" ? summary.value : "";
      for (const expected of item.expectIncludes) {
        assert.equal(text.includes(expected), true, `expected ${expected} in ${text}`);
      }
      for (const excluded of item.expectExcludes) {
        assert.equal(text.includes(excluded), false, `did not expect ${excluded} in ${text}`);
      }
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("cursor block emits companion view.target_block_state when block exposes properties", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  Object.assign(transport.bots[0], {
    entity: {
      id: 1,
      position: { x: -1201.5, y: 43, z: 395.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0.5,
      pitch: -0.2,
      height: 1.8,
      onGround: true,
      eyeHeight: 1.62,
    },
    world: { raycast: () => null },
    blockAtCursor: () => ({
      name: "water",
      position: { x: -1203, y: 43, z: 395 },
      getProperties: () => ({ level: 0 }),
    }),
    entityAtCursor: () => null,
  });
  const obs = byKey(adapter.captureSnapshot());
  assert.deepEqual(obs.get("view.target_block")?.value, {
    type: "json",
    schemaId: "minecraft.block_hit.v1",
    value: { name: "water", position: { x: -1203, y: 43, z: 395 } },
  });
  assert.deepEqual(obs.get("view.target_block_state")?.value, {
    type: "json",
    schemaId: "minecraft.block_state.v1",
    value: { name: "water", properties: { level: "0" } },
  });
  assert.equal(obs.get("view.target_block_state")?.origin, "current_view");
  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("self.status_summary reports live oxygen on dry land as well as in water, and omits it when unknown", async (t) => {
  const cases = [
    {
      label: "dry land full oxygen (air_supply=300)",
      isInWater: false,
      metadata: [0, 300],
      oxygenLevel: 20,
      expectIncludes: ["oxygen=20/20", "on_ground"],
      expectExcludes: ["in_water"],
    },
    {
      label: "dry land recovering oxygen (air_supply=120)",
      isInWater: false,
      metadata: [0, 120],
      oxygenLevel: 8,
      expectIncludes: ["oxygen=8/20", "on_ground"],
      expectExcludes: ["in_water"],
    },
    {
      label: "in water low oxygen (air_supply=45)",
      isInWater: true,
      metadata: [0, 45],
      oxygenLevel: 3,
      expectIncludes: ["in_water (oxygen 3/20)"],
      expectExcludes: ["oxygen="],
    },
    {
      label: "dry land unknown oxygen omits oxygen field",
      isInWater: false,
      metadata: undefined,
      oxygenLevel: undefined,
      expectIncludes: ["on_ground"],
      expectExcludes: ["oxygen=", "in_water"],
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      Object.assign(transport.bots[0], {
        oxygenLevel: tc.oxygenLevel,
        entity: {
          id: 1,
          position: { x: -1175.5, y: 30, z: 422.5 },
          velocity: { x: 0, y: 0, z: 0 },
          yaw: 0,
          pitch: 0,
          onGround: true,
          isInWater: tc.isInWater,
          eyeHeight: 1.62,
          ...(tc.metadata === undefined ? {} : { metadata: [...tc.metadata] }),
        },
      });
      const summary = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
      const text = summary?.type === "string" ? summary.value : "";
      for (const expected of tc.expectIncludes) {
        assert.equal(text.includes(expected), true, `${tc.label}: expected ${expected} in ${text}`);
      }
      for (const excluded of tc.expectExcludes) {
        assert.equal(text.includes(excluded), false, `${tc.label}: did not expect ${excluded} in ${text}`);
      }
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("self.status_summary annotates fluid source/flowing/falling level and reports head_block in water", async (t) => {
  for (const tc of [
    {
      label: "1-deep flowing water on stair with source neighbor and air head_block",
      blocks: new Map<string, { name: string; props?: Record<string, string | number> }>([
        ["-1176,30,422", { name: "water", props: { level: "2" } }],
        ["-1176,31,422", { name: "air" }],
        ["-1175,30,422", { name: "water", props: { level: "0" } }],
        ["-1176,29,422", { name: "stone" }],
      ]),
      expectIncludes: [
        "feet_block=water(flowing,level=2)",
        "head_block=air",
        "E(-1175,30,422):water(source)",
      ],
    },
    {
      label: "2-deep submerged water with falling feet_block and source head_block",
      blocks: new Map<string, { name: string; props?: Record<string, string | number> }>([
        ["-1176,30,422", { name: "water", props: { level: 8 } }],
        ["-1176,31,422", { name: "water", props: { level: 0 } }],
        ["-1176,29,422", { name: "stone" }],
      ]),
      expectIncludes: [
        "feet_block=water(falling,level=8)",
        "head_block=water(source)",
      ],
    },
  ]) {
    await t.test(tc.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      Object.assign(transport.bots[0], {
        oxygenLevel: 18,
        blockAt: (pos: { x: number; y: number; z: number }) => {
          const hit = tc.blocks.get(`${pos.x},${pos.y},${pos.z}`);
          if (hit === undefined) return { name: "air", boundingBox: "empty" };
          return {
            name: hit.name,
            boundingBox: hit.name === "stone" ? "block" : "empty",
            ...(hit.props === undefined ? {} : { getProperties: () => ({ ...hit.props }) }),
          };
        },
        entity: {
          id: 1,
          position: { x: -1175.5, y: 30, z: 422.5 },
          velocity: { x: 0, y: 0, z: 0 },
          yaw: 0,
          pitch: 0,
          onGround: true,
          isInWater: true,
          eyeHeight: 1.62,
          metadata: [0, 270],
        },
      });
      const summary = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
      const text = summary?.type === "string" ? summary.value : "";
      for (const expected of tc.expectIncludes) {
        assert.equal(text.includes(expected), true, `${tc.label}: expected ${expected} in ${text}`);
      }
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("snapshot projects observed daylight phase with coarse 100-tick bucket and weather without fabricated values", async (t) => {
  for (const tc of [
    {
      label: "overworld day with rain floors to 100-tick bucket",
      time: { timeOfDay: 6087, day: 3, isDay: true, doDaylightCycle: true },
      isRaining: true,
      thunderState: 0,
      expectInSummary: ["time=day(~6000/24000)", "weather=rain"],
      expectAbsentInSummary: ["6087", "day3"],
      expectDaylightObs: "day",
      expectWeatherObs: "rain",
    },
    {
      label: "overworld dusk",
      time: { timeOfDay: 12500, day: 3, isDay: false },
      isRaining: false,
      thunderState: 0,
      expectInSummary: ["time=dusk(~12500/24000)"],
      expectAbsentInSummary: ["weather="],
      expectDaylightObs: "dusk",
      expectWeatherObs: "clear",
    },
    {
      label: "overworld night with thunder",
      time: { timeOfDay: 18000, day: 4, isDay: false },
      isRaining: true,
      thunderState: 1,
      expectInSummary: ["time=night(~18000/24000)", "weather=thunder"],
      expectAbsentInSummary: ["day4"],
      expectDaylightObs: "night",
      expectWeatherObs: "thunder",
    },
    {
      label: "overworld dawn clear floors to 100-tick bucket",
      time: { timeOfDay: 23499, day: 5, isDay: true },
      isRaining: false,
      thunderState: 0,
      expectInSummary: ["time=dawn(~23400/24000)"],
      expectAbsentInSummary: ["weather=", "23499"],
      expectDaylightObs: "dawn",
      expectWeatherObs: "clear",
    },
    {
      label: "isDay fallback when timeOfDay is absent omits tick",
      time: { isDay: false },
      isRaining: undefined,
      thunderState: undefined,
      expectInSummary: ["time=night"],
      expectAbsentInSummary: ["weather=", "/24000"],
      expectDaylightObs: "night",
      expectWeatherObs: undefined,
    },
    {
      label: "missing bot.time omits daylight observations",
      time: undefined,
      isRaining: undefined,
      thunderState: undefined,
      expectInSummary: [],
      expectAbsentInSummary: ["time=", "weather="],
      expectDaylightObs: undefined,
      expectWeatherObs: undefined,
    },
  ]) {
    await t.test(tc.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      Object.assign(transport.bots[0], {
        time: tc.time,
        isRaining: tc.isRaining,
        thunderState: tc.thunderState,
      });
      const map = byKey(adapter.captureSnapshot());
      const summary = map.get("self.status_summary")?.value;
      const text = summary?.type === "string" ? summary.value : "";
      for (const expected of tc.expectInSummary) {
        assert.equal(text.includes(expected), true, `${tc.label}: expected ${expected} in ${text}`);
      }
      for (const absent of tc.expectAbsentInSummary) {
        assert.equal(text.includes(absent), false, `${tc.label}: unexpected ${absent} in ${text}`);
      }
      const daylightObs = map.get("environment.daylight")?.value;
      if (tc.expectDaylightObs === undefined) {
        assert.equal(daylightObs, undefined, tc.label);
      } else {
        assert.equal(daylightObs?.type === "enum" ? daylightObs.value : undefined, tc.expectDaylightObs, tc.label);
      }
      const weatherObs = map.get("environment.weather")?.value;
      if (tc.expectWeatherObs === undefined) {
        assert.equal(weatherObs, undefined, tc.label);
      } else {
        assert.equal(weatherObs?.type === "enum" ? weatherObs.value : undefined, tc.expectWeatherObs, tc.label);
      }
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("self.status_summary resolves feet cell above farmland (0.9375) and soul_sand (0.875) while keeping bottom slabs inside their cell", async (t) => {
  for (const tc of [
    {
      label: "farmland at y=71.9375 reports cell=(-96,72,-61) without feet_block=farmland",
      position: { x: -95.33, y: 71.9375, z: -60.25 },
      blockAt: (x: number, y: number, z: number) =>
        x === -96 && y === 71 && z === -61 ? "farmland" : "air",
      expectCell: "cell=(-96,72,-61)",
      expectFeetBlockFarmland: false,
    },
    {
      label: "soul_sand at y=71.875 reports cell=(0,72,0)",
      position: { x: 0.5, y: 71.875, z: 0.5 },
      blockAt: (x: number, y: number, z: number) =>
        x === 0 && y === 71 && z === 0 ? "soul_sand" : "air",
      expectCell: "cell=(0,72,0)",
      expectFeetBlockFarmland: false,
    },
    {
      label: "bottom slab at y=71.5 keeps cell=(0,71,0)",
      position: { x: 0.5, y: 71.5, z: 0.5 },
      blockAt: (x: number, y: number, z: number) =>
        x === 0 && y === 71 && z === 0 ? "stone_slab" : "air",
      expectCell: "cell=(0,71,0)",
      expectFeetBlockFarmland: false,
    },
  ]) {
    await t.test(tc.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      Object.assign(transport.bots[0], {
        entity: {
          id: 1,
          position: tc.position,
          velocity: { x: 0, y: 0, z: 0 },
          yaw: 0,
          pitch: 0,
          onGround: true,
          height: 1.8,
          eyeHeight: 1.62,
        },
        blockAt: (pos: { x: number; y: number; z: number }) => {
          const x = Math.floor(pos.x);
          const y = Math.floor(pos.y);
          const z = Math.floor(pos.z);
          const name = tc.blockAt(x, y, z);
          return { name, type: name === "air" ? 0 : 1, position: { x, y, z } };
        },
      });
      const map = byKey(adapter.captureSnapshot());
      const summary = map.get("self.status_summary")?.value;
      const text = summary?.type === "string" ? summary.value : "";
      assert.equal(text.includes(tc.expectCell), true, `${tc.label}: ${text}`);
      assert.equal(text.includes("feet_block=farmland"), tc.expectFeetBlockFarmland, `${tc.label}: ${text}`);
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("default snapshot includes unoccluded aerial ghasts up to 64 blocks while respecting occlusion and non-ghast bounds", async (t) => {
  for (const tc of [
    {
      label: "unoccluded ghast at 52 blocks overhead is included",
      entity: { id: 81, name: "ghast", type: "hostile", position: { x: 40.5, y: 96, z: 0.5 }, height: 4 },
      occluded: false,
      expectPresent: true,
    },
    {
      label: "occluded ghast at 52 blocks behind solid ceiling is excluded",
      entity: { id: 82, name: "ghast", type: "hostile", position: { x: 40.5, y: 96, z: 0.5 }, height: 4 },
      occluded: true,
      expectPresent: false,
    },
    {
      label: "ghast beyond 64 blocks (68 blocks) is excluded",
      entity: { id: 83, name: "ghast", type: "hostile", position: { x: 68.5, y: 64, z: 0.5 }, height: 4 },
      occluded: false,
      expectPresent: false,
    },
    {
      label: "non-ghast hostile at 52 blocks stays bounded to default 16-block radius",
      entity: { id: 84, name: "zombie", type: "hostile", position: { x: 52.5, y: 64, z: 0.5 }, height: 1.95 },
      occluded: false,
      expectPresent: false,
    },
  ]) {
    await t.test(tc.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      Object.assign(transport.bots[0], {
        entity: {
          id: 1,
          position: { x: 0.5, y: 64, z: 0.5 },
          velocity: { x: 0, y: 0, z: 0 },
          yaw: 0,
          pitch: 0,
          onGround: true,
          height: 1.8,
          eyeHeight: 1.62,
        },
        entities: { [tc.entity.id]: tc.entity },
        blockAt: (pos: { x: number; y: number; z: number }) => {
          const x = Math.floor(pos.x);
          const y = Math.floor(pos.y);
          const z = Math.floor(pos.z);
          if (tc.occluded && y === 67) return { name: "cobblestone", type: 1, position: { x, y, z } };
          return { name: "air", type: 0, position: { x, y, z } };
        },
      });
      const map = byKey(adapter.captureSnapshot());
      assert.equal(map.has(`entity.${tc.entity.id}.name`), tc.expectPresent, tc.label);
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("default snapshot sees long-range End crystals and the Ender Dragon without widening ground range", async (t) => {
  for (const tc of [
    {
      label: "unoccluded end crystal at 80 blocks overhead is included",
      entity: { id: 91, name: "end_crystal", type: "other", kind: "Immobile", position: { x: 80.5, y: 103, z: 0.5 } },
      occluded: false,
      expectPresent: true,
    },
    {
      label: "unoccluded ender dragon at 85 blocks is included",
      entity: { id: 92, name: "ender_dragon", type: "mob", kind: "Mobs", position: { x: 85.5, y: 64, z: 0.5 } },
      occluded: false,
      expectPresent: true,
    },
    {
      label: "end crystal beyond 96 blocks (100 blocks) is excluded",
      entity: { id: 93, name: "end_crystal", type: "other", kind: "Immobile", position: { x: 100.5, y: 103, z: 0.5 } },
      occluded: false,
      expectPresent: false,
    },
    {
      label: "ender dragon beyond 96 blocks (100 blocks) is excluded",
      entity: { id: 94, name: "ender_dragon", type: "mob", kind: "Mobs", position: { x: 100.5, y: 64, z: 0.5 } },
      occluded: false,
      expectPresent: false,
    },
    {
      label: "end crystal at 80 blocks behind solid terrain is excluded",
      entity: { id: 95, name: "end_crystal", type: "other", kind: "Immobile", position: { x: 80.5, y: 103, z: 0.5 } },
      occluded: true,
      expectPresent: false,
    },
    {
      label: "ghast at 68 blocks stays excluded by the 64-block ghast bound",
      entity: { id: 96, name: "ghast", type: "hostile", kind: "Hostile mobs", position: { x: 68.5, y: 64, z: 0.5 }, height: 4 },
      occluded: false,
      expectPresent: false,
    },
  ] as const) {
    await t.test(tc.label, async () => {
      const transport = createTransport();
      const adapter = createAdapter(transport, { now: () => NOW });
      await start(adapter, transport);
      Object.assign(transport.bots[0], {
        entity: {
          id: 1,
          position: { x: 0.5, y: 64, z: 0.5 },
          velocity: { x: 0, y: 0, z: 0 },
          yaw: 0,
          pitch: 0,
          onGround: true,
          height: 1.8,
          eyeHeight: 1.62,
        },
        entities: { [tc.entity.id]: tc.entity },
        blockAt: (pos: { x: number; y: number; z: number }) => {
          const x = Math.floor(pos.x);
          if (tc.occluded && x === 40) return { name: "stone", type: 1, position: { x, y: pos.y, z: pos.z } };
          return { name: "air", type: 0, position: { x, y: pos.y, z: pos.z } };
        },
      });
      const map = byKey(adapter.captureSnapshot());
      assert.equal(map.has(`entity.${tc.entity.id}.name`), tc.expectPresent, tc.label);
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("nearby and observed entities are capped at sixteen in threat-then-distance order", async () => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const zombieA = { id: 200, name: "zombie", type: "hostile", position: { x: 4.5, y: 64, z: 0.5 }, height: 1.95 };
  const zombieB = { id: 201, name: "zombie", type: "hostile", position: { x: 6.5, y: 64, z: 0.5 }, height: 1.95 };
  const dragon = { id: 400, name: "ender_dragon", type: "mob", position: { x: 75.5, y: 64, z: 0.5 } };
  const crystals = [60.5, 66.5, 72.5, 78.5, 85.5].map((x, index) => ({
    id: 300 + index, name: "end_crystal", type: "other", kind: "Immobile",
    position: { x, y: 100, z: 0.5 },
  }));
  const endermen = Array.from({ length: 20 }, (_, index) => ({
    id: 1_000 + index, name: "enderman", type: "hostile",
    position: { x: 15.5 + index, y: 64, z: 0.5 }, height: 2.9,
  }));
  const drops = Array.from({ length: 10 }, (_, index) => ({
    id: 2_000 + index, name: "item", type: "object",
    position: { x: 3.5, y: 64, z: 0.5 + index * 0.1 },
    getDroppedItem: () => ({ name: "ender_pearl", count: 1 }),
  }));
  Object.assign(transport.bots[0], {
    entity: {
      id: 1,
      position: { x: 0.5, y: 64, z: 0.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      onGround: true,
      height: 1.8,
      eyeHeight: 1.62,
    },
    entities: Object.fromEntries(
      [zombieA, zombieB, dragon, ...crystals, ...endermen, ...drops].map((entity) => [entity.id, entity])
    ),
  });
  const observed = byKey(adapter.captureSnapshot({ radius: 64, includeNotableBlocks: false }));
  const nearby = observed.get("nearby.summary")?.value;
  assert.ok(nearby?.type === "string");
  const entries = nearby.value.split("; ");
  assert.equal(entries.length, 16, "the nearby summary stays capped at sixteen");
  assert.deepEqual(entries.map((entry) => entry.match(/id=(\d+)/)?.[1]), [
    "200", "201",
    "300", "400", "301", "302", "303", "304",
    "1000", "1001", "1002", "1003", "1004", "1005", "1006", "1007",
  ]);
  assert.doesNotMatch(nearby.value, /item:/, "dropped items are crowded out by threats and closer mobs");
  assert.doesNotMatch(nearby.value, /id=10(?:08|09|1[0-9])/, "only the eight nearest Endermen fill the cap");
  const entityNames = [...observed.keys()].filter((key) => /^entity\.\d+\.name$/.test(key));
  assert.equal(entityNames.length, 24, "the per-entity observation budget keeps its own cap");
  assert.ok(entityNames.includes("entity.400.name"), "the dragon receives per-entity facts");
  assert.ok(entityNames.includes("entity.300.name"), "the End crystals receive per-entity facts");
  assert.equal(entityNames.filter((key) => /^entity\.10\d\d\.name$/.test(key)).length, 16);
  assert.equal(entityNames.some((key) => /^entity\.20\d\d\.name$/.test(key)), false, "dropped items get no per-entity facts");

  const closing = adapter.shutdown();
  transport.bots[0].emit("end", "client");
  await closing;
});

test("notable block scan indexes visible stations, shulker boxes, and discrete resources beyond 12 crowded types while excluding occluded stations", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const bot = transport.bots[0];
  bot.entity = { position: { x: 0.5, y: 64, z: 0.5 }, eyeHeight: 1.62 };
  const { memory, dispose } = await createSpatialHarness();
  t.after(async () => {
    await dispose();
    const closing = adapter.shutdown();
    bot.emit("end", "client");
    await closing;
  });
  await memory.initialize();

  // Place 14 visible notable block types within 8m plus 1 stone-occluded damaged_anvil behind z=3 wall.
  const visibleFixtures: ReadonlyArray<readonly [string, number, number, number]> = [
    ["short_grass", 1, 64, 0],
    ["tall_grass", -1, 64, 0],
    ["lantern", 0, 66, 1],
    ["chain", 0, 67, 1],
    ["crafting_table", 2, 64, -1],
    ["furnace", 2, 64, 1],
    ["chest", -2, 64, -1],
    ["barrel", -2, 64, 1],
    ["bookshelf", 3, 64, -2],
    ["chiseled_bookshelf", 3, 65, -2],
    ["enchanting_table", 4, 64, -1],
    ["brewing_stand", 4, 64, 1],
    ["red_shulker_box", -4, 64, 0],
    ["chipped_anvil", 5, 64, 0],
    ["bee_nest", -5, 65, 0],
    ["end_portal_frame", 6, 64, 0],
  ];
  const cells = new Map<string, ReturnType<typeof block>>(
    visibleFixtures.map(([name, x, y, z]) => [`${x},${y},${z}`, block(name, x, y, z)])
  );
  // Occluded station behind opaque stone wall at z=3 (y=64..66)
  cells.set("0,64,5", block("damaged_anvil", 0, 64, 5));

  Object.assign(bot, {
    blockAt: ({ x, y, z }: { x: number; y: number; z: number }) => {
      if (z === 3 && Math.abs(x) <= 1 && y >= 64 && y <= 66) return block("stone", x, y, z);
      return cells.get(`${x},${y},${z}`) ?? block("air", x, y, z);
    },
  });

  const snapshot = adapter.captureSnapshot({ includeNotableBlockObservations: true });
  const summary = byKey(snapshot).get("self.status_summary")?.value;
  assert.ok(summary?.type === "string");
  const nearby = /nearby_blocks=\[([^\]]*)\]/.exec(summary.value)?.[1] ?? "";
  assert.equal(nearby.match(/@\(/g)?.length, 8, "nearby_blocks text summary stays capped at 8");
  assert.doesNotMatch(nearby, /damaged_anvil/);

  const notableNames = snapshot.observations
    .filter((obs) => obs.key.startsWith("world.notable_block."))
    .map((obs) => (obs.value?.type === "string" ? obs.value.value : ""));
  for (const expectedName of [
    "chipped_anvil",
    "enchanting_table",
    "brewing_stand",
    "red_shulker_box",
    "bookshelf",
    "chiseled_bookshelf",
    "bee_nest",
    "end_portal_frame",
  ]) {
    assert.ok(notableNames.includes(expectedName), `expected ${expectedName} in ${notableNames.join(",")}`);
  }
  assert.ok(!notableNames.includes("damaged_anvil"), "wall-occluded damaged_anvil must not be emitted");

  // Verify spatial memory indexes the visually observed stations, shulker box, and discrete resources.
  const ingested = await memory.ingestSnapshot(snapshotOf(snapshot.observations));
  assert.ok(ingested.accepted >= 16);
  const scope = memory.createScope("overworld");
  const ctx = { scope: { type: "agent" as const, agentId: "test" }, spatialScope: scope };
  const stations = await memory.searchAnchors({ scope, category: "station", limit: 16 }, ctx);
  const stationLabels = stations.anchors.map((a) => a.label);
  for (const label of ["chipped_anvil", "enchanting_table", "brewing_stand", "end_portal_frame"]) {
    assert.ok(stationLabels.includes(label), `expected station ${label} in ${stationLabels.join(",")}`);
  }
  assert.ok(!stationLabels.includes("damaged_anvil"));

  const containers = await memory.searchAnchors({ scope, category: "container", query: "shulker_box", limit: 8 }, ctx);
  assert.deepEqual(containers.anchors.map((a) => a.label), ["red_shulker_box"]);
});

test("self.status_summary distinguishes stair_up and step_up risers from solid walls in feet_around and adjacent", async (t) => {
  const b = (name: string, x: number, y: number, z: number) => ({
    name,
    type: name === "air" ? 0 : 1,
    position: { x, y, z },
  });
  // Confined 1-wide shaft at (0,53,0): solid N/S walls, open E with air below, customizable W column
  const confinedShaft = (westOverride: (x: number, y: number, z: number) => string | null) =>
    (x: number, y: number, z: number) => {
      const custom = westOverride(x, y, z);
      if (custom !== null) return b(custom, x, y, z);
      if (x === 0 && z === 0 && y >= 53 && y <= 55) return b("air", x, y, z);
      if (x === 1 && z === 0 && y >= 51 && y <= 55) return b("air", x, y, z);
      return b("stone", x, y, z);
    };

  const cases = [
    {
      label: "confined stairs_down E shaft labels rear W riser as ascending_stair(+1y/step,stone) while keeping N/S walls plain",
      blockAt: confinedShaft((x, y, z) => {
        if (z !== 0) return null;
        if (x === -1 && (y === 54 || y === 55)) return "air";
        if (x === -2 && (y === 55 || y === 56)) return "air";
        return null;
      }),
      expectIncludes: [
        "feet_around=[N(0,53,-1):stone, E(1,53,0):air, S(0,53,1):stone, W(-1,53,0):ascending_stair(+1y/step,stone)]",
      ],
      expectExcludes: ["W(-1,53,0):step_up(", "W(-1,53,0):stair_up(", "W(-1,53,0):stone"],
    },
    {
      label: "confined shaft with single-step ledge (no upper stair tread) labels W as step_up(stone)",
      blockAt: confinedShaft((x, y, z) => {
        if (z !== 0) return null;
        if (x === -1 && (y === 54 || y === 55)) return "air";
        if (x === -2 && y >= 54 && y <= 56) return "air";
        return null;
      }),
      expectIncludes: [
        "feet_around=[N(0,53,-1):stone, E(1,53,0):air, S(0,53,1):stone, W(-1,53,0):step_up(stone)]",
      ],
      expectExcludes: ["ascending_stair(", "stair_up("],
    },
    {
      label: "confined shaft with blocked headroom at y+2 keeps W as plain solid stone wall",
      blockAt: confinedShaft((x, y, z) => {
        if (z === 0 && x === -1 && y === 54) return "air";
        return null;
      }),
      expectIncludes: [
        "feet_around=[N(0,53,-1):stone, E(1,53,0):air, S(0,53,1):stone, W(-1,53,0):stone]",
      ],
      expectExcludes: ["step_up(", "ascending_stair(", "stair_up("],
    },
    {
      label: "confined shaft with tall barrier (oak_fence) does not label W as step_up or ascending_stair",
      blockAt: confinedShaft((x, y, z) => {
        if (z !== 0) return null;
        if (x === -1 && y === 53) return "oak_fence";
        if (x === -1 && (y === 54 || y === 55)) return "air";
        if (x === -2 && (y === 55 || y === 56)) return "air";
        return null;
      }),
      expectIncludes: [
        "feet_around=[N(0,53,-1):stone, E(1,53,0):air, S(0,53,1):stone, W(-1,53,0):oak_fence]",
      ],
      expectExcludes: ["step_up(", "ascending_stair(", "stair_up("],
    },
    {
      label: "open terrain next to a 2-step ascending staircase labels N as ascending_stair(+1y/step,cobblestone)",
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && z === -1 && y === 53) return b("cobblestone", x, y, z);
        if (x === 0 && z === -2 && y === 54) return b("cobblestone", x, y, z);
        return y <= 52 ? b("grass_block", x, y, z) : b("air", x, y, z);
      },
      expectIncludes: ["N(0,53,-1):ascending_stair(+1y/step,cobblestone)"],
      expectExcludes: ["feet_around=", "N(0,53,-1):step_up(", "stair_up("],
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
      const summary = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
      const text = summary?.type === "string" ? summary.value : "";
      for (const expected of item.expectIncludes) {
        assert.equal(text.includes(expected), true, `expected ${expected} in ${text}`);
      }
      for (const excluded of item.expectExcludes) {
        assert.equal(text.includes(excluded), false, `unexpected ${excluded} in ${text}`);
      }
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("self.status_summary labels confined open passages and descending stairs without x-ray peeking", async (t) => {
  const b = (name: string, x: number, y: number, z: number) => ({
    name,
    type: name === "air" ? 0 : 1,
    position: { x, y, z },
  });
  // Confined dead-end tunnel at (0,53,0): solid N/E/W walls, customizable S (+Z) column
  const confinedDeadEnd = (southOverride: (x: number, y: number, z: number) => string | null | undefined) =>
    (x: number, y: number, z: number) => {
      const custom = southOverride(x, y, z);
      if (custom === null) return null;
      if (custom !== undefined) return b(custom, x, y, z);
      if (x === 0 && z === 0 && (y === 53 || y === 54)) return b("air", x, y, z);
      return b("stone", x, y, z);
    };

  const cases = [
    {
      label: "10-block horizontal tunnel behind player (with wall_torch inside) labels S as open_passage(>=6m)",
      blockAt: confinedDeadEnd((x, y, z) => {
        if (x === 0 && z >= 1 && z <= 10) {
          if (z === 3 && y === 54) return "wall_torch";
          if (y === 53 || y === 54) return "air";
        }
        return undefined;
      }),
      expectIncludes: [
        "feet_around=[N(0,53,-1):stone, E(1,53,0):stone, S(0,53,1):open_passage(>=6m), W(-1,53,0):stone]",
      ],
      expectExcludes: ["S(0,53,1):air", "descending_stair("],
    },
    {
      label: "short 3-block level tunnel labels S as open_passage(3m)",
      blockAt: confinedDeadEnd((x, y, z) => {
        if (x === 0 && z >= 1 && z <= 3 && (y === 53 || y === 54)) return "air";
        return undefined;
      }),
      expectIncludes: ["S(0,53,1):open_passage(3m)"],
      expectExcludes: ["open_passage(>=6m)", "S(0,53,1):air"],
    },
    {
      label: "1-block alcove stops at solid wall without x-raying hidden air behind z=2",
      blockAt: confinedDeadEnd((x, y, z) => {
        if (x === 0 && (z === 1 || (z >= 3 && z <= 8)) && (y === 53 || y === 54)) return "air";
        return undefined;
      }),
      expectIncludes: ["S(0,53,1):air"],
      expectExcludes: ["open_passage(", "descending_stair("],
    },
    {
      label: "2-step descending staircase labels S as descending_stair(-1y/step)",
      blockAt: confinedDeadEnd((x, y, z) => {
        if (x === 0 && z === 1 && (y === 52 || y === 53 || y === 54)) return "air";
        if (x === 0 && z === 2 && (y === 51 || y === 52 || y === 53)) return "air";
        return undefined;
      }),
      expectIncludes: [
        "feet_around=[N(0,53,-1):stone, E(1,53,0):stone, S(0,53,1):descending_stair(-1y/step), W(-1,53,0):stone]",
      ],
      expectExcludes: ["open_passage(", "S(0,53,1):air"],
    },
    {
      label: "open tunnel over lava floor does not falsely label S as open_passage",
      blockAt: confinedDeadEnd((x, y, z) => {
        if (x === 0 && z >= 1 && z <= 4) {
          if (y === 53 || y === 54) return "air";
          if (y === 52) return "lava";
        }
        return undefined;
      }),
      expectIncludes: ["S(0,53,1):air"],
      expectExcludes: ["open_passage(", "descending_stair("],
    },
    {
      label: "unloaded cell at step 2 fails closed to plain air without fabricating passage",
      blockAt: confinedDeadEnd((x, y, z) => {
        if (x === 0 && z === 1 && (y === 53 || y === 54)) return "air";
        if (x === 0 && z >= 2) return null;
        return undefined;
      }),
      expectIncludes: ["S(0,53,1):air"],
      expectExcludes: ["open_passage(", "descending_stair("],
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
      const summary = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
      const text = summary?.type === "string" ? summary.value : "";
      for (const expected of item.expectIncludes) {
        assert.equal(text.includes(expected), true, `expected ${expected} in ${text}`);
      }
      for (const excluded of item.expectExcludes) {
        assert.equal(text.includes(excluded), false, `unexpected ${excluded} in ${text}`);
      }
      const closing = adapter.shutdown();
      transport.bots[0].emit("end", "client");
      await closing;
    });
  }
});

test("a distant caged end_crystal stays visible and reports its iron_bars enclosure", () => {
  const player = { x: 0.5, y: 64, z: 0.5 };
  const crystal = {
    id: 70,
    name: "end_crystal",
    type: "other",
    position: { x: 55.5, y: 64, z: 0.5 },
  };
  // The cage is the shell of the 3x3x3 cells around the crystal.
  const shellName =
    (cage: boolean, openFacing: boolean) =>
    (x: number, y: number, z: number): string => {
      if (!cage) return "air";
      const inCage = x >= 54 && x <= 56 && y >= 63 && y <= 65 && z >= -1 && z <= 1;
      const onShell =
        x === 54 || x === 56 || y === 63 || y === 65 || z === -1 || z === 1;
      // The player stands west of the crystal, so x=54 is the facing wall.
      return inCage && onShell && !(openFacing && x === 54) ? "iron_bars" : "air";
    };
  const capture = (cage: boolean, openFacing = false, viewerPos = player) =>
    captureMinecraftSnapshot({
      bot: {
        entity: { position: viewerPos },
        entities: { [crystal.id]: crystal },
        blockAt: (position: { x: number; y: number; z: number }) => {
          const x = Math.floor(position.x);
          const y = Math.floor(position.y);
          const z = Math.floor(position.z);
          return block(shellName(cage, openFacing)(x, y, z), x, y, z);
        },
      },
      onlineState: "online",
      capturedAt: NOW,
      captureId: "caged-crystal",
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      dimension: "the_end",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
      options: { includeNotableBlocks: false },
    });
  const nearbyText = (snapshot: ReturnType<typeof capture>): string => {
    const nearby = byKey(snapshot).get("nearby.summary")?.value;
    return nearby?.type === "string" ? nearby.value : "";
  };

  const caged = capture(true);
  assert.match(nearbyText(caged), /end_crystal/);
  assert.match(nearbyText(caged), /\[behind=iron_bars@\(54,64,0\)\]/);
  assert.ok(caged.observations.some(({ key }) => key === "entity.70.position"));
  assert.deepEqual(
    byKey(caged).get("entity.70.barrier")?.value,
    {
      type: "json",
      schemaId: "minecraft.entity_barrier.v1",
      value: { block: "iron_bars", label: "iron_bars", position: { x: 54, y: 64, z: 0 } },
    }
  );

  const opened = capture(true, true);
  assert.match(nearbyText(opened), /end_crystal/);
  assert.doesNotMatch(nearbyText(opened), /\[behind=/);
  assert.equal(byKey(opened).get("entity.70.barrier"), undefined);

  // Slightly off-axis viewer (dx=-55, dz=2): opening the facing west wall clears
  // the barrier even though the perpendicular south wall (z=1) remains iron_bars.
  const openedOffAxis = capture(true, true, { x: 0.5, y: 64, z: 2.5 });
  assert.match(nearbyText(openedOffAxis), /end_crystal/);
  assert.doesNotMatch(nearbyText(openedOffAxis), /\[behind=/);
  assert.equal(byKey(openedOffAxis).get("entity.70.barrier"), undefined);

  const uncaged = capture(false);
  assert.match(nearbyText(uncaged), /end_crystal/);
  assert.doesNotMatch(nearbyText(uncaged), /\[behind=/);
  assert.equal(byKey(uncaged).get("entity.70.barrier"), undefined);

  // Vanilla Java 1.20.1 End Pillar 5x5x4 cage has iron_bars at radius 2
  // (x=53/57, z=-2/2) with an air ring at radius 1 around the crystal at (55,64,0).
  const captureVanillaCage = (openFacing: boolean, viewerPos = player) =>
    captureMinecraftSnapshot({
      bot: {
        entity: { position: viewerPos },
        entities: { [crystal.id]: crystal },
        blockAt: (position: { x: number; y: number; z: number }) => {
          const x = Math.floor(position.x);
          const y = Math.floor(position.y);
          const z = Math.floor(position.z);
          const inCage = x >= 53 && x <= 57 && y >= 63 && y <= 66 && z >= -2 && z <= 2;
          const onShell = x === 53 || x === 57 || y === 66 || z === -2 || z === 2;
          const name = inCage && onShell && !(openFacing && x === 53) ? "iron_bars" : "air";
          return block(name, x, y, z);
        },
      },
      onlineState: "online",
      capturedAt: NOW,
      captureId: "vanilla-5x5-cage",
      snapshotSeq: 2,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      dimension: "the_end",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
      options: { includeNotableBlocks: false },
    });

  const vanillaCaged = captureVanillaCage(false);
  assert.match(nearbyText(vanillaCaged), /\[behind=iron_bars@\(53,64,0\)\]/);
  assert.deepEqual(byKey(vanillaCaged).get("entity.70.barrier")?.value, {
    type: "json",
    schemaId: "minecraft.entity_barrier.v1",
    value: { block: "iron_bars", label: "iron_bars", position: { x: 53, y: 64, z: 0 } },
  });

  const vanillaOpenedOffAxis = captureVanillaCage(true, { x: 0.5, y: 64, z: 2.5 });
  assert.doesNotMatch(nearbyText(vanillaOpenedOffAxis), /\[behind=/);
  assert.equal(byKey(vanillaOpenedOffAxis).get("entity.70.barrier"), undefined);
});

test("high end_crystal on a 5x5 obsidian pillar stays visible from bow-range upward angles", () => {
  const crystal = { id: 71, name: "end_crystal", type: "other", position: { x: 40.5, y: 95, z: 0.5 } };
  const captureFrom = (viewerX: number) =>
    captureMinecraftSnapshot({
      bot: {
        entity: { position: { x: viewerX, y: 60, z: 0.5 } },
        entities: { [crystal.id]: crystal },
        blockAt: (position: { x: number; y: number; z: number }) => {
          const x = Math.floor(position.x);
          const y = Math.floor(position.y);
          const z = Math.floor(position.z);
          const inPillar = x >= 38 && x <= 42 && z >= -2 && z <= 2 && y >= 60 && y <= 94;
          return block(inPillar ? "obsidian" : "air", x, y, z);
        },
      },
      onlineState: "online",
      capturedAt: NOW,
      captureId: "high-pillar-crystal",
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      dimension: "the_end",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
      options: { includeNotableBlocks: false },
    });

  // At 32 blocks horizontal (35 blocks below), the 2x2x2 crystal's upper-front
  // edge clears the 5x5 obsidian pillar rim (old narrow 0.28 sampling hid it).
  const visible = captureFrom(8.5);
  const nearbyVisible = byKey(visible).get("nearby.summary")?.value;
  assert.match(nearbyVisible?.type === "string" ? nearbyVisible.value : "", /end_crystal/);
  assert.ok(visible.observations.some(({ key }) => key === "entity.71.position"));

  // At 20 blocks horizontal directly beneath the 35-block-tall 5x5 pillar,
  // the obsidian rim genuinely blocks every ray to the crystal.
  const occluded = captureFrom(20.5);
  assert.equal(occluded.observations.some(({ key }) => key === "entity.71.position"), false);
});

test("snapshot exposes conditional-neutral hostility and the carved-pumpkin head slot", async (t) => {
  const cases = [
    { label: "screaming enderman", name: "enderman", metadata: { 17: true, 18: false }, head: null, expected: "provoked" },
    { label: "staring enderman with carved pumpkin", name: "enderman", metadata: { 17: false, 18: true }, head: "carved_pumpkin", expected: "unprovoked" },
    { label: "attacked aggressive staring enderman with carved pumpkin", name: "enderman", metadata: { 15: 0x04, 17: false, 18: true }, head: "carved_pumpkin", expected: "provoked" },
    { label: "angry zombified piglin", name: "zombified_piglin", metadata: { 15: 0x04 }, head: null, expected: "provoked" },
    { label: "calm zombified piglin", name: "zombified_piglin", metadata: { 15: 0 }, head: null, expected: "unprovoked" },
  ] as const;
  for (const tc of cases) {
    await t.test(tc.label, () => {
      const slots: Array<unknown> = Array.from({ length: 46 }, () => null);
      if (tc.head !== null) slots[5] = slotItem(tc.head, 1);
      const snapshot = captureMinecraftSnapshot({
        bot: {
          health: 20,
          food: 20,
          entity: {
            id: 1,
            position: { x: 0.5, y: 64, z: 0.5 },
            onGround: true,
            height: 1.8,
            eyeHeight: 1.62,
            metadata: [],
          },
          entities: {
            42: {
              id: 42,
              name: tc.name,
              type: "hostile",
              position: { x: 5.5, y: 64, z: 0.5 },
              metadata: Object.assign([], tc.metadata),
            },
          },
          inventory: { slots },
        },
        capturedAt: NOW,
        captureId: "conditional-neutral",
        snapshotSeq: 1,
        sourceId: "minecraft-mineflayer",
        sourceEpoch: 1,
        environmentRevision: REVISION,
        worldIdentity: SERVER,
        onlineState: "online",
        dimension: "overworld",
        observedGameVersion: "1.20.1",
        configuredGameVersion: "1.20.1",
        selfEntityId: 1,
      });
      const map = byKey(snapshot);
      const hostility = map.get("entity.42.hostility");
      assert.equal(
        hostility?.value?.type === "enum" ? hostility.value.value : null,
        tc.expected,
        tc.label
      );
      const head = map.get("self.equipment.head");
      assert.equal(
        head?.value?.type === "string" ? head.value.value : null,
        tc.head ?? "empty",
        `${tc.label}: head slot`
      );
    });
  }
});

test("self.status_summary surfaces night countdown, transition facts, respawn distance, and carried mobile spawn items", async () => {
  const mkSlots = (itemName?: string) => {
    const slots: Array<unknown> = Array.from({ length: 46 }, () => null);
    if (itemName !== undefined) slots[9] = slotItem(itemName, 1);
    return slots;
  };

  for (const [label, opts, expected, forbidden] of [
    [
      "late clear day (~2min to surface darkness) shows night_in=~2min, bed_sleep=no, surface_dark=no, and distant world_spawn",
      {
        dimension: "overworld",
        position: { x: 0, y: 64, z: -180 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 11_400,
        slots: mkSlots(),
      },
      [
        "time=day(~11400/24000)",
        "night_in=~2min",
        "bed_sleep=no(opens 12542)",
        "surface_dark=no(at 13188)",
        "world_spawn=(0,64,0) ~180m away (personal respawn unconfirmed)",
        "bed_carried=no",
      ],
      ["dusk_in=", "night_in=<1min", "respawn=("],
    ],
    [
      "mid-afternoon (9800) stays quiet without night countdown while keeping respawn and carried bed",
      {
        dimension: "overworld",
        position: { x: 0, y: 64, z: -60 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        personalRespawn: { position: { x: 0, y: 64, z: -10 }, dimension: "overworld" },
        timeOfDay: 9_800,
        slots: mkSlots("white_bed"),
      },
      [
        "time=day(~9800/24000)",
        "respawn=(0,64,-10) ~51m away",
        "bed_carried=yes",
      ],
      ["dusk_in=", "night_in=", "bed_sleep=", "surface_dark=", "world_spawn="],
    ],
    [
      "clear dusk pre-sleep (12300) explicitly reports bed_sleep=no(opens 12542) and surface_dark=no(at 13188)",
      {
        dimension: "overworld",
        position: { x: 10, y: 64, z: 0 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 12_300,
        slots: mkSlots(),
      },
      [
        "time=dusk(~12300/24000)",
        "night_in=<1min",
        "bed_sleep=no(opens 12542)",
        "surface_dark=no(at 13188)",
      ],
      ["dusk_in=", "bed_sleep=yes", "surface_dark=yes"],
    ],
    [
      "clear dusk sleep-open (12542) reports bed_sleep=yes while surface_dark stays no until 13188",
      {
        dimension: "overworld",
        position: { x: 10, y: 64, z: 0 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 12_542,
        slots: mkSlots(),
      },
      [
        "time=dusk(~12500/24000)",
        "night_in=<1min",
        "bed_sleep=yes",
        "surface_dark=no(at 13188)",
      ],
      ["bed_sleep=no", "surface_dark=yes"],
    ],
    [
      "clear early night pre-spawn (13050) reports bed_sleep=yes and surface_dark=no(at 13188)",
      {
        dimension: "overworld",
        position: { x: 10, y: 64, z: 0 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 13_050,
        slots: mkSlots(),
      },
      [
        "time=night(~13000/24000)",
        "bed_sleep=yes",
        "surface_dark=no(at 13188)",
      ],
      ["night_in=", "dusk_in=", "surface_dark=yes"],
    ],
    [
      "clear full night (13200) stays concise without transition tags",
      {
        dimension: "overworld",
        position: { x: 10, y: 64, z: 0 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 13_200,
        slots: mkSlots(),
      },
      ["time=night(~13200/24000)"],
      ["night_in=", "dusk_in=", "bed_sleep=", "surface_dark="],
    ],
    [
      "late rain day (11800) shows night_in=<1min with rain bed/surface thresholds",
      {
        dimension: "overworld",
        position: { x: 10, y: 64, z: 0 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 11_800,
        isRaining: true,
        thunderState: 0,
        slots: mkSlots(),
      },
      [
        "time=day(~11800/24000)",
        "night_in=<1min",
        "bed_sleep=no(opens 12010)",
        "surface_dark=no(at 12969)",
        "weather=rain",
      ],
      ["dusk_in=", "opens 12542", "at 13188"],
    ],
    [
      "rain dusk pre-sleep (12005) uses 12010 bed threshold and 12969 surface-dark threshold",
      {
        dimension: "overworld",
        position: { x: 10, y: 64, z: 0 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 12_005,
        isRaining: true,
        thunderState: 0,
        slots: mkSlots(),
      },
      [
        "time=dusk(~12000/24000)",
        "night_in=<1min",
        "bed_sleep=no(opens 12010)",
        "surface_dark=no(at 12969)",
        "weather=rain",
      ],
      ["opens 12542", "at 13188"],
    ],
    [
      "rain dusk at 12969 reports bed_sleep=yes and surface_dark=yes without countdown",
      {
        dimension: "overworld",
        position: { x: 10, y: 64, z: 0 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 12_969,
        isRaining: true,
        thunderState: 0,
        slots: mkSlots(),
      },
      [
        "time=dusk(~12900/24000)",
        "bed_sleep=yes",
        "surface_dark=yes",
        "weather=rain",
      ],
      ["night_in=", "bed_sleep=no", "surface_dark=no"],
    ],
    [
      "daytime thunderstorm reports bed_sleep=yes and surface_dark=yes without countdown",
      {
        dimension: "overworld",
        position: { x: 10, y: 64, z: 0 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 6_000,
        isRaining: true,
        thunderState: 1,
        slots: mkSlots(),
      },
      [
        "time=day(~6000/24000)",
        "bed_sleep=yes",
        "surface_dark=yes",
        "weather=thunder",
      ],
      ["night_in=", "dusk_in=", "bed_sleep=no", "surface_dark=no"],
    ],
    [
      "morning near home stays quiet with no night countdown or respawn noise",
      {
        dimension: "overworld",
        position: { x: 10, y: 64, z: 0 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 2_000,
        slots: mkSlots(),
      },
      ["time=day(~2000/24000)"],
      ["dusk_in=", "night_in=", "bed_sleep=", "surface_dark=", "world_spawn=", "respawn=", "bed_carried="],
    ],
    [
      "nether never claims overworld world_spawn and reports respawn_anchor when carried",
      {
        dimension: "the_nether",
        position: { x: 200, y: 64, z: 0 },
        spawnPoint: { x: 0, y: 64, z: 0 },
        timeOfDay: 11_500,
        slots: mkSlots("respawn_anchor"),
      },
      ["respawn_anchor_carried=yes"],
      ["world_spawn=", "dusk_in=", "night_in=", "bed_sleep=", "surface_dark=", "bed_carried="],
    ],
  ] as const) {
    const snapshot = captureMinecraftSnapshot({
      bot: {
        health: 20,
        food: 20,
        entity: { position: opts.position },
        spawnPoint: opts.spawnPoint,
        time: { timeOfDay: opts.timeOfDay },
        ...("isRaining" in opts ? { isRaining: opts.isRaining } : {}),
        ...("thunderState" in opts ? { thunderState: opts.thunderState } : {}),
        inventory: { slots: opts.slots },
      },
      capturedAt: NOW,
      captureId: `expedition-${label}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: opts.dimension,
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: 1,
      personalRespawn: "personalRespawn" in opts ? opts.personalRespawn : null,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.equal(status?.type, "string", label);
    for (const token of expected) {
      assert.ok(status.value.includes(token), `${label}: missing "${token}" in "${status.value}"`);
    }
    for (const token of forbidden) {
      assert.ok(!status.value.includes(token), `${label}: unexpected "${token}" in "${status.value}"`);
    }
  }

  // Daylight/time facts must appear near the front of self.status_summary (before carried_food and armor).
  const orderedSlots: Array<unknown> = Array.from({ length: 46 }, () => null);
  orderedSlots[5] = slotItem("iron_helmet", 1);
  orderedSlots[9] = slotItem("bread", 3);
  const orderedSnapshot = captureMinecraftSnapshot({
    bot: {
      health: 20,
      food: 20,
      foodSaturation: 5,
      experience: { level: 7 },
      entity: { position: { x: 0, y: 64, z: 0 } },
      time: { timeOfDay: 11_400 },
      inventory: { slots: orderedSlots },
      registry: { foodsByName: { bread: { foodPoints: 5, saturation: 6 } } },
    },
    capturedAt: NOW,
    captureId: "daylight-front-placement",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: REVISION,
    worldIdentity: SERVER,
    onlineState: "online",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: 1,
  });
  const orderedStatus = byKey(orderedSnapshot).get("self.status_summary")?.value;
  assert.equal(orderedStatus?.type, "string");
  const timeIdx = orderedStatus.value.indexOf("time=day(~11400/24000)");
  const foodIdx = orderedStatus.value.indexOf("carried_food=");
  const armorIdx = orderedStatus.value.indexOf("armor=");
  assert.ok(timeIdx > 0 && foodIdx > timeIdx && armorIdx > timeIdx, orderedStatus.value);

  // Adapter messagestr integration: "Respawn point set" records personal respawn and
  // obstructed/missing message clears it.
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const bot = transport.bots[0];
  Object.assign(bot, {
    health: 20,
    food: 20,
    spawnPoint: { x: 0, y: 64, z: 0 },
    entity: { position: { x: 100, y: 64, z: 0 } },
    inventory: { slots: mkSlots() },
  });
  bot.emit("messagestr", "Respawn point set");
  Object.assign(bot.entity as Record<string, unknown>, { position: { x: 160, y: 64, z: 0 } });
  const afterSet = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(afterSet?.type, "string");
  assert.ok(afterSet.value.includes("respawn=(100,64,0) ~60m away"), afterSet.value);

  bot.emit("messagestr", "You have no home bed or charged respawn anchor, or it was obstructed");
  const afterClear = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(afterClear?.type, "string");
  assert.ok(afterClear.value.includes("world_spawn=(0,64,0) ~160m away (personal respawn unconfirmed)"), afterClear.value);

  // Reconnect must clear prior connection's personalRespawn (never assume bed survived offline).
  bot.emit("messagestr", "Respawn point set");
  Object.assign(bot.entity as Record<string, unknown>, { position: { x: 220, y: 64, z: 0 } });
  const beforeDisconnect = byKey(adapter.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(beforeDisconnect?.type, "string");
  assert.ok(beforeDisconnect.value.includes("respawn=(160,64,0) ~60m away"), beforeDisconnect.value);

  bot.emit("end", "socket_closed");
  const whileOffline = adapter.captureSnapshot();
  assert.equal(whileOffline.onlineState, "offline");
  assert.equal(byKey(whileOffline).get("self.status_summary"), undefined);

  const reconnectedAdapter = createAdapter(transport, { now: () => NOW });
  const initReconnect = reconnectedAdapter.initialize();
  const reconnectedBot = transport.bots[1]!;
  reconnectedBot.emit("spawn");
  await initReconnect;
  Object.assign(reconnectedBot, {
    health: 20,
    food: 20,
    spawnPoint: { x: 0, y: 64, z: 0 },
    entity: { position: { x: 220, y: 64, z: 0 } },
    inventory: { slots: mkSlots() },
  });
  const afterReconnect = byKey(reconnectedAdapter.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(afterReconnect?.type, "string");
  assert.ok(afterReconnect.value.includes("world_spawn=(0,64,0) ~220m away (personal respawn unconfirmed)"), afterReconnect.value);
  assert.ok(!afterReconnect.value.includes("respawn=(160,64,0)"), afterReconnect.value);
});

test("self.status_summary reports Mineflayer yaw as explicit compass facing and omits it when unreadable", () => {
  const cases = [
    { label: "yaw=0 is North (-Z)", yaw: 0, expected: "facing=N(-Z)" },
    { label: "yaw=+0.099 is still North (-Z)", yaw: 0.099, expected: "facing=N(-Z)" },
    { label: "yaw=-PI/4 is Northeast (+X,-Z)", yaw: -Math.PI / 4, expected: "facing=NE(+X,-Z)" },
    { label: "yaw=-PI/2 is East (+X)", yaw: -Math.PI / 2, expected: "facing=E(+X)" },
    { label: "yaw=-3PI/4 is Southeast (+X,+Z)", yaw: (-3 * Math.PI) / 4, expected: "facing=SE(+X,+Z)" },
    { label: "yaw=+PI is South (+Z)", yaw: Math.PI, expected: "facing=S(+Z)" },
    { label: "yaw=-PI is South (+Z)", yaw: -Math.PI, expected: "facing=S(+Z)" },
    { label: "yaw=+3PI/4 is Southwest (-X,+Z)", yaw: (3 * Math.PI) / 4, expected: "facing=SW(-X,+Z)" },
    { label: "yaw=+PI/2 is West (-X)", yaw: Math.PI / 2, expected: "facing=W(-X)" },
    { label: "yaw=+PI/4 is Northwest (-X,-Z)", yaw: Math.PI / 4, expected: "facing=NW(-X,-Z)" },
    { label: "unnormalized 3PI/2 wraps to East (+X)", yaw: (3 * Math.PI) / 2, expected: "facing=E(+X)" },
    { label: "missing yaw omits facing", yaw: undefined, expected: null },
  ] as const;

  for (const tc of cases) {
    const snapshot = captureMinecraftSnapshot({
      bot: {
        health: 20,
        food: 20,
        entity: {
          position: { x: 10.5, y: 64, z: 20.5 },
          ...(tc.yaw === undefined ? {} : { yaw: tc.yaw }),
        },
      },
      capturedAt: NOW,
      captureId: `facing-${tc.label}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: "overworld",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.ok(status?.type === "string", tc.label);
    if (tc.expected === null) {
      assert.equal(status.value.includes("facing="), false, `${tc.label}: ${status.value}`);
    } else {
      assert.ok(status.value.includes(tc.expected), `${tc.label}: ${status.value}`);
    }
  }
});

test("self.status_summary reports Overworld local light accurately across time, weather, and direct feet emitters", () => {
  const cases = [
    {
      label: "clear daytime outdoors",
      time: { timeOfDay: 6000 },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=15/15 (block=0, sky=15)",
    },
    {
      label: "clear nighttime outdoors",
      time: { timeOfDay: 18000 },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=4/15 (block=0, sky=15, night)",
    },
    {
      label: "clear dusk 12500 follows vanilla sky brightness curve",
      time: { timeOfDay: 12500 },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=12/15 (block=0, sky=15)",
    },
    {
      label: "clear dusk 12700 remains bright outdoors (11/15)",
      time: { timeOfDay: 12700 },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=11/15 (block=0, sky=15)",
    },
    {
      label: "clear early night 13000 stays 9/15 without night tag before surface darkness",
      time: { timeOfDay: 13000 },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=9/15 (block=0, sky=15)",
    },
    {
      label: "clear surface mob-dark boundary 13188 reaches 7/15 with night tag",
      time: { timeOfDay: 13188 },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=7/15 (block=0, sky=15, night)",
    },
    {
      label: "clear full night 13670 reaches 4/15 with night tag",
      time: { timeOfDay: 13670 },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=4/15 (block=0, sky=15, night)",
    },
    {
      label: "clear pre-dawn 22813 rises to 8/15 and clears night tag",
      time: { timeOfDay: 22813 },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=8/15 (block=0, sky=15)",
    },
    {
      label: "clear dawn 23250 follows vanilla sky brightness curve",
      time: { timeOfDay: 23250 },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=10/15 (block=0, sky=15)",
    },
    {
      label: "daytime rain reduces vanilla sky light by 3 at noon",
      time: { timeOfDay: 6000 },
      isRaining: true,
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=12/15 (block=0, sky=15)",
    },
    {
      label: "rain dusk reaches surface mob-dark 7/15 with night tag at 12969",
      time: { timeOfDay: 12969 },
      isRaining: true,
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=7/15 (block=0, sky=15, night)",
    },
    {
      label: "daytime thunderstorm reduces vanilla sky light by 5 at noon without night tag",
      time: { timeOfDay: 6000 },
      isRaining: true,
      thunderState: 1,
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=10/15 (block=0, sky=15)",
    },
    {
      label: "dark cave or dense canopy in daytime",
      time: { timeOfDay: 6000 },
      feetBlock: { name: "air", light: 0, skyLight: 0 },
      expected: "light=0/15 (block=0, sky=0)",
    },
    {
      label: "dark cave with missing bot.time still knows effective=block when sky=0",
      time: undefined,
      feetBlock: { name: "air", light: 0, skyLight: 0 },
      expected: "light=0/15 (block=0, sky=0)",
    },
    {
      label: "night outdoors lit by nearby torch",
      time: { timeOfDay: 18000 },
      feetBlock: { name: "air", light: 11, skyLight: 15 },
      expected: "light=11/15 (block=11, sky=15, night)",
    },
    {
      label: "boolean isDay=false fallback",
      time: { isDay: false },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=4/15 (block=0, sky=15, night)",
    },
    {
      label: "boolean isDay=true fallback",
      time: { isDay: true },
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=15/15 (block=0, sky=15)",
    },
    {
      label: "missing bot.time with sky exposure reports sky_exposure honestly",
      time: undefined,
      feetBlock: { name: "air", light: 0, skyLight: 15 },
      expected: "light=(block=0, sky_exposure=15)",
    },
    {
      label: "partial light with missing blockLight reports ?",
      time: { timeOfDay: 6000 },
      feetBlock: { name: "air", skyLight: 15 },
      expected: "light=(block=?, sky_exposure=15)",
    },
    {
      label: "partial light with missing skyLight reports ?",
      time: { timeOfDay: 6000 },
      feetBlock: { name: "air", light: 8 },
      expected: "light=(block=8, sky_exposure=?)",
    },
    {
      label: "standing on torch overrides stale zero blockLight to 14",
      time: { timeOfDay: 18000 },
      feetBlock: { name: "torch", light: 0, skyLight: 0 },
      expected: "light=14/15 (block=14, sky=0)",
    },
    {
      label: "standing on soul_torch overrides stale zero blockLight to 10",
      time: { timeOfDay: 18000 },
      feetBlock: { name: "soul_torch", light: 0, skyLight: 0 },
      expected: "light=10/15 (block=10, sky=0)",
    },
    {
      label: "standing on lantern overrides stale zero blockLight to 15",
      time: { timeOfDay: 18000 },
      feetBlock: { name: "lantern", light: 0, skyLight: 0 },
      expected: "light=15/15 (block=15, sky=0)",
    },
    {
      label: "standing on redstone_torch overrides stale zero blockLight to 7",
      time: { timeOfDay: 18000 },
      feetBlock: { name: "redstone_torch", light: 0, skyLight: 0 },
      expected: "light=7/15 (block=7, sky=0)",
    },
    {
      label: "out-of-range light values fail closed and omit light=",
      time: { timeOfDay: 6000 },
      feetBlock: { name: "air", light: -1, skyLight: 16 },
      expected: null,
    },
  ] as const;

  for (const tc of cases) {
    const snapshot = captureMinecraftSnapshot({
      bot: {
        health: 20,
        food: 20,
        ...(tc.time === undefined ? {} : { time: tc.time }),
        ...("isRaining" in tc ? { isRaining: tc.isRaining } : {}),
        ...("thunderState" in tc ? { thunderState: tc.thunderState } : {}),
        entity: { position: { x: 10.5, y: 64, z: 20.5 } },
        blockAt: () => tc.feetBlock,
      },
      capturedAt: NOW,
      captureId: `light-${tc.label}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: "overworld",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.ok(status?.type === "string", tc.label);
    if (tc.expected === null) {
      assert.equal(status.value.includes("light="), false, `${tc.label}: ${status.value}`);
    } else {
      assert.ok(status.value.includes(tc.expected), `${tc.label}: ${status.value}`);
    }
  }
});

test("self.status_summary omits light= outside Overworld, on unloaded/unreadable blocks, and never triggers autonomous actions", () => {
  const cases = [
    {
      label: "the_nether omits light= even when block=0, sky=0",
      dimension: "the_nether",
      feetBlock: { name: "air", light: 0, skyLight: 0 },
    },
    {
      label: "the_end omits light= even when block=0, sky=0",
      dimension: "the_end",
      feetBlock: { name: "air", light: 0, skyLight: 0 },
    },
    {
      label: "unknown dimension omits light=",
      dimension: "unknown",
      feetBlock: { name: "air", light: 0, skyLight: 0 },
    },
    {
      label: "unloaded feet block in overworld omits light=",
      dimension: "overworld",
      feetBlock: null,
    },
    {
      label: "synthetic feet block without light properties omits light= even for torch",
      dimension: "overworld",
      feetBlock: { name: "torch" },
    },
  ] as const;

  for (const tc of cases) {
    const snapshot = captureMinecraftSnapshot({
      bot: {
        health: 20,
        food: 20,
        time: { timeOfDay: 18000 },
        entity: { position: { x: 10.5, y: 64, z: 20.5 } },
        blockAt: () => tc.feetBlock,
      },
      capturedAt: NOW,
      captureId: `light-omit-${tc.label}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: `minecraft-env:1:ready:${tc.dimension}:${SERVER}`,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: tc.dimension,
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.ok(status?.type === "string", tc.label);
    assert.equal(status.value.includes("light="), false, `${tc.label}: ${status.value}`);
  }

  // Negative autonomy check: pitch-black Overworld snapshot with torches in inventory
  // must stay strictly read-only and never invoke any placement or equip action.
  let sideEffects = 0;
  const slots: Array<unknown> = Array.from({ length: 46 }, () => null);
  slots[36] = slotItem("torch", 8);
  const darkSnap = captureMinecraftSnapshot({
    bot: {
      health: 20,
      food: 20,
      time: { timeOfDay: 18000 },
      entity: { position: { x: 10.5, y: 64, z: 20.5 } },
      inventory: { slots },
      blockAt: () => ({ name: "air", light: 0, skyLight: 0 }),
      equip: () => { sideEffects += 1; },
      placeBlock: () => { sideEffects += 1; },
      activateBlock: () => { sideEffects += 1; },
    } as Record<string, unknown>,
    capturedAt: NOW,
    captureId: "light-autonomy-readonly",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: REVISION,
    worldIdentity: SERVER,
    onlineState: "online",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: null,
  });
  const darkStatus = byKey(darkSnap).get("self.status_summary")?.value;
  assert.ok(darkStatus?.type === "string");
  assert.ok(darkStatus.value.includes("light=0/15 (block=0, sky=0)"), darkStatus.value);
  assert.equal(sideEffects, 0);
});

test("self.status_summary unswaps real prismarine-chunk 1.20.1 loadParsedLight nibbles and fails closed on unloaded light or OOB Y", () => {
  const require = createRequire(import.meta.url);
  const ChunkColumn = require("prismarine-chunk")("1.20.1") as new (opts?: { minY?: number; worldHeight?: number }) => {
    minY: number;
    sections: unknown[];
    blockLightSections: unknown[];
    skyLightSections: unknown[];
    loadParsedLight: (...args: unknown[]) => void;
    getBlockLight: (pos: { x: number; y: number; z: number }) => number;
    getSkyLight: (pos: { x: number; y: number; z: number }) => number;
  };
  const setNibble = (buf: Buffer, lx: number, ly: number, lz: number, value: number) => {
    const idx = (ly << 8) | (lz << 4) | lx;
    const byteIdx = idx >> 1;
    if ((idx & 1) === 0) {
      buf[byteIdx] = (buf[byteIdx]! & 0xf0) | (value & 0x0f);
    } else {
      buf[byteIdx] = (buf[byteIdx]! & 0x0f) | ((value & 0x0f) << 4);
    }
  };

  // Real 1.20.1 column: minY=-64, worldHeight=384 -> y=64 is section 8 -> light section index 9 (bit 9 = 512).
  const column = new ChunkColumn({ minY: -64, worldHeight: 384 });
  const blockBuf = Buffer.alloc(2048);
  const skyBuf = Buffer.alloc(2048);
  // Write true light at local (lx=3, ly=0, lz=5), leaving swapped local (lx=13, ly=0, lz=5) at 0.
  setNibble(blockBuf, 3, 0, 5, 12);
  setNibble(skyBuf, 3, 0, 5, 9);
  const maskBit9 = [[0, 1 << 9]];
  const emptyMask = [[0, 0]];
  column.loadParsedLight([skyBuf], [blockBuf], maskBit9, maskBit9, emptyMask, emptyMask);

  // Confirm upstream prismarine-chunk bug is actually reproduced by raw getBlockLight/getSkyLight:
  assert.equal(column.getBlockLight({ x: 3, y: 64, z: 5 }), 0);
  assert.equal(column.getSkyLight({ x: 3, y: 64, z: 5 }), 0);

  // Test both positive world X (x=3 -> lx=3) and negative world X (x=-13 -> (-13 & 15) = 3).
  for (const worldX of [3.5, -12.5]) {
    const expectedCx = Math.floor(worldX) >> 4;
    const snapshot = captureMinecraftSnapshot({
      bot: {
        health: 20,
        food: 20,
        time: { timeOfDay: 6000 },
        entity: { position: { x: worldX, y: 64, z: 5.5 } },
        blockAt: () => ({ name: "air", light: 0, skyLight: 0 }),
        world: {
          getColumn: (cx: number, cz: number) => (cx === expectedCx && cz === 0 ? column : null),
        },
      },
      capturedAt: NOW,
      captureId: `prismarine-unswap-${worldX}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: "overworld",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.ok(status?.type === "string");
    assert.ok(status.value.includes("light=12/15 (block=12, sky=9)"), `x=${worldX}: ${status.value}`);
  }

  // Out-of-bounds Y on a real prismarine-chunk column must fail closed (omit light=).
  const oobSnap = captureMinecraftSnapshot({
    bot: {
      health: 20,
      food: 20,
      time: { timeOfDay: 6000 },
      entity: { position: { x: 3.5, y: 330, z: 5.5 } },
      blockAt: () => ({ name: "air", light: 0, skyLight: 0 }),
      world: { getColumn: () => column },
    },
    capturedAt: NOW,
    captureId: "prismarine-oob-y",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: REVISION,
    worldIdentity: SERVER,
    onlineState: "online",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: null,
  });
  const oobStatus = byKey(oobSnap).get("self.status_summary")?.value;
  assert.ok(oobStatus?.type === "string");
  assert.equal(oobStatus.value.includes("light="), false, oobStatus.value);

  // Real prismarine-chunk column before loadParsedLight has been called (all light sections null)
  // must fail closed instead of emitting fake light=0/15.
  const emptyLightColumn = new ChunkColumn({ minY: -64, worldHeight: 384 });
  const unloadedLightSnap = captureMinecraftSnapshot({
    bot: {
      health: 20,
      food: 20,
      time: { timeOfDay: 6000 },
      entity: { position: { x: 3.5, y: 64, z: 5.5 } },
      blockAt: () => ({ name: "air", light: 0, skyLight: 0 }),
      world: { getColumn: () => emptyLightColumn },
    },
    capturedAt: NOW,
    captureId: "prismarine-unloaded-light",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: REVISION,
    worldIdentity: SERVER,
    onlineState: "online",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: null,
  });
  const unloadedLightStatus = byKey(unloadedLightSnap).get("self.status_summary")?.value;
  assert.ok(unloadedLightStatus?.type === "string");
  assert.equal(unloadedLightStatus.value.includes("light="), false, unloadedLightStatus.value);

  // Non-swapped column (e.g. a future fixed prismarine-chunk loader without readBuffer)
  // bypasses unswap and reads feetBlock.light/skyLight directly.
  const fixedColumn = {
    minY: -64,
    sections: Array.from({ length: 24 }, () => ({})),
    blockLightSections: [{}],
    skyLightSections: [{}],
    loadParsedLight() {
      return "fixed";
    },
    getBlockLight: () => 0,
    getSkyLight: () => 0,
  };
  const fixedSnap = captureMinecraftSnapshot({
    bot: {
      health: 20,
      food: 20,
      time: { timeOfDay: 6000 },
      entity: { position: { x: 3.5, y: 64, z: 5.5 } },
      blockAt: () => ({ name: "air", light: 7, skyLight: 15 }),
      world: { getColumn: () => fixedColumn },
    },
    capturedAt: NOW,
    captureId: "prismarine-fixed-loader",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: REVISION,
    worldIdentity: SERVER,
    onlineState: "online",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: null,
  });
  const fixedStatus = byKey(fixedSnap).get("self.status_summary")?.value;
  assert.ok(fixedStatus?.type === "string");
  assert.ok(fixedStatus.value.includes("light=15/15 (block=7, sky=15)"), fixedStatus.value);

  // Throwing getColumn falls back to feetBlock light; throwing getBlockLight fails closed.
  const throwingColumnSnap = captureMinecraftSnapshot({
    bot: {
      health: 20,
      food: 20,
      time: { timeOfDay: 6000 },
      entity: { position: { x: 3.5, y: 64, z: 5.5 } },
      blockAt: () => ({ name: "air", light: 5, skyLight: 15 }),
      world: { getColumn: () => { throw new Error("boom"); } },
    },
    capturedAt: NOW,
    captureId: "prismarine-getcolumn-throws",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: REVISION,
    worldIdentity: SERVER,
    onlineState: "online",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: null,
  });
  const throwingColumnStatus = byKey(throwingColumnSnap).get("self.status_summary")?.value;
  assert.ok(throwingColumnStatus?.type === "string");
  assert.ok(throwingColumnStatus.value.includes("light=15/15 (block=5, sky=15)"), throwingColumnStatus.value);

  const brokenReadColumn = Object.assign(Object.create(column), {
    minY: column.minY,
    sections: column.sections,
    blockLightSections: column.blockLightSections,
    skyLightSections: column.skyLightSections,
    loadParsedLight: column.loadParsedLight,
    getBlockLight: () => { throw new Error("corrupt light"); },
    getSkyLight: () => 15,
  });
  const brokenReadSnap = captureMinecraftSnapshot({
    bot: {
      health: 20,
      food: 20,
      time: { timeOfDay: 6000 },
      entity: { position: { x: 3.5, y: 64, z: 5.5 } },
      blockAt: () => ({ name: "air", light: 5, skyLight: 15 }),
      world: { getColumn: () => brokenReadColumn },
    },
    capturedAt: NOW,
    captureId: "prismarine-getlight-throws",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: REVISION,
    worldIdentity: SERVER,
    onlineState: "online",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: null,
  });
  const brokenReadStatus = byKey(brokenReadSnap).get("self.status_summary")?.value;
  assert.ok(brokenReadStatus?.type === "string");
  assert.equal(brokenReadStatus.value.includes("light="), false, brokenReadStatus.value);
});

test("self.status_summary propagates real-time local block and sky light across freshly placed emitters and excavated cells", () => {
  type MockBlock = {
    readonly name: string;
    readonly light?: number;
    readonly skyLight?: number;
    readonly getProperties?: () => Record<string, unknown>;
  };
  const keyOf = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const makeGrid = (
    fallback: MockBlock,
    overrides: ReadonlyArray<readonly [number, number, number, MockBlock]>
  ) => {
    const map = new Map<string, MockBlock>(
      overrides.map(([x, y, z, b]) => [keyOf(x, y, z), b])
    );
    return (pos: { x: number; y: number; z: number }) =>
      map.get(keyOf(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))) ?? fallback;
  };
  const airDark: MockBlock = { name: "air", light: 0, skyLight: 0 };
  const stoneDark: MockBlock = { name: "stone", light: 0, skyLight: 0 };
  const tunnelCells = (
    xFrom: number,
    xTo: number,
    y: number,
    z: number,
    cell: MockBlock = airDark
  ): Array<readonly [number, number, number, MockBlock]> => {
    const out: Array<readonly [number, number, number, MockBlock]> = [];
    for (let x = xFrom; x <= xTo; x += 1) {
      out.push([x, y, z, cell]);
      out.push([x, y + 1, z, cell]);
    }
    return out;
  };

  const cases = [
    {
      label: "newly placed wall_torch in tunnel illuminates 9 blocks away despite stale zero light",
      time: { timeOfDay: 18_000 },
      pos: { x: 86.5, y: 72, z: 56.5 },
      blockAt: makeGrid(stoneDark, [
        ...tunnelCells(86, 94, 72, 56),
        [94, 72, 57, { name: "wall_torch", light: 0, skyLight: 0 }],
      ]),
      expected: "light=5/15 (block=5, sky=0)",
    },
    {
      label: "opaque stone wall blocks light from torch placed directly behind it",
      time: { timeOfDay: 18_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, airDark],
        [10, 65, 20, airDark],
        [10, 64, 22, { name: "torch", light: 0, skyLight: 0 }],
      ]),
      expected: "light=0/15 (block=0, sky=0)",
    },
    {
      label: "solid opaque emitter (glowstone) illuminates adjacent air without letting rear light pass through",
      time: { timeOfDay: 18_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, airDark],
        [10, 64, 21, { name: "glowstone", light: 0, skyLight: 0 }],
      ]),
      expected: "light=14/15 (block=14, sky=0)",
    },
    {
      label: "lit furnace emits 13 while unlit furnace emits 0",
      time: { timeOfDay: 18_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, airDark],
        [10, 64, 21, { name: "furnace", light: 0, skyLight: 0, getProperties: () => ({ lit: true }) }],
        [10, 64, 19, { name: "furnace", light: 0, skyLight: 0, getProperties: () => ({ lit: false }) }],
      ]),
      expected: "light=12/15 (block=12, sky=0)",
    },
    {
      label: "unlit campfire and unlit furnace do not fabricate light",
      time: { timeOfDay: 18_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, airDark],
        [10, 64, 21, { name: "campfire", light: 0, skyLight: 0, getProperties: () => ({ lit: false }) }],
        [10, 64, 19, { name: "furnace", light: 0, skyLight: 0, getProperties: () => ({ lit: false }) }],
        [11, 64, 20, { name: "redstone_torch", light: 0, skyLight: 0, getProperties: () => ({ lit: false }) }],
      ]),
      expected: "light=0/15 (block=0, sky=0)",
    },
    {
      label: "cave_vines with berries emit 14",
      time: { timeOfDay: 18_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, airDark],
        [10, 65, 20, { name: "cave_vines", light: 0, skyLight: 0, getProperties: () => ({ berries: true }) }],
      ]),
      expected: "light=13/15 (block=13, sky=0)",
    },
    {
      label: "freshly excavated ore cell inherits stored blockLight from adjacent lit air",
      time: { timeOfDay: 18_000 },
      pos: { x: 57.5, y: 59, z: 21.5 },
      blockAt: makeGrid(stoneDark, [
        [57, 59, 21, airDark],
        [58, 59, 21, airDark],
        [59, 59, 21, { name: "air", light: 11, skyLight: 0 }],
      ]),
      expected: "light=9/15 (block=9, sky=0)",
    },
    {
      label: "freshly dug surface pit inherits full direct skylight straight up without attenuation",
      time: { timeOfDay: 6_000 },
      pos: { x: 93.5, y: 81, z: 45.5 },
      blockAt: makeGrid(stoneDark, [
        [93, 81, 45, airDark],
        [93, 82, 45, airDark],
        [93, 83, 45, { name: "air", light: 0, skyLight: 15 }],
      ]),
      expected: "light=15/15 (block=0, sky=15)",
    },
    {
      label: "vertical sky trace matches MC attenuation through water and leaves and stops at opaque ceiling",
      time: { timeOfDay: 6_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, airDark],
        [10, 65, 20, { name: "oak_leaves", light: 0, skyLight: 0 }],
        [10, 66, 20, { name: "water", light: 0, skyLight: 0 }],
        [10, 67, 20, { name: "air", light: 0, skyLight: 15 }],
      ]),
      expected: "light=12/15 (block=0, sky=12)",
    },
    {
      label: "shallow water under open sky attenuates direct skylight by 1",
      time: { timeOfDay: 6_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, { name: "water", light: 0, skyLight: 0 }],
        [10, 65, 20, { name: "air", light: 0, skyLight: 15 }],
      ]),
      expected: "light=14/15 (block=0, sky=14)",
    },
    {
      label: "vertical sky trace propagates attenuated non-15 skylight overhead",
      time: { timeOfDay: 6_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, airDark],
        [10, 65, 20, airDark],
        [10, 66, 20, { name: "air", light: 0, skyLight: 10 }],
      ]),
      expected: "light=8/15 (block=0, sky=8)",
    },
    {
      label: "cave_vines emits 14 only when berries=true",
      time: { timeOfDay: 18_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, airDark],
        [11, 64, 20, { name: "cave_vines", light: 0, skyLight: 0, getProperties: () => ({ berries: true }) }],
      ]),
      expected: "light=13/15 (block=13, sky=0)",
    },
    {
      label: "cave_vines without berries emits 0",
      time: { timeOfDay: 18_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, airDark],
        [11, 64, 20, { name: "cave_vines", light: 0, skyLight: 0, getProperties: () => ({ berries: false }) }],
      ]),
      expected: "light=0/15 (block=0, sky=0)",
    },
    {
      label: "horizontal sky spill illuminates newly excavated recess next to sunlit passage",
      time: { timeOfDay: 6_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, airDark],
        [11, 64, 20, { name: "air", light: 0, skyLight: 12 }],
      ]),
      expected: "light=11/15 (block=0, sky=11)",
    },
    {
      label: "opaque suffocating feet cell does not fabricate propagated light from adjacent torch",
      time: { timeOfDay: 18_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, stoneDark],
        [11, 64, 20, { name: "torch", light: 14, skyLight: 15 }],
      ]),
      expected: "light=0/15 (block=0, sky=0)",
    },
    {
      label: "partial missing skyLight is never fabricated while known blockLight still propagates",
      time: { timeOfDay: 6_000 },
      pos: { x: 10.5, y: 64, z: 20.5 },
      blockAt: makeGrid(stoneDark, [
        [10, 64, 20, { name: "air", light: 0 }],
        [11, 64, 20, { name: "torch", light: 0 }],
      ]),
      expected: "light=(block=13, sky_exposure=?)",
    },
  ] as const;

  for (const tc of cases) {
    const bot = {
      health: 20,
      food: 20,
      time: tc.time,
      entity: { position: tc.pos },
      blockAt: tc.blockAt,
    };
    const snapshot = captureMinecraftSnapshot({
      bot,
      capturedAt: NOW,
      captureId: `local-light-${tc.label}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: "overworld",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.ok(status?.type === "string", tc.label);
    assert.ok(status.value.includes(tc.expected), `${tc.label}: got ${status.value}`);

    const direct = readOverworldFeetLightSummary(bot, "overworld", {
      x: Math.floor(tc.pos.x),
      y: Math.floor(tc.pos.y + 0.15),
      z: Math.floor(tc.pos.z),
    });
    assert.equal(direct, tc.expected, `${tc.label} (readOverworldFeetLightSummary)`);
  }
});

test("self.status_summary propagates live setBlock torch light on real prismarine-chunk 1.20.1 columns without update_light and prunes dark sections", () => {
  const require = createRequire(import.meta.url);
  const ChunkColumn = require("prismarine-chunk")("1.20.1") as new (opts?: { minY?: number; worldHeight?: number }) => {
    minY: number;
    sections: unknown[];
    blockLightSections: unknown[];
    skyLightSections: unknown[];
    loadParsedLight: (...args: unknown[]) => void;
    setBlock: (pos: { x: number; y: number; z: number }, block: unknown) => void;
    getBlock: (pos: { x: number; y: number; z: number }) => unknown;
    getBlockStateId: (pos: { x: number; y: number; z: number }) => number;
    getBlockLight: (pos: { x: number; y: number; z: number }) => number;
    getSkyLight: (pos: { x: number; y: number; z: number }) => number;
  };
  const Block = require("prismarine-block")("1.20.1") as {
    fromStateId: (stateId: number, biomeId: number) => unknown;
  };
  const registry = require("prismarine-registry")("1.20.1") as {
    blocksByName: Record<string, { defaultState: number }>;
    blocksByStateId: Record<number, { name: string; emitLight?: number }>;
  };

  // Surface section y=80..95 is section index 9 (minY=-64), light section index 10.
  const litColumn = new ChunkColumn({ minY: -64, worldHeight: 384 });
  const fullSky = Buffer.alloc(2048, 0xff);
  const maskBit10 = [[0, 1 << 10]];
  const emptyMask = [[0, 0]];
  litColumn.loadParsedLight([fullSky], [], maskBit10, emptyMask, emptyMask, emptyMask);
  // Simulate live block_change placing a torch at world (93, 82, 43) -> local (13, 82, 11) with no update_light.
  litColumn.setBlock(
    { x: 13, y: 82, z: 11 },
    Block.fromStateId(registry.blocksByName.torch!.defaultState, 0)
  );
  // Confirm stored chunk blockLight at adjacent (93, 82, 44) -> local (13, 82, 12) is still 0.
  assert.equal(litColumn.getBlockLight({ x: 13 ^ 14, y: 82, z: 12 }), 0);

  const litSnap = captureMinecraftSnapshot({
    bot: {
      health: 20,
      food: 20,
      time: { timeOfDay: 18_000 },
      registry,
      entity: { position: { x: 93.5, y: 82, z: 44.5 } },
      blockAt: (pos: { x: number; y: number; z: number }) => {
        const cx = Math.floor(pos.x) >> 4;
        const cz = Math.floor(pos.z) >> 4;
        if (cx !== 5 || cz !== 2) return null;
        return litColumn.getBlock({
          x: Math.floor(pos.x) & 15,
          y: Math.floor(pos.y),
          z: Math.floor(pos.z) & 15,
        });
      },
      world: { getColumn: (cx: number, cz: number) => (cx === 5 && cz === 2 ? litColumn : null) },
    },
    capturedAt: NOW,
    captureId: "prismarine-live-torch",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: REVISION,
    worldIdentity: SERVER,
    onlineState: "online",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: null,
  });
  const litStatus = byKey(litSnap).get("self.status_summary")?.value;
  assert.ok(litStatus?.type === "string");
  assert.ok(litStatus.value.includes("light=13/15 (block=13, sky=15, night)"), litStatus.value);

  // Dark outdoor column with no emitters in section palettes and no blockLightSections must prune
  // without scanning neighbors via bot.blockAt.
  const darkColumn = new ChunkColumn({ minY: -64, worldHeight: 384 });
  darkColumn.loadParsedLight([fullSky], [], maskBit10, emptyMask, emptyMask, emptyMask);
  let neighborBlockAtCalls = 0;
  const darkBot = {
    health: 20,
    food: 20,
    time: { timeOfDay: 18_000 },
    registry,
    entity: { position: { x: 93.5, y: 82, z: 44.5 } },
    blockAt: (pos: { x: number; y: number; z: number }) => {
      const bx = Math.floor(pos.x);
      const by = Math.floor(pos.y);
      const bz = Math.floor(pos.z);
      if (bx !== 93 || by !== 82 || bz !== 44) neighborBlockAtCalls += 1;
      return darkColumn.getBlock({ x: bx & 15, y: by, z: bz & 15 });
    },
    world: { getColumn: (cx: number, cz: number) => (cx === 5 && cz === 2 ? darkColumn : null) },
  };
  const prunedDirect = readOverworldFeetLightSummary(darkBot, "overworld", { x: 93, y: 82, z: 44 });
  assert.equal(prunedDirect, "light=4/15 (block=0, sky=15, night)");
  assert.equal(neighborBlockAtCalls, 0, `expected pruned dark outdoor read, saw ${neighborBlockAtCalls} neighbor calls`);

  // Unknown / direct-palette section storage must not falsely prune away a nearby emitter.
  const directPaletteColumn = Object.assign(
    Object.create(Object.getPrototypeOf(litColumn)),
    litColumn,
    {
      sections: litColumn.sections.map((section, idx) =>
        idx === 9 ? { data: {} } : section
      ),
    }
  );
  const directPaletteSummary = readOverworldFeetLightSummary(
    {
      health: 20,
      food: 20,
      time: { timeOfDay: 18_000 },
      registry,
      entity: { position: { x: 93.5, y: 82, z: 44.5 } },
      blockAt: (pos: { x: number; y: number; z: number }) =>
        litColumn.getBlock({ x: Math.floor(pos.x) & 15, y: Math.floor(pos.y), z: Math.floor(pos.z) & 15 }),
      world: { getColumn: (cx: number, cz: number) => (cx === 5 && cz === 2 ? directPaletteColumn : null) },
    },
    "overworld",
    { x: 93, y: 82, z: 44 }
  );
  assert.equal(directPaletteSummary, "light=13/15 (block=13, sky=15, night)");
});

test("self.status_summary reports nearby visible torches concisely without consuming nearby_blocks slots", () => {
  const stone = { name: "stone", light: 0, skyLight: 0 };
  const air = { name: "air", light: 0, skyLight: 15 };
  const makeWorld = (overrides: ReadonlyArray<readonly [number, number, number, string]>) => {
    const map = new Map<string, string>();
    for (const [x, y, z, name] of overrides) map.set(`${x},${y},${z}`, name);
    return (pos: { x: number; y: number; z: number }) => {
      const bx = Math.floor(pos.x);
      const by = Math.floor(pos.y);
      const bz = Math.floor(pos.z);
      const name = map.get(`${bx},${by},${bz}`);
      if (name !== undefined) return { name, light: 0, skyLight: 15 };
      return by <= 63 ? stone : air;
    };
  };

  const cases = [
    {
      label: "single visible torch 2m east emits compact nearby_torches without entering nearby_blocks",
      overrides: [
        [12, 64, 20, "torch"],
        [11, 64, 21, "crafting_table"],
      ] as const,
      includeNotableBlocks: true,
      expected: "nearby_torches=1[@(12,64,20) 2m E]",
      forbidInNearbyBlocks: "torch",
    },
    {
      label: "multiple visible torch variants report count, nearest, and farthest without displacing nearby_blocks",
      overrides: [
        [11, 64, 20, "torch"],
        [12, 64, 20, "wall_torch"],
        [10, 64, 22, "soul_torch"],
        [8, 64, 20, "soul_wall_torch"],
        [6, 64, 24, "torch"],
        [10, 64, 19, "crafting_table"],
        [11, 64, 19, "furnace"],
      ] as const,
      includeNotableBlocks: true,
      expected: "nearby_torches=5[nearest @(11,64,20) 1m E, farthest @(6,64,24) 6m SW]",
      forbidInNearbyBlocks: "torch",
    },
    {
      label: "torch at player feet cell counts as visible at 0m",
      overrides: [[10, 64, 20, "torch"]] as const,
      includeNotableBlocks: true,
      expected: "nearby_torches=1[@(10,64,20) 0m]",
    },
    {
      label: "torches occluded behind an opaque wall stay hidden (zero-xray)",
      overrides: [
        [11, 64, 20, "stone"],
        [11, 65, 20, "stone"],
        [11, 66, 20, "stone"],
        [11, 64, 19, "stone"],
        [11, 65, 19, "stone"],
        [11, 64, 21, "stone"],
        [11, 65, 21, "stone"],
        [12, 64, 20, "torch"],
      ] as const,
      includeNotableBlocks: true,
      forbid: "nearby_torches=",
    },
    {
      label: "no torches nearby omits nearby_torches",
      overrides: [[11, 64, 20, "crafting_table"]] as const,
      includeNotableBlocks: true,
      forbid: "nearby_torches=",
    },
    {
      label: "includeNotableBlocks=false omits nearby_torches",
      overrides: [[11, 64, 20, "torch"]] as const,
      includeNotableBlocks: false,
      forbid: "nearby_torches=",
    },
  ] as const;

  for (const tc of cases) {
    const snapshot = captureMinecraftSnapshot({
      bot: {
        health: 20,
        food: 20,
        time: { timeOfDay: 6_000 },
        entity: { position: { x: 10.5, y: 64, z: 20.5 } },
        blockAt: makeWorld(tc.overrides),
      },
      options: { includeNotableBlocks: tc.includeNotableBlocks },
      capturedAt: NOW,
      captureId: `nearby-torches-${tc.label}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: "overworld",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.ok(status?.type === "string", tc.label);
    if ("expected" in tc) {
      assert.ok(status.value.includes(tc.expected), `${tc.label}: got ${status.value}`);
    }
    if ("forbid" in tc) {
      assert.equal(status.value.includes(tc.forbid), false, `${tc.label}: got ${status.value}`);
    }
    if ("forbidInNearbyBlocks" in tc) {
      const nearbyMatch = status.value.match(/nearby_blocks=\[[^\]]*\]/);
      assert.ok(nearbyMatch !== null, `${tc.label}: expected nearby_blocks in ${status.value}`);
      assert.equal(
        nearbyMatch[0].includes(tc.forbidInNearbyBlocks),
        false,
        `${tc.label}: torch must not occupy nearby_blocks slot (${nearbyMatch[0]})`
      );
    }
  }
});

test("self.status_summary annotates active regeneration and hunger cap headroom only when injured at food >= 18", () => {
  const cases = [
    { label: "injured at food=18 shows regen_active and +2 to cap", health: 16, food: 18, sat: 0, isAlive: true, expected: "food=18/20, sat=0.0 (regen_active; +2 to cap)" },
    { label: "injured at food=19 shows regen_active and +1 to cap", health: 14, food: 19, sat: 1.5, isAlive: true, expected: "food=19/20, sat=1.5 (regen_active; +1 to cap)" },
    { label: "injured at food=20 with zero sat shows regen_active and full", health: 15.5, food: 20, sat: 0, isAlive: true, expected: "food=20/20, sat=0.0 (regen_active; full)" },
    { label: "injured at food=20 with positive sat shows regen_fast and full", health: 12, food: 20, sat: 6.0, isAlive: true, expected: "food=20/20, sat=6.0 (regen_fast; full)" },
    { label: "injured at food=17 omits regen annotation", health: 16, food: 17, sat: 0, isAlive: true, expected: "food=17/20, sat=0.0", forbid: "regen_" },
    { label: "full health at food=18 omits regen annotation", health: 20, food: 18, sat: 0, isAlive: true, expected: "food=18/20, sat=0.0", forbid: "regen_" },
    { label: "dead at food=18 omits regen annotation", health: 0, food: 18, sat: 0, isAlive: false, expected: "food=18/20, sat=0.0", forbid: "regen_" },
  ] as const;

  for (const tc of cases) {
    const snapshot = captureMinecraftSnapshot({
      bot: {
        health: tc.health,
        food: tc.food,
        foodSaturation: tc.sat,
        isAlive: tc.isAlive,
        entity: { position: { x: 0.5, y: 64, z: 0.5 } },
      },
      capturedAt: NOW,
      captureId: `food-cap-${tc.label}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: "overworld",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.ok(status?.type === "string", tc.label);
    assert.ok(status.value.includes(tc.expected), `${tc.label}: ${status.value}`);
    assert.doesNotMatch(status.value, /natural_regen/, tc.label);
    if ("forbid" in tc) {
      assert.equal(status.value.includes(tc.forbid), false, `${tc.label}: ${status.value}`);
    }
  }
});

test("self.status_summary reports factual 2x2 craftable mushroom_stew pool separately from ready carried_food", () => {
  const foodsWithStew = {
    cooked_beef: { foodPoints: 8, saturation: 12.8 },
    mushroom_stew: { foodPoints: 6, saturation: 7.2 },
  };
  const makeSlots = (entries: ReadonlyArray<readonly [number, string, number]>) => {
    const slots: Array<{ name: string; count: number } | null> = Array.from({ length: 46 }, () => null);
    for (const [slot, name, count] of entries) {
      slots[slot] = { name, count };
    }
    return slots;
  };
  const cases = [
    {
      label: "raw ingredients with 4 bowls keep carried_food=0 and surface 2x2 craftable stew count",
      foodsByName: foodsWithStew,
      slots: makeSlots([[9, "red_mushroom", 3], [10, "brown_mushroom", 2], [11, "bowl", 4]]),
      expected: "carried_food=0 foodPts/0 sat (craftable_2x2: mushroom_stew x2 [+12/+14.4, 4 bowls])",
    },
    {
      label: "single reusable bowl with 16 red + 16 brown reports 16 craftable stews and 1 bowl",
      foodsByName: foodsWithStew,
      slots: makeSlots([[9, "red_mushroom", 16], [10, "brown_mushroom", 16], [11, "bowl", 1]]),
      expected: "carried_food=0 foodPts/0 sat (craftable_2x2: mushroom_stew x16 [+96/+115.2, 1 bowl])",
    },
    {
      label: "split stacks across multiple slots sum accurately alongside ready food",
      foodsByName: foodsWithStew,
      slots: makeSlots([[9, "cooked_beef", 1], [10, "red_mushroom", 1], [11, "red_mushroom", 2], [12, "brown_mushroom", 2], [13, "bowl", 2]]),
      expected: "carried_food=8 foodPts/12.8 sat [cooked_beef x1 (+8/+12.8)] (craftable_2x2: mushroom_stew x2 [+12/+14.4, 2 bowls])",
    },
    {
      label: "missing brown_mushroom omits craftable_2x2",
      foodsByName: foodsWithStew,
      slots: makeSlots([[9, "red_mushroom", 5], [10, "bowl", 4]]),
      expected: "carried_food=0 foodPts/0 sat",
      forbid: "craftable_2x2",
    },
    {
      label: "missing bowl omits craftable_2x2",
      foodsByName: foodsWithStew,
      slots: makeSlots([[9, "red_mushroom", 5], [10, "brown_mushroom", 5]]),
      expected: "carried_food=0 foodPts/0 sat",
      forbid: "craftable_2x2",
    },
    {
      label: "absent mushroom_stew nutrition in registry omits nutrition numbers without fabricating",
      foodsByName: { cooked_beef: { foodPoints: 8, saturation: 12.8 } },
      slots: makeSlots([[9, "red_mushroom", 2], [10, "brown_mushroom", 3], [11, "bowl", 1]]),
      expected: "carried_food=0 foodPts/0 sat (craftable_2x2: mushroom_stew x2 [1 bowl])",
    },
  ] as const;

  for (const tc of cases) {
    const snapshot = captureMinecraftSnapshot({
      bot: {
        health: 20,
        food: 20,
        foodSaturation: 5,
        isAlive: true,
        registry: { foodsByName: tc.foodsByName },
        inventory: { slots: tc.slots },
        entity: { position: { x: 0.5, y: 64, z: 0.5 } },
      },
      capturedAt: NOW,
      captureId: `stew-${tc.label}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: "overworld",
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: null,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.ok(status?.type === "string", tc.label);
    assert.ok(status.value.includes(tc.expected), `${tc.label}: ${status.value}`);
    if ("forbid" in tc) {
      assert.equal(status.value.includes(tc.forbid), false, `${tc.label}: ${status.value}`);
    }
  }
});

test("status_summary surfaces last_death within 5-minute TTL and clears on disconnect", async () => {
  for (const tc of [
    {
      label: "same-dimension distance, bearing, elapsed seconds, and pre-death inventory",
      dimension: "overworld",
      capturedAt: NOW + 45_000,
      lastDeath: {
        position: { x: 92, y: 82, z: 46 },
        dimension: "overworld",
        diedAt: NOW,
        preDeathInventory: "stone_sword x1, cobblestone x32",
      },
      expected: "last_death=(92,82,46) ~59m (SE +11y) 45s ago [pre_death_inventory: stone_sword x1, cobblestone x32]",
    },
    {
      label: "cross-dimension death reports dimension instead of Euclidean distance",
      dimension: "overworld",
      capturedAt: NOW + 300_000,
      lastDeath: {
        position: { x: 12, y: 64, z: -20 },
        dimension: "the_nether",
        diedAt: NOW,
      },
      expected: "last_death=(12,64,-20) in the_nether 300s ago",
    },
    {
      label: "dropped state with unreadable inventory falls back to preDeathInventory as missing_since_death",
      dimension: "overworld",
      capturedAt: NOW + 45_000,
      lastDeath: {
        position: { x: 92, y: 82, z: 46 },
        dimension: "overworld",
        diedAt: NOW,
        inventoryState: "dropped" as const,
        preDeathInventory: "stone_sword x1, cobblestone x32",
      },
      expected: "last_death=(92,82,46) ~59m (SE +11y) 45s ago [missing_since_death: stone_sword x1, cobblestone x32]",
    },
    {
      label: "expired beyond 5-minute despawn window is omitted",
      dimension: "overworld",
      capturedAt: NOW + 300_001,
      lastDeath: {
        position: { x: 92, y: 82, z: 46 },
        dimension: "overworld",
        diedAt: NOW,
        preDeathInventory: "stone_sword x1",
      },
      forbid: "last_death=",
    },
  ] as const) {
    const snapshot = captureMinecraftSnapshot({
      bot: {
        health: 20,
        food: 20,
        foodSaturation: 5,
        isAlive: true,
        entity: { position: { x: 55.5, y: 71, z: 2.5 } },
      },
      capturedAt: tc.capturedAt,
      captureId: `last-death-${tc.label}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: tc.dimension,
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: 1,
      lastDeath: tc.lastDeath,
    });
    const status = byKey(snapshot).get("self.status_summary")?.value;
    assert.equal(status?.type, "string", tc.label);
    if ("expected" in tc) {
      assert.ok(status.value.includes(tc.expected), `${tc.label}: ${status.value}`);
    }
    if ("forbid" in tc) {
      assert.equal(status.value.includes(tc.forbid), false, `${tc.label}: ${status.value}`);
    }
  }

  // End-to-end adapter lifecycle: keepInventory=false (dropped -> partial -> recovered),
  // keepInventory=true (retained latch even after depositing items to chest), posless clear, disconnect clear.
  const emptySlots = () =>
    Array.from<Record<string, unknown> | null>({ length: 46 }, () => null);
  let clockMs = NOW;
  const transportWithClient = createTransport();
  const realClient = new EventEmitter();
  const adapterWithClient = createAdapter(
    {
      createBot(opts) {
        const created = transportWithClient.createBot(opts);
        Object.assign(created, { _client: realClient });
        return created;
      },
    },
    { now: () => clockMs }
  );
  await start(adapterWithClient, transportWithClient);
  const liveBot = transportWithClient.bots[0]!;

  // 1. keepInventory=false: stale pre-window_items snapshot stays pending (no premature retained latch),
  //    then empty window_items marks dropped, partial pickup shrinks missing list, full recovery clears it.
  const preSlots = emptySlots();
  preSlots[36] = { name: "stone_sword", count: 1, maxDurability: 131, stackSize: 1 };
  preSlots[9] = { name: "cobblestone", count: 32, stackSize: 64 };
  Object.assign(liveBot, {
    health: 0,
    food: 14,
    entity: { position: { x: 92.4, y: 82, z: 46.2 } },
    inventory: { slots: preSlots },
  });
  liveBot.emit("death");
  const whileDead = byKey(adapterWithClient.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(whileDead?.type, "string");
  assert.ok(whileDead.value.includes("last_death=(92,82,46) ~0m 0s ago"), whileDead.value);
  assert.equal(whileDead.value.includes("missing_since_death"), false, whileDead.value);
  assert.equal(whileDead.value.includes("inventory kept"), false, whileDead.value);

  clockMs += 200;
  liveBot.emit("respawn");
  Object.assign(liveBot, {
    health: 20,
    food: 20,
    entity: { position: { x: 55.5, y: 71, z: 2.5 } },
  });
  // Before window_items arrives (<1s), stale full slots must NOT prematurely latch "retained".
  const beforeSync = byKey(adapterWithClient.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(beforeSync?.type, "string");
  assert.equal(beforeSync.value.includes("inventory kept"), false, beforeSync.value);

  // Server sends empty window_items (keepInventory=false).
  clockMs += 14_800;
  liveBot.inventory = { slots: emptySlots() };
  realClient.emit("window_items", { windowId: 0, items: [] });
  const afterDropRespawn = byKey(adapterWithClient.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(afterDropRespawn?.type, "string");
  assert.ok(
    afterDropRespawn.value.includes(
      "last_death=(92,82,46) ~59m (SE +11y) 15s ago [missing_since_death: stone_sword x1, cobblestone x32]"
    ),
    afterDropRespawn.value
  );

  // Partial pickup: stone_sword recovered, cobblestone still missing.
  const partialSlots = emptySlots();
  partialSlots[36] = { name: "stone_sword", count: 1, maxDurability: 131, stackSize: 1 };
  liveBot.inventory = { slots: partialSlots };
  clockMs += 10_000;
  const afterPartialPickup = byKey(adapterWithClient.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(afterPartialPickup?.type, "string");
  assert.ok(
    afterPartialPickup.value.includes(
      "last_death=(92,82,46) ~59m (SE +11y) 25s ago [missing_since_death: cobblestone x32]"
    ),
    afterPartialPickup.value
  );

  // Full recovery: all pre-death items back in inventory.
  partialSlots[9] = { name: "cobblestone", count: 32, stackSize: 64 };
  clockMs += 5_000;
  const afterFullPickup = byKey(adapterWithClient.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(afterFullPickup?.type, "string");
  assert.ok(
    afterFullPickup.value.includes(
      "last_death=(92,82,46) ~59m (SE +11y) 30s ago (pre-death items back in inventory)"
    ),
    afterFullPickup.value
  );

  // 2. keepInventory=true: items remain after respawn + window_items -> latches "retained"
  //    and stays "retained" even after the player later deposits items into a chest.
  const keptSlots = emptySlots();
  keptSlots[36] = { name: "diamond_pickaxe", count: 1, maxDurability: 1561, stackSize: 1 };
  keptSlots[9] = { name: "obsidian", count: 10, stackSize: 64 };
  Object.assign(liveBot, {
    health: 0,
    entity: { position: { x: 50.2, y: 62, z: 18.4 } },
    inventory: { slots: keptSlots },
  });
  clockMs += 5_000;
  liveBot.emit("death");
  clockMs += 2_000;
  liveBot.emit("respawn");
  Object.assign(liveBot, {
    health: 20,
    entity: { position: { x: 92.5, y: 82, z: 45.5 } },
  });
  realClient.emit("window_items", { windowId: 0, items: [] });
  const afterKeepRespawn = byKey(adapterWithClient.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(afterKeepRespawn?.type, "string");
  assert.ok(
    afterKeepRespawn.value.includes(
      "last_death=(50,62,18) ~54m (NW -20y) 2s ago (inventory kept on death; no items lost)"
    ),
    afterKeepRespawn.value
  );
  assert.equal(afterKeepRespawn.value.includes("pre_death_inventory"), false, afterKeepRespawn.value);
  assert.equal(afterKeepRespawn.value.includes("missing_since_death"), false, afterKeepRespawn.value);

  // Depositing all items into a chest later must NOT flip a retained death into missing_since_death.
  liveBot.inventory = { slots: emptySlots() };
  clockMs += 30_000;
  const afterChestDeposit = byKey(adapterWithClient.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(afterChestDeposit?.type, "string");
  assert.ok(
    afterChestDeposit.value.includes(
      "last_death=(50,62,18) ~54m (NW -20y) 32s ago (inventory kept on death; no items lost)"
    ),
    afterChestDeposit.value
  );
  assert.equal(afterChestDeposit.value.includes("missing_since_death"), false, afterChestDeposit.value);

  // 3. Same adapter instance: a subsequent death without finite coordinates clears prior lastDeath,
  //    and disconnect transitions snapshot to offline without leaking stale status_summary.
  Object.assign(liveBot, {
    health: 0,
    entity: { position: null },
    inventory: { slots: emptySlots() },
  });
  clockMs += 5_000;
  liveBot.emit("death");
  liveBot.emit("respawn");
  Object.assign(liveBot, {
    health: 20,
    entity: { position: { x: 55.5, y: 71, z: 2.5 } },
  });
  const afterPoslessDeath = byKey(adapterWithClient.captureSnapshot()).get("self.status_summary")?.value;
  assert.equal(afterPoslessDeath?.type, "string");
  assert.equal(afterPoslessDeath.value.includes("last_death="), false, afterPoslessDeath.value);

  liveBot.emit("end", "socket_closed");
  const whileOffline = adapterWithClient.captureSnapshot();
  assert.equal(whileOffline.onlineState, "offline");
  assert.equal(byKey(whileOffline).get("self.status_summary"), undefined);
});

test("dimension transition suppresses stale previous-dimension pose until forcedMove or spawn settles destination pose", async () => {
  let clockMs = NOW;
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => clockMs });
  await start(adapter, transport);
  const bot = transport.bots[0]!;
  Object.assign(bot, {
    health: 20,
    food: 20,
    isAlive: true,
    game: { dimension: "overworld" },
    entity: {
      id: 1,
      position: { x: -131.5, y: 72, z: 111.5 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 1.2,
      pitch: 0.1,
      eyeHeight: 1.62,
      onGround: true,
    },
    blockAt: () => ({ name: "grass_block", biome: { name: "plains" } }),
  });

  // Baseline in overworld observes position and biome normally.
  const inOverworld = byKey(adapter.captureSnapshot());
  assert.equal(inOverworld.get("self.position")?.status, "observed");
  assert.equal(inOverworld.get("self.biome")?.value?.type, "string");

  // Same-dimension death must NOT hide self.position.
  clockMs += 1_000;
  bot.health = 0;
  bot.emit("death");
  const whileDeadSameDim = byKey(adapter.captureSnapshot());
  assert.equal(whileDeadSameDim.get("self.position")?.status, "observed");
  bot.health = 20;
  bot.emit("spawn");

  // Portal dimension switch: Mineflayer switches bot.game.dimension BEFORE destination position arrives.
  clockMs += 1_000;
  bot.game = { dimension: "the_nether" };
  bot.emit("game");
  const duringTransition = adapter.captureSnapshot();
  assert.equal(duringTransition.dimension, "the_nether");
  const duringMap = byKey(duringTransition);
  for (const key of ["self.position", "self.eye_position", "self.velocity", "self.yaw", "self.pitch", "self.on_ground"] as const) {
    assert.equal(duringMap.get(key)?.status, "unknown", `expected ${key} unknown during dimension transition`);
  }
  assert.equal(duringMap.get("self.biome"), undefined, "stale overworld biome must not emit under the_nether");
  const transitionSummary = duringMap.get("self.status_summary")?.value;
  assert.equal(transitionSummary?.type, "string");
  assert.equal(transitionSummary.value.includes("-131"), false, transitionSummary.value);

  // Destination position arrives via forcedMove -> pose settles cleanly in the_nether.
  clockMs += 500;
  bot.entity = {
    id: 1,
    position: { x: -11.5, y: 34, z: 28.5 },
    velocity: { x: 0, y: 0, z: 0 },
    yaw: 0,
    pitch: 0,
    eyeHeight: 1.62,
    onGround: true,
  };
  bot.blockAt = () => ({ name: "netherrack", biome: { name: "crimson_forest" } });
  bot.emit("forcedMove");
  const afterSettle = adapter.captureSnapshot();
  assert.equal(afterSettle.dimension, "the_nether");
  const settledMap = byKey(afterSettle);
  assert.equal(settledMap.get("self.position")?.status, "observed");
  assert.deepEqual(settledMap.get("self.position")?.value, {
    type: "json",
    schemaId: "minecraft.vec3.v1",
    value: { x: -11.5, y: 34, z: 28.5 },
  });
  assert.equal(settledMap.get("self.on_ground")?.status, "observed");
  assert.deepEqual(settledMap.get("self.biome")?.value, { type: "string", value: "crimson_forest" });

  bot.emit("end", "done");
});

test("self.status_summary reports overhead ceiling thickness above air up-cell and overworld no_sky_access", () => {
  const cases = [
    {
      label: "enclosed overworld shaft with air at y+2 and 4+ solid layers above reports ceiling and no_sky_access",
      dimension: "overworld",
      skyLight: 0,
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && z === 0) {
          if (y === 64 || y === 65 || y === 66) return { name: "air", light: 0, skyLight: 0 };
          if (y >= 67 && y <= 72) return { name: "stone" };
          return { name: "stone" };
        }
        return { name: "stone" };
      },
      expectIncludes: [
        "light=0/15 (block=0, sky=0)",
        "no_sky_access",
        "up(0,66,0):air(ceiling=stone@y=67, overhead_solid>=4)",
      ],
      expectExcludes: [],
    },
    {
      label: "thin 1-block ceiling above air up-cell reports ceiling without overhead_solid>=4",
      dimension: "overworld",
      skyLight: 0,
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && z === 0) {
          if (y === 64 || y === 65 || y === 66 || y === 67) return { name: "air", light: 0, skyLight: 0 };
          if (y === 68) return { name: "cobblestone" };
          if (y >= 69) return { name: "air" };
          return { name: "stone" };
        }
        return { name: "stone" };
      },
      expectIncludes: ["no_sky_access", "up(0,66,0):air(ceiling=cobblestone@y=68)"],
      expectExcludes: ["overhead_solid>=4"],
    },
    {
      label: "open sky above air up-cell keeps plain up(x,y+2,z):air and omits no_sky_access",
      dimension: "overworld",
      skyLight: 15,
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && z === 0) {
          if (y >= 64) return { name: "air", light: 0, skyLight: 15 };
          return { name: "stone" };
        }
        return { name: "stone" };
      },
      expectIncludes: ["up(0,66,0):air"],
      expectExcludes: ["no_sky_access", "ceiling="],
    },
    {
      label: "negative: the_nether omits no_sky_access even when enclosed",
      dimension: "the_nether",
      skyLight: 0,
      blockAt: (x: number, y: number, z: number) => {
        if (x === 0 && z === 0 && (y === 64 || y === 65 || y === 66)) return { name: "air", light: 0, skyLight: 0 };
        return { name: "netherrack" };
      },
      expectIncludes: ["up(0,66,0):air(ceiling=netherrack@y=67, overhead_solid>=4)"],
      expectExcludes: ["no_sky_access"],
    },
  ] as const;

  for (const tc of cases) {
    const snap = captureMinecraftSnapshot({
      bot: {
        health: 20,
        food: 20,
        isAlive: true,
        time: { timeOfDay: 6000 },
        entity: {
          id: 1,
          position: { x: 0.5, y: 64, z: 0.5 },
          velocity: { x: 0, y: 0, z: 0 },
          yaw: 0,
          pitch: 0,
          eyeHeight: 1.62,
          onGround: true,
        },
        blockAt: (pos: { x: number; y: number; z: number }) =>
          tc.blockAt(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)),
      },
      capturedAt: NOW,
      captureId: `ceiling-${tc.label}`,
      snapshotSeq: 1,
      sourceId: "minecraft-mineflayer",
      sourceEpoch: 1,
      environmentRevision: REVISION,
      worldIdentity: SERVER,
      onlineState: "online",
      dimension: tc.dimension,
      observedGameVersion: "1.20.1",
      configuredGameVersion: "1.20.1",
      selfEntityId: 1,
    });
    const statusObs = byKey(snap).get("self.status_summary")?.value;
    assert.equal(statusObs?.type, "string", tc.label);
    for (const expected of tc.expectIncludes) {
      assert.ok(statusObs.value.includes(expected), `${tc.label}: missing "${expected}" in "${statusObs.value}"`);
    }
    for (const forbidden of tc.expectExcludes) {
      assert.equal(statusObs.value.includes(forbidden), false, `${tc.label}: unexpected "${forbidden}" in "${statusObs.value}"`);
    }
  }
});

test("mounted vehicle updates live self.position, eye_position, status_summary riding state, visibility pose, and pose wakeup", async (t) => {
  const transport = createTransport();
  const adapter = createAdapter(transport, { now: () => NOW });
  await start(adapter, transport);
  const bot = transport.bots[0]!;
  t.after(async () => {
    const closing = adapter.shutdown();
    bot.emit("end", "done");
    await closing;
  });

  const boat = {
    id: 450498,
    name: "boat",
    type: "object",
    isValid: true,
    position: { x: 120.5, y: 62.56, z: -70.5 },
    velocity: { x: 0.25, y: 0, z: -0.15 },
  };
  Object.assign(bot, {
    health: 20,
    food: 20,
    isAlive: true,
    game: { dimension: "overworld", minY: -64, height: 384 },
    entity: {
      id: 1,
      // Frozen pre-mount shore pose surrounded by dirt, with stale onGround=false / isInWater=true.
      position: { x: 69.43, y: 62.9, z: -13.97 },
      velocity: { x: 0, y: 0, z: 0 },
      yaw: 0,
      pitch: 0,
      eyeHeight: 1.62,
      onGround: false,
      isInWater: true,
    },
    vehicle: boat,
    entities: {
      1: { id: 1, name: "curio", type: "player", position: { x: 69.43, y: 62.9, z: -13.97 }, height: 1.8 },
      450498: boat,
    },
    blockAt: (pos: { x: number; y: number; z: number }) => {
      const x = Math.floor(pos.x);
      const y = Math.floor(pos.y);
      const z = Math.floor(pos.z);
      // Old shore around (69, 62, -14) is dirt walls; live ocean around (120, 62, -71) is open water.
      if (Math.abs(x - 69) <= 2 && Math.abs(z - -14) <= 2 && y <= 63) {
        return { name: "dirt", biome: { name: "plains" } };
      }
      if (y <= 62) return { name: "water", biome: { name: "river" } };
      return { name: "air", biome: { name: "river" } };
    },
  });

  const snap = adapter.captureSnapshot();
  const map = byKey(snap);
  assert.deepEqual(map.get("self.position")?.value, {
    type: "json",
    schemaId: "minecraft.vec3.v1",
    value: { x: 120.5, y: 62.56, z: -70.5 },
  });
  assert.equal(map.get("self.position")?.method, "bot.vehicle.position");
  assert.deepEqual(map.get("self.eye_position")?.value, {
    type: "json",
    schemaId: "minecraft.vec3.v1",
    value: { x: 120.5, y: 62.56 + 1.62, z: -70.5 },
  });
  const statusVal = map.get("self.status_summary")?.value;
  assert.equal(statusVal?.type, "string");
  assert.ok(statusVal.value.includes("cell=(120,62,-71)"), statusVal.value);
  assert.ok(statusVal.value.includes("riding=boat#450498"), statusVal.value);
  assert.equal(statusVal.value.includes("dirt"), false, `stale shore dirt leaked into mounted summary: ${statusVal.value}`);
  assert.equal(statusVal.value.includes("airborne"), false, statusVal.value);
  assert.equal(statusVal.value.includes("not_grounded"), false, statusVal.value);

  const visPose = readMinecraftVisibilityPose(bot);
  assert.deepEqual(visPose?.eye, { x: 120.5, y: 62.56 + 1.62, z: -70.5 });

  // Vehicle movement broadcasts wake visibility pose subscribers even without bot "move" events.
  const seam = readMinecraftVisibilitySeam(adapter);
  assert.ok(seam !== undefined);
  let poseWakeups = 0;
  const unsub = seam.subscribePose(() => {
    poseWakeups += 1;
  });
  boat.position = { x: 125.5, y: 62.56, z: -75.5 };
  bot.emit("entityMoved", boat);
  unsub();
  assert.equal(poseWakeups, 1, "entityMoved for bot.vehicle must wake visibility pose subscribers");
});
