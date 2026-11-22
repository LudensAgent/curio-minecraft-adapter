import assert from "node:assert/strict";
import test from "node:test";

import {
  captureMinecraftSnapshot,
  type CaptureMinecraftSnapshotInput,
  type MinecraftObservation,
} from "../src/perception/snapshot.ts";

const NOW = 1_700_000_000_000;
const BLOCK = (name: string, x: number, y: number, z: number) => ({
  name,
  position: { x, y, z },
});

function baseInput(
  overrides: Partial<CaptureMinecraftSnapshotInput> = {}
): CaptureMinecraftSnapshotInput {
  return {
    bot: {
      entity: {
        position: { x: 0.5, y: 64, z: 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
        yaw: 0.5,
        pitch: -0.2,
        onGround: true,
        height: 1.8,
      },
      health: 20,
      food: 20,
      foodSaturation: 5,
      oxygenLevel: 20,
      isAlive: true,
      inventory: { slots: Array.from({ length: 46 }, () => null) },
      entities: {},
      blockAt: (position) => BLOCK("stone", position.x, position.y, position.z),
      blockAtCursor: () => null,
      entityAtCursor: () => null,
    },
    onlineState: "online",
    capturedAt: NOW,
    captureId: "minecraft-mineflayer:1:1",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: "rev:1",
    worldIdentity: "world",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: null,
    ...overrides,
  };
}

function byKey(observations: readonly MinecraftObservation[]) {
  return new Map(observations.map((observation) => [observation.key, observation]));
}

test("game version keeps observed, configured, and unknown sources apart", () => {
  const configured = byKey(
    captureMinecraftSnapshot(baseInput({ observedGameVersion: null })).observations
  );
  assert.deepEqual(configured.get("environment.game_version")?.value, {
    type: "string",
    value: "1.20.1",
  });
  assert.deepEqual(configured.get("environment.game_version_source")?.value, {
    type: "enum",
    value: "configured",
    namespace: "minecraft",
  });

  const unknown = byKey(
    captureMinecraftSnapshot(
      baseInput({ observedGameVersion: null, configuredGameVersion: "" })
    ).observations
  );
  assert.equal(unknown.get("environment.game_version")?.status, "unknown");
  assert.equal("value" in (unknown.get("environment.game_version") ?? {}), false);
  assert.equal(unknown.has("environment.game_version_source"), false);

  const unknownDimension = byKey(
    captureMinecraftSnapshot(baseInput({ dimension: "unknown" })).observations
  );
  assert.equal(unknownDimension.get("environment.dimension")?.status, "unknown");
});

test("cursor samples distinguish a miss, an SDK failure, and a malformed payload", () => {
  const miss = byKey(captureMinecraftSnapshot(baseInput()).observations);
  assert.deepEqual(miss.get("view.target_block")?.value, {
    type: "enum",
    value: "none",
    namespace: "minecraft",
  });
  assert.deepEqual(miss.get("view.target_entity")?.value, {
    type: "enum",
    value: "none",
    namespace: "minecraft",
  });

  const blockFailure = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAtCursor: () => {
            throw new Error("world not ready");
          },
        },
      })
    ).observations
  );
  assert.equal(blockFailure.get("view.target_block")?.status, "unknown");

  const malformedBlock = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAtCursor: () => ({}),
        },
      })
    ).observations
  );
  assert.equal(malformedBlock.get("view.target_block")?.status, "unknown");

  const entityFailure = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entityAtCursor: () => {
            throw new Error("world not ready");
          },
        },
      })
    ).observations
  );
  assert.equal(entityFailure.get("view.target_entity")?.status, "unknown");

  const malformedEntity = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entityAtCursor: () => ({}),
        },
      })
    ).observations
  );
  assert.equal(malformedEntity.get("view.target_entity")?.status, "unknown");

  const primitiveEntity = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entityAtCursor: () => 42,
        },
      })
    ).observations
  );
  assert.equal(primitiveEntity.get("view.target_entity")?.status, "unknown");

  const hit = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entityAtCursor: () => ({
            id: 7,
            name: "zombie",
            position: { x: 0.5, y: 64, z: 2.5 },
          }),
        },
      })
    ).observations
  );
  assert.deepEqual(hit.get("view.target_entity")?.value, {
    type: "json",
    schemaId: "minecraft.entity_hit.v1",
    value: {
      entityId: "7",
      name: "zombie",
      position: { x: 0.5, y: 64, z: 2.5 },
    },
  });
  assert.deepEqual(hit.get("view.target_entity")?.subject, {
    kind: "entity",
    entityId: "7",
  });

  const anonymousHit = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entityAtCursor: () => ({ id: 9 }),
        },
      })
    ).observations
  );
  assert.deepEqual(anonymousHit.get("view.target_entity")?.value, {
    type: "json",
    schemaId: "minecraft.entity_hit.v1",
    value: { entityId: "9" },
  });
});

test("nearby block samples keep unsupported, unloaded, and malformed states apart", () => {
  const unsupported = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAt: undefined,
        },
      })
    ).observations
  );
  assert.equal(unsupported.get("world.support_block")?.status, "unknown");

  const throwing = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAt: () => {
            throw new Error("chunk missing");
          },
        },
      })
    ).observations
  );
  assert.equal(throwing.get("world.support_block")?.status, "unknown");
  assert.match(
    throwing.get("world.support_block")?.diagnostic ?? "",
    /chunk missing/
  );

  const malformed = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAt: () => ({}),
        },
      })
    ).observations
  );
  assert.equal(malformed.get("world.support_block")?.status, "unknown");

  const positionless = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAt: () => ({ name: "dirt" }),
        },
      })
    ).observations
  );
  assert.equal(positionless.get("world.support_block")?.status, "observed");
  assert.deepEqual(positionless.get("world.support_block")?.subject, {
    kind: "block",
    position: { x: 0, y: 63, z: 0 },
  });
  assert.deepEqual(positionless.get("world.support_block")?.value, {
    type: "string",
    value: "dirt",
  });
});

test("missing self position leaves body blocks unknown instead of inventing a cell", () => {
  const observations = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entity: {},
          entities: {
            visible: {
              id: 2,
              name: "cow",
              type: "passive",
              position: { x: 1, y: 64, z: 0 },
            },
          },
        },
      })
    ).observations
  );
  assert.equal(observations.get("self.position")?.status, "unknown");
  assert.equal(observations.get("world.entities.count")?.status, "unknown");
  assert.equal(observations.has("entity.2.name"), false);
  assert.equal(observations.get("self.velocity")?.status, "unknown");
  assert.equal(observations.get("self.yaw")?.status, "unknown");
  assert.equal(observations.get("self.pitch")?.status, "unknown");
  assert.equal(observations.get("self.on_ground")?.status, "unknown");
  assert.equal(observations.get("self.eye_position")?.status, "unknown");
  assert.equal(observations.get("world.support_block")?.status, "unknown");
  assert.equal(observations.get("world.body_cell_block")?.status, "unknown");
});

test("inventory samples keep empty, malformed, and item metadata bounded", () => {
  const slots: unknown[] = Array.from({ length: 46 }, () => null);
  slots[0] = 42;
  slots[1] = { name: "stone" };
  slots[2] = {
    name: "diamond_pickaxe",
    count: 1,
    durabilityUsed: 5,
    maxDurability: 1561,
    enchants: [{ name: "efficiency" }],
    customName: "Digger",
  };
  const observations = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          inventory: { slots },
        },
      })
    ).observations
  );
  assert.equal(observations.get("inventory.slot.0")?.status, "unknown");
  assert.equal(observations.get("inventory.slot.1")?.status, "unknown");
  assert.deepEqual(observations.get("inventory.slot.2")?.value, {
    type: "json",
    schemaId: "minecraft.inventory_slot.v1",
    value: {
      name: "diamond_pickaxe",
      count: 1,
      durabilityUsed: 5,
      maxDurability: 1561,
      enchanted: 1,
      customName: "Digger",
    },
  });
  assert.equal(observations.get("inventory.empty_slots")?.status, "unknown");
  assert.match(
    observations.get("inventory.empty_slots")?.diagnostic ?? "",
    /inventory slots could not be read/
  );

  const longSlots = Array.from({ length: 47 }, () => null);
  const truncated = captureMinecraftSnapshot(
    baseInput({
      bot: {
        ...(baseInput().bot as object),
        inventory: { slots: longSlots },
      },
    })
  );
  assert.equal(truncated.scope.truncated, true);
  assert.equal(truncated.completeness, "partial");
  assert.equal(byKey(truncated.observations).has("inventory.slot.46"), false);
});

test("entity samples skip malformed ids and positions and keep unknown fields explicit", () => {
  const observations = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entities: {
            a: { id: 1, name: "cow", type: "passive", position: { x: 1, y: 64, z: 0 } },
            b: { id: "2", name: "bad", type: "passive", position: { x: 1, y: 64, z: 0 } },
            c: { id: 3, name: "bad", type: "passive", position: { x: 1, y: 64 } },
            d: { id: 4, position: { x: 2, y: 64, z: 0 } },
          },
        },
      })
    ).observations
  );
  assert.equal(observations.get("entity.1.name")?.status, "observed");
  assert.equal(observations.get("entity.4.name")?.status, "unknown");
  assert.equal(observations.get("entity.4.type")?.status, "unknown");
  assert.equal(observations.has("entity.2.name"), false);
  assert.equal(observations.has("entity.3.name"), false);
});

test("the observation budget bounds entity sampling before the L5 batch limit", () => {
  const entities: Record<string, unknown> = {};
  for (let index = 0; index < 72; index += 1) {
    entities[String(index)] = {
      id: index,
      name: `mob_${index}`,
      type: "passive",
      position: { x: index / 10, y: 64, z: 0 },
    };
  }
  const snapshot = captureMinecraftSnapshot(
    baseInput({
      bot: {
        ...(baseInput().bot as object),
        entities,
      },
      options: { radius: 32, maxEntities: 64 },
    })
  );
  const entityIds = new Set(
    snapshot.observations
      .filter((observation) => observation.subject.kind === "entity")
      .map((observation) =>
        observation.subject.kind === "entity" ? observation.subject.entityId : ""
      )
  );
  assert.equal(entityIds.size, 64);
  assert.equal(snapshot.scope.truncated, true);
  assert.equal(snapshot.completeness, "partial");
});

test("a non-finite capture time is rejected at the module boundary", () => {
  assert.throws(
    () => captureMinecraftSnapshot(baseInput({ capturedAt: Number.NaN })),
    TypeError
  );
});

test("the default online state requires both online and a bot view", () => {
  const noBot = captureMinecraftSnapshot(baseInput({ bot: null }));
  assert.equal(noBot.onlineState, "unknown");
  assert.equal(noBot.completeness, "unavailable");
  assert.equal(noBot.dimension, "unknown");
});

test("malformed SDK shapes and explicit self identity are rejected without guesses", () => {
  assert.throws(() => captureMinecraftSnapshot(baseInput({ options: { radius: 33 } })), TypeError);
  assert.throws(() => captureMinecraftSnapshot(baseInput({ options: { maxEntities: 0 } })), TypeError);

  const partialBlock = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAtCursor: () => ({ name: "stone", position: { x: 1, y: 2 } }),
        },
      })
    ).observations
  );
  assert.equal(partialBlock.get("view.target_block")?.status, "unknown");

  const noDimension = byKey(
    captureMinecraftSnapshot(
      baseInput({ dimension: undefined as unknown as string })
    ).observations
  );
  assert.equal(noDimension.get("environment.dimension")?.status, "unknown");

  const arrayEntities = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entities: [],
        },
      })
    ).observations
  );
  assert.equal(arrayEntities.get("world.entities")?.status, "unknown");

  const emptyEntities = byKey(
    captureMinecraftSnapshot(baseInput()).observations
  );
  assert.deepEqual(emptyEntities.get("world.entities.count")?.value, {
    type: "number",
    value: 0,
  });

  const malformedEntitySnapshot = captureMinecraftSnapshot(
    baseInput({
        selfEntityId: 4,
        bot: {
          ...(baseInput().bot as object),
          entity: {
            id: 1.5,
            position: { x: 0.5, y: 64, z: 0.5 },
            velocity: { x: 0, y: 0, z: 0 },
            yaw: 0,
            pitch: 0,
            onGround: true,
          },
          entities: {
            self: {
              id: 4,
              name: "self",
              type: "player",
              position: { x: 0.5, y: 64, z: 0.5 },
            },
            fractional: {
              id: 5.5,
              name: "bad",
              type: "passive",
              position: { x: 0.5, y: 64, z: 0.5 },
            },
            primitive: 7,
            unnamed: {
              id: 6,
              name: "",
              position: { x: 0.5, y: 64, z: 0.5 },
            },
            duplicate: {
              id: 6,
              name: "duplicate",
              type: "passive",
              position: { x: 0.5, y: 64, z: 0.5 },
            },
          },
        },
      })
  );
  const malformedEntities = byKey(malformedEntitySnapshot.observations);
  assert.equal(malformedEntities.has("entity.4.name"), false);
  assert.equal(malformedEntities.has("entity.5.name"), false);
  assert.equal(malformedEntities.get("entity.6.name")?.status, "unknown");
  assert.equal(malformedEntities.get("entity.6.type")?.status, "unknown");
  assert.equal(malformedEntities.get("world.entities.count")?.status, "unknown");
  assert.equal(
    malformedEntitySnapshot.observations.filter(
      (observation) => observation.key === "entity.6.name"
    ).length,
    1
  );

  const malformedInventory = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          inventory: 42,
        },
      })
    ).observations
  );
  assert.equal(malformedInventory.get("inventory.slots")?.status, "unknown");

  const plainItem = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          inventory: {
            slots: [{ name: "stick", count: 2, enchants: [], customName: null }],
          },
        },
      })
    ).observations
  );
  assert.deepEqual(plainItem.get("inventory.slot.0")?.value, {
    type: "json",
    schemaId: "minecraft.inventory_slot.v1",
    value: { name: "stick", count: 2 },
  });

  const nonArraySlots = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          inventory: { slots: "none" },
        },
      })
    ).observations
  );
  assert.equal(nonArraySlots.get("inventory.slots")?.status, "unknown");

  const offlineWithBot = captureMinecraftSnapshot(
    baseInput({ onlineState: "offline" })
  );
  assert.equal(offlineWithBot.onlineState, "offline");
  assert.equal(offlineWithBot.completeness, "unavailable");
});

test("SDK errors keep bounded diagnostic causes instead of silent catch blocks", () => {
  const primitive = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAtCursor: () => {
            throw "boom";
          },
        },
      })
    ).observations
  );
  assert.equal(primitive.get("view.target_block")?.diagnostic, "boom");

  const hostile = {
    toString() {
      throw new Error("cannot stringify");
    },
  };
  const unprintable = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAt: () => {
            throw hostile;
          },
        },
      })
    ).observations
  );
  assert.equal(unprintable.get("world.support_block")?.diagnostic, "unknown error");
});

test("the SDK raycast precondition is unknown, not an empty view", () => {
  const zeroPitch = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entity: {
            position: { x: 0.5, y: 64, z: 0.5 },
            yaw: 0.5,
            pitch: 0,
            height: 1.8,
          },
        },
      })
    ).observations
  );
  for (const key of ["view.target_block", "view.target_entity"]) {
    assert.equal(zeroPitch.get(key)?.status, "unknown", key);
    assert.match(zeroPitch.get(key)?.diagnostic ?? "", /pitch 0/);
  }

  const zeroYaw = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entity: {
            position: { x: 0.5, y: 64, z: 0.5 },
            yaw: 0,
            pitch: -0.2,
            height: 1.8,
          },
        },
      })
    ).observations
  );
  assert.match(zeroYaw.get("view.target_block")?.diagnostic ?? "", /yaw 0/);

  const noHeight = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entity: {
            position: { x: 0.5, y: 64, z: 0.5 },
            yaw: 0.5,
            pitch: -0.2,
          },
        },
      })
    ).observations
  );
  assert.match(noHeight.get("view.target_block")?.diagnostic ?? "", /height/);

  const noEntity = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entity: null,
        },
      })
    ).observations
  );
  assert.match(noEntity.get("view.target_block")?.diagnostic ?? "", /entity/);

  const zeroHeight = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entity: {
            position: { x: 0.5, y: 64, z: 0.5 },
            yaw: 0.5,
            pitch: -0.2,
            height: 0,
          },
        },
      })
    ).observations
  );
  assert.match(zeroHeight.get("view.target_block")?.diagnostic ?? "", /height/);
});

test("missing cursor helpers stay unknown while the other cursor sample still works", () => {
  const withoutBlockCursor = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAtCursor: undefined,
        },
      })
    ).observations
  );
  assert.equal(withoutBlockCursor.get("view.target_block")?.status, "unknown");
  assert.equal(withoutBlockCursor.get("view.target_entity")?.status, "observed");

  const withoutEntityCursor = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          entityAtCursor: undefined,
        },
      })
    ).observations
  );
  assert.equal(withoutEntityCursor.get("view.target_entity")?.status, "unknown");
  assert.equal(withoutEntityCursor.get("view.target_block")?.status, "observed");
});

test("cursor block hit does not suppress full block_state sampling in nav ring or sampleCells", () => {
  const targetPos = { x: 1, y: 65, z: 0 };
  const blockWithProps = (name: string, x: number, y: number, z: number) => ({
    name,
    position: { x, y, z },
    getProperties: () => ({}),
  });
  const snapshot = captureMinecraftSnapshot(
    baseInput({
      bot: {
        ...(baseInput().bot as object),
        blockAt: (position) =>
          blockWithProps("stone", position.x, position.y, position.z),
        blockAtCursor: () => blockWithProps("stone", targetPos.x, targetPos.y, targetPos.z),
      },
      options: {
        navigationSampleRadius: 1,
        sampleCells: [targetPos],
      },
    })
  );
  const obs = byKey(snapshot.observations);
  assert.equal(obs.get("view.target_block")?.value?.type, "json");
  const navSample = obs.get(`world.nav_block.${targetPos.x},${targetPos.y},${targetPos.z}`);
  assert.equal(navSample?.value?.type, "json");
  if (navSample?.value?.type === "json") {
    assert.equal(navSample.value.schemaId, "minecraft.block_state.v1");
  }

  // Also verify explicit sampleCells without navigationSampleRadius still emits block_state.v1
  const exactOnly = byKey(
    captureMinecraftSnapshot(
      baseInput({
        bot: {
          ...(baseInput().bot as object),
          blockAt: (position) =>
            blockWithProps("stone", position.x, position.y, position.z),
          blockAtCursor: () => blockWithProps("stone", targetPos.x, targetPos.y, targetPos.z),
        },
        options: {
          sampleCells: [targetPos],
        },
      })
    ).observations
  );
  const exactSample = exactOnly.get(`world.sample_block.${targetPos.x},${targetPos.y},${targetPos.z}`);
  assert.equal(exactSample?.value?.type, "json");
  if (exactSample?.value?.type === "json") {
    assert.equal(exactSample.value.schemaId, "minecraft.block_state.v1");
  }
  const statusVal = exactOnly.get("self.status_summary")?.value;
  assert.equal(statusVal?.type, "string");
  if (statusVal?.type === "string") {
    assert.match(statusVal.value, /looking_at=stone@\(1,65,0\)/);
  }
});
