import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { AIR_BLOCKS, FLUID_BLOCKS } from "../src/capabilities/observe.ts";
import { COMPASS_BEARINGS } from "../src/navigation/coordinates.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import type { MinecraftBlockPosition } from "../src/perception/snapshot.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  blockStateObservation,
  createNavigationHarness,
  NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";

const pillar = { x: -160, y: 53, z: -151 };
const offCenterFeet = { x: -159.70, y: 54, z: -150.15 };
const centeredFeet = { x: -159.5, y: 54, z: -150.5 };
const neighborOffsets = [
  [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0],
] as const;

async function createBridgeHarness(t: TestContext, options: {
  start: MinecraftBlockPosition;
  item: string;
  itemCount?: number;
  omitSearchBoundaries?: boolean;
  interruptedWalk?: "advance" | "stall";
  floorAt?: (x: number, z: number) => string;
}) {
  const spatial = await createNavigationHarness();
  t.after(() => spatial.dispose());
  const blockAt = (x: number, y: number, z: number) =>
    y !== pillar.y ? "air" :
      x === pillar.x && z === pillar.z ? "basalt" : options.floorAt?.(x, z) ?? "air";
  const live = createCapabilityBody({
    position: options.start, blockAt, slots: [{ slot: 36, name: options.item, count: options.itemCount ?? 24 }],
  });
  const solid = (x: number, y: number, z: number) => {
    const block = live.readBlocks([{ x, y, z }]).facts[0]?.block;
    return block != null && !AIR_BLOCKS.has(block) && !FLUID_BLOCKS.has(block);
  };
  const walker = createFakeBody({ position: options.start, solid });
  const observations = [];
  for (let x = pillar.x - 3; x <= pillar.x + 15; x += 1) {
    for (let z = pillar.z - 10; z <= pillar.z + 4; z += 1) {
      for (let y = pillar.y - 4; y <= pillar.y + 4; y += 1) {
        observations.push(blockStateObservation({ x, y, z }, blockAt(x, y, z)));
      }
    }
  }
  await spatial.observe(observations);

  const placements: { position: MinecraftBlockPosition; item: string }[] = [];
  const rejectedPlacements: string[] = [];
  let edgeStops = 0;
  let observedAt = NAVIGATION_NOW;
  const navigation = createMinecraftNavigation({
    body: {
      ...walker,
      readBlocks(positions) {
        assert.ok(positions.length <= 32, `readBlocks exceeded 32 cells: ${positions.length}`);
        return live.readBlocks(positions);
      },
      captureSnapshot(request) {
        const snapshot = walker.captureSnapshot(request);
        observedAt += 1;
        const inventory = live.captureSnapshot().observations.filter(fact =>
          fact.key.startsWith("inventory.")
        );
        const blocks = snapshot.observations.map(fact => {
          if (fact.subject.kind !== "block") return fact;
          const position = fact.subject.position;
          const block = live.readBlocks([position]).facts[0]?.block ?? null;
          return blockStateObservation(position, block, {}, { key: fact.key, observedAt });
        });
        return { ...snapshot, capturedAt: observedAt, observations: [...blocks, ...inventory] };
      },
      actions: {
        ...walker.actions,
        async placeCell(request) {
          const { position, item } = request;
          const { x, y, z } = position;
          const support = neighborOffsets.flatMap(([dx, dy, dz]) =>
            solid(x + dx, y + dy, z + dz) ? [{ dx, dy, dz }] : []
          )[0];
          const feet = walker.position;
          let rejection: string | undefined;
          if (support === undefined) {
            rejection = "support_not_solid";
          } else if (support.dy === 0) {
            const lateral = support.dx !== 0 ? Math.abs(feet.z - z - 0.5) : Math.abs(feet.x - x - 0.5);
            if (request.sneak !== true || lateral > 0.35 + 1e-9) rejection = "place_alignment";
          }
          if (rejection !== undefined) {
            rejectedPlacements.push(rejection);
            const receipt = await live.actions.placeCell({ ...request, signal: AbortSignal.abort() });
            return { ...receipt, status: "rejected", stopReason: rejection, summary: rejection };
          }
          const receipt = await live.actions.placeCell(request);
          if (receipt.status === "completed") {
            placements.push({ position, item });
            if (support !== undefined && support.dy === 0 &&
                x + support.dx === Math.floor(feet.x) && z + support.dz === Math.floor(feet.z)) {
              // Placement leaves the body 0.05 blocks inside the new bridge cell.
              walker.setPosition({
                x: support.dx === 0 ? feet.x : x + 0.5 + 0.45 * support.dx,
                y: feet.y,
                z: support.dz === 0 ? feet.z : z + 0.5 + 0.45 * support.dz,
              });
            }
          }
          return receipt;
        },
        async walkWaypoints(request) {
          if (options.interruptedWalk === undefined) return walker.actions.walkWaypoints(request);
          const advances = options.interruptedWalk === "advance";
          const receipt = await walker.actions.walkWaypoints({
            ...request,
            waypoints: [advances ? request.waypoints[0]! : walker.position],
            nextWindow: undefined,
          });
          return {
            ...receipt,
            status: "partial",
            stopReason: "not_grounded",
            waypointProgress: { reached: advances ? 1 : 0, total: request.waypoints.length },
          };
        },
        async moveStep(request) {
          const start = walker.position;
          const direction = COMPASS_BEARINGS[request.direction];
          // Check the floor 0.70 blocks ahead after the first 0.25 blocks of movement.
          const cliffAhead = !solid(
            Math.floor(start.x + direction.x * 0.95),
            Math.floor(start.y) - 1,
            Math.floor(start.z + direction.z * 0.95),
          );
          if (!cliffAhead) return walker.actions.moveStep(request);
          edgeStops += 1;
          const receipt = await walker.actions.moveStep({ ...request, distance: 0.25 });
          return { ...receipt, status: "partial", stopReason: "edge" };
        },
      },
    },
    spatial: options.omitSearchBoundaries ? {
      ...spatial.memory,
      async searchRouteCandidate(request) {
        const candidate = await spatial.memory.searchRouteCandidate(request);
        return { ...candidate, boundaries: [] };
      },
    } : spatial.memory,
    now: () => observedAt,
  });
  return { navigation, placements, rejectedPlacements, get edgeStops() { return edgeStops; } };
}

test("exploration bridges within its bearing and edit authorization", async (t) => {
  for (const row of [
    {
      name: "eastward sweep from an off-center pillar", start: offCenterFeet,
      direction: "E", distance: 12, maxLateral: 1, item: "basalt",
      authorization: { place: true, bridgeItems: ["basalt"], maxEdits: 16 },
      status: "STOPPED", stopReason: "distance_met", placements: 12,
    },
    {
      name: "diagonal sweep over air", start: centeredFeet,
      direction: "NE", distance: 8, maxLateral: 3, item: "netherrack",
      authorization: { place: true, bridgeItems: ["netherrack"], maxEdits: 16 },
      status: "STOPPED", stopReason: "distance_met",
    },
    {
      name: "no edit authorization", start: centeredFeet,
      direction: "E", distance: 10, maxLateral: 1, item: "basalt",
      authorization: undefined,
      status: "BLOCKED", placements: 0,
    },
    {
      name: "three-edit budget", start: centeredFeet,
      direction: "E", distance: 10, maxLateral: 1, item: "basalt",
      authorization: { place: true, bridgeItems: ["basalt"], maxEdits: 3 },
      status: "BUDGET_EXHAUSTED", stopReason: "edit_budget_exhausted", placements: 3,
    },
  ] as const) {
    await t.test(row.name, async (t) => {
      const bridge = await createBridgeHarness(t, row);
      const result = await bridge.navigation.exploreToward({
        delegationId: row.name,
        direction: row.direction,
        distance: row.distance,
        maxLateral: row.maxLateral,
        editAuthorization: row.authorization,
      });
      assert.equal(result.status, row.status, result.summary);
      if ("stopReason" in row) assert.equal(result.stopReason, row.stopReason, result.summary);
      if ("placements" in row) {
        assert.equal(bridge.placements.length, row.placements, result.summary);
      } else {
        assert.ok(bridge.placements.length <= row.authorization.maxEdits, result.summary);
      }
      assert.deepEqual(bridge.rejectedPlacements, []);
      assert.equal(bridge.edgeStops, 0);
      assert.ok(result.segments.every(segment => segment.kind !== "jump"), JSON.stringify(result.segments));
      const bearing = COMPASS_BEARINGS[row.direction];
      assert.ok(result.segments.every(({ kind, from, expectedTo }) => kind !== "walk" ||
        (expectedTo.x - from.x) * bearing.x + (expectedTo.z - from.z) * bearing.z >= -1e-6),
      JSON.stringify(result.segments));
      let previous = pillar;
      for (const { position, item } of bridge.placements) {
        assert.equal(item, row.item);
        assert.equal(position.y, pillar.y);
        assert.equal(Math.abs(position.x - previous.x) + Math.abs(position.z - previous.z), 1);
        previous = position;
      }
      if (row.direction === "NE") {
        assert.ok(previous.x > pillar.x && previous.z < pillar.z, result.summary);
      }
    });
  }
});

test("travel bridges to a platform within the caller's edit authorization", async (t) => {
  for (const row of [
    {
      name: "diagonal platform over air",
      target: { x: -153, y: 54, z: -154 },
      floorAt: (x: number, z: number) => x >= -153 && z <= -154 ? "basalt" : "air",
      authorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 14 },
    },
    {
      name: "six blocks of surface lava using placeItem",
      target: { x: -153, y: 54, z: -151 },
      floorAt: (x: number) => x >= -153 ? "basalt" : x > -160 ? "lava" : "air",
      authorization: { place: true, placeItem: "cobblestone", maxEdits: 8 },
      allowedModes: ["walk"],
    },
  ] as const) {
    await t.test(row.name, async (t) => {
      const bridge = await createBridgeHarness(t, { ...row, start: centeredFeet, item: "cobblestone" });
      const result = await bridge.navigation.travelTo({
        delegationId: row.name,
        target: { kind: "cell", position: row.target },
        arrival: { kind: "exact" },
        ...("allowedModes" in row ? { allowedModes: row.allowedModes } : {}),
        editAuthorization: row.authorization,
      });
      assert.equal(result.status, "ARRIVED", result.summary);
      assert.ok(bridge.placements.length > 0 && bridge.placements.length <= row.authorization.maxEdits);
      if ("placeItem" in row.authorization) assert.equal(bridge.placements.length, 6);
      assert.ok(bridge.placements.every(({ item }) => item === "cobblestone"));
      assert.deepEqual(bridge.rejectedPlacements, []);
      assert.ok(result.segments.every(segment => segment.kind !== "jump"), JSON.stringify(result.segments));
      const dx = row.target.x + 0.5 - centeredFeet.x;
      const dz = row.target.z + 0.5 - centeredFeet.z;
      assert.ok(result.segments.every(({ kind, from, expectedTo }) => kind !== "walk" ||
        (expectedTo.x - from.x) * dx + (expectedTo.z - from.z) * dz >= -1e-6),
      JSON.stringify(result.segments));
      if ("placeItem" in row.authorization) assert.equal(bridge.edgeStops, 0);
    });
  }
});

test("diagonal travel with no reported boundary tries its primary cardinal bridge first", async (t) => {
  const bridge = await createBridgeHarness(t, {
    start: centeredFeet, item: "cobblestone", omitSearchBoundaries: true,
  });
  const result = await bridge.navigation.travelTo({
    delegationId: "diagonal fallback",
    target: { kind: "cell", position: { x: -153, y: 54, z: -154 } },
    arrival: { kind: "exact" },
    allowedModes: ["walk"],
    editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 1 },
  });
  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(result.stopReason, "edit_budget_exhausted", result.summary);
  assert.deepEqual(bridge.rejectedPlacements, []);
  assert.deepEqual(bridge.placements, [{ position: { x: -159, y: 53, z: -151 }, item: "cobblestone" }]);
});

test("execution replans renew after progress and stop when repeated at one stance", async (t) => {
  for (const row of [
    { interruptedWalk: "advance", status: "STOPPED", stopReason: "distance_met" },
    { interruptedWalk: "stall", status: "BLOCKED", stopReason: "not_grounded" },
  ] as const) {
    await t.test(row.interruptedWalk, async (t) => {
      const bridge = await createBridgeHarness(t, {
        ...row,
        start: centeredFeet,
        item: "basalt",
        floorAt: (_x, z) => z === pillar.z ? "basalt" : "air",
      });
      const result = await bridge.navigation.exploreToward({
        delegationId: `replans ${row.interruptedWalk}`,
        direction: "E",
        distance: 6,
        maxLateral: 1,
        allowedModes: ["walk"],
      });
      assert.equal(result.status, row.status, result.summary);
      assert.equal(result.stopReason, row.stopReason, result.summary);
      const interruptions = result.actions.filter(action => action.stopReason === "not_grounded");
      if (row.interruptedWalk === "advance") {
        assert.ok(interruptions.length > 3, result.summary);
      } else {
        assert.equal(interruptions.length, 3);
      }
      assert.deepEqual(bridge.placements, []);
    });
  }
});

test("E-EXP-03: wide water stops on the bank before exhausting the edit budget and never mines fluid", async (t) => {
  for (const maxEdits of [6, 12] as const) {
    await t.test(`maxEdits=${maxEdits}`, async () => {
      const bridge = await createBridgeHarness(t, {
        start: centeredFeet,
        item: "cobblestone",
        // 14 water cells ahead of the pillar, then a basalt bank.
        floorAt: (x) => x >= -145 ? "basalt" : x > -160 ? "water" : "air",
      });
      const result = await bridge.navigation.exploreToward({
        delegationId: `e-exp-03-water-${maxEdits}`,
        direction: "E",
        distance: 20,
        maxLateral: 1,
        editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits },
      });
      assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
      assert.equal(result.stopReason, "edit_budget_exhausted", result.summary);
      assert.ok(bridge.placements.length <= maxEdits, `${bridge.placements.length} placements`);
      assert.deepEqual(bridge.rejectedPlacements, []);
      assert.ok(
        !result.diagnostics.some((line) => line.includes("refused to mine fluid")),
        result.diagnostics.join("\n")
      );
      assert.ok(
        result.diagnostics.some((line) => line.includes("water_or_gap_exceeds_edit_budget")),
        result.diagnostics.join("\n")
      );
      assert.equal(result.lastPosition?.y, centeredFeet.y, "stays on solid ground");
      assert.ok((result.lastPosition?.x ?? -Infinity) > -161, "does not leave the near bank");
    });
  }

  await t.test("dry open-air wide chasm stops early once >=3 edits spent and gap exceeds remaining edits", async () => {
    const bridge = await createBridgeHarness(t, {
      start: centeredFeet,
      item: "cobblestone",
      // 14-block wide dry chasm ahead of the pillar.
      floorAt: (x) => x >= -145 ? "basalt" : "air",
    });
    const result = await bridge.navigation.exploreToward({
      delegationId: "e-exp-03-dry-chasm",
      direction: "E",
      distance: 20,
      maxLateral: 1,
      editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 6 },
    });
    assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
    assert.equal(result.stopReason, "edit_budget_exhausted", result.summary);
    assert.equal(bridge.placements.length, 3, "stops after 3 bridge steps once remaining 3 edits cannot cross");
    assert.ok(
      result.diagnostics.some((line) => line.includes("water_or_gap_exceeds_edit_budget")),
      result.diagnostics.join("\n")
    );
    assert.equal(result.lastPosition?.y, centeredFeet.y, "stops on solid bridge footing");
  });
});

test("wide open water stops on the bank even when maxEdits > 32, while narrow streams still bridge", async (t) => {
  for (const row of [
    {
      label: "explore_toward maxEdits=48 stops on bank for 14-block river with open_water_ahead",
      mode: "explore" as const,
      waterSpan: 14,
      distance: 20,
      maxEdits: 48,
      place: true,
      expectedStatus: "BLOCKED",
      expectedStopReason: "open_water_ahead",
      expectedBlocker: "water_barrier",
      expectedPlacements: 0,
      expectedSummaryPattern: /detail=edit_assist: open_water_ahead: observed 14 continuous water cell\(s\)/,
    },
    {
      label: "explore_toward maxEdits=48 stops on bank for 52-block ocean via chunked >32 readBlocks",
      mode: "explore" as const,
      waterSpan: 52,
      distance: 60,
      maxEdits: 48,
      place: true,
      expectedStatus: "BUDGET_EXHAUSTED",
      expectedStopReason: "edit_budget_exhausted",
      expectedBlocker: "water_barrier",
      expectedPlacements: 0,
      expectedSummaryPattern: /detail=edit_assist: water_or_gap_exceeds_edit_budget: observed 49 water\/unsupported/,
    },
    {
      label: "travel_to maxEdits=48 stops on bank for 14-block river with NO_PATH open_water_ahead",
      mode: "travel" as const,
      waterSpan: 14,
      distance: 16,
      maxEdits: 48,
      place: true,
      expectedStatus: "NO_PATH",
      expectedStopReason: "open_water_ahead",
      expectedBlocker: "water_barrier",
      expectedPlacements: 0,
      expectedSummaryPattern: /detail=edit_assist: open_water_ahead: observed 14 continuous water cell\(s\)/,
    },
    {
      label: "explore_toward maxEdits=48 bridges narrow 4-block creek cleanly",
      mode: "explore" as const,
      waterSpan: 4,
      distance: 6,
      maxEdits: 48,
      place: true,
      allowedModes: ["walk"] as const,
      expectedStatus: "STOPPED",
      expectedStopReason: "distance_met",
      expectedBlocker: undefined,
      expectedPlacements: 4,
      expectedSummaryPattern: /distance_met/,
    },
    {
      label: "negative autonomy: explore_toward with place=false never places blocks on narrow water",
      mode: "explore" as const,
      waterSpan: 4,
      distance: 6,
      maxEdits: 48,
      place: false,
      expectedStatus: "BLOCKED",
      expectedStopReason: "no_path_geometry",
      expectedBlocker: "cliff_or_void",
      expectedPlacements: 0,
      expectedSummaryPattern: /BLOCKED/,
    },
  ] as const) {
    await t.test(row.label, async () => {
      const bridge = await createBridgeHarness(t, {
        start: centeredFeet,
        item: "cobblestone",
        itemCount: 64,
        floorAt: (x) =>
          x > pillar.x && x <= pillar.x + row.waterSpan
            ? "water"
            : x > pillar.x + row.waterSpan
              ? "basalt"
              : "air",
      });
      const editAuthorization = row.place
        ? { place: true, bridgeItems: ["cobblestone"], maxEdits: row.maxEdits }
        : { dig: true, place: false, maxEdits: row.maxEdits };
      const allowedModes =
        "allowedModes" in row && row.allowedModes !== undefined
          ? [...row.allowedModes]
          : undefined;
      const result =
        row.mode === "explore"
          ? await bridge.navigation.exploreToward({
              delegationId: `wide-water-${row.label}`,
              direction: "E",
              distance: row.distance,
              maxLateral: 1,
              ...(allowedModes === undefined ? {} : { allowedModes }),
              editAuthorization,
            })
          : await bridge.navigation.travelTo({
              delegationId: `wide-water-${row.label}`,
              target: {
                kind: "feet",
                position: { x: pillar.x + row.waterSpan + 1, y: centeredFeet.y, z: pillar.z },
              },
              arrival: { kind: "near", radius: 1 },
              ...(allowedModes === undefined ? {} : { allowedModes }),
              editAuthorization,
            });
      assert.equal(result.status, row.expectedStatus, result.summary);
      assert.equal(result.stopReason, row.expectedStopReason, result.summary);
      assert.equal(result.blockerKind, row.expectedBlocker, result.summary);
      assert.equal(bridge.placements.length, row.expectedPlacements, result.summary);
      assert.match(result.summary, row.expectedSummaryPattern, result.summary);
      assert.equal(result.lastPosition?.y, centeredFeet.y, "stays on solid ground");
    });
  }

  await t.test("shoal water interrupted by a 1-block sandbar still triggers open_water_ahead with vehicle crossing facts", async () => {
    const bridge = await createBridgeHarness(t, {
      start: centeredFeet,
      item: "cobblestone",
      itemCount: 64,
      floorAt: (x) => {
        if (x === pillar.x + 5) return "sand";
        if (x > pillar.x && x <= pillar.x + 15) return "water";
        return x > pillar.x + 15 ? "basalt" : "air";
      },
    });
    const result = await bridge.navigation.exploreToward({
      delegationId: "wide-water-shoal",
      direction: "E",
      distance: 20,
      maxLateral: 1,
      editAuthorization: { place: true, bridgeItems: ["cobblestone"], maxEdits: 48 },
    });
    assert.equal(result.status, "BLOCKED", result.summary);
    assert.equal(result.stopReason, "open_water_ahead", result.summary);
    assert.equal(result.blockerKind, "water_barrier", result.summary);
    assert.equal(bridge.placements.length, 0, result.summary);
    assert.match(result.summary, /vehicle\.place\/mount\/drive/, result.summary);
    assert.doesNotMatch(result.summary, /authorize bridging gaps/, result.summary);
  });
});
