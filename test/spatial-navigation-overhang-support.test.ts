import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { isSubCellCenteringWalk } from "../src/navigation/segment.ts";
import type { MinecraftRouteVec3 } from "../src/spatial/navigation-types.ts";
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
  const observations = [];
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
        observations.push(blocks.find(block =>
          block.subject.kind === "block" &&
          block.subject.position.x === x && block.subject.position.y === y && block.subject.position.z === z
        ) ?? blockStateObservation({ x, y, z }, "air"));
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
