import assert from "node:assert/strict";
import test from "node:test";

import {
  MinecraftSpatialError,
  type MinecraftRouteSearchRequest,
} from "../src/spatial/index.ts";
import {
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";

test("route search rejects weights outside the finite range from 1 to 4", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());

  const request = {
    dim: NAVIGATION_DIM,
    target: NAVIGATION_BODY.feet,
    body: NAVIGATION_BODY,
    rules: harness.rules,
    clock: () => NAVIGATION_NOW,
  };
  for (const heuristicWeight of [0.5, 4.5, NaN, Infinity]) {
    await assert.rejects(
      harness.memory.searchRouteCandidate({ ...request, heuristicWeight }),
      new MinecraftSpatialError("invalid_request", "heuristicWeight must be a finite number between 1 and 4"),
      `heuristicWeight: ${heuristicWeight}`,
    );
  }
});

test("route search chooses the heuristic weight for a detour around a U-shaped wall", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());

  const wallX = 28;
  const wallHalfWidth = 8;
  await harness.observe(flatWorldObservations({
    minX: -4, maxX: 84, minZ: -16, maxZ: 16, floorY: 63, airTop: 66,
  }).map((observation) => {
    if (observation.subject.kind !== "block") return observation;
    const position = observation.subject.position;
    const { x, y, z } = position;
    const wallFace = x === wallX && Math.abs(z) <= wallHalfWidth;
    const wallArm = x >= 22 && x < wallX && Math.abs(z) === wallHalfWidth;
    return (wallFace || wallArm) && (y === 64 || y === 65)
      ? blockStateObservation(position, "stone")
      : observation;
  }));

  const request = {
    dim: NAVIGATION_DIM,
    target: { x: 80.5, y: 64, z: 0.5 },
    body: NAVIGATION_BODY,
    rules: harness.rules,
    allowed: ["walk"] as const,
    clock: () => NAVIGATION_NOW,
  };

  const search = async (overrides: Partial<MinecraftRouteSearchRequest> = {}) => {
    const searchRequest = { ...request, ...overrides };
    const result = await harness.memory.searchRouteCandidate(searchRequest);
    assert.equal(result.status, "FOUND", result.reason);
    assert.deepEqual(result.points.at(-1), searchRequest.target);
    assert.ok(result.points.some(({ x, z }) => x === wallX + 0.5 && Math.abs(z - 0.5) > wallHalfWidth));
    return result;
  };

  await t.test("unrestricted long-range search matches explicit weight 1.75 and expands fewer nodes", async (t) => {
    const automatic = await search();
    const weighted = await search({ heuristicWeight: 1.75 });
    const unweighted = await search({ heuristicWeight: 1 });

    assert.deepEqual(automatic.points, weighted.points);
    assert.equal(automatic.stats.nodesExpanded, weighted.stats.nodesExpanded);
    assert.ok(
      automatic.stats.nodesExpanded <= unweighted.stats.nodesExpanded * 0.75,
      `expected at least 25% fewer expanded nodes, got ${automatic.stats.nodesExpanded} vs ${unweighted.stats.nodesExpanded}`,
    );
    t.diagnostic(
      `Weight 1.75 expanded ${automatic.stats.nodesExpanded} nodes. Weight 1 expanded ${unweighted.stats.nodesExpanded}.`,
    );
  });

  await t.test("search at 48 blocks matches the optimal unweighted route", async () => {
    const target = { x: 48.5, y: 64, z: 0.5 };
    const automatic = await search({ target });
    const unweighted = await search({ target, heuristicWeight: 1 });

    assert.deepEqual(automatic.points, unweighted.points);
    assert.equal(automatic.cost, unweighted.cost);
    assert.equal(automatic.stats.nodesExpanded, unweighted.stats.nodesExpanded);
    // The shortest detour uses nine diagonals in each direction and 30 straight steps.
    assert.ok(Math.abs(automatic.cost - (30 + 18 * Math.SQRT2)) < 1e-9);
  });

  await t.test("long-range corridor search uses weight 1 by default and accepts an override", async () => {
    const corridor = {
      origin: NAVIGATION_BODY.feet,
      bearing: { x: 1, z: 0 },
      maxLateral: 12,
    };
    const automatic = await search({ corridor });
    const unweighted = await search({ corridor, heuristicWeight: 1 });
    const weighted = await search({ corridor, heuristicWeight: 4 });

    assert.deepEqual(automatic.points, unweighted.points);
    assert.equal(automatic.stats.nodesExpanded, unweighted.stats.nodesExpanded);
    assert.ok(
      weighted.stats.nodesExpanded < automatic.stats.nodesExpanded,
      `expected fewer expanded nodes with explicit corridor weight, got ${weighted.stats.nodesExpanded} vs ${automatic.stats.nodesExpanded}`,
    );
  });
});
