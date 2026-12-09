import assert from "node:assert/strict";
import test from "node:test";

import type {
  SpatialChangeBatch,
  SpatialDependencyRef,
  SpatialReadWindowQuery,
  SpatialScope,
} from "@ludensagent/cognitive-resources/spatial/contracts";

import {
  blockObservation,
  contextFor,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

function worldObservations() {
  const observations = [];
  for (let x = 0; x < 4; x += 1) {
    observations.push(blockObservation({ x, y: 63, z: 0 }, "stone"));
    observations.push(blockObservation({ x, y: 64, z: 0 }, "air"));
  }
  return observations;
}

function readQuery(
  scope: SpatialScope,
  overrides: Partial<SpatialReadWindowQuery> = {}
): SpatialReadWindowQuery {
  return {
    scope,
    target: {
      kind: "metric-window",
      bounds: {
        kind: "bounds-3d",
        frameRef: scope.frameRef,
        min: [0, 63, 0],
        max: [3, 64, 0],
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
    ...overrides,
  };
}

test("describe reports the real voxel frame, capabilities and limitations", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const context = contextFor(harness.memory);
    const result = await harness.memory.describe(
      { scope: context.spatialScope },
      context
    );
    assert.equal(result.providerId, "minecraft-spatial-facts");
    const [space] = result.spaces;
    assert.equal(space?.spaceId, "overworld");
    assert.equal(space?.representation, "voxel-3d");
    assert.equal(space?.frame.kind, "metric-3d");
    assert.equal(space?.frame.unit, "block");
    assert.equal(space?.frame.up, "+y");
    assert.deepEqual(
      space?.frame.axes.map((axis) => axis.name),
      ["x", "y", "z"]
    );
    assert.equal(space?.changeSubscription, true);
    assert.ok(
      space?.capabilities.some(
        (capability) =>
          capability.operationId === "spatial.read.voxel-window/v1" &&
          capability.fields.includes("occupancy") &&
          capability.fields.includes("material")
      )
    );
    assert.ok(
      space?.limitations.some((line) => line.includes("Container contents")),
      "host-led container contents must be explicit"
    );
  } finally {
    await harness.dispose();
  }
});

test("readWindow returns a bounded immutable window with separate empty/occupied facts", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const report = await harness.memory.ingestSnapshot(
      snapshotOf(worldObservations())
    );
    assert.equal(report.ok, true, JSON.stringify(report));
    const context = contextFor(harness.memory);
    const result = await harness.memory.readWindow(
      readQuery(context.spatialScope),
      context
    );
    const { snapshot } = result;
    assert.equal(snapshot.sourceEpoch, "3");
    assert.equal(snapshot.elements.length, 8);
    assert.equal(snapshot.coverage.observedEmpty, 4);
    assert.equal(snapshot.coverage.observedOccupied, 4);
    assert.equal(snapshot.coverage.unknown, 0);
    assert.equal(snapshot.coverage.complete, true);
    assert.equal(snapshot.truncated, false);
    assert.equal(snapshot.interfaces.length, 0);
    const materialAt = new Map(
      snapshot.elements.map((element) => [
        element.coordinates.join(","),
        element.material,
      ])
    );
    assert.equal(materialAt.get("0,63,0"), "stone");
    assert.equal(materialAt.get("0,64,0"), "air");
    assert.equal(result.diagnostics.completeness, "complete");
    assert.equal(
      snapshot.partitions.every(
        (partition) =>
          partition.version.length > 0 &&
          partition.state === "read" &&
          partition.elementCount === 4
      ),
      true
    );
    assert.ok(snapshot.revision.length > 0);
    assert.ok(snapshot.observedAt !== undefined);
  } finally {
    await harness.dispose();
  }
});

test("unobserved cells stay unknown and make the read partial", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(worldObservations()));
    const context = contextFor(harness.memory);
    const query = readQuery(context.spatialScope);
    if (query.target.kind !== "metric-window" || query.target.bounds.kind !== "bounds-3d") {
      throw new Error("unreachable");
    }
    const result = await harness.memory.readWindow(
      {
        ...query,
        target: {
          kind: "metric-window",
          bounds: {
            ...query.target.bounds,
            max: [3, 65, 0],
          },
        },
      },
      context
    );
    assert.equal(result.snapshot.coverage.elementCount, 12);
    assert.equal(result.snapshot.coverage.unknown, 4);
    assert.equal(result.snapshot.coverage.complete, false);
    assert.equal(result.diagnostics.completeness, "partial");
    assert.ok(
      result.snapshot.coverage.gaps.some(
        (gap) => gap.reason === "unobserved" && gap.elementCount === 4
      )
    );
  } finally {
    await harness.dispose();
  }
});

test("a bounded element budget marks the unscanned range instead of returning it", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(worldObservations()));
    const context = contextFor(harness.memory);
    const query = readQuery(context.spatialScope, {
      limits: {
        maxElements: 4,
        maxPartitions: 10,
        maxSnapshotBytes: 1_000_000,
        maxResultBytes: 1_000_000,
        timeoutMs: 5_000,
      },
    });
    const result = await harness.memory.readWindow(query, context);
    assert.equal(result.snapshot.truncated, true);
    assert.equal(result.snapshot.coverage.complete, false);
    assert.ok(result.snapshot.elements.length <= 4);
    assert.ok(
      result.snapshot.coverage.gaps.some(
        (gap) => gap.reason === "budget-truncated"
      )
    );
  } finally {
    await harness.dispose();
  }
});

test("topology-neighborhood expands from a seed without inventing interfaces", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(worldObservations()));
    const context = contextFor(harness.memory);
    const result = await harness.memory.readWindow(
      {
        ...readQuery(context.spatialScope),
        target: {
          kind: "topology-neighborhood",
          seeds: ["0,64,0"],
          maxHops: 4,
        },
        fields: ["occupancy"],
      },
      context
    );
    assert.equal(result.snapshot.interfaces.length, 0);
    assert.equal(result.snapshot.elements.length, 8);
    assert.equal(result.snapshot.coverage.observedEmpty, 4);
    assert.equal(result.snapshot.coverage.observedOccupied, 4);
    assert.ok(result.snapshot.coverage.unknown > 0);
    assert.equal(result.snapshot.coverage.complete, false);
    assert.equal(result.snapshot.coverage.gaps[0]?.reason, "unobserved");
  } finally {
    await harness.dispose();
  }
});

test("validateRefs distinguishes unchanged, changed and not-resident references", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(worldObservations()));
    const context = contextFor(harness.memory);
    const read = await harness.memory.readWindow(
      readQuery(context.spatialScope),
      context
    );
    const airPartition = read.snapshot.partitions.find(
      (partition) => partition.partitionId === "section:0,0,4"
    );
    const airElement = read.snapshot.elements.find(
      (element) => element.coordinates.join(",") === "0,64,0"
    );
    assert.ok(airPartition !== undefined);
    assert.ok(airElement !== undefined);
    const dependencies: SpatialDependencyRef[] = [
      {
        kind: "space",
        id: "overworld",
        version: "3",
        spaceId: "overworld",
      },
      {
        kind: "frame",
        id: context.spatialScope.frameRef.resourceId,
        version: context.spatialScope.frameRef.revision,
      },
      {
        kind: "partition",
        id: airPartition.partitionId,
        version: airPartition.version,
        spaceId: "overworld",
        partitionId: airPartition.partitionId,
      },
      {
        kind: "element",
        id: "cell:overworld:0,64,0",
        version: airElement.version,
        spaceId: "overworld",
      },
    ];
    const unchanged = await harness.memory.validateRefs(
      { scope: context.spatialScope, dependencies },
      context
    );
    assert.equal(unchanged.referenceEpoch, "3");
    assert.deepEqual(
      unchanged.results.map((entry) => entry.status),
      ["unchanged", "unchanged", "unchanged", "unchanged"]
    );

    const changed = await harness.memory.ingestSnapshot(
      snapshotOf(
        [
          blockObservation({ x: 0, y: 64, z: 0 }, "stone", {
            observedAt: BASE_TIME + 10_000,
          }),
        ],
        { capturedAt: BASE_TIME + 10_000 }
      )
    );
    assert.equal(changed.ok, true, JSON.stringify(changed));
    const after = await harness.memory.validateRefs(
      { scope: context.spatialScope, dependencies },
      context
    );
    assert.deepEqual(
      after.results.map((entry) => entry.status),
      ["unchanged", "unchanged", "changed", "changed"]
    );
    assert.ok((after.results[2]?.observedVersion?.length ?? 0) > 0);
  } finally {
    await harness.dispose();
  }
});

test("cancellation is reported and no snapshot is returned", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(worldObservations()));
    const controller = new AbortController();
    controller.abort();
    const context = contextFor(harness.memory, "overworld", controller.signal);
    await assert.rejects(
      harness.memory.readWindow(readQuery(context.spatialScope), context),
      (error: unknown) =>
        typeof error === "object" &&
        error !== null &&
        (error as { name?: string }).name === "AbortError"
    );
  } finally {
    await harness.dispose();
  }
});

test("subscribeChanges delivers accepted changes and stops after unsubscribe", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(worldObservations()));
    const context = contextFor(harness.memory);
    const batches: SpatialChangeBatch[] = [];
    const subscribe = harness.memory.subscribeChanges;
    if (subscribe === undefined) throw new Error("subscribeChanges is required");
    const subscription = await subscribe(
      (batch) => {
        batches.push(batch);
      },
      context
    );
    const changed = await harness.memory.ingestSnapshot(
      snapshotOf([
        blockObservation({ x: 0, y: 64, z: 0 }, "stone", {
          observedAt: BASE_TIME + 10_000,
        }),
      ])
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.equal(batches.length, 1);
    assert.equal(batches[0]?.scope.spaceId, "overworld");
    assert.equal(batches[0]?.sourceEpoch, "3");
    assert.ok(
      batches[0]?.changes.some(
        (change) =>
          change.kind === "element" &&
          change.id === "cell:overworld:0,64,0"
      )
    );
    await subscription.close();
    await harness.memory.ingestSnapshot(
      snapshotOf([
        blockObservation({ x: 1, y: 64, z: 0 }, "stone", {
          observedAt: BASE_TIME + 20_000,
        }),
      ])
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(batches.length, 1);
  } finally {
    await harness.dispose();
  }
});
