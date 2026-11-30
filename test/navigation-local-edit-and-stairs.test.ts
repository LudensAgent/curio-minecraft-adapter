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

test("INC-060: local edit clears safe multi-block drop chutes (stepDy in [-3, -2]) while rejecting unsafe drops and missing floors", async (t) => {
  const dropFeet = { x: 21.5, y: 18, z: -244.5 };
  const cases = [
    {
      label: "2-block drop clears overhanging stone headroom at y=fy+1",
      to: { x: 20.5, y: 16, z: -244.5 },
      blockerY: 19,
      blocker: "stone",
      floorBlock: "stone",
      dig: true,
      lavaNeighbor: false,
      wantApplied: true,
      wantEdits: 1,
      wantMined: ["mine:20,19,-245"],
      wantDiag: null as RegExp | null,
    },
    {
      label: "3-block drop clears chute deepslate at y=fy-1",
      to: { x: 20.5, y: 15, z: -244.5 },
      blockerY: 17,
      blocker: "deepslate",
      floorBlock: "deepslate",
      dig: true,
      lavaNeighbor: false,
      wantApplied: true,
      wantEdits: 1,
      wantMined: ["mine:20,17,-245"],
      wantDiag: null as RegExp | null,
    },
    {
      label: "negative: 4-block drop (fall damage) is rejected without mining",
      to: { x: 20.5, y: 14, z: -244.5 },
      blockerY: 19,
      blocker: "stone",
      floorBlock: "stone",
      dig: true,
      lavaNeighbor: false,
      wantApplied: false,
      wantEdits: 0,
      wantMined: [] as string[],
      wantDiag: /not a 1-block local step/i,
    },
    {
      label: "negative: 2-block drop with missing floor is rejected without bridging or mining",
      to: { x: 20.5, y: 16, z: -244.5 },
      blockerY: 19,
      blocker: "stone",
      floorBlock: "air",
      dig: true,
      placeItem: undefined as string | undefined,
      lavaNeighbor: false,
      wantApplied: false,
      wantEdits: 0,
      wantMined: [] as string[],
      wantDiag: /multi-block drop landing is missing floor support/i,
    },
    {
      label: "negative: 2-block drop onto fluid floor with placeItem set is rejected without bridging or mining",
      to: { x: 20.5, y: 16, z: -244.5 },
      blockerY: 19,
      blocker: "stone",
      floorBlock: "water",
      dig: true,
      placeItem: "cobblestone" as string | undefined,
      lavaNeighbor: false,
      wantApplied: false,
      wantEdits: 0,
      wantMined: [] as string[],
      wantDiag: /multi-block drop landing is missing floor support/i,
    },
    {
      label: "negative: 2-block drop with hazard magma_block in chute is rejected",
      to: { x: 20.5, y: 16, z: -244.5 },
      blockerY: 18,
      blocker: "magma_block",
      floorBlock: "stone",
      dig: true,
      lavaNeighbor: false,
      wantApplied: false,
      wantEdits: 0,
      wantMined: [] as string[],
      wantDiag: /hazardous block magma_block/i,
    },
    {
      label: "negative: 2-block drop with adjacent lava refuses mining when avoidHazards is true",
      to: { x: 20.5, y: 16, z: -244.5 },
      blockerY: 19,
      blocker: "stone",
      floorBlock: "stone",
      dig: true,
      lavaNeighbor: true,
      wantApplied: false,
      wantEdits: 0,
      wantMined: [] as string[],
      wantDiag: /adjacent lava/i,
    },
    {
      label: "negative: 2-block drop refuses mining when dig is not authorized",
      to: { x: 20.5, y: 16, z: -244.5 },
      blockerY: 19,
      blocker: "stone",
      floorBlock: "stone",
      dig: false,
      lavaNeighbor: false,
      wantApplied: false,
      wantEdits: 0,
      wantMined: [] as string[],
      wantDiag: /dig is not authorized/i,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const targetFloorY = Math.floor(row.to.y) - 1;
      const live = createCapabilityBody({
        position: dropFeet,
        slots: [{ slot: 36, name: "stone_pickaxe", count: 1 }],
        blockAt: (x, y, z) => {
          if (x === 20 && z === -245) {
            if (y === targetFloorY) return row.floorBlock;
            if (y === row.blockerY) return row.blocker;
            if (y === row.blockerY + 1 && row.lavaNeighbor) return "lava";
            return "air";
          }
          if (x === 21 && z === -245 && y === 17) return "stone";
          return "air";
        },
      });
      const walker = createFakeBody({ position: dropFeet });
      const auth = normalizeNavigationEditAuthorization({
        dig: row.dig,
        place: true,
        bridgeItems: ["cobblestone"],
        ...("placeItem" in row && row.placeItem !== undefined ? { placeItem: row.placeItem } : {}),
        maxEdits: 4,
        tool: { inventorySlot: 36, item: "stone_pickaxe" },
      });
      assert.ok(typeof auth === "object" && auth !== null);
      const outcome = await attemptAuthorizedLocalEdit({
        body: {
          ...walker,
          readBlocks: live.readBlocks,
          actions: { ...walker.actions, mineCell: live.actions.mineCell },
        },
        snapshot: live.captureSnapshot(),
        feet: dropFeet,
        boundary: {
          status: "BLOCKED",
          reason: `collision with ${row.blocker} at (20, ${row.blockerY}, -245)`,
          from: dropFeet,
          to: row.to,
        },
        mode: "drop",
        auth,
        remainingEdits: 4,
      });
      assert.equal(outcome.applied, row.wantApplied, outcome.diagnostic ?? undefined);
      assert.equal(outcome.editsSpent, row.wantEdits, outcome.diagnostic ?? undefined);
      assert.deepEqual(live.calls, [...row.wantMined]);
      if (row.wantDiag !== null) {
        assert.match(outcome.diagnostic ?? "", row.wantDiag);
      }
    });
  }
});

test("INC-060: coordinator clears reported safe 2-block drop obstruction when drop mode and dig are authorized", async (t) => {
  const dropFeet = { x: 21.5, y: 18, z: -244.5 };
  const dropTarget = { x: 20, y: 16, z: -245 };
  const cases = [
    {
      label: "drop mode authorized mines stone headroom (20,19,-245) and completes travel",
      allowedModes: ["walk", "step", "drop"] as const,
      wantStatus: "ARRIVED",
      wantEdits: 1,
      wantCalls: ["mine:20,19,-245"],
    },
    {
      label: "negative: drop mode disallowed never mines reported 2-block drop boundary",
      allowedModes: ["walk", "step"] as const,
      wantStatus: "NO_PATH",
      wantEdits: 0,
      wantCalls: [] as string[],
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const observations = [];
      for (let x = 19; x <= 22; x += 1) {
        for (let z = -246; z <= -244; z += 1) {
          for (let y = 14; y <= 21; y += 1) {
            let block = "stone";
            if (z === -245 && x === 21 && y >= 18 && y <= 20) block = "air";
            if (z === -245 && x === 20 && y >= 16 && y <= 18) block = "air";
            observations.push(blockStateObservation({ x, y, z }, block));
          }
        }
      }
      await harness.observe(observations);
      let cleared = false;
      let clock = NAVIGATION_NOW + 1_000;
      const worldBlockAt = (x: number, y: number, z: number): string => {
        if (x === 20 && z === -245) {
          if (y <= 15) return "stone";
          if (y === 19) return cleared ? "air" : "stone";
          return "air";
        }
        if (x === 21 && z === -245 && y <= 17) return "stone";
        return "air";
      };
      const live = createCapabilityBody({
        position: dropFeet,
        slots: [{ slot: 36, name: "stone_pickaxe", count: 1 }],
        blockAt: worldBlockAt,
      });
      const walker = createFakeBody({
        position: dropFeet,
        solid: (x, y, z) => (x === 21 && z === -245 && y <= 17) || (x === 20 && z === -245 && y <= 15),
      });
      const origMine = live.actions.mineCell;
      const nav = createMinecraftNavigation({
        body: {
          ...walker,
          captureSnapshot(options) {
            clock += 100;
            const snapshot = walker.captureSnapshot(options);
            const liveSnap = live.captureSnapshot(options);
            const inventory = liveSnap.observations.filter(
              (fact) => fact.key.startsWith("inventory.") || fact.key === "self.held_item"
            );
            const sampled = (options?.sampleCells ?? []).map((cell) => ({
              ...blockStateObservation(cell, worldBlockAt(cell.x, cell.y, cell.z)),
              observedAt: clock,
            }));
            return {
              ...snapshot,
              capturedAt: clock,
              observations: [...snapshot.observations, ...inventory, ...sampled],
            };
          },
          readBlocks: live.readBlocks,
          actions: {
            ...walker.actions,
            mineCell: async (req: MinecraftMineCellActionRequest) => {
              const receipt = await origMine(req);
              if (receipt.status === "completed") cleared = true;
              return receipt;
            },
          },
        },
        spatial: harness.memory,
        now: () => clock,
      });
      const res = await nav.travelTo({
        delegationId: `inc-060-${row.wantStatus}`,
        target: { kind: "cell", position: dropTarget },
        arrival: { kind: "near", radius: 1 },
        allowedModes: [...row.allowedModes],
        editAuthorization: {
          dig: true,
          maxEdits: 4,
          tool: { inventorySlot: 36, item: "stone_pickaxe" },
        },
        budget: { maxSearchRuns: 4 },
      });
      assert.equal(res.status, row.wantStatus, res.summary);
      if (row.wantEdits > 0) {
        assert.match(res.summary, new RegExp(`edits=${row.wantEdits}`), res.summary);
      } else {
        assert.doesNotMatch(res.summary, /edits=/, res.summary);
      }
      assert.deepEqual(live.calls, [...row.wantCalls]);
    });
  }
});

test("INC-069: authorized local edit clears auto-step ceiling block at (tx,ty+2,tz) and refuses when unauthorized", async (t) => {
  const startFeet = { x: -7.5, y: 32.875, z: -55.5 };
  const targetCell = { x: -6, y: 33, z: -56 };
  const ceilingCell = { x: -7, y: 35, z: -56 };
  const cases = [
    {
      label: "authorized dig clears (-7,35,-56) netherrack and arrives across soul_sand -> netherrack",
      editAuthorization: {
        dig: true,
        maxEdits: 4,
        tool: { inventorySlot: 36, item: "diamond_pickaxe" },
      },
      wantStatus: "ARRIVED" as const,
      wantEdits: 1,
      wantCalls: ["mine:-7,35,-56"],
    },
    {
      label: "negative autonomy: without editAuthorization reports NO_PATH with (-7, 35, -56) blocker and 0 edits",
      editAuthorization: undefined,
      wantStatus: "NO_PATH" as const,
      wantEdits: 0,
      wantCalls: [],
      wantMatch: /collision with netherrack at \(-7, 35, -56\) during auto-step ceiling clearance/,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      let cleared = false;
      const worldBlockAt = (x: number, y: number, z: number): string => {
        if (y <= 31) return "netherrack";
        if (y === 32) {
          if (x === -8 && z === -56) return "soul_sand";
          return "netherrack";
        }
        // Seal z=-57, z=-55 and x=-9 so the only route east is (-8,32.875,-56) -> (-7,33,-56)
        if (z === -57 || z === -55 || x === -9) return "netherrack";
        if (x === ceilingCell.x && y === ceilingCell.y && z === ceilingCell.z) {
          return cleared ? "air" : "netherrack";
        }
        return "air";
      };
      const observations = [];
      for (let x = -9; x <= -5; x += 1) {
        for (let z = -57; z <= -55; z += 1) {
          for (let y = 31; y <= 36; y += 1) {
            observations.push(blockStateObservation({ x, y, z }, worldBlockAt(x, y, z)));
          }
        }
      }
      await harness.observe(observations);
      let clock = NAVIGATION_NOW + 1_000;
      const live = createCapabilityBody({
        position: startFeet,
        slots: [{ slot: 36, name: "diamond_pickaxe", count: 1 }],
        blockAt: worldBlockAt,
      });
      const walker = createFakeBody({
        position: startFeet,
        solid: (x, y, z) => worldBlockAt(x, y, z) !== "air",
      });
      const origMine = live.actions.mineCell;
      const nav = createMinecraftNavigation({
        body: {
          ...walker,
          captureSnapshot(options) {
            clock += 100;
            const snapshot = walker.captureSnapshot(options);
            const liveSnap = live.captureSnapshot(options);
            const inventory = liveSnap.observations.filter(
              (fact) => fact.key.startsWith("inventory.") || fact.key === "self.held_item"
            );
            const sampled = (options?.sampleCells ?? []).map((cell) => ({
              ...blockStateObservation(cell, worldBlockAt(cell.x, cell.y, cell.z)),
              observedAt: clock,
            }));
            return {
              ...snapshot,
              capturedAt: clock,
              observations: [...snapshot.observations, ...inventory, ...sampled],
            };
          },
          readBlocks: live.readBlocks,
          actions: {
            ...walker.actions,
            mineCell: async (req: MinecraftMineCellActionRequest) => {
              const receipt = await origMine(req);
              if (receipt.status === "completed") cleared = true;
              return receipt;
            },
          },
        },
        spatial: harness.memory,
        now: () => clock,
      });
      const res = await nav.travelTo({
        delegationId: `inc-069-${row.wantStatus}`,
        target: { kind: "cell", position: targetCell },
        arrival: { kind: "exact" },
        allowedModes: ["walk", "step", "drop"],
        ...(row.editAuthorization === undefined ? {} : { editAuthorization: row.editAuthorization }),
        budget: { maxSearchRuns: 4 },
      });
      assert.equal(res.status, row.wantStatus, res.summary);
      if (row.wantEdits > 0) {
        assert.match(res.summary, new RegExp(`edits=${row.wantEdits}`), res.summary);
      } else {
        assert.doesNotMatch(res.summary, /edits=/, res.summary);
      }
      if ("wantMatch" in row && row.wantMatch !== undefined) {
        assert.match(res.summary, row.wantMatch, res.summary);
      }
      assert.deepEqual(live.calls, [...row.wantCalls]);
    });
  }
});

test("INC-072: coordinator uses re-anchored walkWaypoints instead of fixed-distance moveStep when off-cell stance would overshoot a bridge end into void", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  const solidFloor = new Set(["14,54,-169", "14,54,-170", "14,54,-171"]);
  const blockAt = (x: number, y: number, z: number) =>
    solidFloor.has(`${x},${y},${z}`) ? "cobbled_deepslate" : "air";
  const observations = [];
  for (let x = 13; x <= 15; x += 1) {
    for (let z = -173; z <= -168; z += 1) {
      for (let y = 52; y <= 57; y += 1) {
        observations.push(blockStateObservation({ x, y, z }, blockAt(x, y, z)));
      }
    }
  }
  await harness.observe(observations);

  // Start at (14.5, 55, -168.5) targeting (14.5, 55, -170.5); segment 1 stops
  // partial at the exact R81 bridge-edge stance (14.51, 55, -170.24), leaving
  // 1 retained transition (-170 -> -171) above void at -172.
  let clock = NAVIGATION_NOW + 1_000;
  let walkCalls = 0;
  let moveStepCalls = 0;
  const walker = createFakeBody({
    position: { x: 14.5, y: 55, z: -168.5 },
    solid: (x, y, z) => blockAt(x, y, z) !== "air",
  });
  const nav = createMinecraftNavigation({
    body: {
      ...walker,
      captureSnapshot(options) {
        clock += 100;
        const snap = walker.captureSnapshot(options);
        const sampled = (options?.sampleCells ?? []).map((cell) => ({
          ...blockStateObservation(cell, blockAt(cell.x, cell.y, cell.z)),
          observedAt: clock,
        }));
        return {
          ...snap,
          capturedAt: clock,
          observations: [...snap.observations, ...sampled],
        };
      },
      actions: {
        ...walker.actions,
        walkWaypoints: async (req) => {
          walkCalls += 1;
          const base = await walker.actions.walkWaypoints(req);
          if (walkCalls === 1) {
            walker.setPosition({ x: 14.51, y: 55, z: -170.24 });
            return {
              ...base,
              status: "partial",
              stopReason: "time_limit",
              summary: "walk_waypoints 1/2 reached; stop=time_limit",
              waypointProgress: { reached: 1, total: req.waypoints.length },
            };
          }
          const last = req.waypoints[req.waypoints.length - 1]!;
          assert.equal(Math.floor(last.z), -171, `waypoint overshot bridge end into void: ${JSON.stringify(last)}`);
          walker.setPosition({ ...last });
          return {
            ...base,
            status: "completed",
            stopReason: null,
            summary: `walk_waypoints ${req.waypoints.length}/${req.waypoints.length} reached`,
            waypointProgress: { reached: req.waypoints.length, total: req.waypoints.length },
          };
        },
        moveStep: async (req) => {
          moveStepCalls += 1;
          const base = await walker.actions.moveStep(req);
          if (req.direction === "N" && Math.floor(walker.position.z - req.distance) <= -172) {
            return {
              ...base,
              status: "failed",
              stopReason: "edge",
              summary: "move_step N requested 1.00; observed 0.10; stop=edge; support(14,54,-172)=air",
            };
          }
          return base;
        },
      },
    },
    spatial: harness.memory,
    now: () => clock,
  });

  const res = await nav.travelTo({
    delegationId: "inc-072-bridge-end",
    target: { kind: "feet", position: { x: 14.5, y: 55, z: -170.5 } },
    arrival: { kind: "near", radius: 0.1 },
    allowedModes: ["walk"],
  });
  assert.equal(res.status, "ARRIVED", res.summary);
  assert.equal(moveStepCalls, 0, `expected 0 moveStep overshoot calls, got ${moveStepCalls}`);
  assert.ok(walkCalls >= 2, `expected re-anchored walkWaypoints on segment 2, got ${walkCalls}`);
});

test("INC-074: coordinator validates settled stance before single-cell moveStep to prevent bridge-end void overshoot", async (t) => {
  const cases = [
    {
      name: "coasted into target bridge cell during verifyPlan",
      startZ: -59.95,
      driftZ: -60.19,
      repeatDrift: false,
      loseGround: false,
      goOffline: false,
      expectedStatus: "ARRIVED",
      expectedStopReason: "arrived",
      expectedMoveStepCalls: 0,
      expectedMinReplans: 0,
    },
    {
      name: "tiny 0.04m drift crosses cell boundary before void",
      startZ: -59.98,
      driftZ: -60.02,
      repeatDrift: false,
      loseGround: false,
      goOffline: false,
      expectedStatus: "ARRIVED",
      expectedStopReason: "arrived",
      expectedMoveStepCalls: 0,
      expectedMinReplans: 0,
    },
    {
      name: "drifted backward > 0.05m before moveStep replans from settled feet",
      startZ: -59.5,
      driftZ: -59.3,
      repeatDrift: false,
      loseGround: false,
      goOffline: false,
      expectedStatus: "ARRIVED",
      expectedStopReason: "arrived",
      expectedMoveStepCalls: 1,
      expectedMinReplans: 1,
    },
    {
      name: "repeated drift fails closed with stale_walk_window",
      startZ: -59.5,
      driftZ: -59.3,
      repeatDrift: true,
      loseGround: false,
      goOffline: false,
      expectedStatus: "BLOCKED",
      expectedStopReason: "stale_walk_window",
      expectedMoveStepCalls: 0,
      expectedMinReplans: 1,
    },
    {
      name: "lost ground during verifyPlan fails closed with not_grounded",
      startZ: -59.5,
      driftZ: null as number | null,
      repeatDrift: false,
      loseGround: true,
      goOffline: false,
      expectedStatus: "BLOCKED",
      expectedStopReason: "not_grounded",
      expectedMoveStepCalls: 0,
      expectedMinReplans: 0,
    },
    {
      name: "offline during verifyPlan fails closed with measure_unavailable",
      startZ: -59.5,
      driftZ: null as number | null,
      repeatDrift: false,
      loseGround: false,
      goOffline: true,
      expectedStatus: "UNAVAILABLE",
      expectedStopReason: "measure_unavailable",
      expectedMoveStepCalls: 0,
      expectedMinReplans: 0,
    },
    {
      name: "static stance dispatches moveStep normally",
      startZ: -59.5,
      driftZ: null as number | null,
      repeatDrift: false,
      loseGround: false,
      goOffline: false,
      expectedStatus: "ARRIVED",
      expectedStopReason: "arrived",
      expectedMoveStepCalls: 1,
      expectedMinReplans: 0,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (sub) => {
      const harness = await createNavigationHarness();
      sub.after(() => harness.dispose());

      // Exact R84 Nether bridge geometry: cobblestone at (29,58,-60) and (29,58,-61),
      // void at (29,58,-62) and beyond.
      const blockAt = (x: number, y: number, z: number): string =>
        x === 29 && y === 58 && (z === -60 || z === -61) ? "cobblestone" : "air";
      const observations = [];
      for (let x = 28; x <= 30; x += 1) {
        for (let z = -63; z <= -59; z += 1) {
          for (let y = 56; y <= 61; y += 1) {
            observations.push(blockStateObservation({ x, y, z }, blockAt(x, y, z)));
          }
        }
      }
      await harness.observe(observations);

      let clock = NAVIGATION_NOW + 1_000;
      let verifiedCount = 0;
      let appliedDriftCount = 0;
      let moveStepCalls = 0;
      let grounded = true;
      let offline = false;
      const walker = createFakeBody({
        position: { x: 29.5, y: 59, z: row.startZ },
        solid: (x, y, z) => blockAt(x, y, z) !== "air",
        get grounded() {
          return grounded;
        },
      });

      const nav = createMinecraftNavigation({
        body: {
          ...walker,
          captureSnapshot(options) {
            clock += 100;
            const snap = walker.captureSnapshot(options);
            const sampled = (options?.sampleCells ?? []).map((cell) => ({
              ...blockStateObservation(cell, blockAt(cell.x, cell.y, cell.z)),
              observedAt: clock,
            }));
            return {
              ...snap,
              onlineState: offline ? "offline" : snap.onlineState,
              capturedAt: clock,
              observations: [...snap.observations, ...sampled],
            };
          },
          actions: {
            ...walker.actions,
            moveStep: async (req) => {
              moveStepCalls += 1;
              const startZ = walker.position.z;
              if (req.direction === "N" && Math.floor(startZ - req.distance) <= -62) {
                walker.setPosition({ x: 29.5, y: 59, z: startZ - 0.25 });
                const base = await walker.actions.moveStep({ ...req, distance: 0.01 });
                return {
                  ...base,
                  status: "partial",
                  stopReason: "edge",
                  summary: "move_step N requested 1.00; observed 0.25; lateral=0.00; stop=edge; ahead(29,59,-62)=air, support(29,58,-62)=air",
                };
              }
              return walker.actions.moveStep(req);
            },
          },
        },
        spatial: {
          ...harness.memory,
          async verifyRouteTransition(request) {
            const verdict = await harness.memory.verifyRouteTransition(request);
            verifiedCount += 1;
            if (verifiedCount > appliedDriftCount) {
              if (row.loseGround) {
                grounded = false;
              } else if (row.goOffline) {
                offline = true;
              } else if (row.driftZ !== null && (row.repeatDrift || appliedDriftCount === 0)) {
                const nextZ = row.repeatDrift
                  ? row.driftZ + appliedDriftCount * 0.12
                  : row.driftZ;
                walker.setPosition({ x: 29.5, y: 59, z: nextZ });
              }
              appliedDriftCount = verifiedCount;
            }
            return verdict;
          },
        },
        now: () => clock,
      });

      const res = await nav.travelTo({
        delegationId: `inc-074-${row.name}`,
        target: { kind: "cell", position: { x: 29, y: 59, z: -61 } },
        arrival: { kind: "near", radius: 0.45 },
        allowedModes: ["walk"],
      });
      assert.equal(res.status, row.expectedStatus, `[${row.name}] ${res.summary}`);
      assert.equal(res.stopReason, row.expectedStopReason, `[${row.name}] ${res.summary}`);
      assert.equal(
        moveStepCalls,
        row.expectedMoveStepCalls,
        `[${row.name}] expected ${row.expectedMoveStepCalls} moveStep calls, got ${moveStepCalls}`
      );
      assert.ok(
        res.budget.used.replans >= row.expectedMinReplans,
        `[${row.name}] expected replans >= ${row.expectedMinReplans}, got ${res.budget.used.replans}`
      );
    });
  }
});
