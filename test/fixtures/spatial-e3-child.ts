/**
 * E3 child process: write a checkpoint in one process, read it back in
 * another. The parent never opens the database, so a successful read proves
 * independent-process recovery rather than shared in-memory state.
 */

import { createMinecraftSpatialMemory } from "../../src/spatial/index.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  blockObservation,
  containerFact,
  GENERATION,
  SESSION_ID,
  snapshotOf,
  WORLD_ID,
} from "./spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

const [mode, databasePath] = process.argv.slice(2);
if ((mode !== "write" && mode !== "read") || databasePath === undefined) {
  throw new Error("usage: spatial-e3-child.ts <write|read> <databasePath>");
}

function world() {
  return {
    worldId: WORLD_ID,
    generation: GENERATION,
    adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
  };
}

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

if (mode === "write") {
  const memory = createMinecraftSpatialMemory({
    databasePath,
    sourceEpoch: 3,
    sessionId: SESSION_ID,
    world: world(),
  });
  await memory.initialize();
  const ingested = await memory.ingestSnapshot(snapshotOf(observations()));
  const anchored = memory.ingestContainerFact(containerFact());
  const checkpoint = await memory.checkpoint();
  const closed = await memory.close();
  process.stdout.write(
    JSON.stringify({
      accepted: ingested.accepted,
      sections: ingested.changedSections,
      anchor: anchored.outcome,
      checkpoint: checkpoint.checkpointId,
      factsCommitted: checkpoint.factsCommitted,
      completed: closed.completed,
      dirty: closed.dirty,
    })
  );
} else {
  const memory = createMinecraftSpatialMemory({
    databasePath,
    sourceEpoch: 4,
    sessionId: "session-b",
    world: world(),
  });
  await memory.initialize();
  const scope = memory.createScope("overworld");
  const context = {
    scope: { type: "world" as const, worldId: WORLD_ID },
    spatialScope: scope,
  };
  const read = await memory.readWindow(
    {
      scope,
      target: {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef: scope.frameRef,
          min: [0, 63, 0],
          max: [2, 64, 0],
        },
      },
      fields: ["occupancy", "material"],
      limits: {
        maxElements: 100,
        maxPartitions: 10,
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 1_000_000,
        timeoutMs: 5_000,
      },
    },
    context
  );
  const anchors = memory.readContainerAnchors();
  const closed = await memory.close();
  process.stdout.write(
    JSON.stringify({
      elements: read.snapshot.elements.length,
      observedAt: read.snapshot.observedAt,
      complete: read.snapshot.coverage.complete,
      unknown: read.snapshot.coverage.unknown,
      states: [...new Set(read.snapshot.elements.map((element) => element.state))],
      anchors: anchors.items.map((item) => ({
        ref: item.externalRef,
        observedAt: item.observedAt,
      })),
      completed: closed.completed,
      dirty: closed.dirty,
    })
  );
}
