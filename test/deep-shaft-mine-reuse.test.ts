import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { planSegment, planWalkWindow, segmentUnsupportedReason } from "../src/navigation/segment.ts";
import { createMinecraftFootprintLedger } from "../src/spatial/footprints.ts";
import type { MinecraftRouteTransition, MinecraftRouteVec3 } from "../src/spatial/navigation-types.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  blockStateObservation, createNavigationHarness, flatWorldObservations, NAVIGATION_BODY, NAVIGATION_DIM, NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";
import { createSpatialHarness, snapshotOf } from "./fixtures/spatial-fixtures.ts";

test("walk plans execute a leading calibration and center retained stair windows", () => {
  const raw = { x: 0.82, y: 72, z: 0.34 };
  const center = { x: 0.5, y: 72, z: 0.5 };
  const lower = { x: 1.5, y: 71, z: 0.5 };
  const turn = { x: 1.5, y: 71, z: 1.5 };
  const calibration = { kind: "walk", from: raw, to: center, cost: 1, hazards: [] } satisfies MinecraftRouteTransition;
  const stairs = [
    { kind: "drop", from: center, to: lower, cost: 3, hazards: [] },
    { kind: "walk", from: lower, to: turn, cost: 1, hazards: [] },
  ] satisfies MinecraftRouteTransition[];

  assert.equal(segmentUnsupportedReason(calibration), null);
  assert.equal(segmentUnsupportedReason({ ...calibration, to: { ...center, z: 0.6 } }), "non_integer_horizontal");
  assert.equal(planSegment({ transitions: [calibration] }, raw, 0.25), null);
  assert.deepEqual(planSegment({ transitions: [calibration] }, raw, 1)?.waypoints, [center]);
  assert.deepEqual(
    planWalkWindow({ transitions: [calibration, ...stairs] }, raw, 8, 8, { allowElevationSteps: true })?.waypoints,
    [center, lower, turn]
  );
  const measured = { x: 0.6, y: 72, z: 0.68 };
  assert.deepEqual(
    planWalkWindow({ transitions: stairs }, measured, 8, 8, { allowElevationSteps: true })?.waypoints,
    [lower, turn]
  );
  const fractional = { ...stairs[0]!, from: raw, to: { x: 1.82, y: 71, z: 0.34 } };
  assert.deepEqual(
    planWalkWindow({ transitions: [fractional] }, measured, 8, 8, { allowElevationSteps: true })?.waypoints,
    [{ x: 1.6, y: 71, z: 0.68 }]
  );
});

test("one travel delegation reuses a 130-layer shaft in each direction", async (t) => {
  const hut = { x: -4, y: 70, z: 0 };
  const bottom = { x: 63, y: -58, z: 67 };
  const shaft = Array.from({ length: 131 }, (_, index) => ({
    x: Math.min(index, 63), y: 72 - index, z: Math.max(0, index - 63),
  }));
  const decoy = shaft.map(({ x, y, z }) => ({ x: x + 5, y, z: z - 5 }));
  const entrance = Array.from({ length: 4 }, (_, index) => ({ ...hut, x: hut.x + index, y: hut.y + index }));
  const columnKey = ({ x, z }: MinecraftRouteVec3) => `${x},${z}`;
  const shafts = new Map([...shaft, ...decoy].map((point) => [columnKey(point), point.y]));
  const stairs = new Map(entrance.map((point) => [columnKey(point), point.y]));
  const solid = (x: number, y: number, z: number) => {
    const hutWall = (x === -5 && Math.abs(z) <= 1) || (x >= -4 && x <= -2 && Math.abs(z) === 1);
    if (hutWall && y >= 70 && y <= 73) return true;
    if (x >= -5 && x <= -2 && Math.abs(z) <= 1 && y === 75) return true;
    const inCollar = (x >= 0 && x <= 5 && Math.abs(z) <= 1) ||
      (x >= 5 && x <= 10 && Math.abs(z + 5) <= 1);
    const top = inCollar ? 74 : 69;
    const footY = shafts.get(`${x},${z}`);
    if (footY !== undefined) return y < footY || (y > footY + 2 && y <= top);
    return y < (stairs.get(`${x},${z}`) ?? top + 1);
  };

  const ledger = createMinecraftFootprintLedger({
    worldIdentity: "mine-reuse", worldGeneration: "test", staleAfterMs: 60_000,
  });
  for (const [index, point] of [...entrance, ...shaft, ...decoy].entries()) {
    ledger.record(NAVIGATION_DIM, point, NAVIGATION_NOW - 1_000 + index);
  }
  const memoryOptions = { sessionId: "deep-shaft-reuse", readFootprints: () => ledger.readAll(NAVIGATION_NOW) };
  const harness = await createSpatialHarness(memoryOptions);
  t.after(() => harness.dispose());
  await harness.memory.initialize();

  const observed = new Map<string, ReturnType<typeof blockStateObservation>>();
  const observeColumn = (x: number, z: number, minY: number, maxY: number) => {
    for (let y = minY; y <= maxY; y += 1) {
      const key = `${x},${y},${z}`;
      if (!observed.has(key)) observed.set(key, blockStateObservation({ x, y, z }, solid(x, y, z) ? "stone" : "air"));
    }
  };
  for (let x = -8; x < 72; x += 1) {
    for (let z = -8; z < 72; z += 1) observeColumn(x, z, 68, 77);
  }
  for (const point of [...shaft, ...decoy]) {
    for (let x = point.x - 1; x <= point.x + 1; x += 1) {
      for (let z = point.z - 1; z <= point.z + 1; z += 1) {
        observeColumn(x, z, point.y - 4, Math.min(67, point.y + 4));
      }
    }
  }
  const observations = [...observed.values()];
  for (let offset = 0; offset < observations.length; offset += 1024) {
    const batch = observations.slice(offset, offset + 1024);
    const seeded = await harness.memory.ingestSnapshot(snapshotOf(batch, { capturedAt: NAVIGATION_NOW }));
    assert.equal(seeded.accepted, batch.length, JSON.stringify(seeded));
  }

  for (const [name, start, position] of [
    ["descend", hut, bottom], ["ascend", bottom, hut], ["blocked centering", hut, bottom],
  ] as const) {
    await t.test(name, async () => {
      const startFeet = { x: start.x + 0.62, y: start.y, z: start.z + 0.34 };
      const body = createFakeBody({ position: startFeet, solid });
      const searchTargets: MinecraftRouteVec3[] = [];
      const walked: MinecraftRouteVec3[] = [];
      const navigation = createMinecraftNavigation({
        body: {
          ...body,
          actions: {
            ...body.actions,
            async walkWaypoints(request) {
              const firstWalk = walked.length === 0;
              walked.push(...request.waypoints);
              if (name === "blocked centering" && firstWalk) {
                const receipt = await body.actions.walkWaypoints({ ...request, nextWindow: undefined });
                body.setPosition(startFeet);
                return {
                  ...receipt,
                  status: "failed",
                  stopReason: "blocked",
                  observedOutcome: "not_observed",
                  attribution: "not_observed",
                  waypointProgress: { reached: 0, total: request.waypoints.length },
                  summary: "blocked during centering",
                };
              }
              const nextWindow = request.nextWindow;
              return body.actions.walkWaypoints(nextWindow === undefined ? request : {
                ...request,
                async nextWindow() {
                  const next = await nextWindow();
                  if (next !== null) walked.push(...next);
                  return next;
                },
              });
            },
          },
        },
        spatial: {
          ...harness.memory,
          searchRouteCandidate(request) {
            searchTargets.push(request.target);
            if (name === "blocked centering" && searchTargets.length === 2) {
              assert.deepEqual(request.body.feet, startFeet);
              assert.equal(request.calibrate, false);
            }
            return harness.memory.searchRouteCandidate(request);
          },
        },
        now: () => NAVIGATION_NOW,
        continuousElevation: true,
      });
      // The integer bottom coordinate puts the body against the adjacent solid walls.
      const target = { kind: "feet", position } as const;
      const result = await navigation.travelTo({
        delegationId: name, target, arrival: { kind: "near", radius: 2, metric: "3d" },
        allowedModes: ["walk", "step", "drop"],
      });
      if (name === "blocked centering") {
        assert.match(result.diagnostics.join("\n"), /cell centering stopped \(blocked\)/);
        assert.ok(searchTargets.length >= 2, result.summary);
      }
      assert.equal(result.status, "ARRIVED", `${result.summary}\n${result.diagnostics.join("\n")}\n${JSON.stringify(searchTargets)}`);
      assert.deepEqual(result.originalTarget, target);
      assert.ok(result.lastPosition);
      assert.deepEqual(walked[0], { x: start.x + 0.5, y: start.y, z: start.z + 0.5 });
      const { x, y, z } = result.lastPosition;
      assert.ok(Math.hypot(Math.floor(x) - position.x, Math.floor(y) - position.y, Math.floor(z) - position.z) <= 2);
      assert.ok(searchTargets.some((point) => Math.abs(point.y - start.y) > 4 && Math.abs(point.y - position.y) > 4));
      assert.ok(walked.some(({ x, y, z }) => x === -0.5 && y === 73 && z === 0.5), "crosses the collar sill");
      const decoyCells = new Set(decoy.map(({ x, y, z }) => `${x},${y},${z}`));
      assert.ok([...result.trace, ...walked].every(({ x, y, z }) => !decoyCells.has(`${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`)));
      assert.ok(result.actions.every(({ actionType }) => actionType !== "mine_cell" && actionType !== "place_cell"));
    });
  }
});

test("unreachable shaft relays fall back to the delegated destination", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  for (let x = 0; x <= 21; x += 1) {
    await harness.observe(flatWorldObservations({ minX: x, maxX: x, minZ: 0, maxZ: 0, floorY: 63 - x, airTop: 67 - x }));
  }
  const start = NAVIGATION_BODY.feet;
  const position = { x: 21.5, y: 43, z: 0.5 };
  const originalTarget = { kind: "feet", position } as const;
  const failedRelays = [{ x: -8.5, y: 57, z: 0.5 }, { x: -9.5, y: 51, z: 0.5 }];
  const usableRelay = { x: 10.5, y: 54, z: 0.5 };
  const seed = await harness.memory.searchRouteCandidate({
    dim: NAVIGATION_DIM, body: NAVIGATION_BODY, rules: harness.rules, target: start,
    clock: () => NAVIGATION_NOW,
  });

  for (const rejected of [1, 2]) {
    await t.test(`${rejected} rejected relays`, async () => {
      const relays = [...failedRelays.slice(0, rejected), usableRelay];
      const searchTargets: MinecraftRouteVec3[] = [];
      const body = createFakeBody({ position: start, solid: (x, y, z) => z === 0 && y <= 63 - x });
      const navigation = createMinecraftNavigation({
        body,
        spatial: {
          ...harness.memory,
          resolveShaftWaypoints: () => relays,
          async searchRouteCandidate(request) {
            searchTargets.push(request.target);
            if (request.target.x < 0) {
              return {
                ...seed, target: request.target, status: "NO_PATH_IN_MEMORY", reason: "no_path_geometry",
                transitions: [], prefix: null,
                boundaries: [{ from: start, to: { x: -0.5, y: 64, z: 0.5 }, status: "BLOCKED", reason: "collision with stone" }],
              };
            }
            if (request.target.x === usableRelay.x) {
              assert.deepEqual(request.arrival, { kind: "near", radius: 1.5, coordinates: "continuous" });
              assert.equal(request.goalMetric, "3d");
            }
            return harness.memory.searchRouteCandidate(request);
          },
        },
        now: () => NAVIGATION_NOW,
        continuousElevation: true,
      });
      const result = await navigation.travelTo({
        delegationId: `relay-fallback-${rejected}`, target: originalTarget,
        allowedModes: ["walk", "step", "drop"], arrival: { kind: "exact" },
        editAuthorization: { dig: true, maxEdits: 4, tool: { item: "iron_pickaxe" } },
        budget: { maxSearchRuns: 3 },
      });
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.deepEqual(result.originalTarget, originalTarget);
      assert.deepEqual(result.lastPosition, position);
      assert.deepEqual(searchTargets, [...(rejected === 1 ? relays : failedRelays), position]);
      assert.equal(result.diagnostics.filter((line) => line.startsWith("skipped unreachable shaft waypoint")).length, rejected);
      assert.ok(result.actions.every(({ actionType }) => actionType !== "mine_cell" && actionType !== "place_cell"));
    });
  }
});

test("travel follows a partial route through a small elevation change when it gains distance", async (t) => {
  for (const [terrain, elevation] of [["sill", 1], ["dip", -1]] as const) {
    for (const [name, targetX, advances] of [["progressing", 10.5, true], ["non-progressing", 4.5, false]] as const) {
      await t.test(`${name} ${terrain}`, async (t) => {
        const harness = await createNavigationHarness();
        t.after(() => harness.dispose());
        const start = NAVIGATION_BODY.feet;
        const footY = (x: number) => 64 + elevation * Math.min(3, Math.max(0, x));
        const endpoint = { x: 4.5, y: 64 + 3 * elevation, z: 0.5 };
        const target = { x: targetX, y: 64 - 4 * elevation, z: 0.5 };
        const allowedModes = ["walk", "step", "drop"] as const;
        await harness.observe(Array.from({ length: 5 }, (_, x) => flatWorldObservations({
          minX: x, maxX: x, minZ: 0, maxZ: 0, floorY: footY(x) - 1, airTop: 70,
        })).flat());
        const route = await harness.memory.searchRouteCandidate({
          dim: NAVIGATION_DIM, body: NAVIGATION_BODY, rules: harness.rules,
          target: endpoint, allowed: allowedModes, clock: () => NAVIGATION_NOW,
        });
        assert.equal(route.status, "FOUND", route.reason);
        const body = createFakeBody({
          position: start,
          solid: (x, y, z) => {
            if (z !== 0) return false;
            if (x === Math.floor(target.x) && y >= target.y - 1 && y <= target.y + 1) return y === target.y - 1;
            return y < footY(x);
          },
        });
        const navigation = createMinecraftNavigation({
          body,
          spatial: {
            ...harness.memory,
            async searchRouteCandidate(request) {
              assert.equal(request.minY, terrain === "dip" ? 62 : undefined);
              return {
                ...route, target, status: "BUDGET_EXHAUSTED", budget: "time", transitions: [],
                prefix: {
                  endpoint, points: route.points, transitions: route.transitions,
                  distanceToTarget: Math.hypot(endpoint.x - target.x, endpoint.y - target.y),
                  atTarget: false, atStart: false,
                },
              };
            },
          },
          now: () => NAVIGATION_NOW,
          continuousElevation: true,
        });
        const result = await navigation.travelTo({
          delegationId: `${name}-${terrain}`, target: { kind: "feet", position: target }, allowedModes,
          arrival: { kind: "exact" }, budget: { maxSearchRuns: 1 },
        });
        assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
        assert.deepEqual(result.lastPosition, advances ? endpoint : start, result.summary);
      });
    }
  }
});

test("a nearby sealed entrance reports the observed blocker when search stops at the start", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const solid = (x: number, y: number, z: number) => y <= 63 || (Math.max(Math.abs(x), Math.abs(z)) === 1 && y <= 67);
  await harness.observe(Array.from({ length: 5 }, (_, index) => index - 2).flatMap((x) =>
    Array.from({ length: 5 }, (_, index) => index - 2).flatMap((z) =>
      Array.from({ length: 10 }, (_, index) => index + 58).map((y) =>
        blockStateObservation({ x, y, z }, solid(x, y, z) ? "stone" : "air")
      )
    )
  ));
  const body = createFakeBody({ solid });
  const navigation = createMinecraftNavigation({ body, spatial: harness.memory, now: () => NAVIGATION_NOW });
  const result = await navigation.travelTo({
    delegationId: "sealed-entrance",
    target: { kind: "cell", position: { x: 2, y: 64, z: 0 } },
    arrival: { kind: "exact" },
    budget: { maxSearchEdges: 24 },
  });
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.segments.length, 0);
  assert.match(result.summary, /BLOCKED: collision with stone/);
  assert.doesNotMatch(result.summary, /SEARCH_HORIZON:|try a closer intermediate waypoint/);
});
