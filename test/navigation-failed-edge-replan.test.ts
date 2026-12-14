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

test("off-center departure pose does not blacklist canonical OPEN edges on verifyPlan invalidation or execution stops", async (t) => {
  await t.test("verifyPlan invalidation on 3-high stair step and narrow tunnel walk preserves canonical OPEN edge", async (sub) => {
    for (const row of [
      {
        label: "3-high stair step with side ceiling overhang (exec_8a534653 family)",
        allowedModes: ["walk", "step"] as const,
        target: { x: 2.5, y: 66, z: 0.5 },
        solid: (x: number, y: number, z: number) => {
          // Floor rises x=0 (63) -> x=1 (64) -> x=2 (65) along z=0; open recess at (0,64..65,1)
          // lets the actor stand off-center at z=0.92 while (0..1,66,1) overhangs the step-up.
          if (z === 0) {
            if (x === 0) return y <= 63 || y >= 67;
            if (x === 1) return y <= 64 || y >= 68;
            if (x === 2) return y <= 65 || y >= 69;
            return true;
          }
          if (z === 1 && x === 0) return y <= 63 || y >= 66;
          return true;
        },
        startFeet: { x: 0.5, y: 64, z: 0.92 },
        bounds: { minX: -1, maxX: 3, minY: 63, maxY: 69, minZ: -1, maxZ: 2 },
      },
      {
        label: "narrow tunnel walk with side alcove (exec_ec18ab45 family)",
        allowedModes: ["walk"] as const,
        target: { x: 2.5, y: 64, z: 0.5 },
        solid: (x: number, y: number, z: number) => {
          if (y <= 63 || y >= 67) return true;
          if (z === 0 && x >= 0 && x <= 2) return false;
          if (z === 1 && x === 0) return false;
          return true;
        },
        startFeet: { x: 0.5, y: 64, z: 0.92 },
        bounds: { minX: -1, maxX: 3, minY: 63, maxY: 67, minZ: -1, maxZ: 2 },
      },
    ]) {
      await sub.test(row.label, async (ctx) => {
        const harness = await createNavigationHarness();
        ctx.after(() => harness.dispose());
        const obs = [];
        for (let x = row.bounds.minX; x <= row.bounds.maxX; x += 1) {
          for (let y = row.bounds.minY; y <= row.bounds.maxY; y += 1) {
            for (let z = row.bounds.minZ; z <= row.bounds.maxZ; z += 1) {
              obs.push(blockStateObservation({ x, y, z }, row.solid(x, y, z) ? "stone" : "air"));
            }
          }
        }
        await harness.observe(obs);
        const body = createFakeBody({ position: row.startFeet, solid: row.solid });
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

        const result = await navigation.travelTo({
          delegationId: `off-center-${row.label}`,
          target: { kind: "feet", position: row.target },
          arrival: { kind: "exact" },
          allowedModes: [...row.allowedModes],
        });
        assert.equal(result.status, "ARRIVED", `${row.label}: ${result.summary}`);
        assert.ok(
          searches.every((req) => (req.avoidTransitions ?? []).length === 0),
          `${row.label}: canonical OPEN edge must not be blacklisted by off-center departure pose`
        );
      });
    }
  });

  await t.test("multi-cell off-center edge/blocked stop centers and unblacklists edge via measuredFeet", async (sub) => {
    for (const stopReason of ["edge", "blocked"] as const) {
      await sub.test(stopReason, async (ctx) => {
        const solid = (x: number, y: number, z: number) => {
          if (y <= 63 || y >= 67) return true;
          if (z === 0 && x >= 0 && x <= 3) return false;
          if (z === 1 && x === 1) return false;
          return true;
        };
        const harness = await createNavigationHarness();
        ctx.after(() => harness.dispose());
        const obs = [];
        for (let x = -1; x <= 4; x += 1) {
          for (let y = 63; y <= 67; y += 1) {
            for (let z = -1; z <= 2; z += 1) {
              obs.push(blockStateObservation({ x, y, z }, solid(x, y, z) ? "stone" : "air"));
            }
          }
        }
        await harness.observe(obs);
        const body = createFakeBody({ position: start, solid });
        const origWalk = body.actions.walkWaypoints;
        let injected = false;
        body.actions.walkWaypoints = async (request) => {
          if (!injected && request.waypoints.length >= 2) {
            injected = true;
            const receipt = await origWalk({ ...request, waypoints: [next], nextWindow: undefined });
            body.setPosition({ x: 1.5, y: 64, z: 0.92 });
            return {
              ...receipt,
              status: "partial",
              stopReason,
              waypointProgress: { reached: 1, total: request.waypoints.length },
            };
          }
          return origWalk(request);
        };
        const navigation = createMinecraftNavigation({
          body,
          spatial: harness.memory,
          now: () => NAVIGATION_NOW,
        });
        const result = await navigation.travelTo({
          delegationId: `off-center-stop-${stopReason}`,
          target: { kind: "feet", position: { x: 3.5, y: 64, z: 0.5 } },
          arrival: { kind: "exact" },
          allowedModes: ["walk"],
        });
        assert.equal(result.status, "ARRIVED", `${stopReason}: ${result.summary}`);
      });
    }
  });

  await t.test("transient terrain_unknown and landing_unconfirmed stops do not blacklist the cell edge", async (sub) => {
    for (const stopReason of ["terrain_unknown", "landing_unconfirmed"] as const) {
      await sub.test(stopReason, async (ctx) => {
        const { navigation, body, searches } = await setupTravel(ctx, 2);
        const origWalk = body.actions.walkWaypoints;
        let injected = false;
        body.actions.walkWaypoints = async (request) => {
          if (!injected && request.waypoints.length >= 2) {
            injected = true;
            const receipt = await origWalk({ ...request, waypoints: [next], nextWindow: undefined });
            return {
              ...receipt,
              status: "partial",
              stopReason,
              waypointProgress: { reached: 1, total: request.waypoints.length },
            };
          }
          return origWalk(request);
        };
        const result = await navigation.travelTo(travelRequest);
        assert.equal(result.status, "ARRIVED", `${stopReason}: ${result.summary}`);
        assert.ok(searches.length >= 2, `${stopReason}: expected replan search after transient stop`);
        assert.ok(
          searches.every((req) => (req.avoidTransitions ?? []).length === 0),
          `${stopReason}: transient stop must not blacklist edge`
        );
      });
    }
  });

  await t.test("sub-cell centering allows a second bounded attempt after an initial miss and caps at 2 attempts per cell", async (sub) => {
    for (const row of [
      {
        label: "recovers on second centering attempt after first centering attempt leaves actor off-center",
        failCenteringAttempts: 1,
        expectStatus: "ARRIVED" as const,
        expectedCenteringCalls: 2,
      },
      {
        label: "stops retrying sub-cell centering in the same cell after 2 failed attempts and falls back cleanly",
        failCenteringAttempts: 5,
        expectStatus: "ARRIVED" as const,
        expectedCenteringCalls: 2,
      },
    ]) {
      await sub.test(row.label, async (ctx) => {
        // Narrow tunnel walk with side alcove at (0,64..65,1): off-center start (0.5,64,0.92)
        // requires centering to (0.5,64,0.5) before entering (1,64,0).
        const solid = (x: number, y: number, z: number) => {
          if (y <= 63 || y >= 67) return true;
          if (z === 0 && x >= 0 && x <= 2) return false;
          if (z === 1 && x === 0) return false;
          return true;
        };
        const harness = await createNavigationHarness();
        ctx.after(() => harness.dispose());
        const obs = [];
        for (let x = -1; x <= 3; x += 1) {
          for (let y = 63; y <= 67; y += 1) {
            for (let z = -1; z <= 2; z += 1) {
              obs.push(blockStateObservation({ x, y, z }, solid(x, y, z) ? "stone" : "air"));
            }
          }
        }
        await harness.observe(obs);
        const startOffCenter = { x: 0.5, y: 64, z: 0.92 };
        const body = createFakeBody({ position: startOffCenter, solid });
        const origMove = body.actions.moveStep;
        const origWalk = body.actions.walkWaypoints;
        let centeringCalls = 0;
        const isCenteringToOrigin = (to: { x: number; z: number }) =>
          Math.floor(body.position.x) === 0 &&
          Math.floor(body.position.z) === 0 &&
          Math.abs(to.x - 0.5) < 0.05 &&
          Math.abs(to.z - 0.5) < 0.05 &&
          Math.abs(body.position.z - 0.5) > 0.1;
        body.actions.moveStep = async (request) => {
          if (isCenteringToOrigin(request.target)) {
            centeringCalls += 1;
            const receipt = await origMove(request);
            if (centeringCalls <= row.failCenteringAttempts) {
              body.setPosition(startOffCenter);
              return { ...receipt, status: "partial", stopReason: "blocked" };
            }
            return receipt;
          }
          return origMove(request);
        };
        body.actions.walkWaypoints = async (request) => {
          if (request.waypoints.length >= 1 && isCenteringToOrigin(request.waypoints[0]!)) {
            centeringCalls += 1;
            const receipt = await origWalk({ ...request, waypoints: [request.waypoints[0]!], nextWindow: undefined });
            if (centeringCalls <= row.failCenteringAttempts) {
              body.setPosition(startOffCenter);
              return {
                ...receipt,
                status: "partial",
                stopReason: "blocked",
                waypointProgress: { reached: 0, total: request.waypoints.length },
              };
            }
            return origWalk(request);
          }
          return origWalk(request);
        };
        const navigation = createMinecraftNavigation({
          body,
          spatial: harness.memory,
          now: () => NAVIGATION_NOW,
        });
        const result = await navigation.travelTo({
          delegationId: `centering-cap-${row.failCenteringAttempts}`,
          target: { kind: "feet", position: goal },
          arrival: { kind: "exact" },
          allowedModes: ["walk"],
        });
        assert.equal(result.status, row.expectStatus, `${row.label}: ${result.summary}`);
        assert.equal(centeringCalls, row.expectedCenteringCalls, `${row.label}: centeringCalls=${centeringCalls}`);
      });
    }
  });

  await t.test("local failedTransitions prevent poisoning persistent corridor blocked segments", async (sub) => {
    for (const row of [
      {
        label: "local failed transition suppresses reportCorridorSegmentBlocked",
        injectLocalFailure: true,
        expectBlockedReports: 0,
      },
      {
        label: "genuinely unreachable corridor relay without local failedTransitions still reports blocked segment",
        injectLocalFailure: false,
        expectBlockedReports: 1,
      },
    ]) {
      await sub.test(row.label, async (ctx) => {
        const harness = await createNavigationHarness();
        ctx.after(() => harness.dispose());
        // 1-wide corridor from x=0..6 with relayWp=(6.5,64,0.5) past the relay arrival radius.
        const solid = (x: number, y: number, z: number) => {
          if (y <= 63 || y >= 67) return true;
          if (z !== 0) return true;
          if (!row.injectLocalFailure && x >= 1) return true;
          return x < 0 || x > 6;
        };
        const obs = [];
        for (let x = -1; x <= 8; x += 1) {
          for (let y = 63; y <= 67; y += 1) {
            for (let z = -1; z <= 1; z += 1) {
              obs.push(blockStateObservation({ x, y, z }, solid(x, y, z) ? "stone" : "air"));
            }
          }
        }
        await harness.observe(obs);
        const body = createFakeBody({ position: start, solid, ignoreSampleCells: true });
        let injectedWalkStops = 0;
        if (row.injectLocalFailure) {
          const origWalk = body.actions.walkWaypoints;
          body.actions.walkWaypoints = async (request) => {
            injectedWalkStops += 1;
            const receipt = await origWalk({ ...request, nextWindow: undefined });
            body.setPosition(start);
            return {
              ...receipt,
              status: "partial",
              stopReason: "blocked",
              waypointProgress: { reached: 0, total: request.waypoints.length },
            };
          };
        }
        const relayWp = { x: 6.5, y: 64, z: 0.5 };
        const farTarget = { x: 30.5, y: 64, z: 0.5 };
        const blockedReports: Array<{ fromBucketKey: string; toBucketKey: string; reason: string }> = [];
        let directSearches = 0;
        const navigation = createMinecraftNavigation({
          body,
          now: () => NAVIGATION_NOW,
          spatial: {
            ...harness.memory,
            resolveCorridorRelays: () => ({
              waypoints: [relayWp, farTarget],
              bucketKeys: ["overworld|0,32,0", "overworld|3,32,0", "overworld|15,32,0"],
              totalHops: 2,
              source: "corridor_lattice" as const,
            }),
            reportCorridorSegmentBlocked(input) {
              blockedReports.push(input);
            },
            async searchRouteCandidate(request) {
              if (Math.abs(request.target.x - farTarget.x) < 1) {
                directSearches += 1;
                return {
                  status: "BUDGET_EXHAUSTED",
                  budget: "time",
                  assurance: "geometry_only",
                  evidenceMode: "current",
                  executable: false,
                  needsRevalidation: false,
                  from: request.body.feet,
                  target: request.target,
                  arrival: request.arrival,
                  goalMetric: "3d",
                  points: [request.body.feet],
                  transitions: [],
                  cost: 0,
                  boundaries: [],
                  prefix: null,
                  corridorLimited: false,
                  unavailableSections: [],
                  reason: "direct search exhausted before corridor fallback",
                  evaluatedAt: NAVIGATION_NOW,
                  stats: {
                    nodesReached: 100, nodesExpanded: 100, edgesEvaluated: 200, surfaceReads: 200,
                    sectionsRead: 1, staleReads: 0, corridorSkipped: 0, boundariesTruncated: false,
                    durationMs: 2500, yieldCount: 1, maxSyncSliceMs: 10,
                  },
                  preparation: null,
                  searches: 1,
                };
              }
              return harness.memory.searchRouteCandidate(request);
            },
          },
        });
        const result = await navigation.travelTo({
          delegationId: `corridor-poison-${row.injectLocalFailure ? "guarded" : "genuine"}`,
          target: { kind: "feet", position: farTarget },
          arrival: { kind: "exact" },
          allowedModes: ["walk"],
        });
        assert.notEqual(result.status, "ARRIVED", row.label);
        assert.ok(directSearches >= 1, row.label);
        if (row.injectLocalFailure) {
          assert.ok(injectedWalkStops >= 1, `${row.label}: expected local walk failure before corridor replan`);
        }
        if (row.expectBlockedReports === 0) {
          assert.equal(blockedReports.length, 0, `${row.label}: must not poison persistent corridor`);
        } else {
          assert.ok(blockedReports.length >= 1, `${row.label}: genuine unreachable corridor relay must still report blocked`);
        }
      });
    }
  });
});

test("distant missing-support or fluid boundaries do not hijack local BLOCKED search diagnostics", async (t) => {
  for (const row of [
    {
      name: "distant missing-support overhang at x=-10 does not hijack local stone wall at x=2",
      feetZ: 0.72,
      // At x=-10, z=0 floor is air while z=1 has stone floor + open air above so the off-center
      // body at z=0.72 overhangs z=1 and triggers missingDestinationHalfSpaceSupport at (-10,63,0).
      hazardAt: (x: number, y: number, z: number) => {
        if (x === -10 && z === 0 && y <= 63 && y >= 58) return "air";
        if (x >= -10 && x <= 1 && z === 1 && y >= 64 && y <= 66) return "air";
        return null;
      },
      wallAtX2: true,
      expectTopStatus: "BLOCKED" as const,
      forbidReason: /missing support at|enters water|water\/lava/i,
    },
    {
      name: "distant water pocket at x=-10 does not hijack local stone wall at x=2",
      feetZ: 0.5,
      hazardAt: (x: number, y: number, z: number) => (x === -10 && z === 0 && y === 64 ? "water" : null),
      wallAtX2: true,
      expectTopStatus: "BLOCKED" as const,
      forbidReason: /missing support at|enters water|water\/lava/i,
    },
    {
      name: "local water right at x=2..4 still promotes to boundaries[0] and reason",
      feetZ: 0.5,
      hazardAt: (x: number, y: number, z: number) => (x >= 2 && x <= 4 && z === 0 && y === 64 ? "water" : null),
      wallAtX2: false,
      expectTopStatus: "BLOCKED" as const,
      expectReason: /enters water at \(2,64,0\)/i,
    },
    {
      name: "local missing-support overhang right at x=2 still promotes to boundaries[0] and reason",
      feetZ: 0.72,
      hazardAt: (x: number, y: number, z: number) => {
        if (x >= 2 && x <= 4 && z === 0 && y <= 63 && y >= 58) return "air";
        if (x >= 0 && x <= 4 && z === 1 && y >= 64 && y <= 66) return "air";
        return null;
      },
      wallAtX2: false,
      expectTopStatus: "BLOCKED" as const,
      expectReason: /missing support at \(2, 63, 0\)/i,
    },
  ]) {
    await t.test(row.name, async (ctx) => {
      const harness = await createNavigationHarness();
      ctx.after(() => harness.dispose());
      const obs = [];
      for (let x = -11; x <= 6; x += 1) {
        for (let y = 57; y <= 67; y += 1) {
          for (let z = -1; z <= 2; z += 1) {
            const override = row.hazardAt(x, y, z);
            let blockName: string;
            if (override !== null) {
              blockName = override;
            } else if (z !== 0 || y <= 63 || y >= 67) {
              blockName = "stone";
            } else if (row.wallAtX2 && x === 2) {
              blockName = "stone";
            } else if (x === -11 || x === 6) {
              blockName = "stone";
            } else {
              blockName = "air";
            }
            obs.push(blockStateObservation({ x, y, z }, blockName));
          }
        }
      }
      await harness.observe(obs);
      const search = await harness.memory.searchRouteCandidate({
        dim: NAVIGATION_DIM,
        body: { ...NAVIGATION_BODY, feet: { x: 0.5, y: 64, z: row.feetZ } },
        rules: harness.rules,
        arrival: { kind: "exact" },
        allowed: ["walk"],
        clock: () => NAVIGATION_NOW,
        target: { x: 15.5, y: 64, z: row.feetZ },
      });
      assert.notEqual(search.status, "FOUND", row.name);
      assert.ok(search.boundaries.length > 0, row.name);
      assert.equal(search.boundaries[0]!.status, row.expectTopStatus, `${row.name}: ${search.reason}`);
      assert.ok(
        Math.abs(search.boundaries[0]!.to.x - 2) <= 1,
        `${row.name}: expected boundaries[0] near x=2, got (${search.boundaries[0]!.to.x},${search.boundaries[0]!.to.y},${search.boundaries[0]!.to.z})`
      );
      if ("forbidReason" in row && row.forbidReason !== undefined) {
        assert.doesNotMatch(search.reason, row.forbidReason, row.name);
        assert.doesNotMatch(search.boundaries[0]!.reason, row.forbidReason, row.name);
      }
      if ("expectReason" in row && row.expectReason !== undefined) {
        assert.match(search.reason, row.expectReason, row.name);
        assert.match(search.boundaries[0]!.reason, row.expectReason, row.name);
      }
    });
  }
});
