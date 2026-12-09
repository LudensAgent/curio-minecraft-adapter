import assert from "node:assert/strict";
import test from "node:test";

import type {
  SpatialChangeBatch,
  SpatialReadWindowQuery,
  SpatialScope,
} from "@ludensagent/cognitive-resources/spatial/contracts";

import { countAnchorLabels } from "../src/spatial/anchor-counts.ts";
import { createMinecraftSpatialMemory, MinecraftSpatialError } from "../src/spatial/index.ts";
import { readSpatialVisionCell } from "../src/spatial/memory.ts";
import {
  actionResult,
  blockObservation,
  containerFact,
  contextFor,
  createSpatialHarness,
  EPOCH,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

test("anchor label counts break equal count and label ties by category", () => {
  const counts = countAnchorLabels([
    { category: "station", label: "furnace" },
    { category: "container", label: "furnace" },
  ]);
  assert.deepEqual(counts, [
    { category: "container", label: "furnace", count: 1 },
    { category: "station", label: "furnace", count: 1 },
  ]);
});

test("spatial memory searches and revokes anchors beyond the first fact page", async (t) => {
  const { memory, config, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();

  const diamonds = Array.from({ length: 501 }, (_, i) =>
    blockObservation({ x: -1 - (i % 16), y: 64, z: -1 - Math.floor(i / 16) }, "diamond_block")
  );
  const debris = Array.from({ length: 12 }, (_, i) =>
    blockObservation({ x: 194, y: 63 + (i % 4), z: -542 + Math.floor(i / 4) }, "ancient_debris")
  );
  const chests = diamonds.map(({ subject }) => {
    assert.equal(subject.kind, "block");
    return blockObservation({ ...subject.position, y: 65 }, "chest");
  });
  const barrel = blockObservation({ x: 194, y: 64, z: -538 }, "barrel");
  assert.equal((await memory.ingestSnapshot(snapshotOf([...diamonds, ...debris, ...chests, barrel]))).accepted, 1015);

  const context = contextFor(memory);
  const lookup = { scope: context.spatialScope, query: "ancient_debris", limit: 6 };
  const result = await memory.searchAnchors(lookup, context);
  const { anchors, truncated, totalMatched, labelCounts } = result;
  assert.equal(anchors.length, 6);
  assert.ok(anchors.every(({ category, label }) => category === "resource" && label === "ancient_debris"));
  assert.equal(truncated, true);
  assert.equal(totalMatched, 12);
  assert.deepEqual(labelCounts, [{ category: "resource", label: "ancient_debris", count: 12 }]);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(labelCounts) && Object.isFrozen(labelCounts?.[0]));

  const barrelSearch = await memory.searchAnchors({ scope: context.spatialScope, query: "barrel" }, context);
  assert.deepEqual(barrelSearch.anchors.map(({ category, label }) => ({ category, label })), [
    { category: "container", label: "barrel" },
  ]);
  const summary = memory.readSummary("overworld");
  assert.equal(summary.resources, 513);
  assert.equal(summary.containers, 502);
  assert.equal((await memory.checkpoint()).factsCommitted, true);
  assert.equal((await memory.close()).completed, true);

  const reopened = createMinecraftSpatialMemory({ ...config, sessionId: "pagination-reopen" });
  try {
    await reopened.initialize();
    assert.equal(reopened.readSummary("overworld").hasRestoredFacts, true);
    const later = BASE_TIME + 20;
    const report = await reopened.ingestSnapshot(snapshotOf([
      blockObservation({ x: 194, y: 63, z: -542 }, "air", { observedAt: later }),
    ], { capturedAt: later }));
    assert.equal(report.accepted, 1);
    const restoredContext = contextFor(reopened);
    const restored = await reopened.searchAnchors(
      { ...lookup, scope: restoredContext.spatialScope, limit: 12 },
      restoredContext,
    );
    assert.equal(restored.anchors.length, 11);
    assert.equal(restored.truncated, false);
    assert.equal(reopened.readSummary("overworld").resources, 512);
  } finally {
    await reopened.close();
  }
});

function query(scope: SpatialScope): SpatialReadWindowQuery {
  return {
    scope,
    target: {
      kind: "metric-window",
      bounds: {
        kind: "bounds-3d",
        frameRef: scope.frameRef,
        min: [0, 63, 0],
        max: [1, 64, 0],
      },
    },
    fields: ["occupancy"],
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

test("scope mismatches and post-close calls fail closed", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const context = contextFor(harness.memory);
    await assert.rejects(
      harness.memory.describe(
        {
          scope: {
            ...context.spatialScope,
            worldId: "another-world",
          },
        },
        context
      ),
      errorCode("permission_denied")
    );
    await assert.rejects(
      harness.memory.describe(
        {
          scope: {
            ...context.spatialScope,
            sourceEpoch: String(EPOCH + 1),
          },
        },
        context
      ),
      errorCode("permission_denied")
    );
    const netherContext = contextFor(harness.memory, "nether");
    await assert.rejects(
      harness.memory.readWindow(
        query(context.spatialScope),
        netherContext
      ),
      errorCode("permission_denied")
    );
    await assert.rejects(
      harness.memory.validateRefs(
        {
          scope: {
            ...context.spatialScope,
            generation: "other-generation",
          },
          dependencies: [
            {
              kind: "space",
              id: "overworld",
              version: String(EPOCH),
            },
          ],
        },
        context
      ),
      errorCode("permission_denied")
    );

    await harness.memory.close();
    await assert.rejects(
      harness.memory.readWindow(query(context.spatialScope), context),
      errorCode("provider_unavailable")
    );
    await assert.rejects(
      harness.memory.checkpoint(),
      (error: unknown) =>
        error instanceof MinecraftSpatialError &&
        error.code === "not_initialized"
    );
    assert.equal(harness.memory.readDiagnostics().closed, true);
    assert.equal(harness.memory.readContainerAnchors().items.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("subscription validation, delivery errors and epoch replacement are observable", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(
      snapshotOf([blockObservation({ x: 0, y: 64, z: 0 }, "air")])
    );
    const context = contextFor(harness.memory);
    const subscribe = harness.memory.subscribeChanges;
    if (subscribe === undefined) throw new Error("subscribeChanges is required");
    await assert.rejects(
      subscribe(null as never, context),
      errorCode("invalid_input")
    );

    const batches: SpatialChangeBatch[] = [];
    const subscription = await subscribe((batch) => {
      batches.push(batch);
      throw new Error("listener failed");
    }, context);
    const rejecting = await subscribe(async () => {
      throw new Error("async listener failed");
    }, context);
    await harness.memory.ingestSnapshot(
      snapshotOf([
        blockObservation({ x: 0, y: 64, z: 0 }, "stone", {
          observedAt: BASE_TIME + 10_000,
        }),
      ])
    );
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(batches.length, 1);
    assert.ok(harness.memory.readDiagnostics().changeDeliveryErrors >= 1);
    await subscription.close();
    await rejecting.close();

    const replaced = await subscribe(() => undefined, context);
    harness.memory.bindSourceEpoch(EPOCH + 1);
    assert.equal(harness.memory.readDiagnostics().changeSubscriptions, 0);
    await replaced.close();
    await harness.memory.ingestSnapshot(
      snapshotOf(
        [
          blockObservation({ x: 0, y: 64, z: 0 }, "air", {
            observedAt: BASE_TIME + 20_000,
          }),
        ],
        { sourceEpoch: EPOCH + 1 }
      )
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(batches.length, 1);
  } finally {
    await harness.dispose();
  }
});

test("container anchors page in stable id order and filter by dimension", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    assert.equal(
      harness.memory.ingestContainerFact(
        containerFact({ position: { x: 1, y: 64, z: 1 } })
      ).outcome,
      "inserted"
    );
    assert.equal(
      harness.memory.ingestContainerFact(
        containerFact({ position: { x: 2, y: 64, z: 2 } })
      ).outcome,
      "inserted"
    );
    const first = harness.memory.readContainerAnchors({ limit: 1 });
    assert.equal(first.items.length, 1);
    assert.ok(first.nextAfter !== undefined);
    const second = harness.memory.readContainerAnchors({
      limit: 1,
      after: first.nextAfter,
    });
    assert.equal(second.items.length, 1);
    assert.notEqual(second.items[0]?.id, first.items[0]?.id);
    assert.equal(
      harness.memory.readContainerAnchors({ dim: "nether" }).items.length,
      0
    );
  } finally {
    await harness.dispose();
  }
});

test("a newer container epoch is bound explicitly and an older one is refused", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    assert.equal(
      harness.memory.ingestContainerFact(
        containerFact({ sourceEpoch: EPOCH + 2 })
      ).outcome,
      "inserted"
    );
    assert.equal(harness.memory.readDiagnostics().sourceEpoch, EPOCH + 2);
    const old = harness.memory.ingestContainerFact(containerFact());
    assert.equal(old.outcome, "rejected");
    assert.match(old.detail ?? "", /epoch/);
  } finally {
    await harness.dispose();
  }
});

test("a confirmed action is ingested as a cell and a rejected action is not a fact", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const ingested = await harness.memory.ingestActionResult(actionResult());
    assert.equal(ingested.ok, true, JSON.stringify(ingested));
    assert.equal(ingested.accepted, 1);
    const context = contextFor(harness.memory);
    const read = await harness.memory.readWindow(
      {
        ...query(context.spatialScope),
        fields: ["occupancy", "material"],
        target: {
          kind: "metric-window",
          bounds: {
            kind: "bounds-3d",
            frameRef: context.spatialScope.frameRef,
            min: [1, 64, 0],
            max: [1, 64, 0],
          },
        },
      },
      context
    );
    assert.equal(read.snapshot.elements.length, 1);
    assert.equal(read.snapshot.elements[0]?.material, "air");
    assert.equal(read.snapshot.elements[0]?.state, "empty");

    const rejected = await harness.memory.ingestActionResult(
      actionResult({
        status: "rejected",
        sdkOutcome: "not_invoked",
        observedOutcome: "not_observed",
        attribution: "not_observed",
        effectsKnown: true,
        observedEffects: [],
      })
    );
    assert.equal(rejected.attempted, 0);
    assert.equal(rejected.ok, true);
  } finally {
    await harness.dispose();
  }
});

test("close before initialize is terminal and reports itself honestly", async () => {
  const harness = await createSpatialHarness();
  try {
    const closed = await harness.memory.close();
    assert.equal(closed.completed, true);
    assert.equal(closed.dirty, false);
    assert.equal(harness.memory.readDiagnostics().closed, true);
    await assert.rejects(
      harness.memory.initialize(),
      (error: unknown) =>
        error instanceof MinecraftSpatialError && error.code === "closed"
    );
    const report = await harness.memory.ingestSnapshot(snapshotOf([]));
    assert.equal(report.rejections[0]?.code, "closed");
    const report2 = await harness.memory.ingestActionResult(
      actionResult({ sourceEpoch: EPOCH })
    );
    assert.equal(report2.rejections[0]?.code, "closed");
  } finally {
    await harness.dispose();
  }
});

test("a rejected foreign-world or foreign-generation input cannot advance the epoch", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const foreign = await harness.memory.ingestSnapshot(
      snapshotOf(
        [blockObservation({ x: 0, y: 64, z: 0 }, "stone")],
        { worldIdentity: "another-adapter-world", sourceEpoch: EPOCH + 9 }
      )
    );
    assert.equal(foreign.ok, false);
    assert.equal(foreign.rejections[0]?.code, "world_mismatch");
    assert.equal(harness.memory.readDiagnostics().sourceEpoch, EPOCH);

    const container = harness.memory.ingestContainerFact(
      containerFact({ sourceEpoch: EPOCH + 9, worldGeneration: "gen-2" })
    );
    assert.equal(container.outcome, "rejected");
    assert.equal(harness.memory.readDiagnostics().sourceEpoch, EPOCH);
  } finally {
    await harness.dispose();
  }
});

test("envelope validation runs before epoch advance and rejects empty operation ids", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const offline = await harness.memory.ingestSnapshot(
      snapshotOf([], { onlineState: "offline", sourceEpoch: EPOCH + 7 })
    );
    assert.equal(offline.rejections[0]?.code, "offline");
    assert.equal(harness.memory.readDiagnostics().sourceEpoch, EPOCH);

    const unknownDimension = await harness.memory.ingestSnapshot(
      snapshotOf([], { dimension: "unknown", sourceEpoch: EPOCH + 7 })
    );
    assert.equal(unknownDimension.rejections[0]?.code, "dimension_unknown");
    assert.equal(harness.memory.readDiagnostics().sourceEpoch, EPOCH);

    const actionDimension = await harness.memory.ingestActionResult(
      actionResult({ dimension: "unknown", sourceEpoch: EPOCH + 7 })
    );
    assert.equal(actionDimension.rejections[0]?.code, "dimension_unknown");
    assert.equal(harness.memory.readDiagnostics().sourceEpoch, EPOCH);

    const containerDimension = harness.memory.ingestContainerFact(
      containerFact({ dimension: "unknown", sourceEpoch: EPOCH + 7 })
    );
    assert.equal(containerDimension.outcome, "rejected");
    assert.equal(harness.memory.readDiagnostics().sourceEpoch, EPOCH);

    const badOperation = await harness.memory.ingestActionResult(
      actionResult(),
      { operationId: "" }
    );
    assert.equal(badOperation.rejections[0]?.code, "malformed");

    const fractionalEpoch = await harness.memory.ingestSnapshot(
      snapshotOf([], { sourceEpoch: EPOCH + 0.5 })
    );
    assert.equal(fractionalEpoch.rejections[0]?.code, "stale_epoch");
    assert.equal(harness.memory.readDiagnostics().sourceEpoch, EPOCH);
  } finally {
    await harness.dispose();
  }
});

test("name-only cursor hit does not downgrade a current-session complete block state to stateComplete=false", async () => {
  const harness = await createSpatialHarness();
  try {
    await harness.memory.initialize();
    const pos = { x: -1203, y: 43, z: 395 };
    const complete = await harness.memory.ingestSnapshot(
      snapshotOf([
        {
          ...blockObservation(pos, "water", {
            key: "world.body_cell_block",
            origin: "local_sensor",
            observedAt: BASE_TIME + 1000,
          }),
          method: "bot.blockAt",
          value: {
            type: "json",
            schemaId: "minecraft.block_state.v1",
            value: { name: "water", properties: { level: "0" } },
          },
        },
      ])
    );
    assert.equal(complete.accepted, 1);
    const before = readSpatialVisionCell(harness.memory, "overworld", pos);
    assert.equal(before.observed, true);
    if (before.observed) {
      assert.equal(before.stateComplete, true);
      assert.deepEqual(before.state, { name: "water", properties: { level: "0" } });
    }

    // Later name-only cursor hit for the same block must preserve properties and stateComplete
    const sameNameHit = await harness.memory.ingestSnapshot(
      snapshotOf([
        {
          ...blockObservation(pos, "water", {
            key: "view.target_block",
            origin: "current_view",
            observedAt: BASE_TIME + 2000,
          }),
          method: "bot.blockAtCursor",
          value: {
            type: "json",
            schemaId: "minecraft.block_hit.v1",
            value: { name: "water", position: pos },
          },
        },
      ])
    );
    assert.equal(sameNameHit.accepted, 1);
    const afterSame = readSpatialVisionCell(harness.memory, "overworld", pos);
    assert.equal(afterSame.observed, true);
    if (afterSame.observed) {
      assert.equal(afterSame.stateComplete, true);
      assert.deepEqual(afterSame.state, { name: "water", properties: { level: "0" } });
    }

    // A name-only hit with a DIFFERENT block name must NOT carry over old properties
    const diffNameHit = await harness.memory.ingestSnapshot(
      snapshotOf([
        {
          ...blockObservation(pos, "stone", {
            key: "view.target_block",
            origin: "current_view",
            observedAt: BASE_TIME + 3000,
          }),
          method: "bot.blockAtCursor",
          value: {
            type: "json",
            schemaId: "minecraft.block_hit.v1",
            value: { name: "stone", position: pos },
          },
        },
      ])
    );
    assert.equal(diffNameHit.accepted, 1);
    const afterDiff = readSpatialVisionCell(harness.memory, "overworld", pos);
    assert.equal(afterDiff.observed, true);
    if (afterDiff.observed) {
      assert.equal(afterDiff.stateComplete, false);
      assert.equal(afterDiff.state.name, "stone");
    }
  } finally {
    await harness.dispose();
  }
});
