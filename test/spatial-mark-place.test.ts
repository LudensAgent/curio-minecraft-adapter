import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { readContractDefinition, validateDataValue } from "@ludensagent/capabilities/validation/contracts";
import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { createCapabilityBody, type CapabilityBody } from "./fixtures/capability-body.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  blockObservation,
  createSpatialHarness,
  GENERATION,
  snapshotOf,
  WORLD_ID,
} from "./fixtures/spatial-fixtures.ts";

function spatialMarkPlaceTemplate(
  body: CapabilityBody,
  capability: ReturnType<typeof createMinecraftCapabilities>
) {
  const { ownerId, ...environment } = body.readEnvironmentIdentity();
  assert.ok(ownerId !== undefined);
  const template = createMinecraftBaseTemplates({
    actions: {
      ...body.actions,
      async moveStep() {
        assert.fail("spatial.mark_place must never move the player");
      },
      async digBlock() {
        assert.fail("spatial.mark_place must never dig blocks");
      },
      async placeBlock() {
        assert.fail("spatial.mark_place must never place blocks");
      },
    },
    capabilities: () => capability,
    environment: () => ({ ...environment, ownerId, worldGeneration: GENERATION }),
  }).find((entry) => entry.implementationId === "minecraft.base.spatial_mark_place");
  assert.ok(template);
  return template;
}

async function readMarkPlaceContract(kind: "input" | "output") {
  const asset: unknown = JSON.parse(
    await readFile(
      new URL(
        `../assets/contracts/minecraft-java-1.20.1/spatial-mark-place.${kind}.contract.json`,
        import.meta.url
      ),
      "utf8"
    )
  );
  return readContractDefinition(asset, {
    id: `ludens.minecraft.java.contract.spatial.mark_place.${kind}`,
    version: "1",
  });
}

test("spatial.mark_place saves, updates, queries, persists across reopen, survives block scans, and removes waypoints", async (t) => {
  const harness = await createSpatialHarness();
  t.after(harness.dispose);
  await harness.memory.initialize();

  let nowMs = 1_700_000_000_000;
  const body = createCapabilityBody({
    dimension: "the_nether",
    position: { x: -70.4, y: 55.0, z: -110.2 },
    worldIdentity: ADAPTER_WORLD_IDENTITY,
  });
  const capability = createMinecraftCapabilities({
    body,
    spatial: harness.memory,
    worldGeneration: GENERATION,
    now: () => (nowMs += 100),
  });
  const template = spatialMarkPlaceTemplate(body, capability);
  const inputContract = await readMarkPlaceContract("input");
  const outputContract = await readMarkPlaceContract("output");

  // 1. Save at current feet with note via Base template (validates input & output contracts)
  const createInput = {
    name: "玄武岩中继点",
    note: "west end of basalt bridge toward fortress",
  };
  validateDataValue(inputContract.input, createInput, "spatial.mark_place input");
  const created = await template.invoke({
    operationId: "op-mark-1",
    inputs: createInput,
    reservedEffects: [],
  });
  validateDataValue(outputContract.output, created.output, "spatial.mark_place output");
  const createdOut = created.output as Record<string, unknown>;
  assert.equal(createdOut.status, "completed");
  assert.equal(createdOut.outcome, "created");
  assert.equal(createdOut.persisted, true);
  assert.deepEqual(createdOut.position, {
    x: -71,
    y: 55,
    z: -111,
  });

  // 2. Save a second waypoint at an explicit position
  const explicit = await capability.markPlace({
    name: "nether_fortress_gate",
    position: { x: -152.9, y: 54.1, z: -154.2 },
    note: "fortress brick archway",
  });
  assert.equal(explicit.status, "completed");
  assert.equal(explicit.outcome, "created");
  assert.deepEqual(explicit.position, { x: -153, y: 54, z: -155 });

  // 3. Subsequent block observation at the exact same cell must NOT revoke the waypoint
  await harness.memory.ingestSnapshot(
    snapshotOf(
      [
        blockObservation({ x: -71, y: 55, z: -111 }, "air", {
          observedAt: nowMs + 50,
        }),
        blockObservation({ x: -153, y: 54, z: -155 }, "basalt", {
          observedAt: nowMs + 50,
        }),
      ],
      { dimension: "the_nether", capturedAt: nowMs + 50 }
    )
  );

  // 4. Query via spatial.query(category="place") — matches both label and note
  const byPlace = await capability.querySpatial({
    mode: "anchors",
    category: "place",
  });
  assert.equal(byPlace.status, "completed");
  assert.equal(byPlace.anchors.length, 2);
  const relay = byPlace.anchors.find((a) => a.label === "玄武岩中继点");
  assert.ok(relay);
  assert.equal(relay.origin, "self_placed");
  assert.equal(relay.note, "west end of basalt bridge toward fortress");
  assert.deepEqual(relay.position, { x: -71, y: 55, z: -111 });

  const byNote = await capability.querySpatial({
    mode: "anchors",
    category: "place",
    query: "archway",
  });
  assert.equal(byNote.anchors.length, 1);
  assert.equal(byNote.anchors[0]?.label, "nether_fortress_gate");

  // 5. Update existing waypoint moves coordinates and updates note
  const updated = await capability.markPlace({
    name: "nether_fortress_gate",
    position: { x: -150, y: 54, z: -154 },
    note: "updated blaze staircase entry",
  });
  assert.equal(updated.status, "completed");
  assert.equal(updated.outcome, "updated");
  assert.deepEqual(updated.position, { x: -150, y: 54, z: -154 });
  assert.equal(updated.note, "updated blaze staircase entry");

  // 6. Cold SQLite close & reopen preserves waypoints and still resists block scans
  await harness.memory.close();
  const reopened = createMinecraftSpatialMemory({
    databasePath: harness.databasePath,
    world: {
      worldId: WORLD_ID,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
      generation: GENERATION,
    },
    sourceEpoch: 2,
    gameVersion: "1.20.1",
  });
  try {
    await reopened.initialize();
    const reopenedCap = createMinecraftCapabilities({
      body,
      spatial: reopened,
      worldGeneration: GENERATION,
      now: () => (nowMs += 100),
    });

    await reopened.ingestSnapshot(
      snapshotOf(
        [
          blockObservation({ x: -150, y: 54, z: -154 }, "air", {
            observedAt: nowMs + 50,
          }),
        ],
        { dimension: "the_nether", capturedAt: nowMs + 50 }
      )
    );

    const afterReopen = await reopenedCap.querySpatial({
      mode: "anchors",
      category: "place",
    });
    assert.equal(afterReopen.anchors.length, 2);
    const gate = afterReopen.anchors.find((a) => a.label === "nether_fortress_gate");
    assert.ok(gate);
    assert.deepEqual(gate.position, { x: -150, y: 54, z: -154 });
    assert.equal(gate.note, "updated blaze staircase entry");

    // 7. Remove waypoint -> gone from spatial.query; removing again -> blocked / not_found
    const removed = await reopenedCap.markPlace({
      name: "nether_fortress_gate",
      action: "remove",
    });
    assert.equal(removed.status, "completed");
    assert.equal(removed.outcome, "removed");
    assert.equal(removed.persisted, true);

    const missing = await reopenedCap.markPlace({
      name: "nether_fortress_gate",
      action: "remove",
    });
    assert.equal(missing.status, "blocked");
    assert.equal(missing.stopReason, "waypoint_not_found");
    assert.equal(missing.outcome, "not_found");

    // 8. Re-setting a removed waypoint resurrects it cleanly
    const resurrected = await reopenedCap.markPlace({
      name: "nether_fortress_gate",
      position: { x: -151, y: 55, z: -153 },
      note: "re-marked",
    });
    assert.equal(resurrected.status, "completed");
    assert.equal(resurrected.outcome, "created");
    const afterResurrect = await reopenedCap.querySpatial({
      mode: "anchors",
      category: "place",
      query: "nether_fortress_gate",
    });
    assert.equal(afterResurrect.anchors.length, 1);
    assert.deepEqual(afterResurrect.anchors[0]?.position, { x: -151, y: 55, z: -153 });
  } finally {
    await reopened.close();
  }
});

test("spatial.mark_place rejects invalid inputs and blocks on missing spatial memory or unreadable feet", async (t) => {
  const harness = await createSpatialHarness();
  t.after(harness.dispose);
  await harness.memory.initialize();

  const body = createCapabilityBody({
    dimension: "overworld",
    position: { x: 10, y: 64, z: 20 },
  });
  const capability = createMinecraftCapabilities({
    body,
    spatial: harness.memory,
    worldGeneration: GENERATION,
  });

  const invalidCases: ReadonlyArray<{
    readonly label: string;
    readonly request: Record<string, unknown>;
  }> = [
    { label: "empty name", request: { name: "   " } },
    { label: "name > 64 chars", request: { name: "a".repeat(65) } },
    { label: "invalid action", request: { name: "home", action: "delete" } },
    { label: "note > 200 chars", request: { name: "home", note: "n".repeat(201) } },
    { label: "non-string note", request: { name: "home", note: 123 } },
    {
      label: "non-finite position",
      request: { name: "home", position: { x: Number.NaN, y: 64, z: 0 } },
    },
  ];
  for (const row of invalidCases) {
    const res = await capability.markPlace(row.request as never);
    assert.equal(res.status, "rejected", row.label);
    assert.equal(res.stopReason, "invalid_input", row.label);
    assert.equal(res.outcome, "rejected", row.label);
  }

  // Unavailable spatial memory -> blocked
  const noSpatial = createMinecraftCapabilities({
    body,
    worldGeneration: GENERATION,
  });
  const unavailable = await noSpatial.markPlace({ name: "home" });
  assert.equal(unavailable.status, "blocked");
  assert.equal(unavailable.stopReason, "spatial_memory_unavailable");

  // Unreadable feet without explicit position -> blocked
  const baseNoFeet = createCapabilityBody({
    dimension: "overworld",
    position: { x: 10, y: 64, z: 20 },
    worldIdentity: ADAPTER_WORLD_IDENTITY,
  });
  const noFeetBody: CapabilityBody = {
    ...baseNoFeet,
    captureSnapshot: (opts) => {
      const snap = baseNoFeet.captureSnapshot(opts);
      return {
        ...snap,
        observations: snap.observations.filter((obs) => obs.key !== "self.position"),
      };
    },
  };
  const noFeetCap = createMinecraftCapabilities({
    body: noFeetBody,
    spatial: harness.memory,
    worldGeneration: GENERATION,
  });
  const unreadable = await noFeetCap.markPlace({ name: "home" });
  assert.equal(unreadable.status, "blocked");
  assert.equal(unreadable.stopReason, "position_unreadable");

  // Uninitialized / closed spatial memory -> blocked (not invalid_input)
  await harness.memory.close();
  const closedRes = await capability.markPlace({ name: "home" });
  assert.equal(closedRes.status, "blocked");
  assert.equal(closedRes.stopReason, "spatial_memory_unavailable");
  assert.equal(closedRes.outcome, "blocked");
});
