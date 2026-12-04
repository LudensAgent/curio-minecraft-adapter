import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { AIR_BLOCKS, FLUID_BLOCKS } from "../src/capabilities/observe.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";

import {
  NAVIGATION_BODY, NAVIGATION_DIM, NAVIGATION_NOW,
  blockStateObservation, createNavigationHarness,
} from "./fixtures/navigation-fixtures.ts";

const bridgeStart = { x: 0.5, y: 63, z: 0.5 };
const bridgeTip = { x: 7.5, y: 63, z: 0.5 };
const pondEdge = { x: 8.5, y: 63, z: 0.5 };

async function observeArea(
  t: TestContext,
  blockAt: (x: number, y: number, z: number) => string,
  maxX: number,
) {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const observations = [];
  for (let x = -2; x <= maxX; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      for (let y = 58; y <= 68; y += 1) {
        observations.push(blockStateObservation({ x, y, z }, blockAt(x, y, z)));
      }
    }
  }
  await harness.observe(observations);
  return harness;
}

test("a bridge-tip route reports surface water and the horizontal missing support", async (t) => {
  const harness = await observeArea(t, (x, y, z) => {
    if (x >= 0 && x <= 7 && y === 62 && z === 0) return "stone";
    if ((x >= 8 || Math.abs(z) === 1) && y >= 59 && y <= 62) {
      return y === 62 ? "water" : y === 59 ? "dirt" : "tall_seagrass";
    }
    return "air";
  }, 12);

  for (const feet of [bridgeStart, bridgeTip]) {
    const route = await harness.memory.searchRouteCandidate({
      dim: NAVIGATION_DIM,
      body: { ...NAVIGATION_BODY, feet },
      target: pondEdge,
      rules: harness.rules,
      allowed: ["walk", "drop"],
      arrival: { kind: "exact" },
      clock: () => NAVIGATION_NOW,
    });
    assert.equal(route.status, "NO_PATH_IN_MEMORY", route.reason);
    assert.ok([...(route.prefix?.transitions ?? []), ...route.transitions].every(
      ({ kind }) => kind !== "drop",
    ), JSON.stringify(route.prefix));
    assert.match(route.reason, /^route enters water at \(8,62,0\)/, JSON.stringify({ feet, reason: route.reason }));
    assert.match(route.reason, /move\.swim/);
    assert.match(route.reason, /boat: item\.use \+ vehicle\.mount \+ vehicle\.drive/);
    assert.match(route.reason, /bridging/);
    assert.ok(route.reason.indexOf("vehicle.drive") < 120, route.reason);
    if (feet === bridgeStart) {
      assert.deepEqual(route.prefix?.endpoint, bridgeTip);
      assert.match(route.prefix.knownBlockerAhead?.reason ?? "", /^route enters water at \(8,62,0\)/);
    }
    assert.ok(route.boundaries.some(({ from, to, status, reason }) =>
      status === "BLOCKED" && reason.includes("in destination cell") &&
      from.x === bridgeTip.x && from.y === bridgeTip.y && from.z === bridgeTip.z &&
      to.x === pondEdge.x && to.y === pondEdge.y && to.z === pondEdge.z
    ), JSON.stringify(route.boundaries));
  }
});

test("route search and transition verification reject contact along land movements", async (t) => {
  const dropTo = { x: 1.5, y: 60, z: 0.5 };
  const stepTo = { x: 1.5, y: 64, z: 0.5 };
  const walkTo = { x: 1.5, y: 63, z: 0.5 };
  const cases = [
    { kind: "drop", to: dropTo, block: "water", contact: { x: 1, y: 62, z: 0 }, hazard: "water" },
    { kind: "drop", to: dropTo, block: "lava", contact: { x: 1, y: 62, z: 0 }, hazard: "lava" },
    { kind: "drop", to: dropTo, block: "lava", contact: { x: 1, y: 62, z: 0 }, hazard: "lava", submerged: true },
    { kind: "drop", to: dropTo, block: "fire", contact: { x: 1, y: 64, z: 0 }, hazard: "hazard" },
    { kind: "step", to: stepTo, block: "lava", contact: { x: 0, y: 65, z: 0 }, hazard: "lava" },
    { kind: "step", to: stepTo, block: "fire", contact: { x: 0, y: 65, z: 0 }, hazard: "hazard" },
    { kind: "step", to: stepTo, block: "water", contact: { x: 0, y: 65, z: 0 }, hazard: "water" },
    { kind: "step", to: stepTo, block: "water", contact: { x: 1, y: 65, z: 0 }, hazard: "water" },
    { kind: "walk", to: walkTo, block: "seagrass", contact: { x: 1, y: 63, z: 0 }, hazard: "water" },
    { kind: "walk", to: walkTo, block: "kelp", contact: { x: 1, y: 64, z: 0 }, hazard: "water" },
    { kind: "drop", to: dropTo, block: "seagrass", contact: { x: 1, y: 60, z: 0 }, hazard: "water" },
    { kind: "drop", to: dropTo, block: "kelp_plant", contact: { x: 1, y: 61, z: 0 }, hazard: "water" },
  ] as const;
  for (const row of cases) {
    const { kind, to, block, contact, hazard } = row;
    const submerged = "submerged" in row;
    await t.test(`${kind} through ${block} at (${contact.x},${contact.y},${contact.z})${submerged ? " with a submerged landing" : ""}`, async (t) => {
      const harness = await observeArea(t, (x, y, z) => {
        if (x === contact.x && z === contact.z && (y === contact.y || (submerged && y === 61))) return block;
        if (z === 0 && ((x === 0 && y === 62) || (x === 1 && y === to.y - 1))) return "stone";
        return "air";
      }, 3);
      const request = {
        dim: NAVIGATION_DIM,
        body: { ...NAVIGATION_BODY, feet: bridgeStart },
        rules: harness.rules,
        clock: () => NAVIGATION_NOW,
      };
      const route = await harness.memory.searchRouteCandidate({
        ...request,
        target: to,
        allowed: [kind],
        arrival: { kind: "exact" },
      });
      const verdict = await harness.memory.verifyRouteTransition({ ...request, kind, from: bridgeStart, to });
      assert.equal(verdict.status, "BLOCKED", JSON.stringify(verdict.reasons));
      assert.equal(verdict.executable, false);
      assert.deepEqual(verdict.reasons, [{
        kind: `${hazard}_contact`,
        detail: `${kind} intersects ${hazard === "water" ? "water" : block}`,
        cells: [contact],
      }]);
      assert.equal(route.status, "NO_PATH_IN_MEMORY", route.reason);
      assert.ok(route.boundaries.some(({ status, evidenceCells, reason }) =>
        status === "BLOCKED" && reason.startsWith(`route enters ${hazard === "water" ? "water" : block}`) &&
        evidenceCells?.some(({ x, y, z }) => x === contact.x && y === contact.y && z === contact.z)
      ), JSON.stringify(route.boundaries));
    });
  }
});

test("frontier probing prefers dry ground over hazardous stances", async (t) => {
  for (const { block, y } of [
    { block: "seagrass", y: 63 },
    { block: "water", y: 64 },
    { block: "fire", y: 63 },
    { block: "magma_block", y: 62 },
  ]) {
    await t.test(block, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      await harness.observe([1, 2, 3].flatMap(x =>
        [62, 63, 64].map(level => blockStateObservation(
          { x, y: level, z: 0 },
          x === 3 && level === y ? block : level === 62 ? "stone" : "air",
        ))
      ));
      const result = await harness.memory.probeRouteFrontier({
        dim: NAVIGATION_DIM,
        origin: bridgeStart,
        bearing: { x: 1, z: 0 },
        maxLateral: 0,
        maxAlong: 4,
        anchorY: 63,
        from: bridgeStart,
        shapeProvider: harness.rules.shapeProvider,
        clock: () => NAVIGATION_NOW,
      });
      assert.deepEqual(result.frontier?.cell, { x: 2, y: 63, z: 0 }, result.reason);
      assert.ok(result.scan.knownBlocked >= 1, JSON.stringify(result.scan));
    });
  }
});

async function createCoordinator(t: TestContext, blockAt: (x: number, y: number, z: number) => string) {
  const harness = await observeArea(t, blockAt, 16);
  const live = createCapabilityBody({
    position: bridgeTip,
    blockAt,
    slots: [{ slot: 36, name: "dirt", count: 8 }],
  });
  const solid = (x: number, y: number, z: number) => {
    const { block } = live.readBlocks([{ x, y, z }]).facts[0]!;
    return block !== null && !AIR_BLOCKS.has(block) && !FLUID_BLOCKS.has(block);
  };
  const walker = createFakeBody({ position: bridgeTip, solid });
  let observedAt = NAVIGATION_NOW;
  const navigation = createMinecraftNavigation({
    body: {
      ...walker,
      readBlocks: live.readBlocks,
      captureSnapshot(request) {
        const snapshot = walker.captureSnapshot(request);
        observedAt += 1;
        const inventory = live.captureSnapshot().observations.filter(fact => fact.key.startsWith("inventory."));
        const blocks = snapshot.observations.map(fact => {
          if (fact.subject.kind !== "block") return fact;
          const { position } = fact.subject;
          const block = live.readBlocks([position]).facts[0]?.block ?? null;
          return blockStateObservation(position, block, {}, { key: fact.key, observedAt });
        });
        return { ...snapshot, capturedAt: observedAt, observations: [...blocks, ...inventory] };
      },
      actions: { ...walker.actions, placeCell: live.actions.placeCell },
    },
    spatial: harness.memory,
    now: () => observedAt,
  });
  return { navigation, live };
}

test("authorized exploration and travel bridge across deep and shallow aquatic plants", async (t) => {
  const cases = [
    { operation: "explore", depth: 3 },
    { operation: "travel", depth: 3 },
    { operation: "explore", depth: 1 },
    { operation: "travel", depth: 1 },
  ] as const;
  for (const { operation, depth } of cases) {
    await t.test(`${operation} over a ${depth}-block-deep pond`, async (t) => {
      const blockAt = (x: number, y: number, z: number) => {
        if (x < 8 || x >= 12) return z === 0 && y === 62 ? "stone" : "air";
        if (Math.abs(z) > 2 || y > 62 || y < 62 - depth) return "air";
        if (y === 62 - depth) return "dirt";
        if (depth === 1) return "seagrass";
        return y === 62 ? "water" : "tall_seagrass";
      };
      const { navigation, live } = await createCoordinator(t, blockAt);
      const request = {
        delegationId: `aquatic-bridge-${operation}-${depth}`,
        allowedModes: ["walk", "drop"] as const,
        editAuthorization: { place: true, placeItem: "dirt", maxEdits: 4 },
      };
      const result = operation === "explore"
        ? await navigation.exploreToward({
            ...request, direction: "E", distance: 5, maxLateral: 0.5, maxDescent: 5,
          })
        : await navigation.travelTo({
            ...request,
            target: { kind: "cell", position: { x: 12, y: 63, z: 0 } },
            arrival: { kind: "exact" },
          });
      assert.equal(result.status, operation === "explore" ? "STOPPED" : "ARRIVED", result.summary);
      if (result.taskKind === "explore") assert.equal(result.stopReason, "distance_met", result.summary);
      assert.equal(result.lastPosition?.y, 63, result.summary);
      assert.equal(Math.floor(result.lastPosition?.x ?? 0), 12, result.summary);
      assert.deepEqual(result.segments.filter(segment => segment.kind === "drop"), []);
      assert.deepEqual(live.calls.filter(call => call.startsWith("place:")), [
        "place:8,62,0", "place:9,62,0", "place:10,62,0", "place:11,62,0",
      ]);
      const placed = live.readBlocks([8, 9, 10, 11].map(x => ({ x, y: 62, z: 0 }))).facts;
      assert.deepEqual(placed.map(fact => fact.block), ["dirt", "dirt", "dirt", "dirt"]);
    });
  }
});

test("travel reports aquatic plants occupying the exact standing target", async (t) => {
  const { navigation } = await createCoordinator(t, (x, y, z) => {
    if (x === 8 && y === 63 && z === 0) return "seagrass";
    return y === 62 ? "stone" : "air";
  });
  const result = await navigation.travelTo({
    delegationId: "submerged-standing-target",
    target: { kind: "cell", position: { x: 8, y: 63, z: 0 } },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "NO_PATH", result.summary);
  assert.match(result.summary, /TARGET_OCCUPIED: target cell \(8,63,0\) is occupied by seagrass/);
  assert.deepEqual(result.segments, []);
});
