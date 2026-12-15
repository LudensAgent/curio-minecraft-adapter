import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";

import type {
  SpatialDependencyRef,
  SpatialReadWindowQuery,
  SpatialScope,
} from "@ludensagent/cognitive-resources/spatial/contracts";

import {
  createMinecraftSpatialMemory,
  MinecraftSpatialError,
  type MinecraftSpatialMemory,
} from "../src/spatial/index.ts";
import {
  ADAPTER_WORLD_IDENTITY,
  actionResult,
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

function baseQuery(scope: SpatialScope): SpatialReadWindowQuery {
  return {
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
  };
}

function errorCode(expected: string) {
  return (error: unknown) =>
    typeof error === "object" &&
    error !== null &&
    (error as { code?: string }).code === expected;
}

test("unsupported read shapes fail explicitly instead of being coerced", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(observations()));
    const context = contextFor(harness.memory);
    const scope = context.spatialScope;
    const query = baseQuery(scope);

    await assert.rejects(
      harness.memory.readWindow(
        {
          ...query,
          target: {
            kind: "metric-window",
            bounds: {
              kind: "bounds-2d",
              frameRef: scope.frameRef,
              min: [0, 0],
              max: [1, 1],
            },
          },
        },
        context
      ),
      errorCode("unsupported_operation")
    );
    await assert.rejects(
      harness.memory.readWindow(
        {
          ...query,
          target: {
            kind: "object",
            objects: [scope.frameRef],
            geometryDetail: "coarse",
          },
        },
        context
      ),
      errorCode("unsupported_operation")
    );
    await assert.rejects(
      harness.memory.readWindow(
        {
          ...query,
          target: {
            kind: "metric-window",
            bounds: {
              kind: "bounds-3d",
              frameRef: scope.frameRef,
              min: [0, 0, 0],
              max: [2_000, 1, 1],
            },
          },
        },
        context
      ),
      errorCode("invalid_input")
    );
    await assert.rejects(
      harness.memory.readWindow({ ...query, fields: ["surface"] }, context),
      errorCode("unsupported_operation")
    );
    await assert.rejects(
      harness.memory.readWindow(
        {
          ...query,
          target: {
            kind: "topology-neighborhood",
            seeds: ["not-a-cell"],
            maxHops: 1,
          },
          fields: ["occupancy"],
        },
        context
      ),
      errorCode("invalid_input")
    );
    await assert.rejects(
      harness.memory.readWindow(
        {
          ...query,
          target: {
            kind: "topology-neighborhood",
            seeds: ["0,64,0"],
            maxHops: 65,
          },
          fields: ["occupancy"],
        },
        context
      ),
      errorCode("invalid_input")
    );
    await assert.rejects(
      harness.memory.readWindow(
        {
          ...query,
          target: {
            kind: "topology-neighborhood",
            seeds: Array.from({ length: 65 }, (_, index) => `${index},64,0`),
            maxHops: 1,
          },
          fields: ["occupancy"],
        },
        context
      ),
      errorCode("invalid_input")
    );
  } finally {
    await harness.dispose();
  }
});

test("a topology seed in an unobserved area is unknown, not an empty region", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(observations()));
    const context = contextFor(harness.memory);
    const result = await harness.memory.readWindow(
      {
        ...baseQuery(context.spatialScope),
        target: {
          kind: "topology-neighborhood",
          seeds: ["100,64,100"],
          maxHops: 1,
        },
        fields: ["occupancy"],
      },
      context
    );
    assert.equal(result.snapshot.elements.length, 0);
    assert.equal(result.snapshot.coverage.complete, false);
    assert.equal(result.snapshot.coverage.unknown, 1);
    assert.equal(result.snapshot.partitions.every((entry) => entry.state === "unscanned"), true);
  } finally {
    await harness.dispose();
  }
});

test("a topology element budget truncates the reachable set", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(observations()));
    const context = contextFor(harness.memory);
    const result = await harness.memory.readWindow(
      {
        ...baseQuery(context.spatialScope),
        target: {
          kind: "topology-neighborhood",
          seeds: ["0,64,0"],
          maxHops: 4,
        },
        fields: ["occupancy"],
        limits: {
          maxElements: 1,
          maxPartitions: 10,
          maxSnapshotBytes: 1_000_000,
          maxResultBytes: 1_000_000,
          timeoutMs: 5_000,
        },
      },
      context
    );
    assert.equal(result.snapshot.elements.length, 1);
    assert.equal(result.snapshot.truncated, true);
    assert.ok(
      result.snapshot.coverage.gaps.some(
        (gap) => gap.reason === "budget-truncated"
      )
    );
  } finally {
    await harness.dispose();
  }
});

test("the result byte budget trims facts and rejects an impossible budget", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(observations()));
    const context = contextFor(harness.memory);
    const query = baseQuery(context.spatialScope);
    const trimmed = await harness.memory.readWindow(
      {
        ...query,
        limits: { ...query.limits, maxResultBytes: 2_100 },
      },
      context
    );
    assert.ok(Buffer.byteLength(JSON.stringify(trimmed), "utf8") <= 2_100);
    assert.equal(trimmed.snapshot.truncated, true);
    await assert.rejects(
      harness.memory.readWindow(
        {
          ...query,
          limits: { ...query.limits, maxResultBytes: 200 },
        },
        context
      ),
      errorCode("invalid_input")
    );
  } finally {
    await harness.dispose();
  }
});

test("validateRefs reports every conservative status for non-backend refs", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(observations()));
    const context = contextFor(harness.memory);
    const scope = context.spatialScope;
    await harness.memory.readWindow(baseQuery(scope), context);
    const dependencies: SpatialDependencyRef[] = [
      { kind: "space", id: "another-space", version: "3", spaceId: "other" },
      { kind: "space", id: "overworld", spaceId: "overworld" },
      { kind: "frame", id: "another-frame", version: "v1" },
      { kind: "frame", id: scope.frameRef.resourceId },
      { kind: "partition", id: "not-a-section", version: "x" },
      {
        kind: "partition",
        id: "section:0,0,4",
        version: "x",
        spaceId: "nether",
      },
      { kind: "element", id: "not-a-cell", version: "x" },
      {
        kind: "element",
        id: "cell:nether:0,64,0",
        version: "x",
        spaceId: "nether",
      },
      { kind: "unknown-range", id: "unknown:anything" },
      {
        kind: "unknown-range",
        id: "unknown:window:overworld",
        version: "r1",
      },
      {
        kind: "algorithm",
        id: "spatial-voxel-3d-analysis",
        version: "v1",
      },
      { kind: "knowledge", id: "k", version: "1" },
      { kind: "actor-model", id: "a", version: "1" },
    ];
    const result = await harness.memory.validateRefs(
      { scope, dependencies },
      context
    );
    assert.equal(result.results.length, dependencies.length);
    assert.deepEqual(
      result.results.map((entry) => entry.status),
      [
        "unverifiable",
        "unverifiable",
        "unverifiable",
        "unverifiable",
        "unverifiable",
        "unverifiable",
        "unverifiable",
        "unverifiable",
        "unverifiable",
        "unverifiable",
        "unverifiable",
        "unverifiable",
        "unverifiable",
      ]
    );
    assert.equal(result.diagnostics.completeness, "partial");
  } finally {
    await harness.dispose();
  }
});

test("validateRefs reports committed-but-not-resident sections as unavailable", async () => {
  const first = await createSpatialHarness();
  const databasePath = first.databasePath;
  let reopened: MinecraftSpatialMemory | null = null;
  try {
    await first.memory.initialize();
    await first.memory.ingestSnapshot(snapshotOf(observations()));
    await first.memory.checkpoint();
    const context = contextFor(first.memory);
    const read = await first.memory.readWindow(
      baseQuery(context.spatialScope),
      context
    );
    const partition = read.snapshot.partitions.find(
      (entry) => entry.partitionId === "section:0,0,4"
    );
    const element = read.snapshot.elements.find(
      (entry) => entry.coordinates.join(",") === "0,64,0"
    );
    assert.ok(partition !== undefined);
    assert.ok(element !== undefined);
    await first.memory.close();

    reopened = createMinecraftSpatialMemory({
      databasePath,
      sourceEpoch: EPOCH + 1,
      sessionId: "session-b",
      world: {
        worldId: WORLD_ID,
        generation: GENERATION,
        adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
      },
    });
    await reopened.initialize();
    const newContext = contextFor(reopened);
    const result = await reopened.validateRefs(
      {
        scope: newContext.spatialScope,
        dependencies: [
          {
            kind: "partition",
            id: partition.partitionId,
            version: partition.version,
            spaceId: "overworld",
            partitionId: partition.partitionId,
          },
          {
            kind: "element",
            id: "cell:overworld:0,64,0",
            version: element.version,
            spaceId: "overworld",
          },
        ],
      },
      newContext
    );
    assert.deepEqual(
      result.results.map((entry) => entry.status),
      ["unavailable", "unavailable"]
    );
    await reopened.close();
    reopened = null;
  } finally {
    if (reopened !== null) await reopened.close();
    await first.dispose();
  }
});

test("ingestion before initialize, after close, and superseded evidence are reported", async () => {
  const harness = await createSpatialHarness();
  try {
    const before = await harness.memory.ingestSnapshot(
      snapshotOf(observations())
    );
    assert.equal(before.rejections[0]?.code, "not_initialized");
    const actionBefore = await harness.memory.ingestActionResult(
      null as never
    );
    assert.equal(actionBefore.rejections[0]?.code, "not_initialized");
    assert.equal(harness.memory.readContainerAnchors().items.length, 0);
    assert.equal(
      harness.memory.ingestContainerFact(containerFact()).outcome,
      "rejected"
    );

    await harness.memory.initialize();
    const newer = await harness.memory.ingestSnapshot(
      snapshotOf([
        blockObservation({ x: 0, y: 64, z: 0 }, "stone", {
          observedAt: BASE_TIME + 20_000,
        }),
      ])
    );
    assert.equal(newer.ok, true);
    const older = await harness.memory.ingestSnapshot(
      snapshotOf([
        blockObservation({ x: 0, y: 64, z: 0 }, "air", {
          observedAt: BASE_TIME,
        }),
      ])
    );
    assert.equal(older.ok, true);
    assert.equal(older.superseded, 1);
    assert.equal(older.changedCells, 0);

    const newerEpoch = await harness.memory.ingestSnapshot(
      snapshotOf([], { sourceEpoch: EPOCH + 5 })
    );
    assert.equal(newerEpoch.ok, true);
    assert.equal(
      harness.memory.readDiagnostics().sourceEpoch,
      EPOCH + 5
    );
    harness.memory.bindSourceEpoch(EPOCH + 5);
    await harness.memory.close();
    const after = await harness.memory.ingestSnapshot(snapshotOf([]));
    assert.equal(after.rejections[0]?.code, "closed");
  } finally {
    await harness.dispose();
  }
});

test("numeric and empty topology seeds are rejected before any scan", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const context = contextFor(harness.memory);
    await assert.rejects(
      harness.memory.readWindow(
        {
          ...baseQuery(context.spatialScope),
          target: {
            kind: "topology-neighborhood",
            seeds: ["1,x,0"],
            maxHops: 1,
          },
          fields: ["occupancy"],
        },
        context
      ),
      errorCode("invalid_input")
    );
    await assert.rejects(
      harness.memory.readWindow(
        {
          ...baseQuery(context.spatialScope),
          target: {
            kind: "topology-neighborhood",
            seeds: [],
            maxHops: 1,
          },
          fields: ["occupancy"],
        },
        context
      ),
      errorCode("invalid_input")
    );
  } finally {
    await harness.dispose();
  }
});

test("partition budgets skip sections and mark them unscanned", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(observations()));
    const context = contextFor(harness.memory);
    const query = baseQuery(context.spatialScope);
    const result = await harness.memory.readWindow(
      {
        ...query,
        limits: { ...query.limits, maxPartitions: 1 },
      },
      context
    );
    assert.equal(result.snapshot.truncated, true);
    assert.ok(
      result.snapshot.coverage.gaps.some(
        (gap) => gap.reason === "budget-truncated" && (gap.elementCount ?? 0) > 0
      )
    );
    const topology = await harness.memory.readWindow(
      {
        ...query,
        target: {
          kind: "topology-neighborhood",
          seeds: ["15,64,0"],
          maxHops: 2,
        },
        fields: ["occupancy"],
        limits: { ...query.limits, maxPartitions: 1 },
      },
      context
    );
    assert.equal(topology.snapshot.truncated, true);
    assert.ok(
      topology.snapshot.coverage.gaps.some(
        (gap) => gap.reason === "budget-truncated"
      )
    );
  } finally {
    await harness.dispose();
  }
});

test("invalid bound epochs and overloaded ingestion queues are refused", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    for (const value of [-1, 1.5, Number.NaN]) {
      assert.throws(
        () => harness.memory.bindSourceEpoch(value),
        (error: unknown) =>
          error instanceof MinecraftSpatialError &&
          error.code === "scope_mismatch"
      );
    }
    const pending = Array.from({ length: 24 }, () =>
      harness.memory.ingestSnapshot(snapshotOf([]))
    );
    const settled = await Promise.allSettled(pending);
    assert.ok(
      settled.some((entry) => entry.status === "rejected"),
      "the bounded ingestion queue must refuse excess work"
    );
    assert.equal(
      settled.filter((entry) => entry.status === "fulfilled").length > 0,
      true
    );
  } finally {
    await harness.dispose();
  }
});

test("an action with a newer epoch is bound and an old action is rejected", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const bound = await harness.memory.ingestActionResult(
      actionResult({ sourceEpoch: EPOCH + 4 })
    );
    assert.equal(bound.ok, true, JSON.stringify(bound));
    assert.equal(harness.memory.readDiagnostics().sourceEpoch, EPOCH + 4);
    const stale = await harness.memory.ingestActionResult(
      actionResult({ sourceEpoch: EPOCH })
    );
    assert.equal(stale.ok, false);
    assert.equal(stale.rejections[0]?.code, "stale_epoch");
  } finally {
    await harness.dispose();
  }
});

test("an ingestion after reopen loads the committed section before writing", async () => {
  const first = await createSpatialHarness();
  const databasePath = first.databasePath;
  let second: MinecraftSpatialMemory | null = null;
  try {
    await first.memory.initialize();
    await first.memory.ingestSnapshot(snapshotOf(observations()));
    await first.memory.checkpoint();
    await first.memory.close();

    second = createMinecraftSpatialMemory({
      databasePath,
      sourceEpoch: EPOCH + 1,
      sessionId: "session-b",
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
            observedAt: BASE_TIME + 30_000,
          }),
        ],
        { sourceEpoch: EPOCH + 1, capturedAt: BASE_TIME + 30_000 }
      )
    );
    assert.equal(report.ok, true, JSON.stringify(report));
    assert.equal(report.accepted, 1);
    await second.close();
    second = null;
  } finally {
    if (second !== null) await second.close();
    await first.dispose();
  }
});

test("absent partitions and version-less dependencies are validated conservatively", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const context = contextFor(harness.memory);
    const result = await harness.memory.validateRefs(
      {
        scope: context.spatialScope,
        dependencies: [
          {
            kind: "partition",
            id: "section:5,5,5",
            version: "absent",
            spaceId: "overworld",
            partitionId: "section:5,5,5",
          },
          {
            kind: "partition",
            id: "section:6,6,6",
            version: "absent",
            spaceId: "overworld",
          },
          {
            kind: "partition",
            id: "section:7,7,7",
            spaceId: "overworld",
          },
          {
            kind: "element",
            id: "cell:overworld:99999999999999999999,0,0",
            version: "r1",
            spaceId: "overworld",
          },
        ],
      },
      context
    );
    assert.deepEqual(
      result.results.map((entry) => entry.status),
      ["unchanged", "unchanged", "unverifiable", "unverifiable"]
    );
  } finally {
    await harness.dispose();
  }
});

test("ingestSnapshot distinguishes inserted, refreshed, changed, and restored cells in report counts", async () => {
  const first = await createSpatialHarness();
  const databasePath = first.databasePath;
  let second: ReturnType<typeof createMinecraftSpatialMemory> | null = null;
  try {
    await first.memory.initialize();
    const cases = [
      {
        label: "initial insert",
        observations: [
          blockObservation({ x: 0, y: 64, z: 0 }, "stone", { observedAt: BASE_TIME + 1_000 }),
          blockObservation({ x: 1, y: 64, z: 0 }, "netherrack", { observedAt: BASE_TIME + 1_000 }),
        ],
        expected: { accepted: 2, insertedCells: 2, changedCells: 2, changedSections: 1 },
      },
      {
        label: "same-state fresh refresh excludes refreshed cells and sections",
        observations: [
          blockObservation({ x: 0, y: 64, z: 0 }, "stone", { observedAt: BASE_TIME + 2_000 }),
          blockObservation({ x: 1, y: 64, z: 0 }, "netherrack", { observedAt: BASE_TIME + 2_000 }),
        ],
        expected: { accepted: 2, insertedCells: 0, changedCells: 0, changedSections: 0 },
      },
      {
        label: "state mutation counts changedCells without incrementing insertedCells",
        observations: [
          blockObservation({ x: 0, y: 64, z: 0 }, "cobblestone", { observedAt: BASE_TIME + 3_000 }),
          blockObservation({ x: 1, y: 64, z: 0 }, "netherrack", { observedAt: BASE_TIME + 3_000 }),
        ],
        expected: { accepted: 2, insertedCells: 0, changedCells: 1, changedSections: 1 },
      },
    ];
    for (const tc of cases) {
      const report = await first.memory.ingestSnapshot(snapshotOf(tc.observations));
      assert.equal(report.ok, true, `${tc.label}: ${JSON.stringify(report)}`);
      assert.deepEqual(
        {
          accepted: report.accepted,
          insertedCells: report.insertedCells,
          changedCells: report.changedCells,
          changedSections: report.changedSections,
        },
        tc.expected,
        tc.label
      );
    }

    await first.memory.checkpoint();
    await first.memory.close();

    second = createMinecraftSpatialMemory({
      databasePath,
      staleRestoredEvidence: true,
      sourceEpoch: EPOCH + 1,
      sessionId: SESSION_ID,
      world: {
        worldId: WORLD_ID,
        generation: GENERATION,
        adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
      },
    });
    await second.initialize();
    const restored = await second.ingestSnapshot(
      snapshotOf(
        [
          blockObservation({ x: 0, y: 64, z: 0 }, "cobblestone", { observedAt: BASE_TIME + 10_000 }),
          blockObservation({ x: 1, y: 64, z: 0 }, "netherrack", { observedAt: BASE_TIME + 10_000 }),
        ],
        { sourceEpoch: EPOCH + 1, capturedAt: BASE_TIME + 10_000 }
      )
    );
    assert.equal(restored.ok, true, JSON.stringify(restored));
    assert.deepEqual(
      {
        accepted: restored.accepted,
        insertedCells: restored.insertedCells,
        changedCells: restored.changedCells,
        changedSections: restored.changedSections,
      },
      { accepted: 2, insertedCells: 0, changedCells: 0, changedSections: 0 },
      "post-restart same-state re-observation does not inflate insertedCells or changedCells"
    );
    await second.close();
    second = null;
  } finally {
    if (second !== null) await second.close();
    await first.dispose();
  }
});
