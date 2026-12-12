import assert from "node:assert/strict";
import test from "node:test";

import type {
  MinecraftObservation,
  MinecraftObservationSnapshot,
} from "../src/perception/snapshot.ts";
import { measureOf, findVisibleEntity } from "../src/navigation/observation.ts";
import {
  planSegment,
  planWalkWindow,
  segmentUnsupportedReason,
  transitionDelta,
  walkVerificationEndpoints,
} from "../src/navigation/segment.ts";
import {
  DEFAULT_NAVIGATION_LIMITS,
  EMPTY_NAVIGATION_USAGE,
  addNavigationUsage,
  budgetReport,
  exhaustedSearchField,
  extendNavigationLimits,
  resolveNavigationLimits,
} from "../src/navigation/budget.ts";
import { VoxelMap } from "@ludensagent/minecraft-3d-memory";
import { landingReached } from "../src/navigation/coordinates.ts";
import { createMinecraftNavigationRules } from "../src/navigation/rules.ts";
import {
  createTimeBudgetPrefixTracker,
  searchRouteCandidate,
} from "../src/spatial/navigation.ts";
import type { SpatialReadRuntime } from "../src/spatial/read.ts";
import { MINECRAFT_SPATIAL_PROVIDER_ID } from "../src/spatial/types.ts";
import { NAVIGATION_NOW } from "./fixtures/navigation-fixtures.ts";

function snapshot(
  observations: readonly MinecraftObservation[],
  onlineState: MinecraftObservationSnapshot["onlineState"] = "online"
): MinecraftObservationSnapshot {
  return Object.freeze({
    captureId: "unit-capture",
    snapshotSeq: 1,
    capturedAt: NAVIGATION_NOW,
    sourceId: "unit",
    sourceEpoch: 3,
    environmentRevision: "unit",
    worldIdentity: "unit-world",
    dimension: "overworld",
    onlineState,
    scope: Object.freeze({
      radius: 16,
      maxEntities: 24,
      maxInventorySlots: 46,
      observations: observations.length,
      truncated: false,
      domains: Object.freeze(["self", "blocks"] as const),
    }),
    completeness: "partial",
    observations: Object.freeze([...observations]),
  });
}

function observation(
  key: string,
  propertyName: string,
  subject: MinecraftObservation["subject"],
  value: MinecraftObservation["value"],
  options: {
    readonly status?: MinecraftObservation["status"];
    readonly origin?: MinecraftObservation["origin"];
  } = {}
): MinecraftObservation {
  return Object.freeze({
    key,
    subject,
    property: { namespace: "minecraft" as const, name: propertyName },
    status: options.status ?? "observed",
    ...(options.status === "observed" || options.status === undefined
      ? { value }
      : {}),
    origin: options.origin ?? "local_sensor",
    observedAt: NAVIGATION_NOW,
    method: "unit",
    evidenceRef: key,
  });
}

test("measureOf leaves missing or unknown fields null", () => {
  const empty = measureOf(snapshot([]));
  assert.equal(empty.feet, null);
  assert.equal(empty.onGround, null);
  assert.equal(empty.support, null);
  assert.equal(empty.onlineState, "online");

  const unknown = measureOf(
    snapshot([
      observation("self.position", "self.position", { kind: "self" }, undefined as never, {
        status: "unknown",
      }),
      observation(
        "world.support_block",
        "world.support_block",
        { kind: "block", position: { x: 1, y: 2, z: 3 } },
        { type: "string", value: "stone" }
      ),
    ])
  );
  assert.equal(unknown.feet, null);
  assert.deepEqual(unknown.support, {
    position: { x: 1, y: 2, z: 3 },
    block: "stone",
  });
});

test("findVisibleEntity requires a current-view observed identity in range", () => {
  const base = [
    observation(
      "view.target_entity",
      "view.target_entity",
      { kind: "entity", entityId: "7" },
      {
        type: "json",
        schemaId: "minecraft.entity_hit.v1",
        value: { entityId: "7", name: "cow", position: { x: 6, y: 64, z: 0 } },
      },
      { origin: "current_view" }
    ),
    observation("self.position", "self.position", { kind: "self" }, {
      type: "json",
      schemaId: "minecraft.vec3.v1",
      value: { x: 0, y: 64, z: 0 },
    }),
    observation("entity.7.type", "entity.type", { kind: "entity", entityId: "7" }, {
      type: "string",
      value: "cow",
    }),
    observation("entity.7.distance", "entity.distance", { kind: "entity", entityId: "7" }, {
      type: "number",
      value: 6,
      unit: "block",
    }),
    observation("entity.7.position", "entity.position", { kind: "entity", entityId: "7" }, {
      type: "json",
      schemaId: "minecraft.vec3.v1",
      value: { x: 6, y: 64, z: 0 },
    }),
  ];
  const found = findVisibleEntity(snapshot(base), "cow", 8);
  assert.equal(found?.entityId, "7");
  assert.equal(found?.distance, 6);
  assert.equal(findVisibleEntity(snapshot([]), "cow", 8), null);
  assert.equal(findVisibleEntity(snapshot(base, "offline"), "cow", 8), null);
  assert.equal(findVisibleEntity(snapshot(base), "sheep", 8), null);
  assert.equal(findVisibleEntity(snapshot(base), "cow", 4), null);
  const inferred = findVisibleEntity(
    snapshot([
      observation(
        "entity.7.type",
        "entity.type",
        { kind: "entity", entityId: "7" },
        { type: "string", value: "cow" },
        { origin: "inferred" }
      ),
      observation(
        "entity.7.distance",
        "entity.distance",
        { kind: "entity", entityId: "7" },
        { type: "number", value: 2, unit: "block" }
      ),
    ]),
    "cow",
    8
  );
  assert.equal(inferred, null);
  const nearbyOnly = findVisibleEntity(
    snapshot(
      base.filter((item) => item.key !== "view.target_entity")
    ),
    "cow",
    8
  );
  assert.equal(nearbyOnly, null);
});

function route(transitions: readonly {
  kind: "walk" | "step" | "drop" | "jump" | "ladder";
  dx: number;
  dy: number;
  dz: number;
}[]) {
  const points = [{ x: 0.5, y: 64, z: 0.5 }];
  const mapped = transitions.map((entry, index) => {
    const from = { x: 0.5 + index * 1, y: 64, z: 0.5 };
    const to = { x: from.x + entry.dx, y: from.y + entry.dy, z: from.z + entry.dz };
    points.push(to);
    return { kind: entry.kind, from, to, cost: 1, hazards: [] };
  });
  return { transitions: mapped };
}

test("walk windows stop before a transition outside the waypoint distance limits", () => {
  const feet = { x: 0.5, y: 64, z: 0.5 };
  const east = { kind: "walk", dx: 1, dy: 0, dz: 0 } as const;
  for (const [label, dx] of [["duplicate", 0], ["short", 0.02], ["long", 2.15], ["three cells", 3]] as const) {
    const invalid = { ...east, dx };
    assert.equal(planWalkWindow(route([invalid, east]), feet, 8, 8), null, label);
    const prefix = planWalkWindow(route([east, invalid, east]), feet, 8, 8);
    assert.deepEqual(prefix?.waypoints, [{ x: 1.5, y: 64, z: 0.5 }], label);
    assert.equal(prefix?.cells, 1, label);
  }
});

test("segment planning rejects non-unit, invalid ladder geometry, and inconsistent transitions", () => {
  const feet = { x: 0.5, y: 64, z: 0.5 };
  assert.equal(planSegment({ transitions: [] }, feet, 8), null);
  assert.equal(planSegment(route([{ kind: "walk", dx: 2, dy: 0, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "ladder", dx: 0, dy: 2, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "ladder", dx: 2, dy: 0, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "step", dx: 1, dy: 0, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "drop", dx: 1, dy: 0, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "jump", dx: 1, dy: 1, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "walk", dx: 1, dy: 1, dz: 0 }]), feet, 8), null);
  const ladderAscent = planSegment(
    {
      transitions: [
        { kind: "ladder", from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 0.5, y: 65, z: 0.5 }, cost: 1, hazards: [] },
        { kind: "ladder", from: { x: 0.5, y: 65, z: 0.5 }, to: { x: 0.5, y: 66, z: 0.5 }, cost: 1, hazards: [] },
        { kind: "ladder", from: { x: 0.5, y: 66, z: 0.5 }, to: { x: 0.5, y: 67, z: 0.5 }, cost: 1, hazards: [] },
      ],
    },
    feet,
    8
  );
  assert.equal(ladderAscent?.kind, "ladder");
  assert.equal(ladderAscent?.cells, 3);
  assert.deepEqual(ladderAscent?.expectedTo, { x: 0.5, y: 67, z: 0.5 });
  assert.equal(ladderAscent?.waypoints?.length, 3);
  const ladderEntry = planSegment(
    route([{ kind: "ladder", dx: 1, dy: 0, dz: 0 }]),
    feet,
    8
  );
  assert.equal(ladderEntry?.kind, "ladder");
  assert.equal(ladderEntry?.cells, 1);
  assert.equal(ladderEntry?.direction, "E");
  assert.deepEqual(ladderEntry?.expectedTo, { x: 1.5, y: 64, z: 0.5 });
  const walk = planSegment(
    route([
      { kind: "walk", dx: 1, dy: 0, dz: 0 },
      { kind: "walk", dx: 1, dy: 0, dz: 0 },
      { kind: "walk", dx: 0, dy: 0, dz: 1 },
    ]),
    feet,
    8
  );
  assert.equal(walk?.kind, "walk");
  assert.equal(walk?.cells, 2);
  assert.equal(walk?.direction, "E");
  assert.equal(walkVerificationEndpoints(walk!, feet).length, 2);
  const diagonal = planSegment(
    route([{ kind: "walk", dx: 1, dy: 0, dz: 1 }]),
    feet,
    8
  );
  assert.equal(diagonal?.direction, "SE");

  const jumpTwo = planSegment(
    route([{ kind: "jump", dx: 2, dy: 0, dz: 0 }]),
    feet,
    8
  );
  assert.equal(jumpTwo?.kind, "jump");
  assert.equal(jumpTwo?.expectedTo.x, 2.5);
  assert.equal(jumpTwo?.direction, null);

  const halfStep = planSegment(
    route([{ kind: "step", dx: 1, dy: 0.5, dz: 0 }]),
    feet,
    8
  );
  assert.equal(halfStep?.kind, "step");
  assert.equal(halfStep?.expectedTo.y, 64.5);

  const deepDrop = planSegment(
    route([{ kind: "drop", dx: 1, dy: -2, dz: 0 }]),
    feet,
    8
  );
  assert.equal(deepDrop?.kind, "drop");
  assert.equal(deepDrop?.expectedTo.y, 62);

  assert.equal(
    segmentUnsupportedReason({
      kind: "jump",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 1.5, y: 64, z: 0.5 },
      cost: 1,
      hazards: [],
    }),
    null
  );
  assert.equal(
    segmentUnsupportedReason({
      kind: "jump",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 1.5, y: 64, z: 1.5 },
      cost: 1,
      hazards: [],
    }),
    "jump_geometry"
  );
  // Fractional feet produce float noise such as 1.0000000000000002; the
  // normalized delta must still be accepted as a unit walk/jump.
  const fractionalWalk = {
    kind: "walk" as const,
    from: { x: 1.7, y: 64, z: 0.5 },
    to: { x: 2.7, y: 64, z: 0.5 },
    cost: 1,
    hazards: [],
  };
  assert.deepEqual(transitionDelta(fractionalWalk), { dx: 1, dy: 0, dz: 0 });
  assert.equal(segmentUnsupportedReason(fractionalWalk), null);
  const fractionalJump = {
    kind: "jump" as const,
    from: { x: 0.17, y: 64, z: 0.5 },
    to: { x: 1.17, y: 64, z: 0.5 },
    cost: 1,
    hazards: [],
  };
  assert.equal(segmentUnsupportedReason(fractionalJump), null);
  assert.equal(
    segmentUnsupportedReason({
      kind: "ladder",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 0.5, y: 65, z: 0.5 },
      cost: 1,
      hazards: [],
    }),
    null
  );
  assert.equal(
    segmentUnsupportedReason({
      kind: "ladder",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 0.5, y: 66, z: 0.5 },
      cost: 1,
      hazards: [],
    }),
    "ladder_geometry"
  );
});

test("segment planning accepts diagonal straddling sub-cell centering walks while rejecting out-of-range fractional steps", () => {
  const cases = [
    {
      label: "live diagonal straddle (dx=0.75, dz=0.64, len=0.986)",
      from: { x: 76.75, y: 68, z: -257.14 },
      to: { x: 77.5, y: 68, z: -256.5 },
      expectedReason: null,
    },
    {
      label: "near-limit diagonal straddle (dx=0.79, dz=0.79, len=1.117)",
      from: { x: 0.71, y: 64, z: 0.71 },
      to: { x: 1.5, y: 64, z: 1.5 },
      expectedReason: null,
    },
    {
      label: "non-cell-centered fractional target rejected",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 0.5, y: 64, z: 0.6 },
      expectedReason: "non_integer_horizontal",
    },
    {
      label: "fractional step exceeding per-axis straddle bound (dx=1.1) rejected",
      from: { x: 0.4, y: 64, z: 0.5 },
      to: { x: 1.5, y: 64, z: 0.5 },
      expectedReason: "non_integer_horizontal",
    },
  ] as const;

  for (const row of cases) {
    const transition = {
      kind: "walk" as const,
      from: row.from,
      to: row.to,
      cost: 1,
      hazards: [],
    };
    assert.equal(segmentUnsupportedReason(transition), row.expectedReason, row.label);
    const seg = planSegment({ transitions: [transition] }, row.from, 8);
    const win = planWalkWindow({ transitions: [transition] }, row.from, 8, 8);
    if (row.expectedReason === null) {
      assert.deepEqual(seg?.waypoints, [row.to], row.label);
      assert.deepEqual(win?.waypoints, [row.to], row.label);
    } else {
      assert.equal(seg, null, row.label);
      assert.equal(win, null, row.label);
    }
  }
});

test("segment planning accepts 1-block steps and 4-block drops across recessed full-surface blocks", () => {
  const cases = [
    {
      label: "dirt_path step up to full block (+1.0625)",
      kind: "step" as const,
      fromY: 65.9375,
      toY: 67,
      expectedReason: null,
      expectWalkWindow: true,
    },
    {
      label: "soul_sand step up to full block (+1.125)",
      kind: "step" as const,
      fromY: 65.875,
      toY: 67,
      expectedReason: null,
      expectWalkWindow: true,
    },
    {
      label: "dirt_path same-level step onto full block (+0.0625)",
      kind: "step" as const,
      fromY: 65.9375,
      toY: 66,
      expectedReason: null,
      expectWalkWindow: true,
    },
    {
      label: "excessive step rise above depressed-surface tolerance (+1.2)",
      kind: "step" as const,
      fromY: 64,
      toY: 65.2,
      expectedReason: "step_geometry",
      expectWalkWindow: false,
    },
    {
      label: "dirt_path 1.5-block step rise (+1.5625)",
      kind: "step" as const,
      fromY: 65.9375,
      toY: 67.5,
      expectedReason: "step_geometry",
      expectWalkWindow: false,
    },
    {
      label: "1-block drop onto dirt_path (-1.0625)",
      kind: "drop" as const,
      fromY: 67,
      toY: 65.9375,
      expectedReason: null,
      expectWalkWindow: true,
    },
    {
      label: "4-block drop onto dirt_path (-4.0625)",
      kind: "drop" as const,
      fromY: 66,
      toY: 61.9375,
      expectedReason: null,
      expectWalkWindow: false,
    },
    {
      label: "4-block drop onto soul_sand (-4.125)",
      kind: "drop" as const,
      fromY: 66,
      toY: 61.875,
      expectedReason: null,
      expectWalkWindow: false,
    },
    {
      label: "excessive drop below depressed-surface tolerance (-4.5)",
      kind: "drop" as const,
      fromY: 66,
      toY: 61.5,
      expectedReason: "drop_geometry",
      expectWalkWindow: false,
    },
  ] as const;

  for (const row of cases) {
    const from = { x: 84.5, y: row.fromY, z: -249.5 };
    const to = { x: 85.5, y: row.toY, z: -249.5 };
    const entry = { kind: row.kind, from, to, cost: 1, hazards: [] as const };
    assert.equal(segmentUnsupportedReason(entry), row.expectedReason, row.label);

    const single = planSegment({ transitions: [entry] }, from, 8);
    if (row.expectedReason === null) {
      assert.equal(single?.kind, row.kind, row.label);
      assert.equal(single?.expectedTo.y, row.toY, row.label);
    } else {
      assert.equal(single, null, row.label);
    }

    const window = planWalkWindow({ transitions: [entry] }, from, 8, 8, {
      allowElevationSteps: true,
    });
    if (row.expectWalkWindow) {
      assert.equal(window?.cells, 1, row.label);
      assert.equal(window?.expectedTo.y, row.toY, row.label);
      assert.equal(window?.hasStepUp ?? false, row.kind === "step", row.label);
      assert.equal(window?.hasStepDown ?? false, row.kind === "drop", row.label);
    } else {
      assert.equal(window, null, row.label);
    }
  }
});

test("navigation budget validation, extension and exhaustion are cumulative", () => {
  const limits = resolveNavigationLimits({ maxSegments: 2, maxWallTimeMs: 1000 });
  assert.equal(limits.maxSegments, 2);
  assert.equal(limits.maxWallTimeMs, 1000);
  assert.throws(() => resolveNavigationLimits({ maxSegments: 0 }));
  assert.throws(() => resolveNavigationLimits({ maxSurfaceReads: 1.5 }));
  const extended = extendNavigationLimits(limits, { maxSegments: 4 });
  assert.equal(extended.maxSegments, 4);
  assert.throws(() => extendNavigationLimits(limits, { maxSegments: 1 }));
  const used = addNavigationUsage(EMPTY_NAVIGATION_USAGE, {
    segments: 2,
    distance: 1.5,
    wallTimeMs: 10,
    searchRuns: 1,
    searchNodes: 3,
    searchEdges: 4,
    surfaceReads: 5,
    sectionsPrepared: 1,
    verifications: 2,
    frontierProbes: 1,
    actions: 2,
    replans: 1,
  });
  assert.equal(used.segments, 2);
  assert.equal(
    exhaustedSearchField({ ...limits, maxSearchNodes: 2 }, used),
    "maxSearchNodes"
  );
  assert.equal(
    exhaustedSearchField({ ...limits, maxSearchNodes: 10, maxSearchEdges: 2 }, used),
    "maxSearchEdges"
  );
  assert.equal(
    exhaustedSearchField(
      { ...limits, maxSearchNodes: 10, maxSearchEdges: 10, maxSurfaceReads: 2 },
      used
    ),
    "maxSurfaceReads"
  );
  assert.equal(
    exhaustedSearchField(
      { ...limits, maxSearchNodes: 10, maxSearchEdges: 10, maxSurfaceReads: 10 },
      { ...used, searchRuns: 200 }
    ),
    "maxSearchRuns"
  );
  assert.equal(
    exhaustedSearchField(
      { ...limits, maxSearchNodes: 10, maxSearchEdges: 10, maxSurfaceReads: 10 },
      { ...used, searchRuns: 0, sectionsPrepared: 200 }
    ),
    null
  );
  const report = budgetReport(extended, used);
  assert.equal(report.remaining.segments, 2);
  assert.equal(report.remaining.wallTimeMs, 990);
  assert.equal(DEFAULT_NAVIGATION_LIMITS.maxWallTimeMs, 120_000);
});

test("a step/drop/jump landing tolerates one near cell but not a far one", () => {
  const expected = { x: 1.5, y: 65, z: 0.5 };
  // A landing in the adjacent cell is accepted when within the near radius.
  assert.equal(landingReached({ x: 2.0, y: 65, z: 0.5 }, expected), true);
  assert.equal(landingReached({ x: 2.1, y: 65, z: 0.5 }, expected), true);
  assert.equal(landingReached({ x: 1.5, y: 65.4, z: 0.5 }, expected), true);
  assert.equal(landingReached({ x: 2.5, y: 65, z: 0.5 }, expected), false);
  assert.equal(landingReached({ x: 1.5, y: 66, z: 0.5 }, expected), false);
});

test("createTimeBudgetPrefixTracker reconstructs shortest closest-to-target prefix on time-slice exhaustion", () => {
  const start = { x: -108.5, y: 52, z: -48.5 };
  const target = { x: -110.5, y: -59, z: -32.5 };
  const tracker = createTimeBudgetPrefixTracker({
    start,
    target,
    arrival: { kind: "near", radius: 2, coordinates: "cell" },
    goalMetric: "3d",
  });
  assert.equal(tracker.build(), undefined, "no moves recorded yields undefined");

  // Ignore incomplete or disconnected edges
  tracker.recordEdge({ to: { x: -108.5, y: 51, z: -47.5 } }, 0);
  tracker.recordEdge({ kind: "walk", from: { x: 99, y: 52, z: 99 }, to: { x: 100, y: 52, z: 99 } }, 0);
  tracker.recordEdge({ kind: "walk", from: start, to: { x: -107.5, y: 52, z: -48.5 }, baseCost: Number.NaN }, 0);
  assert.equal(tracker.build(), undefined);

  // Record a detour first, then a shorter staircase descending toward target down to y=49
  const detour = { x: -109.5, y: 52, z: -48.5 };
  const p1 = { x: -108.5, y: 51, z: -47.5 };
  const p2 = { x: -108.5, y: 50, z: -46.5 };
  const p3 = { x: -108.5, y: 49, z: -45.5 };
  tracker.recordEdge({ kind: "walk", from: start, to: detour, baseCost: 1 }, 0);
  tracker.recordEdge({ kind: "drop", from: detour, to: p1, baseCost: 5 }, 0);
  // Shorter direct edge to p1 replaces parent of p1 (`closest === prev`)
  tracker.recordEdge({ kind: "drop", from: start, to: p1, baseCost: 3 }, 0);
  tracker.recordEdge({ kind: "drop", from: p1, to: p2, baseCost: 3 }, 0);
  // Equal-metric sibling at same cell distance (|dx|=2 from target x=-110.5) with lower path cost g
  const p2FasterEqualMetric = { x: -112.5, y: 50, z: -46.5 };
  tracker.recordEdge({ kind: "drop", from: start, to: p2FasterEqualMetric, baseCost: 4 }, 0);
  assert.deepEqual(tracker.build()?.endpoint, p2FasterEqualMetric, "equal-metric lower-g replaces closest");

  tracker.recordEdge({ kind: "drop", from: p1, to: p2, baseCost: 10 }, 12); // worse duplicate ignored
  tracker.recordEdge({ kind: "drop", from: p2, to: p3, baseCost: 3 }, 0);

  const built = tracker.build();
  assert.ok(built !== undefined);
  assert.equal(built.atStart, false);
  assert.equal(built.atTarget, false);
  assert.deepEqual(built.endpoint, p3);
  assert.equal(built.transitions.length, 3);
  assert.deepEqual(
    built.transitions.map((t) => t.to),
    [p1, p2, p3]
  );

  tracker.reset();
  assert.equal(tracker.build(), undefined, "reset clears prior run edges");

  // Exact horizontal arrival, default near radius, maxNodes, and maxRoutePoints caps
  const exactHorizontalHit = createTimeBudgetPrefixTracker({
    start: { x: 0.5, y: 64, z: 0.5 },
    target: { x: 1.5, y: 20, z: 0.5 },
    arrival: { kind: "exact" },
    goalMetric: "horizontal",
  });
  exactHorizontalHit.recordEdge({ kind: "walk", from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 1.5, y: 64, z: 0.5 } });
  assert.equal(exactHorizontalHit.build()?.atTarget, true);

  const exactTracker = createTimeBudgetPrefixTracker({
    start: { x: 0.5, y: 64, z: 0.5 },
    target: { x: 2.5, y: 64, z: 0.5 },
    arrival: { kind: "exact" },
    goalMetric: "3d",
    maxRoutePoints: 2,
    maxNodes: 3,
  });
  exactTracker.recordEdge({ kind: "walk", from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 1.5, y: 64, z: 0.5 } });
  const oneStep = exactTracker.build();
  assert.equal(oneStep?.atTarget, false);
  exactTracker.recordEdge({ kind: "walk", from: { x: 1.5, y: 64, z: 0.5 }, to: { x: 2.5, y: 64, z: 0.5 } });
  assert.equal(exactTracker.build(), undefined, "chain exceeding maxRoutePoints returns undefined");

  const defaultNear = createTimeBudgetPrefixTracker({
    start: { x: 0.5, y: 64, z: 0.5 },
    target: { x: 3.5, y: 64, z: 0.5 },
    arrival: { kind: "near" },
    goalMetric: "3d",
    maxNodes: 2,
  });
  defaultNear.recordEdge({ kind: "walk", from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 1.5, y: 64, z: 0.5 } });
  defaultNear.recordEdge({ kind: "walk", from: { x: 1.5, y: 64, z: 0.5 }, to: { x: 2.5, y: 64, z: 0.5 } });
  const capped = defaultNear.build();
  assert.deepEqual(capped?.endpoint, { x: 1.5, y: 64, z: 0.5 }, "maxNodes bounds newly inserted nodes");
  assert.equal(capped?.atTarget, true, "endpoint within default radius=2 marks atTarget=true");
});

test("searchRouteCandidate retains gated prefix on time-slice BUDGET_EXHAUSTED and suppresses prefix on reads budget", async () => {
  const map = new VoxelMap("unit-world", {
    now: () => NAVIGATION_NOW,
    validityWindowMs: 60_000,
  });
  let seq = 0;
  for (let x = -1; x <= 8; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      for (let y = 62; y <= 67; y += 1) {
        seq += 1;
        map.observe({
          worldId: "unit-world",
          dim: "overworld",
          pos: { x, y, z },
          state: { name: y <= 63 ? "stone" : "air", properties: {} },
          stateComplete: true,
          evidence: "seen",
          source: "vision",
          observedAt: NAVIGATION_NOW,
          sessionId: "unit-session",
          sequence: seq,
        });
      }
    }
  }
  const runtime: SpatialReadRuntime = {
    map,
    manager: null,
    releasePins: () => {},
    maxPrepareBatchSections: 16,
    config: {
      databasePath: "memory://unit-world",
      world: {
        worldId: "unit-world",
        generation: "gen-1",
        adapterWorldIdentity: "unit:world",
      },
      backendWorldId: "unit-world",
      gameVersion: "1.20.4",
      providerId: MINECRAFT_SPATIAL_PROVIDER_ID,
      residency: undefined,
      timeoutMs: 5_000,
      staleRestoredEvidence: true,
    },
    sourceEpoch: 1,
    sessionId: "unit-session",
    staleRestoredEvidence: true,
  };
  const rules = createMinecraftNavigationRules();

  // Advance clock past maxSearchMs once x >= 3.5 is evaluated so backend skips buildPrefix (`clock() >= deadline`).
  let fakeClock = NAVIGATION_NOW;
  const timeSliced = await searchRouteCandidate(runtime, {
    dim: "overworld",
    body: {
      feet: { x: 0.5, y: 64, z: 0.5 },
      width: 0.6,
      height: 1.8,
      pose: "standing",
    },
    target: { x: 7.5, y: 64, z: 0.5 },
    arrival: { kind: "exact" },
    rules,
    budget: { maxSearchMs: 500 },
    clock: () => {
      fakeClock += 4;
      return fakeClock;
    },
  });
  assert.equal(timeSliced.status, "BUDGET_EXHAUSTED");
  assert.equal(timeSliced.budget, "time");
  assert.ok(timeSliced.prefix !== null, "time-sliced search must retain verified prefix");
  assert.equal(timeSliced.prefix.atStart, false);
  assert.ok(timeSliced.prefix.transitions.length >= 1);
  assert.ok(timeSliced.prefix.endpoint.x > 0.5);

  // Surface-read budget exhaustion must still return prefix: null.
  const readExhausted = await searchRouteCandidate(runtime, {
    dim: "overworld",
    body: {
      feet: { x: 0.5, y: 64, z: 0.5 },
      width: 0.6,
      height: 1.8,
      pose: "standing",
    },
    target: { x: 7.5, y: 64, z: 0.5 },
    arrival: { kind: "exact" },
    rules,
    budget: { maxSurfaceReads: 2 },
    clock: () => NAVIGATION_NOW,
  });
  assert.equal(readExhausted.status, "BUDGET_EXHAUSTED");
  assert.equal(readExhausted.budget, "reads");
  assert.equal(readExhausted.prefix, null);

  // Negative 1: remembered evidenceMode never publishes a prefix even on time-slice exhaustion.
  let rememberedClock = NAVIGATION_NOW;
  const rememberedSliced = await searchRouteCandidate(runtime, {
    dim: "overworld",
    body: {
      feet: { x: 0.5, y: 64, z: 0.5 },
      width: 0.6,
      height: 1.8,
      pose: "standing",
    },
    target: { x: 7.5, y: 64, z: 0.5 },
    arrival: { kind: "exact" },
    evidenceMode: "remembered",
    rules,
    budget: { maxSearchMs: 500 },
    clock: () => {
      rememberedClock += 4;
      return rememberedClock;
    },
  });
  assert.equal(rememberedSliced.status, "BUDGET_EXHAUSTED");
  assert.equal(rememberedSliced.prefix, null);

  // Negative 2: aborting request.signal after edges were recorded yields CANCELLED with prefix: null.
  const abortController = new AbortController();
  let abortClock = NAVIGATION_NOW;
  const cancelled = await searchRouteCandidate(runtime, {
    dim: "overworld",
    body: {
      feet: { x: 0.5, y: 64, z: 0.5 },
      width: 0.6,
      height: 1.8,
      pose: "standing",
    },
    target: { x: 7.5, y: 64, z: 0.5 },
    arrival: { kind: "exact" },
    rules,
    signal: abortController.signal,
    budget: { maxSearchMs: 2_000 },
    clock: () => {
      abortClock += 4;
      if (abortClock > NAVIGATION_NOW + 300) abortController.abort();
      return abortClock;
    },
  });
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.prefix, null);

  // Negative 3: concurrent map mutation during search yields INVALIDATED with prefix: null.
  let mutateClock = NAVIGATION_NOW;
  let mutatedOnce = false;
  const invalidated = await searchRouteCandidate(runtime, {
    dim: "overworld",
    body: {
      feet: { x: 0.5, y: 64, z: 0.5 },
      width: 0.6,
      height: 1.8,
      pose: "standing",
    },
    target: { x: 7.5, y: 64, z: 0.5 },
    arrival: { kind: "exact" },
    rules,
    budget: { maxSearchMs: 2_000 },
    clock: () => {
      mutateClock += 4;
      if (!mutatedOnce && mutateClock > NAVIGATION_NOW + 300) {
        mutatedOnce = true;
        seq += 1;
        map.observe({
          worldId: "unit-world",
          dim: "overworld",
          pos: { x: 1, y: 64, z: 0 },
          state: { name: "stone", properties: {} },
          stateComplete: true,
          evidence: "seen",
          source: "vision",
          observedAt: NAVIGATION_NOW + 1,
          sessionId: "unit-session",
          sequence: seq,
        });
      }
      return mutateClock;
    },
  });
  assert.equal(invalidated.status, "INVALIDATED");
  assert.equal(invalidated.prefix, null);

  // Negative 4: multi-run retry resets lastValidPrefix so run #1's prefix never leaks when run #2 exhausts reads or invalidates.
  const retryMap = new VoxelMap("unit-world", {
    manualResidency: true,
    now: () => NAVIGATION_NOW,
    validityWindowMs: 60_000,
  });
  const coldKey = { worldId: "unit-world", dim: "overworld", cx: 1, cz: 0, sy: 4 };
  retryMap.installDirectorySummary(
    { sections: 1, observedCells: 1, paletteEntries: 1, bytes: 64, maxSeq: 0 },
    [coldKey]
  );
  let retrySeq = 0;
  for (let x = 0; x <= 15; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      for (let y = 62; y <= 67; y += 1) {
        retrySeq += 1;
        retryMap.observe({
          worldId: "unit-world",
          dim: "overworld",
          pos: { x, y, z },
          state: { name: y <= 63 ? "stone" : "air", properties: {} },
          stateComplete: true,
          evidence: "seen",
          source: "vision",
          observedAt: NAVIGATION_NOW,
          sessionId: "unit-session",
          sequence: retrySeq,
        });
      }
    }
  }
  let prepareCalls = 0;
  const retryRuntime: SpatialReadRuntime = {
    ...runtime,
    map: retryMap,
    manager: {
      async prepare(batch: readonly typeof coldKey[]) {
        prepareCalls += 1;
        return {
          status: "ok" as const,
          prepared: [...batch],
          alreadyResident: [],
          noRecord: [],
          notReady: [],
          evicted: [],
          lease: { token: "lease-1", keys: [...batch] },
        };
      },
    } as unknown as NonNullable<SpatialReadRuntime["manager"]>,
  };
  let retryMutated = false;
  let retryClock = NAVIGATION_NOW;
  let run2Ticks = 0;
  const retriedInvalidated = await searchRouteCandidate(retryRuntime, {
    dim: "overworld",
    body: {
      feet: { x: 13.5, y: 64, z: 0.5 },
      width: 0.6,
      height: 1.8,
      pose: "standing",
    },
    target: { x: 17.5, y: 64, z: 0.5 },
    arrival: { kind: "exact" },
    rules,
    budget: { maxSearchMs: 2_000 },
    clock: () => {
      retryClock += 1;
      if (prepareCalls === 1) run2Ticks += 1;
      if (run2Ticks === 30 && !retryMutated) {
        retryMutated = true;
        retrySeq += 1;
        retryMap.observe({
          worldId: "unit-world",
          dim: "overworld",
          pos: { x: 14, y: 64, z: 0 },
          state: { name: "stone", properties: {} },
          stateComplete: true,
          evidence: "seen",
          source: "vision",
          observedAt: NAVIGATION_NOW + 1,
          sessionId: "unit-session",
          sequence: retrySeq,
        });
      }
      return retryClock;
    },
  });
  assert.equal(retriedInvalidated.searches, 2);
  assert.equal(retriedInvalidated.status, "INVALIDATED");
  assert.equal(retriedInvalidated.prefix, null, "run #1 prefix must not leak after run #2 invalidation");

  // Negative 5: when run #1 records a valid prefix and run #2 immediately hits deadline before expanding any edge,
  // run #2's BUDGET_EXHAUSTED must not leak run #1's stale pre-prepare prefix.
  retrySeq += 1;
  retryMap.observe({
    worldId: "unit-world",
    dim: "overworld",
    pos: { x: 14, y: 64, z: 0 },
    state: { name: "air", properties: {} },
    stateComplete: true,
    evidence: "seen",
    source: "vision",
    observedAt: NAVIGATION_NOW + 2,
    sessionId: "unit-session",
    sequence: retrySeq,
  });
  let prepareCalls2 = 0;
  let retryClock2 = NAVIGATION_NOW + 2;
  const retriedTimeExhaustedAtZero = await searchRouteCandidate(
    {
      ...retryRuntime,
      manager: {
        async prepare(batch: readonly typeof coldKey[]) {
          prepareCalls2 += 1;
          return {
            status: "ok" as const,
            prepared: [...batch],
            alreadyResident: [],
            noRecord: [],
            notReady: [],
            evicted: [],
            lease: { token: "lease-2", keys: [...batch] },
          };
        },
      } as unknown as NonNullable<SpatialReadRuntime["manager"]>,
    },
    {
      dim: "overworld",
      body: {
        feet: { x: 13.5, y: 64, z: 0.5 },
        width: 0.6,
        height: 1.8,
        pose: "standing",
      },
      target: { x: 17.5, y: 64, z: 0.5 },
      arrival: { kind: "exact" },
      rules,
      budget: { maxSearchMs: 1_000 },
      clock: () => {
        // Run #1 runs within maxSearchMs; as soon as run #2 starts (after prepareCalls2 === 1), jump past maxSearchMs.
        retryClock2 += prepareCalls2 === 0 ? 1 : 1_500;
        return retryClock2;
      },
    }
  );
  assert.equal(retriedTimeExhaustedAtZero.searches, 2);
  assert.equal(retriedTimeExhaustedAtZero.status, "BUDGET_EXHAUSTED");
  assert.equal(retriedTimeExhaustedAtZero.prefix, null, "run #1 prefix must be reset before run #2");
});

test("INC-072: planSegment and planWalkWindow never overshoot outside the planned target cell from an off-cell bridge stance", async (t) => {
  const northOne = {
    transitions: [
      {
        kind: "walk" as const,
        from: { x: 14.5, y: 55, z: -169.5 },
        to: { x: 14.5, y: 55, z: -170.5 },
        cost: 1,
        hazards: [],
      },
    ],
  };
  const northTwo = {
    transitions: [
      ...northOne.transitions,
      {
        kind: "walk" as const,
        from: { x: 14.5, y: 55, z: -170.5 },
        to: { x: 14.5, y: 55, z: -171.5 },
        cost: 1,
        hazards: [],
      },
    ],
  };
  const fractionalOne = {
    transitions: [
      {
        kind: "walk" as const,
        from: { x: 1.7, y: 64, z: 0.5 },
        to: { x: 2.7, y: 64, z: 0.5 },
        cost: 1,
        hazards: [],
      },
    ],
  };

  const cases = [
    {
      label: "R81 bridge-edge stance (14.51,55,-170.24) on 1-cell North step: planSegment returns null and planWalkWindow centers on (14.5,55,-170.5)",
      route: northOne,
      feet: { x: 14.51, y: 55, z: -170.24 },
      expectSegmentNull: true,
      expectWaypoints: [{ x: 14.5, y: 55, z: -170.5 }],
    },
    {
      label: "bridge-edge stance (14.51,55,-170.24) on 2-cell North walk: planSegment returns null and planWalkWindow centers both legs",
      route: northTwo,
      feet: { x: 14.51, y: 55, z: -170.24 },
      expectSegmentNull: true,
      expectWaypoints: [
        { x: 14.5, y: 55, z: -170.5 },
        { x: 14.5, y: 55, z: -171.5 },
      ],
    },
    {
      label: "already within 0.005m (< MIN_SUBCELL_CENTERING_STEP) of target center (14.50,55,-170.495): both planSegment and planWalkWindow return null without overshooting into -172",
      route: northOne,
      feet: { x: 14.5, y: 55, z: -170.495 },
      expectSegmentNull: true,
      expectWaypoints: null,
    },
    {
      label: "lateral off-cell stance (15.10,55,-169.5): planSegment returns null and planWalkWindow re-anchors into target column x=14",
      route: northOne,
      feet: { x: 15.1, y: 55, z: -169.5 },
      expectSegmentNull: true,
      expectWaypoints: [{ x: 14.5, y: 55, z: -170.5 }],
    },
    {
      label: "negative: normal in-cell offset (14.51,55,-169.70) keeps relative offset inside target cell -171",
      route: northOne,
      feet: { x: 14.51, y: 55, z: -169.7 },
      expectSegmentNull: false,
      expectWaypoints: [{ x: 14.51, y: 55, z: -170.7 }],
    },
    {
      label: "negative: non-centered fractional walk (1.7 -> 2.7) remains inside target cell 2",
      route: fractionalOne,
      feet: { x: 1.7, y: 64, z: 0.5 },
      expectSegmentNull: false,
      expectWaypoints: [{ x: 2.7, y: 64, z: 0.5 }],
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, () => {
      const seg = planSegment(row.route, row.feet, 8);
      if (row.expectSegmentNull) {
        assert.equal(seg, null, `${row.label}: expected planSegment=null, got ${JSON.stringify(seg?.expectedTo)}`);
      } else {
        assert.notEqual(seg, null, `${row.label}: expected non-null planSegment`);
      }
      const win = planWalkWindow(row.route, row.feet, 8, 6);
      if (row.expectWaypoints === null) {
        assert.equal(win, null, `${row.label}: expected planWalkWindow=null, got ${JSON.stringify(win?.waypoints)}`);
      } else {
        assert.notEqual(win, null, `${row.label}: expected non-null planWalkWindow`);
        assert.deepEqual(win!.waypoints, row.expectWaypoints);
      }
    });
  }
});
