import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_NAVIGATION_LIMITS } from "../src/navigation/budget.ts";
import { attemptAuthorizedLocalEdit, normalizeNavigationEditAuthorization } from "../src/navigation/edit-assist.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { block, createActionAdapter, createActionTransport, methods, startActionAdapter } from "./fixtures/action-owner.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
  createNavigationHarness,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";

test("a reopened voxel staircase remains searchable across layers, including remembered queries under strict session gating", async () => {
  const harness = await createNavigationHarness();
  try {
    const start = { x: 0.5, y: 63, z: 0.5 };
    const bottom = { x: 112.5, y: 7, z: 0.5 };
    const floorHeight = (x: number) => 62 - Math.floor(x / 2);
    await harness.observe(Array.from({ length: 113 }, (_, x) => flatWorldObservations({
      minX: x, maxX: x, minZ: 0, maxZ: 0, floorY: floorHeight(x), airTop: floorHeight(x) + 3,
    })).flat());
    await harness.memory.checkpoint();
    await harness.memory.close();

    for (const strict of [false, true]) {
      const memory = createMinecraftSpatialMemory({
        ...harness.config,
        ...(strict ? { staleRestoredEvidence: true } : {}),
      });
      await memory.initialize();
      try {
        const request = {
          dim: NAVIGATION_DIM,
          body: { ...NAVIGATION_BODY, feet: start },
          rules: harness.rules,
          target: bottom,
          allowed: ["walk", "step", "drop"] as const,
          clock: () => NAVIGATION_NOW,
        };
        const current = await memory.searchRouteCandidate(request);
        assert.equal(current.status, strict ? "INSUFFICIENT_EVIDENCE" : "FOUND", current.reason);
        const remembered = await memory.searchRouteCandidate({ ...request, evidenceMode: "remembered" });
        assert.equal(remembered.status, "FOUND", remembered.reason);
        assert.equal(remembered.assurance, "historical_geometry");
        assert.equal(remembered.executable, false);
        assert.equal(remembered.transitions.length, 112);
        assert.deepEqual(remembered.points.at(-1), request.target);
        if (!strict) {
          const body = createFakeBody({ position: start, solid: (x, y, z) => z === 0 && y <= floorHeight(x) });
          const navigation = createMinecraftNavigation({ body, spatial: memory, now: () => NAVIGATION_NOW, continuousElevation: true });
          for (const target of [bottom, start]) {
            const travel = await navigation.travelTo({
              delegationId: `stairs-to-${target.y}`, target: { kind: "feet", position: target },
              allowedModes: ["walk", "step", "drop"],
            });
            assert.equal(travel.status, "ARRIVED", travel.summary);
            assert.deepEqual(travel.lastPosition, target);
            assert.ok(travel.segments.length > 0);
            assert.ok(travel.actions.every(action => action.actionType !== "mine_cell" && action.actionType !== "place_cell"));
          }
        }
      } finally {
        await memory.close();
      }
    }
  } finally {
    await harness.dispose();
  }
});

test("a route across a wide upper floor and back through a lower tunnel fits the distinct-cell budget", async () => {
  const harness = await createNavigationHarness();
  try {
    const width = 80;
    await harness.observe(flatWorldObservations({
      minX: 0, maxX: width, minZ: -32, maxZ: 32, floorY: 63, airTop: 66,
    }));
    await harness.observe(Array.from({ length: 8 }, (_, i) => flatWorldObservations({
      minX: width + i + 1, maxX: width + i + 1, minZ: 0, maxZ: 0, floorY: 62 - i, airTop: 66 - i,
    })).flat());
    await harness.observe(flatWorldObservations({
      minX: 0, maxX: width + 8, minZ: 1, maxZ: 1, floorY: 55, airTop: 58,
    }));
    const target = { x: 0.5, y: 56, z: 1.5 };
    const result = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM, body: NAVIGATION_BODY, rules: harness.rules, target,
      allowed: ["walk", "step", "drop"],
      budget: {
        maxNodes: DEFAULT_NAVIGATION_LIMITS.maxSearchNodes, maxEdges: DEFAULT_NAVIGATION_LIMITS.maxSearchEdges,
        maxSurfaceReads: 65_536,
        maxSections: 256, maxPrepareSections: 96,
      },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(result.status, "FOUND", result.reason);
    assert.deepEqual(result.points.at(-1), target);
    assert.ok(result.stats.sectionsRead > 48);
    assert.ok(result.stats.surfaceReads <= 65_536);
  } finally {
    await harness.dispose();
  }
});

test("voxel search prefers a reversible staircase and retains an authorized drop when it is the only route", async () => {
  for (const hasStairs of [true, false]) {
    const harness = await createNavigationHarness();
    try {
      const columns: [number, number, number][] = [[0, 0, 63], [1, 0, 60]];
      if (hasStairs) columns.push([0, 1, 62], [1, 1, 61]);
      for (const [x, z, floorY] of columns) {
        await harness.observe(flatWorldObservations({
          minX: x, maxX: x, minZ: z, maxZ: z, floorY, airTop: 66,
        }));
      }
      const route = await harness.memory.searchRouteCandidate({
        dim: NAVIGATION_DIM,
        body: NAVIGATION_BODY,
        target: { x: 1.5, y: 61, z: 0.5 },
        rules: harness.rules,
        allowed: ["walk", "step", "drop"],
        clock: () => NAVIGATION_NOW,
      });
      assert.equal(route.status, "FOUND", route.reason);
      assert.deepEqual(route.transitions.map(step => step.to.y), hasStairs ? [63, 62, 61] : [61]);
    } finally {
      await harness.dispose();
    }
  }
});

test("an exact floor material bridges one air cell only with passable headroom and a visible support face", async (t) => {
  const feet = { x: 0.5, y: 64, z: 0.5 };
  const auth = normalizeNavigationEditAuthorization({
    place: true, placeItem: "cobblestone", bridgeItems: ["dirt", "cobblestone"], maxEdits: 1,
  });
  assert.ok(auth !== null && typeof auth === "object", String(auth));
  for (const row of [
    { name: "level floor", dy: 0, floor: "air", head: "air", face: true, item: true, placed: true },
    { name: "replaceable grass floor", dy: 0, floor: "short_grass", head: "air", face: true, item: true, placed: true },
    { name: "upward step through a torch", dy: 1, floor: "air", head: "torch", face: true, item: true, placed: true },
    { name: "downward step", dy: -1, floor: "air", head: "air", face: true, item: true, placed: true },
    { name: "standing face exposed from the ledge", dy: 0, floor: "air", head: "air", face: false, item: true, placed: true },
    { name: "standing face stays hidden when movement is blocked", dy: 0, floor: "air", head: "air", face: false, item: true, placed: false, immobile: true },
    { name: "fluid floor", dy: 0, floor: "water", head: "air", face: true, item: true, placed: false },
    { name: "solid headroom", dy: 0, floor: "air", head: "stone", face: true, item: true, placed: false },
    { name: "different material in inventory", dy: 0, floor: "air", head: "air", face: true, item: false, placed: false },
  ]) {
    await t.test(row.name, async (t) => {
      const ty = 64 + row.dy;
      const floor = { x: 1, y: ty - 1, z: 0 };
      const air = { boundingBox: "empty" as const, diggable: false };
      const transport = createActionTransport({
        position: feet,
        blocks: [
          block("stone", { x: 0, y: 63, z: 0 }),
          block("air", { x: 0, y: 66, z: 0 }, air),
          ...(row.dy === -1 ? [block("air", { x: 1, y: 65, z: 0 }, air)] : []),
          block(row.floor, floor, air),
          block("air", { x: 1, y: ty, z: 0 }, air),
          block(row.head, { x: 1, y: ty + 1, z: 0 }, row.head === "stone" ? {} : air),
          ...(row.face ? [block("stone", { x: 2, y: ty - 1, z: 0 })] : []),
        ],
        items: [{ name: "dirt", count: 8, slot: 36 }, ...(row.item ? [{ name: "cobblestone", count: 2, slot: 37 }] : [])],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.autoMove = !row.immobile;
      const outcome = await attemptAuthorizedLocalEdit({
        body: adapter, snapshot: adapter.captureSnapshot(), feet, auth, remainingEdits: 1,
        boundary: { from: feet, to: { x: 1.5, y: ty, z: 0.5 }, status: "BLOCKED", reason: "missing_support" },
      });
      assert.equal(outcome.applied, row.placed, outcome.diagnostic ?? row.name);
      assert.equal(outcome.editsSpent, row.placed ? 1 : 0);
      assert.equal(methods(bot).filter(method => method === "placeBlock").length, row.placed ? 1 : 0);
      if (row.placed) {
        assert.equal(adapter.readBlocks([floor]).facts[0]?.block, "cobblestone");
      }
    });
  }
});
