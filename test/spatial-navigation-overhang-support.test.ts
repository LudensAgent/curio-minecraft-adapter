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
  for (let x = startX - 3; x <= startX + 3; x += 1) {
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

test("live verification blocks an eastward walk supported only by the rear cell", async (t) => {
  const { memory, request } = await observeTerrain(t, rearLip, [blockStateObservation(rearFloor, "stone")]);
  const verdict = await memory.verifyRouteTransition({
    ...request, kind: "walk", from: rearLip, to: eastAir,
  });
  assert.equal(verdict.status, "BLOCKED", JSON.stringify(verdict.reasons));
  assert.equal(verdict.executable, false);
  assert.deepEqual(verdict.reasons, [
    { kind: "missing_support", detail: missingSupport, cells: [eastFloor] },
  ]);
});
const eastCorridor = {
  origin: rearLip,
  bearing: { x: 1, z: 0 },
  maxLateral: 0,
  minAlong: 0,
  maxAlong: 2,
} as const;

test("route search reports the observed air ahead of a bridge as a blocked boundary", async (t) => {
  const { memory, request } = await observeTerrain(t, rearLip, [blockStateObservation(rearFloor, "stone")]);
  const result = await memory.searchRouteCandidate({
    ...request,
    target: eastAir,
    allowed: ["walk"],
    arrival: { kind: "exact", coordinates: "continuous" },
    corridor: eastCorridor,
  });
  assert.equal(result.status, "NO_PATH_IN_MEMORY", JSON.stringify(result));
  assert.equal(result.reason, missingSupport);
  assert.ok(!result.prefix?.transitions.some(({ to }) => Math.floor(to.x) === -158));
  const blocker = result.boundaries.find(boundary =>
    boundary.status === "BLOCKED" && boundary.from.x === rearLip.x && boundary.to.x === eastAir.x
  );
  assert.ok(blocker, JSON.stringify(result.boundaries));
  assert.equal(blocker.reason, missingSupport);
  assert.deepEqual(blocker.evidenceCells, [eastFloor]);
  assert.deepEqual(result.prefix?.knownBlockerAhead, blocker);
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
