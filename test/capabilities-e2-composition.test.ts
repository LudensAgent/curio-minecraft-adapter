/**
 * B10 E2: the real adapter owner (B05 actions, B04 snapshots), the real B08
 * spatial owner and the real B09 coordinator drive the capability surface.
 *
 * The SDK transport is the controlled action-owner fake, so this is not E4
 * physics evidence. It verifies that capabilities compose with the actual
 * owners rather than with a second map/pathfinder or a capability-local body.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  GENERATION,
  contextFor,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";
import { NAVIGATION_NOW, flatWorldObservations } from "./fixtures/navigation-fixtures.ts";
import {
  block,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";
import { CONFIG } from "./fixtures/fake-transport.ts";
import { createMinecraftAdapter } from "../src/index.ts";

const FLAT = {
  minX: -2,
  maxX: 4,
  minZ: -2,
  maxZ: 2,
  floorY: 63,
  airTop: 67,
} as const;

function floorBlocks() {
  const blocks = [];
  for (let x = FLAT.minX; x <= FLAT.maxX; x += 1) {
    for (let z = FLAT.minZ; z <= FLAT.maxZ; z += 1) {
      blocks.push(block("stone", { x, y: FLAT.floorY, z }));
    }
  }
  return blocks;
}

test("E2: capabilities.approach drives the real B09 coordinator and B05 actions", async () => {
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    blocks: floorBlocks(),
    entities: [
      {
        id: 2,
        name: "cow",
        type: "passive",
        isValid: true,
        position: { x: 2.5, y: 64, z: 0.5 },
        height: 1.3,
      },
    ],
  });
  const adapter = createMinecraftAdapter(CONFIG, {
    createBot: transport.createBot,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    worldGeneration: GENERATION,
  });
  await startActionAdapter(adapter, transport);
  const epoch = adapter.readEnvironmentIdentity().sourceEpoch;
  const harness = await createSpatialHarness({
    sourceEpoch: epoch,
    world: {
      worldId: "save-alpha",
      generation: GENERATION,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
    },
  });
  await harness.memory.initialize();
  try {
    const observed = await harness.memory.ingestSnapshot(
      snapshotOf(flatWorldObservations(FLAT), {
        sourceEpoch: epoch,
        worldIdentity: ADAPTER_WORLD_IDENTITY,
        capturedAt: NAVIGATION_NOW,
      })
    );
    assert.equal(observed.ok, true, JSON.stringify(observed));
    const live = await harness.memory.ingestSnapshot(
      adapter.captureSnapshot({ navigationSampleRadius: 2 })
    );
    assert.equal(live.ok, true, JSON.stringify(live));

    const navigation = createMinecraftNavigation({ body: adapter, spatial: harness.memory });
    const capabilities = createMinecraftCapabilities({
      body: adapter,
      navigation,
      worldGeneration: GENERATION,
    });
    const result = await capabilities.approach({
      delegationId: "e2-approach",
      target: { kind: "entity", entityId: 2, expectedName: "cow" },
      arrival: { kind: "near", radius: 1, metric: "horizontal" },
      budget: { maxWallTimeMs: 15_000, maxSegments: 8 },
    });
    assert.equal(result.status, "completed", `${result.status}/${result.stopReason}: ${result.summary}`);
    assert.equal(result.targetEvidence, "local_sensor");
    assert.equal(result.navigationStatus, "ARRIVED");
    assert.equal(result.targetEntityId, 2);
    assert.ok(result.position !== null);
    assert.ok(result.distanceToTarget !== null && result.distanceToTarget <= 2);
    assert.ok(result.actions.length >= 1);
    assert.equal(navigation.readDiagnostics().active, false);
  } finally {
    await adapter.shutdown();
    await harness.dispose();
  }
});

test("E2: capabilities.placeTorch uses real B05 placement and lands in the same spatial owner", async () => {
  const target = { x: 2, y: 64, z: 0 };
  const support = { x: 1, y: 64, z: 0 };
  const transport = createActionTransport({
    position: { x: 0.5, y: 64, z: 0.5 },
    blocks: [
      block("stone", support),
      block("air", target),
      block("stone", { x: 0, y: 63, z: 0 }),
      block("stone", { x: 1, y: 63, z: 0 }),
      block("stone", { x: 2, y: 63, z: 0 }),
      block("air", { x: 3, y: 64, z: 0 }),
      block("stone", { x: 3, y: 63, z: 0 }),
    ],
    items: [{ name: "torch", count: 2, slot: 36 }],
  });
  const adapter = createMinecraftAdapter(CONFIG, {
    createBot: transport.createBot,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    worldGeneration: GENERATION,
  });
  await startActionAdapter(adapter, transport);
  const epoch = adapter.readEnvironmentIdentity().sourceEpoch;
  const harness = await createSpatialHarness({
    sourceEpoch: epoch,
    world: {
      worldId: "save-alpha",
      generation: GENERATION,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
    },
  });
  await harness.memory.initialize();
  try {
    const capabilities = createMinecraftCapabilities({
      body: adapter,
      spatial: harness.memory,
      worldGeneration: GENERATION,
    });
    const result = await capabilities.placeTorch({
      position: target,
      support,
      face: "east",
      inventorySlot: 36,
      authorization: { edit: true },
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.placed, true);
    assert.equal(result.alreadySatisfied, false);
    assert.equal(result.consumed, 1);
    const placedReceipt = result.actions[0];
    assert.ok(placedReceipt !== undefined);
    const readBack = adapter.readBlocks([target]).facts[0];
    assert.equal(readBack.status, "observed");
    assert.equal(readBack.block, "torch");
    // The capability's placed block reaches the same B08 owner through its
    // own after-capture, not through a second map or an unrelated receipt.
    const ingested = await harness.memory.ingestSnapshot(
      adapter.captureSnapshot({ sampleCells: [target] })
    );
    assert.equal(ingested.ok, true, JSON.stringify(ingested));
    const context = contextFor(harness.memory);
    const window = await harness.memory.readWindow(
      {
        scope: context.spatialScope,
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-3d",
            frameRef: context.spatialScope.frameRef,
            min: [target.x, target.y, target.z],
            max: [target.x, target.y, target.z],
          },
        },
        fields: ["occupancy", "material"],
        limits: {
          maxElements: 4,
          maxPartitions: 2,
          maxSnapshotBytes: 100_000,
          maxResultBytes: 100_000,
          timeoutMs: 5000,
        },
      },
      context
    );
    const material = new Map(
      window.snapshot.elements.map((element) => [
        element.coordinates.join(","),
        element.material,
      ])
    );
    assert.equal(material.get(`${target.x},${target.y},${target.z}`), "torch");
  } finally {
    await adapter.shutdown();
    await harness.dispose();
  }
});
