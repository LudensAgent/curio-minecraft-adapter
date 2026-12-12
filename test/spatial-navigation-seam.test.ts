import assert from "node:assert/strict";
import test from "node:test";

import {
  actionResult,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";
import { createMinecraftNavigationRules } from "../src/navigation/rules.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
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

test("strict session gating rejects restored evidence during live verification", async () => {
  const harness = await createSpatialHarness({ staleRestoredEvidence: true });
  try {
    await harness.memory.initialize();
    await harness.memory.ingestSnapshot(snapshotOf(flatWorldObservations(WORLD)));
    await harness.memory.checkpoint();
    harness.memory.bindSourceEpoch(NAVIGATION_EPOCH + 1);
    const verdict = await harness.memory.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      kind: "walk",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 1.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: createMinecraftNavigationRules(),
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
    assert.equal(result.status, "FOUND", result.reason);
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
    staleRestoredEvidence: true,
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

test("prefix first-step gating uses the positive-overlap fractional body sweep", async () => {
  const harness = await createNavigationHarness();
  try {
    // Radius-1 sampling around (-804.3, 90, -167.3725) covers x=-806..-804 and
    // leaves x=-803 unobserved. At x=-804.3 (width 0.6), stepping to x=-803.3
    // occupies [-803.6, -803.0], which touches x=-803 with zero overlap and
    // therefore stays within observed x=-804; shifting to x=-804.2 overhangs
    // into unobserved x=-803 by 0.1 blocks and stops at an UNKNOWN boundary.
    await harness.observe(
      flatWorldObservations({
        minX: -806,
        maxX: -804,
        minZ: -169,
        maxZ: -167,
        floorY: 89,
        airTop: 93,
      })
    );

    const exactTouchFeet = { x: -804.3, y: 90, z: -167.37246969451752 };
    const exactTouch = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: -796.3, y: 89, z: -168.5 },
      body: { ...NAVIGATION_BODY, feet: exactTouchFeet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "near", radius: 2, coordinates: "continuous" },
      goalMetric: "horizontal",
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(exactTouch.status, "INSUFFICIENT_EVIDENCE", exactTouch.reason);
    assert.equal(
      exactTouch.prefix?.transitions.length,
      1,
      JSON.stringify(exactTouch.prefix)
    );
    assert.equal(exactTouch.prefix?.transitions[0]?.to.x, -803.3);

    const overhangFeet = { x: -804.2, y: 90, z: -167.37246969451752 };
    const overhang = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: -796.2, y: 90, z: -167.37246969451752 },
      body: { ...NAVIGATION_BODY, feet: overhangFeet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "near", radius: 2, coordinates: "continuous" },
      goalMetric: "horizontal",
      corridor: {
        origin: overhangFeet,
        bearing: { x: 1, z: 0 },
        maxLateral: 0,
      },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(overhang.status, "INSUFFICIENT_EVIDENCE", overhang.reason);
    assert.equal(overhang.transitions.length, 0);
    assert.equal(
      overhang.prefix === null || overhang.prefix.transitions.length === 0,
      true,
      JSON.stringify(overhang.prefix)
    );
    assert.ok(
      overhang.boundaries.some(
        (boundary) =>
          Math.floor(boundary.from.x) === -805 &&
          boundary.status === "UNKNOWN"
      ),
      JSON.stringify(overhang.boundaries)
    );
  } finally {
    await harness.dispose();
  }
});

test("evidence gate uses two-leg step and drop envelopes without requiring buried cells or unused stale halos", async () => {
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
  const directory = await mkdtemp(join(tmpdir(), "ludens-nav-twoleg-"));
  const config = {
    staleRestoredEvidence: true,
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
    // Session 1 records an unrelated side-underground cell that will become
    // previous-session stale after reopen.
    await first.initialize();
    await first.ingestSnapshot(
      snapshotOf(
        [
          blockStateObservation({ x: -806, y: 88, z: -168 }, "grass_block", {}, {
            observedAt: NAVIGATION_NOW - 10_000,
          }),
        ],
        { capturedAt: NAVIGATION_NOW - 10_000 }
      )
    );
    await first.checkpoint();
    await first.close();

    // Session 2 observes only the real surface geometry around (-804.3, 90, -167.3725):
    // - standing cell (-805, 89, -168) is grass_block; buried (-805, 88, -168) is UNOBSERVED
    // - north drop cell (-805, 88, -169) is grass_block with air at y=89..91
    // - east hill cell (-804, 90, -168) is grass_block with air at y=91..92;
    //   buried (-804, 89, -168) and (-803, 89, -168) are UNOBSERVED
    await second.initialize();
    const surfaceObs = [
      // Standing column (-805, -168): support y=89, air y=90..92
      blockStateObservation({ x: -805, y: 89, z: -168 }, "grass_block", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: -805, y: 90, z: -168 }, "air", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: -805, y: 91, z: -168 }, "air", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: -805, y: 92, z: -168 }, "air", {}, { observedAt: NAVIGATION_NOW }),
      // North drop column (-805, -169): support y=88, air y=89..91
      blockStateObservation({ x: -805, y: 88, z: -169 }, "grass_block", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: -805, y: 89, z: -169 }, "air", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: -805, y: 90, z: -169 }, "air", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: -805, y: 91, z: -169 }, "air", {}, { observedAt: NAVIGATION_NOW }),
      // East step column (-804, -168): support y=90, air y=91..92 (no y=89!)
      blockStateObservation({ x: -804, y: 90, z: -168 }, "grass_block", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: -804, y: 91, z: -168 }, "air", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: -804, y: 92, z: -168 }, "air", {}, { observedAt: NAVIGATION_NOW }),
    ];
    const report = await second.ingestSnapshot(
      snapshotOf(surfaceObs, { capturedAt: NAVIGATION_NOW })
    );
    assert.equal(report.ok, true);

    const feet = { x: -804.3, y: 90, z: -167.37246969451752 };
    const rules = createMinecraftNavigationRules();

    const dropVerdict = await second.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      kind: "drop",
      from: feet,
      to: { x: -804.3, y: 89, z: -168.37246969451752 },
      body: { ...NAVIGATION_BODY, feet },
      rules,
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(dropVerdict.status, "OPEN", JSON.stringify(dropVerdict.reasons));

    const stepVerdict = await second.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      kind: "step",
      from: feet,
      to: { x: -803.3, y: 91, z: -167.37246969451752 },
      body: { ...NAVIGATION_BODY, feet },
      rules,
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(stepVerdict.status, "OPEN", JSON.stringify(stepVerdict.reasons));

    const searchNorth = await second.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: -804.3, y: 90, z: -191.37246969451752 },
      body: { ...NAVIGATION_BODY, feet },
      rules,
      allowed: ["walk", "step", "drop", "jump"],
      arrival: { kind: "near", radius: 0.75 },
      goalMetric: "horizontal",
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(
      searchNorth.prefix?.transitions[0]?.kind,
      "drop",
      JSON.stringify(searchNorth)
    );

    const searchEast = await second.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: -780.3, y: 90, z: -167.37246969451752 },
      body: { ...NAVIGATION_BODY, feet },
      rules,
      allowed: ["walk", "step", "drop", "jump"],
      arrival: { kind: "near", radius: 0.75 },
      goalMetric: "horizontal",
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(
      searchEast.prefix?.transitions[0]?.kind,
      "step",
      JSON.stringify(searchEast)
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

test("evidence gate forwards rejected gate cells onto the search boundary when a step fails freshness", async () => {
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
  const directory = await mkdtemp(join(tmpdir(), "ludens-nav-gate-cells-"));
  const config = {
    staleRestoredEvidence: true,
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
          minZ: -1,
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
    // Target beyond observed x=2 so the search returns both a prefix (0->2)
    // and an existing UNKNOWN boundary at x=2->3; the stale gate on step 0->1
    // must prepend its STALE boundary (with evidenceCells) ahead of x=2->3.
    const result = await second.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 4.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: createMinecraftNavigationRules(),
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "exact" },
      budget: { maxPrepareSections: 4 },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE");
    const firstBoundary = result.boundaries[0];
    assert.equal(firstBoundary?.status, "STALE", JSON.stringify(result.boundaries));
    assert.ok(
      (firstBoundary?.evidenceCells?.length ?? 0) > 0,
      JSON.stringify(firstBoundary)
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

test("evidence gate handles jump apex, ladder, capacity overflow, and shapeProvider neighbor reads", async () => {
  const harness = await createNavigationHarness();
  try {
    // Observe floor at y=63 and air up to y=67 (jump apex from y=64 reaches
    // 64 + 1.25 + 1.8 = 67.05 -> cell 67, leaving y=68 unobserved).
    await harness.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 2,
        minZ: 0,
        maxZ: 0,
        floorY: 63,
        airTop: 67,
      })
    );
    const jump = await harness.memory.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      kind: "jump",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 2.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(jump.status, "OPEN", JSON.stringify(jump.reasons));

    // Ladder transition in an isolated column (x=5, z=0) checks only the
    // vertical climb corridor without requiring unobserved y=63 below.
    await harness.observe([
      blockStateObservation({ x: 5, y: 64, z: 0 }, "ladder", { facing: "north" }, { observedAt: NAVIGATION_NOW + 1 }),
      blockStateObservation({ x: 5, y: 65, z: 0 }, "ladder", { facing: "north" }, { observedAt: NAVIGATION_NOW + 1 }),
      blockStateObservation({ x: 5, y: 66, z: 0 }, "ladder", { facing: "north" }, { observedAt: NAVIGATION_NOW + 1 }),
    ]);
    const ladder = await harness.memory.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      kind: "ladder",
      from: { x: 5.5, y: 64, z: 0.5 },
      to: { x: 5.5, y: 65, z: 0.5 },
      body: { ...NAVIGATION_BODY, feet: { x: 5.5, y: 64, z: 0.5 } },
      rules: harness.rules,
      clock: () => NAVIGATION_NOW + 1,
    });
    assert.equal(ladder.status, "OPEN", JSON.stringify(ladder.reasons));

    // Oversized transition exceeds MAX_GATE_CELLS and returns INCOMPLETE (capacity).
    const overflow = await harness.memory.verifyRouteTransition({
      dim: NAVIGATION_DIM,
      kind: "walk",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 5000.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      clock: () => NAVIGATION_NOW + 1,
    });
    assert.equal(overflow.status, "INCOMPLETE", JSON.stringify(overflow.reasons));
    assert.equal(overflow.reasons[0]?.kind, "capacity");

    // A shapeProvider that consults a neighbor via NeighborRead catches a
    // cross-session stale restored neighbor without double-counting required cells.
    await harness.observe([
      blockStateObservation({ x: 0, y: 64, z: 1 }, "stone", {}, {
        observedAt: NAVIGATION_NOW - 10_000,
      }),
    ]);
    await harness.memory.checkpoint();
    await harness.memory.close();
    const reopened = createMinecraftSpatialMemory({
      ...harness.config,
      sessionId: "session-neighbor-stale-check",
      staleRestoredEvidence: true,
    });
    await reopened.initialize();
    try {
      // Refresh only the body path cells at a newer timestamp so (0,64,1) remains restored-STALE.
      const refreshAt = NAVIGATION_NOW + 1_000;
      const refreshReport = await reopened.ingestSnapshot(
        snapshotOf(
          flatWorldObservations({
            minX: 0,
            maxX: 1,
            minZ: 0,
            maxZ: 0,
            floorY: 63,
            airTop: 66,
          }).map((item) => Object.freeze({ ...item, observedAt: refreshAt })),
          { capturedAt: refreshAt }
        )
      );
      assert.equal(refreshReport.ok, true);
      const neighborRules = {
        ...harness.rules,
        shapeProvider: {
          version: "test-neighbor-reader/v1",
          resolve(
            state: { readonly name: string; readonly properties: Record<string, string> },
            cell: { readonly x: number; readonly y: number; readonly z: number },
            read: { cell(x: number, y: number, z: number): unknown }
          ) {
            read.cell(cell.x, cell.y, cell.z); // already in required; must not double-count
            read.cell(0, 64, 1); // restored stale side neighbor from prior session
            return harness.rules.shapeProvider.resolve(state, cell, read as never);
          },
        },
      };
      const neighborStale = await reopened.verifyRouteTransition({
        dim: NAVIGATION_DIM,
        kind: "walk",
        from: { x: 0.5, y: 64, z: 0.5 },
        to: { x: 1.5, y: 64, z: 0.5 },
        body: NAVIGATION_BODY,
        rules: neighborRules,
        clock: () => NAVIGATION_NOW + 1,
      });
      assert.equal(neighborStale.status, "STALE", JSON.stringify(neighborStale.reasons));
      assert.deepEqual(neighborStale.reasons[0]?.cells, [{ x: 0, y: 64, z: 1 }]);
    } finally {
      await reopened.close();
    }
  } finally {
    await harness.dispose();
  }
});

test("multi-section routes prepare all required sections across passes and do not age out same-session cells after 60s", async () => {
  const harness = await createNavigationHarness();
  let reopened: ReturnType<typeof createMinecraftSpatialMemory> | undefined;
  try {
    // Build a 52-block corridor spanning 4 X-sections (cx = 0, 1, 2, 3), observed 180s ago.
    const oldAt = NAVIGATION_NOW - 180_000;
    const corridor = flatWorldObservations({
      minX: 0,
      maxX: 52,
      minZ: 0,
      maxZ: 0,
      floorY: 63,
      airTop: 66,
    }).map((item) => Object.freeze({ ...item, observedAt: oldAt }));
    await harness.observe(corridor);

    // Same-session cells observed >60s ago remain usable without artificial time expiry.
    const sameSession = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 50.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      arrival: { kind: "near", radius: 1 },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(sameSession.status, "FOUND", JSON.stringify(sameSession));
    assert.equal(sameSession.transitions.length, 49);

    // Checkpoint and reopen with cold residency so all 4 sections are non-resident on disk.
    await harness.memory.checkpoint();
    await harness.memory.close();
    reopened = createMinecraftSpatialMemory({
      ...harness.config,
      sessionId: "session-multi-section-reopen",
      staleRestoredEvidence: true,
    });
    await reopened.initialize();
    // Refresh only the immediate start zone (x=0..4) as current-session live vision.
    const startFresh = await reopened.ingestSnapshot(
      snapshotOf(
        flatWorldObservations({
          minX: 0,
          maxX: 4,
          minZ: 0,
          maxZ: 0,
          floorY: 63,
          airTop: 66,
        }),
        { capturedAt: NAVIGATION_NOW }
      )
    );
    assert.equal(startFresh.ok, true);

    const partial = await reopened.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 50.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      arrival: { kind: "near", radius: 1 },
      budget: { maxPrepareSections: 0 },
      clock: () => NAVIGATION_NOW,
    });
    assert.ok(partial.unavailableSections.length > 0);
    assert.equal(partial.status, "INSUFFICIENT_EVIDENCE");
    assert.deepEqual(partial.transitions, []);
    assert.deepEqual(partial.prefix?.transitions.map(step => step.to.x), [1.5, 2.5, 3.5, 4.5]);

    const inherited = await reopened.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 50.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      arrival: { kind: "near", radius: 1 },
      clock: () => NAVIGATION_NOW,
    });
    // Multi-pass prepare loads all 4 sections (unavailableSections=0) and
    // evidenceGate truncates honestly at the live-vision edge (prefix >= 3)
    // instead of wiping the prefix on unavailable sections.
    assert.equal(inherited.unavailableSections.length, 0, JSON.stringify(inherited));
    assert.equal(inherited.status, "INSUFFICIENT_EVIDENCE", JSON.stringify(inherited));
    assert.ok(
      (inherited.prefix?.transitions.length ?? 0) >= 3,
      `expected usable live prefix toward multi-section target, got ${JSON.stringify(inherited.prefix)}`
    );
  } finally {
    await reopened?.close().catch(() => undefined);
    await harness.dispose();
  }
});

test("route search deduplicates repeated surface reads, enforces tight caps, and respects cancellation priority", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: -8,
        maxX: 12,
        minZ: -6,
        maxZ: 6,
        floorY: 63,
        airTop: 67,
      })
    );
    const feet = { x: 0.2, y: 64, z: 0.2 };
    const found = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 8.2, y: 64, z: 0.2 },
      body: { ...NAVIGATION_BODY, feet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop", "jump"],
      arrival: { kind: "near", radius: 0.75, coordinates: "continuous" },
      goalMetric: "horizontal",
      corridor: {
        origin: feet,
        bearing: { x: 1, z: 0 },
        maxLateral: 6,
        minAlong: -2,
        maxAlong: 14.5,
      },
      geometryLimits: { maxJumpDistance: 2 },
      budget: { maxSurfaceReads: 16_384 },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(found.status, "FOUND", found.reason);
    assert.equal(found.transitions.length, 8);
    // Uncached raw reads on fractional feet + jump exceed 5,000 for 8 flat steps;
    // unique-cell deduplication keeps actual reads under 1,000.
    assert.ok(
      found.stats.surfaceReads > 0 && found.stats.surfaceReads < 1_000,
      `expected deduplicated surfaceReads < 1000, got ${found.stats.surfaceReads}`
    );

    const capped = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 8.2, y: 64, z: 0.2 },
      body: { ...NAVIGATION_BODY, feet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop", "jump"],
      arrival: { kind: "near", radius: 0.75, coordinates: "continuous" },
      goalMetric: "horizontal",
      geometryLimits: { maxJumpDistance: 2 },
      budget: { maxSurfaceReads: 16 },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(capped.status, "BUDGET_EXHAUSTED", capped.reason);
    assert.equal(capped.budget, "reads");
    assert.equal(capped.stats.surfaceReads, 16);

    const aborted = new AbortController();
    aborted.abort("caller-cancel");
    const cancelled = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 8.2, y: 64, z: 0.2 },
      body: { ...NAVIGATION_BODY, feet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop", "jump"],
      geometryLimits: { maxJumpDistance: 2 },
      budget: { maxSurfaceReads: 16 },
      signal: aborted.signal,
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(cancelled.status, "CANCELLED");

    // A caller-supplied maxSurfaceReads above the internal raw multiplier cap
    // (262,144) must still be honored without silently undercutting the budget.
    const largeCap = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 8.2, y: 64, z: 0.2 },
      body: { ...NAVIGATION_BODY, feet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop", "jump"],
      arrival: { kind: "near", radius: 0.75, coordinates: "continuous" },
      goalMetric: "horizontal",
      geometryLimits: { maxJumpDistance: 2 },
      budget: { maxSurfaceReads: 300_000 },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(largeCap.status, "FOUND", largeCap.reason);
  } finally {
    await harness.dispose();
  }
});

test("per-search reads reflect newly placed walls and reuse open cells after reconnect", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: -2,
        maxX: 6,
        minZ: -2,
        maxZ: 2,
        floorY: 63,
        airTop: 67,
      })
    );
    const feet = { x: 0.5, y: 64, z: 0.5 };
    const open = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 4.5, y: 64, z: 0.5 },
      body: { ...NAVIGATION_BODY, feet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "exact" },
      corridor: {
        origin: feet,
        bearing: { x: 1, z: 0 },
        maxLateral: 0,
        minAlong: -0.05,
        maxAlong: 5,
      },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(open.status, "FOUND", open.reason);

    // Place a solid wall across x=2; the next search must see NO_PATH_IN_MEMORY
    // (not cached air and not bogus UNSUPPORTED from the corridor along-window).
    await harness.observe([
      blockStateObservation({ x: 2, y: 64, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
      blockStateObservation({ x: 2, y: 65, z: 0 }, "stone", {}, {
        observedAt: NAVIGATION_NOW + 1,
      }),
    ]);
    const blocked = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 4.5, y: 64, z: 0.5 },
      body: { ...NAVIGATION_BODY, feet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "exact" },
      corridor: {
        origin: feet,
        bearing: { x: 1, z: 0 },
        maxLateral: 0,
        minAlong: -0.05,
        maxAlong: 5,
      },
      clock: () => NAVIGATION_NOW + 1,
    });
    assert.equal(blocked.status, "NO_PATH_IN_MEMORY", blocked.reason);
    assert.equal(blocked.transitions.length, 0);

    // A reconnect alone does not invalidate the unobstructed first step.
    harness.memory.bindSourceEpoch(NAVIGATION_EPOCH + 1);
    const reconnected = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 1.5, y: 64, z: 0.5 },
      body: { ...NAVIGATION_BODY, feet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "exact" },
      clock: () => NAVIGATION_NOW + 2,
    });
    assert.equal(reconnected.status, "FOUND", reconnected.reason);
    assert.equal(reconnected.transitions.length, 1);
  } finally {
    await harness.dispose();
  }
});

test("diagonal frontier probing deduplicates column scans and finds the farthest frontier", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 6,
        minZ: -6,
        maxZ: 0,
        floorY: 63,
        airTop: 65,
      })
    );
    const result = await harness.memory.probeRouteFrontier({
      dim: NAVIGATION_DIM,
      origin: { x: 0.5, y: 64, z: -0.5 },
      bearing: { x: Math.SQRT1_2, z: -Math.SQRT1_2 },
      maxLateral: 2,
      maxAlong: 8,
      anchorY: 64,
      from: { x: 0.5, y: 64, z: -0.5 },
      shapeProvider: harness.rules.shapeProvider,
      clock: () => NAVIGATION_NOW,
    });
    assert.ok(result.frontier, result.reason);
    assert.ok(result.frontier.unknownNeighbors > 0);
    assert.ok(result.scan.columns > 0);
  } finally {
    await harness.dispose();
  }
});

test("corridor maxAlong rejects overshooting edges and concurrent map mutation invalidates in-flight cached reads", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: -1,
        maxX: 10,
        minZ: -2,
        maxZ: 2,
        floorY: 63,
        airTop: 67,
      })
    );
    const feet = { x: 0.5, y: 64, z: 0.5 };
    const bounded = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 6.5, y: 64, z: 0.5 },
      body: { ...NAVIGATION_BODY, feet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "exact" },
      corridor: {
        origin: feet,
        bearing: { x: 1, z: 0 },
        maxLateral: 0,
        minAlong: -0.05,
        maxAlong: 3.5,
      },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(bounded.status, "NO_PATH_IN_MEMORY", bounded.reason);
    assert.equal(bounded.prefix?.endpoint.x, 3.5);

    // Trigger an observation write while a search is yielding across slices so
    // the per-search section cache invalidates via subscribeChanges.
    let scheduled = false;
    let mutationPromise: Promise<void> | null = null;
    const inflight = harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 9.5, y: 64, z: 0.5 },
      body: { ...NAVIGATION_BODY, feet },
      rules: {
        ...harness.rules,
        shapeProvider: {
          version: harness.rules.shapeProvider.version,
          resolve(state, cell, read) {
            if (!scheduled) {
              scheduled = true;
              mutationPromise = harness.observe([
                blockStateObservation({ x: 4, y: 64, z: 0 }, "stone", {}, {
                  observedAt: NAVIGATION_NOW + 1,
                }),
                blockStateObservation({ x: 4, y: 65, z: 0 }, "stone", {}, {
                  observedAt: NAVIGATION_NOW + 1,
                }),
              ]);
            }
            return harness.rules.shapeProvider.resolve(state, cell, read);
          },
        },
      },
      allowed: ["walk", "step", "drop", "jump"],
      arrival: { kind: "exact" },
      geometryLimits: { maxJumpDistance: 2 },
      budget: { maxSurfaceReads: 16_384 },
      clock: () => NAVIGATION_NOW,
    });
    const mutatedSearch = await inflight;
    if (mutationPromise !== null) await mutationPromise;
    assert.equal(mutatedSearch.status, "INVALIDATED", mutatedSearch.reason);

    // Any subsequent search after the mutation must reflect the newly placed wall.
    const afterWall = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 6.5, y: 64, z: 0.5 },
      body: { ...NAVIGATION_BODY, feet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "exact" },
      corridor: {
        origin: feet,
        bearing: { x: 1, z: 0 },
        maxLateral: 0,
        minAlong: -0.05,
        maxAlong: 8,
      },
      clock: () => NAVIGATION_NOW + 1,
    });
    assert.equal(afterWall.status, "NO_PATH_IN_MEMORY", afterWall.reason);
  } finally {
    await harness.dispose();
  }
});

test("searchRouteCandidate enriches UNKNOWN boundaries with evidenceCells", async () => {
  const harness = await createNavigationHarness();
  try {
    await harness.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 1,
        minZ: 0,
        maxZ: 0,
        floorY: 63,
        airTop: 66,
      })
    );
    const feet = { x: 0.5, y: 64, z: 0.5 };
    const search = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 5.5, y: 64, z: 0.5 },
      body: { ...NAVIGATION_BODY, feet },
      rules: harness.rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "exact" },
      clock: () => NAVIGATION_NOW,
    });
    const unknownBoundary = search.boundaries.find(
      (b) => b.status === "UNKNOWN" && (b.evidenceCells?.length ?? 0) > 0
    );
    assert.ok(
      unknownBoundary !== undefined,
      `expected enriched UNKNOWN boundary with evidenceCells: ${JSON.stringify(search.boundaries)}`
    );
  } finally {
    await harness.dispose();
  }
});

test("INC-048b: searchRouteCandidate stops section-prepare retries once budget.deadlineMs elapses", async () => {
  const harness = await createNavigationHarness();
  let reopenedBefore: ReturnType<typeof createMinecraftSpatialMemory> | undefined;
  let reopenedAfter: ReturnType<typeof createMinecraftSpatialMemory> | undefined;
  try {
    // 52-block corridor spanning 4 X-sections (cx = 0, 1, 2, 3) persisted to SQLite.
    await harness.observe(
      flatWorldObservations({
        minX: 0,
        maxX: 52,
        minZ: 0,
        maxZ: 0,
        floorY: 63,
        airTop: 66,
      })
    );
    await harness.memory.checkpoint();
    await harness.memory.close();

    // Case 1: deadline elapses right after prepareSections loads cx=1 -> breaks before 2nd search (line 974).
    reopenedAfter = createMinecraftSpatialMemory({
      ...harness.config,
      sessionId: "session-deadline-after-prepare",
      staleRestoredEvidence: false,
    });
    await reopenedAfter.initialize();
    await reopenedAfter.ingestSnapshot(
      snapshotOf(
        flatWorldObservations({ minX: 0, maxX: 4, minZ: 0, maxZ: 0, floorY: 63, airTop: 66 }),
        { capturedAt: NAVIGATION_NOW }
      )
    );
    const initialAfter = reopenedAfter.readSummary(NAVIGATION_DIM).residentSections;
    const stopAfterPrepare = await reopenedAfter.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 50.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      evidenceMode: "remembered",
      arrival: { kind: "near", radius: 1 },
      budget: { maxPrepareSections: 8, deadlineMs: NAVIGATION_NOW + 100 },
      clock: () =>
        reopenedAfter!.readSummary(NAVIGATION_DIM).residentSections > initialAfter
          ? NAVIGATION_NOW + 100
          : NAVIGATION_NOW,
    });
    assert.equal(stopAfterPrepare.searches, 1, "must skip retry run() once prepareSections consumes deadlineMs");
    assert.ok((stopAfterPrepare.preparation?.prepared ?? 0) > 0, "first prepareSections completed before deadline break");
    assert.ok(stopAfterPrepare.unavailableSections.length > 0);
    await reopenedAfter.close();
    reopenedAfter = undefined;

    // Case 2: deadline elapses right before the while-loop prepare check (line 932) -> skips prepareSections entirely.
    reopenedBefore = createMinecraftSpatialMemory({
      ...harness.config,
      sessionId: "session-deadline-before-prepare",
      staleRestoredEvidence: false,
    });
    await reopenedBefore.initialize();
    await reopenedBefore.ingestSnapshot(
      snapshotOf(
        flatWorldObservations({ minX: 0, maxX: 4, minZ: 0, maxZ: 0, floorY: 63, airTop: 66 }),
        { capturedAt: NAVIGATION_NOW }
      )
    );
    let baselineClockCalls = 0;
    const baselinePass1 = await reopenedBefore.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 50.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      evidenceMode: "remembered",
      arrival: { kind: "near", radius: 1 },
      budget: { maxPrepareSections: 0 },
      clock: () => {
        baselineClockCalls += 1;
        return NAVIGATION_NOW;
      },
    });
    assert.ok(baselinePass1.unavailableSections.length > 0);
    let beforeCalls = 0;
    const stopBeforeNextPrepare = await reopenedBefore.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      target: { x: 50.5, y: 64, z: 0.5 },
      body: NAVIGATION_BODY,
      rules: harness.rules,
      evidenceMode: "remembered",
      arrival: { kind: "near", radius: 1 },
      budget: { maxPrepareSections: 8, deadlineMs: NAVIGATION_NOW + 100 },
      clock: () => {
        beforeCalls += 1;
        // Exact call baselineClockCalls + 1 is the while-loop deadlineMs check at line 932.
        return beforeCalls <= baselineClockCalls ? NAVIGATION_NOW : NAVIGATION_NOW + 100;
      },
    });
    assert.equal(stopBeforeNextPrepare.searches, 1, "must not run 2nd search when deadline elapses before prepare");
    assert.equal(
      stopBeforeNextPrepare.preparation,
      null,
      "while-loop deadlineMs guard must skip prepareSections entirely after deadline elapses"
    );
    assert.ok(stopBeforeNextPrepare.unavailableSections.length > 0);
  } finally {
    await reopenedAfter?.close().catch(() => undefined);
    await reopenedBefore?.close().catch(() => undefined);
    await harness.dispose();
  }
});

test("off-center 1-wide staircase search preserves calibrated routes and prefixes instead of clobbering them with uncalibrated collisions", async (t) => {
  // 1-wide, 3-high descending staircase along +X (x=0..6, y=64..58, z=0) walled
  // at z=-1 and z=+1, with a solid dead-end wall at x=7.
  const buildStaircase = (closedAtX0 = false) => {
    const observations = [];
    for (let x = -1; x <= 8; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        const stairFloorY = x >= 0 && x <= 6 ? 63 - x : 999;
        for (let y = 56; y <= 69; y += 1) {
          const isStairAir =
            z === 0 &&
            x >= 0 &&
            x <= 6 &&
            !(closedAtX0 && x >= 1) &&
            y >= stairFloorY + 1 &&
            y <= stairFloorY + 3;
          observations.push(
            blockStateObservation({ x, y, z }, isStairAir ? "air" : "stone", {}, {
              observedAt: NAVIGATION_NOW,
            })
          );
        }
      }
    }
    return observations;
  };

  const cases = [
    {
      label: "off-center x=0.73 descending toward unreachable far target preserves 6-step calibrated stair prefix",
      feet: { x: 0.73, y: 64, z: 0.5 },
      target: { x: 18.5, y: 46, z: 0.5 },
      arrival: { kind: "near" as const, radius: 1.5, coordinates: "cell" as const },
      closedAtX0: false,
      expectStatus: "NO_PATH_IN_MEMORY" as const,
      expectMinPrefixSteps: 6,
      expectEndpointX: 6.5,
      expectEndpointY: 58,
    },
    {
      label: "off-center z=0.69 at bottom of 1-wide stair finds full calibrated return route to top",
      feet: { x: 6.5, y: 58, z: 0.69 },
      target: { x: 0.5, y: 64, z: 0.5 },
      arrival: { kind: "near" as const, radius: 1.5 },
      closedAtX0: false,
      expectStatus: "FOUND" as const,
      expectMinTransitions: 6,
    },
    {
      label: "off-center x=0.73 targeting nearby cell relay (|dy|<4, rawFirst=true) falls back to calibration and finds route",
      feet: { x: 0.73, y: 64, z: 0.5 },
      target: { x: 3, y: 61, z: 0 },
      arrival: { kind: "near" as const, radius: 1, coordinates: "cell" as const },
      closedAtX0: false,
      expectStatus: "FOUND" as const,
      expectMinTransitions: 4,
    },
    {
      label: "negative safety: completely walled-off cell still returns NO_PATH_IN_MEMORY with no fabricated prefix",
      feet: { x: 0.65, y: 64, z: 0.5 },
      target: { x: 6.5, y: 58, z: 0.5 },
      arrival: { kind: "near" as const, radius: 1.5 },
      closedAtX0: true,
      expectStatus: "NO_PATH_IN_MEMORY" as const,
      expectNoPrefix: true,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const harness = await createNavigationHarness();
      try {
        await harness.observe(buildStaircase(row.closedAtX0));
        const result = await harness.memory.searchRouteCandidate({
          dim: NAVIGATION_DIM,
          target: row.target,
          body: { ...NAVIGATION_BODY, feet: row.feet },
          rules: harness.rules,
          allowed: ["walk", "step", "drop"],
          arrival: row.arrival,
          goalMetric: "3d",
          calibrate: true,
          evidenceMode: "remembered",
          budget: { maxNodes: 2048, maxEdges: 8192, maxSurfaceReads: 8192, maxSearchMs: 2_000 },
          clock: () => NAVIGATION_NOW,
        });
        assert.equal(result.status, row.expectStatus, result.reason);
        if ("expectMinTransitions" in row) {
          assert.ok(
            result.transitions.length >= row.expectMinTransitions,
            `expected >=${row.expectMinTransitions} transitions, got ${result.transitions.length}`
          );
          assert.equal(result.transitions[0]?.to.x, Math.floor(row.feet.x) + 0.5);
          assert.equal(result.transitions[0]?.to.z, Math.floor(row.feet.z) + 0.5);
        }
        if ("expectMinPrefixSteps" in row) {
          assert.ok(result.prefix !== null, "expected calibrated prefix to be preserved");
          assert.ok(
            result.prefix.transitions.length >= row.expectMinPrefixSteps,
            `expected >=${row.expectMinPrefixSteps} prefix steps, got ${result.prefix.transitions.length}`
          );
          assert.equal(result.prefix.endpoint.x, row.expectEndpointX);
          assert.equal(result.prefix.endpoint.y, row.expectEndpointY);
        }
        if ("expectNoPrefix" in row) {
          assert.equal(result.prefix, null);
        }
      } finally {
        await harness.dispose();
      }
    });
  }
});
