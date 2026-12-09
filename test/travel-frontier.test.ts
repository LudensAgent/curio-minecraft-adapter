import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { readContractDefinition, validateDataValue } from "@ludensagent/capabilities/validation/contracts";

import { createMinecraftBaseTemplates } from "../src/base/templates.ts";

import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";

test("travel reports measured frontier progress and requires authorization to complete there", async (t) => {
  const cases = [
    { name: "default", targetKind: "cell", targetX: 6, status: "NO_PATH", arrivedAt: undefined },
    { name: "explicit false", targetKind: "cell", targetX: 6, arrival: { kind: "exact", allowFrontier: false }, status: "NO_PATH", arrivedAt: undefined },
    { name: "near", targetKind: "cell", targetX: 7, arrival: { kind: "near", radius: 1, allowFrontier: true }, status: "ARRIVED", arrivedAt: "frontier" },
    { name: "exact", targetKind: "cell", targetX: 6, arrival: { kind: "exact", allowFrontier: true }, status: "ARRIVED", arrivedAt: "frontier" },
    { name: "reach-block", targetKind: "reach-block", targetX: 7, arrival: { kind: "reach-block", radius: 1, allowFrontier: true }, status: "ARRIVED", arrivedAt: "frontier" },
    { name: "reachable target", targetKind: "cell", targetX: 4, arrival: { kind: "exact", allowFrontier: true }, status: "ARRIVED", arrivedAt: "target" },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const wall = (x: number, y: number, z: number) => y >= 64 && (z !== 0 || x < 0 || x >= 6);
      await harness.observe(flatWorldObservations({
        minX: -1, maxX: 8, minZ: -1, maxZ: 1, floorY: 63, airTop: 68,
      }).map((observation) => {
        if (observation.subject.kind !== "block") return observation;
        const position = observation.subject.position;
        return wall(position.x, position.y, position.z)
          ? blockStateObservation(position, position.x === row.targetX && position.y === 64 && position.z === 0 ? "furnace" : "stone")
          : observation;
      }));
      const body = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        solid: (x, y, z) => y === 63 || wall(x, y, z),
      });
      const navigation = createMinecraftNavigation({
        body,
        spatial: harness.memory,
        now: () => NAVIGATION_NOW + 1,
      });
      const request = {
        delegationId: row.name,
        target: { kind: row.targetKind, position: { x: row.targetX, y: 64, z: 0 } },
        ...("arrival" in row ? { arrival: row.arrival } : {}),
      };
      const result = await navigation.travelTo(request);
      assert.equal(result.status, row.status, result.summary);
      assert.equal(result.arrivedAt, row.arrivedAt, result.summary);
      assert.ok(result.segments.length > 0, result.summary);
      assert.equal(Math.floor(result.lastPosition!.x), row.arrivedAt === "target" ? 4 : 5, result.summary);
      if (row.arrivedAt === "target") {
        assert.equal(result.stopReason, "arrived");
        assert.equal(result.nearestFrontier, null);
      } else {
        assert.deepEqual(result.nearestFrontier?.position, { x: 5, y: 64, z: 0 });
        assert.ok((result.nearestFrontier?.remainingDistance ?? 0) > 0);
        assert.match(result.summary, /segments=\d+(; arrivedAt=frontier)?; nearestFrontier=\(5,64,0\) rem=\d+(?:\.\d+)?m/);
        assert.equal(result.stopReason, row.arrivedAt === "frontier" ? "frontier_arrived" : "no_path_geometry");
      }
      if (row.arrivedAt === "frontier") {
        body.setPosition({ x: 0.5, y: 64, z: 0.5 });
        const unexpectedAction = () => assert.fail("travel must not dispatch a Base edit");
        const template = createMinecraftBaseTemplates({
          actions: { mineCell: unexpectedAction, placeCell: unexpectedAction, moveStep: unexpectedAction },
          navigation: () => navigation,
          environment: () => ({
            worldIdentity: "test",
            worldGeneration: "test",
            dimension: "overworld",
            sourceEpoch: 1,
            environmentRevision: "test",
            ownerId: "test",
          }),
        }).find(({ bindingKey }) => bindingKey === "minecraft-mineflayer/base/travel_to")!;
        const outcome = await template.invoke({
          operationId: `base-${row.name}`,
          inputs: { target: request.target, arrival: row.arrival },
          reservedEffects: [],
        });
        const contract = readContractDefinition(JSON.parse(await readFile(new URL(
          "../assets/contracts/minecraft-java-1.20.1/travel-to.output.contract.json", import.meta.url
        ), "utf8")), { id: "ludens.minecraft.java.contract.move.travel_to.output", version: "1" });
        validateDataValue(contract.output, outcome.output, "output");
        assert.equal(outcome.receipt.status, "completed", outcome.receipt.summary);
        assert.ok(outcome.output !== null && typeof outcome.output === "object" &&
          "arrivedAt" in outcome.output && "nearestFrontier" in outcome.output);
        assert.equal(outcome.output.arrivedAt, "frontier");
        assert.deepEqual(outcome.output.nearestFrontier, result.nearestFrontier);
      }
    });
  }
});

test("descending shaft frontier preserves a dip below target elevation and validates allowFrontier", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  // Descending staircase from (0,20,0) -> (5,15,0) -> (6,15,0), with enclosed furnace target at (8,16,0).
  const floorYAt = (x: number) => (x <= 0 ? 19 : x <= 5 ? 19 - x : 14);
  const isSolid = (x: number, y: number, z: number) => {
    if (z !== 0 || x < 0 || x > 9) return true;
    if (x >= 7) return true; // seals (8,16,0) while keeping (6,15,0) open at y=15..17
    return y <= floorYAt(x) || y >= floorYAt(x) + 4;
  };
  const observations = [];
  for (let x = -1; x <= 9; x += 1) {
    for (let z = -1; z <= 1; z += 1) {
      for (let y = 13; y <= 23; y += 1) {
        observations.push(blockStateObservation(
          { x, y, z },
          x === 8 && y === 16 && z === 0 ? "furnace" : isSolid(x, y, z) ? "stone" : "air"
        ));
      }
    }
  }
  await harness.observe(observations);
  const body = createFakeBody({ position: { x: 0.5, y: 20, z: 0.5 }, solid: isSolid });
  const navigation = createMinecraftNavigation({
    body,
    spatial: harness.memory,
    now: () => NAVIGATION_NOW + 1,
  });

  const invalid = await navigation.travelTo({
    delegationId: "invalid-allow-frontier",
    target: { kind: "cell", position: { x: 8, y: 16, z: 0 } },
    arrival: { kind: "exact", allowFrontier: "yes" as unknown as boolean },
  });
  assert.equal(invalid.status, "FAILED");
  assert.match(invalid.summary, /arrival\.allowFrontier must be boolean/);

  const result = await navigation.travelTo({
    delegationId: "descending-dip-frontier",
    target: { kind: "cell", position: { x: 8, y: 16, z: 0 } },
    arrival: { kind: "near", radius: 1, allowFrontier: true },
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(result.arrivedAt, "frontier", result.summary);
  assert.equal(result.stopReason, "frontier_arrived", result.summary);
  assert.deepEqual(result.nearestFrontier?.position, { x: 6, y: 15, z: 0 });
  assert.match(result.summary, /nearestFrontier=\(6,15,0\) rem=\d+(?:\.\d+)?m/);
});

test("physical route_oscillation reports closest physically reached stance rather than unreached search prefix", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const legs = [
    { x: 4.5, y: 64, z: 0.5 },
    { x: 0.5, y: 64, z: 0.5 },
    { x: 2.5, y: 64, z: 0.5 },
    { x: 0.5, y: 64, z: 0.5 },
    { x: 2.5, y: 64, z: 0.5 },
  ];
  let stepIndex = 0;
  const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 }, solid: (_x, y) => y <= 63 });
  const navigation = createMinecraftNavigation({
    body: {
      ...body,
      actions: {
        ...body.actions,
        moveStep: async (req) => {
          const res = await body.actions.moveStep(req);
          const leg = legs[stepIndex - 1];
          if (leg !== undefined) body.setPosition({ ...leg });
          return res;
        },
        walkWaypoints: async (req) => {
          const res = await body.actions.walkWaypoints(req);
          const leg = legs[stepIndex - 1];
          if (leg !== undefined) body.setPosition({ ...leg });
          return res;
        },
      },
    },
    spatial: {
      ...harness.memory,
      async searchRouteCandidate(request) {
        const from = request.body.feet;
        const targetLeg = legs[Math.min(stepIndex, legs.length - 1)]!;
        stepIndex += 1;
        const dx = Math.sign(targetLeg.x - from.x) || 1;
        const stepTo = { x: from.x + dx, y: 64, z: 0.5 };
        const base = await harness.memory.searchRouteCandidate(request);
        return {
          ...base,
          status: "BUDGET_EXHAUSTED",
          reason: "search node limit reached",
          points: [from],
          transitions: [],
          boundaries: [],
          prefix: {
            points: [from, stepTo],
            transitions: [{ kind: "walk", from, to: stepTo, cost: 1, hazards: [] }],
            endpoint: { x: 9.5, y: 64, z: 0.5 },
            distanceToTarget: 0.5,
            atTarget: false,
            atStart: false,
          },
        };
      },
      async verifyRouteTransition() {
        return { status: "OPEN", reasons: [], dependencies: [] };
      },
    },
    now: () => NAVIGATION_NOW + 1,
  });

  const result = await navigation.travelTo({
    delegationId: "oscillation-frontier-truth",
    target: { kind: "feet", position: { x: 10.5, y: 64, z: 0.5 } },
    arrival: { kind: "near", radius: 1 },
  });
  assert.equal(result.status, "PARTIAL", result.summary);
  assert.equal(result.stopReason, "route_oscillation", result.summary);
  assert.deepEqual(result.nearestFrontier?.position, { x: 4, y: 64, z: 0 });
  assert.doesNotMatch(result.summary, /nearestFrontier=\(9,64,0\)/);
});
