#!/usr/bin/env node
/**
 * B08 offline spatial benchmark.
 *
 * This measures the adapter/port state machine over synthetic B04-shaped
 * observations. It does not measure a live Minecraft server or Mineflayer hot
 * path; those remain E4 evidence. Run after `npm run build`.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import {
  createSpatialCognitionProvider,
  createSpatialFactsBridge,
  SPATIAL_DEFAULT_LIMITS,
} from "@ludensagent/cognitive-resources/spatial";
import { createMinecraftSpatialMemory } from "../dist/spatial/index.js";

const START = 1_700_000_000_000;
const SIZE_X = 32;
const SIZE_Z = 32;
const LAYERS = 4;

function snapshot(observedAt) {
  const observations = [];
  for (let y = 0; y < LAYERS; y += 1) {
    for (let x = 0; x < SIZE_X; x += 1) {
      for (let z = 0; z < SIZE_Z; z += 1) {
        const worldY = 63 + y;
        const name = y === 0 ? "stone" : "air";
        observations.push({
          key: `bench:${x}:${worldY}:${z}`,
          subject: { kind: "block", position: { x, y: worldY, z } },
          property: { namespace: "minecraft", name: "block" },
          status: "observed",
          value: { type: "string", value: name },
          origin: "current_view",
          observedAt,
          method: "benchmark",
          evidenceRef: `bench:${x}:${worldY}:${z}`,
        });
      }
    }
  }
  return {
    captureId: `bench:${observedAt}`,
    snapshotSeq: 1,
    capturedAt: observedAt,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: "bench-env",
    worldIdentity: "bench-adapter-world",
    dimension: "overworld",
    onlineState: "online",
    scope: {
      radius: 32,
      maxEntities: 0,
      maxInventorySlots: 46,
      observations: observations.length,
      truncated: false,
      domains: ["blocks"],
    },
    completeness: "partial",
    observations,
  };
}

const directory = await mkdtemp(join(tmpdir(), "b08-bench-"));
const databasePath = join(directory, "spatial.sqlite");
const memory = createMinecraftSpatialMemory({
  databasePath,
  sourceEpoch: 1,
  sessionId: "bench-session",
  world: {
    worldId: "bench-world",
    generation: "bench-gen",
    adapterWorldIdentity: "bench-adapter-world",
  },
});
const result = { cellsPerSnapshot: SIZE_X * SIZE_Z * LAYERS, batches: 3 };
try {
  await memory.initialize();
  const baseline = process.memoryUsage().rss;
  const ingestStarted = performance.now();
  let accepted = 0;
  for (let batch = 0; batch < result.batches; batch += 1) {
    const report = await memory.ingestSnapshot(
      snapshot(START + batch * 1_000)
    );
    accepted += report.accepted;
    if (!report.ok) throw new Error(JSON.stringify(report));
  }
  const ingestMs = performance.now() - ingestStarted;
  result.ingest = {
    accepted,
    totalMs: Number(ingestMs.toFixed(1)),
    cellsPerSecond: Math.round((accepted / ingestMs) * 1_000),
  };
  const rssAfterIngest = process.memoryUsage().rss;
  result.rssDeltaMb = Number(((rssAfterIngest - baseline) / 1024 / 1024).toFixed(1));

  const checkpointStarted = performance.now();
  await memory.checkpoint();
  result.checkpointMs = Number((performance.now() - checkpointStarted).toFixed(1));

  const scope = memory.createScope("overworld");
  const context = {
    scope: { type: "world", worldId: "bench-world" },
    spatialScope: scope,
  };
  async function read(label, min, max, maxElements) {
    const started = performance.now();
    const readResult = await memory.readWindow(
      {
        scope,
        target: {
          kind: "metric-window",
          bounds: { kind: "bounds-3d", frameRef: scope.frameRef, min, max },
        },
        fields: ["occupancy", "material"],
        limits: {
          maxElements,
          maxPartitions: 64,
          maxSnapshotBytes: 8 * 1024 * 1024,
          maxResultBytes: 8 * 1024 * 1024,
          timeoutMs: 5_000,
        },
      },
      context
    );
    result[label] = {
      requestedCells:
        (max[0] - min[0] + 1) * (max[1] - min[1] + 1) * (max[2] - min[2] + 1),
      elements: readResult.snapshot.elements.length,
      partitions: readResult.snapshot.partitions.length,
      bytes: Buffer.byteLength(JSON.stringify(readResult), "utf8"),
      ms: Number((performance.now() - started).toFixed(2)),
      complete: readResult.snapshot.coverage.complete,
      truncated: readResult.snapshot.truncated,
    };
  }
  await read("readObserved32x4x32", [0, 63, 0], [31, 66, 31], 100_000);
  await read("readHalfObserved", [0, 63, 0], [15, 65, 15], 100_000);
  await read("readMostlyUnknown", [0, 100, 0], [31, 130, 31], 100_000);

  const bridge = createSpatialFactsBridge({
    port: memory,
    binding: memory.createWorldBinding(),
  });
  const provider = createSpatialCognitionProvider({ facts: bridge });
  const l5Started = performance.now();
  const l5 = await provider.query(
    {
      operation: "overview",
      scope,
      limits: {
        ...SPATIAL_DEFAULT_LIMITS,
        maxElements: 100_000,
        maxPartitions: 64,
        maxSnapshotBytes: 8 * 1024 * 1024,
        maxResultBytes: 8 * 1024 * 1024,
        remainingWallTimeMs: 5_000,
      },
      evidenceUse: "current-assessment",
      detail: "summary",
      target: {
        kind: "metric-window",
        bounds: {
          kind: "bounds-3d",
          frameRef: scope.frameRef,
          min: [0, 63, 0],
          max: [31, 66, 31],
        },
      },
      views: ["geometry", "topology"],
    },
    context
  );
  result.l5Overview = {
    ms: Number((performance.now() - l5Started).toFixed(1)),
    completion: l5.completion,
    assessment: l5.assessment,
    elementsRead: l5.work.elementsRead,
    projectionBytes: l5.projection
      ? Buffer.byteLength(JSON.stringify(l5.projection), "utf8")
      : null,
  };

  const closeStarted = performance.now();
  await memory.close();
  result.closeMs = Number((performance.now() - closeStarted).toFixed(1));
} finally {
  await memory.close().catch(() => undefined);
  await rm(directory, { recursive: true, force: true });
}
console.log(JSON.stringify(result, null, 2));
