/**
 * Tests for Phase 1 (pure-voxel visited-footprint ledger & spatial.query
 * deepest/farthest modes) and Phase 2 (explicit caller-authorized local dig
 * and bridge assistance in move.travel_to / move.explore_toward).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import type { MinecraftCapabilityBody } from "../src/capabilities/types.ts";
import { createMinecraftNavigation } from "../src/navigation/coordinator.ts";
import {
  attemptAuthorizedLocalEdit,
  normalizeNavigationEditAuthorization,
} from "../src/navigation/edit-assist.ts";
import type {
  MinecraftNavigationBody,
  MinecraftNavigationEditAuthorization,
} from "../src/navigation/types.ts";
import type { MinecraftActionResult, MinecraftMineCellActionRequest } from "../src/actions/types.ts";
import type { MinecraftBlockPosition, MinecraftObservationSnapshot } from "../src/perception/snapshot.ts";
import {
  createMinecraftFootprintLedger,
  formatVisitedExtentSummary,
  queryDeepestFootprints,
  queryFarthestFootprints,
  summarizeVisitedExtent,
  type BlockReadSeam,
  type MinecraftFootprintFact,
} from "../src/spatial/footprints.ts";
import {
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
} from "./fixtures/navigation-fixtures.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import { actionResult } from "./fixtures/spatial-fixtures.ts";

function makeInventoryObservations(
  items: readonly { name: string; count: number; slot?: number }[]
) {
  return [
    {
      key: "inventory.empty_slots",
      subject: { kind: "inventory" as const },
      property: { namespace: "minecraft" as const, name: "empty_slots" },
      status: "observed" as const,
      value: { type: "number" as const, value: Math.max(0, 36 - items.length) },
      origin: "current_view" as const,
      observedAt: 10_000,
      method: "bot.inventory",
      evidenceRef: "inventory.empty_slots",
    },
    ...items.map((entry, idx) => {
      const slot = entry.slot ?? 36 + idx;
      return {
        key: `inventory.slot.${slot}`,
        subject: { kind: "inventory" as const, slot },
        property: { namespace: "minecraft" as const, name: "slot" },
        status: "observed" as const,
        value: {
          type: "json" as const,
          schemaId: "minecraft.inventory_slot.v1",
          value: { slot, name: entry.name, count: entry.count },
        },
        origin: "current_view" as const,
        observedAt: 10_000,
        method: "bot.inventory",
        evidenceRef: `inventory.slot.${slot}`,
      };
    }),
  ];
}

function makeSnapshot(
  feet: { x: number; y: number; z: number },
  items: readonly { name: string; count: number; slot?: number }[] = [],
  dimension = "overworld",
  heldItem: string | null = null
): MinecraftObservationSnapshot {
  return {
    captureId: "cap-test",
    capturedAt: 10_000,
    onlineState: "online",
    dimension,
    environment: {
      worldIdentity: "world-1",
      worldGeneration: "gen-1",
      dimension,
      sourceEpoch: 1,
      environmentRevision: "rev-1",
    },
    observations: [
      {
        key: "self.position",
        subject: { kind: "self" as const },
        property: { namespace: "minecraft" as const, name: "position" },
        status: "observed" as const,
        value: {
          type: "json" as const,
          schemaId: "minecraft.vec3.v1",
          value: feet,
        },
        origin: "current_view" as const,
        observedAt: 10_000,
        method: "bot.entity.position",
        evidenceRef: "self.position",
      },
      {
        key: "self.on_ground",
        subject: { kind: "self" as const },
        property: { namespace: "minecraft" as const, name: "on_ground" },
        status: "observed" as const,
        value: { type: "boolean" as const, value: true },
        origin: "current_view" as const,
        observedAt: 10_000,
        method: "bot.entity.onGround",
        evidenceRef: "self.on_ground",
      },
      {
        key: "self.held_item",
        subject: { kind: "self" as const },
        property: { namespace: "minecraft" as const, name: "held_item" },
        status: "observed" as const,
        value: {
          type: "json" as const,
          schemaId: "minecraft.inventory_slot.v1",
          value: heldItem === null ? null : { name: heldItem, count: 1 },
        },
        origin: "current_view" as const,
        observedAt: 10_000,
        method: "bot.heldItem",
        evidenceRef: "self.held_item",
      },
      ...makeInventoryObservations(items),
    ],
  } as unknown as MinecraftObservationSnapshot;
}

function makeActionReceipt(
  kind: "place_cell" | "mine_cell",
  status: "completed" | "failed",
  summary = ""
): MinecraftActionResult {
  return actionResult({
    actionId: `act-${kind}-${Math.random().toString(36).slice(2, 8)}`,
    actionType: kind,
    status,
    stopReason: status === "completed" ? null : "blocked",
    observedOutcome: status === "completed" ? "confirmed" : "not_observed",
    observedEffects: [],
    summary,
  });
}

/* ------------------------------------------------------------------ Phase 1 */

function footprint(
  x: number, y: number, z: number, visitedAt: number, dimension = "the_nether"
): MinecraftFootprintFact {
  return { dimension, position: { x, y, z }, visitedAt, stale: false, fromPriorSession: false };
}

test("visited extent isolates the dimension and reports a compact grounded cluster", () => {
  const origin = footprint(-3, 68, 23, 10);
  const lowest = footprint(-1, 64, 26, 20);
  const elsewhere = footprint(900, -48, 800, 1, "overworld");
  for (const [label, entries] of [
    ["empty", []],
    ["other dimension only", [elsewhere]],
  ] as const) {
    assert.equal(summarizeVisitedExtent(entries, { dimension: "the_nether" }), null, label);
  }

  const nearby = summarizeVisitedExtent([lowest, elsewhere, origin], { dimension: "the_nether", anchor: null });
  assert.ok(nearby);
  assert.deepEqual(nearby, {
    bucketCount: 2, minX: -3, maxX: -1, minY: 64, maxY: 68, minZ: 23, maxZ: 26,
    spanX: 2, spanZ: 3, reference: origin.position, maxRadius: 4, deepest: lowest, farthestByBearing: [],
  });
  assert.equal(formatVisitedExtentSummary(nearby),
    "visited extent: x=-3..-1 z=23..26 y=64..68 (4m radius from (-3,68,23); deepest y=64 @(-1,64,26))");
});

test("visited extent reports the farthest grounded position in each occupied compass octant", () => {
  const portal = footprint(-3, 65, 23, 10);
  const north = footprint(-8, 67, -143, 20);
  const east = footprint(65, 72, 21, 30);
  const eastNearer = footprint(35, 67, 29, 40);
  const southeast = footprint(35, 67, 61, 50);
  const shaft = { ...footprint(-11, 54, -67, 60), stale: true, fromPriorSession: true };
  const entries = [shaft, eastNearer, north, southeast, portal, east];
  const extent = summarizeVisitedExtent(entries, { dimension: "the_nether" });
  assert.ok(extent);
  assert.deepEqual(extent, {
    bucketCount: 6, minX: -11, maxX: 65, minY: 54, maxY: 72, minZ: -143, maxZ: 61,
    spanX: 76, spanZ: 204, reference: portal.position, maxRadius: 166, deepest: shaft,
    farthestByBearing: [
      { bearing: "N", distance: 166, entry: north },
      { bearing: "E", distance: 68, entry: east },
      { bearing: "SE", distance: 54, entry: southeast },
    ],
  });
  const clause = formatVisitedExtentSummary(extent);
  assert.equal(clause,
    "visited extent: x=-11..65 z=-143..61 y=54..72 (max 166m from (-3,65,23); " +
    "farthest N 166m @(-8,67,-143), E 68m @(65,72,21), SE 54m @(35,67,61); deepest y=54 @(-11,54,-67))");
  assert.doesNotMatch(clause, /\b(should|explore|avoid|target|recommend)\b/i);
  assert.ok(clause.length <= 180);
});

test("visited extent ranks all eight octants around a supplied anchor and keeps the default clause compact", () => {
  const anchor = { x: 1000, y: 80, z: 1000 };
  const entries = [
    footprint(1000, 66, 996, 8), footprint(1040, 65, 960, 7),
    footprint(1064, 64, 1000, 6), footprint(1050, 63, 1050, 5),
    footprint(1000, 62, 1080, 4), footprint(940, 61, 1060, 3),
    footprint(908, 60, 1000, 2), footprint(930, 59, 930, 1),
  ];
  for (const [label, options, bearings] of [
    ["default four", {}, ["NW 99m", "W 92m", "SW 85m", "S 80m"]],
    ["all eight including the 4m boundary", { maxBearings: 8 },
      ["NW 99m", "W 92m", "SW 85m", "S 80m", "SE 71m", "E 64m", "NE 57m", "N 4m"]],
    ["one", { maxBearings: 1 }, ["NW 99m"]],
    ["none", { maxBearings: 0 }, []],
  ] as const) {
    const extent = summarizeVisitedExtent(entries, { dimension: "the_nether", anchor, ...options });
    assert.ok(extent, label);
    assert.deepEqual(extent.reference, anchor, label);
    assert.equal(extent.maxRadius, 99, label);
    assert.deepEqual(extent.farthestByBearing.map(({ bearing, distance }) => `${bearing} ${distance}m`), bearings, label);
    const clause = formatVisitedExtentSummary(extent);
    for (const bearing of bearings) assert.ok(clause.includes(bearing), `${label}: ${bearing}`);
    if (label === "default four") {
      assert.ok(clause.includes("NW 99m @(930,59,930), W 92m @(908,60,1000)"), clause);
      assert.ok(clause.length <= 260, clause);
    }
  }
});

test("visited extent keeps primary corridor endpoints alongside shaft and entry coordinates", () => {
  const shaft = footprint(24, -33, -60, 7);
  const extent = summarizeVisitedExtent([
    footprint(13, 70, -34, 1), footprint(13, 66, -285, 2), footprint(100, 62, -121, 3),
    footprint(-49, 64, -95, 4), footprint(13, 70, -5, 5), footprint(14, -61, -34, 6), shaft,
  ], { dimension: "the_nether" });
  assert.ok(extent);
  const entry = { position: { x: 20, y: 66, z: -55 }, horizontalDistance: 6 };
  const waypoints = [{ x: 21, y: 40, z: -59 }, { x: 23, y: 8, z: -60 }];
  for (const [label, details, limit, entryText] of [
    ["connected shaft", { connectedShaft: { deepest: shaft, entry } }, 300,
      "connected shaft y=-33 @(24,-33,-60), entry @(20,66,-55) 6m"],
    ["connected shaft with waypoints", { connectedShaft: { deepest: shaft, entry: { ...entry, waypoints } } }, 340,
      "entry @(20,66,-55) 6m via @(21,40,-59), @(23,8,-60)"],
    ["entry to the deepest footprint", { deepestEntry: { ...entry, horizontalDistance: 22 } }, 300,
      "deepest y=-61 @(14,-61,-34), entry @(20,66,-55) 22m"],
  ] as const) {
    const text = formatVisitedExtentSummary({ ...extent, ...details });
    const diagnostic = `${label}: ${text}`;
    assert.ok(text.includes("farthest N 251m @(13,66,-285), NE 123m @(100,62,-121)"), diagnostic);
    assert.ok(text.includes(entryText), diagnostic);
    assert.ok(text.length <= limit, diagnostic);
  }
});

test("long world coordinates keep both primary endpoints and the shaft waypoints within a bounded summary", () => {
  const visit = (x: number, y: number, z: number, time: number) => footprint(x - 29_000_000, y, z - 29_000_000, time);
  const shaft = visit(24, -33, -60, 7);
  const extent = summarizeVisitedExtent([
    visit(13, 70, -34, 1), visit(13, 66, -285, 2), visit(100, 62, -121, 3),
    visit(-49, 64, -95, 4), visit(13, 70, -5, 5), visit(14, -61, -34, 6), shaft,
  ], { dimension: "the_nether" });
  assert.ok(extent);
  const entry = {
    position: visit(20, 80, -55, 8).position, horizontalDistance: 6,
    waypoints: [visit(20, 52, -56, 9).position, visit(20, 25, -57, 10).position, visit(20, -2, -58, 11).position],
  };
  const text = formatVisitedExtentSummary({ ...extent, connectedShaft: { deepest: shaft, entry } });
  assert.ok(text.includes("farthest N 251m @(-28999987,66,-29000285), NE 123m @(-28999900,62,-29000121)"), text);
  assert.ok(text.includes("via @(-28999980,52,-29000056), @(-28999980,25,-29000057), @(-28999980,-2,-29000058)"), text);
  assert.ok(text.length <= 512, text);
});

test("visited extent resolves ties independently of ledger order and ranks before rounding", () => {
  const origin = footprint(0, 70, 0, 1);
  const east = footprint(20, 52, -1, 30);
  const west = footprint(-20, 68, 1, 29);
  const south = footprint(1, 68, 20, 29);
  const north = footprint(0, 68, -20, 50);
  const entries = [
    footprint(0, 70, 4, 1), footprint(4, 52, 4, 20),
    footprint(20, 56, 1, 20), footprint(20, 52, 1, 30),
    footprint(20, 64, 0, 40), south, north, west, east, origin,
  ];
  for (const [label, order] of [["recorded", entries], ["reversed", [...entries].reverse()]] as const) {
    const extent = summarizeVisitedExtent(order, { dimension: "the_nether" });
    assert.ok(extent, label);
    assert.deepEqual(extent.reference, origin.position, label);
    assert.deepEqual(extent.deepest, east, label);
    assert.deepEqual(extent.farthestByBearing, [
      { bearing: "E", distance: 20, entry: east }, { bearing: "W", distance: 20, entry: west },
      { bearing: "S", distance: 20, entry: south }, { bearing: "N", distance: 20, entry: north },
    ], label);
  }
});

test("footprint ledger buckets into 4x4x4 cells, persists atomically, reloads, and isolates worlds", () => {
  const dir = mkdtempSync(join(tmpdir(), "ludens-footprints-"));
  const filePath = join(dir, "visited-footprints.json");
  try {
    const ledger = createMinecraftFootprintLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "world-a",
      worldGeneration: "gen-1",
      persistThrottleMs: 5_000,
    });

    // Rejects invalid dimensions and non-finite coordinates.
    assert.equal(ledger.record("", { x: 0, y: 64, z: 0 }, 1_000), false);
    assert.equal(ledger.record("unknown", { x: 0, y: 64, z: 0 }, 1_000), false);
    assert.equal(ledger.record("overworld", { x: Number.NaN, y: 64, z: 0 }, 1_000), false);

    // The same 4x4x4 bucket retains both extreme elevations.
    assert.equal(ledger.record("overworld", { x: 1.9, y: 23.2, z: 2.1 }, 10_000), true);
    assert.equal(ledger.record("overworld", { x: 2, y: 20, z: 3 }, 11_000), true);
    assert.equal(ledger.record("overworld", { x: 2, y: 23, z: 3 }, 12_000), true);
    assert.equal(ledger.record("overworld", { x: 2, y: 22, z: 3 }, 12_250), false);
    assert.equal(ledger.record("overworld", { x: 2, y: 20, z: 3 }, 12_500), false);
    assert.equal(ledger.record("overworld", { x: 2, y: 23, z: 3 }, 12_750), false);
    assert.equal(ledger.record("overworld", { x: 2, y: 20, z: 3 }, 17_000), true);

    // Separate bucket in another dimension.
    assert.equal(ledger.record("the_nether", { x: 20, y: 32, z: 20 }, 18_000), true);
    ledger.flush();

    const expected = [
      footprint(2, 20, 3, 17_000, "overworld"),
      footprint(2, 23, 3, 12_000, "overworld"),
      footprint(20, 32, 20, 18_000, "the_nether"),
    ];
    assert.deepEqual(ledger.readAll(20_000), expected);

    // Reload in same world marks entries as fromPriorSession & stale.
    const reloaded = createMinecraftFootprintLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "world-a",
      worldGeneration: "gen-1",
    });
    const restored = expected.map((entry) => ({ ...entry, fromPriorSession: true, stale: true }));
    assert.deepEqual(reloaded.readAll(20_000), restored);

    // A shallower current-session stance in the same 4x4x4 bucket refreshes its LRU position
    // while NOT falsifying provenance by marking the deeper prior-session cell as current-session!
    assert.equal(reloaded.record("overworld", { x: 2, y: 23, z: 3 }, 99_000), true);
    assert.deepEqual(reloaded.readAll(99_000), [
      restored[2], restored[0], footprint(2, 23, 3, 99_000, "overworld"),
    ]);
    reloaded.flush();

    // Different world ignores prior world's footprints.
    const otherWorld = createMinecraftFootprintLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "world-b",
      worldGeneration: "gen-1",
    });
    assert.equal(otherWorld.readAll(20_000).length, 0);

    // Corrupt file fails soft to empty ledger.
    writeFileSync(filePath, "{bad json", "utf8");
    const corrupt = createMinecraftFootprintLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "world-a",
      worldGeneration: "gen-1",
    });
    assert.equal(corrupt.readAll(20_000).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("queryDeepestFootprints filters by radius, maxY, dimension, surfaceState, fluids, and 8-block clusters", () => {
  const entries = [
    // Deepest dry cluster near center
    { dimension: "overworld", position: { x: 10, y: -12, z: 4 }, visitedAt: 1_000, stale: false, fromPriorSession: false },
    // Within 8 blocks of (10, -12, 4) -> deduped into same cluster
    { dimension: "overworld", position: { x: 13, y: -11, z: 5 }, visitedAt: 2_000, stale: false, fromPriorSession: false },
    // Flooded deep point -> excluded when excludeFluids=true, kept when false
    { dimension: "overworld", position: { x: -20, y: -20, z: 0 }, visitedAt: 3_000, stale: false, fromPriorSession: false },
    // Blocked point (filled with stone) -> always excluded
    { dimension: "overworld", position: { x: 0, y: -30, z: 20 }, visitedAt: 4_000, stale: false, fromPriorSession: false },
    // Unloaded deep point -> kept with surfaceState="unloaded"
    { dimension: "overworld", position: { x: 30, y: 12, z: 0 }, visitedAt: 5_000, stale: true, fromPriorSession: true },
    // Outside default 64 radius
    { dimension: "overworld", position: { x: 100, y: -50, z: 0 }, visitedAt: 6_000, stale: false, fromPriorSession: false },
    // Wrong dimension
    { dimension: "the_nether", position: { x: 2, y: -40, z: 2 }, visitedAt: 7_000, stale: false, fromPriorSession: false },
  ] as const;

  const blocks = new Map<string, string>([
    ["10,-13,4", "deepslate"], ["10,-12,4", "air"], ["10,-11,4", "air"],
    ["13,-12,5", "deepslate"], ["13,-11,5", "air"], ["13,-10,5", "air"],
    ["-20,-21,0", "stone"], ["-20,-20,0", "water"], ["-20,-19,0", "air"],
    ["0,-31,20", "stone"], ["0,-30,20", "stone"], ["0,-29,20", "air"],
  ]);
  const readBlocks: BlockReadSeam = (positions) => ({
    facts: positions.map((pos) => {
      const block = blocks.get(`${pos.x},${pos.y},${pos.z}`);
      return block === undefined
        ? { status: "not_loaded", block: null }
        : { status: "observed", block };
    }),
  });

  const dryOnly = queryDeepestFootprints(entries, {
    dimension: "overworld",
    center: { x: 0, y: 64, z: 0 },
    maxHorizontalDistance: 64,
    excludeFluids: true,
    limit: 5,
    readBlocks,
  });
  assert.equal(dryOnly.points.length, 2);
  assert.deepEqual(dryOnly.points[0]!.position, { x: 10, y: -12, z: 4 });
  assert.equal(dryOnly.points[0]!.surfaceState, "dry_solid");
  assert.deepEqual(dryOnly.points[1]!.position, { x: 30, y: 12, z: 0 });
  assert.equal(dryOnly.points[1]!.surfaceState, "unloaded");
  assert.equal(dryOnly.truncated, false);

  const includeFluids = queryDeepestFootprints(entries, {
    dimension: "overworld",
    center: { x: 0, y: 64, z: 0 },
    maxHorizontalDistance: 64,
    maxY: 0,
    excludeFluids: false,
    limit: 1,
    readBlocks,
  });
  assert.equal(includeFluids.points.length, 1);
  assert.deepEqual(includeFluids.points[0]!.position, { x: -20, y: -20, z: 0 });
  assert.equal(includeFluids.points[0]!.surfaceState, "flooded");
  assert.equal(includeFluids.truncated, true);
});

test("queryFarthestFootprints filters by caller direction cone, yBand, and checks adjacentUnknown frontier", () => {
  const entries = [
    // East, far, underground (y=-10), frontier ahead is unknown
    { dimension: "overworld", position: { x: 80, y: -10, z: 5 }, visitedAt: 1_000, stale: false, fromPriorSession: false },
    // East, closer, underground (y=-12), ahead is observed
    { dimension: "overworld", position: { x: 40, y: -12, z: 0 }, visitedAt: 2_000, stale: false, fromPriorSession: false },
    // East, surface (y=68) -> filtered out by underground yBand
    { dimension: "overworld", position: { x: 120, y: 68, z: 0 }, visitedAt: 3_000, stale: false, fromPriorSession: false },
    // West -> outside East cone
    { dimension: "overworld", position: { x: -90, y: -10, z: 0 }, visitedAt: 4_000, stale: false, fromPriorSession: false },
  ] as const;

  const observed = new Map<string, string>([
    ["80,-11,5", "stone"], ["80,-10,5", "air"], ["80,-9,5", "air"],
    // (82,-10,5) deliberately unloaded -> adjacentUnknown = true
    ["40,-13,0", "stone"], ["40,-12,0", "air"], ["40,-11,0", "air"],
    ["42,-12,0", "air"], // observed -> adjacentUnknown = false
  ]);
  const readBlocks: BlockReadSeam = (positions) => ({
    facts: positions.map((pos) => {
      const block = observed.get(`${pos.x},${pos.y},${pos.z}`);
      return block === undefined
        ? { status: "not_loaded", block: null }
        : { status: "observed", block };
    }),
  });

  const eastUnderground = queryFarthestFootprints(entries, {
    dimension: "overworld",
    origin: { x: 0, y: 64, z: 0 },
    direction: "E",
    coneHalfAngleDeg: 35,
    yBand: { min: -64, max: 30 },
    readBlocks,
  });
  assert.equal(eastUnderground.points.length, 2);
  assert.deepEqual(eastUnderground.points[0]!.position, { x: 80, y: -10, z: 5 });
  assert.equal(eastUnderground.points[0]!.adjacentUnknown, true);
  assert.ok(eastUnderground.points[0]!.along > 75);
  assert.ok(
    Number.isFinite(eastUnderground.points[0]!.distance3d) &&
      eastUnderground.points[0]!.distance3d > 90
  );
  assert.deepEqual(eastUnderground.points[1]!.position, { x: 40, y: -12, z: 0 });
  assert.equal(eastUnderground.points[1]!.adjacentUnknown, false);

  // direction="any" without readBlocks returns points with unloaded state and null adjacentUnknown
  const anyDir = queryFarthestFootprints(entries, {
    dimension: "overworld",
    origin: { x: 0, y: 64, z: 0 },
    direction: "any",
    limit: 2,
  });
  assert.equal(anyDir.points.length, 2);
  assert.deepEqual(anyDir.points[0]!.position, { x: 120, y: 68, z: 0 });
  assert.equal(anyDir.points[0]!.surfaceState, "unloaded");
  assert.equal(anyDir.points[0]!.adjacentUnknown, null);
});

test("querySpatial supports deepest and farthest modes via capability and base template seams", async () => {
  const templates = createMinecraftBaseTemplates({ actions: {} as never });
  const spatialTemplate = templates.find(
    (entry) => entry.bindingKey === "minecraft-mineflayer/base/spatial_query"
  )!;

  // Input validation table for new spatial.query modes
  const validationCases: readonly [string, Record<string, unknown>, boolean][] = [
    ["default anchors mode", { category: "station" }, true],
    ["deepest mode with defaults", { mode: "deepest" }, true],
    ["deepest mode with center and maxY", { mode: "deepest", center: { x: 0, y: 64, z: 0 }, maxHorizontalDistance: 48, maxY: 20, limit: 3 }, true],
    ["farthest mode with direction and yBand", { mode: "farthest", direction: "NW", coneHalfAngleDeg: 40, yBand: { min: -32, max: 40 } }, true],
    ["farthest mode missing direction rejected", { mode: "farthest" }, false],
    ["inverted yBand rejected", { mode: "farthest", direction: "E", yBand: { min: 40, max: 10 } }, false],
    ["out-of-range coneHalfAngleDeg rejected", { mode: "farthest", direction: "E", coneHalfAngleDeg: 2 }, false],
  ];
  for (const [label, inputs, expectedOk] of validationCases) {
    assert.equal(spatialTemplate.validateInputs?.(inputs)?.ok, expectedOk, label);
  }

  const body: MinecraftCapabilityBody = {
    readEnvironmentIdentity: () => ({
      worldIdentity: "world-1",
      worldGeneration: "gen-1",
      dimension: "overworld",
      sourceEpoch: 1,
      environmentRevision: "rev-1",
    }),
    captureSnapshot: () => makeSnapshot({ x: 0.5, y: 64, z: 0.5 }),
    readBlocks: (positions) =>
      ({
        onlineState: "online",
        capturedAt: 10_000,
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        dimension: "overworld",
        worldIdentity: "world-1",
        worldGeneration: "gen-1",
        facts: positions.map((pos) => {
          const isFloor =
            (pos.x === 12 && pos.y === -16 && pos.z === 0) ||
            (pos.x === 50 && pos.y === 19 && pos.z === 4);
          return {
            position: pos,
            status: "observed" as const,
            block: isFloor ? "deepslate" : "air",
            stateId: isFloor ? 1 : 0,
            properties: {},
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: 10_000,
          };
        }),
      }) as unknown as ReturnType<NonNullable<MinecraftCapabilityBody["readBlocks"]>>,
    readFootprints: () => [
      { dimension: "overworld", position: { x: 12, y: -15, z: 0 }, visitedAt: 9_000, stale: false, fromPriorSession: false },
      { dimension: "overworld", position: { x: 50, y: 20, z: 4 }, visitedAt: 9_500, stale: false, fromPriorSession: false },
    ],
    actions: {} as never,
  };

  const capabilities = createMinecraftCapabilities({
    body,
    navigation: {} as never,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      queryAnchors: async () => [],
    } as never,
  });
  const deepest = await capabilities.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
  assert.equal(deepest.status, "completed");
  assert.equal(deepest.mode, "deepest");
  assert.equal(deepest.points?.length, 2);
  assert.deepEqual(deepest.points?.[0]?.position, { x: 12, y: -15, z: 0 });
  assert.match(deepest.summary, /deepest/i);

  const farthest = await capabilities.querySpatial({ mode: "farthest", direction: "E" });
  assert.equal(farthest.status, "completed");
  assert.equal(farthest.mode, "farthest");
  assert.equal(farthest.points?.length, 2);
  assert.deepEqual(farthest.points?.[0]?.position, { x: 50, y: 20, z: 4 });
  assert.match(farthest.summary, /farthest/i);

  // INC-048: deepest mode probes pathfinding reachability and surfaces deepest_reachable
  // across direct reachability, secondary unbiased vertical descent, none-below, empty footprints,
  // error fallback, and cancellation propagation.
  const reachableCaps = createMinecraftCapabilities({
    body,
    navigation: {} as never,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      searchRouteCandidate: async () => ({
        status: "FOUND",
        deepestReachable: { x: 12.5, y: -15, z: 0.5 },
      }),
    } as never,
  });
  const directDeep = await reachableCaps.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
  assert.equal(directDeep.deepestReachable?.matchesDeepestVisited, true);
  assert.deepEqual(directDeep.deepestReachable?.position, { x: 12, y: -15, z: 0 });
  assert.match(directDeep.summary, /deepest_reachable=\(12,-15,0\) y=-15 \[reachable in remembered map via move\.travel_to\]/);

  // Unreachable deepest visited triggers secondary vertical probe that finds deeper branch in another direction.
  let probeCall = 0;
  const partialCaps = createMinecraftCapabilities({
    body,
    navigation: {} as never,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      searchRouteCandidate: async () => {
        probeCall += 1;
        return probeCall === 1
          ? { status: "NO_PATH_IN_MEMORY", deepestReachable: { x: 4.5, y: 42, z: 0.5 } }
          : { status: "NO_PATH_IN_MEMORY", deepestReachable: { x: -3.5, y: 28, z: 2.5 } };
      },
    } as never,
  });
  const partialDeep = await partialCaps.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
  assert.equal(probeCall, 2);
  assert.equal(partialDeep.deepestReachable?.matchesDeepestVisited, false);
  assert.deepEqual(partialDeep.deepestReachable?.position, { x: -4, y: 28, z: 2 });
  assert.match(
    partialDeep.summary,
    /deepest_reachable=\(-4,28,2\) y=28 \[reachable in remembered map via move\.travel_to; deepest visited \(12,-15,0\) unreachable \(NO_PATH_IN_MEMORY\)\]/
  );

  // None reachable below current Y reports none_below_current_y explicitly.
  const noneCaps = createMinecraftCapabilities({
    body,
    navigation: {} as never,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      searchRouteCandidate: async () => ({ status: "NO_PATH_IN_MEMORY", deepestReachable: null }),
    } as never,
  });
  const noneDeep = await noneCaps.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
  assert.equal(noneDeep.deepestReachable, null);
  assert.match(noneDeep.summary, /deepest_reachable=none_below_current_y\(64\)/);

  // Empty visited footprints still probe vertically from current feet.
  const emptyBody: MinecraftCapabilityBody = { ...body, readFootprints: () => [] };
  const emptyCaps = createMinecraftCapabilities({
    body: emptyBody,
    navigation: {} as never,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      searchRouteCandidate: async () => ({ status: "NO_PATH_IN_MEMORY", deepestReachable: { x: 2.5, y: 50, z: 0.5 } }),
    } as never,
  });
  const emptyDeep = await emptyCaps.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
  assert.deepEqual(emptyDeep.deepestReachable?.position, { x: 2, y: 50, z: 0 });
  assert.match(emptyDeep.summary, /deepest_reachable=\(2,50,0\) y=50/);

  // Non-abort probe error falls back gracefully with diagnostic while aborted signal cancels cleanly.
  const failingCaps = createMinecraftCapabilities({
    body,
    navigation: {} as never,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      searchRouteCandidate: async () => {
        throw new Error("probe transient failure");
      },
    } as never,
  });
  const fallbackDeep = await failingCaps.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
  assert.equal(fallbackDeep.status, "completed");
  assert.ok(fallbackDeep.diagnostics.some((d) => d.includes("probe transient failure")));

  const abortController = new AbortController();
  abortController.abort();
  const cancelledDeep = await failingCaps.querySpatial({
    mode: "deepest",
    maxHorizontalDistance: 64,
    signal: abortController.signal,
  });
  assert.equal(cancelledDeep.status, "cancelled");
  assert.equal(cancelledDeep.stopReason, "cancelled");

  // INC-048b: strict total wall-time budget (450ms deadlineMs), skips secondary probe when
  // remaining budget < 25ms, and retries resident-only (maxPrepareSections=0) on prepare error.
  let fakeNow = 10_000;
  const seenBudgets: Array<{
    maxNodes?: number;
    maxEdges?: number;
    maxSurfaceReads?: number;
    maxSections?: number;
    maxPrepareSections?: number;
    maxSearchMs?: number;
    deadlineMs?: number;
  }> = [];
  const budgetCaps = createMinecraftCapabilities({
    body,
    navigation: {} as never,
    now: () => fakeNow,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      searchRouteCandidate: async (req: { budget?: Record<string, number> }) => {
        seenBudgets.push({ ...(req.budget ?? {}) });
        fakeNow += 435; // leaves 15ms < 25ms -> secondary vertical probe must be skipped
        return { status: "NO_PATH_IN_MEMORY", deepestReachable: { x: 4.5, y: 40, z: 0.5 } };
      },
    } as never,
  });
  const budgetRes = await budgetCaps.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
  assert.equal(seenBudgets.length, 1, "secondary vertical probe skipped when <25ms budget remains");
  assert.equal(seenBudgets[0]?.maxNodes, 16_384);
  assert.equal(seenBudgets[0]?.maxEdges, 163_840);
  assert.equal(seenBudgets[0]?.maxSurfaceReads, 262_144);
  assert.equal(seenBudgets[0]?.maxSections, 256);
  assert.equal(seenBudgets[0]?.maxPrepareSections, 64);
  assert.equal(seenBudgets[0]?.deadlineMs, 10_450);
  assert.equal(seenBudgets[0]?.maxSearchMs, 350);
  assert.deepEqual(budgetRes.deepestReachable?.position, { x: 4, y: 40, z: 0 });

  // Prepare contention error falls back to resident-only (maxPrepareSections=0) and still returns deepestReachable.
  let fallbackNow = 20_000;
  const prepareCapsSeen: number[] = [];
  const prepareFallbackCaps = createMinecraftCapabilities({
    body,
    navigation: {} as never,
    now: () => fallbackNow,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      searchRouteCandidate: async (req: { budget?: { maxPrepareSections?: number } }) => {
        const cap = req.budget?.maxPrepareSections ?? -1;
        prepareCapsSeen.push(cap);
        fallbackNow += 5;
        if (cap > 0) throw new Error("working set operation already in progress");
        return { status: "FOUND", deepestReachable: { x: 12.5, y: -15, z: 0.5 } };
      },
    } as never,
  });
  const recovered = await prepareFallbackCaps.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
  assert.deepEqual(prepareCapsSeen, [64, 0]);
  assert.equal(recovered.status, "completed");
  assert.equal(recovered.deepestReachable?.matchesDeepestVisited, true);
  assert.match(recovered.summary, /deepest_reachable=\(12,-15,0\)/);
  assert.ok(recovered.diagnostics.some((d) => d.includes("retrying resident-only")));

  // Fallback suppression: when <15ms remains or signal aborts mid-probe, do NOT retry resident-only.
  const suppressionCases: readonly [string, boolean][] = [
    ["timeout leaves <15ms", false],
    ["signal aborted during first probe", true],
  ];
  for (const [label, abortMidProbe] of suppressionCases) {
    let now = 30_000;
    const seenCaps: number[] = [];
    const ac = new AbortController();
    const caps = createMinecraftCapabilities({
      body,
      navigation: {} as never,
      now: () => now,
      spatial: {
        ingestSnapshot: async () => ({ ok: true }),
        searchRouteCandidate: async (req: { budget?: { maxPrepareSections?: number } }) => {
          seenCaps.push(req.budget?.maxPrepareSections ?? -1);
          if (abortMidProbe) {
            ac.abort();
          } else {
            now += 440; // leaves 10ms < 15ms
          }
          throw new Error("prepare contended");
        },
      } as never,
    });
    const out = await caps.querySpatial({
      mode: "deepest",
      maxHorizontalDistance: 64,
      signal: ac.signal,
    });
    assert.deepEqual(seenCaps, [64], `${label}: must not retry resident-only`);
    if (abortMidProbe) {
      assert.equal(out.status, "cancelled", label);
      assert.equal(out.stopReason, "cancelled", label);
    } else {
      assert.equal(out.status, "completed", label);
      assert.equal(out.deepestReachable, null, label);
      assert.ok(out.diagnostics.some((d) => d.includes("prepare contended")), label);
    }
  }
});

/* ------------------------------------------------------------------ Phase 2 */

test("normalizeNavigationEditAuthorization validates fail-closed across valid and invalid inputs", () => {
  assert.equal(
    normalizeNavigationEditAuthorization({
      dig: true,
      maxEdits: 4,
      tool: "stone_pickaxe",
    } as unknown as MinecraftNavigationEditAuthorization),
    'editAuthorization.tool must be an object like { item: "stone_pickaxe", inventorySlot?: 36 }',
  );
  const cases: readonly [string, unknown, "null" | "valid" | "error"][] = [
    ["undefined disables edits", undefined, "null"],
    ["explicit false disables edits", { dig: false, place: false }, "null"],
    ["non-object rejected", "yes", "error"],
    ["non-boolean dig rejected", { dig: 1, maxEdits: 2 }, "error"],
    ["non-boolean place rejected", { place: "yes", maxEdits: 2 }, "error"],
    ["dig without maxEdits rejected", { dig: true }, "error"],
    ["maxEdits zero rejected", { dig: true, maxEdits: 0 }, "error"],
    ["maxEdits at cap accepted", { dig: true, maxEdits: 128 }, "valid"],
    ["maxEdits above cap rejected", { dig: true, maxEdits: 129 }, "error"],
    ["place without bridgeItems rejected", { place: true, maxEdits: 2 }, "error"],
    ["item alone grants no placement", { placeItem: "stone" }, "null"],
    ["blank exact item rejected", { place: true, maxEdits: 1, placeItem: "  " }, "error"],
    ["malformed exact item rejected", { place: true, maxEdits: 1, placeItem: 3 }, "error"],
    ["contradictory item permissions rejected", { place: true, maxEdits: 1, placeItem: "dirt", bridgeItems: ["stone"] }, "error"],
    ["single floor item authorized", { place: true, maxEdits: 1, placeItem: "stone" }, "valid"],
    ["place with empty bridgeItems rejected", { place: true, maxEdits: 2, bridgeItems: [] }, "error"],
    ["place with blank bridgeItem rejected", { place: true, maxEdits: 2, bridgeItems: ["  "] }, "error"],
    ["dig with non-array bridgeItems rejected", { dig: true, maxEdits: 2, bridgeItems: "cobblestone" }, "error"],
    ["bad tool object rejected", { dig: true, maxEdits: 2, tool: { item: "" } }, "error"],
    ["out-of-range tool slot rejected", { dig: true, maxEdits: 2, tool: { item: "iron_pickaxe", inventorySlot: 99 } }, "error"],
    ["non-boolean avoidHazards rejected", { dig: true, maxEdits: 2, avoidHazards: "no" }, "error"],
    ["valid dig-only authorization", { dig: true, maxEdits: 4, tool: { item: "stone_pickaxe", inventorySlot: 36 } }, "valid"],
    ["valid place-only authorization", { place: true, maxEdits: 3, bridgeItems: ["cobblestone", "dirt"] }, "valid"],
    ["valid dig+place authorization", { dig: true, place: true, maxEdits: 8, bridgeItems: ["cobblestone"], avoidHazards: false }, "valid"],
  ];

  for (const [label, raw, kind] of cases) {
    const res = normalizeNavigationEditAuthorization(
      raw as MinecraftNavigationEditAuthorization | undefined
    );
    if (kind === "null") {
      assert.equal(res, null, label);
    } else if (kind === "error") {
      assert.equal(typeof res, "string", label);
    } else {
      assert.ok(res !== null && typeof res === "object", label);
    }
  }
});

test("attemptAuthorizedLocalEdit enforces hazards, protected blocks, reach, budget, inventory, and cancellation", async (t) => {
  const feet = { x: 0.5, y: 64, z: 0.5 };
  const boundary = {
    kind: "walk" as const,
    status: "BLOCKED" as const,
    reason: "blocked" as const,
    from: feet,
    to: { x: 1.5, y: 64, z: 0.5 },
    detail: "wall",
  };
  const authDig = normalizeNavigationEditAuthorization({
    dig: true,
    maxEdits: 4,
    tool: { item: "stone_pickaxe" },
  });
  const authPlace = normalizeNavigationEditAuthorization({
    place: true,
    maxEdits: 2,
    bridgeItems: ["cobblestone"],
  });
  assert.ok(authDig !== null && typeof authDig === "object");
  assert.ok(authPlace !== null && typeof authPlace === "object");

  const makeBody = (
    world: Map<string, string>,
    opts?: { mineFail?: boolean; placeFail?: boolean; omitReadBlocks?: boolean }
  ) => {
    const mined: { x: number; y: number; z: number }[] = [];
    const mineTools: MinecraftMineCellActionRequest["tool"][] = [];
    const placed: { x: number; y: number; z: number; item: string }[] = [];
    const body = {
      ...(opts?.omitReadBlocks
        ? {}
        : {
            readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
              facts: positions.map((pos) => {
                const block = world.get(`${pos.x},${pos.y},${pos.z}`);
                return block === undefined
                  ? { position: pos, status: "observed" as const, block: "air" }
                  : { position: pos, status: "observed" as const, block };
              }),
            }),
          }),
      actions: {
        mineCell: async (req: MinecraftMineCellActionRequest) => {
          mined.push(req.position);
          mineTools.push(req.tool);
          if (opts?.mineFail) return makeActionReceipt("mine_cell", "failed", "tool_broken");
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
          return makeActionReceipt("mine_cell", "completed", "mined");
        },
        equip: () => assert.fail("local edit dispatched equip directly"),
        unequip: () => assert.fail("local edit dispatched unequip directly"),
        placeCell: async (req: { position: { x: number; y: number; z: number }; item: string }) => {
          placed.push({ ...req.position, item: req.item });
          if (opts?.placeFail) return makeActionReceipt("place_cell", "failed", "no_support");
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, req.item);
          return makeActionReceipt("place_cell", "completed", "placed");
        },
      },
    } as unknown as MinecraftNavigationBody;
    return { body, mined, mineTools, placed };
  };

  const bareDig = normalizeNavigationEditAuthorization({ dig: true, maxEdits: 4 });
  const explicitEmptyDig = normalizeNavigationEditAuthorization({ dig: true, maxEdits: 4, tool: { item: "empty" } });
  assert.ok(bareDig !== null && typeof bareDig === "object");
  assert.ok(explicitEmptyDig !== null && typeof explicitEmptyDig === "object");
  for (const { block, held, auth, allowed } of [
    { block: "stone", held: null, auth: bareDig, allowed: false },
    { block: "minecraft:deepslate_iron_ore", held: "oak_log", auth: bareDig, allowed: false },
    { block: "stone", held: null, auth: explicitEmptyDig, allowed: true },
    { block: "stone", held: null, auth: authDig, allowed: true },
    { block: "stone", held: "minecraft:iron_pickaxe", auth: bareDig, allowed: true },
    { block: "dirt", held: null, auth: bareDig, allowed: true },
  ]) {
    const label = `${block}, held=${held}, tool=${auth.tool?.item}`;
    const env = makeBody(new Map([["1,63,0", "stone"], ["1,64,0", "dirt"], ["1,65,0", block]]));
    const outcome = await attemptAuthorizedLocalEdit({
      body: env.body,
      snapshot: makeSnapshot(feet, [], "overworld", held),
      feet,
      boundary,
      auth,
      remainingEdits: 4,
    });
    assert.equal(outcome.applied, allowed, label);
    assert.equal(outcome.editsSpent, allowed ? 2 : 0, label);
    assert.equal(env.mined.length, allowed ? 2 : 0, label);
    if (!allowed) {
      assert.deepEqual(outcome.actions, [], label);
      assert.equal(outcome.budgetExhausted, false, label);
      const expectedHeld = held === null ? "bare-handed" : `with ${held}`;
      assert.match(outcome.diagnostic ?? "", new RegExp(`${expectedHeld}.*pass editAuthorization\\.tool.*empty`), label);
    }
  }

  const wearCases = [
    ...["iron_sword", "trident"].flatMap(held =>
      ["dirt", "oak_log", "oak_leaves"].map(block => [held, block, undefined, "wear"] as const)
    ),
    ["minecraft:iron_sword", "minecraft:oak_log", undefined, "wear", "tall_grass"],
    ["iron_sword", "stone", undefined, "pickaxe"],
    ["iron_sword", "iron_ore", undefined, "pickaxe"],
    ["iron_sword", "dirt", "empty"],
    ["iron_sword", "oak_log", "empty"],
    ["iron_sword", "dirt", "iron_sword"],
    ["iron_sword", "oak_log", "iron_sword"],
    ["iron_sword", "dirt", "iron_shovel"],
    ...["iron_sword", "trident"].flatMap(held =>
      ["minecraft:cobweb", "bamboo", "tall_grass", "torch", "oak_sapling"].map(block => [held, block] as const)
    ),
  ] as const;
  for (const [held, block, item, refusal, leadingBlock] of wearCases) {
    await t.test(`${block}, held=${held}, tool=${item ?? "omitted"}`, async () => {
      const auth = normalizeNavigationEditAuthorization({
        dig: true,
        maxEdits: 4,
        ...(item === undefined ? {} : { tool: { item } }),
      });
      assert.ok(auth !== null && typeof auth === "object");
      const env = makeBody(new Map([
        ["1,63,0", "stone"],
        ["1,64,0", leadingBlock ?? "air"],
        ["1,65,0", block],
      ]));
      const outcome = await attemptAuthorizedLocalEdit({
        body: env.body,
        snapshot: makeSnapshot(feet, [{ name: held, count: 1 }, { name: "iron_shovel", count: 1 }], "overworld", held),
        feet,
        boundary,
        auth,
        remainingEdits: 4,
      });
      const expectedDiagnostic = refusal === "wear"
        ? `refused to mine ${block} at (1,65,0) with ${held} (costs 2 durability/block) — pass editAuthorization.tool: { item: "empty" } or { item: "<tool>" }`
        : refusal === "pickaxe"
          ? `refused to mine ${block} at (1,65,0) with ${held} — pass editAuthorization.tool: { item: "<pickaxe>" } or { item: "empty" } (no drop)`
          : null;
      assert.equal(outcome.diagnostic, expectedDiagnostic);
      assert.equal(outcome.applied, refusal === undefined);
      assert.equal(outcome.editsSpent, refusal === undefined ? 1 : 0);
      assert.equal(outcome.budgetExhausted, false);
      if (refusal === undefined) {
        assert.deepEqual(env.mined, [{ x: 1, y: 65, z: 0 }]);
        assert.deepEqual(env.mineTools, [item === undefined ? undefined : { item }]);
      } else {
        assert.deepEqual(env.mined, []);
        assert.deepEqual(outcome.actions, []);
      }
    });
  }

  const jumpBoundary = { ...boundary, to: { x: 2.5, y: 64, z: 0.5 } };
  const leaves = [{ x: 1, y: 66, z: 0 }, { x: 2, y: 67, z: 0 }];
  for (const row of [
    { label: "clears near foliage first", allowed: true },
    { label: "dig disabled", auth: authPlace, diagnostic: /dig is not authorized/ },
    { label: "bare hand cannot harvest stone", landing: "stone", diagnostic: /bare-handed/ },
    { label: "water beside landing leaf", hazard: true, diagnostic: /adjacent water/ },
    { label: "two leaves exceed one edit", budget: 1, diagnostic: /exceeds remaining/ },
    { label: "cannot bridge distant landing", floor: "air", auth: { ...authPlace, dig: true }, diagnostic: /floor support/ },
  ]) {
    const world = new Map([
      ["2,63,0", row.floor ?? "stone"], ["1,66,0", "oak_leaves"], ["2,67,0", row.landing ?? "oak_leaves"],
    ]);
    if (row.hazard) world.set("2,67,1", "water");
    const env = makeBody(world);
    const result = await attemptAuthorizedLocalEdit({
      body: env.body, snapshot: makeSnapshot(feet), feet, boundary: jumpBoundary,
      auth: row.auth ?? bareDig, remainingEdits: row.budget ?? 4,
    });
    assert.deepEqual(env.mined, row.allowed ? leaves : [], row.label);
    assert.deepEqual(env.placed, [], row.label);
    assert.deepEqual(result.editedCells ?? [], env.mined, row.label);
    assert.equal(result.budgetExhausted, row.budget === 1, row.label);
    if (row.diagnostic) assert.match(result.diagnostic ?? "", row.diagnostic, row.label);
  }

  for (const mode of ["walk", "jump"] as const) {
    const env = makeBody(new Map([["1,63,0", "stone"], ["0,66,0", "oak_leaves"], ["1,67,0", "oak_leaves"]]));
    await attemptAuthorizedLocalEdit({
      body: env.body, snapshot: makeSnapshot(feet), feet, boundary, mode, auth: bareDig, remainingEdits: 4,
    });
    assert.deepEqual(env.mined, mode === "walk" ? [] : [{ x: 0, y: 66, z: 0 }, { x: 1, y: 67, z: 0 }], mode);
  }

  // 1. Pre-aborted signal returns without action
  const abortCtrl = new AbortController();
  abortCtrl.abort("stop");
  const aborted = await attemptAuthorizedLocalEdit({
    body: makeBody(new Map()).body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
    signal: abortCtrl.signal,
  });
  assert.equal(aborted.applied, false);
  assert.equal(aborted.editsSpent, 0);

  // 2. Zero remaining edits -> budgetExhausted
  const exhausted = await attemptAuthorizedLocalEdit({
    body: makeBody(new Map()).body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 0,
  });
  assert.equal(exhausted.budgetExhausted, true);

  // 3. Protected block (chest) refused
  const chestWorld = new Map([
    ["1,63,0", "stone"],
    ["1,64,0", "chest"],
    ["1,65,0", "air"],
  ]);
  const chestRes = makeBody(chestWorld);
  const chestOut = await attemptAuthorizedLocalEdit({
    body: chestRes.body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(chestOut.applied, false);
  assert.equal(chestRes.mined.length, 0);
  assert.match(chestOut.diagnostic ?? "", /protected/i);

  // 4. Adjacent lava hazard refused when avoidHazards=true
  const lavaWorld = new Map([
    ["1,63,0", "stone"],
    ["1,64,0", "stone"],
    ["1,65,0", "air"],
    ["2,64,0", "lava"],
  ]);
  const lavaRes = makeBody(lavaWorld);
  const lavaOut = await attemptAuthorizedLocalEdit({
    body: lavaRes.body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(lavaOut.applied, false);
  assert.equal(lavaRes.mined.length, 0);
  assert.match(lavaOut.diagnostic ?? "", /lava/i);

  // 5. Wall requiring 2 digs refuses cleanly if remainingEdits=1 (budgetExhausted)
  const wallWorld = new Map([
    ["1,63,0", "stone"],
    ["1,64,0", "stone"],
    ["1,65,0", "stone"],
  ]);
  const tightRes = makeBody(new Map(wallWorld));
  const tightOut = await attemptAuthorizedLocalEdit({
    body: tightRes.body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 1,
  });
  assert.equal(tightOut.budgetExhausted, true);
  assert.equal(tightRes.mined.length, 0);

  // 6. Wall succeeds when remainingEdits >= 2
  const digRes = makeBody(new Map(wallWorld));
  const digOut = await attemptAuthorizedLocalEdit({
    body: digRes.body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(digOut.applied, true);
  assert.equal(digOut.editsSpent, 2);
  assert.equal(digRes.mined.length, 2);

  // 7. Missing floor refuses when inventory lacks caller's authorized bridgeItems (never substitutes dirt!)
  const gapWorld = new Map([
    ["1,63,0", "air"],
    ["1,64,0", "air"],
    ["1,65,0", "air"],
  ]);
  const noBlockRes = makeBody(new Map(gapWorld));
  const noBlockOut = await attemptAuthorizedLocalEdit({
    body: noBlockRes.body,
    snapshot: makeSnapshot(feet, [{ name: "dirt", count: 16 }]),
    feet,
    boundary,
    auth: authPlace,
    remainingEdits: 2,
  });
  assert.equal(noBlockOut.applied, false);
  assert.equal(noBlockRes.placed.length, 0);
  assert.match(noBlockOut.diagnostic ?? "", /bridgeItems/i);

  // 8. Missing floor bridges cleanly when caller's authorized cobblestone is in inventory
  const bridgeRes = makeBody(new Map(gapWorld));
  const bridgeOut = await attemptAuthorizedLocalEdit({
    body: bridgeRes.body,
    snapshot: makeSnapshot(feet, [{ name: "cobblestone", count: 8 }]),
    feet,
    boundary,
    auth: authPlace,
    remainingEdits: 2,
  });
  assert.equal(bridgeOut.applied, true);
  assert.equal(bridgeOut.editsSpent, 1);
  assert.deepEqual(bridgeRes.placed, [{ x: 1, y: 63, z: 0, item: "cobblestone" }]);

  // 9. Missing readBlocks, non-adjacent boundary, unobserved cells, dig-unauthorized, direct fluid,
  //    step-up headroom dig, mineCell failure, mid-dig cancel, place-unauthorized, placeCell failure, no-op
  const noReadOut = await attemptAuthorizedLocalEdit({
    body: makeBody(new Map(), { omitReadBlocks: true }).body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(noReadOut.applied, false);
  assert.match(noReadOut.diagnostic ?? "", /readBlocks/i);

  const farBoundary = { ...boundary, to: { x: 4.5, y: 64, z: 0.5 } };
  const farOut = await attemptAuthorizedLocalEdit({
    body: makeBody(new Map()).body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary: farBoundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(farOut.applied, false);
  assert.match(farOut.diagnostic ?? "", /not a 1-block/i);

  const unobsBody = {
    readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
      facts: positions.map((pos) => ({ position: pos, status: "not_loaded" as const, block: null })),
    }),
    actions: {},
  } as unknown as MinecraftNavigationBody;
  const unobsOut = await attemptAuthorizedLocalEdit({
    body: unobsBody,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(unobsOut.applied, false);
  assert.match(unobsOut.diagnostic ?? "", /not fully observed/i);

  // Dig not authorized on wall
  const digDenied = await attemptAuthorizedLocalEdit({
    body: makeBody(new Map(wallWorld)).body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authPlace,
    remainingEdits: 4,
  });
  assert.equal(digDenied.applied, false);
  assert.match(digDenied.diagnostic ?? "", /dig is not authorized/i);

  // Direct fluid at target feet refused
  const directFluid = await attemptAuthorizedLocalEdit({
    body: makeBody(new Map([["1,63,0", "stone"], ["1,64,0", "water"], ["1,65,0", "air"]])).body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(directFluid.applied, false);
  assert.match(directFluid.diagnostic ?? "", /fluid/i);

  // Step-up headroom dig (3 blocks: stepUpHead (0,66,0) first to avoid eye->toHead occlusion, then feet (1,65,0), then head (1,66,0))
  const stepUpBoundary = { ...boundary, kind: "step" as const, to: { x: 1.5, y: 65, z: 0.5 } };
  const stepUpWorld = new Map([
    ["1,64,0", "stone"],
    ["1,65,0", "stone"],
    ["1,66,0", "stone"],
    ["0,66,0", "stone"],
  ]);
  const stepUpRes = makeBody(new Map(stepUpWorld));
  const stepUpOut = await attemptAuthorizedLocalEdit({
    body: stepUpRes.body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary: stepUpBoundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(stepUpOut.applied, true);
  assert.equal(stepUpOut.editsSpent, 3);
  assert.deepEqual(stepUpRes.mined, [
    { x: 0, y: 66, z: 0 },
    { x: 1, y: 65, z: 0 },
    { x: 1, y: 66, z: 0 },
  ]);

  // 2-high tunnel occlusion enforcement: mining toHead (1,66,0) fails with target_occluded
  // if overhead stepUpHead (0,66,0) has not been cleared first.
  const occWorld = new Map(stepUpWorld);
  const occBody = {
    readBlocks: makeBody(occWorld).body.readBlocks,
    actions: {
      mineCell: async (req: { position: { x: number; y: number; z: number } }) => {
        if (
          req.position.x === 1 &&
          req.position.y === 66 &&
          req.position.z === 0 &&
          occWorld.get("0,66,0") !== "air"
        ) {
          return makeActionReceipt("mine_cell", "failed", "target_occluded");
        }
        occWorld.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
        return makeActionReceipt("mine_cell", "completed", "mined");
      },
    },
  } as unknown as MinecraftNavigationBody;
  const occOut = await attemptAuthorizedLocalEdit({
    body: occBody,
    snapshot: makeSnapshot(feet),
    feet,
    boundary: stepUpBoundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(occOut.applied, true, occOut.diagnostic ?? undefined);
  assert.equal(occOut.editsSpent, 3);

  // Failed mineCell reports honestly
  const failMineOut = await attemptAuthorizedLocalEdit({
    body: makeBody(new Map(wallWorld), { mineFail: true }).body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(failMineOut.applied, false);
  assert.match(failMineOut.diagnostic ?? "", /mineCell failed/i);

  // Mid-dig cancellation stops after 1st block
  const midCancel = new AbortController();
  const midCancelWorld = new Map(wallWorld);
  const midCancelBody = {
    readBlocks: makeBody(midCancelWorld).body.readBlocks,
    actions: {
      mineCell: async (req: { position: { x: number; y: number; z: number } }) => {
        midCancelWorld.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
        midCancel.abort("user_stop");
        return makeActionReceipt("mine_cell", "completed", "mined");
      },
    },
  } as unknown as MinecraftNavigationBody;
  const midCancelOut = await attemptAuthorizedLocalEdit({
    body: midCancelBody,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
    signal: midCancel.signal,
  });
  assert.equal(midCancelOut.applied, true);
  assert.equal(midCancelOut.editsSpent, 1);
  assert.deepEqual(midCancelOut.editedCells, [{ x: 1, y: 64, z: 0 }]);
  assert.match(midCancelOut.diagnostic ?? "", /cancelled/i);

  // Missing floor when place is not authorized
  const placeDenied = await attemptAuthorizedLocalEdit({
    body: makeBody(new Map(gapWorld)).body,
    snapshot: makeSnapshot(feet, [{ name: "cobblestone", count: 4 }]),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(placeDenied.applied, false);
  assert.match(placeDenied.diagnostic ?? "", /place is not authorized/i);

  // Failed placeCell reports honestly
  const placeFailed = await attemptAuthorizedLocalEdit({
    body: makeBody(new Map(gapWorld), { placeFail: true }).body,
    snapshot: makeSnapshot(feet, [{ name: "cobblestone", count: 4 }]),
    feet,
    boundary,
    auth: authPlace,
    remainingEdits: 2,
  });
  assert.equal(placeFailed.applied, false);
  assert.match(placeFailed.diagnostic ?? "", /placeCell failed/i);

  // Open floor + open air -> no-op diagnostic
  const noopOut = await attemptAuthorizedLocalEdit({
    body: makeBody(new Map([["1,63,0", "stone"], ["1,64,0", "air"], ["1,65,0", "air"]])).body,
    snapshot: makeSnapshot(feet),
    feet,
    boundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(noopOut.applied, false);
  assert.match(noopOut.diagnostic ?? "", /no local dig or bridge/i);

  // Step-up with unobserved fy+2 headroom fails closed
  const unobsStepUpBody = {
    readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
      facts: positions.map((pos) =>
        pos.x === 0 && pos.y === 66 && pos.z === 0
          ? { position: pos, status: "not_loaded" as const, block: null }
          : { position: pos, status: "observed" as const, block: "stone" }
      ),
    }),
    actions: { mineCell: async () => makeActionReceipt("mine_cell", "completed", "mined") },
  } as unknown as MinecraftNavigationBody;
  const unobsStepUpOut = await attemptAuthorizedLocalEdit({
    body: unobsStepUpBody,
    snapshot: makeSnapshot(feet),
    feet,
    boundary: stepUpBoundary,
    auth: authDig,
    remainingEdits: 4,
  });
  assert.equal(unobsStepUpOut.applied, false);
  assert.match(unobsStepUpOut.diagnostic ?? "", /not fully observed/i);

  // Combined wall + missing-floor step digs AND bridges in one pass when both authorized
  const authBoth = normalizeNavigationEditAuthorization({
    dig: true,
    place: true,
    maxEdits: 4,
    tool: { item: "stone_pickaxe" },
    bridgeItems: ["cobblestone"],
  });
  assert.ok(authBoth !== null && typeof authBoth === "object");
  for (const row of [
    {
      label: "only digging is authorized", auth: authDig,
      diagnostic: "missing floor support at (1,63,0) and place is not authorized",
    },
    {
      label: "placement is unavailable", auth: authBoth, noPlacer: true,
      diagnostic: "missing floor support at (1,63,0) and placeCell is unavailable",
    },
    {
      label: "two digs and one placement exceed two edits", auth: authBoth, budget: 2, budgetExhausted: true,
      diagnostic: "bridging floor after 2 dig(s) exceeds remaining edit budget (2)",
    },
    {
      label: "the authorized material is missing", auth: authBoth, stock: "dirt",
      diagnostic: "no authorized bridgeItems (cobblestone) available in inventory",
    },
    {
      label: "the floor is out of reach", auth: authBoth, drop: true,
      diagnostic: "bridge cell (1,62,0) is outside edit reach",
    },
  ]) {
    await t.test(`rejects an obstructed gap before mining when ${row.label}`, async () => {
      const toY = row.drop ? 63 : 64;
      const env = makeBody(new Map([[`1,${toY},0`, "dirt"], [`1,${toY + 1},0`, "dirt"]]));
      if (row.noPlacer) delete env.body.actions.placeCell;
      const from = row.drop ? { ...feet, y: 64.99 } : feet;
      const outcome = await attemptAuthorizedLocalEdit({
        body: env.body,
        snapshot: makeSnapshot(from, [{ name: row.stock ?? "cobblestone", count: 1 }]),
        feet: from,
        boundary: { status: "BLOCKED", reason: "blocked", from, to: { ...boundary.to, y: toY } },
        auth: row.auth,
        remainingEdits: row.budget ?? 4,
      });
      assert.deepEqual(env.mined, []);
      assert.deepEqual(env.placed, []);
      assert.deepEqual(outcome, {
        applied: false, editsSpent: 0, actions: [], budgetExhausted: row.budgetExhausted ?? false,
        diagnostic: row.diagnostic,
      });
    });
  }
  const comboRes = makeBody(
    new Map([
      ["1,63,0", "air"],
      ["1,64,0", "stone"],
      ["1,65,0", "stone"],
    ])
  );
  const comboOut = await attemptAuthorizedLocalEdit({
    body: comboRes.body,
    snapshot: makeSnapshot(feet, [{ name: "cobblestone", count: 4 }]),
    feet,
    boundary,
    auth: authBoth,
    remainingEdits: 3,
  });
  assert.equal(comboOut.applied, true);
  assert.equal(comboOut.editsSpent, 3);
  assert.deepEqual(comboOut.editedCells, [{ x: 1, y: 64, z: 0 }, { x: 1, y: 65, z: 0 }, { x: 1, y: 63, z: 0 }]);
  assert.equal(comboRes.mined.length, 2);
  assert.equal(comboRes.placed.length, 1);

  // Ascending into a 2-block stair step beneath an intact open tread at (1,66,0):
  // - with place authorized + pillarStep: pillars up 1 block at (0,64,0) with 0 digs;
  // - with dig only (no place): refuses to peel off the intact tread and reports pillar guidance;
  // - on flat travel (ascendingTarget=false): normal dig-through still works.
  for (const row of [
    {
      label: "pillars onto open stair tread when place is authorized",
      ascendingTarget: true,
      auth: authBoth,
      wantApplied: true,
      wantPillars: 1,
      wantMined: 0,
      wantDiag: null,
    },
    {
      label: "refuses to peel off intact stair tread when only dig is authorized",
      ascendingTarget: true,
      auth: authDig,
      wantApplied: false,
      wantPillars: 0,
      wantMined: 0,
      wantDiag: "2-block vertical step to open stair tread at (1,66,0)",
    },
    {
      label: "still digs through a 2-block wall on flat travel",
      ascendingTarget: false,
      auth: authDig,
      wantApplied: true,
      wantPillars: 0,
      wantMined: 2,
      wantDiag: null,
    },
  ]) {
    await t.test(row.label, async () => {
      const env = makeBody(
        new Map([
          ["0,66,0", "air"],
          ["1,63,0", "stone"],
          ["1,64,0", "stone"],
          ["1,65,0", "stone"],
          ["1,66,0", "air"],
          ["1,67,0", "air"],
        ])
      );
      const pillared: string[] = [];
      env.body.actions.pillarStep = async (req) => {
        pillared.push(req.item);
        return {
          actionId: `pillar-${pillared.length}`,
          actionType: "pillar_step",
          status: "completed",
          accepted: true,
          started: true,
          finished: true,
          summary: `pillared with ${req.item}`,
          evidence: [],
        } as never;
      };
      const outcome = await attemptAuthorizedLocalEdit({
        body: env.body,
        snapshot: makeSnapshot(feet, [{ name: "cobblestone", count: 4 }]),
        feet,
        boundary,
        ascendingTarget: row.ascendingTarget,
        auth: row.auth,
        remainingEdits: 4,
      });
      assert.equal(outcome.applied, row.wantApplied, row.label);
      assert.equal(pillared.length, row.wantPillars, row.label);
      assert.equal(env.mined.length, row.wantMined, row.label);
      if (row.wantDiag === null) {
        assert.equal(outcome.diagnostic, null, row.label);
      } else {
        assert.ok(outcome.diagnostic?.includes(row.wantDiag), `${row.label}: ${outcome.diagnostic}`);
      }
    });
  }
});

test("coordinator prefers pure-voxel corridor (0 edits), refuses unauthorized edits, and unblocks wall/gap when authorized", async (t) => {
  const buildWorldMap = (overrides: ReadonlyMap<string, string>) => {
    const blocks = new Map<string, string>();
    for (let x = -2; x <= 6; x += 1) {
      for (let z = -2; z <= 2; z += 1) {
        blocks.set(`${x},63,${z}`, "stone");
        for (let y = 64; y <= 67; y += 1) {
          blocks.set(`${x},${y},${z}`, "air");
        }
      }
    }
    for (const [k, v] of overrides) blocks.set(k, v);
    return blocks;
  };

  const makeWorldNav = async (
    overrides: ReadonlyMap<string, string>,
    items: readonly { name: string; count: number }[] = []
  ) => {
    const harness = await createNavigationHarness();
    const world = buildWorldMap(overrides);
    const observations = [...world.entries()].map(([key, block]) => {
      const [x, y, z] = key.split(",").map(Number);
      return blockStateObservation({ x: x!, y: y!, z: z! }, block);
    });
    await harness.observe(observations);

    const baseBody = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => (world.get(`${x},${y},${z}`) ?? "air") !== "air",
    });
    const mined: MinecraftBlockPosition[] = [];
    let placeCalls = 0;
    let ingestedPlacements = 0;
    let obsTick = 1;

    const body: MinecraftNavigationBody = {
      ...baseBody,
      captureSnapshot: (options) => {
        const snap = baseBody.captureSnapshot({
          ...(options ?? {}),
          sampleCells: undefined,
        });
        const sampleCells = options?.sampleCells ?? [];
        const at = NAVIGATION_NOW + (obsTick += 1);
        const extraObs = sampleCells.map((cell) => {
          const block = world.get(`${cell.x},${cell.y},${cell.z}`) ?? "air";
          return blockStateObservation(cell, block, {}, { observedAt: at });
        });
        return {
          ...snap,
          capturedAt: at,
          observations: [
            ...snap.observations,
            ...makeInventoryObservations(items),
            ...extraObs,
          ],
        } as MinecraftObservationSnapshot;
      },
      readBlocks: (positions) =>
        ({
          onlineState: "online",
          capturedAt: NAVIGATION_NOW,
          sourceEpoch: 1,
          environmentRevision: "rev-1",
          dimension: "overworld",
          worldIdentity: "world-1",
          worldGeneration: "gen-1",
          facts: positions.map((pos) => ({
            position: pos,
            status: "observed" as const,
            block: world.get(`${pos.x},${pos.y},${pos.z}`) ?? "air",
            stateId: (world.get(`${pos.x},${pos.y},${pos.z}`) ?? "air") === "air" ? 0 : 1,
            properties: {},
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: NAVIGATION_NOW,
          })),
        }) as unknown as ReturnType<NonNullable<MinecraftNavigationBody["readBlocks"]>>,
      actions: {
        ...baseBody.actions,
        mineCell: async (req) => {
          mined.push(req.position);
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, "air");
          return makeActionReceipt("mine_cell", "completed", "mined");
        },
        placeCell: async (req) => {
          placeCalls += 1;
          world.set(`${req.position.x},${req.position.y},${req.position.z}`, req.item);
          return makeActionReceipt("place_cell", "completed", "placed");
        },
      },
    };

    const navigation = createMinecraftNavigation({
      body,
      spatial: {
        ...harness.memory,
        ingestActionResult(action) {
          if (action.actionType === "place_cell") ingestedPlacements += 1;
          return harness.memory.ingestActionResult(action);
        },
      },
      now: () => NAVIGATION_NOW,
    });
    return {
      harness,
      navigation,
      body,
      ingestedPlacements: () => ingestedPlacements,
      mined,
      counts: () => ({ mineCalls: mined.length, placeCalls }),
    };
  };

  for (const [label, authorized] of [["travel", true], ["explore", true], ["unauthorized travel", false]] as const) {
    await t.test(`jump over a trench with overhead foliage: ${label}`, async (subtest) => {
      const blocks = new Map<string, string>();
      for (let x = -2; x <= 6; x++) {
        for (let z = -2; z <= 2; z++) blocks.set(`${x},63,${z}`, "air");
      }
      blocks.set("0,63,0", "stone");
      blocks.set("2,63,0", "stone");
      blocks.set("1,66,0", "oak_leaves");
      blocks.set("2,67,0", "oak_leaves");
      const env = await makeWorldNav(blocks);
      subtest.after(() => env.harness.dispose());
      // The fake body advances one horizontal cell per press. Simulate both
      // cells of the long jump on a single forward+jump dispatch.
      const advance = env.body.actions.pressKeys;
      env.body.actions.pressKeys = async request => {
        assert.equal(request.keys.forward, true);
        assert.equal(request.keys.jump, true);
        assert.equal(request.durationMs, 600);
        await advance(request);
        return advance(request);
      };
      const target = { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } } as const;
      const request = {
        delegationId: label,
        allowedModes: label === "explore" ? ["jump"] as const : ["walk", "jump"] as const,
        ...(authorized ? { editAuthorization: { dig: true, maxEdits: 4 } } : {}),
      } as const;
      const result = label === "explore"
        ? await env.navigation.exploreToward({ ...request, direction: "E", distance: 2, maxLateral: 1 })
        : await env.navigation.travelTo({ ...request, target, arrival: { kind: "exact" } });
      if (result.taskKind === "travel") assert.deepEqual(result.originalTarget, target);
      assert.deepEqual(env.mined, authorized ? [{ x: 1, y: 66, z: 0 }, { x: 2, y: 67, z: 0 }] : [], result.summary);
      assert.deepEqual(result.lastPosition, authorized ? target.position : { x: 0.5, y: 64, z: 0.5 }, result.summary);
      if (authorized) assert.equal(result.stopReason, label === "explore" ? "distance_met" : "arrived", result.summary);
    });
  }

  const makeLedge = (floorY: number) => {
    const blocks = new Map<string, string>();
    for (let x = -2; x <= 4; x++) {
      for (let z = -2; z <= 2; z++) {
        blocks.set(`${x},${floorY},${z}`, "stone");
        for (let y = floorY + 1; y <= 63; y++) blocks.set(`${x},${y},${z}`, "air");
        blocks.set(`${x},68,${z}`, "air");
        blocks.set(`${x},69,${z}`, "air");
      }
    }
    blocks.set("0,63,0", "stone");
    return blocks;
  };
  const ledge = makeLedge(62);
  for (const row of [
    {
      label: "travel climbs three steps past an unsupported drop",
      blocks: [["1,64,0", "stone"], ["1,65,0", "dirt"], ["2,65,0", "stone"], ["3,66,0", "stone"]],
      target: { x: 3.5, y: 67, z: 0.5 }, stop: "arrived", mined: [{ x: 1, y: 65, z: 0 }],
    },
    {
      label: "exploration clears a walk past an unsupported drop",
      blocks: [["1,63,0", "stone"], ["1,64,0", "dirt"], ["1,65,0", "dirt"], ["1,66,0", "bedrock"]],
      stop: "distance_met", mined: [{ x: 1, y: 64, z: 0 }, { x: 1, y: 65, z: 0 }],
    },
    {
      label: "travel leaves a disallowed drop untouched",
      blocks: [["1,63,0", "dirt"], ["1,65,0", "bedrock"]],
      target: { x: 2.5, y: 63, z: 0.5 }, stop: "unsupported_route", mined: [],
    },
  ] as const) {
    await t.test(row.label, async (subtest) => {
      const env = await makeWorldNav(new Map([...ledge, ...row.blocks]));
      subtest.after(() => env.harness.dispose());
      const request = {
        delegationId: row.label, allowedModes: ["walk", "step", "jump"],
        editAuthorization: { dig: true, maxEdits: 4 },
      } as const;
      const result = row.target !== undefined
        ? await env.navigation.travelTo({ ...request, target: { kind: "feet", position: row.target } })
        : await env.navigation.exploreToward({ ...request, direction: "E", distance: 1, maxLateral: 2 });
      assert.equal(result.evidence.spatialSearchRuns[0]?.status, "UNSUPPORTED", result.summary);
      assert.equal(result.stopReason, row.stop, result.summary);
      assert.deepEqual(env.mined, row.mined, result.summary);
      if (row.stop === "arrived") assert.deepEqual(result.lastPosition, row.target);
    });
  }

  const shaft = makeLedge(60);
  const sidePassage = [
    ...Array.from({ length: 5 }, (_, x) => [`${x},64,-2`, "stone"] as const),
    ["4,64,-1", "stone"], ["4,64,0", "stone"],
  ] as const;
  for (const row of [
    {
      label: "overhead target with no reported boundary",
      target: { x: 0.5, y: 68, z: 0.5 }, emptyBoundaries: true,
      blocks: [["-1,65,-1", "stone"], ["-1,66,0", "stone"], ["0,67,0", "stone"]],
    },
    {
      label: "target beyond a reported air gap",
      target: { x: 4.5, y: 65, z: 0.5 },
      blocks: [...sidePassage, ["1,65,0", "dirt"]],
    },
    {
      label: "one edit left and the reported step requires two",
      target: { x: 4.5, y: 65, z: 0.5 },
      blocks: [...sidePassage, ["1,64,0", "stone"], ["1,65,0", "dirt"], ["1,66,0", "dirt"]],
    },
  ] as const) {
    await t.test(`travel takes a solid-floor switchback: ${row.label}`, async (subtest) => {
      const env = await makeWorldNav(new Map([
        ...shaft, ["0,64,-1", "stone"], ["0,65,-1", "dirt"], ...row.blocks,
      ]));
      subtest.after(() => env.harness.dispose());
      const navigation = createMinecraftNavigation({
        body: env.body, now: () => NAVIGATION_NOW,
        spatial: {
          ...env.harness.memory,
          async searchRouteCandidate(request) {
            const result = await env.harness.memory.searchRouteCandidate(request);
            if (env.mined.length > 0) return result;
            // A bounded search can omit the only editable landing from its reported boundaries.
            return {
              ...result,
              boundaries: "emptyBoundaries" in row ? [] : [{
                from: request.body.feet, to: { x: 1.5, y: 65, z: 0.5 }, status: "BLOCKED", reason: "blocked",
              }],
            };
          },
        },
      });
      const result = await navigation.travelTo({
        delegationId: row.label, target: { kind: "feet", position: row.target },
        editAuthorization: { dig: true, maxEdits: 1 },
      });
      if ("emptyBoundaries" in row) {
        assert.equal(result.evidence.spatialSearchRuns[0]?.status, "NO_PATH_IN_MEMORY", result.summary);
      }
      assert.equal(result.status, "ARRIVED", `${result.summary}\n${result.diagnostics.join("\n")}`);
      assert.deepEqual(result.lastPosition, row.target);
      assert.deepEqual(env.mined, [{ x: 0, y: 65, z: -1 }]);
      assert.equal(env.counts().placeCalls, 0);
    });
  }

  for (const [maxActions, expectedAttempts] of [[8, 2], [1, 1]] as const) {
    await t.test(`failed digs count as action attempts with maxActions=${maxActions}`, async (subtest) => {
      const walls = new Map(ledge);
      // Support the destination and keep the adjacent dirt blocks from doubling as open stairs.
      walls.set("0,67,0", "stone");
      for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        walls.set(`${x},64,${z}`, "stone");
        walls.set(`${x},65,${z}`, "dirt");
        walls.set(`${x},67,${z}`, "stone");
      }
      const env = await makeWorldNav(walls);
      subtest.after(() => env.harness.dispose());
      const attempts: MinecraftBlockPosition[] = [];
      env.body.actions.mineCell = async ({ position }) => {
        attempts.push(position);
        return makeActionReceipt("mine_cell", "failed", "target_occluded");
      };
      const result = await env.navigation.travelTo({
        delegationId: `failed-digs-${maxActions}`, target: { kind: "feet", position: { x: 0.5, y: 68, z: 0.5 } },
        allowedModes: ["step"], editAuthorization: { dig: true, maxEdits: 4 }, budget: { maxActions },
      });
      assert.equal(attempts.length, expectedAttempts, result.summary);
      assert.equal(result.budget.used.actions, expectedAttempts);
      assert.equal(result.actions.filter(action => action.status === "failed").length, expectedAttempts);
      if (maxActions === 1) assert.equal(result.stopReason, "maxActions", result.summary);
    });
  }

  // A. Open air corridor -> 0 edits even when editAuthorization is enabled
  {
    const env = await makeWorldNav(new Map(), [{ name: "cobblestone", count: 8 }]);
    try {
      const res = await env.navigation.travelTo({
        delegationId: "pure-voxel-first",
        target: { kind: "feet", position: { x: 3.5, y: 64, z: 0.5 } },
        editAuthorization: {
          dig: true,
          place: true,
          maxEdits: 4,
          bridgeItems: ["cobblestone"],
        },
      });
      assert.equal(res.status, "ARRIVED", res.summary);
      assert.deepEqual(env.counts(), { mineCalls: 0, placeCalls: 0 });
    } finally {
      await env.harness.dispose();
    }
  }

  // B. Full sealed 1-wide corridor (ceiling at y=66, side walls z=-1,1, full barrier at x=2):
  const sealedCorridor = new Map<string, string>();
  for (let x = -2; x <= 6; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      if (z !== 0) {
        for (let y = 64; y <= 67; y += 1) sealedCorridor.set(`${x},${y},${z}`, "stone");
      } else {
        sealedCorridor.set(`${x},66,0`, "stone");
        sealedCorridor.set(`${x},67,0`, "stone");
      }
    }
  }
  sealedCorridor.set("2,64,0", "stone");
  sealedCorridor.set("2,65,0", "stone");

  // B1. Negative autonomy test: without editAuthorization, stops without mining
  {
    const env = await makeWorldNav(sealedCorridor);
    try {
      const res = await env.navigation.travelTo({
        delegationId: "wall-unauthorized",
        target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
      });
      assert.notEqual(res.status, "ARRIVED");
      assert.deepEqual(env.counts(), { mineCalls: 0, placeCalls: 0 });
    } finally {
      await env.harness.dispose();
    }
  }

  // B2. With editAuthorization(dig=true, maxEdits=4), walks to x=1, clears x=2, ARRIVES!
  {
    const env = await makeWorldNav(sealedCorridor);
    try {
      const res = await env.navigation.travelTo({
        delegationId: "wall-authorized-dig",
        target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
        editAuthorization: {
          dig: true,
          maxEdits: 4,
          tool: { item: "stone_pickaxe" },
        },
      });
      assert.equal(res.status, "ARRIVED", res.summary);
      assert.equal(env.counts().mineCalls, 2);
      assert.match(res.summary, /edits=2/);
    } finally {
      await env.harness.dispose();
    }
  }

  // B3. With editAuthorization(dig=true, maxEdits=1), stops BUDGET_EXHAUSTED (edit_budget_exhausted)
  {
    const env = await makeWorldNav(sealedCorridor);
    try {
      const res = await env.navigation.travelTo({
        delegationId: "wall-tight-edit-budget",
        target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
        editAuthorization: {
          dig: true,
          maxEdits: 1,
        },
      });
      assert.equal(res.status, "BUDGET_EXHAUSTED", res.summary);
      assert.equal(res.stopReason, "edit_budget_exhausted");
      assert.equal(env.counts().mineCalls, 0);
    } finally {
      await env.harness.dispose();
    }
  }

  // C. 1-block missing floor gap at (2,63,0) inside sealed corridor -> authorized bridging arrives!
  const gapCorridor = new Map<string, string>();
  for (let x = -2; x <= 6; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      if (z !== 0) {
        for (let y = 64; y <= 67; y += 1) gapCorridor.set(`${x},${y},${z}`, "stone");
      } else {
        gapCorridor.set(`${x},66,0`, "stone");
        gapCorridor.set(`${x},67,0`, "stone");
      }
    }
  }
  gapCorridor.set("2,63,0", "air");
  gapCorridor.set("2,62,0", "air");
  for (const materials of [{ bridgeItems: ["cobblestone"] }, { placeItem: "cobblestone" }]) {
    const env = await makeWorldNav(gapCorridor, [{ name: "cobblestone", count: 4 }]);
    try {
      const res = await env.navigation.travelTo({
        delegationId: "gap-authorized-bridge",
        target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
        allowedModes: ["walk"],
        editAuthorization: {
          place: true,
          maxEdits: 2,
          ...materials,
        },
      });
      assert.equal(res.status, "ARRIVED", res.summary);
      assert.equal(env.counts().placeCalls, 1);
      assert.equal(env.ingestedPlacements(), 1);
      assert.equal(res.actions.filter(action => action.actionType === "place_cell").length, 1);
      assert.equal(res.budget.used.actions, res.actions.length);
      assert.match(res.summary, /edits=1/);
    } finally {
      await env.harness.dispose();
    }
  }

  // Clear landing cells are insufficient if the swept body hits a second obstruction.
  {
    const env = await makeWorldNav(gapCorridor, [{ name: "cobblestone", count: 4 }]);
    try {
      const navigation = createMinecraftNavigation({
        body: env.body, now: () => NAVIGATION_NOW,
        spatial: {
          ...env.harness.memory,
          async verifyRouteTransition(request) {
            const verdict = await env.harness.memory.verifyRouteTransition(request);
            if (Math.floor(request.to.x) !== 2) return verdict;
            return {
              ...verdict, status: "BLOCKED",
              reasons: [...verdict.reasons, { kind: "collision", detail: "swept body hits a wall", cells: [{ x: 1, y: 65, z: 0 }] }],
            };
          },
        },
      });
      const result = await navigation.travelTo({
        delegationId: "gap-with-second-blocker", target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
        allowedModes: ["walk"], budget: { maxReplans: 3 },
        editAuthorization: { place: true, placeItem: "cobblestone", maxEdits: 1 },
      });
      assert.notEqual(result.status, "ARRIVED");
      assert.equal(env.counts().placeCalls, 0, result.summary);
    } finally {
      await env.harness.dispose();
    }
  }

  // A continuation of the same delegated trip cannot spend its floor allowance twice.
  {
    const twoGaps = new Map(gapCorridor);
    twoGaps.set("4,63,0", "air");
    twoGaps.set("4,62,0", "air");
    const env = await makeWorldNav(twoGaps, [{ name: "cobblestone", count: 4 }]);
    try {
      const request = {
        delegationId: "two-gaps-one-material",
        target: { kind: "feet", position: { x: 5.5, y: 64, z: 0.5 } },
        allowedModes: ["walk"], editAuthorization: { place: true, placeItem: "cobblestone", maxEdits: 1 },
      } as const;
      const first = await env.navigation.travelTo(request);
      assert.equal(first.stopReason, "edit_budget_exhausted", first.summary);
      const continued = await env.navigation.travelTo({ ...request, continuation: { delegationId: request.delegationId } });
      assert.equal(continued.stopReason, "edit_budget_exhausted", continued.summary);
      assert.equal(env.counts().placeCalls, 1);
    } finally {
      await env.harness.dispose();
    }
  }

  // D. exploreToward with editAuthorization(dig=true) clears blocking wall along bearing
  {
    const env = await makeWorldNav(sealedCorridor);
    try {
      const res = await env.navigation.exploreToward({
        delegationId: "explore-authorized-dig",
        direction: "E",
        distance: 4,
        maxLateral: 0,
        editAuthorization: {
          dig: true,
          maxEdits: 4,
          tool: { item: "stone_pickaxe" },
        },
      });
      assert.equal(res.status, "STOPPED", res.summary);
      assert.equal(res.stopReason, "distance_met");
      assert.equal(env.counts().mineCalls, 2);
      assert.match(res.summary, /edits=2/);
    } finally {
      await env.harness.dispose();
    }
  }

  // E. Tight search budget (BUDGET_EXHAUSTED on local wall) still invokes authorized local edit
  {
    const env = await makeWorldNav(sealedCorridor);
    try {
      const res = await env.navigation.travelTo({
        delegationId: "wall-budget-exhausted-authorized-dig",
        target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
        budget: { maxSearchNodes: 16, maxSearchEdges: 64 },
        editAuthorization: {
          dig: true,
          maxEdits: 4,
          tool: { item: "stone_pickaxe" },
        },
      });
      assert.equal(env.counts().mineCalls, 2, res.summary);
      assert.match(res.summary, /edits=2/, res.summary);
    } finally {
      await env.harness.dispose();
    }
  }

  // F. exploreToward under single-slice BUDGET_EXHAUSTED still applies authorized local edit before stopping
  {
    const env = await makeWorldNav(sealedCorridor);
    try {
      const res = await env.navigation.exploreToward({
        delegationId: "explore-budget-exhausted-authorized-dig",
        direction: "E",
        distance: 4,
        maxLateral: 0,
        budget: { maxSearchNodes: 16, maxSearchEdges: 64 },
        editAuthorization: {
          dig: true,
          maxEdits: 4,
          tool: { item: "stone_pickaxe" },
        },
      });
      assert.equal(env.counts().mineCalls, 2, res.summary);
      assert.match(res.summary, /edits=2/, res.summary);
    } finally {
      await env.harness.dispose();
    }
  }

  // G. 2-high tunnel step-up climb (inv#723 / inv#740 regression): mines overhead (fx,fy+2,fz)
  //    before (tx,fy+2,tz) so eye->toHead raycast is not occluded by the 2-high ceiling.
  {
    const stepUpTunnel = new Map<string, string>();
    for (let x = -1; x <= 4; x += 1) {
      for (let z = -1; z <= 1; z += 1) {
        for (let y = 63; y <= 67; y += 1) {
          stepUpTunnel.set(`${x},${y},${z}`, "stone");
        }
      }
    }
    // 2-high tunnel cell at (0,64..65,0); target standable platform at (1,65..66,0) behind solid rock.
    stepUpTunnel.set("0,64,0", "air");
    stepUpTunnel.set("0,65,0", "air");
    stepUpTunnel.set("2,65,0", "air");
    stepUpTunnel.set("2,66,0", "air");
    const env = await makeWorldNav(stepUpTunnel);
    const origMine = env.body.actions.mineCell!;
    const minedOrder: string[] = [];
    const strictBody: MinecraftNavigationBody = {
      ...env.body,
      actions: {
        ...env.body.actions,
        mineCell: async (req) => {
          const key = `${req.position.x},${req.position.y},${req.position.z}`;
          minedOrder.push(key);
          // If (1,66,0) is attempted while overhead (0,66,0) is still solid, fail with target_occluded.
          if (key === "1,66,0" && !minedOrder.includes("0,66,0")) {
            return makeActionReceipt("mine_cell", "failed", "target_occluded");
          }
          return origMine(req);
        },
      },
    };
    const strictNav = createMinecraftNavigation({
      body: strictBody,
      spatial: env.harness.memory,
      now: () => NAVIGATION_NOW,
    });
    try {
      const res = await strictNav.travelTo({
        delegationId: "two-high-step-up-climb",
        target: { kind: "cell", position: { x: 2, y: 65, z: 0 } },
        arrival: { kind: "exact" },
        editAuthorization: {
          dig: true,
          maxEdits: 6,
          tool: { item: "stone_pickaxe" },
        },
      });
      assert.equal(res.status, "ARRIVED", res.summary);
      assert.deepEqual(minedOrder, ["0,66,0", "1,65,0", "1,66,0"]);
    } finally {
      await env.harness.dispose();
    }
  }
});

test("querySpatial anchors mode appends deepest/farthest capability hint only when a shaft/tunnel query returns zero anchors", async () => {
  const body: MinecraftCapabilityBody = {
    captureSnapshot: () => makeSnapshot({ x: 0.5, y: 64, z: 0.5 }),
    readEnvironmentIdentity: () => ({
      worldIdentity: "world-1",
      worldGeneration: "gen-1",
      environmentRevision: "rev-1",
      dimension: "overworld",
      sourceEpoch: 1,
    }),
    readBlocks: () => ({ facts: [] }) as never,
    actions: {} as never,
  };
  const caps = createMinecraftCapabilities({
    body,
    navigation: {} as never,
    spatial: {
      ingestSnapshot: async () => ({ ok: true }),
      createScope: (dim: string) => ({ dimension: dim }),
      searchAnchors: async () => ({ anchors: [], truncated: false }),
    } as never,
  });

  const shaftRes = await caps.querySpatial({ mode: "anchors", category: "all", query: "shaft" });
  assert.equal(shaftRes.status, "completed");
  assert.match(shaftRes.summary, /mode: "deepest"/);

  const stationRes = await caps.querySpatial({ mode: "anchors", category: "station", query: "crafting_table" });
  assert.equal(stationRes.status, "completed");
  assert.doesNotMatch(stationRes.summary, /mode: "deepest"/);
});
