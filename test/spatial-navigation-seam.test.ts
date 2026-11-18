import assert from "node:assert/strict";
import test from "node:test";

import {
  actionResult,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";
import { createMinecraftNavigationRules } from "../src/navigation/rules.ts";
import {
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_EPOCH,
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";

const WORLD = {
  minX: -2,
  maxX: 10,
  minZ: -3,
  maxZ: 3,
  floorY: 63,
  airTop: 66,
} as const;

test("route search returns a detached non-executable candidate over the owner map", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(flatWorldObservations(WORLD));
    const result = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 4.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "exact" },
      goalMetric: "3d",
      budget: { maxNodes: 512, maxEdges: 4096, maxSearchMs: 2_000 },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(result.status, "FOUND", result.reason);
    assert.equal(result.executable, false);
    assert.equal(result.needsRevalidation, true);
    assert.equal(result.assurance, "geometry_only");
    assert.equal(result.points.length, 5);
    assert.deepEqual(result.points[0], { x: 0.5, y: 64, z: 0.5 });
    assert.deepEqual(result.points.at(-1), { x: 4.5, y: 64, z: 0.5 });
    assert.equal(result.transitions.length, 4);
    assert.ok(result.transitions.every((transition) => transition.kind === "walk"));
    assert.equal(Object.isFrozen(result), true);
    assert.equal(Object.isFrozen(result.points), true);
    assert.equal(Object.isFrozen(result.transitions[0]), true);
  } finally {
    await harness.dispose();
  }
});

test("never-observed terrain is insufficient evidence, not an open path", async () => {
  const harness = await createNavigationHarness();
  try {
    const result = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 4.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "exact" },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.reason);
    assert.equal(result.transitions.length, 0);
  } finally {
    await harness.dispose();
  }
});

test("live-edge verification accepts an observed step and rejects a blocked walk", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(flatWorldObservations(WORLD));
    // Raise the target column by one block: a legal step.
    await harness.observe([
      blockStateObservation({ x: 1, y: 64, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 1, y: 65, z: 0 }, "air", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 1, y: 66, z: 0 }, "air", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
    ]);
    const step = await harness.memory.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      kind: "step",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 1.5, y: 65, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(step.status, "OPEN", JSON.stringify(step.reasons));
    assert.equal(step.executable, false);

    // The same raised cell blocks a same-height walk into it.
    const blocked = await harness.memory.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      kind: "walk",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 1.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(blocked.status, "BLOCKED", JSON.stringify(blocked.reasons));
    assert.ok(blocked.reasons.length > 0);
  } finally {
    await harness.dispose();
  }
});

test("stale restored evidence cannot verify a transition as OPEN", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(flatWorldObservations(WORLD));
    await harness.memory.checkpoint();
    harness.memory.bindSourceEpoch(NAVIGATION_EPOCH + 1);
    const verdict = await harness.memory.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      kind: "walk",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 1.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      clock: () => NAVIGATION_NOW,
    });
    assert.notEqual(verdict.status, "OPEN");
    assert.equal(verdict.status, "STALE", JSON.stringify(verdict.reasons));
  } finally {
    await harness.dispose();
  }
});

test("frontier probe returns the farthest observed edge of the authorization corridor", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 4,
        minZ: -1,
        maxZ: 1,
        floorY: 63,
        airTop: 65,
      })
    );
    const result = await harness.memory.probeRouteFrontier({
      dim: NAVIGATION_DIM,
      origin: { x: 0.5, y: 64, z: 0.5 },
      bearing: { x: 1, z: 0 },
      maxLateral: 1,
      maxAlong: 12,
      anchorY: 64,
      from: { x: 0.5, y: 64, z: 0.5 },
      shapeProvider: harness.rules.shapeProvider,
      clock: () => NAVIGATION_NOW,
    });
    assert.ok(result.frontier, result.reason);
    assert.equal(result.frontier.cell.x, 4);
    assert.equal(result.frontier.cell.y, 64);
    assert.ok(result.frontier.unknownNeighbors > 0);
    assert.ok(result.scan.columns > 0);
    assert.equal(Object.isFrozen(result), true);
  } finally {
    await harness.dispose();
  }
});

test("prepare releases its lease and records a measured stance separately from candidates", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(flatWorldObservations(WORLD));
    const preparation = await harness.memory.prepareRouteSections([
      { dim: NAVIGATION_DIM, cx: 0, cz: 0, sy: 3 },
    ]);
    assert.equal(preparation.requested, 1);
    assert.equal(preparation.prepared, 1);
    assert.equal(preparation.failed, false);
    // A second prepare observes the same resident section; no lease is held.
    const again = await harness.memory.prepareRouteSections([
      { dim: NAVIGATION_DIM, cx: 0, cz: 0, sy: 3 },
    ]);
    assert.equal(again.alreadyResident, 1);

    const recorded = harness.memory.recordMeasuredStance(
      { x: 0.5, y: 64, z: 0.5 },
      NAVIGATION_DIM
    );
    assert.equal(recorded.recorded, true);
    assert.throws(
      () =>
        harness.memory.recordMeasuredStance(
          { x: Number.NaN, y: 64, z: 0 },
          NAVIGATION_DIM
        ),
      /finite/
    );
  } finally {
    await harness.dispose();
  }
});

test("the spatial owner rejects a receipt from another adapter owner when bound", async () => {
  const harness = await createSpatialHarness({ adapterOwnerId: "other-owner" });
  try {
    await harness.memory.initialize();
    const report = await harness.memory.ingestActionResult(actionResult());
    assert.equal(report.ok, false);
    assert.equal(report.accepted, 0);
    assert.equal(report.rejections[0]?.code, "world_mismatch");
    assert.ok(
      report.rejections[0]?.detail.includes("owner"),
      report.rejections[0]?.detail
    );
  } finally {
    await harness.dispose();
  }
});

test("the spatial owner rejects action receipts from another world or generation", async () => {
  const harness = await createNavigationHarness();
  try {
    const world = await harness.memory.ingestActionResult(
      actionResult({ worldIdentity: "other-world" })
    );
    assert.equal(world.ok, false);
    assert.equal(world.accepted, 0);
    assert.equal(world.rejections[0]?.code, "world_mismatch");
    const generation = await harness.memory.ingestActionResult(
      actionResult({ worldGeneration: "other-generation" })
    );
    assert.equal(generation.ok, false);
    assert.equal(generation.accepted, 0);
    assert.equal(generation.rejections[0]?.code, "generation_mismatch");
  } finally {
    await harness.dispose();
  }
});

test("a reopened committed map is prepared in bounded form before the retry", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createMinecraftSpatialMemory } = await import("../src/spatial/index.ts");
  const {
    ADAPTER_WORLD_IDENTITY,
    EPOCH,
    GENERATION,
    SESSION_ID,
    WORLD_ID,
  } = await import("./fixtures/spatial-fixtures.ts");
  const directory = await mkdtemp(join(tmpdir(), "ludens-nav-retry-"));
  const config = {
    databasePath: join(directory, "spatial.sqlite"),
    sourceEpoch: EPOCH,
    sessionId: SESSION_ID,
    world: {
      worldId: WORLD_ID,
      generation: GENERATION,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
    },
  };
  const first = createMinecraftSpatialMemory(config);
  const second = createMinecraftSpatialMemory(config);
  try {
    await first.initialize();
    const report = await first.ingestSnapshot(
      snapshotOf(flatWorldObservations(WORLD), { capturedAt: NAVIGATION_NOW })
    );
    assert.equal(report.ok, true);
    await first.checkpoint();
    await first.close();
    await second.initialize();
    const result = await second.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 4.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: createMinecraftNavigationRules(),
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "exact" },
      goalMetric: "3d",
      budget: { maxNodes: 512, maxEdges: 4096, maxSearchMs: 2_000, maxPrepareSections: 4 },
      clock: () => NAVIGATION_NOW,
    });
    assert.notEqual(result.status, "FOUND");
    assert.ok(result.preparation !== null, "the saved sections had to be loaded");
    assert.ok(result.preparation.prepared > 0);
    assert.equal(result.executable, false);
  } finally {
    try {
      await second.close();
    } catch {
      // A failed open leaves no session to close.
    }
    await rm(directory, { recursive: true, force: true });
  }
});

test("freshness covers the body footprint and edge neighbours, not only the centre line", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createMinecraftSpatialMemory } = await import("../src/spatial/index.ts");
  const {
    ADAPTER_WORLD_IDENTITY,
    EPOCH,
    GENERATION,
    SESSION_ID,
    WORLD_ID,
  } = await import("./fixtures/spatial-fixtures.ts");
  const directory = await mkdtemp(join(tmpdir(), "ludens-nav-gate-"));
  const config = {
    databasePath: join(directory, "spatial.sqlite"),
    sourceEpoch: EPOCH,
    sessionId: SESSION_ID,
    world: {
      worldId: WORLD_ID,
      generation: GENERATION,
      adapterWorldIdentity: ADAPTER_WORLD_IDENTITY,
    },
  };
  const first = createMinecraftSpatialMemory(config);
  const second = createMinecraftSpatialMemory(config);
  try {
    await first.initialize();
    await first.ingestSnapshot(
      snapshotOf(
        flatWorldObservations({
          minX: 0,
          maxX: 2,
          minZ: -2,
          maxZ: 1,
          floorY: 63,
          airTop: 66,
        }),
        { capturedAt: NAVIGATION_NOW }
      )
    );
    await first.checkpoint();
    await first.close();

    await second.initialize();
    // Re-observe only the centre column in the new session; z=-1 remains
    // previous-session evidence even though the backend keeps its FRESH bit.
    const centre: ReturnType<typeof blockStateObservation>[] = [];
    for (let x = 0; x <= 2; x += 1) {
      centre.push(blockStateObservation({ x, y: 63, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }));
      for (let y = 64; y <= 66; y += 1) {
        centre.push(blockStateObservation({ x, y, z: 0 }, "air", {}, {
          observedAt: NAVIGATION_NOW + 1,
        }));
      }
    }
    const report = await second.ingestSnapshot(
      snapshotOf(centre, { capturedAt: NAVIGATION_NOW + 1 })
    );
    assert.equal(report.ok, true);

    const verdict = await second.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      kind: "walk",
      from: { x: 0.5, y: 64, z: 0.1 },
      to: { x: 1.5, y: 64, z: 0.1 },
      body: { ...NAVIGATION_BODY, feet: { x: 0.5, y: 64, z: 0.1 } },
      rules: createMinecraftNavigationRules(),
      clock: () => NAVIGATION_NOW + 1,
    });
    assert.notEqual(verdict.status, "OPEN");
    assert.ok(
      verdict.reasons.some((reason) => reason.kind === "stale"),
      JSON.stringify(verdict.reasons)
    );
  } finally {
    try {
      await second.close();
    } catch {
      // A failed open leaves no session to close.
    }
    await rm(directory, { recursive: true, force: true });
  }
});
