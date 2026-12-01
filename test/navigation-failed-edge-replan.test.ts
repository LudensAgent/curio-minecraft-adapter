import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { MinecraftSpatialError, type MinecraftRouteSearchRequest } from "../src/spatial/index.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";

const start = NAVIGATION_BODY.feet;
const next = { x: 1.5, y: 64, z: 0.5 };
const goal = { x: 2.5, y: 64, z: 0.5 };
const flat = { minX: -2, maxX: 4, minZ: -2, maxZ: 2, floorY: 63, airTop: 66 };

test("voxel route search avoids a directed edge and preserves its reverse", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  await harness.observe(flatWorldObservations(flat));

  const request = {
    dim: NAVIGATION_DIM,
    body: NAVIGATION_BODY,
    rules: harness.rules,
    arrival: { kind: "exact" },
    allowed: ["walk"],
    clock: () => NAVIGATION_NOW,
    target: next,
  } satisfies MinecraftRouteSearchRequest;
  const direct = await harness.memory.searchRouteCandidate(request);
  assert.deepEqual(direct.points, [start, next], direct.reason);

  for (const kind of [undefined, "walk", "jump"] as const) {
    const avoidTransitions = [{
      fromCell: { x: 0, y: 63.9375, z: 0 },
      toCell: { x: 1, y: 64, z: 0 },
      kind,
    }];
    const detour = await harness.memory.searchRouteCandidate({ ...request, avoidTransitions });
    assert.equal(detour.status, "FOUND", detour.reason);
    assert.deepEqual(detour.points.at(-1), next);
    if (kind === "jump") {
      assert.deepEqual(detour.points, [start, next], "an avoided jump must leave the walk open");
    } else {
      assert.ok(detour.points.length > 2, `expected a detour with kind=${kind}`);
      assert.ok(!detour.transitions.some(({ from, to }) =>
        from.x === start.x && from.z === start.z && to.x === next.x && to.z === next.z
      ));
    }
  }
  const reversed = await harness.memory.searchRouteCandidate({
    ...request,
    body: { ...NAVIGATION_BODY, feet: next },
    target: start,
    avoidTransitions: [{ fromCell: start, toCell: next, kind: "walk" }],
  });
  assert.deepEqual(reversed.points, [next, start], reversed.reason);
});

test("voxel route search rejects malformed avoidance requests", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const request = {
    dim: NAVIGATION_DIM,
    body: NAVIGATION_BODY,
    rules: harness.rules,
    target: start,
    clock: () => NAVIGATION_NOW,
  };
  const edge = { fromCell: start, toCell: next };
  for (const [label, avoidTransitions] of [
    ["non-array", {}],
    ["too many entries", Array.from({ length: 129 }, () => edge)],
    ["missing entry", [undefined]],
    ["invalid origin", [{ ...edge, fromCell: null }]],
    ["non-finite destination", [{ ...edge, toCell: { ...next, y: Infinity } }]],
    ["invalid kind", [{ ...edge, kind: "fly" }]],
  ] as const) {
    await assert.rejects(
      harness.memory.searchRouteCandidate({ ...request, avoidTransitions } as MinecraftRouteSearchRequest),
      (error) => error instanceof MinecraftSpatialError && error.code === "invalid_request",
      label,
    );
  }
});

async function setupTravel(t: TestContext, corridorEnd?: number) {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const solid = (x: number, y: number, z: number) =>
    y === 63 || (corridorEnd !== undefined && (x < 0 || x > corridorEnd || z !== 0) && y >= 64 && y <= 66);
  await harness.observe(flatWorldObservations(flat).map((observation) => {
    assert.equal(observation.subject.kind, "block");
    const { x, y, z } = observation.subject.position;
    return solid(x, y, z) ? blockStateObservation({ x, y, z }, "stone") : observation;
  }));
  const body = createFakeBody({ position: start, solid });
  const searches: MinecraftRouteSearchRequest[] = [];
  const navigation = createMinecraftNavigation({
    body,
    spatial: {
      ...harness.memory,
      async searchRouteCandidate(request) {
        searches.push(request);
        return harness.memory.searchRouteCandidate(request);
      },
    },
    now: () => NAVIGATION_NOW,
  });
  return { navigation, body, searches };
}

const travelRequest = {
  delegationId: "failed-transition",
  target: { kind: "feet", position: goal },
  arrival: { kind: "exact" },
  allowedModes: ["walk"],
} as const;

test("travel_to selects a detour on the first replan after a physical transition failure", async (t) => {
  for (const stopReason of ["blocked", "lateral_deviation"] as const) {
    await t.test(stopReason, async (t) => {
      const { navigation, body, searches } = await setupTravel(t);
      const walk = body.actions.walkWaypoints;
      const move = body.actions.moveStep;
      const isNext = ({ x, z }: typeof next) => x === next.x && z === next.z;
      let failedAttempts = 0;
      body.actions.walkWaypoints = async (request) => {
        const reached = request.waypoints.findIndex(({ x, z }, index) =>
          x === goal.x && z === goal.z && isNext(request.waypoints[index - 1] ?? body.position)
        );
        if (reached < 0) {
          return walk(request);
        }
        const receipt = await walk({ ...request, waypoints: [next], nextWindow: undefined });
        failedAttempts += 1;
        return {
          ...receipt, status: "partial", stopReason,
          waypointProgress: { reached, total: request.waypoints.length },
        };
      };
      body.actions.moveStep = async (request) => {
        const from = body.position;
        const receipt = await move(request);
        if (!isNext(from) || body.position.x !== goal.x || body.position.z !== goal.z) {
          return receipt;
        }
        body.setPosition(from);
        failedAttempts += 1;
        return { ...receipt, status: "partial", stopReason };
      };
      const result = await navigation.travelTo(travelRequest);
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.equal(failedAttempts, 1);
      assert.deepEqual(searches[1]?.avoidTransitions, [{ fromCell: next, toCell: goal, kind: "walk" }]);
    });
  }
});

test("travel_to returns NO_PATH when the first transition on the only route is physically blocked", async (t) => {
  for (const [label, position, end] of [
    ["single move reports an edge stop", next, 1],
    ["walk window reports zero reached waypoints", goal, 2],
  ] as const) {
    await t.test(label, async (t) => {
      const { navigation, body, searches } = await setupTravel(t, end);
      const move = body.actions.moveStep;
      const walk = body.actions.walkWaypoints;
      body.actions.moveStep = async (request) => {
        const receipt = await move(request);
        body.setPosition(start);
        return { ...receipt, status: "partial", stopReason: "edge" };
      };
      body.actions.walkWaypoints = async (request) => {
        const receipt = await walk({ ...request, nextWindow: undefined });
        body.setPosition(start);
        return {
          ...receipt, status: "partial", stopReason: "blocked",
          waypointProgress: { reached: 0, total: request.waypoints.length },
        };
      };
      const result = await navigation.travelTo({ ...travelRequest, target: { kind: "feet", position } });
      assert.equal(result.status, "NO_PATH", result.summary);
      assert.equal(result.segments.length, 1);
      assert.equal(result.actions[0]?.actionType, end === 1 ? "move_step" : "walk_waypoints");
      assert.deepEqual(searches[1]?.avoidTransitions, [{ fromCell: start, toCell: next, kind: "walk" }]);
    });
  }
});

test("travel_to caps execution replans when failed movement bounces between two stances", async (t) => {
  const { navigation, body } = await setupTravel(t);
  const walk = body.actions.walkWaypoints;
  const side = { ...start, z: 1.5 };
  body.actions.walkWaypoints = async (request) => {
    const previousFeet = body.position;
    const receipt = await walk({ ...request, nextWindow: undefined });
    body.setPosition(previousFeet.z === start.z ? side : start);
    return {
      ...receipt, status: "partial", stopReason: "lateral_deviation",
      waypointProgress: { reached: 0, total: request.waypoints.length },
    };
  };
  const result = await navigation.travelTo(travelRequest);
  assert.equal(result.stopReason, "deviation", result.summary);
  assert.equal(result.budget.used.replans, 2);
  assert.deepEqual(result.segments.map(({ measuredTo }) => measuredTo), [side, start, side]);
});
