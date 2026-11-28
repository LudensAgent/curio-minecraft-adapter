import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import type { MinecraftNavigationVec3, MinecraftTravelRequest } from "../src/navigation/types.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import { blockObservation, snapshotOf } from "./fixtures/spatial-fixtures.ts";
import {
  NAVIGATION_BODY,
  NAVIGATION_DIM,
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
} from "./fixtures/navigation-fixtures.ts";

const point = (x: number, y: number, z = -216) => Object.freeze({ x, y, z });
const centered = point(86.56, 65.5, -215.94);
const perched = point(87.06, 65.5, -215.56);

async function terrain(
  t: TestContext,
  start: MinecraftNavigationVec3,
  stateAt: (pos: MinecraftNavigationVec3) => string | null,
  overrides: readonly ReturnType<typeof blockStateObservation>[] = [],
  pulseLanding?: MinecraftNavigationVec3
) {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const key = ({ x, y, z }: MinecraftNavigationVec3) => [x, y, z].join(",");
  const indexed = new Map(overrides.flatMap(entry => entry.subject.kind === "block"
    ? [[key(entry.subject.position), entry] as const]
    : []));
  const observe = (pos: MinecraftNavigationVec3) =>
    indexed.get(key(pos)) ?? blockStateObservation(pos, stateAt(pos));
  const observations = [];
  for (let x = 83; x <= 94; x++) {
    for (let z = -220; z <= -212; z++) {
      for (let y = 59; y <= 70; y++) observations.push(observe(point(x, y, z)));
    }
  }
  await harness.observe(observations);
  const body = createFakeBody({
    position: start,
    grounded: true,
    solid: (x, y, z) => stateAt(point(x, y, z)) === "stone",
  });
  const walks: Parameters<typeof body.actions.walkWaypoints>[0][] = [];
  const pulses: Parameters<typeof body.actions.pressKeys>[0][] = [];
  const navigation = createMinecraftNavigation({
    spatial: harness.memory,
    body: {
      ...body,
      captureSnapshot(options) {
        const snapshot = body.captureSnapshot(options);
        return Object.freeze({
          ...snapshot,
          observations: Object.freeze(snapshot.observations.map(entry =>
            entry.subject.kind === "block" ? observe(entry.subject.position) : entry)),
        });
      },
      actions: {
        ...body.actions,
        async mineCell() { assert.fail("navigation attempted to mine without edit authorization"); },
        async placeCell() { assert.fail("navigation attempted to place without edit authorization"); },
        walkWaypoints(request) {
          walks.push(request);
          return body.actions.walkWaypoints(request);
        },
        async pressKeys(request) {
          pulses.push(request);
          const receipt = await body.actions.pressKeys(request);
          if (pulseLanding === undefined) return receipt;
          body.setPosition(pulseLanding);
          return Object.freeze({ ...receipt, target: Object.freeze({ position: pulseLanding }) });
        },
      },
    },
    now: () => NAVIGATION_NOW,
    continuousElevation: true,
  });
  const searchInput = {
    dim: NAVIGATION_DIM, body: { ...NAVIGATION_BODY, feet: start },
    rules: harness.rules, clock: () => NAVIGATION_NOW, calibrate: true,
  } as const;
  return { harness, navigation, walks, pulses, searchInput, observations };
}

const eastFence = blockStateObservation(point(86, 64), "acacia_fence", { east: "true" });

test("travel verifies a measured fence-lip dismount to the delegated floor", async (t) => {
  const cases: readonly {
    name: string;
    arrival: MinecraftTravelRequest["arrival"];
    target: MinecraftNavigationVec3;
    floor: number;
    landed: MinecraftNavigationVec3;
  }[] = [
    { name: "exact home cell", arrival: { kind: "exact" }, target: point(87, 65), floor: 65, landed: point(87.5, 65, -215.5) },
    { name: "near home cell radius 0.4", arrival: { kind: "near", metric: "3d", radius: 0.4 }, target: point(87, 65), floor: 65, landed: point(87.5, 65, -215.5) },
    { name: "near home cell radius 0.75", arrival: { kind: "near", metric: "3d", radius: 0.75 }, target: point(87, 65), floor: 65, landed: point(87.5, 65, -215.5) },
    { name: "distant cell", arrival: { kind: "exact" }, target: point(91, 65), floor: 65, landed: point(91.5, 65, -215.5) },
    { name: "1.5-block drop", arrival: { kind: "exact" }, target: point(87, 64), floor: 64, landed: point(87.5, 64, -215.5) },
  ];
  for (const { name, arrival, target, floor, landed } of cases) {
    await t.test(name, async t => {
      const { navigation, walks, pulses } = await terrain(t, perched,
        pos => pos.y < floor ? "stone" : "air", [eastFence], floor === 64 ? landed : undefined);
      const result = await navigation.travelTo({
        delegationId: name, target: { kind: "cell", position: target }, arrival,
      });
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.deepEqual(result.lastPosition, landed);
      assert.deepEqual(result.originalTarget, { kind: "cell", position: target });
      assert.equal(result.evidence.operationIds.length, 0);
      if (floor === 65) {
        assert.deepEqual(walks[0]?.waypoints[0], point(87.5, 65, -215.5));
        assert.equal(walks[0]?.allowStepDown, true);
        assert.equal(pulses.length, 0);
      } else {
        assert.equal(result.segments[0]?.kind, "drop");
        assert.deepEqual(pulses.map(({ keys, durationMs }) => ({ keys, durationMs })),
          [{ keys: { forward: true }, durationMs: 250 }]);
      }
    });
  }
});

test("travel and exploration leave confirmed fence, wall, and closed gate tops", async t => {
  const blocks = [
    { name: "oak_fence", properties: { north: "true" } },
    { name: "cobblestone_wall", properties: { north: "low" } },
    { name: "oak_fence_gate", properties: { facing: "east", open: "false", in_wall: "false", powered: "false" } },
  ] as const;
  for (const { name, properties } of blocks) {
    for (const floor of [65, 64, 66]) {
      for (const explore of [false, true]) {
        await t.test(name + " to y=" + floor + (explore ? " explore" : " travel"), async t => {
          const { navigation } = await terrain(t, centered,
            pos => pos.y < (pos.x <= 86 ? 64 : floor) ? "stone" : "air",
            [blockStateObservation(point(86, 64), name, properties)]);
          const result = explore
            ? await navigation.exploreToward({
                delegationId: name, direction: "E", distance: 1, maxLateral: 0.2, maxDescent: 2,
              })
            : await navigation.travelTo({
                delegationId: name, target: { kind: "cell", position: point(87, floor) }, arrival: { kind: "exact" },
              });
          assert.equal(result.status, explore ? "STOPPED" : "ARRIVED", result.summary);
          assert.equal(result.stopReason, explore ? "distance_met" : "arrived");
          assert.equal(result.lastPosition?.y, floor);
          assert.equal(Math.floor(result.lastPosition!.x), 87);
          assert.equal(result.evidence.operationIds.length, 0);
        });
      }
    }
  }
});

test("only confirmed protruding support participates in route geometry", async t => {
  for (const { name, state, from, to, expected, allowed } of [
    {
      name: "no gap beneath air alongside flat walking",
      state: (pos: MinecraftNavigationVec3) => pos.y >= 65 ? "air" : pos.y === 64 ? "stone" : null,
      from: point(87.5, 65, -215.5), to: point(89, 65), expected: "FOUND", allowed: ["walk"],
    },
    {
      name: "no gap beneath air alongside a fence exit",
      state: (pos: MinecraftNavigationVec3) => pos.y >= 64 ? "air" : pos.y === 63 ? "stone" : null,
      from: point(86.5, 65.5, -215.5), to: point(87, 65), expected: "FOUND", allowed: ["drop"],
    },
    {
      name: "fully observed fences remain barriers from normal ground",
      state: (pos: MinecraftNavigationVec3) =>
        pos.y === 64 && pos.x === 87 ? "oak_fence" : pos.y <= 64 ? "stone" : "air",
      from: point(86.5, 65, -215.5), to: point(88, 65), expected: "NO_PATH_IN_MEMORY", allowed: ["walk", "step", "drop"],
    },
  ] as const) {
    await t.test(name, async t => {
      const overrides = from.y === 65.5
        ? [blockStateObservation(point(86, 64), "oak_fence"), blockStateObservation(point(87, 64), "stone")]
        : [];
      const { harness, searchInput } = await terrain(t, from, state, overrides);
      const result = await harness.memory.searchRouteCandidate({
        ...searchInput, target: to, allowed, minY: 65, maxY: 65.5,
        arrival: { kind: "exact", coordinates: "cell" },
        corridor: { origin: from, bearing: { x: 1, z: 0 }, maxLateral: 0.1, minAlong: 0, maxAlong: 3 },
      });
      assert.equal(result.status, expected, result.reason);
      if (expected === "FOUND") {
        assert.ok(result.transitions.length > 0);
        assert.equal(result.transitions[0]?.kind, from.y === 65.5 ? "drop" : "walk");
      } else {
        assert.deepEqual(result.transitions, []);
      }
    });
  }
});

test("fractional source height cannot produce an empty cell-near route to a different surface", async t => {
  const { harness, searchInput } = await terrain(t, perched, pos => pos.y <= 64 ? "stone" : "air", [eastFence]);
  for (const radius of [0.4, 0.75]) {
    const result = await harness.memory.searchRouteCandidate({
      ...searchInput, target: point(87, 65),
      arrival: { kind: "near", coordinates: "cell", radius }, goalMetric: "3d",
    });
    assert.equal(result.status, "FOUND", result.reason);
    assert.equal(result.transitions.length, 1, "radius " + radius);
    assert.equal(result.transitions[0]?.kind, "drop");
    assert.deepEqual(result.points.at(-1), point(87.5, 65, -215.5));
  }
  const raw = await harness.memory.searchRouteCandidate({
    ...searchInput, target: point(87, 65), calibrate: false,
    arrival: { kind: "near", coordinates: "cell", radius: 0.4 }, goalMetric: "3d",
  });
  assert.ok(raw.status !== "FOUND" || raw.transitions.length > 0, raw.reason);
  const sameSurface = await harness.memory.searchRouteCandidate({
    ...searchInput, target: perched,
    arrival: { kind: "near", coordinates: "cell", radius: 0.4 }, goalMetric: "3d",
  });
  assert.equal(sameSurface.status, "FOUND", sameSurface.reason);
  assert.equal(sameSurface.transitions.length, 0);
});

test("live sub-cell drop verification accounts for support, obstruction and evidence", async t => {
  const from = point(87.06, 64.5, -215.56);
  const to = point(87.5, 64, -215.5);
  const fence = blockStateObservation(point(86, 63), "acacia_fence", { east: "true" });
  for (const row of [
    { name: "current support across section boundary", extra: [], status: "OPEN", reason: undefined },
    { name: "open gate cannot support the source", extra: [blockStateObservation(point(86, 63), "oak_fence_gate",
      { facing: "east", open: "true" })], status: "BLOCKED", reason: "missing_support" },
    { name: "start support needs positive overlap", extra: [blockStateObservation(point(86, 63), "acacia_fence")],
      status: "BLOCKED", reason: "missing_support" },
    { name: "blocked body sweep", extra: [blockStateObservation(point(87, 65), "stone")], status: "BLOCKED", reason: "collision" },
    { name: "lava in swept body", extra: [blockStateObservation(point(87, 65), "lava")], status: "BLOCKED", reason: "lava_contact" },
    { name: "water in swept body", extra: [blockStateObservation(point(87, 65), "water")], status: "BLOCKED", reason: "water_contact" },
    { name: "unobserved headroom", extra: [blockStateObservation(point(87, 65), null)], status: "UNKNOWN", reason: "unobserved" },
    { name: "source fence not observed", extra: [blockStateObservation(point(86, 63), null)], status: "UNKNOWN", reason: "unobserved" },
    { name: "incomplete headroom", extra: [blockObservation(point(87, 65), "stone", { observedAt: NAVIGATION_NOW })],
      status: "INCOMPLETE", reason: "incomplete_state" },
    { name: "stale start fence", extra: [], status: "STALE", reason: "stale" },
    { name: "landing floor absent", extra: [blockStateObservation(point(87, 63), "air")], status: "BLOCKED", reason: "missing_support" },
  ] as const) {
    await t.test(row.name, async t => {
      const { harness, searchInput, observations } = await terrain(t, from, pos => pos.y < 64 ? "stone" : "air", [fence, ...row.extra]);
      let memory = harness.memory;
      if (row.status === "STALE") {
        await memory.checkpoint();
        await memory.close();
        const reopened = createMinecraftSpatialMemory({
          ...harness.config, sessionId: "dismount-stale-fence", staleRestoredEvidence: true,
        });
        await reopened.initialize();
        const capturedAt = NAVIGATION_NOW + 1_000;
        await reopened.ingestSnapshot(snapshotOf(observations.filter(entry => entry !== fence)
          .map(entry => Object.freeze({ ...entry, observedAt: capturedAt })), { capturedAt }));
        memory = reopened;
      }
      const result = await memory.verifyRouteTransition({
        ...searchInput, kind: "drop", from, to,
      }).finally(async () => {
        if (memory !== harness.memory) await memory.close();
      });
      assert.equal(result.status, row.status, JSON.stringify(result.reasons));
      assert.equal(result.reasons[0]?.kind, row.reason);
      if (row.status === "OPEN") {
        assert.ok(result.dependencies.some(dep => dep.section.sy === 3 && dep.residency === "resident"));
        assert.ok(result.dependencies.some(dep => dep.section.sy === 4 && dep.residency === "resident"));
        assert.deepEqual(result.hazards.map(hazard => hazard.kind), ["fall"]);
      }
    });
  }
});

test("travel preserves its destination and refuses an unauthorized fence edit", async t => {
  const start = point(86.5, 65, -215.5);
  const target = { kind: "cell" as const, position: point(88, 65) };
  const { navigation, walks, pulses } = await terrain(t, start, ({ x, y, z }) => {
    if (y === 64 && x === 87 && z === -216) return "oak_fence";
    if (y <= 64) return "stone";
    const adjacentWall = Math.abs(x - 86) + Math.abs(z + 216) === 1 && x !== 87;
    return adjacentWall ? "stone" : "air";
  });
  const result = await navigation.travelTo({
    delegationId: "enclosed", target, allowedModes: ["walk", "step", "drop"],
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "NO_PATH", result.summary);
  assert.deepEqual(result.originalTarget, target);
  assert.deepEqual(result.lastPosition, start);
  assert.deepEqual(result.actions, []);
  assert.deepEqual(result.evidence.operationIds, []);
  assert.equal(walks.length + pulses.length, 0);
});

test("travel attributes missing support to the measured start rather than the destination", async t => {
  const start = point(86.5, 65.5, -215.5);
  const target = { kind: "cell" as const, position: point(87, 65) };
  const { navigation } = await terrain(t, start, pos => pos.y === 64 ? "stone" : "air");
  const result = await navigation.travelTo({
    delegationId: "missing-start-support", target, arrival: { kind: "exact" },
  });
  assert.equal(result.status, "NO_PATH", result.summary);
  assert.match(result.summary, /no standable support beneath start position \(86,65,-216\)/);
  assert.doesNotMatch(result.summary, /bridgeItems/);
  assert.deepEqual(result.originalTarget, target);
  assert.deepEqual(result.actions, []);
});

test("a fence start can walk onto a slab at the same observed feet height", async t => {
  const start = point(86.5, 65.5, -215.5);
  const to = point(87.5, 65.5, -215.5);
  const { harness, searchInput } = await terrain(t, start, pos => pos.y <= 64 ? "stone" : "air", [
    blockStateObservation(point(86, 64), "oak_fence", { east: "true" }),
    blockStateObservation(point(87, 65), "oak_slab", { type: "bottom", waterlogged: "false" }),
  ]);
  const route = await harness.memory.searchRouteCandidate({
    ...searchInput, target: to, allowed: ["walk"], arrival: { kind: "exact" },
  });
  assert.equal(route.status, "FOUND", route.reason);
  assert.equal(route.transitions.length, 1);
  assert.equal(route.transitions[0]?.kind, "walk");
  const verified = await harness.memory.verifyRouteTransition({ ...searchInput, kind: "walk", from: start, to });
  assert.equal(verified.status, "OPEN", JSON.stringify(verified.reasons));
});

test("a confirmed destination gap retains the bridge authorization hint", async t => {
  const start = point(86.5, 65, -215.5);
  const target = { kind: "cell" as const, position: point(88, 65) };
  const { navigation } = await terrain(t, start, ({ x, y, z }) => {
    if (x === 87 && z === -216) return "air";
    if (y === 64) return "stone";
    const wall = y >= 65 && Math.abs(x - 86) + Math.abs(z + 216) === 1 && x !== 87;
    return wall ? "stone" : "air";
  });
  const result = await navigation.travelTo({
    delegationId: "destination-gap", target, allowedModes: ["walk", "step", "drop"], arrival: { kind: "exact" },
  });
  assert.equal(result.status, "NO_PATH", result.summary);
  assert.match(result.summary, /missing support at \(87,64,-216\)/);
  assert.match(result.summary, /bridgeItems/);
  assert.deepEqual(result.evidence.operationIds, []);
});

test("a fence-lip drop requires the delegated drop mode", async t => {
  const target = { kind: "cell" as const, position: point(87, 65) };
  const { navigation, walks, pulses } = await terrain(t, perched, pos => pos.y <= 64 ? "stone" : "air", [eastFence]);
  const result = await navigation.travelTo({
    delegationId: "walk-only-fence-lip", target, allowedModes: ["walk"], arrival: { kind: "exact" },
  });
  assert.notEqual(result.status, "ARRIVED", result.summary);
  assert.notEqual(result.stopReason, "unexpected_found", result.summary);
  assert.deepEqual(result.originalTarget, target);
  assert.deepEqual(result.lastPosition, perched);
  assert.equal(walks.length + pulses.length, 0);
});
