import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";

const corridor = flatWorldObservations({
  minX: -1,
  maxX: 8,
  minZ: -1,
  maxZ: 1,
  floorY: 63,
  airTop: 67,
});
const target = { x: 7.5, y: 64, z: 0.5 };

test("travel distinguishes local same-level edge-budget walls from non-explanatory or horizon stops", async (t) => {
  const observations = [
    ...flatWorldObservations({
      minX: -4, maxX: 14, minZ: -4, maxZ: 4, floorY: 63, airTop: 71,
    }),
    blockStateObservation({ x: 6, y: 68, z: 0 }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 }),
  ];
  const edgeNote =
    "no route found within 24 search edges (target may be behind a barrier, cliff, or unobserved gap; try a closer intermediate waypoint)";
  const cases = [
    {
      name: "edge budget directly against a same-level wall",
      startX: 2.5, wallX: 3, targetX: 6, targetY: 64, progress: false, expectBlocked: true,
      budget: { maxSearchEdges: 24 }, reason: "maxSearchEdges", detail: "BLOCKED:",
    },
    {
      name: "edge budget beside the wall on a different level",
      startX: 2.5, wallX: 3, targetX: 6, targetY: 69, progress: false, expectBlocked: false,
      budget: { maxSearchEdges: 24 }, reason: "maxSearchEdges", detail: edgeNote,
    },
    {
      name: "edge budget after walking toward the wall on a different level",
      startX: 0.5, wallX: 3, targetX: 6, targetY: 69, progress: true, expectBlocked: false,
      budget: { maxSearchEdges: 24 }, reason: "maxSearchEdges", detail: edgeNote,
    },
    {
      name: "edge budget with a wall behind the search endpoint on the same level",
      startX: 0.5, wallX: -1, targetX: 12, targetY: 64, progress: true, expectBlocked: false,
      budget: { maxSearchEdges: 24 }, reason: "maxSearchEdges", detail: edgeNote,
    },
    {
      name: "node budget beside the wall on the same level",
      startX: 2.5, wallX: 3, targetX: 6, targetY: 64, progress: false, expectBlocked: false,
      budget: { maxSearchNodes: 1 }, reason: "maxSearchNodes",
      detail: "SEARCH_HORIZON: search exhausted maxSearchNodes before reaching target (corridor is not proven blocked; try a closer intermediate waypoint)",
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const wall = Array.from({ length: 9 }, (_, index) => index - 4).flatMap((z) =>
        [64, 65, 66].map((y) =>
          blockStateObservation({ x: row.wallX, y, z }, "stone", {}, { observedAt: NAVIGATION_NOW + 1 })
        )
      );
      await harness.observe([...observations, ...wall]);
      const body = createFakeBody({
        position: { x: row.startX, y: 64, z: 0.5 },
        solid: (x, y, z) =>
          y === 63 ||
          (x === row.wallX && y >= 64 && y <= 66 && Math.abs(z) <= 4) ||
          (x === 6 && y === 68 && z === 0),
      });
      const navigation = createMinecraftNavigation({
        body,
        spatial: harness.memory,
        now: () => NAVIGATION_NOW + 2,
      });
      const result = await navigation.travelTo({
        delegationId: "budget-horizon-near-wall",
        target: { kind: "cell", position: { x: row.targetX, y: row.targetY, z: 0 } },
        arrival: { kind: "exact" },
        budget: { ...row.budget, maxWallTimeMs: 5_000 },
      });
      assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
      assert.equal(result.stopReason, row.reason, result.summary);
      assert.equal(result.segments.length > 0, row.progress, result.summary);
      assert.ok(result.summary.includes(row.detail), result.summary);
      if (row.expectBlocked) {
        assert.match(result.summary, /BLOCKED: collision with stone at \(3, 64, 0\)/, result.summary);
        assert.match(result.summary, /editAuthorization/, result.summary);
        assert.doesNotMatch(result.summary, /no route found within/, result.summary);
      } else {
        assert.doesNotMatch(result.summary, /BLOCKED:|editAuthorization/, result.summary);
      }
      if (row.progress) {
        assert.match(result.summary, /closestReachable=/, result.summary);
      }
      if (row.reason === "maxSearchEdges") {
        assert.doesNotMatch(result.summary, /SEARCH_HORIZON:/, result.summary);
      }
    });
  }
});

test("corridor searches retain progressing prefixes at the search horizon", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  await harness.observe(corridor);
  await harness.memory.checkpoint();
  const cases = [
    { name: "current geometry at the time horizon", evidenceMode: "current", staleRestoredEvidence: false, budget: { maxSearchMs: 500 }, stop: "time", progress: true },
    { name: "current geometry with reads left for progress", evidenceMode: "current", staleRestoredEvidence: false, budget: { maxSurfaceReads: 100 }, stop: "reads", progress: true },
    { name: "current geometry with no progressing edge", evidenceMode: "current", staleRestoredEvidence: false, budget: { maxSurfaceReads: 2 }, stop: "reads", progress: false },
    { name: "remembered geometry at the time horizon", evidenceMode: "remembered", staleRestoredEvidence: false, budget: { maxSearchMs: 500 }, stop: "time", progress: true },
    { name: "remembered geometry with reads left for progress", evidenceMode: "remembered", staleRestoredEvidence: false, budget: { maxSurfaceReads: 100 }, stop: "reads", progress: true },
    { name: "stale remembered geometry at the time horizon", evidenceMode: "remembered", staleRestoredEvidence: true, budget: { maxSearchMs: 500 }, stop: "time", progress: false },
    { name: "stale remembered geometry at the read horizon", evidenceMode: "remembered", staleRestoredEvidence: true, budget: { maxSurfaceReads: 100 }, stop: "reads", progress: false },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const memory = createMinecraftSpatialMemory({
        ...harness.config,
        sessionId: "session-b",
        staleRestoredEvidence: row.staleRestoredEvidence,
      });
      t.after(() => memory.close());
      await memory.initialize();
      let clock = NAVIGATION_NOW;
      const result = await memory.searchRouteCandidate({
        dim: NAVIGATION_DIM,
        body: NAVIGATION_BODY,
        target,
        arrival: { kind: "exact" },
        rules: harness.rules,
        evidenceMode: row.evidenceMode,
        budget: row.budget,
        clock: () => (clock += row.stop === "time" ? 4 : 0),
      });
      assert.equal(result.status, "BUDGET_EXHAUSTED");
      assert.equal(result.budget, row.stop);
      assert.deepEqual(result.target, target);
      assert.equal(result.executable, false);
      assert.equal(result.needsRevalidation, true);
      assert.deepEqual(result.transitions, []);
      if (row.stop === "reads") {
        assert.equal(result.stats.surfaceReads, row.budget.maxSurfaceReads);
      }
      if (row.progress) {
        assert.ok(result.prefix && !result.prefix.atStart && !result.prefix.atTarget);
        assert.deepEqual(result.prefix.transitions[0]?.to, { x: 1.5, y: 64, z: 0.5 });
        assert.ok(result.prefix.distanceToTarget < 7);
      } else {
        assert.equal(result.prefix, null);
      }
    });
  }
});
