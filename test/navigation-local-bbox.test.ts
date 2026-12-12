import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import type { MinecraftTravelStatus } from "../src/navigation/types.ts";
import type { MinecraftRouteSearchRequest, MinecraftRouteSearchResult } from "../src/spatial/navigation-types.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  NAVIGATION_BODY,
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";

const start = NAVIGATION_BODY.feet;
const target = { x: 4.5, y: 64, z: 0.5 };
const localCorridor = {
  origin: start, bearing: { x: 4, z: 0 }, maxLateral: 16, minAlong: -16, maxAlong: 20,
};
const localBounds = { corridor: localCorridor, minY: 62, maxY: 70 };
const originalBounds = { corridor: undefined, minY: 62, maxY: undefined };
const noBounds = { corridor: undefined, minY: undefined, maxY: undefined };

type SearchBounds = Pick<MinecraftRouteSearchRequest, "corridor" | "minY" | "maxY">;

const cases: readonly {
  name: string;
  target?: typeof target;
  firstResult?: Partial<MinecraftRouteSearchResult>;
  status: MinecraftTravelStatus;
  bounds: readonly SearchBounds[];
  authorizeEdit?: boolean;
  maxSearchRuns?: number;
  expireDeadline?: boolean;
}[] = [
  { name: "reachable in one local search", status: "ARRIVED", bounds: [localBounds] },
  {
    name: "keeps tighter elevation caps for authorized edits",
    authorizeEdit: true, status: "ARRIVED", bounds: [{ ...localBounds, maxY: 68 }],
  },
  {
    name: "complete local no-path result needs no retry",
    firstResult: {}, status: "NO_PATH", bounds: [localBounds],
  },
  {
    name: "lateral corridor rejection retries with the original bounds",
    firstResult: { corridorLimited: true }, status: "ARRIVED", bounds: [localBounds, originalBounds],
  },
  {
    name: "along-corridor rejection retries with the original bounds",
    firstResult: {
      boundaries: [{ from: { x: 20.5, y: 64, z: 0.5 }, to: { x: 21.5, y: 64, z: 0.5 },
        status: "UNSUPPORTED", reason: "past_corridor_distance" }],
    },
    status: "ARRIVED", bounds: [localBounds, originalBounds],
  },
  {
    name: "the wider search retains the original edit ceiling",
    authorizeEdit: true, firstResult: { corridorLimited: true }, status: "ARRIVED",
    bounds: [{ ...localBounds, maxY: 68 }, { ...originalBounds, maxY: 68 }],
  },
  {
    name: "budget stop with a clamp can retry using the remaining budget",
    firstResult: { status: "BUDGET_EXHAUSTED", corridorLimited: true },
    status: "ARRIVED", bounds: [localBounds, originalBounds],
  },
  {
    name: "a clamp cannot retry after the delegated search budget is spent",
    firstResult: { status: "BUDGET_EXHAUSTED", corridorLimited: true },
    maxSearchRuns: 1, status: "BUDGET_EXHAUSTED", bounds: [localBounds],
  },
  {
    name: "insufficient evidence does not trigger the unrestricted retry",
    firstResult: { status: "INSUFFICIENT_EVIDENCE", corridorLimited: true },
    status: "INSUFFICIENT_EVIDENCE", bounds: [localBounds],
  },
  {
    name: "cancellation does not trigger the unrestricted retry",
    firstResult: { status: "CANCELLED", corridorLimited: true },
    status: "CANCELLED", bounds: [localBounds],
  },
  {
    name: "deadline expiry prevents the unrestricted retry",
    firstResult: { status: "BUDGET_EXHAUSTED", corridorLimited: true },
    expireDeadline: true, status: "TIMEOUT", bounds: [localBounds],
  },
  {
    name: "the distance and elevation thresholds are inclusive",
    target: { x: 48.5, y: 52, z: 0.5 }, firstResult: {}, status: "NO_PATH",
    bounds: [{ corridor: { ...localCorridor, bearing: { x: 48, z: 0 }, maxAlong: 64 }, minY: 46, maxY: 70 }],
  },
  {
    name: "long-range travel skips the local box",
    target: { x: 49.5, y: 64, z: 0.5 }, firstResult: {}, status: "NO_PATH", bounds: [originalBounds],
  },
  {
    name: "a vertical shaft delta (dy=-24) stays inside the local box",
    target: { x: 24.5, y: 40, z: 0.5 }, firstResult: {}, status: "NO_PATH",
    bounds: [{ corridor: { ...localCorridor, bearing: { x: 24, z: 0 }, maxAlong: 40 }, minY: 34, maxY: 70 }],
  },
  {
    name: "a very large vertical delta (dy=-65) skips the local box",
    target: { x: 24.5, y: -1, z: 0.5 }, firstResult: {}, status: "NO_PATH", bounds: [noBounds],
  },
  {
    name: "a vertical target uses a fixed bearing",
    target: { x: 0.5, y: 68, z: 0.5 }, firstResult: {}, status: "NO_PATH",
    bounds: [{ corridor: { ...localCorridor, bearing: { x: 1, z: 0 }, maxAlong: 16 }, minY: 62, maxY: 74 }],
  },
];

test("travel_to searches within a local box and retries when a local bound cuts off a route", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  await harness.observe(flatWorldObservations({
    minX: -3, maxX: 8, minZ: -3, maxZ: 3, floorY: 63, airTop: 67,
  }));

  for (const row of cases) {
    await t.test(row.name, async () => {
      const destination = row.target ?? target;
      const requests: MinecraftRouteSearchRequest[] = [];
      let now = NAVIGATION_NOW;
      const navigation = createMinecraftNavigation({
        body: createFakeBody({ position: start, ignoreSampleCells: row.target !== undefined }),
        now: () => now,
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            requests.push(request);
            if (requests.length > 1 || row.firstResult === undefined) {
              return harness.memory.searchRouteCandidate(request);
            }
            if (row.expireDeadline) now += 1_001;
            return {
              status: "NO_PATH_IN_MEMORY", assurance: "geometry_only", evidenceMode: "current",
              executable: false, needsRevalidation: true,
              from: request.body.feet, target: request.target, arrival: { kind: "exact" }, goalMetric: "3d",
              points: [request.body.feet], transitions: [], cost: 0,
              boundaries: [], prefix: null, corridorLimited: false, unavailableSections: [],
              reason: "search stopped", budget: null, evaluatedAt: NAVIGATION_NOW,
              stats: {
                nodesReached: 3, nodesExpanded: 3, edgesEvaluated: 4, surfaceReads: 5,
                sectionsRead: 1, staleReads: 0, corridorSkipped: 0, boundariesTruncated: false,
                durationMs: 0, yieldCount: 0, maxSyncSliceMs: 0,
              },
              preparation: null, searches: 1,
              ...row.firstResult,
            };
          },
        },
      });
      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: destination },
        arrival: { kind: "exact" },
        budget: { maxSearchRuns: row.maxSearchRuns, maxWallTimeMs: 1_000, maxSearchNodes: 100 },
        ...(row.authorizeEdit ? { editAuthorization: { dig: true, maxEdits: 1 } } : {}),
      });
      assert.equal(result.status, row.status, result.summary);
      if (row.status === "ARRIVED") assert.deepEqual(result.lastPosition, destination);
      assert.deepEqual(requests.map(({ corridor, minY, maxY }) => ({ corridor, minY, maxY })), row.bounds, result.summary);
      assert.equal(result.budget.used.searchRuns, row.bounds.length);
      if (row.bounds.length === 2) assert.equal(requests[1]?.budget?.maxNodes, 97);
    });
  }
});

test("travel_to can take a real route beyond either local elevation bound", async (t) => {
  for (const row of [
    {
      name: "over a ridge", target: { x: 14.5, y: 64, z: 0.5 },
      floorY: (x: number) => 63 + Math.max(0, Math.min(x, 14 - x)),
      localMinY: 62, localMaxY: 70, originalMinY: 62, reason: "ascent_limit",
    },
    {
      name: "through a valley", target: { x: 17.5, y: 61, z: 0.5 },
      floorY: (x: number) => 63 - Math.max(0, Math.min(x, 20 - x)),
      localMinY: 55, localMaxY: 70, originalMinY: undefined, reason: "descent_limit",
    },
  ]) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const endWall = Math.floor(row.target.x) + 3;
      const solid = (x: number, y: number, z: number) =>
        x < -2 || x >= endWall || Math.abs(z) >= 2 || y <= row.floorY(x);
      const observations = [];
      for (let x = -4; x <= endWall + 2; x += 1) {
        for (let z = -4; z <= 4; z += 1) {
          for (let y = 49; y <= 76; y += 1) {
            observations.push(blockStateObservation({ x, y, z }, solid(x, y, z) ? "stone" : "air"));
          }
        }
      }
      await harness.observe(observations);
      const searches: { request: MinecraftRouteSearchRequest; result: MinecraftRouteSearchResult }[] = [];
      const navigation = createMinecraftNavigation({
        body: createFakeBody({ position: start, solid }),
        continuousElevation: true,
        now: () => NAVIGATION_NOW,
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            const result = await harness.memory.searchRouteCandidate(request);
            searches.push({ request, result });
            return result;
          },
        },
      });
      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: row.target },
        arrival: { kind: "exact" },
        allowedModes: ["walk", "step", "drop"],
      });
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.deepEqual(result.lastPosition, row.target);
      assert.deepEqual(searches.map(({ result }) => result.status), ["NO_PATH_IN_MEMORY", "FOUND"]);
      assert.equal(searches[0]?.result.reason, row.reason);
      assert.deepEqual(searches.map(({ request }) => [request.minY, request.maxY]), [
        [row.localMinY, row.localMaxY], [row.originalMinY, undefined],
      ]);
      assert.equal(searches[1]?.request.corridor, undefined);
    });
  }
});

test("explore_toward keeps its delegated corridor and elevation limits", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  await harness.observe(flatWorldObservations({
    minX: -3, maxX: 8, minZ: -3, maxZ: 3, floorY: 63, airTop: 67,
  }));
  const requests: MinecraftRouteSearchRequest[] = [];
  const navigation = createMinecraftNavigation({
    body: createFakeBody({ position: start }),
    now: () => NAVIGATION_NOW,
    spatial: {
      ...harness.memory,
      searchRouteCandidate(request) {
        requests.push(request);
        return harness.memory.searchRouteCandidate(request);
      },
    },
  });
  const result = await navigation.exploreToward({
    delegationId: "explore-corridor", direction: "E", distance: 4,
    maxLateral: 1, maxDescent: 3, maxAscent: 2,
  });
  assert.equal(result.stopReason, "distance_met", result.summary);
  assert.deepEqual(requests.map(({ corridor, minY, maxY }) => ({ corridor, minY, maxY })), [
    { corridor: { origin: start, bearing: { x: 1, z: 0 }, maxLateral: 1, minAlong: -1, maxAlong: 4.5 }, minY: 61, maxY: 66 },
  ]);
});

test("long-range travel_to allocates 5000ms per search and relays progressing deep-valley BUDGET_EXHAUSTED prefixes", async (t) => {
  const cases = [
    {
      label: "deep-valley progressing prefix relays and re-searches to ARRIVED",
      prefixEndpoint: { x: 45.5, y: 48, z: 0.5 },
      prefixStepTo: { x: 1.5, y: 64, z: 0.5 },
      expectedStatus: "ARRIVED" as const,
      expectedMinSearches: 2,
    },
    {
      label: "negative: deep downward prefix without horizontal progress is still skipped",
      prefixEndpoint: { x: 1.5, y: 48, z: 0.5 },
      prefixStepTo: { x: 1.5, y: 64, z: 0.5 },
      expectedStatus: "BUDGET_EXHAUSTED" as const,
      expectedMinSearches: 1,
    },
  ];
  for (const tc of cases) {
    await t.test(tc.label, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      await harness.observe(flatWorldObservations({
        minX: -2, maxX: 64, minZ: -2, maxZ: 2, floorY: 63, airTop: 67,
      }));
      const target = { x: 60.5, y: 64, z: 0.5 };
      const requests: MinecraftRouteSearchRequest[] = [];
      let callCount = 0;
      const body = createFakeBody({ position: start });
      const navigation = createMinecraftNavigation({
        body,
        now: () => NAVIGATION_NOW,
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            requests.push(request);
            callCount += 1;
            const real = await harness.memory.searchRouteCandidate(request);
            if (callCount === 1) {
              const firstStep = real.transitions[0] ?? {
                kind: "walk" as const,
                from: start,
                to: tc.prefixStepTo,
                cost: 1,
                hazards: [],
              };
              const remaining = Math.hypot(
                target.x - tc.prefixEndpoint.x,
                target.y - tc.prefixEndpoint.y,
                target.z - tc.prefixEndpoint.z
              );
              return Object.freeze({
                ...real,
                status: "BUDGET_EXHAUSTED" as const,
                reason: "search stopped within its original cancellation or work budget",
                budget: "time" as const,
                transitions: Object.freeze([]),
                points: Object.freeze([start]),
                prefix: Object.freeze({
                  endpoint: tc.prefixEndpoint,
                  points: Object.freeze([start, firstStep.to]),
                  transitions: Object.freeze([firstStep]),
                  distanceToTarget: remaining,
                  atTarget: false,
                  atStart: false,
                }),
              });
            }
            return real;
          },
        },
      });
      const result = await navigation.travelTo({
        delegationId: `long-relay-${tc.expectedStatus}`,
        target: { kind: "feet", position: target },
        arrival: { kind: "exact" },
        allowedModes: ["walk"],
      });
      assert.equal(requests[0]?.budget?.maxSearchMs, 5_000);
      assert.equal(result.status, tc.expectedStatus, result.summary);
      assert.ok(callCount >= tc.expectedMinSearches, `expected >= ${tc.expectedMinSearches} searches, got ${callCount}`);
      if (tc.expectedStatus === "BUDGET_EXHAUSTED") {
        assert.equal(result.segments.length, 0);
      }
    });
  }
});
