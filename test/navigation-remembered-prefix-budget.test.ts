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
import { snapshotOf } from "./fixtures/spatial-fixtures.ts";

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

test("searchRouteCandidate retains time-budget prefix across no-op refreshes and prepare retries while invalidating on real read-section mutations", async (t) => {
  const longCorridor = flatWorldObservations({
    minX: -1,
    maxX: 24,
    minZ: -1,
    maxZ: 1,
    floorY: 63,
    airTop: 67,
  });
  const farTarget = { x: 23.5, y: 64, z: 0.5 };

  const mutationCases = [
    {
      name: "same-state refresh (kind='refreshed') during time-budgeted search preserves tracked prefix",
      mutatePos: { x: 2, y: 63, z: 0 },
      mutateBlock: "stone",
      expectedStatus: "BUDGET_EXHAUSTED" as const,
      expectedBudget: "time" as const,
      expectPrefix: true,
    },
    {
      name: "real mutation on an unread distant section preserves tracked prefix",
      mutatePos: { x: 200, y: 64, z: 200 },
      mutateBlock: "cobblestone",
      expectedStatus: "BUDGET_EXHAUSTED" as const,
      expectedBudget: "time" as const,
      expectPrefix: true,
    },
    {
      name: "negative: real mutation (changed) on a read section invalidates search and drops prefix",
      mutatePos: { x: 2, y: 64, z: 0 },
      mutateBlock: "stone",
      expectedStatus: "INVALIDATED" as const,
      expectedBudget: null,
      expectPrefix: false,
    },
  ] as const;

  for (const row of mutationCases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      await harness.observe([
        ...longCorridor,
        blockStateObservation({ x: 200, y: 64, z: 200 }, "air", {}, { observedAt: NAVIGATION_NOW }),
      ]);
      let clock = NAVIGATION_NOW + 100;
      let ticks = 0;
      let injected = false;
      let mutationDone = false;
      let pendingMutation: Promise<unknown> | null = null;
      const result = await harness.memory.searchRouteCandidate({
        dim: NAVIGATION_DIM,
        body: NAVIGATION_BODY,
        target: farTarget,
        arrival: { kind: "exact" },
        rules: harness.rules,
        budget: { maxSearchMs: 120 },
        clock: () => {
          ticks += 1;
          if (!injected && ticks === 12) {
            injected = true;
            pendingMutation = harness
              .observe([
                blockStateObservation(row.mutatePos, row.mutateBlock, {}, { observedAt: NAVIGATION_NOW + 200 }),
              ])
              .then(() => {
                mutationDone = true;
              });
          }
          // Hold the simulated clock below deadline while the injected write
          // completes on the next event-loop yield, then expire time budget.
          if (injected && !mutationDone) return clock;
          return (clock += mutationDone ? 25 : 4);
        },
      });
      await pendingMutation;
      assert.equal(result.status, row.expectedStatus, result.reason);
      assert.equal(result.budget, row.expectedBudget, result.reason);
      if (row.expectPrefix) {
        assert.ok(result.prefix !== null, "expected tracked prefix to survive non-invalidating update");
        assert.equal(result.prefix.atStart, false);
        assert.ok(result.prefix.transitions.length > 0);
        assert.ok(result.prefix.distanceToTarget < 23);
      } else {
        assert.equal(result.prefix, null);
      }
    });
  }

  for (const retryCase of [
    {
      name: "prepare() retry exhausting deadline immediately preserves stronger valid prefix from earlier iteration",
      mutateMidRetry: false,
    },
    {
      name: "negative: real mutation on earlier-iteration prefix section during prepare() retry drops preserved prefix",
      mutateMidRetry: true,
    },
  ] as const) {
    await t.test(retryCase.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const extendedCorridor = flatWorldObservations({
        minX: -1,
        maxX: 36,
        minZ: -1,
        maxZ: 1,
        floorY: 63,
        airTop: 67,
      });
      await harness.observe(extendedCorridor);
      await harness.memory.checkpoint();

      const cold = createMinecraftSpatialMemory({
        ...harness.config,
        sessionId: retryCase.mutateMidRetry ? "session-retry-prefix-invalidated" : "session-retry-prefix",
        staleRestoredEvidence: false,
      });
      await cold.initialize();
      try {
        // Pre-warm chunks cx=0 and cx=1 so run 1 traverses x=0..31 and requests cx=2.
        await cold.prepareRouteSections([
          { dim: NAVIGATION_DIM, cx: 0, cz: 0, sy: 3 },
          { dim: NAVIGATION_DIM, cx: 0, cz: 0, sy: 4 },
          { dim: NAVIGATION_DIM, cx: 1, cz: 0, sy: 3 },
          { dim: NAVIGATION_DIM, cx: 1, cz: 0, sy: 4 },
        ]);

        let nowMs = NAVIGATION_NOW + 1_000;
        const deadlineMs = nowMs + 500;
        const initialResident = cold.readSummary(NAVIGATION_DIM).residentSections;
        let sawNextSectionLoaded = false;
        let mutationApplied = !retryCase.mutateMidRetry;
        let pendingMidMutation: Promise<unknown> | null = null;
        let postLoadTicks = 0;

        const result = await cold.searchRouteCandidate({
          dim: NAVIGATION_DIM,
          body: NAVIGATION_BODY,
          target: { x: 35.5, y: 64, z: 0.5 },
          arrival: { kind: "exact" },
          rules: harness.rules,
          budget: {
            maxSearchMs: 500,
            deadlineMs,
            // Prevent upfront straight-line prefetch so the while(prepare) retry loop runs.
            maxPrepareSections: 16,
          },
          clock: () => {
            // Once prepare() loads cx=2 between run 1 and run 2, optionally mutate cx=1
            // (traversed in run 1, unread by early run 2) before expiring run 2.
            if (!sawNextSectionLoaded && cold.readSummary(NAVIGATION_DIM).residentSections > initialResident) {
              sawNextSectionLoaded = true;
              if (retryCase.mutateMidRetry) {
                pendingMidMutation = cold
                  .ingestSnapshot(
                    snapshotOf(
                      [blockStateObservation({ x: 20, y: 64, z: 0 }, "stone", {}, { observedAt: NAVIGATION_NOW + 1_500 })],
                      { capturedAt: NAVIGATION_NOW + 1_500 }
                    )
                  )
                  .then((ingested) => {
                    assert.ok(ingested.ok, "expected mid-retry mutation snapshot to be accepted");
                    mutationApplied = true;
                  });
                return nowMs;
              }
              nowMs = deadlineMs - 1;
              return nowMs;
            }
            if (sawNextSectionLoaded) {
              if (!mutationApplied) {
                // Keep yielding briefly in cx=0 until the async cx=1 mutation commits.
                postLoadTicks += 1;
                if (postLoadTicks >= 2) nowMs += 1;
                return nowMs;
              }
              if (nowMs < deadlineMs - 1) {
                nowMs = deadlineMs - 1;
                return nowMs;
              }
              nowMs += 1;
            }
            return nowMs;
          },
        });
        await pendingMidMutation;
        assert.equal(result.status, "BUDGET_EXHAUSTED", result.reason);
        assert.equal(result.budget, "time", result.reason);
        assert.ok(result.searches >= 2, `expected at least 2 searches, got ${result.searches}`);
        if (!retryCase.mutateMidRetry) {
          assert.ok(result.prefix !== null, "expected earlier iteration prefix to be preserved");
          assert.equal(result.prefix.atStart, false);
          assert.ok(result.prefix.transitions.length > 0);
          assert.ok(result.prefix.endpoint.x >= 20, `expected endpoint.x >= 20, got ${result.prefix.endpoint.x}`);
        } else {
          assert.ok(mutationApplied, "expected mid-retry mutation to complete before search ended");
          assert.ok(
            result.prefix === null || result.prefix.endpoint.x < 20,
            `mutated run-1 prefix crossing x=20 must not be replayed (got endpoint.x=${result.prefix?.endpoint.x})`
          );
        }
      } finally {
        await cold.close();
      }
    });
  }
});
