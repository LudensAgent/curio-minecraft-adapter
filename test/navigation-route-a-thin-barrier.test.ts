/**
 * Route A (lightweight thin-barrier clearance + solid_terrain_ahead early-stop)
 * and Layer-1 end-to-end integration regressions through `createMinecraftNavigation`.
 *
 * Covers the real live-test failure classes (W-tunnel horizontal oscillation,
 * 1x2 vertical shaft death-trap with dig+place, walked staircase undercut),
 * positive controls (1..4 block cave-ins, <=4.5m close targets, single-block
 * headroom clearances, 10-block gap bridging), occluded-rock step backstop,
 * protected-block precedence, and autonomy constraints.
 */

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { AIR_BLOCKS, FLUID_BLOCKS } from "../src/capabilities/observe.ts";
import { THIN_BARRIER_MAX_DEPTH } from "../src/navigation/edit-assist.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import type { MinecraftBlockPosition } from "../src/perception/snapshot.ts";
import type { MinecraftNavigationVec3 } from "../src/navigation/types.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  blockStateObservation,
  createNavigationHarness,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";

interface MutableBoxWorld {
  readonly blocks: Map<string, string>;
  readonly defaultBlock: string;
  set(x: number, y: number, z: number, block: string): MutableBoxWorld;
  fill(
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
    block: string
  ): MutableBoxWorld;
  get(x: number, y: number, z: number): string;
}

function keyOf(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function createMutableWorld(defaultBlock = "stone"): MutableBoxWorld {
  const blocks = new Map<string, string>();
  const world: MutableBoxWorld = {
    blocks,
    defaultBlock,
    set(x, y, z, block) {
      blocks.set(keyOf(x, y, z), block);
      return world;
    },
    fill(x0, y0, z0, x1, y1, z1, block) {
      for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x += 1) {
        for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y += 1) {
          for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z += 1) {
            blocks.set(keyOf(x, y, z), block);
          }
        }
      }
      return world;
    },
    get(x, y, z) {
      return blocks.get(keyOf(x, y, z)) ?? defaultBlock;
    },
  };
  return world;
}

async function createRouteAHarness(
  t: TestContext,
  options: {
    readonly world: MutableBoxWorld;
    readonly start: MinecraftNavigationVec3;
    readonly observeBox: readonly [number, number, number, number, number, number];
    readonly readFilter?: (pos: MinecraftBlockPosition, feet: MinecraftNavigationVec3) => boolean;
    readonly slots?: readonly { slot: number; name: string; count: number }[];
  }
) {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());

  const [x0, y0, z0, x1, y1, z1] = options.observeBox;
  const initialObservations = [];
  for (let x = x0; x <= x1; x += 1) {
    for (let y = y0; y <= y1; y += 1) {
      for (let z = z0; z <= z1; z += 1) {
        initialObservations.push(
          blockStateObservation({ x, y, z }, options.world.get(x, y, z))
        );
      }
    }
  }
  await harness.observe(initialObservations);

  const live = createCapabilityBody({
    position: options.start,
    slots: options.slots ?? [
      { slot: 36, name: "iron_pickaxe", count: 1 },
      { slot: 37, name: "cobblestone", count: 64 },
    ],
    blockAt: (x, y, z) => options.world.get(x, y, z),
  });
  const solid = (x: number, y: number, z: number): boolean => {
    const block = options.world.get(x, y, z);
    return !AIR_BLOCKS.has(block) && !FLUID_BLOCKS.has(block);
  };
  const walker = createFakeBody({ position: options.start, solid });
  const mined: MinecraftBlockPosition[] = [];
  const placed: MinecraftBlockPosition[] = [];
  let observedAt = NAVIGATION_NOW;

  const readBlocks = (positions: readonly MinecraftBlockPosition[]) => {
    const base = live.readBlocks(positions);
    if (options.readFilter === undefined) return base;
    return {
      ...base,
      facts: base.facts.map((fact) =>
        options.readFilter!(fact.position, walker.position)
          ? fact
          : { ...fact, status: "not_loaded" as const, block: null, stateId: null, properties: null }
      ),
    };
  };

  const navigation = createMinecraftNavigation({
    body: {
      ...walker,
      readBlocks,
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
            options.world.get(pos.x, pos.y, pos.z),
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
            options.world.set(
              request.position.x,
              request.position.y,
              request.position.z,
              "air"
            );
            mined.push(request.position);
          }
          return receipt;
        },
        async placeCell(request) {
          const receipt = await live.actions.placeCell(request);
          if (receipt.status === "completed") {
            options.world.set(
              request.position.x,
              request.position.y,
              request.position.z,
              request.item
            );
            placed.push(request.position);
          }
          return receipt;
        },
      },
    },
    spatial: harness.memory,
    now: () => NAVIGATION_NOW,
  });

  return { harness, navigation, walker, mined, placed };
}

test("Route A: deep solid rock (W-tunnel root cause) stops immediately with solid_terrain_ahead, 0 edits, and nearestCorridorEntry", async (t) => {
  // 2-high chamber at z=-1..0 facing continuous solid rock z=1..59; standable chamber at (0, 62, 60).
  const world = createMutableWorld("stone");
  world.fill(0, 64, -1, 0, 65, 0, "air");
  world.fill(0, 62, 60, 0, 63, 60, "air");

  const { harness, navigation, mined } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 64, z: 0.5 },
    observeBox: [-2, 61, -2, 2, 67, 8],
  });

  // Seed a nearby measured corridor descending from (6, 64, 0) to (6, 48, 0).
  for (let i = 0; i < 17; i += 1) {
    harness.memory.recordCorridorTransition({
      dim: NAVIGATION_DIM,
      position: { x: 6.5, y: 64 - i, z: 0.5 },
      observedAt: NAVIGATION_NOW + i * 120,
      operationId: "nearby-shaft",
    });
  }

  const result = await navigation.travelTo({
    delegationId: "route-a-w-tunnel-deep-rock",
    target: { kind: "feet", position: { x: 0.5, y: 62, z: 60.5 } },
    arrival: { kind: "near", radius: 1.5 },
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: { dig: true, maxEdits: 64, tool: { item: "iron_pickaxe" } },
  });

  assert.equal(result.status, "NO_PATH", result.summary);
  assert.equal(result.stopReason, "solid_terrain_ahead", result.summary);
  assert.equal(result.blockerKind, "solid_wall", result.summary);
  assert.equal(mined.length, 0, `expected 0 blocks mined, got ${JSON.stringify(mined)}`);
  assert.ok(
    result.evidence.spatialSearchRuns.length <= 2,
    `expected <=2 searchRuns, got ${result.evidence.spatialSearchRuns.length}`
  );
  assert.match(result.summary, /solid_terrain_ahead:/, result.summary);
  assert.match(result.summary, /block\.excavate/, result.summary);
  assert.equal(
    result.summary.split("solid_terrain_ahead:").length - 1,
    1,
    `summary must not duplicate solid_terrain_ahead diagnostic: ${result.summary}`
  );
  assert.ok(
    result.nearestCorridorEntry !== undefined,
    `expected nearestCorridorEntry on solid_terrain_ahead: ${result.summary}`
  );
});

test("Route A + Layer 1: thin 2-block wall toward a lower target clears horizontally with zero upward steps", async (t) => {
  // Chamber at z=0, 2-block-thick, 2-block-tall stone wall at z=1..2 (y=64..65),
  // open air above the wall at y=66 (so climbing up onto the wall is an alternate
  // candidate), and open corridor z=3..12 stepping down to y=62.
  const world = createMutableWorld("stone");
  world.fill(0, 64, 0, 0, 65, 0, "air");
  world.fill(0, 66, 0, 0, 67, 2, "air");
  world.fill(0, 64, 3, 0, 65, 9, "air");
  world.fill(0, 63, 10, 0, 65, 10, "air");
  world.fill(0, 62, 11, 0, 65, 12, "air");

  const { navigation, mined } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 64, z: 0.5 },
    observeBox: [-1, 61, -1, 1, 68, 13],
  });

  const result = await navigation.travelTo({
    delegationId: "route-a-thin-wall-lower-target",
    target: { kind: "feet", position: { x: 0.5, y: 62, z: 12.5 } },
    arrival: { kind: "near", radius: 1 },
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: { dig: true, maxEdits: 16, tool: { item: "iron_pickaxe" } },
  });

  assert.equal(result.status, "ARRIVED", result.summary);
  assert.ok(mined.length > 0 && mined.length <= 4, `unexpected mined count: ${JSON.stringify(mined)}`);
  assert.ok(
    result.segments.every((segment) => segment.kind !== "step"),
    `expected zero upward step segments: ${JSON.stringify(result.segments)}`
  );
  assert.ok(
    result.trace.every((pose) => pose.y <= 64.01),
    `expected no climb above y=64: ${JSON.stringify(result.trace)}`
  );
});

test("Route A: 1x2 vertical shaft with dig+place stops immediately with solid_terrain_ahead and 0 edits", async (t) => {
  // Small 1x2 air pocket at y=10 surrounded by continuous solid deepslate down
  // to a real standable chamber at y=-45 (horizontal offset 1 block past the pocket wall).
  const world = createMutableWorld("deepslate");
  world.fill(0, 10, 0, 1, 11, 0, "air");
  world.fill(2, -45, 0, 2, -44, 0, "air");

  const { navigation, mined, placed } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 10, z: 0.5 },
    observeBox: [-2, 4, -2, 4, 13, 2],
  });

  const result = await navigation.travelTo({
    delegationId: "route-a-vertical-shaft-dig-place",
    target: { kind: "feet", position: { x: 2.5, y: -45, z: 0.5 } },
    arrival: { kind: "near", radius: 2 },
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: {
      dig: true,
      place: true,
      bridgeItems: ["cobblestone"],
      maxEdits: 128,
      tool: { item: "iron_pickaxe" },
    },
  });

  assert.equal(result.status, "NO_PATH", result.summary);
  assert.equal(result.stopReason, "solid_terrain_ahead", result.summary);
  assert.equal(result.blockerKind, "solid_wall", result.summary);
  assert.equal(mined.length, 0, `expected 0 mined blocks, got ${JSON.stringify(mined)}`);
  assert.equal(placed.length, 0, `expected 0 placed blocks, got ${JSON.stringify(placed)}`);
});

test("Route A: walked natural staircase drop is recorded into descentTrail and never undercut", async (t) => {
  // Natural staircase descending along +x: (0,12,0) -> (1,11,0) -> (2,10,0) cul-de-sac.
  // Standable chamber at (0, 9, 0) lies directly behind the walked stair tread (1, 10, 0)
  // within <=4.5m so thin-barrier exemption applies; only walked-staircase protection
  // prevents undercutting (1, 10, 0).
  const world = createMutableWorld("stone");
  world.fill(0, 12, 0, 0, 13, 0, "air");
  world.fill(1, 11, 0, 1, 13, 0, "air");
  world.fill(2, 10, 0, 2, 12, 0, "air");
  world.fill(0, 9, 0, 0, 10, 0, "air");

  const { navigation, mined } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 12, z: 0.5 },
    observeBox: [-1, 7, -1, 4, 14, 1],
  });

  const result = await navigation.travelTo({
    delegationId: "route-a-walked-stair-protection",
    target: { kind: "feet", position: { x: 0.5, y: 9, z: 0.5 } },
    arrival: { kind: "exact" },
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: { dig: true, maxEdits: 8, tool: { item: "iron_pickaxe" } },
  });

  assert.notEqual(result.status, "ARRIVED", result.summary);
  assert.ok(
    !mined.some((cell) => cell.x === 1 && cell.y === 10 && cell.z === 0),
    `must not undercut walked staircase tread (1,10,0): ${JSON.stringify(mined)}`
  );
  assert.ok(
    result.diagnostics.some((line) => line.startsWith("descent_tread_protection:")),
    JSON.stringify({ summary: result.summary, diagnostics: result.diagnostics })
  );
});

test("Route A: thin cave-ins of 1..4 blocks clear and arrive; 5-block solid wall stops immediately with 0 edits", async (t) => {
  const cases = [
    { thickness: 1, expectedStatus: "ARRIVED", expectedMined: 2 },
    { thickness: 2, expectedStatus: "ARRIVED", expectedMined: 4 },
    { thickness: 3, expectedStatus: "ARRIVED", expectedMined: 6 },
    { thickness: 4, expectedStatus: "ARRIVED", expectedMined: 8 },
    { thickness: 5, expectedStatus: "NO_PATH", expectedMined: 0 },
  ] as const;

  for (const row of cases) {
    await t.test(`${row.thickness}-block stone barrier`, async (sub) => {
      const world = createMutableWorld("stone");
      // Enclosed 1-wide tunnel z=0..12 with a stone barrier at z=1..thickness.
      world.fill(0, 64, 0, 0, 65, 12, "air");
      world.fill(0, 64, 1, 0, 65, row.thickness, "stone");

      const { navigation, mined } = await createRouteAHarness(sub, {
        world,
        start: { x: 0.5, y: 64, z: 0.5 },
        observeBox: [-1, 63, -1, 1, 66, 13],
      });

      const result = await navigation.travelTo({
        delegationId: `route-a-barrier-${row.thickness}`,
        target: { kind: "cell", position: { x: 0, y: 64, z: 11 } },
        arrival: { kind: "exact" },
        allowedModes: ["walk", "step", "drop"],
        editAuthorization: { dig: true, maxEdits: 16, tool: { item: "iron_pickaxe" } },
      });

      assert.equal(result.status, row.expectedStatus, result.summary);
      assert.equal(mined.length, row.expectedMined, JSON.stringify(mined));
      if (row.expectedStatus === "NO_PATH") {
        assert.equal(result.stopReason, "solid_terrain_ahead", result.summary);
        assert.equal(result.blockerKind, "solid_wall", result.summary);
      }
    });
  }
});

test("Route A: target <= 4.5m behind solid wall still clears and arrives even with solid rock behind it", async (t) => {
  const world = createMutableWorld("stone");
  world.fill(0, 64, 0, 0, 65, 0, "air");

  const { navigation, mined } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 64, z: 0.5 },
    observeBox: [-1, 63, -1, 1, 66, 10],
  });

  const result = await navigation.travelTo({
    delegationId: "route-a-close-target-behind-wall",
    target: { kind: "cell", position: { x: 0, y: 64, z: 4 } },
    arrival: { kind: "exact" },
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: { dig: true, maxEdits: 12, tool: { item: "iron_pickaxe" } },
  });

  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(mined.length, 8, `expected 4x2=8 mined cells to reach z=4, got ${mined.length}`);
});

test("Route A: single-block headroom overhang clears cleanly and occluded solid rock caps at 4 consecutive solid steps", async (t) => {
  await t.test("single overhead block (digCount=1, open landing feet) clears even with far target", async (sub) => {
    const world = createMutableWorld("stone");
    // Open hallway z=0..10 except a single hanging ceiling block at (0, 65, 1).
    world.fill(0, 64, 0, 0, 65, 10, "air");
    world.set(0, 65, 1, "stone");

    const { navigation, mined } = await createRouteAHarness(sub, {
      world,
      start: { x: 0.5, y: 64, z: 0.5 },
      observeBox: [-1, 63, -1, 1, 66, 11],
    });

    const result = await navigation.travelTo({
      delegationId: "route-a-single-headroom",
      target: { kind: "cell", position: { x: 0, y: 64, z: 10 } },
      arrival: { kind: "exact" },
      allowedModes: ["walk", "step", "drop"],
      editAuthorization: { dig: true, maxEdits: 8, tool: { item: "iron_pickaxe" } },
    });

    assert.equal(result.status, "ARRIVED", result.summary);
    assert.deepEqual(mined, [{ x: 0, y: 65, z: 1 }]);
  });

  await t.test("LOS-occluded solid rock stops after THIN_BARRIER_MAX_DEPTH consecutive solid steps", async (sub) => {
    const world = createMutableWorld("stone");
    world.fill(0, 64, 0, 0, 65, 0, "air");

    const { navigation, mined } = await createRouteAHarness(sub, {
      world,
      start: { x: 0.5, y: 64, z: 0.5 },
      observeBox: [-1, 63, -1, 1, 66, 12],
      // Only expose blocks within 1 block ahead of the bot's current Z so
      // probeThinBarrierAhead sees unobserved cells beyond the wall face.
      readFilter: (pos, feet) => pos.z <= Math.floor(feet.z) + 1,
    });

    const result = await navigation.travelTo({
      delegationId: "route-a-occluded-rock-backstop",
      target: { kind: "cell", position: { x: 0, y: 64, z: 20 } },
      arrival: { kind: "exact" },
      allowedModes: ["walk", "step", "drop"],
      editAuthorization: { dig: true, maxEdits: 64, tool: { item: "iron_pickaxe" } },
    });

    assert.equal(result.status, "NO_PATH", result.summary);
    assert.equal(result.stopReason, "solid_terrain_ahead", result.summary);
    assert.equal(result.blockerKind, "solid_wall", result.summary);
    assert.equal(
      mined.length,
      THIN_BARRIER_MAX_DEPTH * 2,
      `expected exactly ${THIN_BARRIER_MAX_DEPTH} 2-high steps (${THIN_BARRIER_MAX_DEPTH * 2} blocks), got ${mined.length}`
    );
  });
});

test("Route A: 10-block open-air bridge with dig+place and maxEdits=128 completes without triggering solid_terrain_ahead", async (t) => {
  const world = createMutableWorld("air");
  // Start platform at z=0, far platform at z=11..12, 10-block void gap at z=1..10.
  world.set(0, 63, 0, "stone");
  world.fill(0, 63, 11, 0, 63, 12, "stone");

  const { navigation, mined, placed } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 64, z: 0.5 },
    observeBox: [-1, 62, -1, 1, 66, 13],
  });

  const result = await navigation.travelTo({
    delegationId: "route-a-10-block-bridge",
    target: { kind: "cell", position: { x: 0, y: 64, z: 11 } },
    arrival: { kind: "exact" },
    allowedModes: ["walk"],
    editAuthorization: {
      dig: true,
      place: true,
      bridgeItems: ["cobblestone"],
      maxEdits: 128,
      tool: { item: "iron_pickaxe" },
    },
  });

  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(mined.length, 0, "bridging over open air must mine 0 blocks");
  assert.equal(placed.length, 10, `expected 10 bridge placements, got ${placed.length}`);
});

test("Route A explore: continuous solid rock ahead stops with solid_terrain_ahead and explore wording", async (t) => {
  // A 1x2 standing pocket at (0,64,0) surrounded by continuous stone; the
  // east step is the only local-edit candidate and the rock face is deep.
  const world = createMutableWorld("stone");
  world.fill(0, 64, 0, 0, 65, 0, "air");

  const { navigation, mined } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 64, z: 0.5 },
    observeBox: [-1, 62, -1, 7, 67, 1],
  });

  const result = await navigation.exploreToward({
    delegationId: "route-a-explore-deep-rock",
    direction: "E",
    distance: 6,
    maxLateral: 0,
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: { dig: true, maxEdits: 40, tool: { item: "iron_pickaxe" } },
  });

  assert.equal(result.status, "BLOCKED", result.summary);
  assert.equal(result.stopReason, "solid_terrain_ahead", result.summary);
  assert.equal(mined.length, 0, `expected 0 blocks mined, got ${JSON.stringify(mined)}`);
  assert.match(
    result.summary,
    /move\.explore_toward editAuthorization clears thin obstacles/,
    result.summary
  );
  assert.match(
    result.summary,
    /block\.excavate/,
    `solid_terrain_ahead detail must not truncate block.excavate: ${result.summary}`
  );
});

test("Route A explore: a thin 1-block wall with open air behind it still digs through and explores", async (t) => {
  const world = createMutableWorld("stone");
  // Enclosed 2-high tunnel z=0 from x=0..12 with a 1-block stone wall at x=1.
  world.fill(0, 64, 0, 12, 65, 0, "air");
  world.fill(1, 64, 0, 1, 65, 0, "stone");

  const { navigation, mined } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 64, z: 0.5 },
    observeBox: [-1, 63, -1, 11, 66, 1],
  });

  const result = await navigation.exploreToward({
    delegationId: "route-a-explore-thin-wall",
    direction: "E",
    distance: 8,
    maxLateral: 0,
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: { dig: true, maxEdits: 16, tool: { item: "iron_pickaxe" } },
  });

  // Reaching the delegated distance is success whether the walk exposed new
  // cells (EXPLORED) or only confirmed already-known air (STOPPED distance_met).
  assert.ok(
    result.status === "EXPLORED" ||
      (result.status === "STOPPED" && result.stopReason === "distance_met"),
    result.summary
  );
  assert.ok(mined.length > 0 && mined.length <= 4, `unexpected mined count: ${JSON.stringify(mined)}`);
});

test("Route A explore: occluded solid rock caps at THIN_BARRIER_MAX_DEPTH consecutive solid dig steps", async (t) => {
  const world = createMutableWorld("stone");
  world.fill(0, 64, 0, 0, 65, 0, "air");

  const { navigation, mined } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 64, z: 0.5 },
    observeBox: [-1, 62, -1, 5, 67, 1],
    // Expose only the blocks immediately ahead of the bot so the thin-barrier
    // probe sees unobserved cells beyond each newly opened face.
    readFilter: (pos, feet) => pos.x <= Math.floor(feet.x) + 1,
  });

  const result = await navigation.exploreToward({
    delegationId: "route-a-explore-occluded-rock",
    direction: "E",
    distance: 20,
    maxLateral: 0,
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: { dig: true, maxEdits: 64, tool: { item: "iron_pickaxe" } },
  });

  assert.equal(result.status, "BLOCKED", result.summary);
  assert.equal(result.stopReason, "solid_terrain_ahead", result.summary);
  assert.equal(
    mined.length,
    THIN_BARRIER_MAX_DEPTH * 2,
    `expected exactly ${THIN_BARRIER_MAX_DEPTH} 2-high steps (${THIN_BARRIER_MAX_DEPTH * 2} blocks), got ${mined.length}`
  );
  assert.match(
    result.summary,
    /move\.explore_toward editAuthorization clears thin obstacles/,
    result.summary
  );
  assert.match(
    result.summary,
    /block\.excavate/,
    `solid_terrain_ahead detail must not truncate block.excavate: ${result.summary}`
  );
});

test("Route A: protected block in front of continuous solid rock still classifies as protected_block", async (t) => {
  const world = createMutableWorld("stone");
  world.fill(0, 64, 0, 0, 65, 0, "air");
  world.fill(0, 64, 20, 0, 65, 20, "air");
  world.set(0, 64, 1, "chest");

  const { navigation, mined } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 64, z: 0.5 },
    observeBox: [-1, 63, -1, 1, 66, 8],
  });

  const result = await navigation.travelTo({
    delegationId: "route-a-protected-block-precedence",
    target: { kind: "cell", position: { x: 0, y: 64, z: 20 } },
    arrival: { kind: "exact" },
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: { dig: true, maxEdits: 16, tool: { item: "iron_pickaxe" } },
  });

  assert.equal(result.status, "NO_PATH", result.summary);
  assert.equal(result.blockerKind, "protected_block", result.summary);
  assert.notEqual(result.stopReason, "solid_terrain_ahead", result.summary);
  assert.equal(mined.length, 0, "protected chest must never be mined");
});

test("Route A explore: solid rock directly ahead with an open lateral passage within maxLateral routes around instead of aborting with solid_terrain_ahead", async (t) => {
  const world = createMutableWorld("netherrack");
  // Chamber at x=0, z=0..4; solid netherrack straight ahead at x=1..8, z=0;
  // open lateral corridor along z=3 (within maxLateral=6) continuing east to x=10.
  world.fill(0, 64, 0, 0, 65, 3, "air");
  world.fill(0, 64, 3, 10, 65, 3, "air");

  const { navigation, mined } = await createRouteAHarness(t, {
    world,
    start: { x: 0.5, y: 64, z: 0.5 },
    observeBox: [-1, 63, -1, 11, 66, 5],
  });

  const result = await navigation.exploreToward({
    delegationId: "route-a-explore-lateral-around-solid-wall",
    direction: "E",
    distance: 8,
    maxLateral: 6,
    allowedModes: ["walk", "step", "drop"],
    editAuthorization: { dig: true, maxEdits: 32, tool: { item: "iron_pickaxe" } },
  });

  assert.notEqual(result.stopReason, "solid_terrain_ahead", result.summary);
  assert.ok(
    result.status === "EXPLORED" ||
      (result.status === "STOPPED" && result.stopReason === "distance_met"),
    `expected lateral exploration around solid wall, got: ${result.summary}`
  );
  assert.equal(mined.length, 0, `expected 0 blocks mined when open lateral passage exists, got ${JSON.stringify(mined)}`);
});

test("Route A explore: replaces authorized single magma_block floor along lava shoreline and notes 0 new cells in already-observed corridor", async (t) => {
  await t.test("dig+place authorization replaces magma_block floor beside lava and reaches distance", async (sub) => {
    const world = createMutableWorld("netherrack");
    // Open 1-wide corridor east x=0..10 at y=32, with magma_block floor at (2,31,0) bordered by lava.
    world.fill(0, 32, 0, 10, 33, 0, "air");
    world.set(2, 31, 0, "magma_block");
    world.set(2, 31, 1, "lava");
    world.set(2, 30, 0, "lava");

    const { navigation, mined, placed } = await createRouteAHarness(sub, {
      world,
      start: { x: 0.5, y: 32, z: 0.5 },
      observeBox: [-1, 30, -1, 11, 34, 2],
    });

    const result = await navigation.exploreToward({
      delegationId: "route-a-explore-magma-replace",
      direction: "E",
      distance: 8,
      maxLateral: 0,
      allowedModes: ["walk", "step", "drop"],
      editAuthorization: {
        dig: true,
        place: true,
        placeItem: "cobblestone",
        maxEdits: 8,
        tool: { item: "iron_pickaxe" },
      },
    });

    assert.ok(
      result.status === "EXPLORED" ||
        (result.status === "STOPPED" && result.stopReason === "distance_met"),
      `expected magma_block floor replacement to traverse corridor, got: ${result.summary}`
    );
    assert.ok(
      mined.some((p) => p.x === 2 && p.y === 31 && p.z === 0),
      `expected magma_block (2,31,0) mined, got ${JSON.stringify(mined)}`
    );
    assert.ok(
      placed.some((p) => p.x === 2 && p.y === 31 && p.z === 0),
      `expected replacement placed at (2,31,0), got ${JSON.stringify(placed)}`
    );
  });

  await t.test("dig-only authorization refuses to mine magma_block floor without place authorization", async (sub) => {
    const world = createMutableWorld("netherrack");
    world.fill(0, 32, 0, 10, 33, 0, "air");
    world.set(1, 31, 0, "magma_block");

    const { navigation, mined } = await createRouteAHarness(sub, {
      world,
      start: { x: 0.5, y: 32, z: 0.5 },
      observeBox: [-1, 31, -1, 11, 34, 1],
    });

    const result = await navigation.exploreToward({
      delegationId: "route-a-explore-magma-dig-only",
      direction: "E",
      distance: 8,
      maxLateral: 0,
      allowedModes: ["walk", "step", "drop"],
      editAuthorization: { dig: true, maxEdits: 8, tool: { item: "iron_pickaxe" } },
    });

    assert.equal(mined.length, 0, `must not mine magma_block without place authorization: ${JSON.stringify(mined)}`);
    assert.notEqual(result.status, "EXPLORED", result.summary);
  });

  await t.test("traversing >= 8m inside already-observed corridor notes 0 new cells in summary", async (sub) => {
    const world = createMutableWorld("netherrack");
    world.fill(0, 64, 0, 12, 65, 0, "air");
    const { navigation } = await createRouteAHarness(sub, {
      world,
      start: { x: 0.5, y: 64, z: 0.5 },
      observeBox: [-2, 62, -2, 14, 67, 2],
    });
    const result = await navigation.exploreToward({
      delegationId: "route-a-explore-zero-new-cells",
      direction: "E",
      distance: 10,
      maxLateral: 0,
      allowedModes: ["walk", "step", "drop"],
    });
    assert.equal(result.stopReason, "distance_met", result.summary);
    assert.match(result.summary, /newCells=0 \(route stayed within previously observed area\)/, result.summary);
  });

  await t.test("NO_PATH_IN_MEMORY / INSUFFICIENT_EVIDENCE against solid wall probes open lateral frontier before local digging", async (sub) => {
    const world = createMutableWorld("netherrack");
    // Observed dead-end straight ahead (x=1..12 solid netherrack at z=0), while a lateral hall
    // at z=4 opens into UNOBSERVED air beyond x=7 so A* hits INSUFFICIENT_EVIDENCE/NO_PATH_IN_MEMORY
    // rather than BUDGET_EXHAUSTED, and handleExploreNoPath routes around with 0 digs.
    world.fill(0, 64, 0, 0, 65, 4, "air");
    world.fill(0, 64, 4, 14, 65, 4, "air");

    const { navigation, mined } = await createRouteAHarness(sub, {
      world,
      start: { x: 0.5, y: 64, z: 0.5 },
      observeBox: [-1, 63, -1, 7, 66, 5],
    });

    const result = await navigation.exploreToward({
      delegationId: "route-a-explore-nopath-lateral-frontier",
      direction: "E",
      distance: 10,
      maxLateral: 6,
      allowedModes: ["walk", "step", "drop"],
      editAuthorization: { dig: true, maxEdits: 32, tool: { item: "iron_pickaxe" } },
    });

    assert.notEqual(result.stopReason, "solid_terrain_ahead", result.summary);
    assert.equal(mined.length, 0, `must detour via open lateral frontier without digging: ${JSON.stringify(mined)}`);
    assert.ok(result.progress.along >= 6, `expected forward progress via lateral corridor, got: ${result.summary}`);
  });
});
