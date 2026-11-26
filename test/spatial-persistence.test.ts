import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";

import Database from "better-sqlite3";

import {
  createMinecraftSpatialMemory,
  type MinecraftSpatialMemory,
} from "../src/spatial/index.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  blockObservation,
  containerFact,
  contextFor,
  createSpatialHarness,
  EPOCH,
  GENERATION,
  SESSION_ID,
  snapshotOf,
  WORLD_ID,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

function observations() {
  const out = [];
  for (let x = 0; x < 3; x += 1) {
    out.push(
      blockObservation({ x, y: 63, z: 0 }, "stone", { observedAt: BASE_TIME }),
      blockObservation({ x, y: 64, z: 0 }, "air", { observedAt: BASE_TIME })
    );
  }
  return out;
}

function query(scope: ReturnType<MinecraftSpatialMemory["createScope"]>) {
  return {
    scope,
    target: {
      kind: "metric-window" as const,
      bounds: {
        kind: "bounds-3d" as const,
        frameRef: scope.frameRef,
        min: [0, 63, 0] as const,
        max: [2, 64, 0] as const,
      },
    },
    fields: ["occupancy", "material"] as const,
    limits: {
      maxElements: 100,
      maxPartitions: 10,
      maxSnapshotBytes: 1_000_000,
      maxResultBytes: 1_000_000,
      timeoutMs: 5_000,
    },
  };
}

test("strict session gating marks restored cells stale while retaining container anchors", async () => {
  const first = await createSpatialHarness();
  const databasePath = first.databasePath;
  let firstMemory: MinecraftSpatialMemory | null = first.memory;
  let second: MinecraftSpatialMemory | null = null;
  try {
    await first.memory.initialize();
    const ingested = await first.memory.ingestSnapshot(snapshotOf(observations()));
    assert.equal(ingested.ok, true, JSON.stringify(ingested));
    assert.ok(ingested.changedSections >= 1);
    const container = first.memory.ingestContainerFact(containerFact());
    assert.equal(container.outcome, "inserted", container.detail ?? "");
    const checkpoint = await first.memory.checkpoint();
    assert.equal(checkpoint.factsCommitted, true);
    const closed = await first.memory.close();
    assert.equal(closed.completed, true);
    firstMemory = null;

    second = createMinecraftSpatialMemory({
      databasePath,
      staleRestoredEvidence: true,
      sourceEpoch: EPOCH + 1,
      // Reuse the same configured prefix: the per-owner token must still make
      // restored evidence distinguishable from a current session.
      sessionId: SESSION_ID,
      world: {
        worldId: WORLD_ID,
        generation: GENERATION,
        adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
      },
    });
    await second.initialize();
    const context = contextFor(second, "overworld");
    const read = await second.readWindow(query(context.spatialScope), context);
    assert.equal(read.snapshot.elements.length, 6);
    assert.equal(read.snapshot.coverage.complete, false);
    assert.equal(read.snapshot.coverage.observedEmpty, 0);
    assert.equal(read.snapshot.coverage.observedOccupied, 0);
    assert.equal(read.snapshot.coverage.unknown, 6);
    assert.equal(read.snapshot.observedAt, BASE_TIME);
    assert.ok(
      read.snapshot.elements.every((element) => element.state === "partial")
    );
    assert.ok(
      read.snapshot.coverage.gaps.some((gap) =>
        gap.detail?.includes("stale evidence")
      )
    );

    const anchors = second.readContainerAnchors();
    assert.equal(anchors.items.length, 1);
    assert.equal(anchors.items[0]?.externalRef, "overworld:4,64,4");
    assert.equal(anchors.items[0]?.observedAt, BASE_TIME);

    const refreshed = await second.ingestSnapshot(
      snapshotOf(
        [
          blockObservation({ x: 0, y: 64, z: 0 }, "stone", {
            observedAt: BASE_TIME + 60_000,
          }),
        ],
        { sourceEpoch: EPOCH + 1, capturedAt: BASE_TIME + 60_000 }
      )
    );
    assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
    const reread = await second.readWindow(query(context.spatialScope), context);
    const cell = reread.snapshot.elements.find(
      (element) => element.coordinates.join(",") === "0,64,0"
    );
    assert.equal(cell?.state, "occupied");
    assert.notEqual(cell?.version, undefined);
    const untouched = reread.snapshot.elements.find(
      (element) => element.coordinates.join(",") === "1,64,0"
    );
    assert.equal(untouched?.state, "partial");
    assert.equal(reread.snapshot.coverage.observedOccupied, 1);
    assert.equal(reread.snapshot.coverage.unknown, 5);
    const closedSecond = await second.close();
    assert.equal(closedSecond.completed, true);
    second = null;
  } finally {
    if (firstMemory !== null) await firstMemory.close();
    if (second !== null) await second.close();
    await rm(first.directory, { recursive: true, force: true });
  }
});

test("an uncheckpointed observation is not claimed as persisted on close", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(observations()));
    const closed = await harness.memory.close();
    assert.equal(closed.completed, true);
    assert.equal(closed.dirty, true);
    assert.equal(closed.lastConfirmedCheckpointId, null);
  } finally {
    await harness.dispose();
  }
});


test("a failed section load blocks only that section and still accepts a new one", async () => {
  const first = await createSpatialHarness();
  const databasePath = first.databasePath;
  let second: MinecraftSpatialMemory | null = null;
  try {
    await first.memory.initialize();
    await first.memory.ingestSnapshot(snapshotOf(observations()));
    await first.memory.checkpoint();
    await first.memory.close();

    const database = new Database(databasePath);
    try {
      database
        .prepare("UPDATE spatial_sections SET payload = 'broken' WHERE dimension = 'overworld'")
        .run();
    } finally {
      database.close();
    }

    second = createMinecraftSpatialMemory({
      databasePath,
      sourceEpoch: EPOCH + 1,
      // Reuse the same configured prefix: the per-owner token must still make
      // restored evidence distinguishable from a current session.
      sessionId: SESSION_ID,
      world: {
        worldId: WORLD_ID,
        generation: GENERATION,
        adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
      },
    });
    await second.initialize();
    const report = await second.ingestSnapshot(
      snapshotOf(
        [
          blockObservation({ x: 0, y: 64, z: 0 }, "stone", {
            observedAt: BASE_TIME + 40_000,
          }),
          blockObservation({ x: 100, y: 64, z: 100 }, "stone", {
            observedAt: BASE_TIME + 40_000,
          }),
        ],
        { sourceEpoch: EPOCH + 1, capturedAt: BASE_TIME + 40_000 }
      )
    );
    assert.equal(report.ok, false);
    assert.equal(report.accepted, 1);
    assert.equal(report.rejected, 1);
    assert.equal(report.rejections[0]?.code, "residency_unavailable");
    assert.equal(report.changedSections, 1);
    await second.close();
    second = null;
  } finally {
    if (second !== null) await second.close();
    await first.dispose();
  }
});
