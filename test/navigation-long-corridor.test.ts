import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { createCapabilityTemplates } from "../src/base/capability-templates.ts";
import type { MinecraftRouteSearchRequest, MinecraftRouteSearchResult, MinecraftRouteTransition } from "../src/spatial/navigation-types.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
  createNavigationHarness,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";

const point = (x: number, y: number, z = 0.5) => ({ x, y, z });

test("a long search loads its persisted corridor before the first A* run", async (t) => {
  const h = await createNavigationHarness();
  t.after(() => h.dispose());
  await h.observe(flatWorldObservations({
    minX: -1, maxX: 82, minZ: -1, maxZ: 1, floorY: 63, airTop: 67,
  }));
  await h.memory.checkpoint();
  await h.memory.close();

  const memory = createMinecraftSpatialMemory(h.config);
  try {
    await memory.initialize();
    const target = point(80.5, 64);
    const search = await memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      body: NAVIGATION_BODY,
      target,
      rules: h.rules,
      allowed: ["walk"],
      arrival: { kind: "exact" },
      budget: { maxPrepareSections: 96 },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(search.status, "FOUND", search.reason);
    assert.deepEqual(search.points.at(-1), target);
    assert.equal(search.searches, 1, "persisted sections should be ready before A*");
  } finally {
    await memory.close();
  }
});

function resultFor(
  request: MinecraftRouteSearchRequest,
  overrides: Partial<MinecraftRouteSearchResult> = {}
): MinecraftRouteSearchResult {
  return {
    status: "NO_PATH_IN_MEMORY",
    assurance: "geometry_only",
    evidenceMode: "current",
    executable: false,
    needsRevalidation: true,
    from: request.body.feet,
    target: request.target,
    arrival: { kind: "exact" },
    goalMetric: "3d",
    points: [request.body.feet],
    transitions: [],
    cost: 0,
    boundaries: [],
    prefix: null,
    corridorLimited: false,
    unavailableSections: [],
    reason: "no path",
    budget: null,
    evaluatedAt: NAVIGATION_NOW,
    stats: {
      nodesReached: 0, nodesExpanded: 0, edgesEvaluated: 0, surfaceReads: 0, sectionsRead: 0,
      staleReads: 0, corridorSkipped: 0, boundariesTruncated: false, durationMs: 0, yieldCount: 0,
      maxSyncSliceMs: 0,
    },
    preparation: null,
    searches: 1,
    ...overrides,
  };
}

async function coordinator(
  t: TestContext,
  body: ReturnType<typeof createFakeBody>,
  search: (request: MinecraftRouteSearchRequest) => MinecraftRouteSearchResult
) {
  const h = await createNavigationHarness();
  t.after(() => h.dispose());
  return createMinecraftNavigation({
    body,
    now: () => NAVIGATION_NOW,
    continuousElevation: true,
    spatial: {
      ...h.memory,
      async searchRouteCandidate(request) {
        return search(request);
      },
      async verifyRouteTransition({ kind, from, to }) {
        return {
          status: "OPEN", assurance: "geometry_only", executable: false, kind, from, to,
          reasons: [], hazards: [], dependencies: [], validUntil: NAVIGATION_NOW + 5_000,
          evaluatedAt: NAVIGATION_NOW, preparation: null,
        };
      },
    },
  });
}

function eastRoute(start: ReturnType<typeof point>, endX: number, height: (x: number) => number) {
  return Array.from({ length: endX - start.x }, (_, i): MinecraftRouteTransition => {
    const from = i === 0 ? start : point(start.x + i, height(Math.floor(start.x + i)), start.z);
    const to = point(from.x + 1, height(Math.floor(from.x + 1)), start.z);
    return { kind: to.y < from.y ? "drop" : to.y > from.y ? "step" : "walk", from, to, cost: 1, hazards: [] };
  });
}

test("mixed policy rejections allow a bounded retry across a valley", async (t) => {
  const start = point(0.5, 68);
  const target = point(60.5, 71);
  const floor = (x: number) => Math.max(64, 68 - x, x - 60 + 71) - 1;
  const body = createFakeBody({ position: start, solid: (x, y) => y === floor(x) });
  const seen: Array<[number | undefined, number | undefined, number | undefined]> = [];
  const navigation = await coordinator(t, body, (request) => {
    seen.push([request.minY, request.budget?.maxSearchMs, request.budget?.maxPrepareSections]);
    if (seen.length === 1) {
      return resultFor(request, {
        status: "UNSUPPORTED",
        reason: "edge policy rejected competing routes",
        elevationRejected: { descent: true, ascent: false },
      });
    }
    const transitions = eastRoute(request.body.feet, target.x, x => floor(x) + 1);
    return resultFor(request, {
      status: "FOUND",
      points: [request.body.feet, ...transitions.map(step => step.to)],
      transitions,
    });
  });
  const result = await navigation.travelTo({
    delegationId: "mixed-rejections-valley",
    target: { kind: "feet", position: target },
    arrival: { kind: "exact" },
    allowedModes: ["walk", "step", "drop"],
    budget: { maxWallTimeMs: 15_000 },
  });
  assert.deepEqual(seen.slice(0, 2), [[66, 3000, 320], [undefined, 600, 96]]);
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.deepEqual(result.lastPosition, target);
});

test("partial travel crosses normal relief and rejects shafts and pit drops", async (t) => {
  for (const { label, endpoint, remaining, retry, follows } of [
    { label: "overland valley", endpoint: point(30.5, 62), remaining: 31.32, retry: false, follows: true },
    { label: "retry crosses valley", endpoint: point(30.5, 62), remaining: 31.32, retry: true, follows: true },
    { label: "shaft reentry", endpoint: point(30.5, 47), remaining: 38.42, retry: false, follows: false },
    { label: "pit drop without horizontal progress", endpoint: point(0.5, 64), remaining: 60.41, retry: false, follows: false },
  ]) {
    await t.test(label, async (t) => {
      const start = point(0.5, 68);
      const target = point(60.5, 71);
      const height = (x: number) => Math.max(endpoint.y, start.y - x);
      const body = createFakeBody({ position: start, solid: (x, y) => y === height(x) - 1 });
      const transitions = endpoint.x === start.x
        ? [{ kind: "drop", from: start, to: endpoint, cost: 1, hazards: [] } as const]
        : eastRoute(start, endpoint.x, height);
      const navigation = await coordinator(t, body, (request) => {
        if (retry && request.minY !== undefined) {
          return resultFor(request, { status: "UNSUPPORTED", elevationRejected: { descent: true, ascent: false } });
        }
        return resultFor(request, {
          status: "INSUFFICIENT_EVIDENCE",
          prefix: {
            endpoint, points: [start, ...transitions.map(step => step.to)], transitions,
            distanceToTarget: remaining, atTarget: false, atStart: false,
          },
        });
      });
      const result = await navigation.travelTo({
        delegationId: label,
        target: { kind: "feet", position: target },
        arrival: { kind: "exact" },
        allowedModes: ["walk", "drop"],
        budget: { maxSegments: 1, maxSearchRuns: retry ? 2 : 1 },
      });
      assert.equal(result.segments.length, follows ? 1 : 0, result.summary);
      if (follows) assert.ok(body.position.y < start.y, result.summary);
      else assert.deepEqual(body.position, start, result.summary);
    });
  }
});

test("standing-target diagnostics distinguish live gaps from distant targets", async (t) => {
  for (const [x, reportsGap] of [[18.5, true], [64.5, true], [100.5, false]] as const) {
    await t.test(`target at x=${x}`, async (t) => {
      const navigation = await coordinator(t, createFakeBody({ ignoreSampleCells: true }), (request) =>
        resultFor(request, { status: "BUDGET_EXHAUSTED", budget: "edges" })
      );
      const result = await navigation.travelTo({
        delegationId: `missing-target-${x}`,
        target: { kind: "feet", position: point(x, 64) },
        arrival: { kind: "exact" },
        budget: { maxSearchRuns: 1 },
      });
      assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
      assert.equal(result.summary.includes("TARGET_UNOBSERVED:"), reportsGap, result.summary);
    });
  }
});

test("wide near arrival aligns wall-overlapping integer feet after an unsuccessful search", async (t) => {
  const start = point(42.5, 67, -239.5);
  const target = point(77, 67, -240);
  const centered = point(77.5, 67, -239.5);
  const body = createFakeBody({
    position: start,
    solid: (x, y, z) => y === 66 || (x === 76 && y === 67 && z === -241),
  });
  const searched: Array<ReturnType<typeof point>> = [];
  const navigation = await coordinator(t, body, (request) => {
    searched.push(request.target);
    if (request.target.x !== centered.x || request.target.z !== centered.z) return resultFor(request);
    const transitions = eastRoute(request.body.feet, centered.x, () => centered.y);
    return resultFor(request, {
      status: "FOUND", transitions, points: [request.body.feet, ...transitions.map(step => step.to)],
    });
  });
  const result = await navigation.travelTo({
    delegationId: "wide-near-integer-feet",
    target: { kind: "feet", position: target },
    arrival: { kind: "near", radius: 3 },
    allowedModes: ["walk"],
  });
  assert.deepEqual(searched.slice(0, 2), [target, centered], result.summary);
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.doesNotMatch(result.summary, /TARGET_FEET_WALL_OVERLAP/);
});

test("protected-block collisions report explicit block.mine guidance instead of misleading editAuthorization dig hints", async (t) => {
  const cases = [
    {
      label: "crafting_table without editAuthorization",
      block: "crafting_table",
      authorized: false,
      expectProtected: true,
      expectDigHint: false,
    },
    {
      label: "crafting_table with editAuthorization",
      block: "crafting_table",
      authorized: true,
      expectProtected: true,
      expectDigHint: false,
    },
    {
      label: "furnace without editAuthorization",
      block: "furnace",
      authorized: false,
      expectProtected: true,
      expectDigHint: false,
    },
    {
      label: "obsidian portal frame is protected without suggesting block.mine",
      block: "obsidian",
      authorized: true,
      expectProtected: true,
      expectDigHint: false,
    },
    {
      label: "acacia_planks house wall is protected from auto-dig",
      block: "acacia_planks",
      authorized: true,
      expectProtected: true,
      expectDigHint: false,
    },
    {
      label: "acacia_door is protected and closed-door note suggests interact or route around without mine",
      block: "acacia_door",
      authorized: true,
      expectProtected: true,
      expectDigHint: false,
      expectPattern: /closed door\/gate blocks walking; interact to open it or route around/,
    },
    {
      label: "iron_door is protected and closed-door note suggests redstone or route around without mine",
      block: "iron_door",
      authorized: true,
      expectProtected: true,
      expectDigHint: false,
      expectPattern: /closed iron_door blocks walking; requires redstone power to open, or route around/,
    },
    {
      label: "acacia_fence is protected from auto-dig",
      block: "acacia_fence",
      authorized: true,
      expectProtected: true,
      expectDigHint: false,
    },
    {
      label: "glass_pane is protected from auto-dig",
      block: "glass_pane",
      authorized: true,
      expectProtected: true,
      expectDigHint: false,
    },
    {
      label: "farmland is protected from auto-dig",
      block: "farmland",
      authorized: true,
      expectProtected: true,
      expectDigHint: false,
    },
    {
      label: "regular stone without editAuthorization keeps dig hint",
      block: "stone",
      authorized: false,
      expectProtected: false,
      expectDigHint: true,
    },
    {
      label: "netherrack without editAuthorization stays diggable",
      block: "netherrack",
      authorized: false,
      expectProtected: false,
      expectDigHint: true,
    },
  ] as const;
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const start = point(73.5, 15, -201.5);
      const target = point(70.5, 15, -201.5);
      const body = createFakeBody({ position: start, solid: (_x, y) => y === 14 });
      const navigation = await coordinator(t, body, (request) =>
        resultFor(request, {
          status: "NO_PATH_IN_MEMORY",
          boundaries: [
            {
              from: start,
              to: point(72.5, 15, -201.5),
              status: "BLOCKED",
              reason: `collision with ${row.block} at (72, 15, -202)`,
            },
          ],
        })
      );
      const result = await navigation.travelTo({
        delegationId: row.label,
        target: { kind: "feet", position: target },
        arrival: { kind: "near", radius: 1 },
        ...(row.authorized ? { editAuthorization: { dig: true, maxEdits: 4 } } : {}),
        budget: { maxSearchRuns: 1 },
      });
      assert.equal(result.status, "NO_PATH", result.summary);
      if (row.expectProtected) {
        assert.match(result.summary, new RegExp(`${row.block} is a protected structure/utility block.*route around`), result.summary);
        assert.doesNotMatch(result.summary, /\bmine\b|block\.mine/, result.summary);
      } else {
        assert.doesNotMatch(result.summary, /is a protected/, result.summary);
      }
      if ("expectPattern" in row && row.expectPattern !== undefined) {
        assert.match(result.summary, row.expectPattern, result.summary);
      }
      assert.equal(result.summary.includes("editAuthorization not supplied"), row.expectDigHint, result.summary);
    });
  }
});

test("reach-block targets diagnose geometrically unreachable arrival spheres without misleading horizon hints", async (t) => {
  const cases = [
    {
      label: "flat ground block with radius 2 stops before search with TARGET_REACH_UNREACHABLE",
      start: point(0.5, 67, 0.5),
      target: { x: 10, y: 66, z: 0 },
      radius: 2,
      solid: (_x: number, y: number) => y <= 66,
      ignoreSampleCells: false,
      editAuthorization: undefined,
      searchStatus: "BUDGET_EXHAUSTED" as const,
      expectStatus: "NO_PATH" as const,
      expectSearches: 0,
      expectMatch: /TARGET_REACH_UNREACHABLE:.*2\.12m.*default 3\.2m/,
      expectNoMatch: /SEARCH_HORIZON:/,
    },
    {
      label: "buried block with radius 4 reports TARGET_REACH_UNREACHABLE after budget stop instead of SEARCH_HORIZON",
      start: point(0.5, 74, 0.5),
      target: { x: 2, y: 70, z: 0 },
      radius: 4,
      solid: (_x: number, y: number) => y <= 73,
      ignoreSampleCells: false,
      editAuthorization: undefined,
      searchStatus: "BUDGET_EXHAUSTED" as const,
      expectStatus: "BUDGET_EXHAUSTED" as const,
      expectSearches: 1,
      expectMatch: /TARGET_REACH_UNREACHABLE:.*eye height is 1\.62m/,
      expectNoMatch: /SEARCH_HORIZON:/,
    },
    {
      label: "distant (>32m) reach-block radius 2 prepends TARGET_REACH_RADIUS on budget stop",
      start: point(0.5, 67, 0.5),
      target: { x: 80, y: 66, z: 0 },
      radius: 2,
      solid: (_x: number, y: number) => y <= 66,
      ignoreSampleCells: true,
      editAuthorization: undefined,
      searchStatus: "BUDGET_EXHAUSTED" as const,
      expectStatus: "BUDGET_EXHAUSTED" as const,
      expectSearches: 1,
      expectMatch: /TARGET_REACH_RADIUS:.*2\.12m.*default 3\.2m/,
      expectNoMatch: undefined,
    },
    {
      label: "reachable elevated wall block with radius 2 runs search and arrives",
      start: point(0.5, 64, 0.5),
      target: { x: 4, y: 65, z: 0 },
      radius: 2,
      solid: (x: number, y: number, z: number) => y <= 63 || (x === 4 && y === 65 && z === 0),
      ignoreSampleCells: false,
      editAuthorization: undefined,
      searchStatus: "FOUND" as const,
      expectStatus: "ARRIVED" as const,
      expectSearches: 1,
      expectMatch: /ARRIVED/,
      expectNoMatch: /TARGET_REACH_UNREACHABLE/,
    },
    {
      label: "unobserved reach-block sphere does not false-reject before search",
      start: point(0.5, 67, 0.5),
      target: { x: 10, y: 66, z: 0 },
      radius: 2,
      solid: (_x: number, y: number) => y <= 66,
      ignoreSampleCells: true,
      editAuthorization: undefined,
      searchStatus: "BUDGET_EXHAUSTED" as const,
      expectStatus: "BUDGET_EXHAUSTED" as const,
      expectSearches: 1,
      expectMatch: /TARGET_REACH_RADIUS:/,
      expectNoMatch: /TARGET_REACH_UNREACHABLE:/,
    },
    {
      label: "authorized digging bypasses reach-block unreachable precheck",
      start: point(0.5, 67, 0.5),
      target: { x: 10, y: 66, z: 0 },
      radius: 2,
      solid: (_x: number, y: number) => y <= 66,
      ignoreSampleCells: false,
      editAuthorization: { dig: true, maxEdits: 4 },
      searchStatus: "NO_PATH_IN_MEMORY" as const,
      expectStatus: "NO_PATH" as const,
      expectSearches: 1,
      expectMatch: /TARGET_REACH_UNREACHABLE:/,
      expectNoMatch: undefined,
    },
  ];
  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const body = createFakeBody({
        position: row.start,
        solid: row.solid,
        ignoreSampleCells: row.ignoreSampleCells,
      });
      let searches = 0;
      const navigation = await coordinator(t, body, (request) => {
        searches += 1;
        if (row.searchStatus === "FOUND") {
          const transitions = eastRoute(request.body.feet, row.target.x - 0.5, () => row.start.y);
          return resultFor(request, {
            status: "FOUND",
            transitions,
            points: [request.body.feet, ...transitions.map((step) => step.to)],
          });
        }
        return resultFor(request, {
          status: row.searchStatus,
          budget: row.searchStatus === "BUDGET_EXHAUSTED" ? "time" : null,
          reason: row.searchStatus === "BUDGET_EXHAUSTED"
            ? "search stopped within its original cancellation or work budget"
            : "no path",
        });
      });
      const result = await navigation.travelTo({
        delegationId: row.label,
        target: { kind: "reach-block", position: row.target },
        arrival: { kind: "reach-block", radius: row.radius },
        allowedModes: ["walk"],
        ...(row.editAuthorization === undefined ? {} : { editAuthorization: row.editAuthorization }),
        budget: { maxSearchRuns: 1 },
      });
      assert.equal(searches, row.expectSearches, result.summary);
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.match(result.summary, row.expectMatch, result.summary);
      if (row.expectNoMatch !== undefined) {
        assert.doesNotMatch(result.summary, row.expectNoMatch, result.summary);
      }
    });
  }
});

test("searchRouteCandidate avoids excessive cooperative yielding on multi-chunk corridors", async (t) => {
  const h = await createNavigationHarness();
  t.after(() => h.dispose());
  await h.observe(flatWorldObservations({
    minX: -1, maxX: 82, minZ: -1, maxZ: 1, floorY: 63, airTop: 67,
  }));
  const search = await h.memory.searchRouteCandidate({
    dim: NAVIGATION_DIM,
    body: NAVIGATION_BODY,
    target: point(80.5, 64),
    rules: h.rules,
    allowed: ["walk"],
    arrival: { kind: "exact" },
    budget: { maxPrepareSections: 96 },
    clock: () => NAVIGATION_NOW,
  });
  assert.equal(search.status, "FOUND", search.reason);
  assert.ok(
    search.stats.yieldCount <= 60,
    `expected bounded cooperative yields (<=60), got ${search.stats.yieldCount}`
  );
});

test("travel_to stops with route_oscillation when segments loop between two stances without net progress", async () => {
  const body = createFakeBody({ position: point(0.5, 64), solid: (_x, y) => y === 63 });
  let stepIndex = 0;
  const nav = createMinecraftNavigation({
    body,
    now: () => NAVIGATION_NOW,
    continuousElevation: true,
    spatial: {
      async searchRouteCandidate(request) {
        const from = request.body.feet;
        const to = point(stepIndex === 0 ? 4.5 : stepIndex % 2 === 1 ? 0.5 : 2.5, 64);
        const dx = Math.sign(to.x - from.x);
        const points = Array.from({ length: Math.abs(to.x - from.x) + 1 }, (_, i) =>
          point(from.x + i * dx, 64)
        );
        stepIndex += 1;
        const transitions: MinecraftRouteTransition[] = points.slice(1).map((to, i) =>
          ({ kind: "walk", from: points[i]!, to, cost: 1, hazards: [] })
        );
        return resultFor(request, {
          status: "NO_PATH_IN_MEMORY",
          prefix: {
            points,
            transitions,
            endpoint: to,
            distanceToTarget: Math.abs(40.5 - to.x),
            atTarget: false,
            atStart: false,
          },
          reason: `oscillation prefix #${stepIndex}`,
        });
      },
      async verifyRouteTransition({ kind, from, to }) {
        return {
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
        };
      },
      async probeRouteFrontier() {
        return { status: "NONE", frontier: null, evaluatedAt: NAVIGATION_NOW } as never;
      },
      recordMeasuredStance() {
        return { recorded: true, reason: null };
      },
      readDiagnostics() {
        return {
          initialized: true,
          lifecycle: "open",
          ready: true,
          adapterWorldIdentity: "trusted-world:alpha",
          sourceEpoch: 3,
          sectionsLoaded: 1,
          staleSections: 0,
        } as never;
      },
      async ingestSnapshot() {
        return { accepted: 0, rejected: 0, changedCells: 0, changedSections: 0 } as never;
      },
    },
  });

  const result = await nav.travelTo({
    delegationId: "oscillation-stop-test",
    target: { kind: "feet", position: point(40.5, 64) },
    arrival: { kind: "near", radius: 2 },
    allowedModes: ["walk"],
    budget: { maxSegments: 32, maxWallTimeMs: 30_000 },
  });
  assert.equal(result.status, "PARTIAL", result.summary);
  assert.equal(result.stopReason, "route_oscillation", result.summary);
  assert.equal(result.segments.length, 5, "expected one progressing segment and four stalled segments");
  assert.match(result.summary, /route oscillated without net progress .* 2 times over 4 stalled segments/, result.summary);
});

test("travel_to notes when a caller-supplied budget cap is below the default limit and template always uses default maxSearchRuns", async () => {
  const body = createFakeBody({ position: point(0.5, 64), solid: (_x, y) => y === 63 });
  const nav = createMinecraftNavigation({
    body,
    now: () => NAVIGATION_NOW,
    continuousElevation: true,
    spatial: {
      async searchRouteCandidate(request) {
        const from = request.body.feet;
        const mid = point(from.x + 1, 64);
        const to = point(from.x + 2, 64);
        const transitions: MinecraftRouteTransition[] = [
          { kind: "walk", from, to: mid, cost: 1, hazards: [] },
          { kind: "walk", from: mid, to, cost: 1, hazards: [] },
        ];
        return resultFor(request, {
          status: "NO_PATH_IN_MEMORY",
          prefix: {
            points: [from, mid, to],
            transitions,
            endpoint: to,
            distanceToTarget: Math.abs(40.5 - to.x),
            atTarget: false,
            atStart: false,
          },
          reason: "short search horizon",
        });
      },
      async verifyRouteTransition({ kind, from, to }) {
        return {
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
        };
      },
      async probeRouteFrontier() {
        return { status: "NONE", frontier: null, evaluatedAt: NAVIGATION_NOW } as never;
      },
      recordMeasuredStance() {
        return { recorded: true, reason: null };
      },
      readDiagnostics() {
        return {
          initialized: true,
          lifecycle: "open",
          ready: true,
          adapterWorldIdentity: "trusted-world:alpha",
          sourceEpoch: 3,
          sectionsLoaded: 1,
          staleSections: 0,
        } as never;
      },
      async ingestSnapshot() {
        return { accepted: 0, rejected: 0, changedCells: 0, changedSections: 0 } as never;
      },
    },
  });

  const result = await nav.travelTo({
    delegationId: "low-search-cap-test",
    target: { kind: "feet", position: point(40.5, 64) },
    arrival: { kind: "near", radius: 2 },
    allowedModes: ["walk"],
    budget: { maxSearchRuns: 2, maxWallTimeMs: 30_000 },
  });
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.stopReason, "maxSearchRuns", result.summary);
  assert.match(
    result.summary,
    /searchRuns=2\/2 \(custom cap below default 128; omit budget\.maxSearchRuns to use default\)/,
    result.summary
  );

  let forwardedBudget: Record<string, unknown> | undefined;
  const template = createCapabilityTemplates({
    navigation: () =>
      ({
        travelTo: async (request: { budget?: Record<string, unknown> }) => {
          forwardedBudget = request.budget;
          return result;
        },
      }) as never,
    environment: () => ({
      worldIdentity: "trusted-world:alpha",
      worldGeneration: "gen-1",
      dimension: "overworld",
      sourceEpoch: 3,
      environmentRevision: "rev-1",
      ownerId: "owner-1",
    }),
    now: () => NAVIGATION_NOW,
  }).find((entry) => entry.bindingKey === "minecraft-mineflayer/base/travel_to");
  assert.ok(template, "expected travel_to capability template");

  await template.invoke({
    operationId: "op-low-search-cap",
    inputs: {
      target: { kind: "feet", position: { x: 40, y: 64, z: 0 } },
      arrival: { kind: "near", radius: 2 },
      budget: { maxSearchRuns: 6, maxWallTimeMs: 90_000 },
    },
    reservedEffects: [],
  });
  assert.deepEqual(forwardedBudget, { maxWallTimeMs: 90_000 });
});

test("INC-075: route_oscillation ignores consecutive distinct cells inside one 2x2x2 bucket while catching true region revisits and same-cell stalls", async (t) => {
  const cases = [
    {
      name: "detour stepping horizontally through adjacent cells in one 2x2x2 bucket arrives",
      // Target at x=40.5; detour steps south across 5 stalled segments, with seg 4->5
      // stepping from (0.5,64,8.5) to (0.5,64,9.5) inside the same 2x2x2 bucket (0,32,4)
      // while remaining distance increases, then turns east and reaches x=40.5.
      legs: [
        { x: 0.5, y: 64, z: 2.5 },
        { x: 0.5, y: 64, z: 4.5 },
        { x: 0.5, y: 64, z: 6.5 },
        { x: 0.5, y: 64, z: 8.5 },
        { x: 0.5, y: 64, z: 9.5 }, // same 2x2x2 bucket as (0.5,64,8.5) (floor(8/2)===floor(9/2)===4)!
        { x: 40.5, y: 64, z: 9.5 },
        { x: 40.5, y: 64, z: 0.5 },
      ],
      expectedStatus: "ARRIVED",
      expectedStopReason: "arrived",
    },
    {
      name: "detour stepping up 1 block inside one 2x2x2 bucket arrives",
      legs: [
        { x: 0.5, y: 64, z: 2.5 },
        { x: 0.5, y: 64, z: 4.5 },
        { x: 0.5, y: 64, z: 6.5 },
        { x: 0.5, y: 64, z: 8.5 },
        { x: 1.5, y: 65, z: 8.5 }, // same 2x2x2 bucket (floor(64/2)===floor(65/2)===32)!
        { x: 40.5, y: 65, z: 8.5 },
        { x: 40.5, y: 64, z: 0.5 },
      ],
      expectedStatus: "ARRIVED",
      expectedStopReason: "arrived",
    },
    {
      name: "true A<->B revisit across distinct 2x2x2 buckets stops with route_oscillation",
      legs: [
        { x: 4.5, y: 64, z: 0.5 },
        { x: 0.5, y: 64, z: 0.5 },
        { x: 2.5, y: 64, z: 0.5 },
        { x: 0.5, y: 64, z: 0.5 },
        { x: 2.5, y: 64, z: 0.5 },
      ],
      expectedStatus: "PARTIAL",
      expectedStopReason: "route_oscillation",
    },
    {
      name: "true same-cell stall across 3 stalled segments stops with route_oscillation",
      // Moves to cell (0,64,6) across 3 stalled segments then jitters inside the exact same
      // 1x1x1 cell (0,64,6) twice more (3 trace entries in cell (0,64,6) -> cellRevisits >= 3).
      legs: [
        { x: 0.5, y: 64, z: 2.5 },
        { x: 0.5, y: 64, z: 4.5 },
        { x: 0.25, y: 64, z: 6.5 },
        { x: 0.75, y: 64, z: 6.5 },
        { x: 0.25, y: 64, z: 6.5 },
      ],
      expectedStatus: "PARTIAL",
      expectedStopReason: "route_oscillation",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async () => {
      const body = createFakeBody({
        position: point(0.5, 64),
        solid: (x, y, z) => y === 63 || (y === 64 && x >= 1 && z >= 8),
      });
      let stepIndex = 0;
      const nav = createMinecraftNavigation({
        body: {
          ...body,
          actions: {
            ...body.actions,
            moveStep: async (req) => {
              const res = await body.actions.moveStep(req);
              const leg = row.legs[stepIndex - 1];
              if (leg !== undefined) body.setPosition({ ...leg });
              return res;
            },
            walkWaypoints: async (req) => {
              const res = await body.actions.walkWaypoints(req);
              const leg = row.legs[stepIndex - 1];
              if (leg !== undefined) body.setPosition({ ...leg });
              return res;
            },
            pressKeys: async (req) => {
              const res = await body.actions.pressKeys(req);
              const leg = row.legs[stepIndex - 1];
              if (leg !== undefined) body.setPosition({ ...leg });
              return res;
            },
          },
        },
        now: () => NAVIGATION_NOW,
        continuousElevation: true,
        spatial: {
          async searchRouteCandidate(request) {
            const from = request.body.feet;
            const targetLeg = row.legs[Math.min(stepIndex, row.legs.length - 1)]!;
            stepIndex += 1;
            const sameCellStall =
              Math.floor(from.x) === Math.floor(targetLeg.x) &&
              Math.floor(from.y) === Math.floor(targetLeg.y) &&
              Math.floor(from.z) === Math.floor(targetLeg.z);
            const dx = sameCellStall ? 1 : Math.sign(targetLeg.x - from.x);
            const dz = sameCellStall ? 0 : Math.sign(targetLeg.z - from.z);
            const dy = targetLeg.y - from.y;
            const steps = sameCellStall
              ? 1
              : Math.max(Math.abs(targetLeg.x - from.x), Math.abs(targetLeg.z - from.z), 1);
            const points = Array.from({ length: steps + 1 }, (_, i) => ({
              x: from.x + (dx !== 0 ? i * dx : 0),
              y: i === 0 ? from.y : targetLeg.y,
              z: from.z + (dz !== 0 ? i * dz : 0),
            }));
            const transitions: MinecraftRouteTransition[] = points.slice(1).map((to, i) => ({
              kind: dy > 0 && i === 0 ? "step" : dy < 0 && i === 0 ? "drop" : "walk",
              from: points[i]!,
              to,
              cost: 1,
              hazards: [],
            }));
            const isFinal = stepIndex >= row.legs.length && row.expectedStatus === "ARRIVED";
            return resultFor(request, {
              status: isFinal ? "FOUND" : "NO_PATH_IN_MEMORY",
              ...(isFinal
                ? { points, transitions }
                : {
                    prefix: {
                      points,
                      transitions,
                      endpoint: points[points.length - 1]!,
                      distanceToTarget: Math.hypot(40.5 - targetLeg.x, 0.5 - targetLeg.z),
                      atTarget: false,
                      atStart: false,
                    },
                  }),
              reason: `inc-075 leg #${stepIndex}`,
            });
          },
          async verifyRouteTransition({ kind, from, to }) {
            return {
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
            };
          },
          async probeRouteFrontier() {
            return { status: "NONE", frontier: null, evaluatedAt: NAVIGATION_NOW } as never;
          },
          recordMeasuredStance() {
            return { recorded: true, reason: null };
          },
          readDiagnostics() {
            return {
              initialized: true,
              lifecycle: "open",
              ready: true,
              adapterWorldIdentity: "trusted-world:alpha",
              sourceEpoch: 3,
              sectionsLoaded: 1,
              staleSections: 0,
            } as never;
          },
          async ingestSnapshot() {
            return { accepted: 0, rejected: 0, changedCells: 0, changedSections: 0 } as never;
          },
        },
      });

      const result = await nav.travelTo({
        delegationId: `inc-075-${row.name}`,
        target: { kind: "feet", position: point(40.5, 64) },
        arrival: { kind: "near", radius: 2 },
        allowedModes: ["walk", "step", "drop"],
        budget: { maxSegments: 32, maxWallTimeMs: 30_000 },
      });
      assert.equal(result.status, row.expectedStatus, `[${row.name}] ${result.summary}`);
      assert.equal(result.stopReason, row.expectedStopReason, `[${row.name}] ${result.summary}`);
    });
  }
});
