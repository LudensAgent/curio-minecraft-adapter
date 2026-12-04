import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import type { MinecraftCapabilitySpatialPort } from "../src/capabilities/types.ts";
import type { MinecraftObservation } from "../src/perception/snapshot.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import {
  blockObservation,
  contextFor,
  createSpatialHarness,
  EPOCH,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

function entityObservation(
  entityId: string,
  propertyName: "entity.name" | "entity.position" | "entity.barrier",
  value: MinecraftObservation["value"],
  observedAt: number
): MinecraftObservation {
  const key = `entity.${entityId}.${propertyName.replace(/^entity\./, "")}`;
  return Object.freeze({
    key,
    subject: { kind: "entity" as const, entityId },
    property: { namespace: "minecraft" as const, name: propertyName },
    status: "observed" as const,
    value,
    origin: "local_sensor" as const,
    observedAt,
    method: "fixture",
    evidenceRef: key,
  });
}

test("ingestSnapshot remembers observed end crystals, queries them, and clears them when gone", async (t) => {
  const harness = await createSpatialHarness();
  t.after(harness.dispose);
  await harness.memory.initialize();

  const capturedAt = BASE_TIME + 10;
  const snapshot = snapshotOf(
    [
      blockObservation({ x: 0, y: 79, z: 0 }, "obsidian", { observedAt: capturedAt }),
      entityObservation("1", "entity.name", { type: "string", value: "end_crystal" }, capturedAt),
      entityObservation("1", "entity.position", {
        type: "json",
        schemaId: "minecraft.vec3.v1",
        value: { x: 0, y: 80, z: 0 },
      }, capturedAt),
      entityObservation("2", "entity.name", { type: "string", value: "minecraft:ender_crystal" }, capturedAt),
      entityObservation("2", "entity.position", {
        type: "json",
        schemaId: "minecraft.vec3.v1",
        value: { x: 10.9, y: 79.2, z: -3.4 },
      }, capturedAt),
      entityObservation("2", "entity.barrier", {
        type: "json",
        schemaId: "minecraft.entity_barrier.v1",
        value: { label: "iron_bars", position: { x: 9, y: 79, z: -4 } },
      }, capturedAt),
    ],
    { dimension: "the_end", capturedAt }
  );
  const report = await harness.memory.ingestSnapshot(snapshot);
  assert.equal(report.ok, true, JSON.stringify(report));

  const remembered = harness.memory.listRememberedEndCrystals("the_end");
  assert.equal(remembered.length, 2);
  const bare = remembered.find((crystal) => crystal.position.x === 0);
  assert.deepEqual(bare?.position, { x: 0, y: 80, z: 0 });
  assert.equal(bare?.note, undefined);
  const caged = remembered.find((crystal) => crystal.position.x === 10);
  assert.deepEqual(caged?.position, { x: 10, y: 79, z: -4 });
  assert.equal(caged?.note, "behind=iron_bars@(9,79,-4)");

  const context = contextFor(harness.memory, "the_end");
  for (const query of ["crystal", "end_crystal", "ender_crystal", "水晶", "末地水晶"]) {
    const result = await harness.memory.searchAnchors(
      { scope: context.spatialScope, query },
      context
    );
    const labels = result.anchors.map((anchor) => anchor.label);
    assert.equal(labels.filter((label) => label === "end_crystal").length, 2, `${query}: ${JSON.stringify(labels)}`);
  }

  assert.equal(
    await harness.memory.markEndCrystalGone("the_end", { x: 0, y: 80, z: 0 }, BASE_TIME + 20),
    true
  );
  const remaining = harness.memory.listRememberedEndCrystals("the_end");
  assert.equal(remaining.length, 1);
  assert.deepEqual(remaining[0]?.position, { x: 10, y: 79, z: -4 });
  assert.equal(
    await harness.memory.markEndCrystalGone("the_end", { x: 0, y: 80, z: 0 }, BASE_TIME + 30),
    false,
    "an already-gone crystal is not marked twice"
  );

  await harness.memory.close();
  const reopened = createMinecraftSpatialMemory({ ...harness.config, sourceEpoch: EPOCH + 1 });
  try {
    await reopened.initialize();
    const restored = reopened.listRememberedEndCrystals("the_end");
    assert.equal(restored.length, 1, "the gone crystal stays gone across restart");
    assert.deepEqual(restored[0]?.position, { x: 10, y: 79, z: -4 });
    assert.equal(restored[0]?.note, "behind=iron_bars@(9,79,-4)");
  } finally {
    await reopened.close();
  }
});

test("entity.observe accepts 96 blocks, rejects 97, and surfaces remembered crystals without fake entity ids", () => {
  const liveCrystal = { id: 42, type: "mob", name: "end_crystal", position: { x: 80.5, y: 64, z: 0.5 } };
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [liveCrystal],
  });
  const queriedDimensions: string[] = [];
  const spatial: MinecraftCapabilitySpatialPort = {
    ingestSnapshot: async () => ({ ok: true }),
    listRememberedEndCrystals: (dim) => {
      queriedDimensions.push(dim);
      return [
        { position: { x: 80, y: 64, z: 0 }, observedAt: BASE_TIME },
        { position: { x: 20, y: 64, z: 0 }, observedAt: BASE_TIME, note: "behind=iron_bars@(19,64,0)" },
        { position: { x: 0, y: 64, z: 200 }, observedAt: BASE_TIME },
      ];
    },
  };
  const capability = createMinecraftCapabilities({ body, spatial });

  const accepted = capability.observeEntities({ maxDistance: 96, filterType: "all" });
  assert.equal(accepted.status, "completed", accepted.summary);
  assert.equal(accepted.entities.length, 1, "only the live crystal is a real entity");
  assert.equal(accepted.entities[0]?.entityId, 42);
  assert.equal(accepted.entities[0]?.name, "end_crystal");
  assert.deepEqual(queriedDimensions, ["overworld"]);
  assert.match(accepted.summary, /remembered_end_crystals/);
  assert.match(accepted.summary, /end_crystal@\(20,64,0\) 19\.5m \[behind=iron_bars@\(19,64,0\)\]/);
  assert.doesNotMatch(accepted.summary, /end_crystal@\(80,64,0\)/, "live crystal is not repeated");
  assert.doesNotMatch(accepted.summary, /end_crystal@\(0,64,200\)/, "crystals beyond 96m are omitted");

  const rejected = capability.observeEntities({ maxDistance: 97 });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.stopReason, "invalid_input");
  assert.deepEqual(rejected.entities, []);
});

test("entity.shoot clears a destroyed end crystal from spatial memory", async () => {
  let arrows = 4;
  const removals: Array<{ dim: string; position: { x: number; y: number; z: number }; observedAt?: number }> = [];
  const body = createCapabilityBody({
    entities: [{ id: 7, type: "mob", name: "end_crystal", position: { x: 5.5, y: 66, z: 0.5 } }],
    slots: [{ slot: 36, name: "bow", count: 1 }, { slot: 9, name: "arrow", count: 4 }],
    use(item) {
      assert.equal(item, "bow");
      arrows -= 1;
      body.addItem("arrow", arrows, 9);
      if (arrows === 2) body.removeEntity(7);
      return "completed";
    },
  });
  const spatial: MinecraftCapabilitySpatialPort = {
    ingestSnapshot: async () => ({ ok: true }),
    markEndCrystalGone: async (dim, position, observedAt) => {
      removals.push({ dim, position, observedAt });
      return true;
    },
  };
  const result = await createMinecraftCapabilities({
    spatial,
    body: {
      ...body,
      captureSnapshot(options) {
        const snapshot = body.captureSnapshot(options);
        return { ...snapshot, checkedEntityTracked: arrows !== 2 };
      },
    },
  }).shootEntity({
    delegationId: "crystal-shot",
    entityId: 7,
    expectedName: "minecraft:end_crystal",
    weapon: { item: "bow" },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.targetRemoved, true);
  assert.equal(result.shotsFired, 2);
  assert.equal(removals.length, 1, "destroying the crystal is reported once");
  assert.equal(removals[0]?.dim, "overworld");
  assert.deepEqual(removals[0]?.position, { x: 5, y: 66, z: 0 });
});
