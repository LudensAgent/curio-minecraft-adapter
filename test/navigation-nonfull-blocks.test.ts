import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import type { MinecraftNavigationVec3, MinecraftTravelRequest } from "../src/navigation/types.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
} from "./fixtures/navigation-fixtures.ts";

const point = (x: number, y: number, z = 0) => ({ x, y, z });

async function terrain(
  t: TestContext,
  start: MinecraftNavigationVec3,
  blocks: readonly ReturnType<typeof blockStateObservation>[],
  bounds = { minX: -2, maxX: 5, minZ: -2, maxZ: 2, floorY: 64 },
  afterSearch?: (body: ReturnType<typeof createFakeBody>, target: MinecraftNavigationVec3) => void,
  now = () => NAVIGATION_NOW
) {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const cellKey = ({ x, y, z }: MinecraftNavigationVec3) => [x, y, z].join(",");
  const overrides = new Map(blocks.flatMap(block =>
    block.subject.kind === "block" ? [[cellKey(block.subject.position), block] as const] : []
  ));
  const observeCell = (position: MinecraftNavigationVec3) =>
    overrides.get(cellKey(position)) ??
    blockStateObservation(position, position.y <= bounds.floorY ? "grass_block" : "air");
  const observations = [];
  for (let x = bounds.minX; x <= bounds.maxX; x++) {
    for (let z = bounds.minZ; z <= bounds.maxZ; z++) {
      for (let y = bounds.floorY - 4; y <= bounds.floorY + 5; y++) {
        observations.push(observeCell(point(x, y, z)));
      }
    }
  }
  await harness.observe(observations);
  const body = createFakeBody({ position: start, grounded: true });
  const navigation = createMinecraftNavigation({
    body: {
      ...body,
      captureSnapshot(options) {
        const snapshot = body.captureSnapshot(options);
        return {
          ...snapshot,
          observations: snapshot.observations.map(observation =>
            observation.subject.kind === "block" ? observeCell(observation.subject.position) : observation
          ),
        };
      },
    },
    spatial: afterSearch === undefined ? harness.memory : {
      ...harness.memory,
      async searchRouteCandidate(request) {
        const result = await harness.memory.searchRouteCandidate(request);
        afterSearch(body, request.target);
        return result;
      },
    },
    now,
    continuousElevation: true,
  });
  return { body, harness, navigation };
}

test("travel resolves exact and near targets to observed partial-block surfaces", async (t) => {
  const cases = [
    { name: "farmland", blockY: 64, requestedY: 65, footY: 64.9375, properties: {} },
    { name: "dirt_path", blockY: 64, requestedY: 65, footY: 64.9375, properties: {} },
    { name: "chest", blockY: 64, requestedY: 65, footY: 64.875, properties: { type: "single", facing: "north", waterlogged: "false" } },
    { name: "red_bed", blockY: 66, requestedY: 66, footY: 66.5625, properties: { part: "foot", facing: "north", occupied: "false" } },
    { name: "white_carpet", blockY: 66, requestedY: 66, footY: 66.0625, properties: {} },
    { name: "oak_slab", blockY: 66, requestedY: 66, footY: 66.5, properties: { type: "bottom", waterlogged: "false" } },
    { name: "oak_stairs", blockY: 66, requestedY: 66, footY: 67, properties: { half: "bottom", facing: "east", waterlogged: "false" } },
  ] as const;
  for (const { name, blockY, requestedY, footY, properties } of cases) {
    for (const arrival of [{ kind: "exact" }, { kind: "near", radius: 0.5 }] as const) {
      await t.test(`${arrival.kind} onto and off ${name}`, async (t) => {
        const start = point(0.5, requestedY, 0.5);
        const { navigation, harness } = await terrain(t, start, [
          blockStateObservation(point(2, blockY), name, properties),
        ], { minX: -2, maxX: 5, minZ: -2, maxZ: 2, floorY: requestedY - 1 });
        if (name === "oak_stairs" && arrival.kind === "exact") {
          const route = await harness.memory.searchRouteCandidate({
            dim: NAVIGATION_DIM, target: point(2, requestedY),
            body: { ...NAVIGATION_BODY, feet: start }, rules: harness.rules,
            arrival: { kind: "exact", coordinates: "cell" }, clock: () => NAVIGATION_NOW,
          });
          assert.equal(route.status, "FOUND", route.reason);
          assert.deepEqual(route.points.at(-1), point(2.5, 67, 0.5));
        }
        const onto = await navigation.travelTo({
          delegationId: "onto", target: { kind: "cell", position: point(2, requestedY) }, arrival,
        });
        assert.equal(onto.status, "ARRIVED", onto.summary);
        assert.equal(onto.lastPosition?.y, footY);
        const off = await navigation.travelTo({
          delegationId: "off", target: { kind: "cell", position: point(0, requestedY) }, arrival,
        });
        assert.equal(off.status, "ARRIVED", off.summary);
        assert.equal(off.lastPosition?.y, requestedY);
      });
    }
  }
});

test("travel from the measured house chest crosses the adjacent surface and steps down to the floor", async (t) => {
  for (const [surface, height] of [["chest", 67.875], ["farmland", 67.9375]] as const) {
    await t.test(surface, async (t) => {
      const { navigation } = await terrain(t, point(74.24, height, -236.47), [
        blockStateObservation(point(74, 67, -237), surface),
        blockStateObservation(point(75, 67, -237), surface),
      ], { minX: 72, maxX: 79, minZ: -237, maxZ: -237, floorY: 66 });
      for (const [x, y] of [[75, height], [76, 67]] as const) {
        const result = await navigation.travelTo({
          delegationId: `${surface}-${x}`, target: { kind: "cell", position: point(x, y === height ? 68 : 67, -237) },
          arrival: { kind: "exact" }, allowedModes: ["walk", "drop"],
        });
        assert.equal(result.status, "ARRIVED", result.summary);
        assert.equal(Math.floor(result.lastPosition!.x), x);
        assert.equal(result.lastPosition!.y, y);
        assert.equal(Math.floor(result.lastPosition!.z), -237);
      }
    });
  }
});

test("house travel can enter and exit through an offset doorway and locates it when closed", async (t) => {
  for (const open of ["true", "false"]) {
    await t.test(`door open=${open}`, async (t) => {
      const walls = [
        { ...blockStateObservation(point(-2, 64, 0), "spruce_fence_gate", { open: "true" }),
          origin: "local_sensor" as const, key: "world.nav_block.hidden_gate" },
        blockStateObservation(point(-2, 64, 1), "oak_trapdoor", { open: "false" }),
      ];
      for (let x = -1; x <= 4; x++) {
        for (let z = -1; z <= 12; z++) {
          if (x !== -1 && x !== 1 && x !== 4 && z !== -1 && z !== 12) continue;
          for (const y of [64, 65, 66]) {
            walls.push(x === 1 && z === 10 && y < 66
              ? blockStateObservation(point(x, y, z), "oak_door", { open, facing: "east", hinge: "left", half: y === 64 ? "lower" : "upper" })
              : blockStateObservation(point(x, y, z), "cobblestone"));
          }
        }
      }
      // Charge deterministic time for search work so the first slice expires
      // against the wall, independent of the speed of the test machine.
      let ticks = 0;
      const clock = open === "true" ? () => NAVIGATION_NOW + Math.floor(++ticks / 2) : () => NAVIGATION_NOW;
      const { navigation } = await terrain(t, point(0.5, 64, 0.5), walls,
        { minX: -2, maxX: 5, minZ: -2, maxZ: 13, floorY: 63 }, undefined, clock);
      for (const x of open === "true" ? [3, 0] : [3]) {
        const target = { kind: "cell", position: point(x, 64, 0) } as const;
        const result = await navigation.travelTo({
          delegationId: `house-${x}`, target, arrival: { kind: "exact" }, allowedModes: ["walk"],
        });
        assert.deepEqual(result.originalTarget, target);
        const actions = result.actions.map(action => action.actionType);
        assert.ok(actions.every(action => ["walk_waypoints", "move_step", "look"].includes(action)), actions.join(", "));
        if (open === "true") {
          assert.equal(result.status, "ARRIVED", result.summary);
          assert.deepEqual(result.lastPosition, point(x + 0.5, 64, 0.5));
          assert.ok(result.budget.used.distance >= 20, result.summary);
          if (x === 3) assert.deepEqual(result.evidence.spatialSearchRuns.map(run => run.status), ["BUDGET_EXHAUSTED", "FOUND"]);
        } else {
          assert.equal(result.status, "NO_PATH", result.summary);
          assert.match(result.summary, /nearbyDoorway=oak_door@\(1,64,10\) \[closed\]/);
          assert.doesNotMatch(result.summary, /pass editAuthorization/);
        }
      }
    });
  }
});

test("flat-ground calibration centers the route through a one-wide door", async (t) => {
  const stances = [
    { floor: "grass_block", x: 77.82, z: -234.4, facing: "south", hinge: "left" },
    { floor: "farmland", x: 77.82, z: -234.4, facing: "south", hinge: "left" },
    { floor: "grass_block", x: 77.47, z: -234.5, facing: "north", hinge: "left" },
    { floor: "grass_block", x: 77.53, z: -234.5, facing: "north", hinge: "right" },
  ];
  for (const open of ["true", "false"] as const) {
    for (const { floor, x, z, facing, hinge } of stances) {
      await t.test(`${open === "true" ? "open" : "closed"} ${hinge}-hinge door from ${floor} at x=${x}`, async (t) => {
        const y = floor === "farmland" ? 66.9375 : 67;
        const start = point(x, y, z);
        const blocks = [
          blockStateObservation(point(77, 67, -236), "oak_door", { open, facing, hinge, half: "lower" }),
          blockStateObservation(point(77, 68, -236), "oak_door", { open, facing, hinge, half: "upper" }),
        ];
        for (let z = -240; z <= -232; z++) {
          for (const x of [75, 76, 77, 78, 79]) {
            if ((x === 77 && (facing === "south" || (z > -240 && z < -232))) ||
              (facing === "south" && x === 78 && z >= -235)) {
              blocks.push(blockStateObservation(point(x, 66, z), floor));
              continue;
            }
            for (const by of [67, 68, 69]) blocks.push(blockStateObservation(point(x, by, z), "stone"));
          }
        }
        const { navigation, harness } = await terrain(t, start, blocks,
          { minX: 75, maxX: 79, minZ: -240, maxZ: -232, floorY: 66 });
        const target = point(77, 67, -238);
        const request = {
          dim: NAVIGATION_DIM, target: point(x, 67, z - 3),
          body: { ...NAVIGATION_BODY, feet: start },
          rules: harness.rules, arrival: { kind: "exact", coordinates: "cell" },
          allowed: ["walk"], clock: () => NAVIGATION_NOW,
        } as const;
        if (open === "true" && facing === "north") {
          const raw = await harness.memory.searchRouteCandidate(request);
          assert.equal(raw.status, "NO_PATH_IN_MEMORY", raw.reason);
        }
        const search = await harness.memory.searchRouteCandidate({ ...request, calibrate: true });
        assert.equal(search.status === "FOUND", open === "true", search.reason);
        if (open === "false" && facing === "north") assert.equal(search.status, "NO_PATH_IN_MEMORY", search.reason);
        if (open === "true") assert.deepEqual(search.transitions[0]?.to, point(77.5, y, -234.5));
        const result = await navigation.travelTo({
          delegationId: "door", target: { kind: "cell", position: target },
          arrival: { kind: "exact" }, allowedModes: ["walk"],
        });
        if (open === "true") {
          assert.equal(result.status, "ARRIVED", result.summary);
          assert.deepEqual(result.lastPosition, point(77.5, y, -237.5));
        } else {
          assert.equal(result.status === "ARRIVED", false, result.summary);
          if (facing === "north") assert.equal(result.status, "NO_PATH", result.summary);
        }
      });
    }
  }
});

test("travel aligns a blocked integer feet corner to its own column for near arrival", async (t) => {
  const rows = [
    { name: "explicit near", arrival: { kind: "near", radius: 1 }, arrives: true },
    { name: "default", arrival: undefined, arrives: true },
    { name: "sub-half-block radius", arrival: { kind: "near", radius: 0.2 }, arrives: false },
    { name: "explicit exact", arrival: { kind: "exact" }, arrives: false },
    { name: "continuous near overlap", arrival: { kind: "near", radius: 0.5 }, z: -227.98, arrives: false },
  ] as const satisfies readonly { name: string; arrival: MinecraftTravelRequest["arrival"]; z?: number; arrives: boolean }[];
  for (const row of rows) {
    await t.test(row.name, async (t) => {
      const { navigation } = await terrain(t, point(76.5, 65, -227.5), [
        blockStateObservation(point(79, 65, -229), "grass_block"),
      ], { minX: 75, maxX: 81, minZ: -231, maxZ: -225, floorY: 64 });
      const result = await navigation.travelTo({
        delegationId: row.name, target: { kind: "feet", position: point(79, 65, "z" in row ? row.z : -228) },
        ...(row.arrival === undefined ? {} : { arrival: row.arrival }), allowedModes: ["walk"],
      });
      assert.equal(result.status === "ARRIVED", row.arrives, result.summary);
      if (row.arrives) {
        assert.equal(result.lastPosition?.y, 65);
        if (row.name === "default") assert.deepEqual(result.lastPosition, point(79.5, 65, -227.5));
        assert.doesNotMatch(result.summary, /TARGET_FEET_WALL_OVERLAP/);
      } else {
        assert.match(result.summary, /TARGET_FEET_WALL_OVERLAP/);
      }
    });
  }
});

test("3D feet arrival bounds partial-block snapping by the requested radius", async (t) => {
  for (const [block, radius, landingY, arrives] of [
    ["oak_slab", 0.2, 66.5, false],
    ["white_carpet", 0.05, 66.0625, true],
  ] as const) {
    await t.test(block, async (t) => {
      const start = point(0.5, 66, 0.5);
      const target = point(2.5, 66, 0.5);
      const arrival = { kind: "near", radius } as const;
      const { navigation, harness } = await terrain(t, start, [
        blockStateObservation(point(2, 66), block, block === "oak_slab" ? { type: "bottom", waterlogged: "false" } : {}),
      ], { minX: -2, maxX: 5, minZ: -2, maxZ: 2, floorY: 65 });
      const route = await harness.memory.searchRouteCandidate({
        dim: NAVIGATION_DIM, target, body: { ...NAVIGATION_BODY, feet: start },
        rules: harness.rules, arrival, clock: () => NAVIGATION_NOW,
      });
      assert.equal(route.status === "FOUND", arrives, route.reason);
      if (arrives) assert.deepEqual(route.points.at(-1), point(2.5, landingY, 0.5));
      const result = await navigation.travelTo({
        delegationId: block, target: { kind: "feet", position: target }, arrival,
      });
      assert.equal(result.status === "ARRIVED", arrives, result.summary);
      if (arrives) assert.deepEqual(result.lastPosition, point(2.5, landingY, 0.5));
    });
  }
});

test("travel uses the searched surface for a target outside live sampling range", async (t) => {
  const target = { kind: "feet", position: point(35, 65) } as const;
  const { navigation } = await terrain(t, point(0.5, 65, 0.5), [
    blockStateObservation(point(35, 64), "farmland"),
    blockStateObservation(point(35, 65, -1), "stone"),
  ], { minX: -2, maxX: 37, minZ: -2, maxZ: 2, floorY: 64 });
  const result = await navigation.travelTo({
    delegationId: "far-farmland", target, allowedModes: ["walk"],
    budget: { maxSearchRuns: 1 },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.deepEqual(result.lastPosition, point(35.5, 64.9375, 0.5));
  assert.deepEqual(result.originalTarget, target);
  assert.equal(result.budget.used.searchRuns, 1);
});

test("a far surface search cannot complete from the position measured before it", async (t) => {
  const moved = point(-1.5, 65.5, 0.5);
  const original = point(35, 65);
  const slab = { type: "bottom", waterlogged: "false" } as const;
  const controller = new AbortController();
  const searchedTargets: MinecraftNavigationVec3[] = [];
  const { navigation } = await terrain(t, point(0.5, 65.5, 0.5), [
    blockStateObservation(point(-2, 65), "oak_slab", slab),
    blockStateObservation(point(0, 65), "oak_slab", slab),
    blockStateObservation(point(35, 65), "oak_slab", slab),
  ], { minX: -3, maxX: 37, minZ: -2, maxZ: 2, floorY: 64 }, (body, target) => {
    searchedTargets.push(target);
    if (searchedTargets.length === 1) body.setPosition(moved);
    else controller.abort();
  });
  const result = await navigation.travelTo({
    delegationId: "moved-during-search", target: { kind: "cell", position: original },
    arrival: { kind: "near", radius: 35 }, signal: controller.signal,
    budget: { maxSearchRuns: 2 },
  });
  assert.equal(result.status, "CANCELLED", result.summary);
  assert.deepEqual(searchedTargets, [point(35.5, 65, 0.5), point(35.5, 65.5, 0.5)]);
  assert.deepEqual(result.lastPosition, moved);
  assert.equal(result.segments.length, 0);
});

test("walking can traverse micro-elevations in either direction while preserving movement limits", async (t) => {
  const rows = [
    { name: "grass to farmland to carpet", from: point(0.5, 65, 0.5), to: point(2.5, 65.0625, 0.5), found: true },
    { name: "carpet to farmland to grass", from: point(2.5, 65.0625, 0.5), to: point(0.5, 65, 0.5), found: true },
    { name: "full-block ascent", from: point(3.5, 65, 0.5), to: point(4.5, 66, 0.5), found: false },
    { name: "full-block descent", from: point(4.5, 66, 0.5), to: point(3.5, 65, 0.5), found: false },
  ];
  for (const { name, from, to, found } of rows) {
    await t.test(name, async (t) => {
      const { navigation, harness } = await terrain(t, from, [
        blockStateObservation(point(1, 64), "farmland"),
        blockStateObservation(point(2, 65), "white_carpet"),
        blockStateObservation(point(4, 65), "grass_block"),
      ]);
      const route = await harness.memory.searchRouteCandidate({
        dim: NAVIGATION_DIM, target: to, body: { ...NAVIGATION_BODY, feet: from },
        rules: harness.rules, arrival: { kind: "exact" }, allowed: ["walk"],
        corridor: { origin: from, maxLateral: 0, bearing: { x: 1, z: 0 } },
        clock: () => NAVIGATION_NOW,
      });
      assert.equal(route.status === "FOUND", found, route.reason);
      if (found) {
        assert.deepEqual(route.transitions.map(({ kind, cost }) => [kind, cost]), [["walk", 1], ["walk", 1]]);
        assert.equal(route.cost, 2);
      }
      const travel = await navigation.travelTo({
        delegationId: name, target: { kind: "cell", position: point(Math.floor(to.x), to.y) },
        arrival: { kind: "exact" }, allowedModes: ["walk"],
      });
      assert.equal(travel.status === "ARRIVED", found, travel.summary);
      if (found) assert.deepEqual(travel.lastPosition, to);
    });
  }
});

test("a rolling travel walk window accepts step-downs onto recessed surfaces", async (t) => {
  for (const [block, y] of [["farmland", 64.9375], ["soul_sand", 64.875]] as const) {
    await t.test(block, async (t) => {
      const blocks = Array.from({ length: 12 }, (_, x) => blockStateObservation(point(x - 2, 65), "grass_block"));
      blocks.push(blockStateObservation(point(10, 64), block));
      const { body, navigation } = await terrain(t, point(0.5, 66, 0.5), blocks,
        { minX: -2, maxX: 13, minZ: -2, maxZ: 2, floorY: 64 });
      const result = await navigation.travelTo({
        delegationId: `drop-${block}`, target: { kind: "cell", position: point(10, 65) },
        arrival: { kind: "exact" }, allowedModes: ["walk", "drop"],
      });
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.equal(result.lastPosition?.y, y);
      assert.equal(body.calls.rolledWindows, 1);
      assert.equal(body.calls.pressKeys, 0);
      assert.doesNotMatch(result.diagnostics.join(" "), /stale.walk.window|stale walk waypoint/);
    });
  }
});

test("settled in-column drift before a recessed-surface walk verifies via plannedFrom without stale_walk_window", async (t) => {
  const cases = [
    {
      label: "dirt_path (64.9375) stepping onto grass_block (65) after 3cm drift",
      start: point(0.45, 64.9375, 0.48),
      target: point(2, 65, 0),
      blocks: [blockStateObservation(point(0, 64), "dirt_path")],
    },
    {
      label: "soul_sand (64.875) stepping onto grass_block (65) after 3cm drift",
      start: point(0.45, 64.875, 0.48),
      target: point(2, 65, 0),
      blocks: [blockStateObservation(point(0, 64), "soul_sand")],
    },
    {
      label: "grass_block (65) stepping onto dirt_path (64.9375) after 3cm drift",
      start: point(0.45, 65, 0.48),
      target: point(2, 65, 0),
      blocks: [blockStateObservation(point(1, 64), "dirt_path")],
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const overrides = new Map(
        row.blocks.flatMap((entry) =>
          entry.subject.kind === "block"
            ? [[`${entry.subject.position.x},${entry.subject.position.y},${entry.subject.position.z}`, entry] as const]
            : []
        )
      );
      const observeCell = (position: MinecraftNavigationVec3) =>
        overrides.get(`${position.x},${position.y},${position.z}`) ??
        blockStateObservation(position, position.y <= 64 ? "grass_block" : "air");
      const observations = [];
      for (let x = -2; x <= 4; x++) {
        for (let z = -2; z <= 2; z++) {
          for (let y = 60; y <= 69; y++) {
            observations.push(observeCell(point(x, y, z)));
          }
        }
      }
      await harness.observe(observations);

      const body = createFakeBody({ position: row.start, grounded: true });
      let driftPending = false;
      let drifted = false;
      const navigation = createMinecraftNavigation({
        body: {
          ...body,
          captureSnapshot(options) {
            if (driftPending && !drifted) {
              driftPending = false;
              drifted = true;
              body.setPosition({
                x: body.position.x + 0.03,
                y: body.position.y,
                z: body.position.z + 0.02,
              });
            }
            const snapshot = body.captureSnapshot(options);
            return {
              ...snapshot,
              observations: snapshot.observations.map((observation) =>
                observation.subject.kind === "block"
                  ? observeCell(observation.subject.position)
                  : observation
              ),
            };
          },
        },
        spatial: {
          ...harness.memory,
          verifyRouteTransition(request) {
            if (!drifted) driftPending = true;
            return harness.memory.verifyRouteTransition(request);
          },
        },
        now: () => NAVIGATION_NOW,
        continuousElevation: true,
      });

      const result = await navigation.travelTo({
        delegationId: row.label,
        target: { kind: "cell", position: row.target },
        arrival: { kind: "near", radius: 0.6 },
        allowedModes: ["walk"],
        budget: { maxSearchRuns: 2, maxReplans: 1 },
      });

      assert.equal(drifted, true, "expected settled-feet drift before dispatch");
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.doesNotMatch(
        result.diagnostics.join("\n"),
        /stale_walk_window|could not be verified: UNSUPPORTED/
      );
      assert.equal(result.budget.used.searchRuns, 1);
    });
  }
});

test("integer feet near targets resolve recessed surfaces next to full blocks or water and diagnose unstandable cells", async (t) => {
  const cases = [
    {
      label: "default feet arrival onto farmland adjacent to grass_block arrives at 64.9375",
      blocks: [
        blockStateObservation(point(2, 64, 0), "farmland"),
        blockStateObservation(point(2, 65, 0), "wheat", { age: "0" }),
      ],
      target: point(2, 65, 0),
      arrival: undefined,
      arrives: true,
      expectedPos: point(2.5, 64.9375, 0.5),
    },
    {
      label: "near radius 0.5 feet onto farmland adjacent to water and grass_block arrives at 64.9375",
      blocks: [
        blockStateObservation(point(1, 64, 0), "water", { level: "0" }),
        blockStateObservation(point(2, 64, 0), "farmland"),
        blockStateObservation(point(2, 64, -1), "grass_block"),
      ],
      target: point(2, 65, 0),
      arrival: { kind: "near", radius: 0.5, metric: "3d" } as const,
      arrives: true,
      expectedPos: point(2.5, 64.9375, 0.5),
    },
    {
      label: "near radius 0.5 feet onto soul_sand adjacent to grass_block arrives at 64.875",
      blocks: [blockStateObservation(point(2, 64, 0), "soul_sand")],
      target: point(2, 65, 0),
      arrival: { kind: "near", radius: 0.5, metric: "3d" } as const,
      arrives: true,
      expectedPos: point(2.5, 64.875, 0.5),
    },
    {
      label: "near radius 1 feet on water surrounded only by farmland arrives on adjacent farmland",
      blocks: [
        blockStateObservation(point(2, 64, 0), "water", { level: "0" }),
        blockStateObservation(point(1, 64, 0), "farmland"),
        blockStateObservation(point(3, 64, 0), "farmland"),
        blockStateObservation(point(2, 64, -1), "farmland"),
        blockStateObservation(point(2, 64, 1), "farmland"),
      ],
      target: point(2, 65, 0),
      arrival: { kind: "near", radius: 1, metric: "3d" } as const,
      arrives: true,
      expectedPos: point(1.5, 64.9375, 0.5),
    },
    {
      label: "near radius 1 cell on water surrounded only by farmland arrives on adjacent farmland",
      targetKind: "cell" as const,
      blocks: [
        blockStateObservation(point(2, 64, 0), "water", { level: "0" }),
        blockStateObservation(point(1, 64, 0), "farmland"),
        blockStateObservation(point(3, 64, 0), "farmland"),
        blockStateObservation(point(2, 64, -1), "farmland"),
        blockStateObservation(point(2, 64, 1), "farmland"),
      ],
      target: point(2, 65, 0),
      arrival: { kind: "near", radius: 1, metric: "3d" } as const,
      arrives: true,
      expectedPos: point(1.5, 64.9375, 0.5),
    },
    {
      label: "negative: near radius 0.5 feet on water next to grass_block rejects with TARGET_NO_SUPPORT naming water",
      blocks: [
        blockStateObservation(point(2, 64, 0), "water", { level: "0" }),
        blockStateObservation(point(1, 64, 0), "grass_block"),
      ],
      target: point(2, 65, 0),
      arrival: { kind: "near", radius: 0.5, metric: "3d" } as const,
      arrives: false,
      detailPattern: /TARGET_NO_SUPPORT: \(2,64,0\) is water.*no standable cell within arrival radius 0\.5/,
    },
    {
      label: "negative: near radius 0.5 feet on farmland occupied by stone rejects with TARGET_OCCUPIED",
      blocks: [
        blockStateObservation(point(2, 64, 0), "farmland"),
        blockStateObservation(point(2, 65, 0), "stone"),
      ],
      target: point(2, 65, 0),
      arrival: { kind: "near", radius: 0.5, metric: "3d" } as const,
      arrives: false,
      detailPattern: /TARGET_OCCUPIED:.*stone.*no standable cell within arrival radius 0\.5/,
    },
    {
      label: "negative: near radius 1 feet on water surrounded by blocked farmland rejects before search",
      blocks: [
        blockStateObservation(point(2, 64, 0), "water", { level: "0" }),
        blockStateObservation(point(1, 64, 0), "farmland"),
        blockStateObservation(point(1, 65, 0), "stone"),
        blockStateObservation(point(3, 64, 0), "farmland"),
        blockStateObservation(point(3, 65, 0), "stone"),
        blockStateObservation(point(2, 64, -1), "farmland"),
        blockStateObservation(point(2, 65, -1), "stone"),
        blockStateObservation(point(2, 64, 1), "farmland"),
        blockStateObservation(point(2, 65, 1), "stone"),
      ],
      target: point(2, 65, 0),
      arrival: { kind: "near", radius: 1, metric: "3d" } as const,
      arrives: false,
      detailPattern: /TARGET_NO_SUPPORT: \(2,64,0\) is water.*no standable cell within arrival radius 1/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const { navigation } = await terrain(t, point(0.5, 65, 0.5), row.blocks, {
        minX: -1, maxX: 4, minZ: -2, maxZ: 2, floorY: 64,
      });
      const result = await navigation.travelTo({
        delegationId: row.label,
        target: { kind: "targetKind" in row ? row.targetKind : "feet", position: row.target },
        ...(row.arrival === undefined ? {} : { arrival: row.arrival }),
        allowedModes: ["walk", "jump"],
      });
      assert.equal(result.status === "ARRIVED", row.arrives, result.summary);
      if (row.arrives) {
        assert.deepEqual(result.lastPosition, row.expectedPos);
      } else {
        assert.equal(result.status, "NO_PATH", result.summary);
        assert.equal(result.budget.used.searchRuns, 0);
        assert.match(result.summary, row.detailPattern);
      }
    });
  }
});

test("blocked travel to recessed full-surface targets does not falsely report TARGET_NO_SUPPORT (INC-048)", async (t) => {
  // Enclose the start column at x=0, z=0 on all four sides with stone walls so
  // A* proves NO_PATH deterministically without leaking onto unobserved boundaries.
  const wall = [
    ...[-1, 0, 1].flatMap((z) => [
      blockStateObservation(point(1, 65, z), "stone"),
      blockStateObservation(point(1, 66, z), "stone"),
      blockStateObservation(point(-1, 65, z), "stone"),
      blockStateObservation(point(-1, 66, z), "stone"),
    ]),
    blockStateObservation(point(0, 65, -1), "stone"),
    blockStateObservation(point(0, 66, -1), "stone"),
    blockStateObservation(point(0, 65, 1), "stone"),
    blockStateObservation(point(0, 66, 1), "stone"),
  ];
  const cases = [
    {
      label: "dirt_path cell target behind wall reports wall collision without TARGET_NO_SUPPORT",
      floor: blockStateObservation(point(3, 64, 0), "dirt_path"),
      targetKind: "cell" as const,
      expectNoSupport: false,
    },
    {
      label: "farmland feet target behind wall reports wall collision without TARGET_NO_SUPPORT",
      floor: blockStateObservation(point(3, 64, 0), "farmland"),
      targetKind: "feet" as const,
      expectNoSupport: false,
    },
    {
      label: "soul_sand cell target behind wall reports wall collision without TARGET_NO_SUPPORT",
      floor: blockStateObservation(point(3, 64, 0), "soul_sand"),
      targetKind: "cell" as const,
      expectNoSupport: false,
    },
    {
      label: "negative: water floor behind wall still reports TARGET_NO_SUPPORT",
      floor: blockStateObservation(point(3, 64, 0), "water", { level: "0" }),
      targetKind: "cell" as const,
      expectNoSupport: true,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const { navigation } = await terrain(t, point(0.5, 65, 0.5), [...wall, row.floor], {
        minX: -1, maxX: 4, minZ: -2, maxZ: 2, floorY: 64,
      });
      const result = await navigation.travelTo({
        delegationId: row.label,
        target: { kind: row.targetKind, position: point(3, 65, 0) },
        arrival: { kind: "exact" },
        allowedModes: ["walk", "jump"],
      });
      assert.equal(result.status, "NO_PATH", result.summary);
      if (row.expectNoSupport) {
        assert.match(result.summary, /TARGET_NO_SUPPORT: \(3,64,0\) is water/);
      } else {
        assert.doesNotMatch(result.summary, /TARGET_NO_SUPPORT/, result.summary);
        assert.match(result.summary, /BLOCKED: collision with stone/);
      }
    });
  }
});

test("INC-068: recessed-surface start with cell near arrival does not false-hit unexpected_found", async (t) => {
  const cases = [
    {
      label: "chest start (0.94,67.875,-0.03) with near radius=1.5 steps off chest and arrives",
      start: point(0.94, 67.875, -0.03),
      target: point(1, 67, 0),
      radius: 1.5,
      blocks: [blockStateObservation(point(0, 67, -1), "chest")],
      expectStatus: "ARRIVED" as const,
      expectMinSegments: 1,
      expectMaxSegments: 3,
    },
    {
      label: "same-column chest start (1.5,67.875,0.5) with near radius=0.75 searches instead of returning unexpected_found",
      start: point(1.5, 67.875, 0.5),
      target: point(1, 67, 0),
      radius: 0.75,
      blocks: [blockStateObservation(point(1, 67, 0), "chest")],
      expectStatus: "INSUFFICIENT_EVIDENCE" as const,
      expectMinSegments: 0,
      expectMaxSegments: 0,
    },
    {
      label: "cardinal farmland start (0.5,67.9375,0.5) with near radius=1.0 steps down and arrives",
      start: point(0.5, 67.9375, 0.5),
      target: point(1, 67, 0),
      radius: 1.0,
      blocks: [blockStateObservation(point(0, 67, 0), "farmland")],
      expectStatus: "ARRIVED" as const,
      expectMinSegments: 1,
      expectMaxSegments: 3,
    },
    {
      label: "walled-off standable target reaches diagonal full-block neighbor at exact flooredCellDist (sqrt(2) <= 1.5)",
      start: point(0.5, 67.875, -0.5),
      target: point(1, 67, 0),
      radius: 1.5,
      blocks: [
        blockStateObservation(point(0, 67, -1), "chest"),
        // Wall off all 4 cardinal distance-1 neighbors of (1,67,0) (3 blocks tall) so only diagonal (0,67,1) at sqrt(2) <= 1.5 is reachable.
        ...[67, 68, 69].flatMap((y) => [
          blockStateObservation(point(1, y, -1), "stone"),
          blockStateObservation(point(0, y, 0), "stone"),
          blockStateObservation(point(1, y, 1), "stone"),
          blockStateObservation(point(2, y, 0), "stone"),
        ]),
      ],
      expectStatus: "ARRIVED" as const,
      expectMinSegments: 1,
      expectMaxSegments: 6,
    },
    {
      label: "occupied target (stone wall) with near radius=1.2 reaches cardinal full-block neighbor at dist=1.0",
      start: point(0.5, 67.875, 0.5),
      target: point(1, 67, 0),
      radius: 1.2,
      blocks: [
        blockStateObservation(point(0, 67, 0), "chest"),
        blockStateObservation(point(1, 67, 0), "stone"),
        blockStateObservation(point(1, 68, 0), "stone"),
      ],
      expectStatus: "ARRIVED" as const,
      expectMinSegments: 1,
      expectMaxSegments: 4,
    },
    {
      label: "regression guard: chest start truly within feetCellY radius=1.5 arrives in 0 segments",
      start: point(0.5, 67.875, 0.5),
      target: point(1, 67, 0),
      radius: 1.5,
      blocks: [blockStateObservation(point(0, 67, 0), "chest")],
      expectStatus: "ARRIVED" as const,
      expectMinSegments: 0,
      expectMaxSegments: 0,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const { navigation } = await terrain(t, row.start, [...row.blocks], {
        minX: -1, maxX: 3, minZ: -2, maxZ: 2, floorY: 66,
      });
      const result = await navigation.travelTo({
        delegationId: `inc-068-${row.label.slice(0, 16)}`,
        target: { kind: "feet", position: row.target },
        arrival: { kind: "near", radius: row.radius },
        allowedModes: ["walk", "step", "drop"],
      });
      assert.equal(result.status, row.expectStatus, result.summary);
      assert.notEqual(result.stopReason, "unexpected_found", result.summary);
      assert.ok(
        result.segments.length >= row.expectMinSegments &&
          result.segments.length <= row.expectMaxSegments,
        `${row.label}: expected ${row.expectMinSegments}..${row.expectMaxSegments} segments, got ${result.segments.length} (${result.summary})`
      );
    });
  }
});

test("INC-069: A* land planner enforces recessed auto-step ceiling clearance without false positives", async (t) => {
  // Build a narrow 1-wide corridor at z=0 with optional detour lane at z=1.
  const corridorWalls = (withDetour: boolean) => [
    ...[-1, 0, 1, 2].flatMap((x) => [33, 34, 35].map((y) => blockStateObservation(point(x, y, -1), "netherrack"))),
    ...(withDetour
      ? [-1, 0, 1, 2].flatMap((x) => [33, 34, 35].map((y) => blockStateObservation(point(x, y, 2), "netherrack")))
      : [-1, 0, 1, 2].flatMap((x) => [33, 34, 35].map((y) => blockStateObservation(point(x, y, 1), "netherrack")))),
    ...[33, 34, 35].map((y) => blockStateObservation(point(-1, y, 0), "netherrack")),
    ...(withDetour ? [33, 34, 35].map((y) => blockStateObservation(point(-1, y, 1), "netherrack")) : []),
  ];

  const cases = [
    {
      label: "soul_sand -> netherrack with (1,35,0)=netherrack and open z=1 detour routes around the ceiling trap",
      blocks: [
        ...corridorWalls(true),
        blockStateObservation(point(0, 32, 0), "soul_sand"),
        blockStateObservation(point(1, 35, 0), "netherrack"),
      ],
      expectStatus: "ARRIVED" as const,
      expectDetourZ1: true,
    },
    {
      label: "soul_sand -> netherrack walled corridor with (1,35,0)=netherrack reports exact ceiling blocker without editAuthorization",
      blocks: [
        ...corridorWalls(false),
        blockStateObservation(point(0, 32, 0), "soul_sand"),
        blockStateObservation(point(1, 35, 0), "netherrack"),
      ],
      expectStatus: "NO_PATH" as const,
      expectMatch: /collision with netherrack at \(1, 35, 0\) during auto-step ceiling clearance/,
    },
    {
      label: "negative: 2-high corridor with both (0,35,0) and (1,35,0) solid clamps step lift and arrives directly",
      blocks: [
        ...corridorWalls(false),
        blockStateObservation(point(0, 32, 0), "soul_sand"),
        blockStateObservation(point(0, 35, 0), "netherrack"),
        blockStateObservation(point(1, 35, 0), "netherrack"),
      ],
      expectStatus: "ARRIVED" as const,
      expectDetourZ1: false,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const { navigation, harness } = await terrain(t, point(0.5, 32.875, 0.5), [...row.blocks], {
        minX: -1, maxX: 3, minZ: -1, maxZ: 2, floorY: 32,
      });
      if ("expectDetourZ1" in row) {
        const route = await harness.memory.searchRouteCandidate({
          dim: NAVIGATION_DIM,
          body: { ...NAVIGATION_BODY, feet: point(0.5, 32.875, 0.5) },
          target: point(2.5, 33, 0.5),
          arrival: { kind: "exact" },
          allowed: ["walk", "step", "drop"],
          rules: harness.rules,
        });
        assert.equal(route.status, "FOUND", route.reason);
        const crossedZ1 = route.points.some((pt) => Math.floor(pt.z) === 1);
        assert.equal(
          crossedZ1,
          row.expectDetourZ1,
          `expected crossedZ1=${String(row.expectDetourZ1)}, got points=${JSON.stringify(route.points)}`
        );
      }
      const result = await navigation.travelTo({
        delegationId: `inc-069-${row.label.slice(0, 16)}`,
        target: { kind: "cell", position: point(2, 33, 0) },
        arrival: { kind: "exact" },
        allowedModes: ["walk", "step", "drop"],
      });
      assert.equal(result.status, row.expectStatus, result.summary);
      if ("expectMatch" in row && row.expectMatch !== undefined) {
        assert.match(result.summary, row.expectMatch, result.summary);
      }
    });
  }
});

test("INC-071: A* land planner avoids diagonal corner hazards (fire, lava, magma_block, feet-level water) while allowing dry stones above water and hazard escape", async (t) => {
  const walledRoom = (floorY: number) => [
    ...[-1, 0, 1, 2].flatMap((x) => [floorY + 1, floorY + 2].map((y) => blockStateObservation(point(x, y, -1), "netherrack"))),
    ...[-1, 0, 1, 2].flatMap((x) => [floorY + 1, floorY + 2].map((y) => blockStateObservation(point(x, y, 2), "netherrack"))),
    ...[0, 1].flatMap((z) => [floorY + 1, floorY + 2].map((y) => blockStateObservation(point(-1, y, z), "netherrack"))),
    ...[0, 1].flatMap((z) => [floorY + 1, floorY + 2].map((y) => blockStateObservation(point(2, y, z), "netherrack"))),
  ];

  const cases = [
    {
      label: "R80 flat diagonal past corner fire at (0,56,1) detours orthogonally via (1,56,0)",
      floorY: 55,
      start: point(0.5, 56, 0.5),
      target: point(1.5, 56, 1.5),
      blocks: [
        ...walledRoom(55),
        blockStateObservation(point(0, 56, 1), "fire"),
      ],
      expectRouteStatus: "FOUND" as const,
      expectDirectDiagonal: false,
    },
    {
      label: "R80 diagonal corner fire at both (1,58,0) and (0,58,1) reports NO_PATH_IN_MEMORY with exact fire cell",
      floorY: 57,
      start: point(0.5, 58, 0.5),
      target: point(1.5, 58, 1.5),
      blocks: [
        ...walledRoom(57),
        blockStateObservation(point(1, 58, 0), "fire"),
        blockStateObservation(point(0, 58, 1), "fire"),
      ],
      expectRouteStatus: "NO_PATH_IN_MEMORY" as const,
      expectReasonMatch: /route enters fire hazard at \((?:1,58,0|0,58,1)\)/,
    },
    {
      label: "flat diagonal past head-height corner fire at (1,57,0) detours orthogonally via (0,56,1)",
      floorY: 55,
      start: point(0.5, 56, 0.5),
      target: point(1.5, 56, 1.5),
      blocks: [
        ...walledRoom(55),
        blockStateObservation(point(1, 57, 0), "fire"),
      ],
      expectRouteStatus: "FOUND" as const,
      expectDirectDiagonal: false,
    },
    {
      label: "flat diagonal past corner lava at (1,56,0) detours orthogonally via (0,56,1)",
      floorY: 55,
      start: point(0.5, 56, 0.5),
      target: point(1.5, 56, 1.5),
      blocks: [
        ...walledRoom(55),
        blockStateObservation(point(1, 56, 0), "lava"),
      ],
      expectRouteStatus: "FOUND" as const,
      expectDirectDiagonal: false,
    },
    {
      label: "flat diagonal past corner magma_block floor at (1,55,0) detours orthogonally via (0,56,1)",
      floorY: 55,
      start: point(0.5, 56, 0.5),
      target: point(1.5, 56, 1.5),
      blocks: [
        ...walledRoom(55),
        blockStateObservation(point(1, 55, 0), "magma_block"),
      ],
      expectRouteStatus: "FOUND" as const,
      expectDirectDiagonal: false,
    },
    {
      label: "flat diagonal past corner feet-level water at (1,56,0) detours orthogonally via (0,56,1)",
      floorY: 55,
      start: point(0.5, 56, 0.5),
      target: point(1.5, 56, 1.5),
      blocks: [
        ...walledRoom(55),
        blockStateObservation(point(1, 56, 0), "water"),
      ],
      expectRouteStatus: "FOUND" as const,
      expectDirectDiagonal: false,
    },
    {
      label: "diagonal step-down (58 -> 57) past departure-height corner fire at (1,58,0) detours orthogonally via (0,57,1)",
      floorY: 56,
      start: point(0.5, 58, 0.5),
      target: point(1.5, 57, 1.5),
      blocks: [
        ...walledRoom(56),
        ...walledRoom(57),
        blockStateObservation(point(0, 57, 0), "netherrack"),
        blockStateObservation(point(1, 57, 0), "netherrack"),
        blockStateObservation(point(1, 58, 0), "fire"),
      ],
      expectRouteStatus: "FOUND" as const,
      expectDirectDiagonal: false,
    },
    {
      label: "negative: dry diagonal stepping stones above water at y=55 still allow direct diagonal",
      floorY: 55,
      start: point(0.5, 56, 0.5),
      target: point(1.5, 56, 1.5),
      blocks: [
        ...walledRoom(55),
        blockStateObservation(point(1, 55, 0), "water"),
        blockStateObservation(point(0, 55, 1), "water"),
      ],
      expectRouteStatus: "FOUND" as const,
      expectDirectDiagonal: true,
    },
    {
      label: "negative: escaping fire at start cell (0,56,0) diagonally across safe air corners still allows direct diagonal",
      floorY: 55,
      start: point(0.5, 56, 0.5),
      target: point(1.5, 56, 1.5),
      blocks: [
        ...walledRoom(55),
        blockStateObservation(point(0, 56, 0), "fire"),
      ],
      expectRouteStatus: "FOUND" as const,
      expectDirectDiagonal: true,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const { harness } = await terrain(t, row.start, [...row.blocks], {
        minX: -1, maxX: 2, minZ: -1, maxZ: 2, floorY: row.floorY,
      });
      const route = await harness.memory.searchRouteCandidate({
        dim: NAVIGATION_DIM,
        body: { ...NAVIGATION_BODY, feet: row.start },
        target: row.target,
        arrival: { kind: "exact" },
        allowed: ["walk", "step", "drop"],
        rules: harness.rules,
      });
      assert.equal(route.status, row.expectRouteStatus, `${row.label}: status=${route.status} reason=${route.reason}`);
      if ("expectDirectDiagonal" in row) {
        const hasDiagonalStep = route.transitions.some((tr) =>
          Math.abs(Math.floor(tr.to.x) - Math.floor(tr.from.x)) === 1 &&
          Math.abs(Math.floor(tr.to.z) - Math.floor(tr.from.z)) === 1
        );
        assert.equal(
          hasDiagonalStep,
          row.expectDirectDiagonal,
          `${row.label}: expected hasDiagonalStep=${String(row.expectDirectDiagonal)}, got points=${JSON.stringify(route.points)}`
        );
      }
      if ("expectReasonMatch" in row) {
        assert.match(route.reason, row.expectReasonMatch, `${row.label}: reason=${route.reason}`);
      }
    });
  }
});
