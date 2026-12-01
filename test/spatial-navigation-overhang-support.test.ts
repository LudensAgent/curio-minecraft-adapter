import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { isSubCellCenteringWalk } from "../src/navigation/segment.ts";
import type { MinecraftRouteVec3 } from "../src/spatial/navigation-types.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
} from "./fixtures/navigation-fixtures.ts";

async function observeTerrain(
  t: TestContext,
  from: MinecraftRouteVec3,
  blocks: readonly ReturnType<typeof blockStateObservation>[],
  unobserved?: MinecraftRouteVec3
) {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const observations = [...blocks];
  const startX = Math.floor(from.x);
  const startY = Math.floor(from.y);
  const startZ = Math.floor(from.z);
  const maxX = Math.max(startX, ...blocks.flatMap(({ subject }) =>
    subject.kind === "block" ? [subject.position.x] : []
  )) + 3;
  for (let x = startX - 3; x <= maxX; x += 1) {
    for (let z = startZ - 3; z <= startZ + 3; z += 1) {
      for (let y = startY - 6; y <= startY + 3; y += 1) {
        if (x === unobserved?.x && y === unobserved.y && z === unobserved.z) continue;
        if (blocks.some(block =>
          block.subject.kind === "block" &&
          block.subject.position.x === x && block.subject.position.y === y && block.subject.position.z === z
        )) continue;
        observations.push(blockStateObservation({ x, y, z }, "air"));
      }
    }
  }
  await harness.observe(observations);
  return {
    memory: harness.memory,
    request: {
      dim: NAVIGATION_DIM,
      body: { ...NAVIGATION_BODY, feet: from },
      rules: harness.rules,
      clock: () => NAVIGATION_NOW,
    },
  };
}

const rearLip = { x: -158.95, y: 54, z: -150.5 };
const eastAir = { x: -157.95, y: 54, z: -150.5 };
const rearFloor = { x: -159, y: 53, z: -151 };
const eastFloor = { x: -158, y: 53, z: -151 };
const missingSupport = "missing support at (-158, 53, -151) in destination cell";
const raisedEastFloor = { x: -158, y: 54, z: -151 };
const missingRaisedSupport = "missing support at (-158, 54, -151) in destination cell";
const behindLip = { ...rearLip, x: -159.95 };
const bridgeFloor = [
  blockStateObservation({ ...rearFloor, x: -160 }, "stone"),
  blockStateObservation(rearFloor, "stone"),
];
const landModes = ["walk", "step", "drop", "jump"] as const;

const fortressStart = { x: -176.15, y: 56, z: -236.74 };
const fortressDiagonal = { x: -175.15, y: 56, z: -235.74 };
const fortressHairpin = { x: -176.15, y: 56, z: -235.74 };

test("live verification and route search reject tightrope landings over air", async (t) => {
  const blocks = [
    blockStateObservation({ x: -177, y: 55, z: -237 }, "cobblestone"),
    blockStateObservation({ x: -176, y: 55, z: -237 }, "cobblestone"),
    blockStateObservation({ x: -175, y: 55, z: -236 }, "cobblestone"),
  ];
  for (const { name, from, to, floor } of [
    {
      name: "diagonal landing with support beyond the moved X column",
      from: fortressStart, to: fortressDiagonal, floor: { x: -176, y: 55, z: -236 },
    },
    {
      name: "westward landing with 0.04 blocks of lateral support",
      from: fortressDiagonal, to: fortressHairpin, floor: { x: -177, y: 55, z: -236 },
    },
    {
      name: "westward landing with 0.15 blocks of lateral support",
      from: { ...fortressDiagonal, z: -235.85 }, to: { ...fortressHairpin, z: -235.85 },
      floor: { x: -177, y: 55, z: -236 },
    },
  ]) {
    await t.test(name, async (t) => {
      const { memory, request } = await observeTerrain(t, from, blocks);
      const detail = `missing support at (${floor.x}, ${floor.y}, ${floor.z}) in destination cell`;
      const verdict = await memory.verifyRouteTransition({ ...request, kind: "walk", from, to });
      const result = await memory.searchRouteCandidate({
        ...request,
        target: to,
        allowed: ["walk"],
        arrival: { kind: "exact", coordinates: "continuous" },
      });
      assert.equal(verdict.status, "BLOCKED", JSON.stringify(verdict.reasons));
      assert.equal(verdict.executable, false);
      assert.deepEqual(verdict.reasons, [{ kind: "missing_support", detail, cells: [floor] }]);
      assert.equal(result.status, "NO_PATH_IN_MEMORY", result.reason);
      assert.ok(result.boundaries.some(boundary => boundary.status === "BLOCKED" && boundary.reason === detail),
        JSON.stringify(result.boundaries));
    });
  }
});

test("Fortress exploration centers on the bridge and places west of the recorded footing", async (t) => {
  const bridge = [[-174, -235], [-175, -236], [-174, -236], [-175, -237],
    [-176, -237], [-177, -237], [-176, -238]] as const;
  const upperPlatform = [[-178, -236], [-178, -235], [-177, -235]] as const;
  const terrain = [
    ...bridge.map(([x, z]) => ({ x, y: 55, z, name: "cobblestone" })),
    ...upperPlatform.map(([x, z]) => ({ x, y: 56, z, name: "cobblestone" })),
    ...Array.from({ length: 7 }, (_, offset) => 55 + offset).flatMap(y =>
      [-238, -237, -236].map(z => ({ x: -179, y, z, name: "nether_bricks" }))
    ),
  ];
  const blockAt = (x: number, y: number, z: number) =>
    terrain.find(cell => cell.x === x && cell.y === y && cell.z === z)?.name ?? (y === 25 ? "lava" : "air");
  const { memory, request } = await observeTerrain(t, fortressStart, [
    ...terrain.map(({ x, y, z, name }) => blockStateObservation({ x, y, z }, name)),
    blockStateObservation({ x: -176, y: 25, z: -236 }, "lava"),
    blockStateObservation({ x: -177, y: 25, z: -236 }, "lava"),
  ]);
  const entersAirCell = ({ x, y, z }: MinecraftRouteVec3) =>
    y === 56 && Math.floor(z) === -236 && [-176, -177].includes(Math.floor(x));
  const search = await memory.searchRouteCandidate({
    ...request,
    target: { x: -177.15, y: 57, z: -235.74 },
    allowed: ["walk", "step", "drop"],
    arrival: { kind: "exact", coordinates: "continuous" },
  });
  assert.ok([...(search.prefix?.transitions ?? []), ...search.transitions]
    .every(({ to }) => !entersAirCell(to)), JSON.stringify(search));
  assert.equal(search.status, "NO_PATH_IN_MEMORY", search.reason);

  const live = createCapabilityBody({
    position: fortressStart, blockAt, slots: [{ slot: 36, name: "cobblestone", count: 1 }],
  });
  const walker = createFakeBody({
    position: fortressStart,
    solid: (x, y, z) => {
      const block = live.readBlocks([{ x, y, z }]).facts[0]?.block;
      return block === "cobblestone" || block === "nether_bricks";
    },
  });
  const placements: { position: MinecraftRouteVec3; item: string; feet: MinecraftRouteVec3; sneak?: boolean }[] = [];
  const waypoints: MinecraftRouteVec3[] = [];
  let observedAt = NAVIGATION_NOW;
  const navigation = createMinecraftNavigation({
    spatial: memory,
    now: () => observedAt,
    body: {
      ...walker,
      readBlocks: live.readBlocks,
      captureSnapshot(snapshotRequest) {
        const snapshot = walker.captureSnapshot(snapshotRequest);
        observedAt += 1;
        const inventory = live.captureSnapshot().observations.filter(fact => fact.key.startsWith("inventory."));
        const observations = snapshot.observations.map(fact => {
          if (fact.subject.kind !== "block") return fact;
          const position = fact.subject.position;
          const block = live.readBlocks([position]).facts[0]?.block ?? null;
          return blockStateObservation(position, block, {}, { key: fact.key, observedAt });
        });
        return { ...snapshot, capturedAt: observedAt, observations: [...observations, ...inventory] };
      },
      actions: {
        ...walker.actions,
        walkWaypoints(action) {
          waypoints.push(...action.waypoints);
          return walker.actions.walkWaypoints(action);
        },
        async placeCell(action) {
          placements.push({ position: action.position, item: action.item, feet: walker.position, sneak: action.sneak });
          return live.actions.placeCell(action);
        },
      },
    },
  });
  const result = await navigation.exploreToward({
    delegationId: "fortress bridge",
    direction: "W",
    distance: 1.25,
    maxLateral: 2,
    maxAscent: 4,
    maxDescent: 0,
    editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 1 },
  });
  assert.equal(result.stopReason, "distance_met", result.summary);
  assert.deepEqual(placements, [{
    position: { x: -178, y: 55, z: -237 }, item: "cobblestone",
    feet: { x: -176.5, y: 56, z: -236.5 }, sneak: true,
  }]);
  assert.equal(live.readBlocks([{ x: -178, y: 55, z: -237 }]).facts[0]?.block, "cobblestone");
  assert.ok(waypoints.every(point => !entersAirCell(point)), JSON.stringify(waypoints));
  assert.ok(result.trace.every(point => !entersAirCell(point)), JSON.stringify(result.trace));
  assert.ok(result.segments.every(({ expectedTo }) => !entersAirCell(expectedTo)), JSON.stringify(result.segments));
});

test("the coordinator trims a candidate when live block shapes cannot support its landing", async (t) => {
  const from = { x: 0.85, y: 54, z: 0.26 };
  const to = { x: 1.85, y: 54, z: 0.26 };
  for (const row of [
    { name: "floor beyond the moved axis", cell: { x: 2, y: 53, z: 0 }, block: "stone" },
    { name: "floor with only 0.04 blocks of lateral overlap", cell: { x: 1, y: 53, z: -1 }, block: "stone" },
    { name: "floor below the required support height", cell: { x: 1, y: 53, z: 0 }, block: "soul_sand" },
  ]) {
    await t.test(row.name, async (t) => {
      const { memory } = await observeTerrain(t, from, [
        blockStateObservation({ x: 0, y: 53, z: 0 }, "stone"),
        blockStateObservation({ x: 1, y: 53, z: 0 }, "stone"),
      ]);
      // Snapshot evidence still shows the earlier solid floor. Exact reads see the changed footing.
      const walker = createFakeBody({
        position: from,
        solid: (x, y, z) => y === 53 && z === 0 && (x === 0 || x === 1),
      });
      const live = createCapabilityBody({
        blockAt: (x, y, z) =>
          x === row.cell.x && y === row.cell.y && z === row.cell.z ? row.block :
            x === 0 && y === 53 && z === 0 ? "stone" : "air",
      });
      const navigation = createMinecraftNavigation({
        body: { ...walker, readBlocks: live.readBlocks },
        spatial: memory,
        now: () => NAVIGATION_NOW,
      });
      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: to },
        arrival: { kind: "exact" },
        allowedModes: ["walk"],
      });
      assert.equal(result.status, "NO_PATH", result.summary);
      assert.ok(result.trace.every(point => Math.floor(point.x) === 0), JSON.stringify(result.trace));
      assert.match(result.summary, /missing support at \(1,53,0\)/);
    });
  }
});

test("live verification blocks an eastward landing supported only by the rear cell", async (t) => {
  for (const row of [
    { kind: "walk", from: rearLip, to: eastAir, blocks: bridgeFloor, floor: eastFloor, detail: missingSupport },
    { kind: "jump", from: behindLip, to: eastAir, blocks: bridgeFloor, floor: eastFloor, detail: missingSupport },
    {
      kind: "step",
      from: { ...rearLip, x: -158.98, y: 54.5 },
      plannedFrom: { ...rearLip, y: 54.5 },
      to: { ...eastAir, y: 55 },
      blocks: [...bridgeFloor, blockStateObservation({ ...rearFloor, y: 54 }, "oak_stairs", {
        facing: "east", half: "bottom", shape: "straight", waterlogged: "false",
      })],
      floor: raisedEastFloor,
      detail: missingRaisedSupport,
    },
    {
      kind: "drop",
      from: { ...rearLip, y: 55 },
      to: eastAir,
      blocks: [...bridgeFloor, blockStateObservation({ ...rearFloor, x: -160, y: 54 }, "stone")],
      floor: eastFloor,
      detail: missingSupport,
    },
  ] as const) {
    await t.test(row.kind, async (t) => {
      const { kind, from, to, blocks } = row;
      const { memory, request } = await observeTerrain(t, from, blocks);
      const verdict = await memory.verifyRouteTransition({
        ...request, kind, from, to,
        ...("plannedFrom" in row ? { plannedFrom: row.plannedFrom } : {}),
      });
      assert.equal(verdict.status, "BLOCKED", JSON.stringify(verdict.reasons));
      assert.equal(verdict.executable, false);
      assert.deepEqual(verdict.reasons, [
        { kind: "missing_support", detail: row.detail, cells: [row.floor] },
      ]);
    });
  }
});
const eastCorridor = {
  origin: rearLip,
  bearing: { x: 1, z: 0 },
  maxLateral: 0,
  minAlong: 0,
  maxAlong: 2,
} as const;

test("route search stops at the last bridge cell with all default land modes enabled", async (t) => {
  // The lateral offset lets the footprint overhang the neighboring air cell along the bridge.
  const sideOffsetLip = { ...rearLip, z: -150.95 };
  const sideOffsetAir = { ...eastAir, z: sideOffsetLip.z };
  for (const row of [
    {
      name: "at the lip, with room to backtrack and jump",
      from: rearLip, endpoint: rearLip, target: eastAir, blocks: bridgeFloor, nextWalks: [],
    },
    {
      name: "one cell before the lip",
      from: behindLip, endpoint: rearLip, target: eastAir, blocks: bridgeFloor, nextWalks: [rearLip],
    },
    {
      name: "through a long bridge with observed side overhangs",
      from: { ...sideOffsetLip, x: -169.95 },
      endpoint: sideOffsetLip,
      target: sideOffsetAir,
      blocks: Array.from({ length: 12 }, (_, i) => blockStateObservation({ ...rearFloor, x: -170 + i }, "stone")),
      nextWalks: Array.from({ length: 11 }, (_, i) => ({ ...sideOffsetLip, x: -168.95 + i })),
    },
  ]) {
    await t.test(row.name, async (t) => {
      const { memory, request } = await observeTerrain(t, row.from, row.blocks);
      const result = await memory.searchRouteCandidate({
        ...request,
        target: row.target,
        allowed: landModes,
        geometryLimits: { maxJumpDistance: 2 },
        arrival: { kind: "exact", coordinates: "continuous" },
      });
      assert.equal(result.status, "NO_PATH_IN_MEMORY", result.reason);
      assert.equal(result.reason, missingSupport);
      assert.deepEqual(result.prefix?.endpoint, row.endpoint);
      assert.deepEqual(result.prefix?.transitions.map(({ kind, to }) => ({ kind, to })),
        row.nextWalks.map(to => ({ kind: "walk", to })));
      const blocker = result.boundaries[0];
      assert.ok(blocker, JSON.stringify(result.boundaries));
      assert.equal(blocker.status, "BLOCKED");
      assert.deepEqual(blocker.from, row.endpoint);
      assert.deepEqual(blocker.to, row.target);
      assert.equal(blocker.reason, missingSupport);
      assert.deepEqual(blocker.evidenceCells, [eastFloor]);
      assert.deepEqual(result.prefix?.knownBlockerAhead, blocker);
    });
  }
});

test("route search and live verification allow supported jumps and ladder entry and exit", async (t) => {
  const platform = { x: 0.5, y: 54, z: 0.5 };
  const ladder = { ...platform, x: 1.5 };
  const floor = blockStateObservation({ x: 0, y: 53, z: 0 }, "stone");
  const ladderBlocks = [
    floor,
    blockStateObservation({ x: 1, y: 54, z: 0 }, "ladder", { facing: "north" }),
    blockStateObservation({ x: 1, y: 54, z: 1 }, "stone"),
  ];
  for (const row of [
    {
      name: "jump over a one-block pit onto solid ground", kind: "jump",
      from: platform, to: { ...platform, x: 2.5 }, allowed: landModes,
      blocks: [floor, blockStateObservation({ x: 2, y: 53, z: 0 }, "stone")],
    },
    {
      name: "enter a hanging ladder", kind: "ladder", from: platform, to: ladder,
      allowed: ["ladder"], blocks: ladderBlocks,
    },
    {
      name: "exit a hanging ladder onto a platform", kind: "ladder", from: ladder, to: platform,
      allowed: ["ladder"], blocks: ladderBlocks,
    },
  ] as const) {
    await t.test(row.name, async (t) => {
      const { kind, from, to, allowed, blocks } = row;
      const { memory, request } = await observeTerrain(t, from, blocks);
      const result = await memory.searchRouteCandidate({
        ...request, target: to, allowed, arrival: { kind: "exact", coordinates: "continuous" },
      });
      assert.equal(result.status, "FOUND", result.reason);
      assert.deepEqual(result.transitions.map(step => step.kind), [kind]);
      assert.deepEqual(result.points, [from, to]);
      const verdict = await memory.verifyRouteTransition({ ...request, kind, from, to });
      assert.equal(verdict.status, "OPEN", JSON.stringify(verdict.reasons));
    });
  }
});

test("calibrated near search centers on the last bridge cell without entering the void", async (t) => {
  const from = rearLip;
  const target = { x: -158.5, y: 54, z: -150.5 };
  const { memory, request } = await observeTerrain(t, from, [
    blockStateObservation({ ...rearFloor, x: -160 }, "stone"),
    blockStateObservation(rearFloor, "stone"),
  ]);
  const result = await memory.searchRouteCandidate({
    ...request,
    target,
    allowed: ["walk"],
    arrival: { kind: "near", radius: 0.1, coordinates: "continuous" },
    corridor: { ...eastCorridor, origin: from },
    calibrate: true,
  });
  assert.equal(result.status, "FOUND", result.reason);
  assert.deepEqual(result.points, [from, target]);
  assert.equal(result.transitions.length, 1);
  assert.ok(isSubCellCenteringWalk(result.transitions[0]!));
  const verdict = await memory.verifyRouteTransition({ ...request, kind: "walk", from, to: target });
  assert.equal(verdict.status, "OPEN", JSON.stringify(verdict.reasons));
});

test("destination support preserves valid footing and leaves unobserved footing unknown", async (t) => {
  const slab = { type: "bottom", waterlogged: "false" };
  const chest = { type: "single", facing: "north", waterlogged: "false" };
  const cases = [
    {
      name: "parallel north while overhanging the side of a one-wide bridge",
      from: eastAir,
      to: { x: -157.95, y: 54, z: -151.5 },
      blocks: [blockStateObservation(rearFloor, "stone"), blockStateObservation({ x: -159, y: 53, z: -152 }, "stone")],
      status: "OPEN",
      routeStatus: "FOUND",
    },
    {
      name: "west from an overhanging air cell back onto solid ground",
      from: { x: -1163.76, y: 65, z: 391.5 },
      to: { x: -1164.76, y: 65, z: 391.5 },
      blocks: [
        blockStateObservation({ x: -1165, y: 64, z: 391 }, "stone"),
        blockStateObservation({ x: -1166, y: 64, z: 391 }, "stone"),
      ],
      status: "OPEN",
      routeStatus: "FOUND",
    },
    {
      name: "onto a bottom slab at the same feet height",
      from: { ...rearLip, y: 54.5 },
      to: { ...eastAir, y: 54.5 },
      blocks: [
        blockStateObservation({ ...rearFloor, y: 54 }, "oak_slab", slab),
        blockStateObservation({ ...eastFloor, y: 54 }, "oak_slab", slab),
      ],
      status: "OPEN",
      routeStatus: "FOUND",
    },
    {
      name: "onto a recessed chest at the same feet height",
      from: { ...rearLip, y: 54.875 },
      to: { ...eastAir, y: 54.875 },
      blocks: [
        blockStateObservation({ ...rearFloor, y: 54 }, "chest", chest),
        blockStateObservation({ ...eastFloor, y: 54 }, "chest", chest),
      ],
      status: "OPEN",
      routeStatus: "FOUND",
    },
    {
      name: "onto the protruding top of a connected fence",
      from: { x: -158.05, y: 54.5, z: -150.5 },
      to: { x: -157.05, y: 54.5, z: -150.5 },
      blocks: [
        blockStateObservation(rearFloor, "oak_fence", { east: "true" }),
        blockStateObservation(eastFloor, "oak_fence", { west: "true", east: "true" }),
        blockStateObservation({ ...eastFloor, x: -157 }, "oak_fence", { west: "true" }),
      ],
      status: "OPEN",
      routeStatus: "FOUND",
    },
    {
      name: "onto carpet via a micro-step",
      from: rearLip,
      to: { ...eastAir, y: 54.0625 },
      blocks: [
        blockStateObservation(rearFloor, "stone"),
        blockStateObservation(eastFloor, "stone"),
        blockStateObservation({ ...eastFloor, y: 54 }, "white_carpet"),
      ],
      status: "OPEN",
      routeStatus: "FOUND",
    },
    {
      name: "toward an unobserved destination floor",
      from: rearLip,
      to: eastAir,
      blocks: [blockStateObservation(rearFloor, "stone")],
      unobserved: eastFloor,
      status: "UNKNOWN",
      routeStatus: "INSUFFICIENT_EVIDENCE",
    },
  ] as const;
  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const { from, to } = row;
      const { memory, request } = await observeTerrain(t, from, row.blocks, "unobserved" in row ? row.unobserved : undefined);
      const verdict = await memory.verifyRouteTransition({ ...request, kind: "walk", from, to });
      assert.equal(verdict.status, row.status, JSON.stringify(verdict.reasons));

      const result = await memory.searchRouteCandidate({
        ...request,
        target: to,
        allowed: ["walk"],
        arrival: { kind: "exact", coordinates: "continuous" },
      });
      assert.equal(result.status, row.routeStatus, result.reason);
      if ("unobserved" in row) {
        const boundary = result.boundaries.find(entry => entry.to.x === to.x && entry.to.z === to.z);
        assert.equal(boundary?.status, "UNKNOWN", JSON.stringify(result.boundaries));
        assert.ok(boundary.evidenceCells?.some(cell =>
          cell.x === row.unobserved.x && cell.y === row.unobserved.y && cell.z === row.unobserved.z
        ), JSON.stringify(boundary));
      }
    });
  }
});
