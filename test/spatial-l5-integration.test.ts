import assert from "node:assert/strict";
import test from "node:test";

import {
  createSpatialCognitionProvider,
  createSpatialEntityRegistry,
  createSpatialFactsBridge,
  interpretSpatialStructure,
  SPATIAL_DEFAULT_LIMITS,
} from "@ludensagent/cognitive-resources/spatial";

import { bindSpatialSourceContext, ingestVisionBatch } from "../src/spatial/memory.ts";
import {
  actionResult,
  blockObservation,
  containerFact,
  contextFor,
  createSpatialHarness,
  ADAPTER_OWNER_ID,
  ADAPTER_WORLD_IDENTITY,
  EPOCH,
  GENERATION,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

test("confirmed bed readback survives name-only vision and projects one foot anchor through L5", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const context = contextFor(memory);
  const bridge = createSpatialFactsBridge({ port: memory, binding: memory.createWorldBinding() });
  const foot = { x: 2, y: 64, z: 1 };
  const head = { x: 1, y: 64, z: 1 };
  const placed = await memory.ingestActionResult(actionResult({
    actionType: "place_cell",
    target: { position: foot },
    observedEffects: [
      { kind: "block.identity", target: "2,64,1", observed: { name: "air" }, source: "readback", observedAt: BASE_TIME },
      ...[["2,64,1", "foot"], ["1,64,1", "head"]].map(([target, part]) => ({
        kind: "block.identity",
        target: target!,
        observed: { name: "red_bed", properties: { part: part!, facing: "west" } },
        source: "readback" as const,
        observedAt: BASE_TIME + 2,
      })),
    ],
  }));
  assert.equal(placed.accepted, 2, JSON.stringify(placed));

  for (const [query, observedAt] of [
    ["bed", BASE_TIME + 2],
    ["red_bed", BASE_TIME + 2],
    ["place", BASE_TIME + 2],
    ["self_placed", BASE_TIME + 2],
    ["bed", BASE_TIME + 10],
  ] as const) {
    if (observedAt === BASE_TIME + 10) {
      const refreshed = await memory.ingestSnapshot(snapshotOf([
        blockObservation(foot, "red_bed", { observedAt }),
        blockObservation(head, "red_bed", { observedAt }),
      ], { capturedAt: observedAt }));
      assert.equal(refreshed.accepted, 2, JSON.stringify(refreshed));
    }
    const { anchors } = await bridge.searchAnchors!({ scope: context.spatialScope, query }, context);
    assert.deepEqual(anchors, [{
      id: "place:overworld:2,64,1",
      category: "place",
      label: "red_bed",
      coordinates: [2, 64, 1],
      observedAt,
      stale: false,
      origin: "self_placed",
    }], query);
    assert.equal(memory.readSummary("overworld").stationsAndPlaces, 1);
  }
  const broken = await memory.ingestSnapshot(snapshotOf([
    blockObservation(foot, "air", { observedAt: BASE_TIME + 20 }),
    blockObservation(head, "air", { observedAt: BASE_TIME + 20 }),
  ], { capturedAt: BASE_TIME + 20 }));
  assert.equal(broken.accepted, 2, JSON.stringify(broken));
  const { anchors } = await memory.searchAnchors({ scope: context.spatialScope, query: "bed" }, context);
  assert.deepEqual(anchors, []);
});

test("vision-only beds stay observed after mining and a local rescan cannot index beds", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const environmentRevision = "fixture-env:overworld";
  bindSpatialSourceContext(memory, EPOCH, environmentRevision, "overworld");
  const context = contextFor(memory);
  const foot = { x: 1, y: 64, z: 0 };
  const head = { x: 1, y: 64, z: 1 };
  const hidden = await memory.ingestSnapshot(snapshotOf([
    blockObservation(foot, "white_bed", { origin: "local_sensor" }),
  ]));
  assert.equal(hidden.accepted, 1, JSON.stringify(hidden));
  const findBeds = () => memory.searchAnchors({ scope: context.spatialScope, query: "bed" }, context);
  assert.deepEqual((await findBeds()).anchors, []);

  const mined = await memory.ingestActionResult(actionResult());
  assert.equal(mined.accepted, 1, JSON.stringify(mined));
  const observedAt = BASE_TIME + 20;
  const vision = {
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
    ...vision,
    surfaces: [head, foot].map((position) => ({ name: "white_bed", position, observedAt, properties: null })),
    air: [],
  });
  assert.equal(seen.surfacesAccepted, 2, JSON.stringify(seen));
  assert.deepEqual((await findBeds()).anchors, [{
    id: "place:overworld:1,64,0",
    category: "place",
    label: "white_bed",
    coordinates: [1, 64, 0],
    observedAt,
    stale: false,
    origin: "observed",
  }]);
  assert.equal(memory.readSummary("overworld").stationsAndPlaces, 1);

  const cleared = await ingestVisionBatch(memory, {
    ...vision,
    surfaces: [],
    air: [foot, head].map((position) => ({ position, observedAt: observedAt + 10 })),
  });
  assert.equal(cleared.airAccepted, 2, JSON.stringify(cleared));
  assert.deepEqual((await findBeds()).anchors, []);

  const late = await ingestVisionBatch(memory, {
    ...vision,
    surfaces: [{ position: foot, name: "crafting_table", observedAt, properties: null }],
    air: [],
  });
  assert.equal(late.superseded, 1, JSON.stringify(late));
  const { anchors } = await memory.searchAnchors({ scope: context.spatialScope }, context);
  assert.deepEqual(anchors, []);
});

test("placing and replacing a fixture switches the cell's anchor identity", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const position = { x: 1, y: 64, z: 0 };
  const context = contextFor(memory);
  for (const [index, label, id, category] of [
    [1, "crafting_table", "station:overworld:1,64,0", "station"],
    [2, "respawn_anchor", "place:overworld:1,64,0", "place"],
    [3, "nether_portal", "station:overworld:1,64,0", "place"],
    [4, "stone", null, null],
  ] as const) {
    const observedAt = BASE_TIME + index;
    const seen = await memory.ingestSnapshot(snapshotOf([
      blockObservation(position, label, { observedAt }),
    ], { capturedAt: observedAt }));
    assert.equal(seen.accepted, 1, JSON.stringify(seen));
    const { anchors } = await memory.searchAnchors({ scope: context.spatialScope }, context);
    assert.deepEqual(anchors.map(({ id, category, label, origin }) => ({ id, category, label, origin })),
      id === null ? [] : [{ id, category, label, origin: "observed" }]);
  }
});

test("bed pairing uses confirmed direction and merges at most two cells", async (t) => {
  for (const { label, footProperties, headProperties, placedX, expected } of [
    {
      label: "known foot wins over the self-placed head",
      footProperties: { part: "foot", facing: "east" },
      headProperties: { part: "head", facing: "east" },
      placedX: 3,
      expected: [[2, "self_placed"], [1, "observed"]],
    },
    {
      label: "name-only pairing prefers the self-placed cell",
      footProperties: null,
      headProperties: null,
      placedX: 2,
      expected: [[2, "self_placed"], [3, "observed"]],
    },
    {
      label: "incompatible facing keeps the cells separate",
      footProperties: { part: "foot", facing: "east" },
      headProperties: { part: "head", facing: "south" },
      placedX: 3,
      expected: [[3, "self_placed"], [1, "observed"], [2, "observed"]],
    },
  ]) {
    await t.test(label, async (t) => {
      const { memory, dispose } = await createSpatialHarness();
      t.after(dispose);
      await memory.initialize();
      const observedAt = BASE_TIME + 2;
      const neighbor = { x: 1, y: 64, z: 0 };
      const foot = { x: 2, y: 64, z: 0 };
      const head = { x: 3, y: 64, z: 0 };
      const seen = await memory.ingestSnapshot(snapshotOf([
        blockObservation(neighbor, "blue_bed", { observedAt: BASE_TIME }),
        {
          ...blockObservation(foot, "blue_bed", { observedAt: placedX === 2 ? observedAt : BASE_TIME }),
          ...(footProperties === null ? {} : { value: {
            type: "json", schemaId: "minecraft.block_state.v1", value: { name: "blue_bed", properties: footProperties },
          } }),
        },
        blockObservation(head, "blue_bed", { observedAt: placedX === 3 ? observedAt : BASE_TIME }),
      ], { capturedAt: observedAt }));
      assert.equal(seen.accepted, 3, JSON.stringify(seen));
      const placed = await memory.ingestActionResult(actionResult({
        actionType: "place_cell",
        target: { position: { x: placedX, y: 64, z: 0 } },
        observedEffects: [{
          kind: "block.identity", target: `${placedX},64,0`, observed: { name: "blue_bed", properties: headProperties },
          source: "readback", observedAt,
        }],
      }));
      assert.equal(placed.accepted, 1, JSON.stringify(placed));
      const context = contextFor(memory);
      const { anchors } = await memory.searchAnchors({ scope: context.spatialScope, query: "bed" }, context);
      assert.deepEqual(anchors.map(({ coordinates, origin }) => [coordinates[0], origin]), expected);
      assert.equal(memory.readSummary("overworld").stationsAndPlaces, expected.length);
    });
  }
});

test("opening and observing a container retain one anchor with its placement provenance", async (t) => {
  for (const { blockName, openFirst } of [
    { blockName: "chest", openFirst: false },
    { blockName: "furnace", openFirst: true },
  ]) {
    await t.test(blockName, async (t) => {
      const { memory, dispose } = await createSpatialHarness();
      t.after(dispose);
      await memory.initialize();
      const position = { x: 4, y: 64, z: 4 };
      const placedAt = BASE_TIME + 2;
      if (openFirst) {
        const opened = memory.ingestContainerFact(containerFact({ blockName, position, observedAt: placedAt }));
        assert.equal(opened.outcome, "inserted", opened.detail ?? "");
      }
      const placed = await memory.ingestActionResult(actionResult({
        actionType: "place_cell",
        target: { position },
        observedEffects: [{
          kind: "block.identity", target: "4,64,4", observed: { name: blockName },
          source: "readback", observedAt: placedAt,
        }],
      }));
      assert.equal(placed.accepted, 1, JSON.stringify(placed));
      const opened = memory.ingestContainerFact(containerFact({ blockName, position, observedAt: BASE_TIME + 10 }));
      assert.equal(opened.outcome, "updated", opened.detail ?? "");
      assert.equal(opened.id, "container:overworld:4,64,4");
      const context = contextFor(memory);
      const result = await memory.searchAnchors({ scope: context.spatialScope, query: "self_placed" }, context);
      assert.deepEqual(result.anchors, [{
        id: "container:overworld:4,64,4",
        category: "container",
        label: blockName,
        coordinates: [4, 64, 4],
        observedAt: BASE_TIME + 10,
        stale: false,
        origin: "self_placed",
      }]);
    });
  }
});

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
