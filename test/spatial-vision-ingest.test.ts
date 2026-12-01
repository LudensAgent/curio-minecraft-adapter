import assert from "node:assert/strict";
import test from "node:test";

import { bindSpatialSourceContext, ingestVisionBatch } from "../src/spatial/memory.ts";
import {
  ADAPTER_OWNER_ID,
  ADAPTER_WORLD_IDENTITY,
  EPOCH,
  GENERATION,
  blockObservation,
  contextFor,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

test("vision indexes resource patches and local rescans only remove changed members", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const environmentRevision = "fixture-env:overworld";
  bindSpatialSourceContext(memory, EPOCH, environmentRevision, "overworld");
  const context = contextFor(memory);
  const search = () => memory.searchAnchors({ scope: context.spatialScope, category: "resource" }, context);
  const pivot = { x: 0, y: 64, z: 0 };
  const neighbor = { x: 3, y: 64, z: 0 };
  const hidden = { x: 1, y: 64, z: 0 };
  assert.equal((await memory.ingestSnapshot(snapshotOf([
    blockObservation(hidden, "diamond_ore", { origin: "local_sensor" }),
  ]))).accepted, 1);
  assert.deepEqual((await search()).anchors, []);

  const batch = {
    online: true,
    worldIdentity: ADAPTER_WORLD_IDENTITY,
    worldGeneration: GENERATION,
    ownerId: ADAPTER_OWNER_ID,
    dimension: "overworld",
    sourceEpoch: EPOCH,
    environmentRevision,
    gaps: 0,
  };
  const seen = await ingestVisionBatch(memory, {
    ...batch,
    surfaces: [pivot, neighbor].map((position) => ({
      position, name: "iron_ore", properties: null, observedAt: BASE_TIME + 1,
    })),
    air: [],
  });
  assert.equal(seen.surfacesAccepted, 2);
  assert.deepEqual((await search()).anchors.map(({ label, patchCount }) => [label, patchCount]), [["iron_ore", 2]]);

  const observedAt = BASE_TIME + 2;
  assert.equal((await memory.ingestSnapshot(snapshotOf([
    blockObservation(pivot, "diamond_ore", { origin: "local_sensor", observedAt }),
  ], { capturedAt: observedAt }))).accepted, 1);
  assert.deepEqual((await search()).anchors.map(({ label, patchCount, coordinates }) => [label, patchCount, coordinates]), [
    ["iron_ore", 1, [3, 64, 0]],
  ]);

  const cleared = await ingestVisionBatch(memory, {
    ...batch,
    surfaces: [],
    air: [{ position: neighbor, observedAt: BASE_TIME + 3 }],
  });
  assert.equal(cleared.airAccepted, 1);
  assert.deepEqual((await search()).anchors, []);

  const late = await ingestVisionBatch(memory, {
    ...batch,
    surfaces: [{ position: neighbor, name: "iron_ore", properties: null, observedAt }],
    air: [],
  });
  assert.equal(late.superseded, 1);
  assert.deepEqual((await search()).anchors, []);
});
