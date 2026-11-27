import assert from "node:assert/strict";
import test from "node:test";

import type { MinecraftMineCellActionRequest } from "../src/actions/types.ts";
import {
  attemptAuthorizedLocalEdit,
  normalizeNavigationEditAuthorization,
} from "../src/navigation/edit-assist.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import { planWalkWindow } from "../src/navigation/segment.ts";
import type {
  MinecraftRouteBoundary,
  MinecraftRouteSearchResult,
  MinecraftRouteTransition,
} from "../src/spatial/navigation-types.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
  NAVIGATION_BODY,
  NAVIGATION_NOW,
} from "./fixtures/navigation-fixtures.ts";

const feet = { x: 0.5, y: 64, z: 0.5 };

test("local edit checks the headroom swept when entering a one-block drop", async (t) => {
  const boundary: MinecraftRouteBoundary = {
    status: "BLOCKED", reason: "blocked",
    from: feet, to: { x: 1.5, y: 63, z: 0.5 },
  };
  for (const row of [
    { name: "clears drop entry", block: "dirt", dig: true, edits: 1 },
    { name: "dig denied", block: "dirt", dig: false, edits: 0, reason: /dig is not authorized/ },
    { name: "protected block", block: "bedrock", dig: true, edits: 0, reason: /protected block bedrock/ },
    { name: "hazardous block", block: "magma_block", dig: true, edits: 0, reason: /hazard.*magma_block/ },
    { name: "lava exposure", block: "dirt", dig: true, lava: true, edits: 0, reason: /adjacent lava/ },
    { name: "unknown headroom", block: null, dig: true, edits: 0, reason: /not fully observed/ },
    { name: "insufficient budget", block: "dirt", dig: true, blockedFeet: true, edits: 0, reason: /exceeds remaining edit budget/ },
  ]) {
    await t.test(row.name, async () => {
      const live = createCapabilityBody({
        position: feet,
        blockAt: (x, y, z) => {
          if (x === 1 && z === 0) {
            if (y === 65) return row.block;
            if (y === 66 && row.lava) return "lava";
            if (y === 63 && row.blockedFeet) return "dirt";
          }
          return y <= 62 ? "stone" : "air";
        },
      });
      const walker = createFakeBody({ position: feet });
      const auth = normalizeNavigationEditAuthorization({
        dig: row.dig, place: !row.dig, bridgeItems: ["cobblestone"], maxEdits: 1,
      });
      assert.ok(typeof auth === "object" && auth !== null);
      const outcome = await attemptAuthorizedLocalEdit({
        body: {
          ...walker,
          readBlocks: live.readBlocks,
          actions: { ...walker.actions, mineCell: live.actions.mineCell },
        },
        snapshot: live.captureSnapshot(), feet, boundary, auth, remainingEdits: 1,
      });
      assert.equal(outcome.editsSpent, row.edits, outcome.diagnostic ?? undefined);
      assert.equal(outcome.applied, row.edits > 0);
      if (row.reason !== undefined) assert.match(outcome.diagnostic ?? "", row.reason);
      assert.deepEqual(live.calls, row.edits === 1 ? ["mine:1,65,0"] : []);
    });
  }
});

test("travel uses live local edits when no stance boundary was reported", async (t) => {
  const diagonal = { x: 1.5, y: 64, z: 1.5 };
  for (const row of [
    { name: "budget-limited search", stalled: "BUDGET_EXHAUSTED", block: "dirt", dig: true, edited: true },
    { name: "no route in memory", stalled: "NO_PATH_IN_MEMORY", block: "dirt", dig: true, edited: true },
    { name: "diagonal cell target", stalled: "NO_PATH_IN_MEMORY", block: "dirt", dig: true, edited: true, cell: true },
    { name: "dig denied", stalled: "NO_PATH_IN_MEMORY", block: "dirt", dig: false, edited: false },
    { name: "pickaxe available but unauthorized", stalled: "NO_PATH_IN_MEMORY", block: "stone", dig: true, edited: false },
    { name: "immediate step already clear", stalled: "NO_PATH_IN_MEMORY", block: "air", dig: true, edited: false },
  ] as const) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      await harness.observe(flatWorldObservations({
        minX: -2, maxX: 3, minZ: -2, maxZ: 3, floorY: 63, airTop: 68,
      }));
      const walker = createFakeBody({ position: feet });
      const live = createCapabilityBody({
        position: feet,
        slots: [{ slot: 36, name: "iron_pickaxe", count: 1 }],
        blockAt: (x, y, z) => y === 63 ? "stone" : x === 1 && y === 64 && z === 1 ? row.block : "air",
      });
      const ceilings: (number | undefined)[] = [];
      const tools: MinecraftMineCellActionRequest["tool"][] = [];
      const actions = {
        ...walker.actions,
        async mineCell(request: MinecraftMineCellActionRequest) {
          tools.push(request.tool);
          return live.actions.mineCell(request);
        },
        equip: live.actions.equip,
      };
      const navigation = createMinecraftNavigation({
        body: {
          ...walker,
          readBlocks: live.readBlocks,
          captureSnapshot(options) {
            const snapshot = walker.captureSnapshot(options);
            const inventory = live.captureSnapshot().observations.filter(
              (fact) => fact.key.startsWith("inventory.") || fact.key === "self.held_item"
            );
            return { ...snapshot, observations: [...snapshot.observations, ...inventory] };
          },
          actions,
        },
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            ceilings.push(request.maxY);
            const result = await harness.memory.searchRouteCandidate(request);
            if (live.calls.includes("mine:1,64,1") || (row.block === "air" && ceilings.length > 1)) return result;
            return {
              ...result, status: row.stalled, reason: "no_path",
              budget: row.stalled === "BUDGET_EXHAUSTED" ? "time" : null,
              boundaries: [], prefix: null, transitions: [],
            };
          },
        },
        now: () => NAVIGATION_NOW,
      });
      const result = await navigation.travelTo({
        delegationId: row.name,
        target: "cell" in row
          ? { kind: "cell", position: { x: 1, y: 64, z: 1 } }
          : { kind: "feet", position: diagonal },
        arrival: { kind: "exact" },
        allowedModes: ["walk"],
        editAuthorization: row.dig
          ? { dig: true, maxEdits: 1 }
          : { place: true, bridgeItems: ["cobblestone"], maxEdits: 1 },
        budget: { maxSearchRuns: 2 },
      });
      assert.equal(result.status === "ARRIVED", row.edited || row.block === "air", result.summary);
      assert.deepEqual(ceilings, row.edited ? [68, 68] : [68, undefined]);
      assert.deepEqual(live.calls, row.edited ? ["mine:1,64,1"] : []);
      assert.deepEqual(tools, row.edited ? [undefined] : []);
    });
  }
});

test("travel skips uphill search prefixes and executes complete routes over the same stairs", async (t) => {
  const target = { x: 4.5, y: 64, z: 0.5 };
  const solid = (x: number, y: number) => y < 64 + ([0, 1, 2, 1, 0][x] ?? 0);
  for (const row of [
    { name: "partial initial search", mode: "partial", arrival: { kind: "exact" }, dispatch: false },
    { name: "partial near-target anchor", mode: "anchored", arrival: { kind: "near", radius: 1 }, dispatch: false },
    { name: "partial capless search", mode: "capless", arrival: { kind: "exact" }, dispatch: false },
    { name: "complete route", mode: "complete", arrival: { kind: "exact" }, dispatch: true },
    { name: "sub-2s segment budget preserves exact caller deadline", mode: "complete", arrival: { kind: "exact" }, dispatch: true, segmentMs: 900, duration: 900, timeout: 900 },
    { name: "settling time fits a tight wall budget", mode: "complete", arrival: { kind: "exact" }, dispatch: true, wallMs: 2_400, duration: 1_400, timeout: 2_400 },
    { name: "capless search finds the complete route", mode: "fallback", arrival: { kind: "exact" }, dispatch: true },
    { name: "one completed stair step survives partial timeout", mode: "timeout", arrival: { kind: "exact" }, dispatch: true },
  ] as const) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const observations = [];
      for (let x = -2; x <= 6; x += 1) {
        for (let z = -2; z <= 2; z += 1) {
          for (let y = 61; y <= 70; y += 1) {
            observations.push(blockStateObservation({ x, y, z }, solid(x, y) ? "stone" : "air"));
          }
        }
      }
      await harness.observe(observations);
      const body = createFakeBody({ position: feet, solid });
      const searches: (number | undefined)[] = [];
      const windows: { duration?: number; timeout?: number }[] = [];
      const navigation = createMinecraftNavigation({
        body: {
          ...body,
          actions: {
            ...body.actions,
            async walkWaypoints(request) {
              windows.push({ duration: request.maxDurationMs, timeout: request.timeoutMs });
              if (row.mode !== "timeout" || windows.length !== 1) {
                return body.actions.walkWaypoints(request);
              }
              const receipt = await body.actions.walkWaypoints({
                ...request, waypoints: request.waypoints.slice(0, 1), nextWindow: undefined,
              });
              return {
                ...receipt, status: "partial", stopReason: "timeout",
                waypointProgress: { reached: 1, total: request.waypoints.length },
              };
            },
          },
        },
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request): Promise<MinecraftRouteSearchResult> {
            searches.push(request.maxY);
            const result = await harness.memory.searchRouteCandidate(request);
            const initialEmpty =
              searches.length === 1 &&
              (row.mode === "fallback" || row.mode === "capless");
            if (
              row.mode === "complete" || row.mode === "timeout" ||
              (row.mode === "fallback" && searches.length > 1)
            ) return result;
            if (initialEmpty) {
              return {
                ...result, status: "NO_PATH_IN_MEMORY", reason: "no_path",
                transitions: [], boundaries: [], prefix: null,
              };
            }
            assert.equal(result.status, "FOUND", result.reason);
            const transitions = result.transitions.slice(0, 2);
            const endpoint = transitions[1]!.to;
            assert.equal(endpoint.y, 66, "fixture must climb above the travel prefix guard");
            return {
              ...result, status: "NO_PATH_IN_MEMORY", reason: "no_path",
              transitions: [], boundaries: [],
              prefix: {
                endpoint, points: [feet, transitions[0]!.to, endpoint], transitions,
                distanceToTarget: 3, atTarget: false, atStart: false,
              },
            };
          },
        },
        now: () => NAVIGATION_NOW,
        continuousElevation: true,
      });
      const withEdit = row.mode === "fallback" || row.mode === "capless";
      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: row.mode === "anchored" ? { ...target, y: 63 } : target },
        arrival: row.arrival,
        allowedModes: ["walk", "step", "drop"],
        ...(withEdit ? { editAuthorization: { dig: true, maxEdits: 1 } } : {}),
        budget: {
          maxSearchRuns: 2,
          perSegmentTimeoutMs: "segmentMs" in row ? row.segmentMs : 5_000,
          maxWallTimeMs: "wallMs" in row ? row.wallMs : 10_000,
        },
      });
      if (row.dispatch) {
        assert.equal(result.status, "ARRIVED", result.summary);
        assert.deepEqual(windows[0], "duration" in row
          ? { duration: row.duration, timeout: row.timeout }
          : { duration: 4_000, timeout: 5_000 }
        );
      } else {
        assert.match(result.diagnostics.join("\n"), /skipped upward partial prefix to y=66 above max\(current,target\) y=64/);
        assert.deepEqual(windows, []);
        assert.deepEqual(result.lastPosition, feet);
      }
      if (withEdit) assert.deepEqual(searches, [68, undefined]);
      if (row.mode === "anchored") assert.equal(searches.length, 1);
      if (row.mode === "timeout") {
        assert.equal(result.segments[0]?.stopReason, "timeout");
        assert.equal(result.segments[0]?.measuredTo?.y, 65);
        assert.ok(windows.length >= 2);
      }
    });
  }
});

test("travel stop details prefer a neighboring blocker over a four-block drop", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const target = { x: 4.5, y: 59, z: 0.5 };
  const body = createFakeBody({ position: feet, solid: (x, y) => y === (x === 4 ? 58 : 63) });
  const navigation = createMinecraftNavigation({
    body,
    spatial: {
      ...harness.memory,
      async searchRouteCandidate(request) {
        const result = await harness.memory.searchRouteCandidate(request);
        return {
          ...result, status: "NO_PATH_IN_MEMORY", reason: "no_path", transitions: [], prefix: null,
          boundaries: [
            { from: feet, to: { x: 1.5, y: 60, z: 0.5 }, status: "BLOCKED", reason: "pit collision" },
            { from: feet, to: { x: -0.5, y: 65, z: 1.5 }, status: "BLOCKED", reason: "local headroom collision" },
          ],
        };
      },
    },
    now: () => NAVIGATION_NOW,
  });
  const result = await navigation.travelTo({
    delegationId: "neighboring-blocker",
    target: { kind: "feet", position: target },
    arrival: { kind: "exact" },
  });
  assert.equal(result.status, "NO_PATH", result.summary);
  assert.match(result.summary, /BLOCKED: local headroom collision/);
  assert.equal(result.actions.length, 0);
});

test("walk windows cap jumps and still fill the cell allowance on flat ground", async (t) => {
  for (const row of [
    { name: "ascending staircase", kinds: Array<MinecraftRouteTransition["kind"]>(10).fill("step"), cells: 6, steps: 6 },
    { name: "flat walk", kinds: Array<MinecraftRouteTransition["kind"]>(10).fill("walk"), cells: 8, steps: 0 },
    { name: "flat waypoint after six steps", kinds: ["step", "step", "step", "step", "step", "step", "walk", "step"] as const, cells: 7, steps: 6 },
  ]) {
    await t.test(row.name, () => {
      let previous = feet;
      const transitions = row.kinds.map((kind): MinecraftRouteTransition => {
        const to = {
          x: previous.x + 1,
          y: previous.y + (kind === "step" ? 1 : 0),
          z: previous.z,
        };
        const transition = { kind, from: previous, to, cost: 1, hazards: [] };
        previous = to;
        return transition;
      });
      const plan = planWalkWindow({ transitions }, feet, 10, 8, { allowElevationSteps: true });
      assert.equal(plan?.cells, row.cells);
      assert.equal(plan?.waypoints?.length, row.cells);
      assert.equal(plan?.transitions.filter((transition) => transition.kind === "step").length, row.steps);
    });
  }
});

test("spatial search enforces the caller's feet-Y envelope", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const observations = [];
  for (let x = -2; x <= 3; x += 1) {
    for (let z = -2; z <= 2; z += 1) {
      for (let y = 60; y <= 69; y += 1) {
        const open = z === 0 && (x === 0 && y >= 64 || x === 1 && y >= 65);
        observations.push(blockStateObservation({ x, y, z }, open ? "air" : "stone"));
      }
    }
  }
  await harness.observe(observations);
  const request = {
    dim: "overworld",
    body: NAVIGATION_BODY,
    rules: harness.rules,
    target: { x: 1.5, y: 65, z: 0.5 },
    arrival: { kind: "exact" as const },
    clock: () => NAVIGATION_NOW,
  };
  for (const row of [
    { name: "stair fits under the ceiling", maxY: 65, status: "FOUND" },
    { name: "stair exceeds the ceiling", maxY: 64, status: "NO_PATH_IN_MEMORY", reason: "ascent_limit" },
    { name: "inverted envelope", minY: 65, maxY: 64, error: "minY must be at most maxY" },
    { name: "non-finite ceiling", maxY: Infinity, error: "maxY must be a finite number" },
  ]) {
    await t.test(row.name, async () => {
      const search = harness.memory.searchRouteCandidate({
        ...request, minY: row.minY, maxY: row.maxY,
      });
      if (row.error !== undefined) {
        await assert.rejects(search, { code: "invalid_request", message: row.error });
      } else {
        const result = await search;
        assert.equal(result.status, row.status, result.reason);
        if (row.reason !== undefined) assert.equal(result.reason, row.reason);
      }
    });
  }
});
