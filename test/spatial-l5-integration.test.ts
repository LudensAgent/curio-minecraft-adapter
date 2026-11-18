import assert from "node:assert/strict";
import test from "node:test";

import {
  createSpatialCognitionProvider,
  createSpatialEntityRegistry,
  createSpatialFactsBridge,
  interpretSpatialStructure,
  SPATIAL_DEFAULT_LIMITS,
} from "@ludens/cognitive-resources/spatial";

import {
  blockObservation,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

function observations() {
  const out = [];
  for (let x = 0; x < 4; x += 1) {
    out.push(
      blockObservation({ x, y: 63, z: 0 }, "stone", { observedAt: BASE_TIME }),
      blockObservation({ x, y: 64, z: 0 }, "air", { observedAt: BASE_TIME })
    );
  }
  // A second row gives a small free region rather than a single isolated cell.
  for (let x = 0; x < 4; x += 1) {
    out.push(
      blockObservation({ x, y: 64, z: 1 }, "air", { observedAt: BASE_TIME })
    );
  }
  return out;
}

test("the real L5.4 bridge and provider form a projection over the adapter port", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const ingested = await harness.memory.ingestSnapshot(snapshotOf(observations()));
    assert.equal(ingested.ok, true, JSON.stringify(ingested));

    const binding = harness.memory.createWorldBinding();
    const bridge = createSpatialFactsBridge({
      port: harness.memory,
      binding,
    });
    const provider = createSpatialCognitionProvider({ facts: bridge });
    const scope = harness.memory.createScope("overworld");
    const context = {
      scope: { type: "world" as const, worldId: binding.worldId },
      spatialScope: scope,
    };
    const query = {
      operation: "overview" as const,
      scope,
      limits: {
        ...SPATIAL_DEFAULT_LIMITS,
        maxElements: 200,
        remainingWallTimeMs: 5_000,
      },
      evidenceUse: "current-assessment" as const,
      detail: "summary" as const,
      target: {
        kind: "metric-window" as const,
        bounds: {
          kind: "bounds-3d" as const,
          frameRef: scope.frameRef,
          min: [0, 63, 0] as const,
          max: [3, 64, 1] as const,
        },
      },
      views: ["geometry", "topology"] as const,
    };

    const described = await bridge.describe({ scope }, context);
    assert.equal(described.spaces[0]?.representation, "voxel-3d");

    const topology = await bridge.readWindow(
      {
        scope,
        target: {
          kind: "topology-neighborhood",
          seeds: ["0,64,0"],
          maxHops: 2,
        },
        fields: ["occupancy"],
        limits: {
          maxElements: 100,
          maxPartitions: 8,
          maxSnapshotBytes: 1_000_000,
          maxResultBytes: 1_000_000,
          timeoutMs: 5_000,
        },
      },
      context
    );
    assert.ok(topology.snapshot.elements.length > 0);
    assert.equal(topology.snapshot.interfaces.length, 0);
    assert.equal(topology.snapshot.coverage.requestedExtent.startsWith("topology:"), true);

    const result = await provider.query(query, context);
    assert.ok(result.projection, "the provider must publish a projection");
    assert.equal(result.validity, "valid");
    assert.ok(result.refs.length >= 1);
    assert.ok(
      result.projection.dependencies.some(
        (dependency) => dependency.kind === "partition"
      ),
      "the projection must depend on real backend partitions"
    );
    assert.ok((result.projection.geometry?.freeRegions.length ?? 0) >= 1);
    assert.ok((result.projection.topology?.nodes.length ?? 0) >= 1);
    assert.equal(result.work.elementsRead, 12);

    const topologyQuery = await provider.query(
      {
        ...query,
        target: {
          kind: "topology-neighborhood",
          seeds: ["0,64,0"],
          maxHops: 2,
        },
        views: ["topology"],
      },
      context
    );
    // The frozen L5.4 selector has no topology analyzer for voxel-3d; the port
    // read itself is still usable through the bridge, but the provider must not
    // pretend it analyzed it.
    assert.equal(topologyQuery.completion, "unsupported");

    const region = result.projection.geometry?.freeRegions[0];
    assert.ok(region !== undefined);
    const entity = createSpatialEntityRegistry({
      providerId: "minecraft-spatial-facts",
      clock: () => BASE_TIME,
    }).create({
      kind: "region",
      name: "test-free-region",
      scope,
      anchors: [
        {
          kind: "partition",
          id: region.partitionIds[0] ?? "section:0,0,4",
          spaceId: scope.spaceId,
        },
      ],
      projectionRefs: [result.projection.ref],
    });
    assert.equal(entity.ref.resourceType, "spatial-entity");
    assert.equal(entity.lifecycle, "active");
    assert.equal(entity.projectionRefs[0]?.resourceId, result.projection.ref.resourceId);

    const interpreted = interpretSpatialStructure({
      projection: result.projection,
      archetypes: [
        {
          id: "test.free-region",
          namespace: "test",
          label: "a free region exists",
          revision: "1",
          applicability: { representations: ["voxel-3d"] },
          features: [
            {
              id: "free-region",
              kind: "region-count",
              label: "at least one free region",
              role: "required",
              value: 1,
            },
          ],
        },
      ],
      limits: {
        ...SPATIAL_DEFAULT_LIMITS,
        maxGraphNodes: 16,
        maxRelationCandidates: 16,
      },
      clock: () => BASE_TIME,
    });
    assert.ok(interpreted.assessments.length >= 1);
    assert.equal(
      interpreted.assessments[0]?.basedOnRevision,
      result.projection.ref.revision
    );

    // A new observation of a cell in the projection changes its partition
    // version. The cached projection must no longer be served as current.
    const changed = await harness.memory.ingestSnapshot(
      snapshotOf(
        [
          blockObservation({ x: 0, y: 64, z: 0 }, "stone", {
            observedAt: BASE_TIME + 30_000,
          }),
        ],
        { capturedAt: BASE_TIME + 30_000 }
      )
    );
    assert.equal(changed.ok, true, JSON.stringify(changed));
    const validation = await harness.memory.validateRefs(
      {
        scope,
        dependencies: result.projection.dependencies.filter(
          (dependency) =>
            dependency.kind === "partition" || dependency.kind === "element"
        ),
      },
      context
    );
    assert.ok(
      validation.results.some((entry) => entry.status === "changed"),
      "a changed cell must invalidate at least one partition dependency"
    );
    await assert.rejects(
      provider.read(result.projection.ref, context),
      (error: unknown) =>
        typeof error === "object" &&
        error !== null &&
        (error as { code?: string }).code === "stale_reference"
    );
  } finally {
    await harness.dispose();
  }
});
