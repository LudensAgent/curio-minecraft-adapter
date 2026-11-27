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
import { landingReached } from "../src/navigation/coordinates.ts";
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

test("segment planning rejects non-unit, ladder and inconsistent transitions", () => {
  const feet = { x: 0.5, y: 64, z: 0.5 };
  assert.equal(planSegment({ transitions: [] }, feet, 8), null);
  assert.equal(planSegment(route([{ kind: "walk", dx: 2, dy: 0, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "ladder", dx: 0, dy: 1, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "step", dx: 1, dy: 0, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "drop", dx: 1, dy: 0, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "jump", dx: 1, dy: 1, dz: 0 }]), feet, 8), null);
  assert.equal(planSegment(route([{ kind: "walk", dx: 1, dy: 1, dz: 0 }]), feet, 8), null);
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
    "ladder_not_supported"
  );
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
