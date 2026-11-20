/**
 * P1: the owner-side visibility seam.
 *
 * The seam is package-internal; it exposes the current pose, the dimension
 * height bounds, one exact-cell read and a pose wakeup without leaking the
 * bot. The owner lifecycle and state guard are production code.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  readMinecraftVisibilityBlock,
  readMinecraftVisibilitySeam,
  type MinecraftVisibilityOwnerSeam,
} from "../src/perception/visibility-seam.ts";
import { createActionAdapter, createActionTransport } from "./fixtures/action-owner.ts";

function seamOf(adapter: object): MinecraftVisibilityOwnerSeam {
  const seam = readMinecraftVisibilitySeam(adapter);
  assert.ok(seam);
  return seam;
}

test("the seam is absent before the owner is online and reads no SDK state", async () => {
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    minY: -64,
    height: 384,
  });
  const adapter = createActionAdapter(transport, { worldGeneration: "gen-1" });
  const seam = seamOf(adapter);
  assert.equal(seam.readPose(), null);
  assert.equal(seam.readBlock({ x: 0, y: 64, z: 0 }).status, "unknown");

  const initialized = adapter.initialize();
  transport.bots[0]!.emit("spawn");
  await initialized;

  const pose = seam.readPose();
  assert.ok(pose);
  assert.deepEqual(pose.eye, { x: 0.5, y: 65.62, z: 0.5 });
  assert.equal(pose.yaw, 0);
  assert.equal(pose.pitch, 0);
  assert.deepEqual(pose.bounds, { minY: -64, height: 384 });
  assert.equal(pose.scope.dimension, "overworld");
  assert.equal(pose.scope.worldGeneration, "gen-1");
  assert.equal(pose.scope.sourceEpoch, 1);
  await adapter.shutdown();
  assert.equal(seam.readPose(), null);
});

test("the seam reads exact block state and the locked 1.20.1 shapes", async () => {
  const transport = createActionTransport({
    minY: -64,
    height: 384,
    blocks: [
      {
        name: "stone_slab",
        position: { x: 1, y: 64, z: 0 },
        stateId: 11083,
        diggable: true,
        boundingBox: "block",
        props: { type: "bottom", waterlogged: false },
        shapes: [[0, 0, 0, 1, 0.5, 1]],
      },
      {
        name: "modded_block",
        position: { x: 2, y: 64, z: 0 },
        stateId: 9000,
        diggable: true,
        boundingBox: "block",
        props: {},
      },
    ],
  });
  const adapter = createActionAdapter(transport);
  const seam = seamOf(adapter);
  const initialized = adapter.initialize();
  transport.bots[0]!.emit("spawn");
  await initialized;

  const slab = seam.readBlock({ x: 1, y: 64, z: 0 });
  assert.equal(slab.status, "observed");
  if (slab.status === "observed") {
    assert.equal(slab.name, "stone_slab");
    assert.equal(slab.stateId, 11083);
    assert.deepEqual(slab.properties, { type: "bottom", waterlogged: "false" });
    assert.deepEqual(slab.shapes, [[0, 0, 0, 1, 0.5, 1]]);
    assert.equal(typeof slab.observedAt, "number");
  }

  const unknownShape = seam.readBlock({ x: 2, y: 64, z: 0 });
  assert.equal(unknownShape.status, "observed");
  if (unknownShape.status === "observed") {
    assert.equal(unknownShape.shapes, null);
  }

  assert.deepEqual(seam.readBlock({ x: 9, y: 64, z: 9 }), {
    status: "not_loaded",
  });

  const bot = transport.bots[0]!;
  bot.blockAtThrows = true;
  const failed = seam.readBlock({ x: 1, y: 64, z: 0 });
  assert.equal(failed.status, "unknown");
  assert.match(failed.diagnostic ?? "", /blockAt failed/);
  await adapter.shutdown();
});

test("an incomplete pose or block view stays unknown instead of fabricating a fact", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport, { worldGeneration: "gen-1" });
  const seam = seamOf(adapter);

  assert.deepEqual(readMinecraftVisibilityBlock(null, { x: 0, y: 64, z: 0 }, 1), {
    status: "unknown",
    diagnostic: "the transport does not expose bot.blockAt",
  });
  assert.equal(
    readMinecraftVisibilityBlock({}, { x: 0, y: 64, z: 0 }, 1).status,
    "unknown"
  );

  const initialized = adapter.initialize();
  const bot = transport.bots[0]!;
  bot.emit("spawn");
  await initialized;

  const entity = bot.entity as Record<string, unknown>;
  const savedYaw = entity.yaw;
  entity.yaw = Number.NaN;
  assert.equal(seam.readPose(), null);
  entity.yaw = savedYaw;

  bot.game = { dimension: "overworld" };
  assert.equal(seam.readPose()?.bounds, null);
  bot.game = { dimension: "overworld", minY: -64, height: 384 };

  bot.setBlock({
    name: "stone",
    position: { x: 1, y: 64, z: 0 },
    stateId: 1,
    diggable: true,
    boundingBox: "block",
    props: {},
    shapes: [[0, 0, 0, 1, 1, 1]],
  });
  const stored = bot.blocks.get("1,64,0")!;
  stored.name = "";
  assert.equal(seam.readBlock({ x: 1, y: 64, z: 0 }).status, "unknown");

  stored.name = "stone";
  stored.getProperties = () => {
    throw new Error("properties unavailable");
  };
  const threw = seam.readBlock({ x: 1, y: 64, z: 0 });
  assert.equal(threw.status, "observed");
  if (threw.status === "observed") assert.equal(threw.properties, null);

  stored.getProperties = () =>
    ({ nested: { value: 1 } }) as unknown as Record<string, string>;
  const nested = seam.readBlock({ x: 1, y: 64, z: 0 });
  assert.equal(nested.status, "observed");
  if (nested.status === "observed") assert.equal(nested.properties, null);

  stored.getProperties = () => ({});
  stored.shapes = [[0, 0, 0]];
  const malformed = seam.readBlock({ x: 1, y: 64, z: 0 });
  assert.equal(malformed.status, "observed");
  if (malformed.status === "observed") assert.equal(malformed.shapes, null);

  stored.shapes = [[0, 0, 0, Number.NaN, 1, 1]];
  const nonFinite = seam.readBlock({ x: 1, y: 64, z: 0 });
  assert.equal(nonFinite.status, "observed");
  if (nonFinite.status === "observed") assert.equal(nonFinite.shapes, null);

  await adapter.shutdown();
});

test("malformed game bounds and block views stay explicit", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport, { worldGeneration: "gen-1" });
  const seam = seamOf(adapter);
  const initialized = adapter.initialize();
  const bot = transport.bots[0]!;
  bot.emit("spawn");
  await initialized;

  const entity = bot.entity as Record<string, unknown>;
  const savedEntity = bot.entity;
  bot.entity = null as unknown as typeof bot.entity;
  assert.equal(seam.readPose(), null);
  bot.entity = savedEntity;
  const savedPositionRecord = entity.position;
  entity.position = null as unknown as Record<string, unknown>;
  assert.equal(seam.readPose(), null);
  entity.position = savedPositionRecord;
  const positionRecord = entity.position as Record<string, unknown>;
  const savedX = positionRecord.x;
  positionRecord.x = Number.NaN;
  assert.equal(seam.readPose(), null);
  positionRecord.x = savedX;
  const savedPitch = entity.pitch;
  entity.pitch = Number.POSITIVE_INFINITY;
  assert.equal(seam.readPose(), null);
  entity.pitch = savedPitch;
  const savedEyeHeight = entity.eyeHeight;
  entity.eyeHeight = Number.NaN;
  assert.equal(seam.readPose(), null);
  entity.eyeHeight = savedEyeHeight;
  entity.eyeHeight = -1;
  assert.equal(seam.readPose(), null);
  entity.eyeHeight = 1.62;
  const savedPosition = entity.position;
  delete entity.position;
  assert.equal(seam.readPose(), null);
  entity.position = savedPosition;

  bot.game = { dimension: "overworld", minY: 0 };
  assert.equal(seam.readPose()?.bounds, null);
  bot.game = { dimension: "overworld", height: 256 };
  assert.equal(seam.readPose()?.bounds, null);
  bot.game = null as unknown as typeof bot.game;
  assert.equal(seam.readPose()?.bounds, null);
  bot.game = { dimension: "overworld", minY: 1.5, height: 384 };
  assert.equal(seam.readPose()?.bounds, null);
  bot.game = { dimension: "overworld", minY: 0, height: -1 };
  assert.equal(seam.readPose()?.bounds, null);
  bot.game = { dimension: "overworld", minY: -64, height: 384 };

  bot.setBlock({
    name: "stone",
    position: { x: 1, y: 64, z: 0 },
    stateId: 1,
    diggable: true,
    boundingBox: "block",
    props: { level: 3 },
    shapes: [[0, 0, 0, 1, 1, 1]],
  });
  const stored = bot.blocks.get("1,64,0")!;
  delete (stored as { getProperties?: unknown }).getProperties;
  const bare = seam.readBlock({ x: 1, y: 64, z: 0 });
  assert.equal(bare.status, "observed");
  if (bare.status === "observed") {
    assert.equal(bare.properties, null);
    assert.equal(bare.shapes?.length, 1);
  }

  const numeric = bot.blocks.get("1,64,0")!;
  numeric.getProperties = () => 42 as unknown as Record<string, number>;
  const nonRecord = seam.readBlock({ x: 1, y: 64, z: 0 });
  assert.equal(nonRecord.status, "observed");
  if (nonRecord.status === "observed") assert.equal(nonRecord.properties, null);
  numeric.getProperties = () => ({ level: 3 });
  numeric.stateId = Number.NaN;
  const read = seam.readBlock({ x: 1, y: 64, z: 0 });
  assert.equal(read.status, "observed");
  if (read.status === "observed") {
    assert.deepEqual(read.properties, { level: "3" });
    assert.equal(read.stateId, null);
  }

  numeric.name = 42 as unknown as string;
  assert.equal(seam.readBlock({ x: 1, y: 64, z: 0 }).status, "unknown");

  const originalBlockAt = bot.blockAt.bind(bot);
  bot.blockAt = () => 42;
  assert.equal(seam.readBlock({ x: 1, y: 64, z: 0 }).status, "unknown");
  bot.blockAt = () => undefined;
  assert.deepEqual(seam.readBlock({ x: 1, y: 64, z: 0 }), { status: "not_loaded" });
  bot.blockAt = originalBlockAt;

  await adapter.shutdown();
});

test("a pose wakeup follows the SDK move signal and stops after shutdown", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport, { worldGeneration: "gen-1" });
  const seam = seamOf(adapter);
  const initialized = adapter.initialize();
  const bot = transport.bots[0]!;
  bot.emit("spawn");
  await initialized;

  let wakes = 0;
  const unsubscribe = seam.subscribePose(() => {
    wakes += 1;
  });
  bot.emit("move", { x: 0, y: 64, z: 0 });
  assert.equal(wakes, 1);
  unsubscribe();
  bot.emit("move", { x: 0, y: 64, z: 0 });
  assert.equal(wakes, 1);

  let afterShutdown = 0;
  seam.subscribePose(() => {
    afterShutdown += 1;
  });
  await adapter.shutdown();
  bot.emit("move", { x: 0, y: 64, z: 0 });
  assert.equal(afterShutdown, 0);
});

test("the seam fails closed without a trusted generation or a known dimension", async () => {
  const noGeneration = createActionTransport();
  const unbound = createActionAdapter(noGeneration);
  const unboundSeam = seamOf(unbound);
  const unboundInit = unbound.initialize();
  noGeneration.bots[0]!.emit("spawn");
  await unboundInit;
  assert.equal(unboundSeam.readPose(), null);
  await unbound.shutdown();

  const unknownDimension = createActionTransport();
  const adapter = createActionAdapter(unknownDimension, {
    worldGeneration: "gen-1",
  });
  const seam = seamOf(adapter);
  const initialized = adapter.initialize();
  const bot = unknownDimension.bots[0]!;
  bot.game = { dimension: "unknown", minY: -64, height: 384 };
  bot.emit("spawn");
  await initialized;
  assert.equal(seam.readPose(), null);
  bot.game = { dimension: "overworld", minY: -64, height: 384 };
  bot.emit("game");
  assert.equal(seam.readPose()?.scope.dimension, "overworld");
  await adapter.shutdown();
});

test("the seam reduces synchronized entities to bounded nearest-first candidates", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport, { worldGeneration: "gen-1" });
  const seam = seamOf(adapter);
  const initialized = adapter.initialize();
  const bot = transport.bots[0]!;
  bot.emit("spawn");
  await initialized;

  bot.entities[2] = {
    id: 2,
    name: "zombie",
    type: "mob",
    isValid: true,
    position: { x: 0.5, y: 64, z: -5 },
    width: 0.6,
    height: 1.95,
  };
  bot.entities[3] = {
    id: 3,
    name: "cow",
    type: "animal",
    isValid: false,
    position: { x: 0.5, y: 64, z: -3 },
  };
  bot.entities[4] = {
    id: 4,
    name: "cow",
    type: "animal",
    isValid: true,
    position: { x: Number.NaN, y: 64, z: -4 },
  };
  bot.entities[5] = {
    id: 5,
    name: "ghast",
    type: "mob",
    isValid: true,
    position: { x: 0.5, y: 64, z: -8 },
  };
  bot.registry = {
    ...bot.registry,
    entitiesByName: { ghast: { width: 4, height: 4 } },
  };
  const snapshot = seam.readEntities();
  assert.equal(snapshot.truncated, false);
  assert.deepEqual(
    snapshot.candidates.map((candidate) => [candidate.entityId, candidate.name]),
    [
      [2, "zombie"],
      [5, "ghast"],
    ]
  );
  assert.equal(snapshot.candidates[0]?.height, 1.95);
  assert.equal(snapshot.candidates[1]?.height, 4);
  assert.equal(typeof snapshot.candidates[0]?.observedAt, "number");
  await adapter.shutdown();
});

test("the owner normalizes named sounds and the two ghast world events only", async () => {
  const transport = createActionTransport();
  const adapter = createActionAdapter(transport, {
    worldGeneration: "gen-1",
    now: () => 5_000,
  });
  const seam = seamOf(adapter);
  const initialized = adapter.initialize();
  const bot = transport.bots[0]!;
  bot.emit("spawn");
  await initialized;

  const signals: unknown[] = [];
  const unsubscribe = seam.subscribeSound((signal) => {
    signals.push(signal);
  });
  bot.emit(
    "soundEffectHeard",
    "minecraft:entity.ghast.scream",
    { x: 10, y: 64, z: -10 },
    1,
    1
  );
  bot.emit(
    "soundEffectHeard",
    "minecraft:entity.cow.ambient",
    null,
    1,
    1
  );
  bot.emit("hardcodedSoundEffectHeard", 0, "master", { x: 1, y: 64, z: 1 }, 1, 1);
  bot._client.emit("world_event", {
    effectId: 1015,
    location: { x: 40, y: 64, z: 0 },
  });
  bot._client.emit("world_event", {
    effectId: 1016,
    location: { x: 40, y: 64, z: 0 },
  });
  bot._client.emit("world_event", {
    effectId: 1000,
    location: { x: 40, y: 64, z: 0 },
  });
  bot._client.emit("world_event", {
    effectId: 1015,
    location: { x: Number.NaN, y: 64, z: 0 },
  });

  assert.deepEqual([...signals], [
    {
      kind: "named_sound",
      name: "minecraft:entity.ghast.scream",
      position: { x: 10, y: 64, z: -10 },
      volume: 1,
      pitch: 1,
      receivedAt: 5_000,
    },
    {
      kind: "named_sound",
      name: "minecraft:entity.cow.ambient",
      position: null,
      volume: 1,
      pitch: 1,
      receivedAt: 5_000,
    },
    {
      kind: "world_event",
      event: "ghast_warns",
      position: { x: 40, y: 64, z: 0 },
      receivedAt: 5_000,
    },
    {
      kind: "world_event",
      event: "ghast_shoots",
      position: { x: 40, y: 64, z: 0 },
      receivedAt: 5_000,
    },
    {
      kind: "world_event",
      event: "ghast_warns",
      position: null,
      receivedAt: 5_000,
    },
  ]);
  unsubscribe();
  bot.emit(
    "soundEffectHeard",
    "minecraft:entity.cow.ambient",
    { x: 1, y: 64, z: 1 },
    1,
    1
  );
  assert.equal(signals.length, 5);

  seam.subscribeSound((signal) => {
    signals.push(signal);
  });
  await adapter.shutdown();
  bot.emit(
    "soundEffectHeard",
    "minecraft:entity.cow.ambient",
    { x: 1, y: 64, z: 1 },
    1,
    1
  );
  assert.equal(signals.length, 5);
});

test("the entity reader bounds, filters and sizes synchronized candidates", async () => {
  const { readMinecraftVisibilityEntities } = await import(
    "../src/perception/visibility-seam.ts"
  );
  assert.deepEqual(readMinecraftVisibilityEntities(null, 1), {
    candidates: [],
    truncated: false,
  });
  assert.deepEqual(
    readMinecraftVisibilityEntities(
      { entity: { id: 1, position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0, eyeHeight: 1.62 } },
      1
    ),
    { candidates: [], truncated: false }
  );

  const entities: Record<string, unknown> = {
    self: {
      id: 1,
      name: "player",
      type: "player",
      isValid: true,
      position: { x: 0, y: 64, z: 0 },
    },
    invalid: 42,
    gone: {
      id: 3,
      name: "cow",
      type: "animal",
      isValid: false,
      position: { x: 1, y: 64, z: 0 },
    },
    zero: {
      id: 0,
      name: "cow",
      type: "animal",
      isValid: true,
      position: { x: 1, y: 64, z: 0 },
    },
    badPosition: {
      id: 4,
      name: "cow",
      type: "animal",
      isValid: true,
      position: { x: Number.NaN, y: 64, z: 0 },
    },
    noName: {
      id: 5,
      name: "",
      type: "animal",
      isValid: true,
      position: { x: 1, y: 64, z: 0 },
    },
    sized: {
      id: 6,
      name: "zombie",
      type: "mob",
      isValid: true,
      position: { x: 2, y: 64, z: 0 },
      width: 0.6,
      height: 1.95,
    },
    fallback: {
      id: 7,
      name: "ghast",
      type: "mob",
      isValid: true,
      position: { x: 3, y: 64, z: 0 },
      width: Number.NaN,
    },
    unsized: {
      id: 8,
      name: "unknown",
      type: 7,
      isValid: true,
      position: { x: 4, y: 64, z: 0 },
    },
  };
  const bot = {
    entity: {
      id: 1,
      position: { x: 0, y: 64, z: 0 },
      yaw: 0,
      pitch: 0,
      eyeHeight: 1.62,
    },
    entities,
    registry: { entitiesByName: { ghast: { width: 4, height: 4 } } },
  };
  const snapshot = readMinecraftVisibilityEntities(bot, 9_000);
  assert.equal(snapshot.truncated, false);
  assert.deepEqual(
    snapshot.candidates.map((candidate) => [
      candidate.entityId,
      candidate.name,
      candidate.height,
      candidate.type,
    ]),
    [
      [6, "zombie", 1.95, "mob"],
      [7, "ghast", 4, "mob"],
      [8, "unknown", null, null],
    ]
  );
  assert.equal(snapshot.candidates[0]?.observedAt, 9_000);

  const many: Record<string, unknown> = {};
  for (let id = 10; id < 270; id += 1) {
    many[String(id)] = {
      id,
      name: "cow",
      type: "animal",
      isValid: true,
      position: { x: id, y: 64, z: 0 },
      width: 1,
      height: 1,
    };
  }
  const bounded = readMinecraftVisibilityEntities(
    {
      entity: {
        id: 1,
        position: { x: 0, y: 64, z: 0 },
        yaw: 0,
        pitch: 0,
        eyeHeight: 1.62,
      },
      entities: many,
    },
    1
  );
  assert.equal(bounded.candidates.length, 256);
  assert.equal(bounded.truncated, true);
});

test("the entity reader handles missing self state, bad positions and ties", async () => {
  const { readMinecraftVisibilityEntities, readMinecraftVisibilityBlock } =
    await import("../src/perception/visibility-seam.ts");
  const sharedSelf = {
    id: 1,
    name: "player",
    type: "player",
    isValid: true,
    position: { x: 0, y: 64, z: 0 },
  };
  const snapshot = readMinecraftVisibilityEntities(
    {
      entity: sharedSelf,
      entities: {
        self: sharedSelf,
        badPosition: {
          id: 2,
          name: "cow",
          type: "animal",
          isValid: true,
          position: 42,
        },
        badId: {
          id: "three",
          name: "cow",
          type: "animal",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
        },
        tieA: {
          id: 4,
          name: "cow",
          type: "animal",
          isValid: true,
          position: { x: 5, y: 64, z: 0 },
          width: 1,
          height: 1,
        },
        tieB: {
          id: 3,
          name: "cow",
          type: "animal",
          isValid: true,
          position: { x: -5, y: 64, z: 0 },
          width: 1,
          height: 1,
        },
      },
      registry: { entitiesByName: "bad" },
    },
    1
  );
  assert.deepEqual(
    snapshot.candidates.map((candidate) => candidate.entityId),
    [3, 4]
  );

  const withoutEye = readMinecraftVisibilityEntities(
    {
      entity: null,
      entities: {
        a: {
          id: 6,
          name: "cow",
          type: "animal",
          isValid: true,
          position: { x: 1, y: 64, z: 0 },
          width: 1,
          height: 1,
        },
        b: {
          id: 5,
          name: "cow",
          type: "animal",
          isValid: true,
          position: { x: 2, y: 64, z: 0 },
          width: 1,
          height: 1,
        },
      },
    },
    1
  );
  assert.deepEqual(
    withoutEye.candidates.map((candidate) => candidate.entityId),
    [5, 6]
  );

  const thrown = readMinecraftVisibilityBlock(
    {
      blockAt: () => {
        throw "plain text";
      },
    },
    { x: 0, y: 64, z: 0 },
    1
  );
  assert.equal(thrown.status, "unknown");
  assert.equal(thrown.diagnostic, "block read failed");
});
