import assert from "node:assert/strict";
import test from "node:test";

import { resolveConnectedShaftWaypoints, type MinecraftFootprintFact } from "../src/spatial/footprints.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import { NAVIGATION_NOW, createNavigationHarness } from "./fixtures/navigation-fixtures.ts";

function visitedAt(x: number, y: number, z: number, t = 1): MinecraftFootprintFact {
  return {
    dimension: "overworld",
    position: { x, y, z },
    visitedAt: t,
    stale: false,
    fromPriorSession: false,
  };
}

function buildLinearShaft(): MinecraftFootprintFact[] {
  // Continuous staircase from surface (0, 64, 0) down to (42, 22, 0): 1 step east per 1 block down.
  const entries: MinecraftFootprintFact[] = [];
  for (let i = 0; i <= 42; i += 1) {
    entries.push(visitedAt(i, 64 - i, 0, i + 1));
  }
  return entries;
}

test("resolveConnectedShaftWaypoints reconnects nearby shafts when deep endpoint is offset or locally blocked", async (t) => {
  const shaft = buildLinearShaft();

  const cases = [
    {
      name: "descending to observed target 7 blocks below deepest visited tunnel resolves shaft + deep relay",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 42, y: 15, z: 1 },
      blockedCells: new Set<string>(),
      expectNonEmpty: true,
      expectDescending: true,
      expectNearDeep: { x: 42.5, y: 22, z: 0.5 },
    },
    {
      name: "ascending when immediate start cell is blocked by fallen gravel reconnects via adjacent open shaft bucket",
      from: { x: 42.5, y: 22, z: 0.5 },
      to: { x: 0, y: 64, z: 0 },
      blockedCells: new Set(["42,22,0"]),
      expectNonEmpty: true,
      expectDescending: false,
      expectNearDeep: null,
    },
    {
      name: "negative: target > 24m horizontally from any visited shaft returns empty",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 80, y: 18, z: 0 },
      blockedCells: new Set<string>(),
      expectNonEmpty: false,
      expectDescending: true,
      expectNearDeep: null,
    },
    {
      name: "negative: target > 12m vertically below deepest visited tunnel returns empty",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 42, y: 5, z: 0 },
      blockedCells: new Set<string>(),
      expectNonEmpty: false,
      expectDescending: true,
      expectNearDeep: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, () => {
      const readBlocks = (positions: readonly { x: number; y: number; z: number }[]) => ({
        facts: positions.map((p) => {
          const key = `${p.x},${p.y},${p.z}`;
          if (row.blockedCells.has(key)) {
            return { position: p, status: "observed" as const, block: "gravel" };
          }
          const floorY = 64 - p.x;
          const isFloor = p.z === 0 && p.x >= 0 && p.x <= 42 && p.y === floorY - 1;
          return { position: p, status: "observed" as const, block: isFloor ? "stone" : "air" };
        }),
      });
      const waypoints = resolveConnectedShaftWaypoints(shaft, {
        dimension: "overworld",
        from: row.from,
        to: row.to,
        maxVerticalStep: 14,
        ...(row.expectDescending ? { collarDescentStep: 6 } : {}),
        readBlocks,
      });
      if (!row.expectNonEmpty) {
        assert.equal(waypoints.length, 0, JSON.stringify(waypoints));
        return;
      }
      assert.ok(waypoints.length >= 2, `expected multi-stage shaft waypoints, got ${JSON.stringify(waypoints)}`);
      for (let i = 1; i < waypoints.length; i += 1) {
        if (row.expectDescending) {
          assert.ok(waypoints[i]!.y <= waypoints[i - 1]!.y, JSON.stringify(waypoints));
        } else {
          assert.ok(waypoints[i]!.y >= waypoints[i - 1]!.y, JSON.stringify(waypoints));
        }
      }
      if (row.expectNearDeep !== null) {
        const last = waypoints.at(-1)!;
        const dist = Math.hypot(
          last.x - row.expectNearDeep.x,
          last.y - row.expectNearDeep.y,
          last.z - row.expectNearDeep.z
        );
        assert.ok(dist <= 3, `expected final relay near ${JSON.stringify(row.expectNearDeep)}, got ${JSON.stringify(last)}`);
      }
    });
  }

  await t.test("negative: refuses cross-wall fallback shaft seeds separated by observed solid stone", () => {
    const readWithWall = (positions: readonly { x: number; y: number; z: number }[]) => ({
      facts: positions.map((p) => {
        // Solid 3-block rock wall along z=2..4 separating the z=0 shaft from a parallel z=5 cave.
        if (p.z >= 2 && p.z <= 4) {
          return { position: p, status: "observed" as const, block: "stone" };
        }
        const floorY = 64 - p.x;
        const isFloor = p.z === 0 && p.x >= 0 && p.x <= 42 && p.y === floorY - 1;
        return { position: p, status: "observed" as const, block: isFloor ? "stone" : "air" };
      }),
    });
    // Ascending from parallel cave behind solid stone wall at z=5 must not pull the z=0 shaft.
    const ascendBlocked = resolveConnectedShaftWaypoints(shaft, {
      dimension: "overworld",
      from: { x: 42.5, y: 22, z: 5.5 },
      to: { x: 0, y: 64, z: 0 },
      maxVerticalStep: 14,
      readBlocks: readWithWall,
    });
    assert.deepEqual(ascendBlocked, []);

    // Descending toward a target behind the same solid wall must not pull the z=0 shaft either.
    const descendBlocked = resolveConnectedShaftWaypoints(shaft, {
      dimension: "overworld",
      from: { x: 0.5, y: 64, z: 0.5 },
      to: { x: 42, y: 22, z: 5 },
      maxVerticalStep: 14,
      collarDescentStep: 6,
      readBlocks: readWithWall,
    });
    assert.deepEqual(descendBlocked, []);

    // Ascending from an open cavity >8m horizontally from the shaft also refuses distant fallback seeds.
    const readOpen = (positions: readonly { x: number; y: number; z: number }[]) => ({
      facts: positions.map((p) => {
        const floorY = 64 - p.x;
        const isFloor = p.z === 0 && p.x >= 0 && p.x <= 42 && p.y === floorY - 1;
        return { position: p, status: "observed" as const, block: isFloor ? "stone" : "air" };
      }),
    });
    const ascendTooFar = resolveConnectedShaftWaypoints(shaft, {
      dimension: "overworld",
      from: { x: 42.5, y: 22, z: 12.5 },
      to: { x: 0, y: 64, z: 0 },
      maxVerticalStep: 14,
      readBlocks: readOpen,
    });
    assert.deepEqual(ascendTooFar, []);
  });
});

test("travel_to reports route edit hints and the nearest observed shaft relay on the current level", async (t) => {
  const cases = [
    {
      name: "local same-level stone wall keeps editAuthorization hint",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 8, y: 64, z: 0 },
      block: "stone",
      shaftWaypoints: [] as readonly { x: number; y: number; z: number }[],
      expectDigHint: true,
      expectProtected: false,
      expectShaftRelay: null,
    },
    {
      name: "distant corridor gravel blocker suppresses dig hint and preserves full BLOCKED detail",
      start: { x: 66.5, y: 16, z: -214.5 },
      target: { x: 66, y: 16, z: -250 },
      block: "gravel",
      shaftWaypoints: [] as readonly { x: number; y: number; z: number }[],
      expectDigHint: false,
      expectProtected: false,
      expectShaftRelay: null,
    },
    {
      name: "underground failure prefers the nearest relay within eight vertical blocks",
      start: { x: 66.5, y: 23, z: -241.5 },
      target: { x: 64, y: 66, z: -214 },
      block: "gravel",
      shaftWaypoints: [
        { x: 89.5, y: 23, z: -241.5 }, { x: 66.5, y: 31, z: -240.5 }, { x: 68.5, y: 56, z: -240.5 },
      ],
      expectDigHint: false,
      expectProtected: false,
      expectShaftRelay: "nearbyShaftRelay=(66,31,-241)",
    },
    {
      name: "underground failure keeps the route relay when none are within eight vertical blocks",
      start: { x: 66.5, y: 23, z: -241.5 },
      target: { x: 64, y: 66, z: -214 },
      block: "gravel",
      shaftWaypoints: [{ x: 70.5, y: 32, z: -241.5 }, { x: 68.5, y: 56, z: -240.5 }],
      expectDigHint: false,
      expectProtected: false,
      expectShaftRelay: "nearbyShaftRelay=(68,56,-241)",
    },
    {
      name: "multi-level underground failure reports the relay near the player's elevation",
      start: { x: 66.5, y: 16, z: -214.5 },
      target: { x: 64, y: 62, z: -214 },
      block: "gravel",
      blockTargetHeadroom: false,
      shaftWaypoints: [{ x: 66.5, y: 22, z: -208.5 }, { x: 58.5, y: 36, z: -214.5 }],
      expectDigHint: false,
      expectProtected: false,
      expectShaftRelay: "nearbyShaftRelay=(66,22,-209)",
    },
    {
      name: "short horizontal but steep vertical (|dy|=9 > 6, < 12) suppresses dig hint and omits nearbyShaftRelay",
      start: { x: 66.5, y: 16, z: -214.5 },
      target: { x: 66, y: 25, z: -210 },
      block: "stone",
      blockTargetHeadroom: false,
      shaftWaypoints: [{ x: 66.5, y: 22, z: -208.5 }],
      expectDigHint: false,
      expectProtected: false,
      expectShaftRelay: null,
    },
    {
      name: "long-distance TARGET_HEADROOM_BLOCKED omits the edit authorization hint",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 25, y: 64, z: 0 },
      block: "stone",
      blockTargetHeadroom: true,
      shaftWaypoints: [] as readonly { x: number; y: number; z: number }[],
      expectDigHint: false,
      expectProtected: false,
      expectShaftRelay: null,
    },
    {
      name: "protected crafting_table at long distance still reports protected hint and no dig hint",
      start: { x: 67.5, y: 24, z: -230.5 },
      target: { x: 63, y: 15, z: -253 },
      block: "crafting_table",
      blockTargetHeadroom: false,
      shaftWaypoints: [] as readonly { x: number; y: number; z: number }[],
      expectDigHint: false,
      expectProtected: true,
      expectShaftRelay: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const body = createFakeBody({
        position: { ...row.start },
        solid: (x, y, z) =>
          y < Math.min(row.start.y, row.target.y) ||
          (Math.abs(x - row.target.x) <= 2 && Math.abs(z - row.target.z) <= 2 && y === row.target.y - 1) ||
          ("blockTargetHeadroom" in row && row.blockTargetHeadroom === true &&
            x === row.target.x && y === row.target.y + 1 && z === row.target.z),
      });
      const navigation = createMinecraftNavigation({
        body,
        spatial: {
          ...harness.memory,
          resolveShaftWaypoints: () => row.shaftWaypoints,
          async searchRouteCandidate(request) {
            const base = await harness.memory.searchRouteCandidate(request);
            return {
              ...base,
              status: "NO_PATH_IN_MEMORY",
              reason: `collision with ${row.block} at (${Math.floor(row.start.x)}, ${Math.floor(row.start.y)}, ${Math.floor(row.start.z) - 1})`,
              points: [request.body.feet],
              transitions: [],
              boundaries: [
                {
                  from: request.body.feet,
                  to: { x: request.body.feet.x, y: request.body.feet.y, z: request.body.feet.z - 1 },
                  status: "BLOCKED",
                  reason: `collision with ${row.block} at (${Math.floor(row.start.x)}, ${Math.floor(row.start.y)}, ${Math.floor(row.start.z) - 1})`,
                },
              ],
              prefix: null,
            };
          },
        },
        now: () => NAVIGATION_NOW + 1,
      });

      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: { ...row.target } },
        arrival: "blockTargetHeadroom" in row && row.blockTargetHeadroom === true
          ? { kind: "exact" }
          : { kind: "near", radius: 2 },
      });

      assert.equal(result.status, "NO_PATH", result.summary);
      assert.equal(result.summary.includes("editAuthorization not supplied"), row.expectDigHint, result.summary);
      assert.match(result.summary, new RegExp(`BLOCKED: collision with ${row.block}|TARGET_HEADROOM_BLOCKED`), result.summary);
      if (row.expectProtected) {
        assert.match(result.summary, /is a protected structure\/utility block/, result.summary);
      }
      if (row.expectShaftRelay !== null) {
        assert.ok(result.summary.includes(row.expectShaftRelay), result.summary);
      } else {
        assert.equal(result.summary.includes("nearbyShaftRelay="), false, result.summary);
      }
    });
  }
});

test("multi-level search budget, shaft waypoint threshold (>=12), and allowFrontier zero-segment BUDGET_EXHAUSTED truth", async (t) => {
  const cases = [
    {
      name: "dy=-18 triggers resolveShaftWaypoints (>=12) and uses 3500ms vertical perSearchMs",
      start: { x: 55.5, y: 57, z: -237.5 },
      target: { x: 43, y: 39, z: -245 },
      allowFrontier: true,
      firstSearchPrefix: false,
      expectShaftQueried: true,
      expectMaxSearchMs: 3500,
      expectStatus: "BUDGET_EXHAUSTED",
      expectStopReason: "search_budget",
    },
    {
      name: "dy=-18 with allowFrontier=true and >=1 executed segment before BUDGET_EXHAUSTED still completes as frontier_arrived",
      start: { x: 55.5, y: 57, z: -237.5 },
      target: { x: 43, y: 39, z: -245 },
      allowFrontier: true,
      firstSearchPrefix: true,
      expectShaftQueried: true,
      expectMaxSearchMs: 3500,
      expectStatus: "ARRIVED",
      expectStopReason: "frontier_arrived",
    },
    {
      name: "flat short travel (dy=0, dist=10) keeps 1500ms perSearchMs and skips resolveShaftWaypoints",
      start: { x: 0.5, y: 64, z: 0.5 },
      target: { x: 10, y: 64, z: 0 },
      allowFrontier: true,
      firstSearchPrefix: false,
      expectShaftQueried: false,
      expectMaxSearchMs: 1500,
      expectStatus: "BUDGET_EXHAUSTED",
      expectStopReason: "search_budget",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      let shaftQueried = false;
      let observedSearchMs: number | undefined;
      let searchCount = 0;
      const body = createFakeBody({
        position: { ...row.start },
        solid: (_x, y) => y < Math.min(row.start.y, row.target.y) || y === row.start.y - 1,
      });
      const navigation = createMinecraftNavigation({
        body,
        spatial: {
          ...harness.memory,
          resolveShaftWaypoints: () => {
            shaftQueried = true;
            return [];
          },
          async searchRouteCandidate(request) {
            searchCount += 1;
            observedSearchMs ??= request.budget?.maxSearchMs;
            const from = request.body.feet;
            const base = await harness.memory.searchRouteCandidate(request);
            if (row.firstSearchPrefix && searchCount === 1) {
              const stepTo = { x: from.x - 1, y: from.y, z: from.z };
              return {
                ...base,
                status: "BUDGET_EXHAUSTED",
                budget: "time",
                reason: "search stopped within its original cancellation or work budget",
                points: [from],
                transitions: [],
                boundaries: [],
                prefix: {
                  points: [from, stepTo],
                  transitions: [{ kind: "walk", from, to: stepTo, cost: 1, hazards: [] }],
                  endpoint: stepTo,
                  distanceToTarget: Math.hypot(stepTo.x - row.target.x, stepTo.y - row.target.y, stepTo.z - row.target.z),
                  atTarget: false,
                  atStart: false,
                },
              };
            }
            return {
              ...base,
              status: "BUDGET_EXHAUSTED",
              budget: "time",
              reason: "search stopped within its original cancellation or work budget",
              points: [from],
              transitions: [],
              boundaries: [],
              prefix: null,
            };
          },
          async verifyRouteTransition() {
            return {
              status: "OPEN" as const,
              reasons: [],
              checkedAt: NAVIGATION_NOW + 1,
              evidenceMode: "current" as const,
            };
          },
        },
        now: () => NAVIGATION_NOW + 1,
      });

      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: { ...row.target } },
        arrival: { kind: "near", radius: 2, allowFrontier: row.allowFrontier },
      });

      assert.equal(shaftQueried, row.expectShaftQueried, result.summary);
      assert.equal(observedSearchMs, row.expectMaxSearchMs, result.summary);
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.equal(result.stopReason, row.expectStopReason, result.summary);
    });
  }
});
