import assert from "node:assert/strict";
import test from "node:test";

import { AIR_BLOCKS, FLUID_BLOCKS } from "../src/capabilities/observe.ts";
import { DEFAULT_NAVIGATION_LIMITS } from "../src/navigation/budget.ts";
import { createMinecraftNavigation } from "../src/navigation/index.ts";
import {
  createMinecraftNavigationRules,
  minecraftCollisionShapeProvider,
} from "../src/navigation/rules.ts";
import { planSegment, segmentUnsupportedReason } from "../src/navigation/segment.ts";
import type { MinecraftBlockPosition } from "../src/perception/snapshot.ts";
import { DEFAULT_SPATIAL_RESIDENCY_LIMITS } from "../src/spatial/memory.ts";
import type { MinecraftRouteSearchRequest, MinecraftRouteTransition } from "../src/spatial/navigation-types.ts";
import { prepareSections, type SpatialReadRuntime } from "../src/spatial/read.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";
import { createFakeBody } from "./fixtures/navigation-body.ts";
import {
  NAVIGATION_NOW,
  blockStateObservation,
  createNavigationHarness,
  flatWorldObservations,
} from "./fixtures/navigation-fixtures.ts";

test("localBox widens on INSUFFICIENT_EVIDENCE when corridorSkipped > 0 with no unavailable sections", async (t) => {
  await t.test("real ravine detour with an unobserved wall cell inside the 16-block local box", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());

    const start = { x: 0.5, y: 64, z: 0.5 };
    const target = { x: 18.5, y: 64, z: 0.5 };
    // A 5-block-deep ravine along x=4 from z=-20..+18 forces a lateral detour past
    // z=+19 (>16m localBox). One intentionally unobserved cell at (2, 64, -2) inside
    // the local box makes the clipped local search return INSUFFICIENT_EVIDENCE with
    // corridorSkipped > 0 and unavailableSections = [].
    const isRavine = (x: number, z: number) => x === 4 && z >= -20 && z <= 18;
    const isUnobservedPocket = (x: number, y: number, z: number) =>
      x === 2 && y === 64 && z === -2;

    const observations = [];
    for (let x = -4; x <= 22; x += 1) {
      for (let z = -22; z <= 22; z += 1) {
        for (let y = 57; y <= 66; y += 1) {
          if (isUnobservedPocket(x, y, z)) continue;
          const block =
            y <= 57
              ? "stone"
              : y <= 63
                ? isRavine(x, z)
                  ? "air"
                  : "stone"
                : "air";
          observations.push(blockStateObservation({ x, y, z }, block));
        }
      }
    }
    await harness.observe(observations);

    const solid = (x: number, y: number, z: number) =>
      y <= 57 || (y <= 63 && !isRavine(x, z));
    const body = createFakeBody({ position: start, solid, ignoreSampleCells: true });
    const requests: MinecraftRouteSearchRequest[] = [];
    let observedAt = NAVIGATION_NOW;
    const navigation = createMinecraftNavigation({
      body,
      now: () => observedAt,
      spatial: {
        ...harness.memory,
        async searchRouteCandidate(request) {
          requests.push(request);
          return harness.memory.searchRouteCandidate(request);
        },
      },
    });

    const result = await navigation.travelTo({
      delegationId: "localbox-insufficient-corridor-skipped",
      target: { kind: "feet", position: target },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk", "step", "drop"],
    });

    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(requests.length >= 2, `expected localBox + widened retry, got ${requests.length}`);
    assert.ok(requests[0]?.corridor !== undefined, "first search should use localBox");
    assert.equal(requests[1]?.corridor, undefined, "widened retry should drop localBox");
  });

  await t.test("negative: INSUFFICIENT_EVIDENCE with unavailableSections does not widen localBox", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const start = { x: 0.5, y: 64, z: 0.5 };
    const target = { x: 6.5, y: 64, z: 0.5 };
    await harness.observe(flatWorldObservations({ minX: -2, maxX: 8, minZ: -2, maxZ: 2, floorY: 63, airTop: 66 }));

    const requests: MinecraftRouteSearchRequest[] = [];
    const navigation = createMinecraftNavigation({
      body: createFakeBody({ position: start, ignoreSampleCells: true }),
      now: () => NAVIGATION_NOW,
      spatial: {
        ...harness.memory,
        async searchRouteCandidate(request) {
          requests.push(request);
          return {
            status: "INSUFFICIENT_EVIDENCE",
            assurance: "geometry_only",
            evidenceMode: "current",
            executable: false,
            needsRevalidation: true,
            from: request.body.feet,
            target: request.target,
            arrival: { kind: "exact" },
            goalMetric: "3d",
            points: [request.body.feet],
            transitions: [],
            cost: 0,
            boundaries: [],
            prefix: null,
            corridorLimited: true,
            unavailableSections: [{ dim: "overworld", cx: 1, cz: 0, sy: 4 }],
            reason: "required sections remain unavailable: 1",
            budget: null,
            evaluatedAt: NAVIGATION_NOW,
            stats: {
              nodesReached: 4, nodesExpanded: 4, edgesEvaluated: 8, surfaceReads: 10,
              sectionsRead: 1, staleReads: 0, corridorSkipped: 5, boundariesTruncated: false,
              durationMs: 1, yieldCount: 0, maxSyncSliceMs: 1,
            },
            preparation: null,
            searches: 1,
          };
        },
      },
    });

    const result = await navigation.travelTo({
      delegationId: "localbox-unavailable-no-widen",
      target: { kind: "feet", position: target },
      arrival: { kind: "exact" },
    });
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.summary);
    assert.equal(requests.length, 1, "unloaded sections must not trigger a redundant widened retry");
  });
});

test("editAuthorization.placeItem preserves place when a collision masks a floor gap", async (t) => {
  const cases = [
    {
      name: "authorized dig + placeItem clears head leaves and bridges air floor",
      editAuthorization: {
        dig: true,
        place: true,
        placeItem: "cobblestone",
        maxEdits: 8,
        tool: { item: "empty" },
      },
      wantStatus: "ARRIVED" as const,
      wantPlaced: true,
      wantMined: true,
    },
    {
      name: "negative autonomy: dig=true with place=false refuses to bridge the floor gap",
      editAuthorization: {
        dig: true,
        place: false,
        maxEdits: 8,
        tool: { item: "empty" },
      },
      wantStatus: "NO_PATH" as const,
      wantPlaced: false,
      wantMined: false,
      wantDiagPattern: /place is not authorized/i,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());

      const start = { x: 124.38, y: 70, z: 203.41 };
      const target = { x: 126.5, y: 70, z: 203.5 };
      // (124,69,203) and (126,69,203) are stone; (125,69,203) is air (gap) AND
      // (125,71,203) is dark_oak_leaves (collision at head height).
      const blockAt = (x: number, y: number, z: number): string => {
        if (x === 125 && y === 71 && z === 203) return "dark_oak_leaves";
        if (y === 69 && z === 203 && (x === 124 || x === 126)) return "stone";
        if (y <= 64) return "stone";
        return "air";
      };
      const live = createCapabilityBody({
        position: start,
        blockAt,
        slots: [{ slot: 36, name: "cobblestone", count: 16 }],
      });
      const solid = (x: number, y: number, z: number) => {
        const block = live.readBlocks([{ x, y, z }]).facts[0]?.block;
        return block != null && !AIR_BLOCKS.has(block) && !FLUID_BLOCKS.has(block);
      };
      const walker = createFakeBody({ position: start, solid });
      const observations = [];
      for (let x = 122; x <= 128; x += 1) {
        for (let z = 201; z <= 205; z += 1) {
          for (let y = 64; y <= 73; y += 1) {
            observations.push(blockStateObservation({ x, y, z }, blockAt(x, y, z)));
          }
        }
      }
      await harness.observe(observations);

      const placements: MinecraftBlockPosition[] = [];
      const mines: MinecraftBlockPosition[] = [];
      let observedAt = NAVIGATION_NOW;
      const navigation = createMinecraftNavigation({
        body: {
          ...walker,
          readBlocks: (positions) => live.readBlocks(positions),
          captureSnapshot(request) {
            const snapshot = walker.captureSnapshot(request);
            observedAt += 1;
            const inventory = live.captureSnapshot().observations.filter((fact) =>
              fact.key.startsWith("inventory.")
            );
            const blocks = snapshot.observations.map((fact) => {
              if (fact.subject.kind !== "block") return fact;
              const position = fact.subject.position;
              const block = live.readBlocks([position]).facts[0]?.block ?? null;
              return blockStateObservation(position, block, {}, { key: fact.key, observedAt });
            });
            return { ...snapshot, capturedAt: observedAt, observations: [...blocks, ...inventory] };
          },
          actions: {
            ...walker.actions,
            async mineCell(request) {
              const receipt = await live.actions.mineCell(request);
              if (receipt.status === "completed") mines.push(request.position);
              return receipt;
            },
            async placeCell(request) {
              const receipt = await live.actions.placeCell(request);
              if (receipt.status === "completed") placements.push(request.position);
              return receipt;
            },
          },
        },
        spatial: harness.memory,
        now: () => observedAt,
      });

      const result = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: target },
        arrival: { kind: "near", radius: 0.75 },
        allowedModes: ["walk"],
        editAuthorization: row.editAuthorization,
      });

      assert.equal(result.status, row.wantStatus, result.summary);
      assert.equal(placements.length > 0, row.wantPlaced, result.summary);
      assert.equal(mines.length > 0, row.wantMined, result.summary);
      if ("wantDiagPattern" in row) {
        assert.match(result.summary, row.wantDiagPattern);
      }
    });
  }
});

test("fractional-Y climbable suspension dismounts cleanly onto observed floor and fails closed in air", async (t) => {
  const rules = createMinecraftNavigationRules();

  const cases = [
    {
      name: "off-center vine suspension dismounts to solid floor and reaches target",
      climbable: "vine",
      start: { x: 113.51, y: 20.66, z: 169.37 },
      floorY: 19,
      expectedLanding: { x: 113.5, y: 20, z: 169.5 },
      target: { x: 115.5, y: 20, z: 169.5 },
      expectDismount: true,
    },
    {
      name: "centered cave_vines_plant suspension dismounts purely vertically to floor",
      climbable: "cave_vines_plant",
      start: { x: 110.5, y: 23.6544, z: 190.5 },
      floorY: 22,
      expectedLanding: { x: 110.5, y: 23, z: 190.5 },
      target: { x: 112.5, y: 23, z: 190.5 },
      expectDismount: true,
    },
    {
      name: "negative: fractional-Y air suspension without climbable does not fabricate a dismount",
      climbable: "air",
      start: { x: 110.5, y: 23.6544, z: 190.5 },
      floorY: 22,
      expectedLanding: { x: 110.5, y: 23, z: 190.5 },
      target: { x: 112.5, y: 23, z: 190.5 },
      expectDismount: false,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, async (t) => {
      const harness = await createNavigationHarness();
      t.after(() => harness.dispose());
      const sx = Math.floor(row.start.x);
      const sy = Math.floor(row.start.y);
      const sz = Math.floor(row.start.z);
      const observations = [];
      for (let x = sx - 2; x <= sx + 4; x += 1) {
        for (let z = sz - 2; z <= sz + 2; z += 1) {
          for (let y = row.floorY; y <= sy + 3; y += 1) {
            const block =
              y === row.floorY
                ? "diorite"
                : x === sx && z === sz && (y === sy || y === sy + 1)
                  ? row.climbable
                  : "air";
            observations.push(blockStateObservation({ x, y, z }, block));
          }
        }
      }
      await harness.observe(observations);

      const search = await harness.memory.searchRouteCandidate({
        dim: "overworld",
        target: row.target,
        body: { feet: row.start, width: 0.6, height: 1.8, pose: "standing" },
        rules,
        arrival: { kind: "near", radius: 0.75, coordinates: "continuous" },
        goalMetric: "3d",
        allowed: ["walk", "step", "drop", "jump", "ladder"],
        calibrate: true,
      });

      const verdict = await harness.memory.verifyRouteTransition({
        dim: "overworld",
        kind: "ladder",
        from: row.start,
        to: row.expectedLanding,
        body: { feet: row.start, width: 0.6, height: 1.8, pose: "standing" },
        rules,
        maxPrepareSections: 8,
      });

      if (!row.expectDismount) {
        assert.notEqual(search.status, "FOUND");
        assert.equal(verdict.status, "BLOCKED");
        assert.equal(verdict.reasons[0]?.kind, "not_climbable");
        return;
      }

      assert.equal(search.status, "FOUND", search.reason);
      assert.equal(verdict.status, "OPEN", JSON.stringify(verdict.reasons));
      const first = search.transitions[0]!;
      assert.equal(first.kind, "ladder");
      assert.deepEqual(first.to, row.expectedLanding);
      assert.equal(segmentUnsupportedReason(first), null);
      const seg = planSegment(search, row.start, 8);
      assert.equal(seg?.kind, "ladder");
      assert.deepEqual(seg?.expectedTo, row.expectedLanding);

      // End-to-end coordinator check starting airborne (onGround: false) on the climbable.
      const blockAt = (x: number, y: number, z: number) =>
        y === row.floorY
          ? "diorite"
          : x === sx && z === sz && (y === sy || y === sy + 1)
            ? row.climbable
            : "air";
      const base = createFakeBody({
        position: row.start,
        solid: (_x, y) => y === row.floorY,
      });
      let grounded = false;
      const climbTargets: { x: number; y: number; z: number }[] = [];
      const navigation = createMinecraftNavigation({
        body: {
          ...base,
          captureSnapshot(request) {
            const snap = base.captureSnapshot(request);
            return {
              ...snap,
              observations: snap.observations.map((obs) => {
                if (obs.key === "self.on_ground") {
                  return { ...obs, value: { type: "boolean" as const, value: grounded } };
                }
                if (obs.subject.kind === "block") {
                  const pos = obs.subject.position;
                  return blockStateObservation(pos, blockAt(pos.x, pos.y, pos.z), {}, {
                    key: obs.key,
                    observedAt: NAVIGATION_NOW,
                  });
                }
                return obs;
              }),
            };
          },
          readBlocks(positions) {
            return {
              facts: positions.map((pos) => ({
                position: pos,
                status: "observed" as const,
                block: blockAt(pos.x, pos.y, pos.z),
                properties: {},
              })),
            };
          },
          actions: {
            ...base.actions,
            async climbSegment(request) {
              climbTargets.push(request.target);
              base.setPosition(request.target);
              grounded = true;
              return {
                actionId: `climb-${climbTargets.length}`,
                kind: "climb_segment",
                status: "completed",
                stopReason: null,
                summary: "climbed to floor",
                observedEffects: [],
                expectedEffects: [],
                evidenceRefs: [],
                effectsKnown: true,
                controlState: {
                  acquired: ["sneak"],
                  released: ["sneak"],
                  stillHeld: [],
                  releaseConfirmed: true,
                },
              };
            },
          },
        },
        spatial: harness.memory,
        now: () => NAVIGATION_NOW,
      });

      const travel = await navigation.travelTo({
        delegationId: row.name,
        target: { kind: "feet", position: row.target },
        arrival: { kind: "near", radius: 0.75 },
        allowedModes: ["walk", "step", "drop", "jump", "ladder"],
      });
      assert.equal(travel.status, "ARRIVED", travel.summary);
      assert.ok(climbTargets.length >= 1, travel.summary);
      assert.deepEqual(climbTargets[0], row.expectedLanding, travel.summary);
    });
  }
});

test("complete FOUND detour route does not falsely trip route_oscillation when distance temporarily increases", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());

  // Start at (0.5, 64, 0.5), target at (2.5, 64, 0.5) behind a solid wall at x=1, z=-1..12.
  // The only valid route goes south to z=13, crosses x=1..2, and returns north to z=0.
  // During the first ~12 blocks south, straight-line distance to target increases from 2m to 13m,
  // and if split into short walk segments it must NOT trip route_oscillation.
  const start = { x: 0.5, y: 64, z: 0.5 };
  const target = { x: 2.5, y: 64, z: 0.5 };
  const isWall = (x: number, y: number, z: number) =>
    x === 1 && y >= 64 && y <= 65 && z >= -14 && z <= 12;
  const observations = [];
  for (let x = -2; x <= 4; x += 1) {
    for (let z = -16; z <= 15; z += 1) {
      for (let y = 63; y <= 66; y += 1) {
        const block = y === 63 ? "stone" : isWall(x, y, z) ? "stone" : "air";
        observations.push(blockStateObservation({ x, y, z }, block));
      }
    }
  }
  await harness.observe(observations);

  // Use a short spiral loop that revisits the same 2x2x2 horizontal bucket while
  // climbing a FOUND staircase (z=0->2->0 while y rises 64->65), forcing multiple
  // segments where distance3d to a higher target increases before decreasing.
  const base = createFakeBody({
    position: start,
    solid: (x, y, z) => y === 63 || isWall(x, y, z),
  });
  let stepCalls = 0;
  const navigation = createMinecraftNavigation({
    body: {
      ...base,
      actions: {
        ...base.actions,
        // Cap each walk window to 2 waypoints so the 28-block FOUND detour spans 14 segments.
        async walkWaypoints(request) {
          stepCalls += 1;
          const slice = request.waypoints.slice(0, 2);
          const receipt = await base.actions.walkWaypoints({
            ...request,
            waypoints: slice,
            nextWindow: undefined,
          });
          return {
            ...receipt,
            waypointProgress: { reached: slice.length, total: request.waypoints.length },
          };
        },
      },
    },
    spatial: harness.memory,
    now: () => NAVIGATION_NOW + stepCalls * 100,
  });

  const result = await navigation.travelTo({
    delegationId: "found-detour-no-false-oscillation",
    target: { kind: "feet", position: target },
    arrival: { kind: "near", radius: 0.75 },
    allowedModes: ["walk"],
  });
  assert.equal(result.status, "ARRIVED", result.summary);
  assert.ok(result.segments.length >= 6, `expected multi-segment detour, got ${result.segments.length}`);
});

test("excessive unverified INSUFFICIENT_EVIDENCE relay prefix is rejected instead of marching into a dead-end", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());

  const start = { x: 0.5, y: 64, z: 0.5 };
  const relayWp = { x: 8.5, y: 64, z: 0.5 };
  const finalTarget = { x: 32.5, y: 64, z: 0.5 };
  await harness.observe(flatWorldObservations({ minX: -2, maxX: 35, minZ: -2, maxZ: 2, floorY: 63, airTop: 66 }));

  // Synthesize a 40-step INSUFFICIENT_EVIDENCE prefix for an 8m relay hop leaving 5m remaining.
  const longPrefixTransitions: MinecraftRouteTransition[] = [];
  for (let i = 0; i < 40; i += 1) {
    longPrefixTransitions.push({
      kind: "walk",
      from: { x: 0.5 + (i % 2), y: 64, z: 0.5 },
      to: { x: 0.5 + ((i + 1) % 2), y: 64, z: 0.5 },
      cost: 1,
      hazards: [],
    });
  }

  let relaySearches = 0;
  let directSearches = 0;
  let initialDirectFailed = false;
  const navigation = createMinecraftNavigation({
    body: createFakeBody({ position: start, ignoreSampleCells: true }),
    now: () => NAVIGATION_NOW,
    spatial: {
      ...harness.memory,
      resolveCorridorRelays: () => ({
        waypoints: [relayWp, finalTarget],
        bucketKeys: ["overworld|0,32,0", "overworld|4,32,0", "overworld|16,32,0"],
        totalHops: 2,
        source: "corridor_lattice" as const,
      }),
      async searchRouteCandidate(request) {
        if (!initialDirectFailed && Math.floor(request.target.x) === Math.floor(finalTarget.x)) {
          initialDirectFailed = true;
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
              nodesReached: 200,
              nodesExpanded: 200,
              edgesEvaluated: 400,
              surfaceReads: 400,
              sectionsRead: 2,
              staleReads: 0,
              corridorSkipped: 0,
              boundariesTruncated: false,
              durationMs: 2500,
              yieldCount: 1,
              maxSyncSliceMs: 10,
            },
            preparation: null,
            searches: 1,
          };
        }
        if (Math.floor(request.target.x) === Math.floor(relayWp.x)) {
          relaySearches += 1;
          return {
            status: "INSUFFICIENT_EVIDENCE",
            assurance: "geometry_only",
            evidenceMode: "current",
            executable: false,
            needsRevalidation: true,
            from: request.body.feet,
            target: request.target,
            arrival: request.arrival,
            goalMetric: "3d",
            points: [request.body.feet],
            transitions: [],
            cost: 0,
            boundaries: [],
            prefix: {
              points: [request.body.feet, { x: 3.5, y: 64, z: 0.5 }],
              transitions: longPrefixTransitions,
              cost: 40,
              endpoint: { x: 3.5, y: 64, z: 0.5 },
              distanceToTarget: 5,
              atStart: false,
            },
            corridorLimited: false,
            unavailableSections: [],
            reason: "unverified detour",
            budget: null,
            evaluatedAt: NAVIGATION_NOW,
            stats: {
              nodesReached: 64, nodesExpanded: 64, edgesEvaluated: 256, surfaceReads: 128,
              sectionsRead: 2, staleReads: 0, corridorSkipped: 0, boundariesTruncated: false,
              durationMs: 5, yieldCount: 0, maxSyncSliceMs: 5,
            },
            preparation: null,
            searches: 1,
          };
        }
        directSearches += 1;
        return harness.memory.searchRouteCandidate(request);
      },
    },
  });

  const result = await navigation.travelTo({
    delegationId: "reject-excessive-relay-prefix",
    target: { kind: "feet", position: finalTarget },
    arrival: { kind: "near", radius: 2 },
    allowedModes: ["walk"],
  });

  assert.equal(result.status, "ARRIVED", result.summary);
  assert.equal(relaySearches, 1, "unreachable relay with excessive unverified prefix should be skipped immediately");
  assert.ok(directSearches >= 1, "should advance to next relay/final target instead of walking 40-step dead end");
  assert.ok(
    result.diagnostics.some((d) => d.includes("skipped excessive 40-step unverified partial prefix")),
    JSON.stringify(result.diagnostics)
  );
});

test("DEFAULT_SPATIAL_RESIDENCY_LIMITS defaults to 512 MiB and prepareSections splits byte_capacity batches", async () => {
  assert.equal(DEFAULT_SPATIAL_RESIDENCY_LIMITS.maxResidentBytes, 512 * 1024 * 1024);
  assert.equal(DEFAULT_SPATIAL_RESIDENCY_LIMITS.maxResidentSections, 1_000);

  const batchSizes: number[] = [];
  const keys = Array.from({ length: 4 }, (_, i) => ({
    key: { worldId: "w", dim: "overworld", cx: i, cz: 0, sy: 4 },
    id: `section:${i},0,4`,
  }));
  const runtime = {
    map: {
      sectionResidency: () => ({ residency: "not_resident" as const }),
    },
    manager: {} as SpatialReadRuntime["manager"],
    maxPrepareBatchSections: 4,
    releasePins: () => {},
    async prepareBatch(batch) {
      batchSizes.push(batch.length);
      if (batch.length > 2) {
        return {
          status: "failed" as const,
          prepared: [],
          noRecord: [],
          notReady: [],
          evicted: [],
          capacity: { kind: "byte_capacity" as const, message: "batch too large" },
          lease: { token: "", keys: [] },
        };
      }
      // Second half's second single item still fails even at size 1 -> stays unreadable.
      if (batch.length === 2 && batch[1]!.cx === 3) {
        return {
          status: "failed" as const,
          prepared: [],
          noRecord: [],
          notReady: [],
          evicted: [],
          capacity: { kind: "byte_capacity" as const, message: "sub-batch too large" },
          lease: { token: "", keys: [] },
        };
      }
      if (batch.length === 1 && batch[0]!.cx === 3) {
        return {
          status: "failed" as const,
          prepared: [],
          noRecord: [],
          notReady: [],
          evicted: [],
          capacity: { kind: "byte_capacity" as const, message: "single section too large" },
          lease: { token: "", keys: [] },
        };
      }
      return {
        status: "ready" as const,
        prepared: batch,
        noRecord: [],
        notReady: [],
        evicted: [],
        capacity: null,
        lease: { token: `pin-${batchSizes.length}`, keys: batch },
      };
    },
  } as unknown as SpatialReadRuntime;

  const prep = await prepareSections(runtime, keys, undefined);
  assert.deepEqual(batchSizes, [4, 2, 2, 1, 1]);
  assert.deepEqual([...prep.resident].sort(), ["section:0,0,4", "section:1,0,4", "section:2,0,4"]);
  assert.deepEqual([...prep.unreadable], ["section:3,0,4"]);
});

test("direct voxel A* runs first within 96m horizontal / 64m vertical; proactive corridor relays trigger above those thresholds and pre-warm sections", async (t) => {
  const cases = [
    {
      label: "24m horizontal travel runs direct voxel A* first without proactive corridor hijack",
      target: { x: 24.5, y: 64, z: 0.5 },
      waypoints: [
        { x: 0.5, y: 64, z: 0.5 },
        { x: 12.5, y: 64, z: 0.5 },
        { x: 24.5, y: 64, z: 0.5 },
      ],
      bucketKeys: ["overworld|0,32,0", "overworld|6,32,0", "overworld|12,32,0"],
      expectProactivePrewarm: false,
    },
    {
      label: "100m horizontal travel triggers proactive corridor relay and pre-warms sections",
      target: { x: 100.5, y: 64, z: 0.5 },
      waypoints: [
        { x: 0.5, y: 64, z: 0.5 },
        { x: 50.5, y: 64, z: 0.5 },
        { x: 100.5, y: 64, z: 0.5 },
      ],
      bucketKeys: ["overworld|0,32,0", "overworld|25,32,0", "overworld|50,32,0"],
      expectProactivePrewarm: true,
    },
    {
      label: "66m vertical travel (dxz=2m) triggers proactive corridor relay and pre-warms sections",
      target: { x: 2.5, y: -2, z: 0.5 },
      waypoints: [
        { x: 0.5, y: 64, z: 0.5 },
        { x: 1.5, y: 30, z: 0.5 },
        { x: 2.5, y: -2, z: 0.5 },
      ],
      bucketKeys: ["overworld|0,32,0", "overworld|0,15,0", "overworld|1,-1,0"],
      expectProactivePrewarm: true,
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async (sub) => {
      const harness = await createNavigationHarness();
      sub.after(() => harness.dispose());
      await harness.observe(flatWorldObservations({
        minX: -1, maxX: 26, minZ: -2, maxZ: 2, floorY: 63, airTop: 67,
      }));

      const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 }, solid: (_x, y) => y === 63 });
      let resolveCalls = 0;
      let prepareCalls = 0;
      const navigation = createMinecraftNavigation({
        body,
        now: () => NAVIGATION_NOW,
        spatial: {
          ...harness.memory,
          async prepareRouteSections(sections) {
            prepareCalls += 1;
            assert.ok(sections.length > 0);
            return {
              requested: sections.length,
              prepared: sections.length,
              alreadyResident: 0,
              noRecord: 0,
              notReady: 0,
              evicted: 0,
              failed: false,
              capacity: null,
            };
          },
          resolveCorridorRelays() {
            resolveCalls += 1;
            return {
              waypoints: tc.waypoints,
              bucketKeys: tc.bucketKeys,
              totalHops: 7,
              source: "corridor_lattice" as const,
            };
          },
        },
      });

      await navigation.travelTo({
        delegationId: tc.label,
        target: { kind: "feet", position: tc.target },
        arrival: { kind: "near", radius: 1.5 },
        allowedModes: ["walk", "step", "drop"],
        budget: { maxSearchRuns: 2 },
      });

      assert.equal(
        prepareCalls,
        tc.expectProactivePrewarm ? 1 : 0,
        tc.expectProactivePrewarm
          ? "should pre-warm sections for ultra-long candidate corridor waypoints"
          : "normal travel within 96m/64m must not hijack direct voxel A* with proactive corridor relays"
      );
      assert.equal(resolveCalls, tc.expectProactivePrewarm ? 2 : 0);
    });
  }
});

test("unverified partial prefixes never jump down irreversible one-way drops while FOUND routes permit drops", async (t) => {
  const cases = [
    {
      label: "NO_PATH_IN_MEMORY prefix starting with 2-block drop is skipped with 0 segments",
      status: "NO_PATH_IN_MEMORY" as const,
      transitions: [
        {
          kind: "drop" as const,
          from: { x: 0.5, y: 64, z: 0.5 },
          to: { x: 1.5, y: 62, z: 0.5 },
          cost: 2,
          hazards: [],
          evidence: [],
        },
      ],
      expectedStatus: "NO_PATH" as const,
      expectedSegments: 0,
      expectedFinalY: 64,
      expectDiagnostic: /skipped unverified partial prefix starting with irreversible one-way drop/,
    },
    {
      label: "BUDGET_EXHAUSTED prefix truncates safely before 2-block drop",
      status: "BUDGET_EXHAUSTED" as const,
      transitions: [
        {
          kind: "walk" as const,
          from: { x: 0.5, y: 64, z: 0.5 },
          to: { x: 1.5, y: 64, z: 0.5 },
          cost: 1,
          hazards: [],
          evidence: [],
        },
        {
          kind: "drop" as const,
          from: { x: 1.5, y: 64, z: 0.5 },
          to: { x: 2.5, y: 62, z: 0.5 },
          cost: 2,
          hazards: [],
          evidence: [],
        },
      ],
      expectedStatus: "BUDGET_EXHAUSTED" as const,
      expectedSegments: 1,
      expectedFinalY: 64,
      expectDiagnostic: /truncated unverified partial prefix before irreversible one-way drop/,
    },
    {
      label: "FOUND route with a verified 2-block drop executes the drop and arrives",
      status: "FOUND" as const,
      transitions: [
        {
          kind: "drop" as const,
          from: { x: 0.5, y: 64, z: 0.5 },
          to: { x: 1.5, y: 62, z: 0.5 },
          cost: 2,
          hazards: [],
          evidence: [],
        },
      ],
      expectedStatus: "ARRIVED" as const,
      expectedSegments: 1,
      expectedFinalY: 62,
      expectDiagnostic: null,
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async (sub) => {
      const harness = await createNavigationHarness();
      sub.after(() => harness.dispose());
      const dropX = Math.floor(tc.transitions.find((tr) => tr.kind === "drop")!.to.x);
      const obs = flatWorldObservations({
        minX: -1, maxX: 6, minZ: -2, maxZ: 2, floorY: 63, airTop: 67,
      }).filter((o) => !(o.subject.kind === "block" && o.subject.position.x >= dropX && o.subject.position.x <= dropX + 1 && o.subject.position.z === 0 && o.subject.position.y >= 62 && o.subject.position.y <= 63));
      for (const x of [dropX, dropX + 1]) {
        obs.push(blockStateObservation({ x, y: 61, z: 0 }, "stone", {}, { observedAt: NAVIGATION_NOW }));
        obs.push(blockStateObservation({ x, y: 62, z: 0 }, "air", {}, { observedAt: NAVIGATION_NOW }));
        obs.push(blockStateObservation({ x, y: 63, z: 0 }, "air", {}, { observedAt: NAVIGATION_NOW }));
      }
      for (let i = 0; i < obs.length; i += 2000) {
        await harness.observe(obs.slice(i, i + 2000));
      }
      const body = createFakeBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        solid: (x, y) => (x < dropX ? y === 63 : y === 61),
      });
      let calls = 0;
      const navigation = createMinecraftNavigation({
        body,
        now: () => NAVIGATION_NOW,
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            calls += 1;
            const endpoint = tc.transitions.at(-1)!.to;
            const isFound = tc.status === "FOUND";
            return {
              status: tc.status,
              assurance: "geometry_only",
              evidenceMode: "current",
              executable: isFound,
              needsRevalidation: !isFound,
              from: request.body.feet,
              target: request.target,
              arrival: { kind: "near", radius: 1 },
              goalMetric: "3d",
              points: isFound ? [request.body.feet, ...tc.transitions.map((tr) => tr.to)] : [request.body.feet],
              transitions: isFound ? tc.transitions : [],
              cost: isFound ? 2 : 0,
              boundaries: [],
              prefix: !isFound && calls === 1
                ? {
                    points: [request.body.feet, ...tc.transitions.map((tr) => tr.to)],
                    transitions: tc.transitions,
                    endpoint,
                    distanceToTarget: 10,
                    atStart: false,
                  }
                : null,
              corridorLimited: false,
              unavailableSections: [],
              reason: isFound ? "found" : tc.status === "BUDGET_EXHAUSTED" ? "search_budget" : "no_path",
              budget: tc.status === "BUDGET_EXHAUSTED" ? "time" : null,
              evaluatedAt: NAVIGATION_NOW,
              stats: {
                nodesReached: 10, nodesExpanded: 10, edgesEvaluated: 20, surfaceReads: 40,
                sectionsRead: 1, staleReads: 0, corridorSkipped: 0, boundariesTruncated: false,
                durationMs: 5, yieldCount: 0, maxSyncSliceMs: 5,
              },
              preparation: null,
              searches: 1,
            };
          },
        },
      });
      const result = await navigation.travelTo({
        delegationId: tc.label,
        target: { kind: "feet", position: tc.status === "FOUND" ? { x: 1.5, y: 62, z: 0.5 } : { x: 12.5, y: 62, z: 0.5 } },
        arrival: { kind: "near", radius: 1 },
        allowedModes: ["walk", "step", "drop"],
        budget: { maxSearchRuns: 2 },
      });
      assert.equal(result.status, tc.expectedStatus, result.summary);
      assert.equal(result.segments.length, tc.expectedSegments, result.summary);
      assert.equal(result.lastPosition?.y, tc.expectedFinalY, tc.label);
      if (tc.expectDiagnostic !== null) {
        assert.ok(
          result.diagnostics.some((d) => tc.expectDiagnostic.test(d)),
          JSON.stringify(result.diagnostics)
        );
      }
    });
  }
});

test("distant BUDGET_EXHAUSTED (>6m) never triggers blind editAuthorization.dig mining", async (t) => {
  const harness = await createNavigationHarness();
  t.after(() => harness.dispose());
  await harness.observe(flatWorldObservations({
    minX: -1, maxX: 6, minZ: -2, maxZ: 2, floorY: 63, airTop: 67,
  }));
  const live = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "stone_pickaxe", count: 1 }],
    blockAt: (x, y, z) => (y <= 63 ? "stone" : x === 1 && z === 0 && (y === 64 || y === 65) ? "stone" : "air"),
  });
  const walker = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 }, solid: (_x, y) => y <= 63 });
  let mineCalls = 0;
  const navigation = createMinecraftNavigation({
    body: {
      ...walker,
      readBlocks: live.readBlocks,
      captureSnapshot(opts) {
        const snap = walker.captureSnapshot(opts);
        const inv = live.captureSnapshot().observations.filter(
          (obs) => obs.key.startsWith("inventory.") || obs.key === "self.held_item"
        );
        return { ...snap, observations: [...snap.observations, ...inv] };
      },
      actions: {
        ...walker.actions,
        async mineCell(req) {
          mineCalls += 1;
          return live.actions.mineCell(req);
        },
        equip: live.actions.equip,
      },
    },
    now: () => NAVIGATION_NOW,
    spatial: {
      ...harness.memory,
      async searchRouteCandidate(request) {
        return {
          status: "BUDGET_EXHAUSTED",
          assurance: "geometry_only",
          evidenceMode: "current",
          executable: false,
          needsRevalidation: true,
          from: request.body.feet,
          target: request.target,
          arrival: { kind: "near", radius: 2 },
          goalMetric: "3d",
          points: [request.body.feet],
          transitions: [],
          cost: 0,
          boundaries: [],
          prefix: null,
          corridorLimited: false,
          unavailableSections: [],
          reason: "search_budget",
          budget: "time",
          evaluatedAt: NAVIGATION_NOW,
          stats: {
            nodesReached: 200, nodesExpanded: 200, edgesEvaluated: 800, surfaceReads: 1600,
            sectionsRead: 2, staleReads: 0, corridorSkipped: 0, boundariesTruncated: false,
            durationMs: 3500, yieldCount: 1, maxSyncSliceMs: 100,
          },
          preparation: null,
          searches: 1,
        };
      },
    },
  });

  const result = await navigation.travelTo({
    delegationId: "no-blind-dig-on-distant-budget-exhausted",
    target: { kind: "feet", position: { x: 20.5, y: 64, z: 0.5 } },
    arrival: { kind: "near", radius: 2 },
    editAuthorization: { dig: true, maxEdits: 8 },
    budget: { maxSearchRuns: 2 },
  });

  assert.equal(result.status, "BUDGET_EXHAUSTED", result.summary);
  assert.equal(mineCalls, 0, "search_budget timeout 20m away must never trigger blind wall mining");
});

test("deterministic verifyPlan UNSUPPORTED/BLOCKED failures record failedTransitions and break loops instead of 96x maxReplans", async (t) => {
  const cases = [
    {
      label: "avoids UNSUPPORTED ladder edge on second search and arrives via alternate route",
      verdictStatus: "UNSUPPORTED" as const,
      rerouteOnAvoid: true,
      expectedStatus: "ARRIVED" as const,
      expectedStopReason: "arrived",
      maxExpectedSearches: 2,
    },
    {
      label: "stops immediately when the exact same UNSUPPORTED transition repeats instead of hitting maxReplans",
      verdictStatus: "UNSUPPORTED" as const,
      rerouteOnAvoid: false,
      expectedStatus: "BLOCKED" as const,
      expectedStopReason: "unsupported_route",
      maxExpectedSearches: 2,
    },
    {
      label: "stops immediately when the exact same BLOCKED transition repeats instead of hitting maxReplans",
      verdictStatus: "BLOCKED" as const,
      rerouteOnAvoid: false,
      expectedStatus: "BLOCKED" as const,
      expectedStopReason: "no_path_geometry",
      maxExpectedSearches: 2,
    },
  ] as const;

  for (const tc of cases) {
    await t.test(tc.label, async (sub) => {
      const harness = await createNavigationHarness();
      sub.after(() => harness.dispose());
      await harness.observe(flatWorldObservations({
        minX: -1, maxX: 4, minZ: -2, maxZ: 2, floorY: 63, airTop: 67,
      }));
      const body = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 }, solid: (_x, y) => y === 63 });
      let searchCalls = 0;
      const observedAvoidSizes: number[] = [];
      const badTransition: MinecraftRouteTransition = {
        kind: "ladder",
        from: { x: 0.5, y: 64, z: 0.5 },
        to: { x: 1.5, y: 65, z: 0.5 },
        cost: 1,
        hazards: [],
        evidence: [],
      };
      const navigation = createMinecraftNavigation({
        body,
        now: () => NAVIGATION_NOW,
        spatial: {
          ...harness.memory,
          async searchRouteCandidate(request) {
            searchCalls += 1;
            observedAvoidSizes.push(request.avoidTransitions?.length ?? 0);
            if (tc.rerouteOnAvoid && (request.avoidTransitions?.length ?? 0) > 0) {
              return harness.memory.searchRouteCandidate(request);
            }
            return {
              status: "FOUND",
              assurance: "geometry_only",
              evidenceMode: "current",
              executable: true,
              needsRevalidation: false,
              from: request.body.feet,
              target: request.target,
              arrival: { kind: "exact" },
              goalMetric: "3d",
              points: [badTransition.from, badTransition.to],
              transitions: [badTransition],
              cost: 1,
              boundaries: [],
              prefix: null,
              corridorLimited: false,
              unavailableSections: [],
              reason: "scripted ladder transition",
              budget: null,
              evaluatedAt: NAVIGATION_NOW,
              stats: {
                nodesReached: 2, nodesExpanded: 2, edgesEvaluated: 2, surfaceReads: 4,
                sectionsRead: 1, staleReads: 0, corridorSkipped: 0, boundariesTruncated: false,
                durationMs: 1, yieldCount: 0, maxSyncSliceMs: 1,
              },
              preparation: null,
              searches: 1,
            };
          },
          async verifyRouteTransition(request) {
            if (request.kind === "ladder") {
              return {
                status: tc.verdictStatus,
                assurance: "geometry_only",
                executable: false,
                kind: "ladder",
                from: request.from,
                to: request.to,
                reasons: [{
                  code: tc.verdictStatus === "UNSUPPORTED" ? "unsupported" : "blocked",
                  detail: tc.verdictStatus === "UNSUPPORTED"
                    ? "ladder entry/exit must move exactly one adjacent horizontal cell"
                    : "collision with grass_block at (1, 65, 0)",
                  cells: [],
                }],
                hazards: [],
                evidence: [],
                evaluatedAt: NAVIGATION_NOW,
                preparation: null,
              };
            }
            return harness.memory.verifyRouteTransition(request);
          },
        },
      });

      const result = await navigation.travelTo({
        delegationId: tc.label,
        target: { kind: "feet", position: { x: 2.5, y: 64, z: 0.5 } },
        arrival: { kind: "exact" },
        allowedModes: ["walk", "ladder"],
        budget: { maxReplans: 20 },
      });

      assert.equal(result.status, tc.expectedStatus, result.summary);
      assert.equal(result.stopReason, tc.expectedStopReason, result.summary);
      assert.ok(searchCalls <= tc.maxExpectedSearches, `expected <= ${tc.maxExpectedSearches} searches, got ${searchCalls}`);
      assert.equal(observedAvoidSizes[1], 1, "second search must receive the failed ladder transition in avoidTransitions");
    });
  }
});

test("TARGET_OCCUPIED beyond 32m respects hasObservedChunk gating and near-target anchors under editAuthorization", async (t) => {
  await t.test("observed occupied target at 50m (hasObservedChunk=true) fails fast with 0 searches", async (sub) => {
    const harness = await createNavigationHarness();
    sub.after(() => harness.dispose());
    await harness.observe([
      ...flatWorldObservations({
        minX: -1, maxX: 4, minZ: -1, maxZ: 1, floorY: 63, airTop: 67,
      }),
      blockStateObservation({ x: 50, y: 64, z: 0 }, "cobblestone", {}, { observedAt: NAVIGATION_NOW }),
    ]);
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => y <= 63 || (x === 50 && y === 64 && z === 0),
    });
    let searchCalls = 0;
    const navigation = createMinecraftNavigation({
      body,
      now: () => NAVIGATION_NOW,
      spatial: {
        ...harness.memory,
        async searchRouteCandidate(request) {
          searchCalls += 1;
          return harness.memory.searchRouteCandidate(request);
        },
      },
    });

    const result = await navigation.travelTo({
      delegationId: "distant-target-occupied-fast-fail",
      target: { kind: "feet", position: { x: 50.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
      budget: { maxSearchEdges: 262_144 },
    });

    assert.equal(result.status, "NO_PATH", result.summary);
    assert.equal(result.stopReason, "no_path_geometry", result.summary);
    assert.equal(searchCalls, 0, "observed occupied target at 50m must fail fast before expanding A* edges");
    assert.match(result.summary, /TARGET_OCCUPIED:/, result.summary);
  });

  await t.test("unobserved distant target at 50m (hasObservedChunk=false) is never probed before search", async (sub) => {
    const harness = await createNavigationHarness();
    sub.after(() => harness.dispose());
    await harness.observe(flatWorldObservations({
      minX: -1, maxX: 4, minZ: -1, maxZ: 1, floorY: 63, airTop: 67,
    }));
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => y <= 63 || (x === 50 && y === 64 && z === 0),
    });
    let searchCalls = 0;
    let probedDistantTarget = false;
    const navigation = createMinecraftNavigation({
      body: {
        ...body,
        readBlocks(positions) {
          if (positions.some((p) => p.x === 50 && p.z === 0)) probedDistantTarget = true;
          return body.readBlocks(positions);
        },
      },
      now: () => NAVIGATION_NOW,
      spatial: {
        ...harness.memory,
        async searchRouteCandidate(request) {
          searchCalls += 1;
          return {
            status: "INSUFFICIENT_EVIDENCE",
            assurance: "geometry_only",
            evidenceMode: "current",
            executable: false,
            needsRevalidation: true,
            from: request.body.feet,
            target: request.target,
            arrival: { kind: "exact" },
            goalMetric: "3d",
            points: [request.body.feet],
            transitions: [],
            cost: 0,
            boundaries: [],
            prefix: null,
            corridorLimited: false,
            unavailableSections: [],
            reason: "unobserved frontier",
            budget: null,
            evaluatedAt: NAVIGATION_NOW,
            stats: {
              nodesReached: 4, nodesExpanded: 4, edgesEvaluated: 8, surfaceReads: 16,
              sectionsRead: 1, staleReads: 0, corridorSkipped: 0, boundariesTruncated: false,
              durationMs: 1, yieldCount: 0, maxSyncSliceMs: 1,
            },
            preparation: null,
            searches: 1,
          };
        },
      },
    });

    const result = await navigation.travelTo({
      delegationId: "unobserved-distant-target-no-probe",
      target: { kind: "feet", position: { x: 50.5, y: 64, z: 0.5 } },
      arrival: { kind: "exact" },
      budget: { maxSearchRuns: 1 },
    });

    assert.equal(probedDistantTarget, false, "unobserved distant chunk beyond 32m must never be probed via readBlocks");
    assert.equal(searchCalls, 1, "search must proceed instead of fast-failing on unobserved distant chunk");
    assert.equal(result.status, "INSUFFICIENT_EVIDENCE", result.summary);
  });

  await t.test("arrival.kind=near with editAuthorization anchors to an observed adjacent standable cell without digging solid center", async (sub) => {
    const harness = await createNavigationHarness();
    sub.after(() => harness.dispose());
    await harness.observe([
      ...flatWorldObservations({
        minX: -1, maxX: 8, minZ: -2, maxZ: 2, floorY: 63, airTop: 67,
      }),
      blockStateObservation({ x: 6, y: 64, z: 0 }, "cobblestone", {}, { observedAt: NAVIGATION_NOW }),
      blockStateObservation({ x: 6, y: 65, z: 0 }, "cobblestone", {}, { observedAt: NAVIGATION_NOW }),
    ]);
    const body = createFakeBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      solid: (x, y, z) => y <= 63 || (x === 6 && z === 0 && (y === 64 || y === 65)),
    });
    let mineCalls = 0;
    const navigation = createMinecraftNavigation({
      body: {
        ...body,
        actions: {
          ...body.actions,
          async mineCell() {
            mineCalls += 1;
            throw new Error("should not dig solid near-target center when adjacent cell is standable");
          },
        },
      },
      now: () => NAVIGATION_NOW,
      spatial: harness.memory,
    });

    const result = await navigation.travelTo({
      delegationId: "near-target-anchors-under-edit-auth",
      target: { kind: "feet", position: { x: 6.5, y: 64, z: 0.5 } },
      arrival: { kind: "near", radius: 2 },
      editAuthorization: { dig: true, maxEdits: 4 },
    });

    assert.equal(result.status, "ARRIVED", result.summary);
    assert.equal(mineCalls, 0, "anchoring to an adjacent standable cell must avoid unnecessary digging");
    assert.ok(
      result.diagnostics.some((d) => d.includes("anchored near target to standable")),
      JSON.stringify(result.diagnostics)
    );
  });
});

test("resolveCorridorRelays recovers standable endpoints and multi-branch honeycomb detours on first call", async (t) => {
  const recordPath = (
    memory: Awaited<ReturnType<typeof createNavigationHarness>>["memory"],
    points: readonly MinecraftBlockPosition[],
    baseAt: number,
    opId: string
  ) => {
    points.forEach((pos, idx) => {
      memory.recordCorridorTransition({
        dim: "overworld",
        position: pos,
        observedAt: baseAt + idx * 500,
        operationId: opId,
        bidirectional: true,
      });
    });
  };

  await t.test("snaps past a blocked terminal corridor bucket to an adjacent standable bucket", async (sub) => {
    const harness = await createNavigationHarness();
    sub.after(() => harness.dispose());
    const obs = [
      ...flatWorldObservations({ minX: -2, maxX: 24, minZ: -2, maxZ: 2, floorY: 63, airTop: 67 }),
      // Block the entire 2x2x2 bucket around (22, 64, 0) (bx=11, by=32, bz=0 -> x=22..23, y=64..65, z=0..1)
      // plus its stair-tread fallback at y=63 so only the neighboring bucket at x=20 is standable.
      ...Array.from({ length: 2 }, (_, dx) =>
        Array.from({ length: 3 }, (_, dy) =>
          Array.from({ length: 2 }, (_, dz) =>
            blockStateObservation(
              { x: 22 + dx, y: 63 + dy, z: dz },
              "obsidian",
              {},
              { observedAt: NAVIGATION_NOW + 100 }
            )
          )
        )
      ).flat(2),
    ];
    await harness.observe(obs);
    const corridorPoints: MinecraftBlockPosition[] = [];
    for (let x = 0; x <= 22; x += 2) corridorPoints.push({ x, y: 64, z: 0 });
    recordPath(harness.memory, corridorPoints, NAVIGATION_NOW, "op-corridor-endpoint");

    const plan = harness.memory.resolveCorridorRelays({
      dim: "overworld",
      from: { x: 0, y: 64, z: 0 },
      to: { x: 22, y: 64, z: 0 },
    });

    assert.ok(plan !== null, "expected corridor relay plan to snap to adjacent standable bucket");
    const last = plan.waypoints[plan.waypoints.length - 1]!;
    assert.ok(last.x >= 20, `expected corridor to reach x>=20 near blocked endpoint, got (${last.x},${last.y},${last.z})`);
  });

  await t.test("converges across >3 blocked parallel branches in a single call and stops cleanly on dead-end", async (sub) => {
    const cases = [
      { label: "5th parallel branch open at z=8", sealLastBranch: false, expectEndX: 16 },
      { label: "all parallel branches sealed (dead-end converges without loop)", sealLastBranch: true, expectEndX: 6 },
    ] as const;

    for (const tc of cases) {
      const harness = await createNavigationHarness();
      sub.after(() => harness.dispose());
      const obs = [...flatWorldObservations({ minX: -2, maxX: 18, minZ: -2, maxZ: 12, floorY: 63, airTop: 67 })];
      const branches = [0, 2, 4, 6, 8];
      for (const z of branches) {
        const shouldSeal = tc.sealLastBranch || z !== 8;
        if (!shouldSeal) continue;
        // Seal the full 2x2x2 bucket at x=8..9, y=64..65, z..z+1 with a strictly newer
        // timestamp than flatWorldObservations so every sealed branch is blocked mid-corridor.
        for (let dx = 0; dx <= 1; dx += 1) {
          for (let dy = 0; dy <= 2; dy += 1) {
            for (let dz = 0; dz <= 1; dz += 1) {
              obs.push(blockStateObservation({ x: 8 + dx, y: 63 + dy, z: z + dz }, "stone", {}, { observedAt: NAVIGATION_NOW + 100 }));
            }
          }
        }
      }
      for (let i = 0; i < obs.length; i += 2000) {
        await harness.observe(obs.slice(i, i + 2000));
      }

      branches.forEach((z, bIdx) => {
        const pts: MinecraftBlockPosition[] = [];
        for (let cz = 0; cz <= z; cz += 2) pts.push({ x: 0, y: 64, z: cz });
        for (let x = 2; x <= 16; x += 2) pts.push({ x, y: 64, z });
        for (let cz = z - 2; cz >= 0; cz -= 2) pts.push({ x: 16, y: 64, z: cz });
        recordPath(harness.memory, pts, NAVIGATION_NOW + bIdx * 30_000, `op-branch-${z}`);
      });

      const plan = harness.memory.resolveCorridorRelays({
        dim: "overworld",
        from: { x: 0, y: 64, z: 0 },
        to: { x: 16, y: 64, z: 0 },
      });

      assert.ok(plan !== null, `[${tc.label}] expected non-null plan`);
      const last = plan.waypoints[plan.waypoints.length - 1]!;
      if (tc.sealLastBranch) {
        assert.ok(last.x <= tc.expectEndX, `[${tc.label}] dead-end prefix must stop before stone seal at x=8, got x=${last.x}`);
      } else {
        assert.equal(last.x, tc.expectEndX, `[${tc.label}] single call must route past 4 blocked branches to x=16, got (${last.x},${last.y},${last.z})`);
        assert.equal(last.z, 0, `[${tc.label}] expected final waypoint z=0`);
        assert.ok(
          plan.waypoints.some((wp) => wp.z >= 7),
          `[${tc.label}] expected detour to route through the open z=8 branch, got ${JSON.stringify(plan.waypoints)}`
        );
      }
    }
  });
});

test("reversePrecheck fires with ladder allowed, walk calibration, and empty solid arrival spheres while remaining sound", async (t) => {
  const rules = createMinecraftNavigationRules();

  await t.test("table-driven positive proofs and negative soundness checks", async (sub) => {
    const cases = [
      {
        label: "sealed hollow room with ladder allowed + off-center walk calibration proves NO_PATH_IN_MEMORY fast",
        start: { x: 0.72, y: 64, z: 0.5 },
        target: { x: 16.5, y: 64, z: 0.5 },
        arrival: { kind: "near" as const, radius: 2 },
        allowed: ["walk", "step", "drop", "jump", "ladder"] as const,
        roomMode: "sealed_hollow" as const,
        expectStatus: "NO_PATH_IN_MEMORY",
        expectReasonSubstr: "target enclosure exhausted",
      },
      {
        label: "solid rock arrival sphere (queue.length === 0) with ladder allowed proves NO_PATH_IN_MEMORY fast",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 16.5, y: 64, z: 0.5 },
        arrival: { kind: "near" as const, radius: 2 },
        allowed: ["walk", "step", "drop", "jump", "ladder"] as const,
        roomMode: "solid_rock" as const,
        expectStatus: "NO_PATH_IN_MEMORY",
        expectReasonSubstr: "target enclosure exhausted after 0 reverse nodes",
      },
      {
        label: "negative soundness: climbable ladder into elevated room aborts reversePrecheck and finds FOUND",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 6.5, y: 67, z: 0.5 },
        arrival: { kind: "near" as const, radius: 1 },
        allowed: ["walk", "step", "drop", "jump", "ladder"] as const,
        roomMode: "ladder_access" as const,
        expectStatus: "FOUND",
        expectReasonSubstr: null,
      },
      {
        label: "negative soundness: unobserved cell inside near arrival sphere aborts reversePrecheck -> INSUFFICIENT_EVIDENCE",
        start: { x: 0.5, y: 64, z: 0.5 },
        target: { x: 16.5, y: 64, z: 0.5 },
        arrival: { kind: "near" as const, radius: 2 },
        allowed: ["walk", "step", "drop", "jump", "ladder"] as const,
        roomMode: "unobserved_corner" as const,
        expectStatus: "INSUFFICIENT_EVIDENCE",
        expectReasonSubstr: null,
      },
    ] as const;

    for (const tc of cases) {
      const harness = await createNavigationHarness();
      sub.after(() => harness.dispose());
      const obs = [];
      for (let x = -2; x <= 24; x += 1) {
        for (let z = -7; z <= 7; z += 1) {
          for (let y = 59; y <= 73; y += 1) {
            if (tc.roomMode === "unobserved_corner" && x === 17 && y === 64 && z === 1) continue;
            let block = y <= 63 ? "stone" : "air";
            if (tc.roomMode === "sealed_hollow" || tc.roomMode === "unobserved_corner") {
              // Build a completely enclosed 1-cell-interior room around (16, 64, 0) with stone walls/roof.
              if (x >= 13 && x <= 19 && z >= -3 && z <= 3 && y >= 64 && y <= 68) {
                const insidePocket = x === 16 && z === 0 && (y === 64 || y === 65);
                block = insidePocket ? "air" : "stone";
              }
            } else if (tc.roomMode === "solid_rock") {
              if (x >= 13 && x <= 19 && z >= -3 && z <= 3 && y >= 64 && y <= 68) {
                block = "stone";
              }
            } else if (tc.roomMode === "ladder_access") {
              // Elevated platform at x=6..8, y=66 (stand at y=67), accessible via ladder at x=5, y=64..66, z=0.
              if (x >= 6 && x <= 8 && z >= -1 && z <= 1 && y >= 64 && y <= 66) {
                block = "stone";
              } else if (x === 5 && z === 0 && y >= 64 && y <= 66) {
                block = "ladder";
              }
            }
            obs.push(blockStateObservation(
              { x, y, z },
              block,
              block === "ladder" ? { facing: "west" } : {},
              { observedAt: NAVIGATION_NOW }
            ));
          }
        }
      }
      for (let i = 0; i < obs.length; i += 2000) {
        await harness.observe(obs.slice(i, i + 2000));
      }

      const res = await harness.memory.searchRouteCandidate({
        dim: "overworld",
        target: tc.target,
        body: { feet: tc.start, width: 0.6, height: 1.8, pose: "standing" },
        rules,
        allowed: [...tc.allowed],
        arrival: tc.arrival,
        calibrate: true,
        evidenceMode: "remembered",
        budget: { maxNodes: 4000, maxEdges: 24000, maxSearchMs: 1500 },
      });

      assert.equal(res.status, tc.expectStatus, `[${tc.label}] got ${res.status} (${res.reason})`);
      if (tc.expectReasonSubstr !== null) {
        assert.ok(
          res.reason.includes(tc.expectReasonSubstr),
          `[${tc.label}] expected reason to include "${tc.expectReasonSubstr}", got "${res.reason}"`
        );
      }
      if (tc.roomMode === "solid_rock") {
        assert.ok(
          res.boundaries.some((b) => b.reason === "no standable cells inside target arrival region"),
          `[${tc.label}] expected boundary for solid arrival region, got ${JSON.stringify(res.boundaries)}`
        );
      }
    }
  });
});

test("hot-path shape cache, burn-hazard memoization, and navigation budget limits preserve exact behavior", async (t) => {
  await t.test("minecraftCollisionShapeProvider fast paths match full cube, protruding fence, and key-order equivalence", () => {
    const emptyRead = {
      cell: (x: number, y: number, z: number) => ({ pos: { x, y, z }, kind: "unobserved" as const }),
    };
    const fenceBelowRead = {
      cell: (x: number, y: number, z: number) =>
        y === 63
          ? { pos: { x, y, z }, kind: "observed" as const, state: { name: "oak_fence", properties: {} } }
          : { pos: { x, y, z }, kind: "unobserved" as const },
    };
    const stoneBelowRead = {
      cell: (x: number, y: number, z: number) =>
        y === 63
          ? { pos: { x, y, z }, kind: "observed" as const, state: { name: "stone", properties: {} } }
          : { pos: { x, y, z }, kind: "unobserved" as const },
    };

    const cases: Array<{
      readonly label: string;
      readonly state: { readonly name: string; readonly properties: Record<string, string> };
      readonly read: typeof emptyRead;
      readonly expectKind: "shape" | "unsupported_shape";
      readonly expectBoxCount: number;
      readonly expectMaxY: number;
    }> = [
      {
        label: "unprefixed stone returns frozen full cube",
        state: { name: "stone", properties: {} },
        read: emptyRead,
        expectKind: "shape" as const,
        expectBoxCount: 1,
        expectMaxY: 1,
      },
      {
        label: "minecraft-prefixed deepslate shares same full cube resolution",
        state: { name: "minecraft:deepslate", properties: {} },
        read: emptyRead,
        expectKind: "shape" as const,
        expectBoxCount: 1,
        expectMaxY: 1,
      },
      {
        label: "air above stone stays empty",
        state: { name: "air", properties: {} },
        read: stoneBelowRead,
        expectKind: "shape" as const,
        expectBoxCount: 0,
        expectMaxY: 0,
      },
      {
        label: "air above oak_fence receives 0.5-tall protruding box",
        state: { name: "air", properties: {} },
        read: fenceBelowRead,
        expectKind: "shape" as const,
        expectBoxCount: 1,
        expectMaxY: 0.5,
      },
      {
        label: "nether_portal stays unsupported_shape",
        state: { name: "minecraft:nether_portal", properties: { axis: "x" } },
        read: emptyRead,
        expectKind: "unsupported_shape" as const,
        expectBoxCount: -1,
        expectMaxY: -1,
      },
    ];

    for (const tc of cases) {
      const res = minecraftCollisionShapeProvider.resolve(tc.state, { x: 0, y: 64, z: 0 }, tc.read);
      assert.equal(res.kind, tc.expectKind, `[${tc.label}] kind mismatch`);
      if (res.kind === "shape") {
        assert.equal(res.shape.boxes.length, tc.expectBoxCount, `[${tc.label}] box count mismatch`);
        if (tc.expectBoxCount > 0) {
          assert.equal(res.shape.boxes[0]!.maxY, tc.expectMaxY, `[${tc.label}] maxY mismatch`);
        }
      }
    }

    const r1 = minecraftCollisionShapeProvider.resolve(
      { name: "oak_stairs", properties: { half: "bottom", facing: "north", shape: "straight" } },
      { x: 0, y: 64, z: 0 },
      emptyRead
    );
    const r2 = minecraftCollisionShapeProvider.resolve(
      { name: "minecraft:oak_stairs", properties: { shape: "straight", facing: "north", half: "bottom" } },
      { x: 0, y: 64, z: 0 },
      emptyRead
    );
    assert.equal(r1, r2, "property key ordering and minecraft: prefix must resolve to identical cached resolution");
  });

  await t.test("memoized burn-hazard cost still steers around adjacent lava and respects budget defaults", async (t) => {
    assert.equal(DEFAULT_NAVIGATION_LIMITS.maxSurfaceReads, 2_097_152);

    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const rules = createMinecraftNavigationRules();

    // Two parallel paths from x=0 to x=6:
    // z=0 passes directly adjacent to lava at (3, 64, -1) (+6 burn buffer);
    // z=2 is a dry detour (+2 extra walk steps, lower total cost than +6 burn buffer).
    const obs = [];
    for (let x = -1; x <= 7; x += 1) {
      for (let z = -2; z <= 3; z += 1) {
        obs.push(blockStateObservation({ x, y: 63, z }, "stone", {}, { observedAt: NAVIGATION_NOW }));
        for (let y = 64; y <= 66; y += 1) {
          const isLava = x === 3 && z === -1 && y === 64;
          obs.push(blockStateObservation({ x, y, z }, isLava ? "lava" : "air", {}, { observedAt: NAVIGATION_NOW }));
        }
      }
    }
    await harness.observe(obs);

    const res = await harness.memory.searchRouteCandidate({
      dim: "overworld",
      target: { x: 6.5, y: 64, z: 0.5 },
      body: { feet: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8, pose: "standing" },
      rules,
      allowed: ["walk", "step", "drop"],
      arrival: { kind: "near", radius: 0.5 },
      evidenceMode: "remembered",
      budget: { maxNodes: 4000, maxEdges: 16000, maxSearchMs: 1500 },
    });

    assert.equal(res.status, "FOUND", `expected FOUND, got ${res.status}`);
    const touchedLavaAdjacent = res.transitions.some(
      (step) => Math.floor(step.to.x) === 3 && Math.floor(step.to.z) === 0
    );
    assert.equal(touchedLavaAdjacent, false, "route should detour away from lava-adjacent cell (3,64,0)");
  });

  await t.test("coordinator applies bounded maxNodesCap on corridor relays without capping final target search", async (t) => {
    const harness = await createNavigationHarness();
    t.after(() => harness.dispose());
    const start = { x: 0.5, y: 64, z: 0.5 };
    const target = { x: 24.5, y: 64, z: 0.5 };
    await harness.observe(flatWorldObservations({ minX: -2, maxX: 26, minZ: -3, maxZ: 3, floorY: 63, airTop: 66 }));

    // Record corridor transitions from x=0..24; first direct search exhausts budget so reactive corridor fallback runs.
    for (let x = 0; x <= 24; x += 2) {
      harness.memory.recordCorridorTransition({
        dim: "overworld",
        position: { x, y: 64, z: 0 },
        observedAt: NAVIGATION_NOW + x * 250,
        operationId: "op-corridor-cap-test",
        bidirectional: true,
      });
    }

    const seenBudgets: Array<{ readonly targetX: number; readonly maxNodes: number | undefined }> = [];
    let initialDirectFailed = false;
    const navigation = createMinecraftNavigation({
      body: createFakeBody({ position: start, ignoreSampleCells: true }),
      now: () => NAVIGATION_NOW,
      spatial: {
        ...harness.memory,
        async searchRouteCandidate(request) {
          seenBudgets.push({ targetX: request.target.x, maxNodes: request.budget?.maxNodes });
          if (!initialDirectFailed && Math.abs(request.target.x - target.x) < 1) {
            initialDirectFailed = true;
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
                nodesReached: 100,
                nodesExpanded: 100,
                edgesEvaluated: 200,
                surfaceReads: 200,
                sectionsRead: 1,
                staleReads: 0,
                corridorSkipped: 0,
                boundariesTruncated: false,
                durationMs: 2500,
                yieldCount: 1,
                maxSyncSliceMs: 10,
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
      delegationId: "corridor-relay-max-nodes-cap",
      target: { kind: "feet", position: target },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk", "step", "drop"],
    });

    assert.equal(result.status, "ARRIVED", result.summary);
    const directCall = seenBudgets.find((b) => Math.abs(b.targetX - target.x) < 1);
    const relayCall = seenBudgets.find((b) => b.targetX < target.x - 1);
    assert.ok(directCall !== undefined, `expected direct target search, got ${JSON.stringify(seenBudgets)}`);
    assert.ok(
      directCall.maxNodes !== undefined && directCall.maxNodes > 8_192,
      `expected uncapped final target maxNodes (>8192), got ${directCall.maxNodes}`
    );
    assert.ok(relayCall !== undefined, `expected an intermediate corridor relay search, got ${JSON.stringify(seenBudgets)}`);
    assert.ok(
      relayCall.maxNodes !== undefined && relayCall.maxNodes <= 8_192 && relayCall.maxNodes >= 3_072,
      `expected bounded corridor relay maxNodes in [3072, 8192], got ${relayCall.maxNodes}`
    );
  });
});

test("anti-maze fixes: corridor single-hop detour breaker, descent-limit preservation, and grounded-vine passthrough", async (t) => {
  await t.test("rejects excessive FOUND labyrinth detour on a short corridor relay and clears phantom edge immediately", async (sub) => {
    const harness = await createNavigationHarness();
    sub.after(() => harness.dispose());
    const start = { x: 0.5, y: 64, z: 0.5 };
    const relayWp = { x: 3.5, y: 64, z: 0.5 };
    const target = { x: 30.5, y: 64, z: 0.5 };
    await harness.observe(flatWorldObservations({ minX: -2, maxX: 32, minZ: -2, maxZ: 2, floorY: 63, airTop: 66 }));

    // Build a 40-step FOUND labyrinth detour for a 3m corridor hop.
    const mazeSteps: MinecraftRouteTransition[] = Array.from({ length: 40 }, (_, i) => ({
      kind: "walk" as const,
      from: { x: 0.5 + (i % 2), y: 64, z: 0.5 },
      to: { x: 0.5 + ((i + 1) % 2), y: 64, z: 0.5 },
      cost: 1,
      hazards: [],
    }));
    const blockedReports: Array<{ fromBucketKey: string; toBucketKey: string; reason: string }> = [];
    let initialDirectFailed = false;
    const navigation = createMinecraftNavigation({
      body: createFakeBody({ position: start, ignoreSampleCells: true }),
      now: () => NAVIGATION_NOW,
      spatial: {
        ...harness.memory,
        resolveCorridorRelays: () => ({
          waypoints: [relayWp, target],
          bucketKeys: ["overworld|0,32,0", "overworld|1,32,0", "overworld|15,32,0"],
          totalHops: 2,
          source: "corridor_lattice" as const,
        }),
        reportCorridorSegmentBlocked(input) {
          blockedReports.push(input);
        },
        async searchRouteCandidate(request) {
          if (!initialDirectFailed && Math.abs(request.target.x - target.x) < 1) {
            initialDirectFailed = true;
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
          if (Math.abs(request.target.x - relayWp.x) < 1) {
            return {
              status: "FOUND",
              assurance: "geometry_only",
              evidenceMode: "current",
              executable: true,
              needsRevalidation: false,
              from: request.body.feet,
              target: request.target,
              arrival: request.arrival,
              goalMetric: "3d",
              points: [request.body.feet, ...mazeSteps.map((s) => s.to)],
              transitions: mazeSteps,
              cost: 40,
              boundaries: [],
              prefix: null,
              corridorLimited: false,
              unavailableSections: [],
              reason: "maze detour",
              evaluatedAt: NAVIGATION_NOW,
              stats: {
                nodesReached: 100, nodesExpanded: 100, edgesEvaluated: 200, surfaceReads: 200,
                sectionsRead: 1, staleReads: 0, corridorSkipped: 0, boundariesTruncated: false,
                durationMs: 10, yieldCount: 0, maxSyncSliceMs: 10,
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
      delegationId: "corridor-single-hop-maze-breaker",
      target: { kind: "feet", position: target },
      arrival: { kind: "near", radius: 2 },
      allowedModes: ["walk", "step", "drop"],
    });

    assert.equal(result.status, "ARRIVED", result.summary);
    assert.ok(
      result.diagnostics.some((d) => d.includes("skipped excessive 40-step detour toward corridor relay")),
      `expected excessive detour diagnostic, got ${JSON.stringify(result.diagnostics)}`
    );
    assert.ok(
      blockedReports.length >= 2,
      `confirmed phantom detour must issue 2 reports to clear outMask immediately, got ${blockedReports.length}`
    );
  });

  await t.test("preserves elevationRejected.descent across calibration fallback so coordinator retries below minY", async (sub) => {
    const harness = await createNavigationHarness();
    sub.after(() => harness.dispose());
    // Off-center start (0.49, 64, 0.72) -> target (8.5, 64, 0.5) separated by an overhead wall
    // at x=4, y>=63 with a walkable underpass dipping to y=61 at x=3..5 (below minY=62).
    const obs = [];
    const solidFn = (x: number, y: number, z: number): boolean => {
      if (y <= 59 || y >= 67) return true;
      if (x < 0 || x > 9) return true;
      if (z < 0 || z > 1) return true;
      // Floor tops: x=0:63(64), x=1:62(63), x=2:61(62), x=3..5:60(61), x=6:61(62), x=7:62(63), x=8..9:63(64)
      const floorByX =
        x <= 0 ? 63 : x === 1 ? 62 : x === 2 ? 61 : x <= 5 ? 60 : x === 6 ? 61 : x === 7 ? 62 : 63;
      if (x === 4 && y >= 63) return true; // low ceiling at y=63 requires walking at y=61 underneath
      return y <= floorByX;
    };
    for (let x = -1; x <= 10; x += 1) {
      for (let z = -1; z <= 2; z += 1) {
        for (let y = 58; y <= 67; y += 1) {
          obs.push(blockStateObservation({ x, y, z }, solidFn(x, y, z) ? "stone" : "air", {}, { observedAt: NAVIGATION_NOW }));
        }
      }
    }
    await harness.observe(obs);

    const rules = createMinecraftNavigationRules();
    const capped = await harness.memory.searchRouteCandidate({
      dim: "overworld",
      target: { x: 8.5, y: 64, z: 0.5 },
      body: { feet: { x: 0.49, y: 64, z: 0.72 }, width: 0.6, height: 1.8, pose: "standing" },
      rules,
      allowed: ["walk", "step", "drop", "jump", "ladder"],
      arrival: { kind: "near", radius: 1 },
      calibrate: true,
      minY: 62,
      geometryLimits: { maxJumpDistance: 4 },
      evidenceMode: "remembered",
      budget: { maxNodes: 4000, maxEdges: 16000, maxSearchMs: 1500 },
    });
    assert.notEqual(capped.status, "FOUND", `expected capped search to fail at minY=62, got ${capped.status}: ${capped.reason}`);
    assert.equal(capped.elevationRejected?.descent, true, `expected descent rejection preserved, got ${JSON.stringify(capped.elevationRejected)}`);

    const navigation = createMinecraftNavigation({
      body: createFakeBody({ position: { x: 0.49, y: 64, z: 0.72 }, solid: solidFn, ignoreSampleCells: true }),
      now: () => NAVIGATION_NOW,
      spatial: harness.memory,
    });
    const travel = await navigation.travelTo({
      delegationId: "underpass-descent-retry",
      target: { kind: "feet", position: { x: 8.5, y: 64, z: 0.5 } },
      arrival: { kind: "near", radius: 1 },
      allowedModes: ["walk", "step", "drop", "jump", "ladder"],
    });
    assert.equal(travel.status, "ARRIVED", travel.summary);
  });

  await t.test("grounded hanging vine stubs and floor-touching cave_vines allow direct ground exits with ladder enabled, while climbable columns stay climbable", async (sub) => {
    const cases: readonly {
      readonly label: string;
      readonly block: string;
      readonly aboveBlock: string;
      readonly topBlock?: string;
      readonly allowed: readonly ("walk" | "step" | "drop" | "jump" | "ladder")[];
      readonly targetY: number;
      readonly targetZ: number;
      readonly expectKind: "drop" | "jump" | "ladder";
    }[] = [
      { label: "1-block vine stub on stone floor steps down in 1 drop", block: "vine", aboveBlock: "air", allowed: ["walk", "step", "drop", "jump", "ladder"], targetY: 63, targetZ: 1, expectKind: "drop" },
      { label: "floor-touching cave_vines on stone floor steps down in 1 drop", block: "cave_vines", aboveBlock: "cave_vines_plant", allowed: ["walk", "step", "drop", "jump", "ladder"], targetY: 63, targetZ: 1, expectKind: "drop" },
      { label: "1-block vine stub with jump+ladder only enables jump exit", block: "vine", aboveBlock: "air", allowed: ["jump", "ladder"], targetY: 64, targetZ: 2, expectKind: "jump" },
      { label: "real ladder column on stone floor climbs up normally", block: "ladder", aboveBlock: "ladder", topBlock: "ladder", allowed: ["walk", "step", "drop", "jump", "ladder"], targetY: 66, targetZ: 0, expectKind: "ladder" },
      { label: "continuous wall vine column on stone floor climbs up normally", block: "vine", aboveBlock: "vine", topBlock: "vine", allowed: ["walk", "step", "drop", "jump", "ladder"], targetY: 66, targetZ: 0, expectKind: "ladder" },
      { label: "upward twisting_vines column on stone floor climbs up normally", block: "twisting_vines_plant", aboveBlock: "twisting_vines_plant", topBlock: "twisting_vines", allowed: ["walk", "step", "drop", "jump", "ladder"], targetY: 66, targetZ: 0, expectKind: "ladder" },
    ];

    for (const tc of cases) {
      await sub.test(tc.label, async (tCase) => {
        const harness = await createNavigationHarness();
        tCase.after(() => harness.dispose());
        const obs = [];
        for (let x = -1; x <= 1; x += 1) {
          for (let z = -1; z <= 3; z += 1) {
            for (let y = 62; y <= 68; y += 1) {
              let block = "air";
              if (y === 62) block = "stone";
              else if (y === 63 && (z <= 0 || (tc.expectKind === "jump" && z >= 2))) block = "stone";
              else if (x === 0 && z === 0 && y === 64) block = tc.block;
              else if (x === 0 && z === 0 && y === 65) block = tc.aboveBlock;
              else if (x === 0 && z === 0 && y === 66 && tc.topBlock !== undefined) block = tc.topBlock;
              obs.push(blockStateObservation(
                { x, y, z },
                block,
                block === "ladder" ? { facing: "north" } : block === "vine" ? { north: "true" } : {},
                { observedAt: NAVIGATION_NOW }
              ));
            }
          }
        }
        await harness.observe(obs);

        const res = await harness.memory.searchRouteCandidate({
          dim: "overworld",
          target: { x: 0.5, y: tc.targetY, z: tc.targetZ + 0.5 },
          body: { feet: { x: 0.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8, pose: "standing" },
          rules: createMinecraftNavigationRules(),
          allowed: tc.allowed,
          arrival: { kind: "near", radius: 0.5 },
          calibrate: false,
          evidenceMode: "remembered",
          budget: { maxNodes: 2048, maxEdges: 8192, maxSearchMs: 1500 },
        });
        assert.equal(res.status, "FOUND", `[${tc.label}] got ${res.status} (${res.reason})`);
        assert.equal(res.transitions[0]?.kind, tc.expectKind, `[${tc.label}] first step kind mismatch`);
        if (tc.expectKind === "drop" || tc.expectKind === "jump") {
          assert.equal(res.transitions.length, 1, `[${tc.label}] should take direct 1-step ${tc.expectKind}, got ${res.transitions.length}`);
        }
      });
    }
  });

  await t.test("stale_walk_window retry pauses for STALE_WALK_SETTLE_MS, caps to scheduleRemaining, and aborts cleanly on signal", async (sub) => {
    const cases = [
      { label: "waits 150ms for deceleration to settle and arrives on retry", remainingAfterDriftMs: null, abortDuringSleep: false, expectedSleepMs: 150, expectedStatus: "ARRIVED" },
      { label: "caps settle pause to remaining maxWallTimeMs", remainingAfterDriftMs: 40, abortDuringSleep: false, expectedSleepMs: 40, expectedStatus: "ARRIVED" },
      { label: "aborts cleanly when signal fires during settle pause", remainingAfterDriftMs: null, abortDuringSleep: true, expectedSleepMs: 150, expectedStatus: "CANCELLED" },
    ] as const;

    for (const tc of cases) {
      await sub.test(tc.label, async (tCase) => {
        const harness = await createNavigationHarness();
        tCase.after(() => harness.dispose());
        await harness.observe(flatWorldObservations({ minX: -2, maxX: 8, minZ: -2, maxZ: 2, floorY: 63, airTop: 66 }));

        let currentNow = NAVIGATION_NOW;
        const maxWallTimeMs = 5_000;
        let injectedDrift = false;
        const sleepCalls: number[] = [];
        const abortController = new AbortController();

        const baseBody = createFakeBody({ position: { x: 0.5, y: 64, z: 0.5 } });
        let searchDone = false;
        let postSearchSnapshots = 0;
        const origCapture = baseBody.captureSnapshot.bind(baseBody);
        const driftingBody = {
          ...baseBody,
          captureSnapshot(options?: Parameters<typeof origCapture>[0]) {
            if (searchDone && !injectedDrift) {
              postSearchSnapshots += 1;
              if (postSearchSnapshots === 1) {
                // First pre-dispatch snapshot: 0.08m residual slide triggers
                // settled-walk re-verification (`distance3d(verifiedFrom, liveFeet) > 0`).
                baseBody.setPosition({ x: 0.58, y: 64, z: 0.5 });
              } else if (postSearchSnapshots === 2) {
                // Second snapshot after verification: another 0.08m (>0.05m) slide
                // triggers `invalidateWalkWindow` -> `state.staleWalkRetry = "pending"`.
                injectedDrift = true;
                baseBody.setPosition({ x: 0.66, y: 64, z: 0.5 });
                if (tc.remainingAfterDriftMs !== null) {
                  currentNow = NAVIGATION_NOW + maxWallTimeMs - tc.remainingAfterDriftMs;
                }
              }
            }
            return origCapture(options);
          },
        };
        const searchOrig = harness.memory.searchRouteCandidate.bind(harness.memory);
        const spatial = {
          ...harness.memory,
          async searchRouteCandidate(request: Parameters<typeof searchOrig>[0]) {
            const res = await searchOrig(request);
            if (res.status === "FOUND") searchDone = true;
            return res;
          },
        };

        const navigation = createMinecraftNavigation({
          body: driftingBody,
          now: () => currentNow,
          sleep: async (ms, signal) => {
            sleepCalls.push(ms);
            assert.ok(signal !== undefined, `[${tc.label}] settle sleep must receive AbortSignal`);
            if (tc.abortDuringSleep) {
              abortController.abort("user_cancelled_during_settle");
            }
          },
          spatial,
        });

        const result = await navigation.travelTo({
          delegationId: `stale-walk-settle-${tc.expectedStatus.toLowerCase()}`,
          target: { kind: "feet", position: { x: 4.5, y: 64, z: 0.5 } },
          arrival: { kind: "near", radius: 0.5 },
          allowedModes: ["walk"],
          budget: { maxWallTimeMs },
          signal: abortController.signal,
        });

        assert.equal(injectedDrift, true, `[${tc.label}] test fixture must trigger stale_walk_window drift`);
        assert.ok(sleepCalls.includes(tc.expectedSleepMs), `[${tc.label}] expected settle sleep ${tc.expectedSleepMs}ms, got ${JSON.stringify(sleepCalls)}`);
        assert.equal(result.status, tc.expectedStatus, `[${tc.label}] ${result.summary}`);
      });
    }
  });

  await t.test("unverified INSUFFICIENT_EVIDENCE partial prefix checks measured corridor and pre-warms before marching into a dead-end", async (sub) => {
    const cases = [
      {
        label: "corridor pre-warm unlocks complete FOUND direct route instead of dead-end prefix",
        hasCorridor: true,
        recheckFindsDirect: true,
        allowFrontier: false,
        expectRelayUsed: false,
        expectDirectUnlocked: true,
        expectDeadEndVisited: false,
      },
      {
        label: "prefers measured corridor relay over unverified dead-end prefix when re-search still fails",
        hasCorridor: true,
        recheckFindsDirect: false,
        allowFrontier: false,
        expectRelayUsed: true,
        expectDirectUnlocked: false,
        expectDeadEndVisited: false,
      },
      {
        label: "negative: allowFrontier=true preserves frontier partial prefix without corridor override",
        hasCorridor: true,
        recheckFindsDirect: true,
        allowFrontier: true,
        expectRelayUsed: false,
        expectDirectUnlocked: false,
        expectDeadEndVisited: true,
      },
      {
        label: "negative: without measured corridor, executes original partial prefix unchanged",
        hasCorridor: false,
        recheckFindsDirect: false,
        allowFrontier: false,
        expectRelayUsed: false,
        expectDirectUnlocked: false,
        expectDeadEndVisited: true,
      },
    ] as const;

    for (const tc of cases) {
      await sub.test(tc.label, async (tCase) => {
        const harness = await createNavigationHarness();
        tCase.after(() => harness.dispose());
        await harness.observe(flatWorldObservations({ minX: -2, maxX: 16, minZ: -6, maxZ: 6, floorY: 63, airTop: 66 }));

        const start = { x: 0.5, y: 64, z: 0.5 };
        const deadEnd = { x: 3.5, y: 64, z: 0.5 };
        const relayPoint = { x: 0.5, y: 64, z: -4.5 };
        const target = { x: 14.5, y: 64, z: 0.5 };

        let deadEndStepped = false;
        const baseBody = createFakeBody({ position: start });
        const origMove = baseBody.actions.moveStep.bind(baseBody.actions);
        const origWalk = baseBody.actions.walkWaypoints?.bind(baseBody.actions);
        const trackedBody = {
          ...baseBody,
          actions: {
            ...baseBody.actions,
            async moveStep(req: Parameters<typeof origMove>[0]) {
              const res = await origMove(req);
              if (baseBody.position.x >= 2.5 && Math.abs(baseBody.position.z - 0.5) < 1) deadEndStepped = true;
              return res;
            },
            ...(origWalk === undefined
              ? {}
              : {
                  async walkWaypoints(req: Parameters<typeof origWalk>[0]) {
                    const res = await origWalk(req);
                    if (req.waypoints.some((w) => w.x >= 2.5 && Math.abs(w.z - 0.5) < 1 && w.x < 10)) {
                      deadEndStepped = true;
                    }
                    return res;
                  },
                }),
          },
        };

        const searchOrig = harness.memory.searchRouteCandidate.bind(harness.memory);
        let firstColdSearchDone = false;
        let prewarmed = false;
        let resolveRelayCalls = 0;

        const deadEndTransitions: MinecraftRouteTransition[] = [
          { kind: "walk", from: { x: 0.5, y: 64, z: 0.5 }, to: { x: 1.5, y: 64, z: 0.5 }, cost: 1, hazards: [] },
          { kind: "walk", from: { x: 1.5, y: 64, z: 0.5 }, to: { x: 2.5, y: 64, z: 0.5 }, cost: 1, hazards: [] },
          { kind: "walk", from: { x: 2.5, y: 64, z: 0.5 }, to: deadEnd, cost: 1, hazards: [] },
        ];

        const spatial = {
          ...harness.memory,
          async prepareRouteSections() {
            prewarmed = true;
            return Object.freeze({
              requested: 4,
              prepared: 4,
              alreadyResident: 0,
              noRecord: 0,
              notReady: 0,
              evicted: 0,
              failed: false,
              capacity: null,
            });
          },
          resolveCorridorRelays() {
            resolveRelayCalls += 1;
            if (!tc.hasCorridor) return null;
            return Object.freeze({
              waypoints: Object.freeze([relayPoint, { x: 14.5, y: 64, z: -4.5 }, target]),
              bucketKeys: Object.freeze(["overworld:0,32,0", "overworld:0,32,-3", "overworld:7,32,-3", "overworld:7,32,0"]),
              totalHops: 14,
              exact: true,
              doorwayCount: 0,
              hasVertical: false,
            });
          },
          async searchRouteCandidate(request: MinecraftRouteSearchRequest) {
            // Initial cold search toward final target returns INSUFFICIENT_EVIDENCE
            // with an unverified dead-end prefix leaving >6m remaining (11m).
            const isFinalTarget = Math.hypot(request.target.x - target.x, request.target.z - target.z) <= 1.5;
            if (isFinalTarget && !firstColdSearchDone) {
              firstColdSearchDone = true;
              const base = await searchOrig(request);
              return Object.freeze({
                ...base,
                status: "INSUFFICIENT_EVIDENCE" as const,
                executable: false,
                points: Object.freeze([request.body.feet]),
                transitions: Object.freeze([]),
                unavailableSections: Object.freeze([]),
                reason: "cold detour sections unavailable; dead-end partial prefix only",
                prefix: Object.freeze({
                  atStart: false,
                  endpoint: deadEnd,
                  distanceToTarget: 11,
                  points: Object.freeze([start, { x: 1.5, y: 64, z: 0.5 }, { x: 2.5, y: 64, z: 0.5 }, deadEnd]),
                  transitions: Object.freeze(deadEndTransitions),
                }),
              });
            }
            // Pre-warmed direct re-search toward final target from start:
            if (isFinalTarget && prewarmed && !tc.recheckFindsDirect && request.body.feet.x < 2) {
              const base = await searchOrig(request);
              return Object.freeze({
                ...base,
                status: "INSUFFICIENT_EVIDENCE" as const,
                executable: false,
                points: Object.freeze([request.body.feet]),
                transitions: Object.freeze([]),
                unavailableSections: Object.freeze([]),
                reason: "direct route still incomplete after prewarm",
                prefix: null,
              });
            }
            // Normal direct or relay search succeeds via an escape path around z=-4.5
            if (isFinalTarget && tc.recheckFindsDirect && prewarmed) {
              const directPath: MinecraftRouteTransition[] = [
                { kind: "walk", from: start, to: { x: 0.5, y: 64, z: -0.5 }, cost: 1, hazards: [] },
                { kind: "walk", from: { x: 0.5, y: 64, z: -0.5 }, to: { x: 0.5, y: 64, z: -1.5 }, cost: 1, hazards: [] },
                { kind: "walk", from: { x: 0.5, y: 64, z: -1.5 }, to: { x: 0.5, y: 64, z: -2.5 }, cost: 1, hazards: [] },
              ];
              // Build clean path along z=-2.5 from x=0.5 to x=14.5 then to z=0.5
              for (let x = 0; x < 14; x += 1) {
                directPath.push({
                  kind: "walk",
                  from: { x: x + 0.5, y: 64, z: -2.5 },
                  to: { x: x + 1.5, y: 64, z: -2.5 },
                  cost: 1,
                  hazards: [],
                });
              }
              directPath.push(
                { kind: "walk", from: { x: 14.5, y: 64, z: -2.5 }, to: { x: 14.5, y: 64, z: -1.5 }, cost: 1, hazards: [] },
                { kind: "walk", from: { x: 14.5, y: 64, z: -1.5 }, to: { x: 14.5, y: 64, z: -0.5 }, cost: 1, hazards: [] },
                { kind: "walk", from: { x: 14.5, y: 64, z: -0.5 }, to: target, cost: 1, hazards: [] },
              );
              const base = await searchOrig(request);
              return Object.freeze({
                ...base,
                status: "FOUND" as const,
                executable: true,
                points: Object.freeze([start, ...directPath.map((e) => e.to)]),
                transitions: Object.freeze(directPath),
                prefix: null,
              });
            }
            return searchOrig(request);
          },
        };

        const navigation = createMinecraftNavigation({
          body: trackedBody,
          now: () => NAVIGATION_NOW,
          spatial,
        });

        const result = await navigation.travelTo({
          delegationId: `unverified-prefix-${tc.label.slice(0, 18)}`,
          target: { kind: "feet", position: target },
          arrival: { kind: "near", radius: 1, allowFrontier: tc.allowFrontier },
          allowedModes: ["walk"],
        });

        assert.equal(deadEndStepped, tc.expectDeadEndVisited, `[${tc.label}] deadEndStepped mismatch (diag=${JSON.stringify(result.diagnostics)})`);
        if (tc.expectDirectUnlocked) {
          assert.equal(result.status, "ARRIVED", `[${tc.label}] ${result.summary}`);
          assert.ok(
            result.diagnostics.some((d) => d.includes("pre-warming measured corridor unlocked direct FOUND route")),
            `[${tc.label}] expected direct-unlocked diagnostic, got ${JSON.stringify(result.diagnostics)}`
          );
        } else if (tc.expectRelayUsed) {
          assert.equal(result.status, "ARRIVED", `[${tc.label}] ${result.summary}`);
          assert.ok(
            result.diagnostics.some((d) => d.includes("preferred measured corridor over unverified INSUFFICIENT_EVIDENCE partial prefix")),
            `[${tc.label}] expected relay-preferred diagnostic, got ${JSON.stringify(result.diagnostics)}`
          );
        } else if (tc.allowFrontier) {
          assert.equal(resolveRelayCalls, 0, `[${tc.label}] allowFrontier=true must not invoke corridor override on frontier prefix`);
        }
      });
    }
  });
});
