/**
 * P1 hotspot corridor lattice integration tests (design §4.3–§6).
 *
 * These tests use the real `MinecraftSpatialMemory` owner (real `VoxelMap` +
 * `CorridorLattice`) and the controlled navigation body. Search and
 * verification are scripted where deterministic wall/door geometry is needed;
 * the corridor recording, relay resolution, blocked feedback and read-only
 * facts always go through the production owner bridge.
 */

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { AIR_BLOCKS, FLUID_BLOCKS } from "../src/capabilities/observe.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import type {
  MinecraftNavigationBody,
  MinecraftNavigationVec3,
} from "../src/navigation/types.ts";
import type { MinecraftBlockPosition } from "../src/perception/snapshot.ts";
import type {
  MinecraftRouteSearchRequest,
  MinecraftRouteSearchResult,
  MinecraftRouteTransition,
} from "../src/spatial/navigation-types.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  blockStateObservation,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
  createNavigationHarness,
  flatWorldObservations,
  type NavigationHarness,
} from "./fixtures/navigation-fixtures.ts";
import { blockObservation, EPOCH, GENERATION, snapshotOf } from "./fixtures/spatial-fixtures.ts";

const openVerifyRouteTransition: NavigationHarness["memory"]["verifyRouteTransition"] = async ({
  kind,
  from,
  to,
}) => ({
  status: "OPEN",
  assurance: "geometry_only",
  executable: false,
  kind,
  from,
  to,
  reasons: [],
  hazards: [],
  dependencies: [],
  validUntil: NAVIGATION_NOW + 5_000,
  evaluatedAt: NAVIGATION_NOW,
  preparation: null,
});

const point = (x: number, y: number, z: number) => ({ x, y, z });

/** Records one measured grounded path through the production owner bridge. */
function seedCorridor(
  memory: NavigationHarness["memory"],
  positions: readonly { readonly x: number; readonly y: number; readonly z: number }[],
  operationId = "seed"
): void {
  positions.forEach((position, index) => {
    memory.recordCorridorTransition({
      dim: NAVIGATION_DIM,
      position,
      observedAt: NAVIGATION_NOW + index * 100,
      operationId: `${operationId}:${index}`,
    });
  });
}

function resultFor(
  request: MinecraftRouteSearchRequest,
  overrides: Partial<MinecraftRouteSearchResult> = {}
): MinecraftRouteSearchResult {
  return {
    status: "FOUND",
    assurance: "geometry_only",
    evidenceMode: "current",
    executable: false,
    needsRevalidation: true,
    from: request.body.feet,
    target: request.target,
    arrival: request.arrival ?? { kind: "exact" },
    goalMetric: request.goalMetric ?? "3d",
    points: [request.body.feet, request.target],
    transitions: [],
    cost: 0,
    boundaries: [],
    prefix: null,
    corridorLimited: false,
    unavailableSections: [],
    reason: "scripted",
    budget: null,
    evaluatedAt: NAVIGATION_NOW,
    stats: {
      nodesReached: 0,
      nodesExpanded: 0,
      edgesEvaluated: 0,
      surfaceReads: 0,
      sectionsRead: 0,
      staleReads: 0,
      corridorSkipped: 0,
      boundariesTruncated: false,
      durationMs: 0,
      yieldCount: 0,
      maxSyncSliceMs: 0,
    },
    preparation: null,
    searches: 1,
    ...overrides,
  };
}

/** Unit step transitions (at most one block per axis) between two stances. */
function stepRoute(
  from: { readonly x: number; readonly y: number; readonly z: number },
  to: { readonly x: number; readonly y: number; readonly z: number }
): readonly MinecraftRouteTransition[] {
  const clamp = (delta: number) =>
    Math.abs(delta) <= 1e-6 ? 0 : Math.max(-1, Math.min(1, delta));
  const transitions: MinecraftRouteTransition[] = [];
  let current = { ...from };
  while (
    Math.abs(current.x - to.x) > 1e-6 ||
    Math.abs(current.y - to.y) > 1e-6 ||
    Math.abs(current.z - to.z) > 1e-6
  ) {
    const next = {
      x: current.x + clamp(to.x - current.x),
      y: current.y + clamp(to.y - current.y),
      z: current.z + clamp(to.z - current.z),
    };
    transitions.push({
      kind: next.y < current.y ? "drop" : next.y > current.y ? "step" : "walk",
      from: { ...current },
      to: { ...next },
      cost: 1,
      hazards: [],
    });
    current = next;
  }
  return transitions;
}

interface CorridorNavigation {
  readonly harness: NavigationHarness;
  readonly navigation: ReturnType<typeof createMinecraftNavigation>;
  readonly targets: { readonly x: number; readonly y: number; readonly z: number }[];
  readonly recorded: Parameters<NonNullable<NavigationHarness["memory"]["recordCorridorTransition"]>>[0][];
  readonly blockedReports: Parameters<NonNullable<NavigationHarness["memory"]["reportCorridorSegmentBlocked"]>>[0][];
}

async function createCorridorNavigation(
  t: TestContext,
  options: {
    readonly body?: MinecraftNavigationBody;
    readonly search: (
      request: MinecraftRouteSearchRequest,
      call: number
    ) => MinecraftRouteSearchResult;
  }
): Promise<CorridorNavigation> {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const targets: { x: number; y: number; z: number }[] = [];
  const recorded: Parameters<
    NonNullable<NavigationHarness["memory"]["recordCorridorTransition"]>
  >[0][] = [];
  const blockedReports: Parameters<
    NonNullable<NavigationHarness["memory"]["reportCorridorSegmentBlocked"]>
  >[0][] = [];
  let call = 0;
  const memory = harness.memory;
  const navigation = createMinecraftNavigation({
    body: options.body ?? createFakeBody({ position: point(0, 64, 0) }),
    now: () => NAVIGATION_NOW,
    continuousElevation: true,
    spatial: {
      ...memory,
      async searchRouteCandidate(request) {
        targets.push({ ...request.target });
        return options.search(request, call++);
      },
      recordCorridorTransition(input) {
        recorded.push(input);
        memory.recordCorridorTransition(input);
      },
      reportCorridorSegmentBlocked(input) {
        blockedReports.push(input);
        memory.reportCorridorSegmentBlocked(input);
      },
      async verifyRouteTransition(request) {
        return {
          status: "OPEN",
          assurance: "geometry_only",
          executable: false,
          kind: request.kind,
          from: request.from,
          to: request.to,
          reasons: [],
          hazards: [],
          dependencies: [],
          validUntil: NAVIGATION_NOW + 5_000,
          evaluatedAt: NAVIGATION_NOW,
          preparation: null,
        };
      },
    },
  });
  return { harness, navigation, targets, recorded, blockedReports };
}

/**
 * Body for corridor-relay edit tests: the controlled walker moves the feet,
 * while a capability body supplies block reads and the mine/place executors
 * that mutate `world`, so authorized local edits have observable effects.
 */
function createCorridorEditBody(
  world: Map<string, string>,
  start: MinecraftNavigationVec3,
  mined: MinecraftBlockPosition[]
): MinecraftNavigationBody {
  const blockAt = (x: number, y: number, z: number): string =>
    world.get(`${x},${y},${z}`) ?? "air";
  const live = createCapabilityBody({
    position: start,
    slots: [
      { slot: 36, name: "iron_pickaxe", count: 1 },
      { slot: 37, name: "cobblestone", count: 64 },
    ],
    blockAt,
  });
  const solid = (x: number, y: number, z: number): boolean => {
    const block = blockAt(x, y, z);
    return !AIR_BLOCKS.has(block) && !FLUID_BLOCKS.has(block);
  };
  const walker = createFakeBody({ position: start, solid });
  let observedAt = NAVIGATION_NOW;
  return {
    ...walker,
    readBlocks: live.readBlocks,
    captureSnapshot(request) {
      const snapshot = walker.captureSnapshot(request);
      observedAt += 1;
      const inventory = live
        .captureSnapshot()
        .observations.filter((fact) => fact.key.startsWith("inventory."));
      const blocks = snapshot.observations.map((fact) => {
        if (fact.subject.kind !== "block") return fact;
        const pos = fact.subject.position;
        return blockStateObservation(
          pos,
          blockAt(pos.x, pos.y, pos.z),
          {},
          { key: fact.key, observedAt }
        );
      });
      return {
        ...snapshot,
        capturedAt: observedAt,
        observations: [...blocks, ...inventory],
      };
    },
    actions: {
      ...walker.actions,
      async mineCell(request) {
        const receipt = await live.actions.mineCell(request);
        if (receipt.status === "completed") {
          world.set(
            `${request.position.x},${request.position.y},${request.position.z}`,
            "air"
          );
          mined.push(request.position);
        }
        return receipt;
      },
      async placeCell(request) {
        const receipt = await live.actions.placeCell(request);
        if (receipt.status === "completed") {
          world.set(
            `${request.position.x},${request.position.y},${request.position.z}`,
            request.item
          );
        }
        return receipt;
      },
    },
  };
}

/** A 41-cell measured east-west corridor with an optional 2-high barrier at x=1. */
function createCorridorWorld(barrier: boolean): Map<string, string> {
  const world = new Map<string, string>();
  for (let x = -2; x <= 42; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      world.set(`${x},63,${z}`, "stone");
    }
  }
  if (barrier) {
    world.set("1,64,0", "cobblestone");
    world.set("1,65,0", "cobblestone");
  }
  return world;
}

/** Observes the full tunnel box so the cooled/observed map stays stable. */
async function observeCorridor(
  harness: NavigationHarness,
  world: Map<string, string>
): Promise<void> {
  const observations = [];
  for (let x = -2; x <= 42; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      for (let y = 63; y <= 66; y += 1) {
        observations.push(
          blockStateObservation({ x, y, z }, world.get(`${x},${y},${z}`) ?? "air")
        );
      }
    }
  }
  await harness.observe(observations);
}

test("measured corridor transitions are gated on online grounded support and excluded from edit assist", async (t) => {
  await t.test("a normal grounded walk records operation identity and door cells", async (t) => {
    const body = createFakeBody({ position: point(0, 64, 0) });
    const withDoor = {
      ...body,
      readBlocks(positions: readonly { x: number; y: number; z: number }[]) {
        return {
          onlineState: "online" as const,
          capturedAt: NAVIGATION_NOW,
          sourceEpoch: EPOCH,
          environmentRevision: "fixture-env:overworld",
          worldIdentity: "fixture",
          dimension: NAVIGATION_DIM,
          facts: positions.map((position) => ({
            position,
            status: "observed" as const,
            block: "oak_door",
            stateId: null,
            properties: null,
            origin: "local_sensor" as const,
            method: "bot.blockAt" as const,
            observedAt: NAVIGATION_NOW,
          })),
        };
      },
    };
    const { navigation, recorded } = await createCorridorNavigation(t, {
      body: withDoor,
      search(request) {
        return resultFor(request, {
          transitions: stepRoute(request.body.feet, point(1, 64, 0)),
        });
      },
    });
    const result = await navigation.travelTo({
      delegationId: "grounded-walk",
      target: { kind: "feet", position: point(1, 64, 0) },
      arrival: { kind: "exact" },
      allowedModes: ["walk"],
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(recorded.length >= 1);
    assert.equal(recorded[0]!.operationId, "grounded-walk");
    assert.equal(recorded[0]!.dim, NAVIGATION_DIM);
    assert.equal(recorded[0]!.isDoorway, true);
  });

  await t.test("an airborne body never records a corridor transition", async (t) => {
    const body = createFakeBody({ position: point(0, 64, 0), grounded: false });
    const { navigation, recorded } = await createCorridorNavigation(t, {
      body,
      search(request) {
        return resultFor(request, {
          transitions: stepRoute(request.body.feet, point(1, 64, 0)),
        });
      },
    });
    await navigation.travelTo({
      delegationId: "airborne",
      target: { kind: "feet", position: point(1, 64, 0) },
      arrival: { kind: "exact" },
      allowedModes: ["walk"],
    });
    assert.equal(recorded.length, 0);
  });

  await t.test("an authorized place-centering walk is excluded from the regular lattice", async (t) => {
    const body = createFakeBody({ position: point(0, 64, 0) });
    const readBlocks = (positions: readonly { x: number; y: number; z: number }[]) => ({
      onlineState: "online" as const,
      capturedAt: NAVIGATION_NOW,
      sourceEpoch: EPOCH,
      environmentRevision: "fixture-env:overworld",
      worldIdentity: "fixture",
      dimension: NAVIGATION_DIM,
      facts: positions.map((position) => ({
        position,
        status: "observed" as const,
        block: "water",
        stateId: null,
        properties: null,
        origin: "local_sensor" as const,
        method: "bot.blockAt" as const,
        observedAt: NAVIGATION_NOW,
      })),
    });
    let calls = 0;
    const { navigation, recorded } = await createCorridorNavigation(t, {
      body: { ...body, readBlocks },
      search(request) {
        calls += 1;
        if (calls > 1) return resultFor(request, { status: "CANCELLED" });
        return resultFor(request, {
          status: "NO_PATH_IN_MEMORY",
          boundaries: [
            {
              from: request.body.feet,
              to: point(1, 64, 0),
              status: "BLOCKED",
              reason: "collision with water at (1,63,0)",
            },
          ],
        });
      },
    });
    await navigation.travelTo({
      delegationId: "edit-assist-center",
      target: { kind: "feet", position: point(2, 64, 0) },
      arrival: { kind: "exact" },
      allowedModes: ["walk"],
      editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 4 },
    });
    // Current-cell centering at x=0.5 is regular walking; the assisted hop to
    // the next cell center (x=1.5) must not enter the lattice.
    assert.ok(
      recorded.every((entry) => entry.position.x < 1),
      JSON.stringify(recorded)
    );
  });
});

test("cold and hot corridor routing around a base wall (T-BASE-01)", async (t) => {
  // L-shaped measured route: west along z, then east along x through a door.
  const routeCells = [
    ...[0, 1, 2, 3, 4, 5, 6, 7, 8].map((z) => point(0, 64, z)),
    ...[1, 2, 3, 4, 5, 6, 7, 8].map((x) => point(x, 64, 8)),
  ];

  await t.test("cold lattice: no relays, budget failure is reported truthfully", async (t) => {
    const { navigation, targets } = await createCorridorNavigation(t, {
      search(request) {
        return resultFor(request, { status: "BUDGET_EXHAUSTED", budget: "nodes" });
      },
    });
    const result = await navigation.travelTo({
      delegationId: "t-base-01-cold",
      target: { kind: "feet", position: point(8, 64, 8) },
      arrival: { kind: "near", radius: 1.5 },
      allowedModes: ["walk"],
      budget: { maxSearchRuns: 4 },
    });
    assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
    assert.equal(targets.length, 1, result.summary);
  });

  await t.test("hot lattice: the first failure is retried through a measured corridor", async (t) => {
    const { harness, navigation, targets } = await createCorridorNavigation(t, {
      search(request) {
        if (targets.length === 1) {
          return resultFor(request, { status: "BUDGET_EXHAUSTED", budget: "nodes" });
        }
        const transitions = stepRoute(request.body.feet, request.target);
        return resultFor(request, {
          transitions,
          points: [request.body.feet, ...transitions.map((step) => step.to)],
        });
      },
    });
    // Observe the walked floor first so the coordinator's own support reads do
    // not look like newly-placed solids and cool the seeded edges.
    await harness.observe(flatWorldObservations({
      minX: 0,
      maxX: 8,
      minZ: 0,
      maxZ: 8,
      floorY: 63,
      airTop: 65,
    }));
    seedCorridor(harness.memory, routeCells, "base-entry");

    const result = await navigation.travelTo({
      delegationId: "t-base-01-hot",
      target: { kind: "feet", position: point(8, 64, 8) },
      arrival: { kind: "near", radius: 1.5 },
      allowedModes: ["walk"],
      budget: { maxSearchRuns: 8 },
    });
    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(
      result.diagnostics.some((line) => line.startsWith("corridor relay fallback after BUDGET_EXHAUSTED")),
      result.summary
    );
    assert.ok(targets.length >= 2, result.summary);
    assert.equal(
      result.diagnostics.filter((line) => line.includes("route oscillated")).length,
      0,
      result.summary
    );
  });
});

test("closed doors preserve the doorway bit while repeated geometry failures clear it (T-BASE-02)", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const cells = [point(0, 64, 0), point(1, 64, 0), point(2, 64, 0), point(3, 64, 0)];
  seedCorridor(harness.memory, cells, "door");
  const resolve = () =>
    harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: cells[0]!,
      to: cells.at(-1)!,
    });
  assert.notEqual(resolve(), null);

  const keys = resolve()!.bucketKeys;
  const fromBucketKey = keys[0]!;
  const toBucketKey = keys[1]!;
  harness.memory.reportCorridorSegmentBlocked({
    dim: NAVIGATION_DIM,
    fromBucketKey,
    toBucketKey,
    reason: "door_closed",
  });
  assert.notEqual(resolve(), null, "door_closed must preserve the directed doorway bit");

  harness.memory.reportCorridorSegmentBlocked({
    dim: NAVIGATION_DIM,
    fromBucketKey,
    toBucketKey,
    reason: "blocked_geometry",
  });
  harness.memory.reportCorridorSegmentBlocked({
    dim: NAVIGATION_DIM,
    fromBucketKey,
    toBucketKey,
    reason: "blocked_geometry",
  });
  assert.equal(resolve(), null, "two geometry failures clear the directed bit");
});

test("directed drops and parallel tunnels never cross-snap (T-LONG-02)", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  // A two-block drop occupies adjacent 2×2×2 buckets and stays directed.
  seedCorridor(harness.memory, [point(0, 64, 0), point(1, 62, 0), point(2, 62, 0)], "drop");
  assert.notEqual(
    harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: point(0, 64, 0),
      to: point(1, 62, 0),
    }),
    null,
    "a measured one-way drop is traversable downward"
  );
  assert.equal(
    harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: point(1, 62, 0),
      to: point(0, 64, 0),
    }),
    null,
    "the drop cannot be climbed in reverse"
  );

  const tunnelA = Array.from({ length: 11 }, (_, x) => point(x, 64, 0));
  const tunnelB = Array.from({ length: 11 }, (_, x) => point(x, 64, 3));
  seedCorridor(harness.memory, tunnelA, "tunnel-a");
  seedCorridor(harness.memory, tunnelB, "tunnel-b");
  assert.equal(
    harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: tunnelA[0]!,
      to: tunnelB.at(-1)!,
    }),
    null,
    "parallel tunnels three blocks apart never cross-connect"
  );
});

test("a VoxelMap change cools the corridor and re-walking revives it (T-LONG-03)", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const floor = flatWorldObservations({
    minX: 0,
    maxX: 10,
    minZ: 0,
    maxZ: 0,
    floorY: 63,
    airTop: 65,
  });
  await harness.observe(floor);
  const path = Array.from({ length: 11 }, (_, x) => point(x, 64, 0));
  seedCorridor(harness.memory, path, "bridge-first");
  const resolve = () =>
    harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: path[0]!,
      to: path.at(-1)!,
    });
  assert.notEqual(resolve(), null);

  await harness.observe([
    blockStateObservation(point(5, 63, 0), "air", {}, { observedAt: NAVIGATION_NOW + 1 }),
  ]);
  assert.equal(resolve(), null, "removing the bridge support cools the corridor edge");

  await harness.observe([
    blockStateObservation(point(5, 63, 0), "stone", {}, { observedAt: NAVIGATION_NOW + 2 }),
  ]);
  seedCorridor(harness.memory, path, "bridge-revived");
  assert.notEqual(resolve(), null, "walking a rebuilt bridge revives the directed edge");
});

test("existing corridors are reused before authorized digging (T-DIG-01/T-DIG-02)", async (t) => {
  // Deep 1:1 diagonal staircase from the surface collar (0,64,0) down to (32,32,0)
  // so the observed ground support at (0,63,0) sits under the collar instead of
  // plugging the second shaft bucket.
  const corridor = Array.from({ length: 33 }, (_, step) => point(step, 64 - step, 0));
  let directTargetFailed = false;
  const { harness, navigation, targets } = await createCorridorNavigation(t, {
    // A solid column under every stance keeps the scripted staircase grounded.
    body: createFakeBody({ position: point(0, 64, 0), solid: (_x, y) => y <= 63 }),
    search(request) {
      if (!directTargetFailed && request.target.x === 32 && request.target.y === 32) {
        directTargetFailed = true;
        return resultFor(request, {
          status: "BUDGET_EXHAUSTED",
          budget: "time",
          transitions: [],
          points: [request.body.feet],
          reason: "direct search exhausted before corridor fallback",
        });
      }
      const transitions = stepRoute(request.body.feet, request.target);
      return resultFor(request, {
        transitions,
        points: [request.body.feet, ...transitions.map((step) => step.to)],
      });
    },
  });
  // Pre-observe the entry support so the coordinator's first support read is
  // not a newly-placed solid that would cool the seeded entry edge.
  await harness.observe([
    blockStateObservation(point(0, 63, 0), "stone", {}, { observedAt: NAVIGATION_NOW - 1_000 }),
  ]);
  seedCorridor(harness.memory, corridor, "existing-shaft");
  const result = await navigation.travelTo({
    delegationId: "t-dig-01",
    target: { kind: "feet", position: point(32, 32, 0) },
    arrival: { kind: "near", radius: 2 },
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: { dig: true, maxEdits: 12, tool: { item: "iron_pickaxe" } },
    budget: { maxSearchRuns: 8 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.ok(
    targets.some((target) => target.y !== 32 || target.x !== 32),
    "the delegation first searched a corridor relay, not only the final target"
  );
  assert.ok(
    result.actions.every(
      (action) => action.actionType !== "mine_cell" && action.actionType !== "place_cell"
    ),
    "an existing corridor must be reused with zero edits"
  );
});

test("read-only corridor entries and resource proximity facts surface in spatial.query", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  // A measured vertical shaft at x=5, z=0 from y=64 down to y=15.
  seedCorridor(
    harness.memory,
    Array.from({ length: 50 }, (_, index) => point(5, 64 - index, 0)),
    "shaft"
  );
  // A nearby traversed corridor next to an underground iron ore.
  const ore = point(3, 30, 3);
  seedCorridor(harness.memory, [point(3, 30, 0), point(3, 30, 1), point(3, 30, 2)], "ore-corridor");
  await harness.memory.ingestSnapshot(
    snapshotOf([blockObservation(ore, "iron_ore")], { dimension: NAVIGATION_DIM })
  );

  const body = createCapabilityBody({ position: point(0.5, 64.5, 0.5) });
  const capabilities = createMinecraftCapabilities({
    body,
    spatial: harness.memory,
    worldGeneration: GENERATION,
  });

  const deepest = await capabilities.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
  assert.equal(deepest.status, "completed", deepest.summary);
  assert.match(
    deepest.summary,
    /corridor_entries=\[entry@\(5,64,0\) dist=5m -> reaches y=15\.\.64 \(hits=\d+\)/,
    deepest.summary
  );
  assert.ok(deepest.corridorEntries !== undefined && deepest.corridorEntries.length === 1);

  const anchors = await capabilities.querySpatial({
    mode: "anchors",
    category: "resource",
    query: "iron_ore",
  });
  assert.equal(anchors.status, "completed", anchors.summary);
  assert.match(anchors.summary, /iron_ore~near\(3,30,3\)/, anchors.summary);
  assert.match(
    anchors.summary,
    /nearestCorridor=@\(3,30,[0-2]\) \d+(?:\.\d+)?m \(connected_from_self=(?:yes|no|unknown)\)/,
    anchors.summary
  );
});

test("Chinese shaft query recalls measured corridor entries with bottom coordinates", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  // A measured vertical shaft at x=5, z=0 from y=64 down to y=15.
  seedCorridor(
    harness.memory,
    Array.from({ length: 50 }, (_, index) => point(5, 64 - index, 0)),
    "shaft"
  );

  const capabilities = createMinecraftCapabilities({
    body: createCapabilityBody({ position: point(0.5, 64.5, 0.5) }),
    spatial: harness.memory,
    worldGeneration: GENERATION,
  });

  const result = await capabilities.querySpatial({
    mode: "anchors",
    category: "all",
    query: "矿道 竖井",
  });
  assert.equal(result.status, "completed", result.summary);
  assert.ok(
    result.corridorEntries !== undefined && result.corridorEntries.length === 1,
    `expected one recalled corridor entry, got ${JSON.stringify(result.corridorEntries)}`
  );
  assert.deepEqual(result.corridorEntries[0]!.bottom, { x: 5, y: 15, z: 0 });
  assert.match(
    result.summary,
    /corridor_entries=\[entry@\(5,64,0\).*bottom@\(5,15,0\)/,
    result.summary
  );
});

test("anchors mode leads with corridor recall before a long anchor list", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  seedCorridor(
    harness.memory,
    Array.from({ length: 50 }, (_, index) => point(5, 64 - index, 0)),
    "shaft"
  );
  // An underground ore anchor whose label contains the "deep" corridor keyword.
  await harness.memory.ingestSnapshot(
    snapshotOf([blockObservation(point(3, 30, 3), "deepslate_iron_ore")], {
      dimension: NAVIGATION_DIM,
    })
  );

  const capabilities = createMinecraftCapabilities({
    body: createCapabilityBody({ position: point(0.5, 64.5, 0.5) }),
    spatial: harness.memory,
    worldGeneration: GENERATION,
  });

  const result = await capabilities.querySpatial({
    mode: "anchors",
    category: "all",
    query: "deep",
  });
  assert.equal(result.status, "completed", result.summary);
  assert.ok(result.anchors.length > 0, `expected a matching deepslate ore anchor: ${result.summary}`);
  const corridorIndex = result.summary.indexOf("corridor_entries=");
  const anchorIndex = result.summary.indexOf("observed anchor(s)");
  assert.ok(corridorIndex >= 0, result.summary);
  assert.ok(anchorIndex >= 0, result.summary);
  assert.ok(
    corridorIndex < anchorIndex,
    `corridor recall must lead the anchor list: ${result.summary}`
  );
  assert.match(result.summary, /bottom@\(5,15,0\)/, result.summary);
});

test("non-corridor query does not attach corridor recall", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  seedCorridor(
    harness.memory,
    Array.from({ length: 50 }, (_, index) => point(5, 64 - index, 0)),
    "shaft"
  );

  const capabilities = createMinecraftCapabilities({
    body: createCapabilityBody({ position: point(0.5, 64.5, 0.5) }),
    spatial: harness.memory,
    worldGeneration: GENERATION,
  });

  const result = await capabilities.querySpatial({
    mode: "anchors",
    category: "all",
    query: "furnace",
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.corridorEntries, undefined);
  assert.doesNotMatch(result.summary, /corridor_entries=/, result.summary);
});

test("multi-cell walkWaypoints window records crossed checkpoints to build continuous corridor edges", async (t) => {
  const { harness, navigation } = await createCorridorNavigation(t, {
    body: createFakeBody({ position: point(0.5, 64, 0.5), solid: (_x, y) => y === 63 }),
    search(request) {
      const transitions = stepRoute(request.body.feet, request.target);
      return resultFor(request, {
        transitions,
        points: [request.body.feet, ...transitions.map((step) => step.to)],
      });
    },
  });
  // Walk an 8-block straight corridor in one multi-cell walkWaypoints window.
  const walked = await navigation.travelTo({
    delegationId: "multi-cell-walk",
    target: { kind: "feet", position: point(8.5, 64, 0.5) },
    arrival: { kind: "exact" },
    allowedModes: ["walk"],
  });
  assert.equal(walked.status, "ARRIVED", walked.summary);
  assert.ok(
    walked.actions.some((action) => action.actionType === "walk_waypoints"),
    "expected a multi-cell walk_waypoints action"
  );

  // Corridor lattice must now have continuous directed edges across all buckets from x=0 to x=8.
  const plan = harness.memory.resolveCorridorRelays({
    dim: NAVIGATION_DIM,
    from: point(0.5, 64, 0.5),
    to: point(8.5, 64, 0.5),
  });
  assert.ok(plan !== null && plan.totalHops >= 4, `expected >=4 hops across 8m corridor, got ${JSON.stringify(plan)}`);
});

test("T-BASE-02 coordinator seam: closed door on segment preserves doorway bit and 2 unreachable relays trip circuit breaker", async (t) => {
  const corridor = Array.from({ length: 20 }, (_, index) => point(index * 2, 64, 0));
  let initialDirectFailed = false;
  let relayAttempts = 0;
  const { harness, navigation, targets, blockedReports } = await createCorridorNavigation(t, {
    body: createFakeBody({ position: point(0.5, 64, 0.5), solid: (_x, y) => y === 63 }),
    search(request) {
      // Initial direct search hits budget to activate the corridor relay plan;
      // then closed oak_door blocks the first relay, cobblestone blocks the second,
      // and open pure-voxel fallback succeeds once the 2-relay circuit breaker drops the plan.
      if (!initialDirectFailed && request.target.x >= 36) {
        initialDirectFailed = true;
        return resultFor(request, {
          status: "BUDGET_EXHAUSTED",
          budget: "time",
          executable: false,
          transitions: [],
          points: [request.body.feet],
          reason: "direct search exhausted before corridor fallback",
        });
      }
      if (request.target.x < 36) {
        relayAttempts += 1;
        const isFirstRelay = relayAttempts === 1;
        return resultFor(request, {
          status: "NO_PATH_IN_MEMORY",
          executable: false,
          transitions: [],
          points: [request.body.feet],
          boundaries: [
            {
              status: "BLOCKED",
              from: request.body.feet,
              to: { x: request.body.feet.x + 1, y: 64, z: 0.5 },
              reason: isFirstRelay
                ? "BLOCKED: collision with closed oak_door"
                : "BLOCKED: collision with cobblestone",
            },
          ],
          reason: "blocked",
        });
      }
      const transitions = stepRoute(request.body.feet, request.target);
      return resultFor(request, {
        transitions,
        points: [request.body.feet, ...transitions.map((step) => step.to)],
      });
    },
  });
  corridor.forEach((position, index) => {
    harness.memory.recordCorridorTransition({
      dim: NAVIGATION_DIM,
      position,
      observedAt: NAVIGATION_NOW + index * 100,
      operationId: `door-corridor:${index}`,
      isDoorway: position.x === 12,
    });
  });

  const result = await navigation.travelTo({
    delegationId: "t-base-02-coordinator",
    target: { kind: "feet", position: point(38.5, 64, 0.5) },
    arrival: { kind: "near", radius: 2 },
    allowedModes: ["walk"],
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(blockedReports.length, 2, "expected 2 failed relays before circuit breaker fallback");
  assert.equal(blockedReports[0]?.reason, "door_closed", "closed door on segment must report door_closed");
  assert.equal(blockedReports[1]?.reason, "blocked_geometry");
  assert.ok(
    targets.some((target) => target.x === 38.5),
    "circuit breaker must fall back to final target after 2 unreachable relays"
  );
  assert.notEqual(
    harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: point(0.5, 64, 0.5),
      to: point(14.5, 64, 0.5),
    }),
    null,
    "door_closed report must preserve the directed doorway bit across the first segment"
  );
});

test("authorized local edit clears a blocked corridor relay and keeps the relay plan", async (t) => {
  const finalTarget = point(38.5, 64, 0.5);
  const world = createCorridorWorld(true);
  const mined: MinecraftBlockPosition[] = [];
  let initialDirectFailed = false;
  let firstRelaySearched = false;
  const corridor = Array.from({ length: 20 }, (_, index) => point(index * 2, 64, 0));

  const { harness, navigation, targets, blockedReports } = await createCorridorNavigation(t, {
    body: createCorridorEditBody(world, point(0.5, 64, 0.5), mined),
    search(request) {
      const target = request.target;
      const isFinal =
        Math.abs(target.x - finalTarget.x) < 1e-6 &&
        Math.abs(target.z - finalTarget.z) < 1e-6;
      if (isFinal && !initialDirectFailed) {
        initialDirectFailed = true;
        return resultFor(request, {
          status: "BUDGET_EXHAUSTED",
          budget: "time",
          transitions: [],
          points: [request.body.feet],
          reason: "direct search exhausted before corridor fallback",
        });
      }
      if (!isFinal && !firstRelaySearched) {
        firstRelaySearched = true;
        // The first corridor relay is blocked by the single cobblestone pair
        // one cell east of the start.
        return resultFor(request, {
          status: "NO_PATH_IN_MEMORY",
          transitions: [],
          points: [request.body.feet],
          boundaries: [
            {
              status: "BLOCKED",
              from: request.body.feet,
              to: point(1, 64, 0.5),
              reason: "BLOCKED: collision with cobblestone",
            },
          ],
          reason: "blocked",
        });
      }
      // Relay anchors are integer cell coordinates; walk to the cell center
      // so every scripted step keeps an integral horizontal delta.
      const goal = point(Math.floor(target.x) + 0.5, target.y, Math.floor(target.z) + 0.5);
      const transitions = stepRoute(request.body.feet, goal);
      return resultFor(request, {
        transitions,
        points: [request.body.feet, ...transitions.map((step) => step.to)],
      });
    },
  });

  await observeCorridor(harness, world);
  seedCorridor(harness.memory, corridor, "relay-edit-entry");

  const result = await navigation.travelTo({
    delegationId: "corridor-relay-authorized-edit",
    target: { kind: "feet", position: finalTarget },
    arrival: { kind: "near", radius: 1.5 },
    allowedModes: ["walk"],
    editAuthorization: { dig: true, maxEdits: 8, tool: { item: "iron_pickaxe" } },
    budget: { maxSearchRuns: 16 },
  });

  assert.equal(result.status, "ARRIVED", result.summary);
  assert.ok(
    targets.some(
      (target) =>
        Math.abs(target.x - finalTarget.x) > 1e-6 ||
        Math.abs(target.z - finalTarget.z) > 1e-6
    ),
    "the delegation must have searched a corridor relay before the final target"
  );
  assert.equal(mined.length, 2, `expected the 2-high cobblestone barrier to be cleared: ${JSON.stringify(mined)}`);
  assert.equal(
    blockedReports.length,
    0,
    "a cleared relay must not be reported as a blocked corridor segment"
  );
});

test("without editAuthorization a blocked corridor relay is reported and never edited", async (t) => {
  const finalTarget = point(38.5, 64, 0.5);
  const world = createCorridorWorld(true);
  const mined: MinecraftBlockPosition[] = [];
  const corridor = Array.from({ length: 20 }, (_, index) => point(index * 2, 64, 0));

  const { harness, navigation, targets, blockedReports } = await createCorridorNavigation(t, {
    body: createCorridorEditBody(world, point(0.5, 64, 0.5), mined),
    search(request) {
      const target = request.target;
      const isFinal =
        Math.abs(target.x - finalTarget.x) < 1e-6 &&
        Math.abs(target.z - finalTarget.z) < 1e-6;
      if (!isFinal) {
        return resultFor(request, {
          status: "NO_PATH_IN_MEMORY",
          transitions: [],
          points: [request.body.feet],
          boundaries: [
            {
              status: "BLOCKED",
              from: request.body.feet,
              to: point(1, 64, 0.5),
              reason: "BLOCKED: collision with cobblestone",
            },
          ],
          reason: "blocked",
        });
      }
      return resultFor(request, {
        status: "NO_PATH_IN_MEMORY",
        transitions: [],
        points: [request.body.feet],
        reason: "blocked",
      });
    },
  });

  await observeCorridor(harness, world);
  seedCorridor(harness.memory, corridor, "relay-no-edit-entry");

  const result = await navigation.travelTo({
    delegationId: "corridor-relay-no-edit",
    target: { kind: "feet", position: finalTarget },
    arrival: { kind: "near", radius: 1.5 },
    allowedModes: ["walk"],
    budget: { maxSearchRuns: 16 },
  });

  assert.notEqual(result.status, "ARRIVED", result.summary);
  assert.equal(mined.length, 0, `unauthorized delegation must not mine: ${JSON.stringify(mined)}`);
  assert.ok(
    result.actions.every(
      (action) => action.actionType !== "mine_cell" && action.actionType !== "place_cell"
    ),
    "no edit action may be recorded without editAuthorization"
  );
  assert.ok(
    targets.some(
      (target) =>
        Math.abs(target.x - finalTarget.x) > 1e-6 ||
        Math.abs(target.z - finalTarget.z) > 1e-6
    ),
    "the delegation must have searched a corridor relay before the final target"
  );
  assert.ok(
    blockedReports.length >= 1,
    "an unreachable corridor relay must be reported as blocked"
  );
});

interface SeedPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * Records one measured chain with per-position control. A separate chain is
 * only connected to the previous one when the gap is still continuous (as the
 * production recorder requires); otherwise its first bucket starts fresh.
 */
function seedChain(
  memory: NavigationHarness["memory"],
  positions: readonly SeedPoint[],
  operationId: string,
  doorwayCells: ReadonlySet<string> = new Set<string>()
): void {
  positions.forEach((position, index) => {
    memory.recordCorridorTransition({
      dim: NAVIGATION_DIM,
      position,
      observedAt: NAVIGATION_NOW + index * 100,
      operationId: `${operationId}:${index}`,
      ...(doorwayCells.has(`${position.x},${position.y},${position.z}`)
        ? { isDoorway: true }
        : {}),
    });
  });
}

/**
 * A primary east-west corridor from bucket 0 to bucket 15. The doorway flag on
 * the second bucket keeps it as the first thinned relay waypoint, and its
 * anchor sits at x=3 so the bot's oscillation cells stay outside the
 * waypoint-skip radius. The alternative is a parallel corridor at z=2 that
 * diverges from the start bucket immediately and rejoins bucket 14.
 */
const START_FEET: SeedPoint = { x: 0.5, y: 64, z: 0.5 };
const PRIMARY_RELAY_WAYPOINT: SeedPoint = { x: 3, y: 64, z: 0 };
const OSCILLATION_PARTNER: SeedPoint = { x: 0.5, y: 64, z: -0.5 };
const FINAL_TARGET: SeedPoint = { x: 30.5, y: 64, z: 0.5 };

function primaryCorridor(): SeedPoint[] {
  const positions: SeedPoint[] = [point(0, 64, 0)];
  for (let x = 2; x <= 30; x += 2) positions.push(point(x, 64, 0));
  // Shift bucket-1's anchor off the bot's feet without breaking continuity.
  positions.splice(2, 0, point(3, 64, 0));
  return positions;
}

function alternativeCorridor(): SeedPoint[] {
  const positions: SeedPoint[] = [point(0, 64, 0)];
  for (let x = 0; x <= 28; x += 2) positions.push(point(x, 64, 2));
  positions.push(point(28, 64, 1));
  return positions;
}

function isPrimaryRelayTarget(target: SeedPoint): boolean {
  return (
    Math.abs(target.x - PRIMARY_RELAY_WAYPOINT.x) < 1e-6 &&
    Math.abs(target.y - PRIMARY_RELAY_WAYPOINT.y) < 1e-6 &&
    Math.abs(target.z - PRIMARY_RELAY_WAYPOINT.z) < 1e-6
  );
}

/**
 * Scripted search: while the coordinator follows the primary relay, it returns
 * a one-cell back-and-forth prefix that never approaches the waypoint. Every
 * other target (alternative relays and the final target) walks straight.
 */
function createOscillatingSearch(): (
  request: MinecraftRouteSearchRequest
) => MinecraftRouteSearchResult {
  let initialDirectFailed = false;
  return (request) => {
    if (
      !initialDirectFailed &&
      Math.abs(request.target.x - FINAL_TARGET.x) < 1e-6 &&
      Math.abs(request.target.z - FINAL_TARGET.z) < 1e-6
    ) {
      initialDirectFailed = true;
      return resultFor(request, {
        status: "BUDGET_EXHAUSTED",
        budget: "time",
        transitions: [],
        points: [request.body.feet],
        reason: "direct search exhausted before corridor fallback",
      });
    }
    if (isPrimaryRelayTarget(request.target)) {
      const next = request.body.feet.z < 0.5 ? START_FEET : OSCILLATION_PARTNER;
      return resultFor(request, {
        transitions: stepRoute(request.body.feet, next),
        points: [request.body.feet, next],
      });
    }
    const goal = point(
      Math.floor(request.target.x) + 0.5,
      request.target.y,
      Math.floor(request.target.z) + 0.5
    );
    const transitions = stepRoute(request.body.feet, goal);
    return resultFor(request, {
      transitions,
      points: [request.body.feet, ...transitions.map((step) => step.to)],
    });
  };
}

test("route_oscillation on a corridor relay cools the stalled segment and replans onto an alternative corridor", async (t) => {
  await t.test("an alternative corridor absorbs the replanned relay plan", async (t) => {
    const { harness, navigation, targets, blockedReports } = await createCorridorNavigation(t, {
      body: createFakeBody({ position: START_FEET, solid: (_x, y) => y === 63 }),
      search: createOscillatingSearch(),
    });
    // Seed the alternative first so its start bucket precedes the primary, then
    // the primary (whose first hop is the cooled segment).
    seedChain(harness.memory, alternativeCorridor(), "alt-corridor");
    seedChain(harness.memory, primaryCorridor(), "primary-corridor", new Set(["2,64,0"]));

    const result = await navigation.travelTo({
      delegationId: "corridor-oscillation-replan",
      target: { kind: "feet", position: FINAL_TARGET },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk"],
    });

    assert.ok(blockedReports.length >= 1, "the stalled primary segment must be reported");
    assert.equal(
      blockedReports[0]!.reason,
      "blocked_geometry",
      JSON.stringify(blockedReports)
    );
    assert.ok(
      blockedReports[0]!.fromBucketKey.endsWith("|0,32,0"),
      `expected the stalled segment to start in the start bucket: ${blockedReports[0]!.fromBucketKey}`
    );
    assert.ok(
      blockedReports[0]!.toBucketKey.endsWith("|1,32,0"),
      `expected the stalled segment to enter bucket 1: ${blockedReports[0]!.toBucketKey}`
    );
    assert.ok(
      result.diagnostics.includes("corridor relay replanned after route_oscillation"),
      result.summary
    );
    assert.ok(
      targets.some((target) => target.z !== 0),
      "the replanned plan must have followed the alternative corridor at z=2"
    );
    assert.equal(result.status, "ARRIVED", result.summary);
  });

  await t.test("without an alternative the oscillation still reports and stops cleanly", async (t) => {
    const { harness, navigation, blockedReports } = await createCorridorNavigation(t, {
      body: createFakeBody({ position: START_FEET, solid: (_x, y) => y === 63 }),
      search: createOscillatingSearch(),
    });
    seedChain(harness.memory, primaryCorridor(), "primary-only", new Set(["2,64,0"]));

    const result = await navigation.travelTo({
      delegationId: "corridor-oscillation-stop",
      target: { kind: "feet", position: FINAL_TARGET },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk"],
    });

    assert.ok(blockedReports.length >= 1, "the stalled primary segment must be reported");
    assert.notEqual(result.status, "ARRIVED", result.summary);
    assert.equal(result.stopReason, "route_oscillation", result.summary);
    assert.ok(
      !result.diagnostics.includes("corridor relay replanned after route_oscillation"),
      result.summary
    );
  });
});

test("unreachable corridor relays cool the blocked segment and replan onto an alternative corridor", async (t) => {
  for (const row of [
    {
      label: "alternative corridor at z=2 absorbs replan after 2 unreachable primary relays",
      seedAlternative: true,
      blockAlternative: false,
      closedDoorPrimary: false,
      expectedStatus: "ARRIVED",
      expectReplan: true,
      expectAlternativeUsed: true,
      expectDirectTargetBlocked: true,
    },
    {
      label: "closed doors on primary preserve doorway bit and suffix guard prevents replaying identical tail",
      seedAlternative: false,
      blockAlternative: false,
      closedDoorPrimary: true,
      expectedStatus: "ARRIVED",
      expectReplan: false,
      expectAlternativeUsed: false,
      expectDirectTargetBlocked: false,
    },
    {
      label: "bounded replan falls back cleanly when both primary and alternative corridors are blocked",
      seedAlternative: true,
      blockAlternative: true,
      closedDoorPrimary: false,
      expectedStatus: "NO_PATH",
      expectReplan: true,
      expectAlternativeUsed: true,
      expectDirectTargetBlocked: true,
    },
  ] as const) {
    await t.test(row.label, async () => {
      let initialDirectFailed = false;
      const { harness, navigation, targets, blockedReports } = await createCorridorNavigation(t, {
        body: createFakeBody({ position: START_FEET, solid: (_x, y) => y === 63 }),
        search(request) {
          const isFinal = Math.abs(request.target.x - FINAL_TARGET.x) < 1e-6;
          if (isFinal && !initialDirectFailed) {
            initialDirectFailed = true;
            return resultFor(request, {
              status: "BUDGET_EXHAUSTED",
              budget: "time",
              executable: false,
              transitions: [],
              points: [request.body.feet],
              reason: "direct search exhausted before corridor fallback",
            });
          }
          const isPrimary = !isFinal && Math.abs(request.target.z) < 0.5;
          const isAlt = !isFinal && request.target.z >= 1.5;
          if (
            isPrimary ||
            (row.blockAlternative && isAlt) ||
            (row.expectDirectTargetBlocked && isFinal && request.body.feet.x < 25)
          ) {
            return resultFor(request, {
              status: "NO_PATH_IN_MEMORY",
              executable: false,
              transitions: [],
              points: [request.body.feet],
              boundaries: [
                {
                  status: "BLOCKED",
                  from: request.body.feet,
                  to: { x: request.body.feet.x + 1, y: 64, z: request.body.feet.z },
                  reason:
                    row.closedDoorPrimary && isPrimary
                      ? "BLOCKED: collision with closed oak_door"
                      : "BLOCKED: collision with stone",
                },
              ],
              reason: "blocked",
            });
          }
          const goal = point(
            Math.floor(request.target.x) + 0.5,
            request.target.y,
            Math.floor(request.target.z) + 0.5
          );
          const transitions = stepRoute(request.body.feet, goal);
          return resultFor(request, {
            transitions,
            points: [request.body.feet, ...transitions.map((step) => step.to)],
          });
        },
      });
      if (row.seedAlternative) {
        seedChain(harness.memory, alternativeCorridor(), "alt-corridor");
      }
      seedChain(harness.memory, primaryCorridor(), "primary-corridor", new Set(["2,64,0"]));

      const result = await navigation.travelTo({
        delegationId: `corridor-unreachable-replan-${row.label}`,
        target: { kind: "feet", position: FINAL_TARGET },
        arrival: { kind: "near", radius: 2 },
        allowedModes: ["walk"],
      });

      assert.equal(result.status, row.expectedStatus, result.summary);
      assert.ok(blockedReports.length >= 2, `expected >=2 blocked reports: ${JSON.stringify(blockedReports)}`);
      const replanCount = result.diagnostics.filter(
        (line) => line === "corridor relay replanned after unreachable relays"
      ).length;
      if (row.expectReplan) {
        assert.ok(replanCount >= 1 && replanCount <= 2, `expected 1..2 replans, got ${replanCount}`);
      } else {
        assert.equal(replanCount, 0, result.diagnostics.join("\n"));
      }
      assert.equal(
        targets.some((target) => target.z >= 1.5),
        row.expectAlternativeUsed,
        JSON.stringify(targets)
      );
    });
  }
});

test("resolveNearbyEntryFacts never echoes the bot's own corridor entry as nearby guidance", async (t) => {
  const selfShaft = Array.from({ length: 11 }, (_, index) => point(0, 64 - index, 0));
  const distantShaft = Array.from({ length: 11 }, (_, index) => point(6, 64 - index, 0));

  function noPathSearch(
    request: MinecraftRouteSearchRequest
  ): MinecraftRouteSearchResult {
    return resultFor(request, {
      status: "NO_PATH_IN_MEMORY",
      transitions: [],
      points: [request.body.feet],
      reason: "blocked",
    });
  }

  await t.test("a self-position component is filtered out", async (t) => {
    const { harness, navigation } = await createCorridorNavigation(t, {
      body: createFakeBody({ position: START_FEET, solid: (_x, y) => y === 63 }),
      search: noPathSearch,
    });
    seedChain(harness.memory, selfShaft, "self-shaft");

    const result = await navigation.travelTo({
      delegationId: "corridor-entry-self",
      target: { kind: "feet", position: point(20, 64, 0) },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk"],
    });

    assert.equal(result.status, "NO_PATH", result.summary);
    assert.equal(
      result.nearestCorridorEntry,
      undefined,
      `the bot's own feet must not be echoed as a corridor entry: ${JSON.stringify(result.nearestCorridorEntry)}`
    );
  });

  await t.test("a distinct shaft six blocks away is still surfaced", async (t) => {
    const { harness, navigation } = await createCorridorNavigation(t, {
      body: createFakeBody({ position: START_FEET, solid: (_x, y) => y === 63 }),
      search: noPathSearch,
    });
    seedChain(harness.memory, selfShaft, "self-shaft");
    seedChain(harness.memory, distantShaft, "distant-shaft");

    const result = await navigation.travelTo({
      delegationId: "corridor-entry-distinct",
      target: { kind: "feet", position: point(20, 64, 0) },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk"],
    });

    assert.equal(result.status, "NO_PATH", result.summary);
    assert.ok(result.nearestCorridorEntry !== undefined, result.summary);
    assert.equal(result.nearestCorridorEntry!.position.x, 6);
    assert.equal(result.nearestCorridorEntry!.position.z, 0);
    assert.equal(result.nearestCorridorEntry!.distance, 6);
  });
});

test("memory.resolveCorridorRelays forwards allowFluid and land travel keeps fluid corridors excluded", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const tunnel = [0, 2, 4, 6, 8, 10, 12].map((x) => point(x, 64, 0));
  const observations = [];
  for (const pos of tunnel) {
    observations.push(
      blockStateObservation({ x: Math.floor(pos.x), y: 63, z: 0 }, "stone", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: Math.floor(pos.x), y: 64, z: 0 }, "air", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: Math.floor(pos.x), y: 65, z: 0 }, "air", {}, { observedAt: NAVIGATION_NOW })
    );
  }
  for (let dx = 0; dx <= 1; dx += 1) {
    for (let dz = 0; dz <= 1; dz += 1) {
      observations.push(
        blockStateObservation({ x: 4 + dx, y: 64, z: dz }, "water", {}, { observedAt: NAVIGATION_NOW + 10 }),
        blockStateObservation({ x: 4 + dx, y: 65, z: dz }, "water", {}, { observedAt: NAVIGATION_NOW + 10 })
      );
    }
  }
  await harness.observe(observations);
  seedChain(harness.memory, tunnel, "flooded-tunnel");

  // Explicit allowFluid=true crosses the flooded bucket (4,64,0); default dry
  // resolveCorridorRelays stops before it and cools the flooded bucket.
  const fluidPlan = harness.memory.resolveCorridorRelays({
    dim: NAVIGATION_DIM,
    from: point(0, 64, 0),
    to: point(12, 64, 0),
    allowFluid: true,
  });
  assert.ok(fluidPlan !== null);
  assert.ok(fluidPlan.bucketKeys.includes(`${NAVIGATION_DIM}|2,32,0`), JSON.stringify(fluidPlan));

  const dryPlan = harness.memory.resolveCorridorRelays({
    dim: NAVIGATION_DIM,
    from: point(0, 64, 0),
    to: point(12, 64, 0),
    allowFluid: false,
  });
  assert.ok(dryPlan !== null);
  assert.ok(!dryPlan.bucketKeys.includes(`${NAVIGATION_DIM}|2,32,0`), JSON.stringify(dryPlan));

  // Coordinator passes allowFluid: false on land travel_to.
  const capturedAllowFluid: (boolean | undefined)[] = [];
  const body = createFakeBody({ position: point(0, 64, 0), solid: (_x, y) => y <= 63 });
  const navigation = createMinecraftNavigation({
    body,
    spatial: {
      ...harness.memory,
      resolveCorridorRelays(request) {
        capturedAllowFluid.push(request.allowFluid);
        return harness.memory.resolveCorridorRelays(request);
      },
      async searchRouteCandidate(request) {
        return resultFor(request, {
          status: "NO_PATH_IN_MEMORY",
          transitions: [],
          points: [request.body.feet],
          boundaries: [{ from: request.body.feet, to: { x: 1.5, y: 64, z: 0.5 }, status: "BLOCKED", reason: "water" }],
          reason: "blocked",
        });
      },
    },
    now: () => NAVIGATION_NOW,
  });
  await navigation.travelTo({
    delegationId: "dry-corridor-check",
    target: { kind: "feet", position: point(30, 64, 0) },
    arrival: { kind: "near", radius: 2 },
    allowedModes: ["walk", "step", "drop"],
  });
  assert.ok(capturedAllowFluid.length >= 1, "expected resolveCorridorRelays to be invoked");
  assert.ok(capturedAllowFluid.every((value) => value === false), JSON.stringify(capturedAllowFluid));
});

test("closed-cavity NO_PATH_IN_MEMORY skips dead-end prefixes leaving >6m remaining unless allowFrontier is true", async (t) => {
  const cases = [
    {
      name: "dead-end cave leaving 27m remaining stops in place without wandering",
      target: point(40, 64, 0),
      prefixEnd: point(13, 64, 0),
      allowFrontier: false,
      expectSegments: 0,
      expectDiagnostic: /skipped dead-end NO_PATH_IN_MEMORY prefix leaving 27m remaining/,
    },
    {
      name: "allowFrontier=true still advances into the reachable frontier",
      target: point(40, 64, 0),
      prefixEnd: point(13, 64, 0),
      allowFrontier: true,
      expectSegments: 1,
      expectDiagnostic: null,
    },
    {
      name: "nearby thin barrier leaving <=6m remaining still approaches the barrier",
      target: point(16, 64, 0),
      prefixEnd: point(12, 64, 0),
      allowFrontier: false,
      expectSegments: 1,
      expectDiagnostic: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      let calls = 0;
      const body = createFakeBody({ position: point(0, 64, 0), solid: (_x, y) => y <= 63 });
      const navigation = createMinecraftNavigation({
        body,
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            calls += 1;
            const from = request.body.feet;
            if (calls > 1) {
              return resultFor(request, {
                status: "NO_PATH_IN_MEMORY",
                transitions: [],
                points: [from],
                boundaries: [{ from, to: { x: from.x + 1, y: from.y, z: from.z }, status: "BLOCKED", reason: "collision with stone" }],
                reason: "no_path_geometry",
              });
            }
            const transitions = stepRoute(from, row.prefixEnd);
            return resultFor(request, {
              status: "NO_PATH_IN_MEMORY",
              transitions: [],
              points: [from],
              boundaries: [{ from: row.prefixEnd, to: { x: row.prefixEnd.x + 1, y: row.prefixEnd.y, z: row.prefixEnd.z }, status: "BLOCKED", reason: "collision with stone" }],
              prefix: {
                points: [from, ...transitions.map((step) => step.to)],
                transitions,
                endpoint: row.prefixEnd,
                distanceToTarget: Math.hypot(row.target.x - row.prefixEnd.x, row.target.y - row.prefixEnd.y, row.target.z - row.prefixEnd.z),
                atTarget: false,
                atStart: false,
              },
              reason: "no_path_geometry",
            });
          },
          verifyRouteTransition: openVerifyRouteTransition,
        },
        now: () => NAVIGATION_NOW,
      });

      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: row.target },
        arrival: { kind: "near", radius: 2, ...(row.allowFrontier ? { allowFrontier: true } : {}) },
        allowedModes: ["walk", "step", "drop"],
        budget: { maxSegments: 4, maxSearchRuns: 4 },
      });

      assert.ok(
        row.expectSegments === 0 ? result.segments.length === 0 : result.segments.length >= row.expectSegments,
        result.summary
      );
      if (row.expectDiagnostic !== null) {
        assert.match(result.diagnostics.join("\n"), row.expectDiagnostic);
      }
    });
  }
});

test("spatial memory prunes expired single-visit spurs every 30m of online activity while ignoring offline gaps", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());

  const HOUR_MS = 60 * 60 * 1_000;
  const MIN_MS = 60 * 1_000;
  const baseTime = NAVIGATION_NOW;

  // Seed a hot trunk (0,64,0)->(4,64,0) and an old dead-end spur (0,64,0)->(0,64,2)->(0,64,4).
  const trunk = [point(0, 64, 0), point(2, 64, 0), point(4, 64, 0)];
  for (const opId of ["trunk-1", "trunk-2"]) {
    trunk.forEach((pos, idx) => {
      harness.memory.recordCorridorTransition({
        dim: NAVIGATION_DIM,
        position: pos,
        observedAt: baseTime + idx * 200 + (opId === "trunk-2" ? 10_000 : 0),
        operationId: opId,
      });
    });
  }
  const spur = [point(0, 64, 0), point(0, 64, 2), point(0, 64, 4), point(0, 64, 6)];
  spur.forEach((pos, idx) => {
    harness.memory.recordCorridorTransition({
      dim: NAVIGATION_DIM,
      position: pos,
      observedAt: baseTime + 20_000 + idx * 200,
      operationId: "old-spur",
    });
  });

  // Seed 2,000 fresh buckets (visited near t + 4.5h) so overworld exceeds the 2,000-cell
  // activation threshold while only the 5h-old spur is expired.
  const freshAt = baseTime + 4.5 * HOUR_MS;
  for (let i = 0; i < 2_000; i += 1) {
    const x = 100 + (i % 50) * 2;
    const z = Math.floor(i / 50) * 2;
    harness.memory.recordCorridorTransition({
      dim: NAVIGATION_DIM,
      position: point(x, 64, z),
      observedAt: freshAt + i,
      operationId: `fresh-${Math.floor(i / 50)}`,
    });
  }
  await harness.memory.checkpoint();
  assert.equal(harness.memory.readDiagnostics().pendingChanges, false);

  // Baseline: spur is reachable before periodic pruning.
  assert.notEqual(
    harness.memory.resolveCorridorRelays({ dim: NAVIGATION_DIM, from: point(0, 64, 0), to: point(0, 64, 6) }),
    null
  );

  // Feed an initial online snapshot followed by a 2-hour offline disconnect:
  // offline duration must not trigger the 30-minute online sweep.
  let clock = baseTime + 5 * HOUR_MS;
  await harness.memory.ingestSnapshot(snapshotOf([], { capturedAt: clock, onlineState: "online" }));
  clock += 2 * HOUR_MS;
  await harness.memory.ingestSnapshot(snapshotOf([], { capturedAt: clock, onlineState: "offline" }));
  await harness.memory.ingestSnapshot(snapshotOf([], { capturedAt: clock + MIN_MS, onlineState: "online" }));
  clock += MIN_MS;
  assert.notEqual(
    harness.memory.resolveCorridorRelays({ dim: NAVIGATION_DIM, from: point(0, 64, 0), to: point(0, 64, 6) }),
    null,
    "offline gap must not trigger periodic pruning"
  );

  // Advance 32 minutes of online snapshots in 4-minute increments (within 5m gap cap).
  // Total wall elapsed since old-spur = 7h33m, minus 2h01m offline = 5h32m online (>= 4h).
  for (let step = 0; step < 8; step += 1) {
    clock += 4 * MIN_MS;
    await harness.memory.ingestSnapshot(snapshotOf([], { capturedAt: clock, onlineState: "online" }));
  }

  // The expired spur is automatically pruned, hot trunk stays intact, and pendingChanges flags for checkpoint.
  assert.equal(
    harness.memory.resolveCorridorRelays({ dim: NAVIGATION_DIM, from: point(0, 64, 0), to: point(0, 64, 6) }),
    null
  );
  assert.notEqual(
    harness.memory.resolveCorridorRelays({ dim: NAVIGATION_DIM, from: point(0, 64, 0), to: point(4, 64, 0) }),
    null
  );
  assert.equal(harness.memory.readDiagnostics().pendingChanges, true);

  // Explicit pruneCorridorLattice returns a frozen result and honors dim validation.
  const emptyUnknown = harness.memory.pruneCorridorLattice({ dim: "unknown", minCellsPerDim: 0 });
  assert.deepEqual(emptyUnknown, {
    prunedCells: 0,
    protectedBridgeCells: 0,
    protectedDeepShaftCells: 0,
    byDim: {},
  });
});

test("resolveCorridorRelayPlan rejects regressive and dead-end truncated corridor prefixes while keeping complete detour plans", async (t) => {
  const cases = [
    {
      name: "regressive truncated prefix (34m -> 83m) is rejected even when allowFrontier=true",
      start: point(45, 35, -120),
      target: point(32, 62, -136),
      allowFrontier: true,
      relayPlan: {
        waypoints: [point(45, 34, -119), point(45, 16, -101), point(45, -1, -84)],
        bucketKeys: ["overworld|22,17,-60", "overworld|22,8,-51", "overworld|22,-1,-42"],
        totalHops: 18,
        source: "corridor_lattice" as const,
      },
      expectRelayUsed: false,
      expectDiagnostic: /skipped regressive truncated corridor prefix/,
    },
    {
      name: "dead-end truncated prefix leaving 88m remaining is rejected when allowFrontier=false",
      start: point(43, -54, -50),
      target: point(19, 63, -29),
      allowFrontier: false,
      relayPlan: {
        waypoints: [point(43, -54, -50), point(17, -29, -84), point(45, -1, -84)],
        bucketKeys: ["overworld|21,-27,-25", "overworld|8,-15,-42", "overworld|22,-1,-42"],
        totalHops: 44,
        source: "corridor_lattice" as const,
      },
      expectRelayUsed: false,
      expectDiagnostic: /skipped dead-end truncated corridor prefix/,
    },
    {
      name: "progress-making truncated prefix (121m -> 88m) is allowed when allowFrontier=true",
      start: point(43, -54, -50),
      target: point(19, 63, -29),
      allowFrontier: true,
      relayPlan: {
        waypoints: [point(43, -54, -50), point(17, -29, -84), point(45, -1, -84)],
        bucketKeys: ["overworld|21,-27,-25", "overworld|8,-15,-42", "overworld|22,-1,-42"],
        totalHops: 44,
        source: "corridor_lattice" as const,
      },
      expectRelayUsed: true,
      expectDiagnostic: /corridor relay plan: 3 waypoint\(s\)/,
    },
    {
      name: "complete detour corridor ending within target snap window is accepted even when allowFrontier=false",
      start: point(0, 64, 0),
      target: point(30, 64, 0),
      allowFrontier: false,
      relayPlan: {
        waypoints: [point(0, 64, 0), point(-10, 64, 10), point(29, 64, 0)],
        bucketKeys: ["overworld|0,32,0", "overworld|-5,32,5", "overworld|14,32,0"],
        totalHops: 30,
        source: "corridor_lattice" as const,
      },
      expectRelayUsed: true,
      expectDiagnostic: /corridor relay plan: 3 waypoint\(s\)/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const targets: MinecraftNavigationVec3[] = [];
      const navigation = createMinecraftNavigation({
        body: createFakeBody({ position: row.start, solid: (_x, y) => y < row.start.y }),
        now: () => NAVIGATION_NOW,
        spatial: {
          ...harness.memory,
          resolveCorridorRelays() {
            return row.relayPlan;
          },
          async searchRouteCandidate(request) {
            targets.push({ ...request.target });
            return resultFor(request, {
              status: "NO_PATH_IN_MEMORY",
              transitions: [],
              points: [request.body.feet],
              boundaries: [
                {
                  status: "BLOCKED",
                  from: request.body.feet,
                  to: point(request.body.feet.x + 1, request.body.feet.y, request.body.feet.z),
                  reason: "BLOCKED: collision with stone",
                },
              ],
              reason: "no_path_geometry",
            });
          },
        },
      });

      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: row.target },
        arrival: { kind: "near", radius: 3, ...(row.allowFrontier ? { allowFrontier: true } : {}) },
        allowedModes: ["walk", "step", "drop", "jump"],
        budget: { maxSearchRuns: 4, maxSegments: 4 },
      });

      const targetedRelayWaypoint = targets.some(
        (target) =>
          Math.abs(target.x - row.target.x) > 1e-6 ||
          Math.abs(target.y - row.target.y) > 1e-6 ||
          Math.abs(target.z - row.target.z) > 1e-6
      );
      assert.equal(targetedRelayWaypoint, row.expectRelayUsed, `targets=${JSON.stringify(targets)} diag=${JSON.stringify(result.diagnostics)}`);
      assert.match(result.diagnostics.join("\n"), row.expectDiagnostic, result.summary);
    });
  }
});

test("allowFrontier preserves edit_assist refusal detail and requires >=1 segment to report frontier_arrived", async (t) => {
  const cases = [
    {
      name: "advancing 1 segment to the blocked frontier completes as frontier_arrived with edit_assist detail",
      start: point(44.5, -1, -83.5),
      advanceOneStepFirst: true,
      expectStatus: "ARRIVED" as const,
      expectStopReason: "frontier_arrived",
    },
    {
      name: "0 segments moved immediately blocked at start returns NO_PATH instead of false frontier_arrived",
      start: point(45.5, -1, -83.5),
      advanceOneStepFirst: false,
      expectStatus: "NO_PATH" as const,
      expectStopReason: "no_path_geometry",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const world = new Map<string, string>();
      for (let x = 44; x <= 48; x += 1) {
        for (let z = -85; z <= -83; z += 1) {
          for (let y = -2; y <= 3; y += 1) {
            world.set(`${x},${y},${z}`, "stone");
          }
        }
      }
      // Carve the 1-wide staircase along z=-84 with a 2-block cobblestone plug at (45..46,1,-84).
      for (const [x, y] of [
        [44, -1], [44, 0],
        [45, -1], [45, 0],
        [46, 0],
        [47, 2], [47, 3],
        [48, 2], [48, 3],
      ] as const) {
        world.set(`${x},${y},-84`, "air");
      }
      world.set("45,1,-84", "cobblestone");
      world.set("46,1,-84", "cobblestone");
      world.set("47,1,-84", "cobblestone");

      const blockAt = (x: number, y: number, z: number): string => world.get(`${x},${y},${z}`) ?? "air";
      const live = createCapabilityBody({
        position: row.start,
        slots: [{ slot: 36, name: "cobblestone", count: 32 }],
        blockAt,
      });
      const walker = createFakeBody({
        position: row.start,
        solid: (x, y, z) => {
          const block = blockAt(x, y, z);
          return !AIR_BLOCKS.has(block) && !FLUID_BLOCKS.has(block);
        },
      });
      const body: MinecraftNavigationBody = {
        ...walker,
        readBlocks: live.readBlocks,
        actions: {
          ...walker.actions,
          mineCell: live.actions.mineCell,
        },
        captureSnapshot(request) {
          const snapshot = walker.captureSnapshot(request);
          const inventory = live.captureSnapshot().observations.filter((fact) => fact.key.startsWith("inventory."));
          return { ...snapshot, observations: [...snapshot.observations, ...inventory] };
        },
      };

      let calls = 0;
      const { navigation } = await createCorridorNavigation(t, {
        body,
        search(request) {
          calls += 1;
          if (row.advanceOneStepFirst && calls === 1) {
            const next = point(45.5, -1, -83.5);
            return resultFor(request, {
              status: "NO_PATH_IN_MEMORY",
              transitions: [],
              points: [request.body.feet],
              boundaries: [
                {
                  status: "BLOCKED",
                  from: point(45, -1, -84),
                  to: point(46, 0, -84),
                  reason: "BLOCKED: collision with cobblestone at (45, 1, -84) on step ((45,-1,-84)->(46,0,-84))",
                },
              ],
              prefix: {
                points: [request.body.feet, next],
                transitions: [{ kind: "walk", from: request.body.feet, to: next, cost: 1, hazards: [] }],
                endpoint: next,
                distanceToTarget: 107.15,
                atTarget: false,
                atStart: false,
              },
              reason: "no_path_geometry",
            });
          }
          return resultFor(request, {
            status: "NO_PATH_IN_MEMORY",
            transitions: [],
            points: [request.body.feet],
            boundaries: [
              {
                status: "BLOCKED",
                from: point(45, -1, -84),
                to: point(46, 0, -84),
                reason: "BLOCKED: collision with cobblestone at (45, 1, -84) on step ((45,-1,-84)->(46,0,-84))",
              },
            ],
            reason: "no_path_geometry",
          });
        },
      });

      const result = await navigation.travelTo({
        delegationId: `frontier-edit-diagnostic-${row.advanceOneStepFirst ? "moved" : "stuck"}`,
        target: { kind: "feet", position: point(4, 69, -14) },
        arrival: { kind: "near", radius: 4, allowFrontier: true },
        allowedModes: ["walk", "step", "drop", "jump"],
        editAuthorization: { dig: true, maxEdits: 8 },
        budget: { maxSearchRuns: 4, maxSegments: 4 },
      });

      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectStopReason, result.summary);
      assert.match(result.summary, /collision with cobblestone at \(45, 1, -84\)/, result.summary);
      assert.match(result.summary, /edit_assist: refused to mine cobblestone/, result.summary);
    });
  }
});

test("travel_to summary surfaces oneWayDrops only when executed segments include drops >= 2 blocks", async (t) => {
  const cases = [
    {
      name: "two multi-block drops (3-block and 2-block) report count and max depth",
      start: point(0.5, 64, 0.5),
      target: point(2.5, 59, 0.5),
      transitions: [
        { kind: "drop" as const, from: point(0.5, 64, 0.5), to: point(1.5, 61, 0.5), cost: 25, hazards: [] },
        { kind: "drop" as const, from: point(1.5, 61, 0.5), to: point(2.5, 59, 0.5), cost: 13, hazards: [] },
      ],
      expectMatch: /oneWayDrops=2 \(max 3 blocks; pure walk\/jump cannot retrace upward\)/,
    },
    {
      name: "normal 1:1 descending staircase (-1 per step) reports no oneWayDrops",
      start: point(0.5, 64, 0.5),
      target: point(3.5, 61, 0.5),
      transitions: [
        { kind: "drop" as const, from: point(0.5, 64, 0.5), to: point(1.5, 63, 0.5), cost: 1, hazards: [] },
        { kind: "drop" as const, from: point(1.5, 63, 0.5), to: point(2.5, 62, 0.5), cost: 1, hazards: [] },
        { kind: "drop" as const, from: point(2.5, 62, 0.5), to: point(3.5, 61, 0.5), cost: 1, hazards: [] },
      ],
      expectMatch: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const floorByX = new Map<number, number>();
      floorByX.set(Math.floor(row.start.x), Math.floor(row.start.y) - 1);
      for (const step of row.transitions) {
        floorByX.set(Math.floor(step.to.x), Math.floor(step.to.y) - 1);
      }
      const baseBody = createFakeBody({
        position: row.start,
        grounded: true,
        solid: (x, y) => y <= (floorByX.get(x) ?? -64),
      });
      const settleGravity = () => {
        const landedFloor = floorByX.get(Math.floor(baseBody.position.x));
        if (landedFloor !== undefined && baseBody.position.y > landedFloor + 1) {
          baseBody.setPosition(point(baseBody.position.x, landedFloor + 1, baseBody.position.z));
        }
      };
      const body: MinecraftNavigationBody = {
        ...baseBody,
        actions: {
          ...baseBody.actions,
          async moveStep(request) {
            const receipt = await baseBody.actions.moveStep(request);
            settleGravity();
            return receipt;
          },
          async pressKeys(request) {
            const receipt = await baseBody.actions.pressKeys(request);
            settleGravity();
            return receipt;
          },
        },
      };
      const { navigation } = await createCorridorNavigation(t, {
        body,
        search(request) {
          const fromX = Math.floor(request.body.feet.x);
          const remainingSteps = row.transitions.filter((step) => Math.floor(step.from.x) >= fromX);
          return resultFor(request, {
            status: "FOUND",
            transitions: remainingSteps,
            points: [request.body.feet, ...remainingSteps.map((step) => step.to)],
          });
        },
      });

      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: row.target },
        arrival: { kind: "near", radius: 1 },
        allowedModes: ["walk", "step", "drop"],
        budget: { maxSearchRuns: 8, maxSegments: 8 },
      });

      assert.equal(result.status, "ARRIVED", result.summary);
      if (row.expectMatch !== null) {
        assert.match(result.summary, row.expectMatch, result.summary);
      } else {
        assert.doesNotMatch(result.summary, /oneWayDrops=/, result.summary);
      }
    });
  }
});

test("shaft relay local edit repairs a 1-block missing stair tread when editAuthorization is granted and refuses when omitted", async (t) => {
  const cases = [
    {
      name: "with place authorization repairs undercut stair tread toward shaft relay instead of probing North solid rock",
      editAuthorization: { dig: true, place: true, placeItem: "cobblestone", maxEdits: 8 },
      expectPlaced: true,
      expectArrived: true,
    },
    {
      name: "without editAuthorization does not place blocks and reports no_path_geometry",
      editAuthorization: undefined,
      expectPlaced: false,
      expectArrived: false,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const start = point(-36.5, 42, 203.5);
      const shaftRelay = point(-35.5, 44, 203.5);
      const target = point(-24.5, 54, 203.5);
      let treadPlaced = false;
      const placedCells: string[] = [];
      const solidAt = (x: number, y: number, z: number): boolean => {
        // Ascending 1:1 staircase along z=203 from (-37,42,203) to (-25,54,203)
        // with a 2-block undercut gap at (-36,41..42,203) until tread is placed.
        if (z === 203 && x >= -37 && x <= -25) {
          const stepY = 42 + (x + 37);
          if (x === -36 && y === 42) return treadPlaced;
          if (x === -36 && y === 41) return false;
          if (y >= stepY && y <= stepY + 2) return false;
          return true;
        }
        // North wall at z=202 is deep solid rock (would trigger solid_terrain_ahead if probed).
        return true;
      };
      const blockAt = (x: number, y: number, z: number): string =>
        solidAt(x, y, z) ? "stone" : "air";
      const live = createCapabilityBody({
        position: start,
        slots: [
          { slot: 36, name: "cobblestone", count: 16 },
          { slot: 37, name: "stone_pickaxe", count: 1 },
        ],
        blockAt,
      });
      const baseBody = createFakeBody({
        position: start,
        grounded: true,
        solid: solidAt,
      });
      const body: MinecraftNavigationBody = {
        ...baseBody,
        readBlocks: live.readBlocks,
        captureSnapshot(request) {
          const snapshot = baseBody.captureSnapshot(request);
          const inventory = live
            .captureSnapshot()
            .observations.filter((fact) => fact.key.startsWith("inventory."));
          return {
            ...snapshot,
            observations: [...snapshot.observations, ...inventory],
          };
        },
        actions: {
          ...baseBody.actions,
          async placeCell(request) {
            const receipt = await live.actions.placeCell(request);
            if (receipt.status === "completed") {
              placedCells.push(`${request.position.x},${request.position.y},${request.position.z}`);
              if (request.position.x === -36 && request.position.y === 42 && request.position.z === 203) {
                treadPlaced = true;
              }
            }
            return receipt;
          },
        },
      };

      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const navigation = createMinecraftNavigation({
        body,
        now: () => NAVIGATION_NOW,
        spatial: {
          ...harness.memory,
          resolveCorridorRelays: () => null,
          resolveShaftWaypoints: () => [shaftRelay, target],
          async verifyRouteTransition(request) {
            const toX = Math.floor(request.to.x);
            const toY = Math.floor(request.to.y);
            const toZ = Math.floor(request.to.z);
            const base = {
              assurance: "geometry_only" as const,
              executable: false as const,
              kind: request.kind,
              from: request.from,
              to: request.to,
              hazards: [],
              dependencies: [],
              validUntil: NAVIGATION_NOW + 60_000,
              evaluatedAt: NAVIGATION_NOW,
              preparation: null,
            };
            if (toX === -36 && toY === 43 && toZ === 203 && !treadPlaced) {
              return {
                ...base,
                status: "BLOCKED" as const,
                reasons: [{ kind: "missing_support" as const, cells: [{ x: -36, y: 42, z: 203 }], detail: "missing stair tread" }],
              };
            }
            if (!solidAt(toX, toY, toZ) && !solidAt(toX, toY + 1, toZ) && solidAt(toX, toY - 1, toZ)) {
              return { ...base, status: "OPEN" as const, reasons: [] };
            }
            return {
              ...base,
              status: "BLOCKED" as const,
              reasons: [{ kind: "collision" as const, cells: [{ x: toX, y: toY, z: toZ }], detail: "solid rock" }],
            };
          },
          async searchRouteCandidate(request) {
            if (treadPlaced) {
              const transitions: MinecraftRouteSearchResult["transitions"][number][] = [];
              let cursor = request.body.feet;
              const goalX = Math.max(Math.floor(request.target.x) + 0.5, cursor.x);
              while (cursor.x < goalX - 1e-6) {
                const next = point(cursor.x + 1, cursor.y + 1, 203.5);
                transitions.push({ kind: "step", from: cursor, to: next, cost: 1, hazards: [] });
                cursor = next;
              }
              if (transitions.length === 0) {
                const next = point(cursor.x + 1, cursor.y + 1, 203.5);
                transitions.push({ kind: "step", from: cursor, to: next, cost: 1, hazards: [] });
              }
              return resultFor(request, {
                status: "FOUND",
                transitions,
                points: [request.body.feet, ...transitions.map((step) => step.to)],
              });
            }
            return resultFor(request, {
              status: "NO_PATH_IN_MEMORY",
              transitions: [],
              points: [request.body.feet],
              boundaries: [
                {
                  status: "BLOCKED",
                  from: request.body.feet,
                  to: point(-35.5, 43, 203.5),
                  reason: "BLOCKED: missing_support at (-36, 42, 203)",
                },
                {
                  status: "BLOCKED",
                  from: request.body.feet,
                  to: point(-36.5, 43, 202.5),
                  reason: "BLOCKED: collision with stone at (-37, 43, 202)",
                },
              ],
              reason: "no_path_geometry",
            });
          },
        },
      });

      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: target },
        arrival: { kind: "near", radius: 2 },
        allowedModes: ["walk", "step", "drop", "jump"],
        ...(row.editAuthorization ? { editAuthorization: row.editAuthorization } : {}),
        budget: { maxSearchRuns: 16, maxSegments: 20 },
      });

      assert.equal(placedCells.includes("-36,42,203"), row.expectPlaced, `placed=${JSON.stringify(placedCells)} summary=${result.summary} diagnostics=${JSON.stringify(result.diagnostics)}`);
      assert.equal(result.status === "ARRIVED", row.expectArrived, `${result.summary} diagnostics=${JSON.stringify(result.diagnostics)}`);
    });
  }
});

test("travel_to bridges a 1-block wall into an adjacent known corridor leading to target when editAuthorization is granted", async (t) => {
  const cases = [
    {
      name: "with dig authorization breaks 1-block partition into adjacent known shaft (-37,42,203) and reaches deep target",
      editAuthorization: { dig: true, place: true, placeItem: "cobblestone", tool: { item: "stone_pickaxe" }, maxEdits: 12 },
      expectMinedWall: true,
      expectArrived: true,
    },
    {
      name: "without editAuthorization refuses without breaking partition wall",
      editAuthorization: undefined,
      expectMinedWall: false,
      expectArrived: false,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const start = point(-36.5, 41, 204.5);
      const bridgeEntry = point(-36.5, 42, 203.5);
      const target = point(-25.5, 31, 203.5);
      const minedCells = new Set<string>();
      const solidAt = (x: number, y: number, z: number): boolean => {
        if (minedCells.has(`${x},${y},${z}`)) return false;
        // Current shaft cell (-37, 41..43, 204) is open air.
        if (x === -37 && y >= 41 && y <= 43 && z === 204) return false;
        // 1-block partition wall at (-37, 42, 203) separates current cell from old shaft cavity behind it at z=202..203.
        if (x === -37 && y === 42 && z === 203) return true;
        if (x === -37 && y === 43 && z === 203) return false;
        if (x === -37 && (y === 42 || y === 43) && z === 202) return false;
        // Descending 1:1 old shaft along z=203 from (-36,41,203) down to (-26,31,203).
        if (z === 203 && x >= -36 && x <= -26) {
          const stepY = 41 - (x + 36);
          if (y >= stepY && y <= stepY + 2) return false;
          return true;
        }
        // Solid floor under (-37,41,204) and (-37,42,203); deep solid rock East (x=-36..-32, y=40..41, z=204).
        return true;
      };
      const blockAt = (x: number, y: number, z: number): string =>
        solidAt(x, y, z) ? "stone" : "air";
      const live = createCapabilityBody({
        position: start,
        slots: [
          { slot: 36, name: "stone_pickaxe", count: 1 },
          { slot: 37, name: "cobblestone", count: 16 },
        ],
        blockAt,
      });
      const baseBody = createFakeBody({
        position: start,
        grounded: true,
        solid: solidAt,
      });
      const body: MinecraftNavigationBody = {
        ...baseBody,
        readBlocks: live.readBlocks,
        captureSnapshot(request) {
          const snapshot = baseBody.captureSnapshot(request);
          const inventory = live
            .captureSnapshot()
            .observations.filter((fact) => fact.key.startsWith("inventory."));
          return {
            ...snapshot,
            observations: [...snapshot.observations, ...inventory],
          };
        },
        actions: {
          ...baseBody.actions,
          async mineCell(request) {
            const receipt = await live.actions.mineCell(request);
            if (receipt.status === "completed") {
              minedCells.add(`${request.position.x},${request.position.y},${request.position.z}`);
            }
            return receipt;
          },
        },
      };

      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const navigation = createMinecraftNavigation({
        body,
        now: () => NAVIGATION_NOW,
        spatial: {
          ...harness.memory,
          queryNearestCorridor(req) {
            // Cardinal North probe (-37, 41, 202) within maxRadius < 2 hits adjacent old shaft (-37, 42, 203).
            const d = Math.hypot(req.target.x - -37, req.target.y - 42, req.target.z - 203);
            if (d <= (req.maxRadius ?? 16)) {
              return { nearestPoint: { x: -37, y: 42, z: 203 }, distance: d, connectedFromReference: "unknown" };
            }
            return null;
          },
          resolveCorridorRelays(req) {
            // No direct corridor from (-37,41,204), but old shaft (-37,42,203) connects straight to target!
            if (Math.floor(req.from.x) === -37 && Math.floor(req.from.y) === 42 && Math.floor(req.from.z) === 203) {
              return {
                waypoints: [bridgeEntry, target],
                bucketKeys: ["overworld|-19,21,101", "overworld|-13,15,101"],
                totalHops: 6,
                source: "corridor_lattice",
              };
            }
            return null;
          },
          async verifyRouteTransition(request) {
            const toX = Math.floor(request.to.x);
            const toY = Math.floor(request.to.y);
            const toZ = Math.floor(request.to.z);
            const base = {
              assurance: "geometry_only" as const,
              executable: false as const,
              kind: request.kind,
              from: request.from,
              to: request.to,
              hazards: [],
              dependencies: [],
              validUntil: NAVIGATION_NOW + 60_000,
              evaluatedAt: NAVIGATION_NOW,
              preparation: null,
            };
            if (!solidAt(toX, toY, toZ) && !solidAt(toX, toY + 1, toZ) && solidAt(toX, toY - 1, toZ)) {
              return { ...base, status: "OPEN" as const, reasons: [] };
            }
            return {
              ...base,
              status: "BLOCKED" as const,
              reasons: [{ kind: "collision" as const, cells: [{ x: toX, y: toY, z: toZ }], detail: "solid rock" }],
            };
          },
          async searchRouteCandidate(request) {
            const wallOpen = minedCells.has("-37,42,203");
            if (wallOpen) {
              const transitions: MinecraftRouteSearchResult["transitions"][number][] = [];
              let cursor = request.body.feet;
              if (Math.floor(cursor.z) === 204) {
                const next = point(-36.5, 42, 203.5);
                transitions.push({ kind: "step", from: cursor, to: next, cost: 1, hazards: [] });
                cursor = next;
              }
              const goalX = Math.floor(request.target.x) + 0.5;
              while (cursor.x < goalX - 1e-6) {
                const next = point(cursor.x + 1, cursor.y - 1, 203.5);
                transitions.push({ kind: "drop", from: cursor, to: next, cost: 1, hazards: [] });
                cursor = next;
              }
              return resultFor(request, {
                status: "FOUND",
                transitions,
                points: [request.body.feet, ...transitions.map((step) => step.to)],
              });
            }
            return resultFor(request, {
              status: "NO_PATH_IN_MEMORY",
              transitions: [],
              points: [request.body.feet],
              boundaries: [
                {
                  status: "BLOCKED",
                  from: request.body.feet,
                  to: point(-35.5, 40, 204.5),
                  reason: "BLOCKED: collision with stone at (-36, 40, 204)",
                },
              ],
              reason: "no_path_geometry",
            });
          },
        },
      });

      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: target },
        arrival: { kind: "near", radius: 2 },
        allowedModes: ["walk", "step", "drop", "jump"],
        ...(row.editAuthorization ? { editAuthorization: row.editAuthorization } : {}),
        budget: { maxSearchRuns: 16, maxSegments: 20 },
      });

      assert.equal(minedCells.has("-37,42,203"), row.expectMinedWall, `mined=${JSON.stringify([...minedCells])} summary=${result.summary} diagnostics=${JSON.stringify(result.diagnostics)}`);
      assert.equal(result.status === "ARRIVED", row.expectArrived, `${result.summary} diagnostics=${JSON.stringify(result.diagnostics)}`);
    });
  }
});

test("resolveCorridorRelays cools and detours around a sealed corridor step whose endpoint anchors remain individually standable", async (t) => {
  const cases = [
    {
      name: "when high-hit primary staircase is sealed at (-35,52,192), detours onto open alternate corridor at z=198",
      sealed: true,
      expectAlternateZ: true,
    },
    {
      name: "when primary staircase is unsealed, keeps the high-hit primary corridor at z=192",
      sealed: false,
      expectAlternateZ: false,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());

      // Two parallel corridors connecting (-32,55,192) to (-36,51,196):
      // 1) Primary (z=192, high hits): bucket(-18,26,96) anchor=(-35,53,192) stands on top of the
      //    cobblestone seal at (-35,52,192), while (-36,54,192) is solid stone ceiling so stepping
      //    into (-36,51,192) is physically impossible even though both anchors are individually standable!
      // 2) Alternate (z=196, hits=1): open staircase descending along z=196.
      const primary = [
        point(-32, 55, 192),
        point(-33, 54, 192),
        point(-34, 53, 192),
        point(-35, 53, 192),
        point(-36, 51, 192),
        point(-36, 51, 194),
        point(-36, 51, 196),
      ];
      const alternate = [
        point(-32, 55, 192),
        point(-32, 55, 194),
        point(-32, 55, 196),
        point(-33, 54, 196),
        point(-34, 53, 196),
        point(-35, 52, 196),
        point(-36, 51, 196),
      ];
      const air = new Set<string>();
      for (const p of [...primary, ...alternate]) {
        for (const dy of [0, 1, 2]) air.add(`${p.x},${p.y + dy},${p.z}`);
      }
      air.add("-35,52,192");
      const observations = [];
      for (let x = -37; x <= -31; x += 1) {
        for (let y = 50; y <= 58; y += 1) {
          for (let z = 191; z <= 197; z += 1) {
            let block = air.has(`${x},${y},${z}`) ? "air" : "stone";
            if (row.sealed && x === -35 && y === 52 && z === 192) {
              block = "cobblestone";
            }
            observations.push(blockStateObservation({ x, y, z }, block));
          }
        }
      }
      await harness.observe(observations);

      // Seed high-hit primary corridor first (repeat visits so hotFactor favors it),
      // then seed the single-visit alternate corridor.
      for (let pass = 0; pass < 6; pass += 1) {
        seedChain(harness.memory, primary, `primary-pass-${pass}`);
      }
      seedChain(harness.memory, alternate, "alternate-open");

      const plan = harness.memory.resolveCorridorRelays({
        dim: NAVIGATION_DIM,
        from: point(-32, 55, 192),
        to: point(-36, 51, 196),
        allowFluid: false,
      });
      assert.ok(plan !== null, "expected a corridor plan");
      const usedAlternate = plan.bucketKeys.some(
        (key) => key.endsWith(",98") && !key.startsWith("overworld|-18,25,")
      );
      assert.equal(usedAlternate, row.expectAlternateZ, JSON.stringify(plan));
    });
  }
});

test("closed-cavity NO_PATH_IN_MEMORY under editAuthorization skips solid-rock dead ends and regressive prefixes while still approaching thin walls", async (t) => {
  const cases = [
    {
      name: "dead-end cavity facing continuous solid rock (>=4 blocks) skips prefix in 0 segments",
      start: point(0.5, 64, 0.5),
      target: point(40.5, 64, 0.5),
      prefixEnd: point(12.5, 64, 0.5),
      wallThickness: 6,
      expectSegments: 0,
      expectDiagnostic: /skipped dead-end NO_PATH_IN_MEMORY prefix facing solid_terrain_ahead/,
    },
    {
      name: "dead-end cavity facing a 2-block thin wall still approaches the wall for local editing",
      start: point(0.5, 64, 0.5),
      target: point(40.5, 64, 0.5),
      prefixEnd: point(12.5, 64, 0.5),
      wallThickness: 2,
      expectSegments: 1,
      expectDiagnostic: null,
    },
    {
      name: "regressive closed-cavity prefix moving further from target is rejected even with editAuthorization",
      start: point(10.5, 64, 0.5),
      target: point(40.5, 64, 0.5),
      prefixEnd: point(4.5, 64, 0.5),
      wallThickness: 2,
      expectSegments: 0,
      expectDiagnostic: /skipped regressive dead-end NO_PATH_IN_MEMORY prefix/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      let calls = 0;
      const baseBody = createFakeBody({ position: row.start, solid: (_x, y) => y <= 63 });
      const wallStartX = Math.floor(row.prefixEnd.x) + 1;
      const wallEndX = wallStartX + row.wallThickness - 1;
      const body: MinecraftNavigationBody = {
        ...baseBody,
        readBlocks(positions) {
          return {
            observedAt: NAVIGATION_NOW,
            facts: positions.map((pos) => {
              let block = "air";
              if (pos.y <= 63) {
                block = "stone";
              } else if (pos.x >= wallStartX && pos.x <= wallEndX && pos.y >= 64 && pos.y <= 67) {
                block = "stone";
              }
              return {
                position: pos,
                status: "observed" as const,
                block,
                stateId: null,
                properties: null,
              };
            }),
          };
        },
      };
      const navigation = createMinecraftNavigation({
        body,
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            calls += 1;
            const from = request.body.feet;
            if (calls > 1) {
              return resultFor(request, {
                status: "NO_PATH_IN_MEMORY",
                transitions: [],
                points: [from],
                boundaries: [{
                  from,
                  to: { x: from.x + 1, y: from.y, z: from.z },
                  status: "BLOCKED",
                  reason: "collision with stone",
                }],
                reason: "no_path_geometry",
              });
            }
            const transitions = stepRoute(from, row.prefixEnd);
            return resultFor(request, {
              status: "NO_PATH_IN_MEMORY",
              transitions: [],
              points: [from],
              boundaries: [{
                from: row.prefixEnd,
                to: { x: row.prefixEnd.x + 1, y: row.prefixEnd.y, z: row.prefixEnd.z },
                status: "BLOCKED",
                reason: "collision with stone",
              }],
              prefix: {
                points: [from, ...transitions.map((step) => step.to)],
                transitions,
                endpoint: row.prefixEnd,
                distanceToTarget: Math.hypot(
                  row.target.x - row.prefixEnd.x,
                  row.target.y - row.prefixEnd.y,
                  row.target.z - row.prefixEnd.z
                ),
                atTarget: false,
                atStart: false,
              },
              reason: "no_path_geometry",
            });
          },
          verifyRouteTransition: openVerifyRouteTransition,
        },
        now: () => NAVIGATION_NOW,
      });

      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: row.target },
        arrival: { kind: "near", radius: 2 },
        allowedModes: ["walk", "step", "drop"],
        editAuthorization: { dig: true, maxEdits: 8 },
        budget: { maxSegments: 3, maxSearchRuns: 3 },
      });

      assert.equal(result.segments.length, row.expectSegments, `${result.summary} diag=${JSON.stringify(result.diagnostics)}`);
      if (row.expectDiagnostic !== null) {
        assert.ok(
          result.diagnostics.some((line) => row.expectDiagnostic.test(line)),
          `expected ${row.expectDiagnostic} in ${JSON.stringify(result.diagnostics)}`
        );
      }
    });
  }
});

test("unreachable relay skips a regressive partial prefix that pulls away from the final target", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const start = point(0.5, 58, 0.5);
  const finalTarget = point(0.5, 72, -30.5);
  const relayTarget = point(0.5, 51, 8.5);
  const regressiveEndpoint = point(0.5, 58, 5.5);
  const body = createFakeBody({ position: start, solid: (_x, y) => y <= 57 });

  const navigation = createMinecraftNavigation({
    body,
    spatial: {
      ...harness.memory,
      resolveCorridorRelays() {
        return {
          waypoints: [relayTarget, finalTarget],
          bucketKeys: ["overworld|0,25,4", "overworld|0,36,-16"],
          totalHops: 18,
          source: "corridor_lattice" as const,
        };
      },
      async searchRouteCandidate(request) {
        const from = request.body.feet;
        if (Math.floor(request.target.z) === Math.floor(relayTarget.z)) {
          const transitions = stepRoute(from, regressiveEndpoint);
          return resultFor(request, {
            status: "NO_PATH_IN_MEMORY",
            transitions: [],
            points: [from],
            boundaries: [{
              from: regressiveEndpoint,
              to: { x: regressiveEndpoint.x, y: regressiveEndpoint.y, z: regressiveEndpoint.z + 1 },
              status: "BLOCKED",
              reason: "collision with stone",
            }],
            prefix: {
              points: [from, ...transitions.map((step) => step.to)],
              transitions,
              endpoint: regressiveEndpoint,
              distanceToTarget: Math.hypot(
                relayTarget.x - regressiveEndpoint.x,
                relayTarget.y - regressiveEndpoint.y,
                relayTarget.z - regressiveEndpoint.z
              ),
              atTarget: false,
              atStart: false,
            },
            reason: "no_path_geometry",
          });
        }
        return resultFor(request, {
          status: "NO_PATH_IN_MEMORY",
          transitions: [],
          points: [from],
          boundaries: [{
            from,
            to: { x: from.x, y: from.y, z: from.z - 1 },
            status: "BLOCKED",
            reason: "collision with stone",
          }],
          reason: "no_path_geometry",
        });
      },
      verifyRouteTransition: openVerifyRouteTransition,
    },
    now: () => NAVIGATION_NOW,
  });

  const result = await navigation.travelTo({
    delegationId: "unreachable-relay-regressive-prefix",
    target: { kind: "feet", position: finalTarget },
    arrival: { kind: "near", radius: 2 },
    allowedModes: ["walk", "step", "drop"],
    budget: { maxSegments: 4, maxSearchRuns: 6 },
  });

  assert.equal(result.segments.length, 0, `${result.summary} diag=${JSON.stringify(result.diagnostics)}`);
  assert.ok(
    result.diagnostics.some((line) =>
      line.includes("skipped regressive partial prefix toward unreachable relay")
    ),
    JSON.stringify(result.diagnostics)
  );
});

test("route_oscillation catches medium-distance round-trips (>12 trace points) and execution-replan stalls", async (t) => {
  await t.test("16-segment closed loop (>12 distinct regions) triggers route_oscillation on return", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const start = point(0.5, 64, 0.5);
    const target = point(0.5, 64, 40.5);
    // 16-segment rectangle visiting 15 distinct 2x2x2 regions (all >= 40m from target
    // so bestGoalProgress never improves) before re-entering start region (0,32,0) on
    // segment 16 (17 trace entries: outside the old slice(-12) window, caught by 32).
    const waypoints = [
      point(2.5, 64, 0.5),
      point(4.5, 64, 0.5),
      point(6.5, 64, 0.5),
      point(8.5, 64, 0.5),
      point(8.5, 64, -1.5),
      point(8.5, 64, -3.5),
      point(8.5, 64, -5.5),
      point(8.5, 64, -7.5),
      point(6.5, 64, -7.5),
      point(4.5, 64, -7.5),
      point(2.5, 64, -7.5),
      point(0.5, 64, -7.5),
      point(0.5, 64, -5.5),
      point(0.5, 64, -3.5),
      point(0.5, 64, -1.5),
      point(0.5, 64, 0.5),
    ];
    let stepIndex = 0;
    const body = createFakeBody({ position: start, solid: (_x, y) => y <= 63 });
    const navigation = createMinecraftNavigation({
      body,
      spatial: {
        ...harness.memory,
        async searchRouteCandidate(request) {
          const from = request.body.feet;
          const next = waypoints[stepIndex % waypoints.length]!;
          stepIndex += 1;
          const transitions = stepRoute(from, next);
          return resultFor(request, {
            status: "FOUND",
            transitions,
            points: [from, ...transitions.map((step) => step.to)],
            reason: "scripted_loop",
          });
        },
        verifyRouteTransition: openVerifyRouteTransition,
      },
      now: () => NAVIGATION_NOW,
    });

    const result = await navigation.travelTo({
      delegationId: "wide-window-closed-loop",
      target: { kind: "feet", position: target },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk"],
      budget: { maxSegments: 24, maxSearchRuns: 24, maxDistance: 100 },
    });

    assert.equal(result.stopReason, "route_oscillation", result.summary);
    assert.equal(
      result.segments.length,
      16,
      `expected oscillation to trigger exactly on segment 16 (>12 window), got ${result.segments.length}: ${result.summary}`
    );
  });

  await t.test("repeated blocked execution replans increment stalled progress and trigger route_oscillation", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const start = point(0.5, 64, 0.5);
    const target = point(0.5, 64, 30.5);
    const baseBody = createFakeBody({ position: start, solid: (_x, y) => y <= 63 });
    // Script 3 normal stalled segments looping (0,0)->(2,0)->(4,0)->(2,0), then
    // on segment 4 a blocked execution replan lands back at (0.85,64,0.5) (region 0,32,0).
    // Without stall accounting inside `canReplan*`, segment 4 would `continue` and skip route_oscillation.
    let segCall = 0;
    const body: MinecraftNavigationBody = {
      ...baseBody,
      actions: {
        ...baseBody.actions,
        async walkWaypoints(request) {
          segCall += 1;
          const receipt = await baseBody.actions.walkWaypoints(request);
          if (segCall === 4) {
            baseBody.setPosition(point(0.85, 64, 0.5));
            return {
              ...receipt,
              status: "partial",
              stopReason: "blocked",
              waypointProgress: { reached: 0, total: request.waypoints.length },
              summary: "blocked at edge",
            };
          }
          return receipt;
        },
      },
    };
    const scriptedTargets = [
      point(2.5, 64, 0.5),
      point(4.5, 64, 0.5),
      point(2.5, 64, 0.5),
      point(0.5, 64, 0.5),
    ];
    let searchIndex = 0;
    const navigation = createMinecraftNavigation({
      body,
      spatial: {
        ...harness.memory,
        async searchRouteCandidate(request) {
          const from = request.body.feet;
          const next = scriptedTargets[searchIndex % scriptedTargets.length]!;
          searchIndex += 1;
          const transitions = stepRoute(from, next);
          return resultFor(request, {
            status: "FOUND",
            transitions,
            points: [from, ...transitions.map((step) => step.to)],
            reason: "scripted_replan_oscillation",
          });
        },
        verifyRouteTransition: openVerifyRouteTransition,
      },
      now: () => NAVIGATION_NOW,
    });

    const result = await navigation.travelTo({
      delegationId: "replan-stall-oscillation",
      target: { kind: "feet", position: target },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk"],
      budget: { maxSegments: 10, maxSearchRuns: 10, maxReplans: 10 },
    });

    assert.equal(result.stopReason, "route_oscillation", `${result.summary} diag=${JSON.stringify(result.diagnostics)}`);
    assert.equal(result.segments.length, 4, result.summary);
  });
});

test("corridor relay tool refusal preserves exact refusal without cooling corridor or misreporting solid_terrain_ahead, and allowFrontier pre-warms complete corridors", async (t) => {
  await t.test("tool omission on 1-block corridor relay obstruction preserves tool refusal and keeps corridor uncooled", async (t) => {
    const world = new Map<string, string>();
    for (let x = 136; x <= 148; x += 1) {
      for (let z = 86; z <= 90; z += 1) {
        for (let y = 14; y <= 23; y += 1) {
          world.set(`${x},${y},${z}`, "stone");
        }
      }
    }
    // Lower shaft up to (142,16,88) with single headroom cobblestone at (143,18,88)
    // blocking step ((142,16,88)->(143,17,88)), while straight-line (-1,+1,-1) toward
    // the surface target (90,72,56) is continuous solid rock.
    for (const [x, y] of [
      [142, 16], [142, 17], [142, 18],
      [143, 17],
      [144, 18], [144, 19],
    ] as const) {
      world.set(`${x},${y},88`, "air");
    }
    world.set("143,18,88", "cobblestone");

    const blockAt = (x: number, y: number, z: number): string => world.get(`${x},${y},${z}`) ?? "stone";
    const start = point(142.5, 16, 88.5);
    const live = createCapabilityBody({
      position: start,
      heldItem: { name: "torch", count: 8 },
      slots: [
        { slot: 36, name: "torch", count: 8 },
        { slot: 37, name: "cobblestone", count: 64 },
      ],
      blockAt,
    });
    const walker = createFakeBody({
      position: start,
      solid: (x, y, z) => {
        const block = blockAt(x, y, z);
        return !AIR_BLOCKS.has(block) && !FLUID_BLOCKS.has(block);
      },
    });
    const body: MinecraftNavigationBody = {
      ...walker,
      readBlocks: live.readBlocks,
      actions: {
        ...walker.actions,
        mineCell: live.actions.mineCell,
      },
      captureSnapshot(request) {
        const snapshot = walker.captureSnapshot(request);
        const extras = live
          .captureSnapshot()
          .observations.filter((fact) => fact.key.startsWith("inventory.") || fact.key === "self.held_item");
        return { ...snapshot, observations: [...snapshot.observations, ...extras] };
      },
    };

    const { harness, navigation } = await createCorridorNavigation(t, {
      body,
      search(request) {
        return resultFor(request, {
          status: "NO_PATH_IN_MEMORY",
          transitions: [],
          points: [request.body.feet],
          boundaries: [
            {
              status: "BLOCKED",
              from: point(142, 16, 88),
              to: point(143, 17, 88),
              reason: "BLOCKED: collision with cobblestone at (143, 18, 88) on step ((142,16,88)->(143,17,88))",
            },
          ],
          reason: "no_path_geometry",
        });
      },
    });

    // Seed a complete measured corridor from (142,16,88) up to (90,72,56).
    const shaft: MinecraftNavigationVec3[] = [
      point(142, 16, 88),
      point(144, 18, 88),
      point(142, 20, 88),
    ];
    for (let i = 1; i <= 52; i += 1) {
      shaft.push(point(142 - i, 20 + i, Math.round(88 - (32 * i) / 52)));
    }
    seedCorridor(harness.memory, shaft, "old-shaft");

    const beforePlan = harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: start,
      to: point(90, 72, 56),
      allowFluid: false,
    });
    assert.ok(beforePlan !== null && beforePlan.waypoints.length >= 2, "seeded old shaft must resolve");

    const result = await navigation.travelTo({
      delegationId: "relay-tool-omission-no-false-solid-rock",
      target: { kind: "feet", position: point(90, 72, 56) },
      arrival: { kind: "near", radius: 3, allowFrontier: true },
      allowedModes: ["walk", "step", "drop", "jump"],
      editAuthorization: { dig: true, place: true, placeItem: "cobblestone", maxEdits: 32 },
      budget: { maxSearchRuns: 8, maxSegments: 4 },
    });

    assert.equal(result.status, "NO_PATH", result.summary);
    assert.notEqual(result.stopReason, "solid_terrain_ahead", result.summary);
    assert.match(result.summary, /refused to mine cobblestone at \(143,18,88\) with torch/, result.summary);
    assert.match(result.summary, /pass editAuthorization\.tool:/, result.summary);

    const afterPlan = harness.memory.resolveCorridorRelays({
      dim: NAVIGATION_DIM,
      from: start,
      to: point(90, 72, 56),
      allowFluid: false,
    });
    assert.ok(
      afterPlan !== null && afterPlan.bucketKeys.length === beforePlan.bucketKeys.length,
      `healthy corridor must not be cooled by caller tool omission: before=${beforePlan.bucketKeys.length} after=${afterPlan?.bucketKeys.length ?? "null"}`
    );
  });

  for (const allowFrontier of [false, true] as const) {
    await t.test(`allowFrontier=${allowFrontier} pre-warms complete measured corridor before marching down a dead-end partial prefix`, async (t) => {
      const start = point(0, 10, 0);
      const target = point(0, 30, -20);
      const deadEnd = point(0, 10, -8);
      const corridor: MinecraftNavigationVec3[] = [];
      for (let x = 0; x <= 10; x += 1) corridor.push(point(x, 10, 0));
      for (let step = 1; step <= 20; step += 1) corridor.push(point(10, 10 + step, -step));
      for (let x = 9; x >= 0; x -= 1) corridor.push(point(x, 30, -20));

      const body = createFakeBody({ position: start, solid: (_x, y) => y <= 9 || y === 29 });
      let sawRelayTarget = false;
      const { harness, navigation } = await createCorridorNavigation(t, {
        body,
        search(request) {
          if (Math.abs(request.target.x - target.x) < 1 && Math.abs(request.target.y - target.y) < 1) {
            const prefixSteps = stepRoute(request.body.feet, deadEnd);
            return resultFor(request, {
              status: "INSUFFICIENT_EVIDENCE",
              transitions: [],
              points: [request.body.feet],
              boundaries: [
                {
                  status: "UNKNOWN",
                  from: deadEnd,
                  to: point(0, 10, -9),
                  reason: "unobserved frontier cell",
                },
              ],
              prefix: {
                points: [request.body.feet, ...prefixSteps.map((s) => s.to)],
                transitions: prefixSteps,
                endpoint: deadEnd,
                distanceToTarget: 23.32,
                atTarget: false,
                atStart: false,
              },
              reason: "unobserved_frontier",
            });
          }
          sawRelayTarget = true;
          return resultFor(request, {
            status: "FOUND",
            transitions: stepRoute(request.body.feet, request.target),
            points: [request.body.feet, request.target],
          });
        },
      });
      seedCorridor(harness.memory, corridor, "complete-return-shaft");
      const seededPlan = harness.memory.resolveCorridorRelays({
        dim: NAVIGATION_DIM,
        from: start,
        to: target,
        allowFluid: false,
      });
      assert.ok(seededPlan !== null && seededPlan.waypoints.length >= 2, "seeded return shaft must resolve");

      const result = await navigation.travelTo({
        delegationId: `prefix-prewarm-allowFrontier-${allowFrontier}`,
        target: { kind: "feet", position: target },
        arrival: { kind: "near", radius: 2, ...(allowFrontier ? { allowFrontier: true } : {}) },
        allowedModes: ["walk", "step", "drop"],
        budget: { maxSearchRuns: 10, maxSegments: 4 },
      });

      assert.equal(sawRelayTarget, true, `expected complete corridor to preempt dead-end prefix; diag=${JSON.stringify(result.diagnostics)}`);
      assert.match(result.diagnostics.join("\n"), /preferred measured corridor over unverified INSUFFICIENT_EVIDENCE partial prefix/);
    });
  }

  await t.test("corridor start/end snapping escapes outMask=0 dead-end buckets without crossing solid walls", async (t) => {
    const cases = [
      {
        name: "from on outMask=0 dead-end bucket escapes to adjacent connected bucket",
        wallBetweenDeadEndAndCorridor: false,
        from: point(90, 78, 60),
        to: point(90, 72, 54),
        expectResolved: true,
        expectEnd: point(90, 72, 54),
      },
      {
        name: "from on outMask=0 dead-end bucket refuses to snap through an observed solid wall",
        wallBetweenDeadEndAndCorridor: true,
        from: point(90, 78, 60),
        to: point(90, 72, 54),
        expectResolved: false,
        expectEnd: null,
      },
      {
        name: "to on outMask=0 bucket that still has an incoming edge remains valid",
        wallBetweenDeadEndAndCorridor: false,
        from: point(90, 78, 58),
        to: point(90, 72, 54),
        expectResolved: true,
        expectEnd: point(90, 72, 54),
      },
      {
        name: "to on completely isolated outMask=0 bucket falls back to nearest connected standable bucket",
        wallBetweenDeadEndAndCorridor: false,
        from: point(90, 78, 58),
        to: point(90, 72, 52),
        seedIsolatedGoal: point(90, 72, 52),
        expectResolved: true,
        expectEnd: point(90, 72, 54),
      },
    ] as const;

    for (const row of cases) {
      await t.test(row.name, async (t) => {
        const harness = await createNavigationHarness();
        t.after(() => harness.dispose());
        // Seed a measured descending staircase from (90,78,58) down to (90,72,54).
        const stairs = [
          point(90, 78, 58),
          point(90, 77, 57),
          point(90, 76, 56),
          point(90, 74, 55),
          point(90, 72, 54),
        ];
        seedCorridor(harness.memory, stairs, "stairs");
        // Simulate landing in a freshly-entered dead-end bucket (90,78,60) with outMask=0
        // (isolated continuity gap after the staircase walk).
        harness.memory.recordCorridorTransition({
          dim: NAVIGATION_DIM,
          position: point(90, 78, 60),
          observedAt: NAVIGATION_NOW + 30_000,
          operationId: "dead-end-step",
        });
        if ("seedIsolatedGoal" in row && row.seedIsolatedGoal !== undefined) {
          harness.memory.recordCorridorTransition({
            dim: NAVIGATION_DIM,
            position: row.seedIsolatedGoal,
            observedAt: NAVIGATION_NOW + 60_000,
            operationId: "isolated-goal",
          });
        }
        if (row.wallBetweenDeadEndAndCorridor) {
          await harness.memory.ingestSnapshot(
            snapshotOf(
              [
                blockObservation(point(90, 78, 59), "stone"),
                blockObservation(point(90, 79, 59), "stone"),
              ],
              { dimension: NAVIGATION_DIM }
            )
          );
        }

        const plan = harness.memory.resolveCorridorRelays({
          dim: NAVIGATION_DIM,
          from: row.from,
          to: row.to,
          allowFluid: false,
        });
        if (!row.expectResolved) {
          assert.equal(plan, null, `${row.name}: expected null plan across solid wall`);
        } else {
          assert.ok(plan !== null && plan.waypoints.length >= 2, `${row.name}: expected non-null corridor plan`);
          const last = plan.waypoints[plan.waypoints.length - 1]!;
          assert.deepEqual(last, row.expectEnd, `${row.name}: unexpected corridor destination`);
        }
      });
    }
  });

  await t.test("reactive corridor fallback bridges to a nearby measured corridor within 8m after direct search_budget", async (t) => {
    // Start 5m south of the measured shaft entry so initial ±1 bucket snap from feet misses.
    const start = point(0, 72, 5);
    const entry = point(0, 72, 0);
    const target = point(0, 48, -24);
    const shaft: MinecraftNavigationVec3[] = [];
    for (let step = 0; step <= 24; step += 1) {
      shaft.push(point(0, 72 - step, -step));
    }
    const body = createFakeBody({ position: start, solid: (_x, y) => y <= 71 });
    let sawBridgeRelay = false;
    const { harness, navigation } = await createCorridorNavigation(t, {
      body,
      search(request) {
        if (
          Math.abs(request.target.x - target.x) < 1 &&
          Math.abs(request.target.y - target.y) < 1 &&
          Math.abs(request.target.z - target.z) < 1 &&
          !sawBridgeRelay
        ) {
          return resultFor(request, {
            status: "BUDGET_EXHAUSTED",
            budget: "time",
            transitions: [],
            points: [request.body.feet],
            reason: "direct search timed out off-corridor",
          });
        }
        if (request.target.y >= 60) sawBridgeRelay = true;
        return resultFor(request, {
          status: "FOUND",
          transitions: stepRoute(request.body.feet, request.target),
          points: [request.body.feet, request.target],
        });
      },
    });
    seedCorridor(harness.memory, shaft, "nearby-shaft");
    assert.equal(
      harness.memory.resolveCorridorRelays({ dim: NAVIGATION_DIM, from: start, to: target, allowFluid: false }),
      null,
      "precondition: direct start snap from 5m off-corridor must return null"
    );
    assert.notEqual(
      harness.memory.resolveCorridorRelays({ dim: NAVIGATION_DIM, from: entry, to: target, allowFluid: false }),
      null,
      "precondition: corridor from entry must exist"
    );

    const result = await navigation.travelTo({
      delegationId: "reactive-nearby-corridor-bridge",
      target: { kind: "feet", position: target },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk", "step", "drop"],
      budget: { maxSearchRuns: 12, maxSegments: 6 },
    });

    assert.equal(sawBridgeRelay, true, `expected reactive fallback to bridge onto nearby corridor; diag=${JSON.stringify(result.diagnostics)}`);
    assert.match(
      result.diagnostics.join("\n"),
      /corridor relay fallback after BUDGET_EXHAUSTED/,
      `expected reactive corridor fallback diagnostic; diag=${JSON.stringify(result.diagnostics)}`
    );
  });
});

test("corridor_entries and travelTo nearestCorridorEntry distinguish connected shafts from disconnected fragments", async (t) => {
  const cases = [
    {
      name: "on-corridor stance ranks connected shaft ahead of closer disconnected fragment and skips fragment in travelTo",
      seedOriginCorridor: true,
      includeConnectedShaft: true,
      expectConnectedLabel: "yes",
      expectDisconnectedLabel: "no",
      expectNearbyEntry: point(18, 64, 0),
    },
    {
      name: "on-corridor stance with only disconnected fragments omits nearestCorridorEntry",
      seedOriginCorridor: true,
      includeConnectedShaft: false,
      expectConnectedLabel: null,
      expectDisconnectedLabel: "no",
      expectNearbyEntry: undefined,
    },
    {
      name: "off-corridor stance marks entries unknown rather than falsely disconnected",
      seedOriginCorridor: false,
      includeConnectedShaft: false,
      expectConnectedLabel: null,
      expectDisconnectedLabel: "unknown",
      expectNearbyEntry: point(6, 48, 0),
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const { harness, navigation } = await createCorridorNavigation(t, {
        body: createFakeBody({ position: point(0.5, 64, 0.5) }),
        search(request) {
          return resultFor(request, { status: "NO_PATH_IN_MEMORY" });
        },
      });
      // Closer isolated fragment at (6, 48, 0) -> (6, 30, 0), never connected to origin.
      seedCorridor(
        harness.memory,
        Array.from({ length: 19 }, (_, i) => point(6, 48 - i, 0)),
        "isolated-fragment"
      );
      if (row.seedOriginCorridor) {
        // Horizontal corridor starting at origin (0, 64, 0) heading east.
        const walkwayLen = row.includeConnectedShaft ? 19 : 3;
        seedCorridor(
          harness.memory,
          Array.from({ length: walkwayLen }, (_, x) => point(x, 64, 0)),
          "origin-walkway"
        );
      }
      if (row.includeConnectedShaft) {
        // Farther connected shaft starting at (18, 64, 0) descending to (18, 40, -24).
        seedCorridor(
          harness.memory,
          Array.from({ length: 25 }, (_, i) => point(18, 64 - i, -i)),
          "connected-shaft"
        );
      }

      const capabilities = createMinecraftCapabilities({
        body: createCapabilityBody({ position: point(0.5, 64, 0.5) }),
        spatial: harness.memory,
        worldGeneration: GENERATION,
      });

      const queried = await capabilities.querySpatial({
        mode: "anchors",
        category: "all",
        query: "矿道",
      });
      assert.equal(queried.status, "completed", queried.summary);
      assert.ok(queried.corridorEntries !== undefined && queried.corridorEntries.length >= 1, queried.summary);
      const frag = queried.corridorEntries.find((e) => e.entry.x === 6 && e.entry.y === 48);
      assert.ok(frag, `expected fragment entry: ${JSON.stringify(queried.corridorEntries)}`);
      assert.equal(frag.connectedFromSelf, row.expectDisconnectedLabel, row.name);
      assert.match(
        queried.summary,
        new RegExp(`entry@\\(6,48,0\\)[^\\]]*bottom@\\(6,30,0\\) \\(connected_from_self=${row.expectDisconnectedLabel}\\)`),
        queried.summary
      );
      if (row.expectConnectedLabel !== null) {
        const connected = queried.corridorEntries.find((e) => e.entry.x === 18 && e.entry.y === 64);
        assert.ok(connected, `expected connected shaft entry: ${JSON.stringify(queried.corridorEntries)}`);
        assert.equal(connected.connectedFromSelf, row.expectConnectedLabel, row.name);
        assert.ok(
          queried.corridorEntries.indexOf(connected) < queried.corridorEntries.indexOf(frag),
          `connected entry must rank ahead of closer disconnected fragment: ${JSON.stringify(queried.corridorEntries)}`
        );
      }

      const travel = await navigation.travelTo({
        delegationId: `nearby-entry-${row.name}`,
        target: { kind: "feet", position: point(0, 64, -40) },
        arrival: { kind: "near", radius: 2 },
        allowedModes: ["walk"],
        budget: { maxSearchRuns: 1 },
      });
      assert.equal(travel.status, "NO_PATH", travel.summary);
      assert.deepEqual(travel.nearestCorridorEntry?.position, row.expectNearbyEntry, row.name);
    });
  }

  await t.test("truncated corridor relay (>6m short of entry) is classified connected_from_self=no", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    // Origin at (0, 64, 0) with a corridor reaching x=10, then a solid wall / break, then entry at x=24.
    const westLeg = Array.from({ length: 11 }, (_, x) => point(x, 64, 0));
    const eastShaft = Array.from({ length: 15 }, (_, i) => point(24, 64 - i, -i));
    seedCorridor(harness.memory, westLeg, "west-leg");
    seedCorridor(harness.memory, eastShaft, "east-shaft");
    // Stub resolveCorridorRelays returning a truncated prefix ending 14m short of (24,64,0).
    const spatialWithTruncatedRelay = {
      ...harness.memory,
      resolveCorridorRelays(request: Parameters<typeof harness.memory.resolveCorridorRelays>[0]) {
        if (request.to.x === 24) {
          return {
            waypoints: [point(0, 64, 0), point(10, 64, 0)],
            bucketKeys: ["overworld|0,32,0", "overworld|5,32,0"],
            totalHops: 5,
          };
        }
        return harness.memory.resolveCorridorRelays(request);
      },
    };
    const capabilities = createMinecraftCapabilities({
      body: createCapabilityBody({ position: point(0.5, 64, 0.5) }),
      spatial: spatialWithTruncatedRelay,
      worldGeneration: GENERATION,
    });
    const deepest = await capabilities.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
    assert.equal(deepest.status, "completed", deepest.summary);
    const eastEntry = deepest.corridorEntries?.find((e) => e.entry.x === 24);
    assert.ok(eastEntry, `expected east entry in ${JSON.stringify(deepest.corridorEntries)}`);
    assert.equal(eastEntry.connectedFromSelf, "no");
    assert.match(deepest.summary, /entry@\(24,64,0\)[^\]]*bottom@\(24,50,-14\) \(connected_from_self=no\)/, deepest.summary);
  });

  await t.test("corridor connectivity helper handles direct proximity, missing ports, non-finite coords, and descent filtering", async () => {
    const {
      createCorridorEntryConnectivityChecker,
      isRealDescentCorridor,
      rankCorridorEntryConnectivity,
    } = await import("../src/spatial/corridor-connectivity.ts");

    assert.equal(isRealDescentCorridor({ entry: point(0, 70, 0), bottom: point(0, 60, 0), minY: 60, maxY: 70 }), true);
    assert.equal(isRealDescentCorridor({ entry: point(0, 70, 0), bottom: point(0, 70, 0), minY: 70, maxY: 84 }), false);
    assert.equal(isRealDescentCorridor({ entry: point(0, 70, 0), minY: 55, maxY: 70 }), true);
    assert.equal(isRealDescentCorridor({ entry: point(0, 70, 0), minY: 65, maxY: 70 }), false);
    assert.deepEqual(
      (["yes", "unknown", "no"] as const).map(rankCorridorEntryConnectivity),
      [0, 1, 2]
    );

    assert.equal(createCorridorEntryConnectivityChecker(undefined, NAVIGATION_DIM, point(0, 64, 0))(point(5, 64, 0)), "unknown");
    assert.equal(
      createCorridorEntryConnectivityChecker({ resolveCorridorRelays: () => null }, NAVIGATION_DIM, null)(point(5, 64, 0)),
      "unknown"
    );
    assert.equal(
      createCorridorEntryConnectivityChecker({ resolveCorridorRelays: () => null }, NAVIGATION_DIM, point(Number.NaN, 64, 0))(point(5, 64, 0)),
      "unknown"
    );
    // Immediate entry within 2m is always "yes", and empty-waypoint same-bucket plans count as "yes".
    const directAndSameBucket = createCorridorEntryConnectivityChecker(
      {
        resolveCorridorRelays: () => ({ waypoints: [], bucketKeys: [], totalHops: 0 }),
      },
      NAVIGATION_DIM,
      point(0, 64, 0)
    );
    assert.equal(directAndSameBucket(point(1, 64, 0)), "yes");
    assert.equal(directAndSameBucket(point(10, 64, 0)), "yes");
    // snapAnchorToCorridor with no nearby corridor falls back to "unknown".
    const offLatticeHub = createCorridorEntryConnectivityChecker(
      {
        queryNearestCorridor: () => null,
        resolveCorridorRelays: () => null,
      },
      NAVIGATION_DIM,
      point(0, 64, 0),
      { snapAnchorToCorridor: true }
    );
    assert.equal(offLatticeHub(point(20, 64, 0)), "unknown");
  });
});
