import assert from "node:assert/strict";
import test from "node:test";

import type { MinecraftActionResult, MinecraftWalkWaypointsActionRequest } from "../src/actions/types.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import type { MinecraftCapabilityBody } from "../src/capabilities/types.ts";
import {
  CAPABILITY_EPOCH,
  CAPABILITY_NOW,
  CAPABILITY_OWNER,
  CAPABILITY_WORLD,
  createCapabilityBody,
  stubNavigation,
} from "./fixtures/capability-body.ts";

function makeWalkReceipt(
  status: MinecraftActionResult["status"] = "completed",
  stopReason: string | null = null
): MinecraftActionResult {
  const confirmed = status === "completed";
  return Object.freeze({
    actionId: "walk-direct-1",
    actionType: "walk_waypoints",
    status,
    acceptedAt: CAPABILITY_NOW,
    startedAt: CAPABILITY_NOW,
    returnedAt: CAPABILITY_NOW,
    sourceEpoch: CAPABILITY_EPOCH,
    environmentRevision: `capability-env:${CAPABILITY_EPOCH}:overworld`,
    worldIdentity: CAPABILITY_WORLD,
    worldGeneration: "generation-1",
    ownerId: CAPABILITY_OWNER,
    dimension: "overworld",
    target: {},
    inputs: {},
    sdkOutcome: status === "unknown" ? "unknown" : "returned",
    observedOutcome: confirmed ? "confirmed" : status === "unknown" ? "unknown" : "not_observed",
    stopReason,
    expectedEffects: [],
    observedEffects: [],
    effectsKnown: status !== "unknown",
    attribution: confirmed ? "exact_target_effect" : "not_observed",
    beforeCaptureId: null,
    afterCaptureId: null,
    sourceEventIds: [],
    eventSequences: [],
    evidenceRefs: [],
    resourceChanges: [],
    controlState: null,
    diagnostics: [],
    summary: `walk_waypoints:${status}`,
  });
}

function flatTerrain(x: number, y: number, z: number): string {
  return y <= 63 ? "stone" : "air";
}

function attachWalkWaypoints(
  body: ReturnType<typeof createCapabilityBody>,
  handler: (
    request: MinecraftWalkWaypointsActionRequest,
    walkCalls: MinecraftWalkWaypointsActionRequest[]
  ) => Promise<MinecraftActionResult> | MinecraftActionResult
): {
  readonly wrappedBody: MinecraftCapabilityBody;
  readonly walkCalls: MinecraftWalkWaypointsActionRequest[];
} {
  const walkCalls: MinecraftWalkWaypointsActionRequest[] = [];
  const wrappedBody: MinecraftCapabilityBody = {
    ...body,
    actions: {
      ...body.actions,
      async walkWaypoints(request) {
        walkCalls.push(request);
        return handler(request, walkCalls);
      },
    },
  };
  return { wrappedBody, walkCalls };
}

test("entity.engage uses direct walkWaypoints chase on safe short terrain without invoking A* navigation", async (t) => {
  const cases = [
    {
      label: "flat ground knockback recovery (4.5m)",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: flatTerrain,
      expectedStepUp: false,
      expectedStepDown: false,
      expectedWaypointY: 64,
    },
    {
      label: "single-block step-up onto multi-cell ledge (y=65)",
      targetPos: { x: 4.5, y: 65, z: 0.5 },
      blockAt: (x: number, y: number) => {
        if (x >= 1) return y <= 64 ? "stone" : "air";
        return y <= 63 ? "stone" : "air";
      },
      expectedStepUp: true,
      expectedStepDown: false,
      expectedWaypointY: 65,
    },
    {
      label: "single-block step-down into multi-cell basin (y=63)",
      targetPos: { x: 4.5, y: 63, z: 0.5 },
      blockAt: (x: number, y: number) => {
        if (x >= 1) return y <= 62 ? "stone" : "air";
        return y <= 63 ? "stone" : "air";
      },
      expectedStepUp: false,
      expectedStepDown: true,
      expectedWaypointY: 63,
    },
    {
      label: "step-up ridge then step-down back to y=64",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: (x: number, y: number) => {
        if (x === 1) return y <= 64 ? "stone" : "air";
        return y <= 63 ? "stone" : "air";
      },
      expectedStepUp: true,
      expectedStepDown: true,
      expectedWaypointY: 64,
    },
    {
      label: "step-down trough then step-up back to y=64",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: (x: number, y: number) => {
        if (x === 1) return y <= 62 ? "stone" : "air";
        return y <= 63 ? "stone" : "air";
      },
      expectedStepUp: true,
      expectedStepDown: true,
      expectedWaypointY: 64,
    },
    {
      label: "open diagonal stride with passable carpet and grass",
      targetPos: { x: 3.5, y: 64, z: 3.5 },
      blockAt: (x: number, y: number, z: number) => {
        if (y <= 63) return "stone";
        if (y === 64 && x === 1 && z === 1) return "red_carpet";
        if (y === 64 && x === 2 && z === 1) return "short_grass";
        return "air";
      },
      expectedStepUp: false,
      expectedStepDown: false,
      expectedWaypointY: 64,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.label, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 42, type: "mob", name: "zombie", position: { ...row.targetPos } }],
        blockAt: row.blockAt,
      });
      const nav = stubNavigation(body, { moveTo: { x: row.targetPos.x - 1.5, y: row.targetPos.y, z: row.targetPos.z } });
      const { wrappedBody, walkCalls } = attachWalkWaypoints(body, (req) => {
        body.setPosition({ ...req.waypoints[0]! });
        return makeWalkReceipt("completed");
      });

      const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
        delegationId: `direct-safe-${row.label}`,
        entityId: 42,
        maxSwings: 1,
      });

      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.stopReason, "max_swings_reached");
      assert.equal(result.swings, 1);
      assert.equal(result.hitsConfirmed, 1);
      assert.equal(nav.requests.length, 0, "safe short chase must bypass A* navigation");
      assert.equal(walkCalls.length, 1);
      assert.equal(walkCalls[0]!.allowStepUp, row.expectedStepUp);
      assert.equal(walkCalls[0]!.allowStepDown, row.expectedStepDown);
      assert.equal(walkCalls[0]!.waypoints[0]!.y, row.expectedWaypointY);
    });
  }
});

test("entity.engage refuses direct chase on hazards, obstacles, cliffs, unobserved blocks, or out-of-envelope targets and falls back to navigation", async (t) => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly targetPos: { x: number; y: number; z: number };
    readonly blockAt: (x: number, y: number, z: number) => string | null;
  }> = [
    {
      label: "lava pool in path",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: (x, y) => (x === 2 && y === 63 ? "lava" : flatTerrain(x, y, 0)),
    },
    {
      label: "water channel in path",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: (x, y) => (x === 2 && y === 63 ? "water" : flatTerrain(x, y, 0)),
    },
    {
      label: "cactus hazard at body level",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: (x, y) => (x === 2 && y === 64 ? "cactus" : flatTerrain(x, y, 0)),
    },
    {
      label: "cobweb slowdown hazard",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: (x, y) => (x === 2 && y === 64 ? "cobweb" : flatTerrain(x, y, 0)),
    },
    {
      label: "2-block cliff drop",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: (x, y) => (x === 2 && y >= 62 ? "air" : flatTerrain(x, y, 0)),
    },
    {
      label: "2-block solid wall",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: (x, y) => (x === 2 && (y === 64 || y === 65) ? "stone" : flatTerrain(x, y, 0)),
    },
    {
      label: "low ceiling above takeoff cell on step-up",
      targetPos: { x: 4.5, y: 65, z: 0.5 },
      blockAt: (x, y) => {
        if (x === 1 && y === 66) return "stone";
        if (x >= 2) return y <= 64 ? "stone" : "air";
        return flatTerrain(x, y, 0);
      },
    },
    {
      label: "oak_fence non-solid floor",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: (x, y) => (x === 2 && y === 63 ? "oak_fence" : flatTerrain(x, y, 0)),
    },
    {
      label: "diagonal pillar blocking corner squeeze",
      targetPos: { x: 3.5, y: 64, z: 3.5 },
      blockAt: (x, y, z) => (x === 1 && z === 0 && (y === 64 || y === 65) ? "stone" : flatTerrain(x, y, z)),
    },
    {
      label: "diagonal lava hazard at corner floor",
      targetPos: { x: 3.5, y: 64, z: 3.5 },
      blockAt: (x, y, z) => (x === 1 && z === 0 && y === 63 ? "lava" : flatTerrain(x, y, z)),
    },
    {
      label: "unobserved block in corridor",
      targetPos: { x: 4.5, y: 64, z: 0.5 },
      blockAt: (x, y) => (x === 2 && y === 63 ? null : flatTerrain(x, y, 0)),
    },
    {
      label: "target beyond 5.5m direct-chase envelope",
      targetPos: { x: 7.0, y: 64, z: 0.5 },
      blockAt: flatTerrain,
    },
    {
      label: "vertical delta > 1.25m",
      targetPos: { x: 4.5, y: 66.0, z: 0.5 },
      blockAt: flatTerrain,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 42, type: "mob", name: "zombie", position: { ...row.targetPos } }],
        blockAt: row.blockAt,
      });
      const nav = stubNavigation(body, {
        moveTo: { x: row.targetPos.x - 1.5, y: row.targetPos.y, z: row.targetPos.z },
      });
      const { wrappedBody, walkCalls } = attachWalkWaypoints(body, () => {
        throw new Error("walkWaypoints must not run on unsafe or out-of-envelope terrain");
      });

      const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
        delegationId: `direct-reject-${row.label}`,
        entityId: 42,
        maxSwings: 1,
      });

      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.stopReason, "max_swings_reached");
      assert.equal(walkCalls.length, 0);
      assert.equal(nav.requests.length, 1, "unsafe path must fall back to A* navigation");
    });
  }
});

test("entity.engage actively closes knockback distance during swing cooldown without invoking A* navigation", async (t) => {
  for (const [label, delayedKnockback] of [
    ["immediate post-hit knockback past 2.3m", false],
    ["delayed knockback observed after 100ms settle window", true],
  ] as const) {
    await t.test(label, async (t) => {
      let now = 10_000;
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
      let hitCount = 0;
      let knockbackApplied = false;
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 42, type: "mob", name: "zombie", position: { x: 2.3, y: 64, z: 0.5 } }],
        blockAt: flatTerrain,
        onCapture: (_seq, state) => {
          if (delayedKnockback && hitCount === 1 && !knockbackApplied && Date.now() >= now + 100) {
            knockbackApplied = true;
            body.setEntityPosition(42, { x: 4.2, y: 64, z: 0.5 });
          }
          void state;
        },
      });
      const nav = stubNavigation(body);
      const walkCalls: MinecraftWalkWaypointsActionRequest[] = [];
      const wrappedBody: MinecraftCapabilityBody = {
        ...body,
        actions: {
          ...body.actions,
          async hitEntity(req) {
            hitCount += 1;
            const receipt = await body.actions.hitEntity(req);
            if (hitCount === 1 && !delayedKnockback) {
              body.setEntityPosition(42, { x: 4.2, y: 64, z: 0.5 });
            }
            return receipt;
          },
          async walkWaypoints(req) {
            walkCalls.push(req);
            t.mock.timers.tick(180);
            body.setPosition({ ...req.waypoints[0]! });
            return makeWalkReceipt("completed");
          },
        },
      };

      const pending = createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
        delegationId: `cooldown-chase-${label}`,
        entityId: 42,
        maxSwings: 2,
      });

      // Step virtual clock cleanly across settle + remaining cooldown.
      for (let step = 0; step < 15; step += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        t.mock.timers.tick(100);
      }
      const result = await pending;

      assert.equal(result.status, "partial", result.summary);
      assert.equal(result.stopReason, "max_swings_reached");
      assert.equal(result.swings, 2);
      assert.equal(result.hitsConfirmed, 2);
      assert.equal(nav.requests.length, 0, "knockback chase during cooldown must eliminate A* navigation");
      assert.equal(walkCalls.length, 1);
      assert.ok(
        walkCalls[0]!.maxDurationMs! <= 420,
        `expected cooldown walk budget <= 420ms, got ${walkCalls[0]!.maxDurationMs}`
      );
    });
  }
});

test("entity.engage enforces shield guard, minHealth, consecutive direct-chase cap, and cancellation boundaries", async (t) => {
  await t.test("shielded engagement never bypasses off-hand shield guard with direct chase", async () => {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      heldItem: { name: "stone_sword", count: 1 },
      slots: [{ slot: 45, name: "shield", count: 1 }],
      entities: [{ id: 42, type: "mob", name: "skeleton", position: { x: 4.5, y: 64, z: 0.5 } }],
      blockAt: flatTerrain,
    });
    const nav = stubNavigation(body, { moveTo: { x: 2.5, y: 64, z: 0.5 } });
    const { wrappedBody, walkCalls } = attachWalkWaypoints(body, () => {
      throw new Error("walkWaypoints must not run while useOffHandShield is enabled");
    });

    const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
      delegationId: "shielded-no-direct-chase",
      entityId: 42,
      maxSwings: 1,
      useOffHandShield: true,
    });

    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "max_swings_reached");
    assert.equal(walkCalls.length, 0);
    assert.equal(nav.requests.length, 1);
  });

  await t.test("minHealth reached after direct chase stops before falling back to navigation", async () => {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      health: 12,
      heldItem: { name: "stone_sword", count: 1 },
      entities: [{ id: 42, type: "mob", name: "zombie", position: { x: 4.8, y: 64, z: 0.5 } }],
      blockAt: flatTerrain,
    });
    const nav = stubNavigation(body);
    const { wrappedBody, walkCalls } = attachWalkWaypoints(body, () => {
      body.setHealth(5);
      return makeWalkReceipt("completed");
    });

    const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
      delegationId: "direct-chase-min-health",
      entityId: 42,
      maxSwings: 2,
      minHealth: 8,
    });

    assert.equal(result.status, "blocked", result.summary);
    assert.equal(result.stopReason, "min_health_reached");
    assert.equal(walkCalls.length, 1);
    assert.equal(nav.requests.length, 0);
  });

  await t.test("minHealth reached during cooldown settle aborts before chasing or swinging again", async (t) => {
    const start = 20_000;
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    let hitCount = 0;
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      health: 12,
      heldItem: { name: "stone_sword", count: 1 },
      entities: [{ id: 42, type: "mob", name: "zombie", position: { x: 2.0, y: 64, z: 0.5 } }],
      blockAt: flatTerrain,
      onCapture: () => {
        if (hitCount === 1 && Date.now() >= start + 100) {
          body.setHealth(6);
          body.setEntityPosition(42, { x: 4.2, y: 64, z: 0.5 });
        }
      },
    });
    const nav = stubNavigation(body);
    const walkCalls: MinecraftWalkWaypointsActionRequest[] = [];
    const wrappedBody: MinecraftCapabilityBody = {
      ...body,
      actions: {
        ...body.actions,
        async hitEntity(req) {
          hitCount += 1;
          return body.actions.hitEntity(req);
        },
        async walkWaypoints(req) {
          walkCalls.push(req);
          return makeWalkReceipt("completed");
        },
      },
    };

    const pending = createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
      delegationId: "cooldown-min-health",
      entityId: 42,
      maxSwings: 2,
      minHealth: 8,
    });

    for (let step = 0; step < 5; step += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      t.mock.timers.tick(100);
    }
    const result = await pending;

    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "min_health_reached");
    assert.equal(result.swings, 1);
    assert.equal(walkCalls.length, 0);
    assert.equal(nav.requests.length, 0);
  });

  await t.test("caps consecutive partial direct chases at 4 and falls back to navigation with fresh target position", async () => {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      heldItem: { name: "stone_sword", count: 1 },
      entities: [{ id: 42, type: "mob", name: "zombie", position: { x: 5.2, y: 64, z: 0.5 } }],
      blockAt: flatTerrain,
    });
    const nav = stubNavigation(body, { moveTo: { x: 4.4, y: 64, z: 0.5 } });
    let step = 0;
    const { wrappedBody, walkCalls } = attachWalkWaypoints(body, () => {
      step += 1;
      // Each direct chase makes > 0.3m progress but stays > 3.2m away.
      body.setPosition({ x: 0.5 + step * 0.35, y: 64, z: 0.5 });
      if (step === 4) {
        body.setEntityPosition(42, { x: 6.4, y: 64, z: 0.5 });
      }
      return makeWalkReceipt("completed");
    });

    const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
      delegationId: "direct-chase-cap",
      entityId: 42,
      maxSwings: 1,
    });

    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "max_swings_reached");
    assert.equal(walkCalls.length, 4, "must cap consecutive direct chases before falling back");
    assert.equal(nav.requests.length, 1);
    assert.deepEqual(nav.requests[0]!.target, { kind: "cell", position: { x: 6, y: 64, z: 0 } });
  });

  await t.test("resets consecutive direct-chase cap after a progressed navigation step so direct chase resumes", async () => {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      heldItem: { name: "stone_sword", count: 1 },
      entities: [{ id: 42, type: "mob", name: "zombie", position: { x: 5.2, y: 64, z: 0.5 } }],
      blockAt: flatTerrain,
    });
    // Navigation closes distance from 4.5m -> 4.0m (still > 3.2m melee reach, within 5.5m direct-chase envelope).
    const nav = stubNavigation(body, { moveTo: { x: 2.4, y: 64, z: 0.5 } });
    let step = 0;
    const { wrappedBody, walkCalls } = attachWalkWaypoints(body, (req) => {
      step += 1;
      if (step <= 4) {
        body.setPosition({ x: 0.5 + step * 0.35, y: 64, z: 0.5 });
        if (step === 4) {
          body.setEntityPosition(42, { x: 6.4, y: 64, z: 0.5 });
        }
      } else {
        body.setPosition({ ...req.waypoints[0]! });
      }
      return makeWalkReceipt("completed");
    });

    const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
      delegationId: "direct-chase-reset-after-nav",
      entityId: 42,
      maxSwings: 1,
    });

    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "max_swings_reached");
    assert.equal(result.hitsConfirmed, 1);
    assert.equal(nav.requests.length, 1, "direct chase must resume after progressed navigation instead of calling nav twice");
    assert.equal(walkCalls.length, 5);
  });

  await t.test("aborts cleanly when cancelled during pre-swing direct chase or cooldown chase", async (t) => {
    await t.test("pre-swing direct chase cancel", async () => {
      const controller = new AbortController();
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 42, type: "mob", name: "zombie", position: { x: 4.5, y: 64, z: 0.5 } }],
        blockAt: flatTerrain,
      });
      const nav = stubNavigation(body);
      const { wrappedBody } = attachWalkWaypoints(body, () => {
        controller.abort();
        return makeWalkReceipt("cancelled", "aborted");
      });

      const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
        delegationId: "direct-chase-abort",
        entityId: 42,
        maxSwings: 2,
        signal: controller.signal,
      });

      assert.equal(result.status, "cancelled", result.summary);
      assert.equal(result.stopReason, "aborted");
      assert.equal(result.swings, 0);
      assert.equal(nav.requests.length, 0);
    });

    await t.test("cooldown direct chase cancel", async () => {
      const controller = new AbortController();
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 42, type: "mob", name: "zombie", position: { x: 2.0, y: 64, z: 0.5 } }],
        blockAt: flatTerrain,
      });
      const nav = stubNavigation(body);
      const wrappedBody: MinecraftCapabilityBody = {
        ...body,
        actions: {
          ...body.actions,
          async hitEntity(req) {
            const receipt = await body.actions.hitEntity(req);
            body.setEntityPosition(42, { x: 4.2, y: 64, z: 0.5 });
            return receipt;
          },
          async walkWaypoints() {
            controller.abort();
            return makeWalkReceipt("cancelled", "aborted");
          },
        },
      };

      const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
        delegationId: "cooldown-chase-abort",
        entityId: 42,
        maxSwings: 2,
        signal: controller.signal,
      });

      assert.equal(result.status, "cancelled", result.summary);
      assert.equal(result.stopReason, "aborted");
      assert.equal(result.swings, 1);
      assert.equal(nav.requests.length, 0);
    });
  });
});

function openWaterPool(_x: number, y: number, _z: number): string {
  if (y <= 55) return "stone";
  if (y <= 64) return "water";
  return "air";
}

test("entity.engage performs live-re-aimed aquatic chase in water without invoking land A* navigation", async (t) => {
  await t.test("tracks a moving cod across swim pulses and never switches to a closer bystander", async () => {
    const looks: Array<{ yaw: number; pitch: number }> = [];
    const presses: Array<{ keys: Record<string, boolean | undefined>; durationMs: number }> = [];
    let pulse = 0;
    const body = createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      inWater: true,
      onGround: false,
      oxygen: 18,
      heldItem: { name: "stone_sword", count: 1 },
      entities: [
        { id: 77, type: "mob", name: "cod", position: { x: 6.5, y: 62, z: 0.5 } },
        { id: 78, type: "mob", name: "cod", position: { x: 1.5, y: 62, z: 0.5 } },
      ],
      blockAt: openWaterPool,
      press: (keys, durationMs, state) => {
        presses.push({ keys: { ...keys }, durationMs });
        pulse += 1;
        if (pulse === 1) {
          // Player swims +2.5m east; fish darts north (+z) so pulse 2 must re-aim live.
          state.position = { x: 3.0, y: 62, z: 0.5 };
          body.setEntityPosition(77, { x: 5.5, y: 62, z: 3.5 });
        } else {
          state.position = { x: 4.5, y: 62, z: 2.5 };
        }
      },
    });
    const nav = stubNavigation(body);
    const wrappedBody: MinecraftCapabilityBody = {
      ...body,
      actions: {
        ...body.actions,
        async look(req) {
          if (typeof req.yaw === "number" && typeof req.pitch === "number") {
            looks.push({ yaw: req.yaw, pitch: req.pitch });
          }
          return body.actions.look(req);
        },
      },
    };

    const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
      delegationId: "aquatic-live-chase",
      entityId: 77,
      expectedName: "cod",
      maxSwings: 1,
    });

    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "max_swings_reached");
    assert.equal(result.swings, 1);
    assert.equal(result.hitsConfirmed, 1);
    assert.equal(nav.requests.length, 0, "aquatic chase must not call land-only A* navigation");
    assert.equal(presses.length, 2);
    assert.equal(presses[0]!.keys.forward, true);
    assert.equal(presses[0]!.keys.sprint, true, "submerged level chase should sprint-swim");
    assert.ok(presses[0]!.durationMs <= 500, `expected bounded swim pulse <= 500ms, got ${presses[0]!.durationMs}`);
    assert.equal(looks.length, 2);
    assert.notEqual(
      Math.round(looks[0]!.yaw * 100),
      Math.round(looks[1]!.yaw * 100),
      "second pulse must re-aim toward the cod's live updated position"
    );
    assert.equal(body.calls.includes("hit:77"), true);
    assert.equal(body.calls.includes("hit:78"), false, "must never switch to closer bystander entity");
  });

  await t.test("dives vertically underwater when target is directly below instead of rejecting out_of_reach", async () => {
    const looks: Array<{ yaw: number; pitch: number }> = [];
    const presses: Array<{ keys: Record<string, boolean | undefined>; durationMs: number }> = [];
    const body = createCapabilityBody({
      position: { x: 0.5, y: 63, z: 0.5 },
      inWater: true,
      onGround: false,
      oxygen: 20,
      heldItem: { name: "stone_sword", count: 1 },
      entities: [{ id: 77, type: "mob", name: "cod", position: { x: 1.0, y: 59.5, z: 0.5 } }],
      blockAt: openWaterPool,
      press: (keys, durationMs, state) => {
        presses.push({ keys: { ...keys }, durationMs });
        state.position = { x: 0.8, y: 61.0, z: 0.5 };
      },
    });
    const nav = stubNavigation(body);
    const wrappedBody: MinecraftCapabilityBody = {
      ...body,
      actions: {
        ...body.actions,
        async look(req) {
          if (typeof req.yaw === "number" && typeof req.pitch === "number") {
            looks.push({ yaw: req.yaw, pitch: req.pitch });
          }
          return body.actions.look(req);
        },
      },
    };

    const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
      delegationId: "aquatic-dive-chase",
      entityId: 77,
      maxSwings: 1,
    });

    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "max_swings_reached");
    assert.equal(result.hitsConfirmed, 1);
    assert.equal(nav.requests.length, 0);
    assert.equal(presses.length, 1);
    assert.equal(presses[0]!.keys.forward, true);
    assert.equal(presses[0]!.keys.sprint, true, "surface dive must hold sprint to enter 1.13+ dive-swim pose");
    assert.equal(presses[0]!.keys.jump, undefined, "diving pulse must not hold jump");
    assert.ok(looks[0]!.pitch <= -0.35, `expected downward dive pitch <= -0.35, got ${looks[0]!.pitch}`);
  });

  await t.test("releases active floatGuard before diving and aborts cleanly if cancelled during release", async (t) => {
    for (const [label, cancelDuringRelease] of [
      ["releases floatGuard and completes dive hit", false],
      ["cancels cleanly if aborted during floatGuard release", true],
    ] as const) {
      await t.test(label, async () => {
        const controller = new AbortController();
        const floatCalls: Array<{ state: string }> = [];
        let floating = true;
        const body = createCapabilityBody({
          position: { x: 0.5, y: 63, z: 0.5 },
          inWater: true,
          onGround: false,
          oxygen: 20,
          heldItem: { name: "stone_sword", count: 1 },
          entities: [{ id: 77, type: "mob", name: "cod", position: { x: 1.0, y: 59.5, z: 0.5 } }],
          blockAt: openWaterPool,
          press: (_keys, _durationMs, state) => {
            state.position = { x: 0.8, y: 61.0, z: 0.5 };
          },
        });
        const nav = stubNavigation(body);
        const wrappedBody: MinecraftCapabilityBody = {
          ...body,
          actions: {
            ...body.actions,
            get floating() {
              return floating;
            },
            async floatGuard(req) {
              floatCalls.push({ state: req.state });
              if (cancelDuringRelease) {
                controller.abort();
                return makeWalkReceipt("cancelled", "aborted");
              }
              floating = false;
              return makeWalkReceipt("completed");
            },
          },
        };

        const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
          delegationId: `aquatic-float-release-${label}`,
          entityId: 77,
          maxSwings: 1,
          signal: controller.signal,
        });

        assert.deepEqual(floatCalls, [{ state: "release" }]);
        assert.equal(nav.requests.length, 0);
        if (cancelDuringRelease) {
          assert.equal(result.status, "cancelled", result.summary);
          assert.equal(result.stopReason, "aborted");
          assert.equal(result.hitsConfirmed, 0);
        } else {
          assert.equal(result.status, "partial", result.summary);
          assert.equal(result.stopReason, "max_swings_reached");
          assert.equal(result.hitsConfirmed, 1);
        }
      });
    }
  });

  await t.test("closes knockback distance during swing cooldown in water without invoking A* navigation", async (t) => {
    const start = 30_000;
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: start });
    let hitCount = 0;
    const presses: Array<{ keys: Record<string, boolean | undefined>; durationMs: number }> = [];
    const body = createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      inWater: true,
      onGround: false,
      oxygen: 18,
      heldItem: { name: "stone_sword", count: 1 },
      entities: [{ id: 77, type: "mob", name: "cod", position: { x: 2.2, y: 62, z: 0.5 } }],
      blockAt: openWaterPool,
      press: (keys, durationMs, state) => {
        presses.push({ keys: { ...keys }, durationMs });
        t.mock.timers.tick(180);
        state.position = { x: 2.5, y: 62, z: 0.5 };
      },
    });
    const nav = stubNavigation(body);
    const wrappedBody: MinecraftCapabilityBody = {
      ...body,
      actions: {
        ...body.actions,
        async hitEntity(req) {
          hitCount += 1;
          const receipt = await body.actions.hitEntity(req);
          if (hitCount === 1) {
            body.setEntityPosition(77, { x: 4.5, y: 62, z: 0.5 });
          }
          return receipt;
        },
      },
    };

    const pending = createMinecraftCapabilities({ body: wrappedBody, navigation: nav }).engageEntity({
      delegationId: "aquatic-cooldown-chase",
      entityId: 77,
      maxSwings: 2,
    });
    for (let step = 0; step < 12; step += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      t.mock.timers.tick(100);
    }
    const result = await pending;

    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.stopReason, "max_swings_reached");
    assert.equal(result.swings, 2);
    assert.equal(result.hitsConfirmed, 2);
    assert.equal(nav.requests.length, 0);
    assert.equal(presses.length, 1);
    assert.equal(presses[0]!.keys.forward, true);
    assert.ok(presses[0]!.durationMs <= 420, `expected aquatic cooldown pulse <= 420ms, got ${presses[0]!.durationMs}`);
  });

  await t.test("detects water via feet block fallback even when self.in_water is false", async () => {
    let pressed = 0;
    const body = createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      inWater: false,
      onGround: false,
      oxygen: 20,
      heldItem: { name: "stone_sword", count: 1 },
      entities: [{ id: 77, type: "mob", name: "cod", position: { x: 5.5, y: 62, z: 0.5 } }],
      blockAt: openWaterPool,
      press: (_keys, _durationMs, state) => {
        pressed += 1;
        state.position = { x: 3.5, y: 62, z: 0.5 };
      },
    });
    const nav = stubNavigation(body);

    const result = await createMinecraftCapabilities({ body, navigation: nav }).engageEntity({
      delegationId: "aquatic-feet-block-fallback",
      entityId: 77,
      maxSwings: 1,
    });

    assert.equal(result.status, "partial", result.summary);
    assert.equal(result.hitsConfirmed, 1);
    assert.equal(pressed, 1);
    assert.equal(nav.requests.length, 0);
  });

  await t.test("selects rise, surface, climbable-bank, and ceiling-blocked swim controls accurately", async (t) => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly position: { x: number; y: number; z: number };
      readonly targetPos: { x: number; y: number; z: number };
      readonly blockAt: (x: number, y: number, z: number) => string;
      readonly moveTo: { x: number; y: number; z: number };
      readonly expectedKeys: Record<string, boolean>;
    }> = [
      {
        label: "vertical rise directly above target holds jump only",
        position: { x: 0.5, y: 60, z: 0.5 },
        targetPos: { x: 0.6, y: 64.0, z: 0.5 },
        blockAt: openWaterPool,
        moveTo: { x: 0.6, y: 62.5, z: 0.5 },
        expectedKeys: { jump: true },
      },
      {
        label: "surface swim holds forward + jump to stay buoyant",
        position: { x: 0.5, y: 64, z: 0.5 },
        targetPos: { x: 5.5, y: 64, z: 0.5 },
        blockAt: openWaterPool,
        moveTo: { x: 3.5, y: 64, z: 0.5 },
        expectedKeys: { forward: true, jump: true },
      },
      {
        label: "1-block climbable bank ahead rises with forward + jump",
        position: { x: 0.5, y: 62, z: 0.5 },
        targetPos: { x: 4.5, y: 62, z: 0.5 },
        blockAt: (x, y, z) => (x === 1 && y === 62 && z === 0 ? "stone" : openWaterPool(x, y, z)),
        moveTo: { x: 2.5, y: 63, z: 0.5 },
        expectedKeys: { forward: true, jump: true },
      },
      {
        label: "submerged ceiling blocks rising and uses forward + sprint",
        position: { x: 0.5, y: 62, z: 0.5 },
        targetPos: { x: 4.5, y: 64.0, z: 0.5 },
        blockAt: (x, y, z) => (x === 0 && y === 64 && z === 0 ? "stone" : openWaterPool(x, y, z)),
        moveTo: { x: 3.5, y: 62.5, z: 0.5 },
        expectedKeys: { forward: true, sprint: true },
      },
    ];

    for (const row of cases) {
      await t.test(row.label, async () => {
        const presses: Array<Record<string, boolean | undefined>> = [];
        const body = createCapabilityBody({
          position: row.position,
          inWater: true,
          onGround: false,
          oxygen: 20,
          heldItem: { name: "stone_sword", count: 1 },
          entities: [{ id: 77, type: "mob", name: "cod", position: row.targetPos }],
          blockAt: row.blockAt,
          press: (keys, _durationMs, state) => {
            presses.push({ ...keys });
            state.position = { ...row.moveTo };
          },
        });
        const nav = stubNavigation(body);

        const result = await createMinecraftCapabilities({ body, navigation: nav }).engageEntity({
          delegationId: `aquatic-controls-${row.label}`,
          entityId: 77,
          maxSwings: 1,
        });

        assert.equal(result.hitsConfirmed, 1, result.summary);
        assert.equal(nav.requests.length, 0);
        assert.deepEqual(presses[0], row.expectedKeys);
      });
    }
  });
});

test("entity.engage enforces aquatic oxygen, hazard, wall, range, stall, and cancellation boundaries", async (t) => {
  const cases: ReadonlyArray<{
    readonly label: string;
    readonly position?: { x: number; y: number; z: number };
    readonly onGround?: boolean;
    readonly oxygen: number;
    readonly targetPos: { x: number; y: number; z: number };
    readonly blockAt: (x: number, y: number, z: number) => string;
    readonly dropOxygenAfterPulse?: number;
    readonly expectedStopReason: string;
    readonly expectedMaxPresses: number;
  }> = [
    {
      label: "low oxygen before aquatic chase stops without swimming or auto-surfacing",
      oxygen: 4,
      targetPos: { x: 6.5, y: 62, z: 0.5 },
      blockAt: openWaterPool,
      expectedStopReason: "low_oxygen",
      expectedMaxPresses: 0,
    },
    {
      label: "oxygen dropping to <= 4 after first pulse stops cleanly",
      oxygen: 10,
      targetPos: { x: 6.5, y: 62, z: 0.5 },
      blockAt: openWaterPool,
      dropOxygenAfterPulse: 3,
      expectedStopReason: "low_oxygen",
      expectedMaxPresses: 1,
    },
    {
      label: "magma_block hazard ahead refuses aquatic chase",
      oxygen: 20,
      targetPos: { x: 6.5, y: 62, z: 0.5 },
      blockAt: (x, y, z) => (x === 1 && y === 61 && z === 0 ? "magma_block" : openWaterPool(x, y, z)),
      expectedStopReason: "lava_ahead",
      expectedMaxPresses: 0,
    },
    {
      label: "trailing-edge position still detects magma_block in next cell",
      position: { x: 0.05, y: 62, z: 0.5 },
      oxygen: 20,
      targetPos: { x: 6.5, y: 62, z: 0.5 },
      blockAt: (x, y, z) => (x === 1 && y === 61 && z === 0 ? "magma_block" : openWaterPool(x, y, z)),
      expectedStopReason: "lava_ahead",
      expectedMaxPresses: 0,
    },
    {
      label: "vertical dive detects magma_block directly beneath feet",
      position: { x: 0.5, y: 62, z: 0.5 },
      oxygen: 20,
      targetPos: { x: 0.5, y: 58.0, z: 0.5 },
      blockAt: (x, y, z) => (x === 0 && y === 61 && z === 0 ? "magma_block" : openWaterPool(x, y, z)),
      expectedStopReason: "lava_ahead",
      expectedMaxPresses: 0,
    },
    {
      label: "solid underwater wall blocks floating aquatic chase",
      oxygen: 20,
      targetPos: { x: 6.5, y: 62, z: 0.5 },
      blockAt: (x, y, z) => (x === 1 && (y === 62 || y === 63) && z === 0 ? "stone" : openWaterPool(x, y, z)),
      expectedStopReason: "out_of_reach",
      expectedMaxPresses: 0,
    },
    {
      label: "submerged player standing on seabed with wall ahead does not fall through to land navigation",
      onGround: true,
      oxygen: 20,
      targetPos: { x: 6.5, y: 62, z: 0.5 },
      blockAt: (x, y, z) => (x === 1 && (y === 62 || y === 63) && z === 0 ? "stone" : openWaterPool(x, y, z)),
      expectedStopReason: "out_of_reach",
      expectedMaxPresses: 0,
    },
    {
      label: "target beyond 16m aquatic chase range stops honestly",
      oxygen: 20,
      targetPos: { x: 18.5, y: 62, z: 0.5 },
      blockAt: openWaterPool,
      expectedStopReason: "out_of_reach",
      expectedMaxPresses: 0,
    },
    {
      label: "stalled aquatic chase stops after 2 zero-progress pulses",
      oxygen: 20,
      targetPos: { x: 6.5, y: 62, z: 0.5 },
      blockAt: openWaterPool,
      expectedStopReason: "out_of_reach",
      expectedMaxPresses: 2,
    },
  ];

  for (const row of cases) {
    await t.test(row.label, async () => {
      let pressCount = 0;
      const body = createCapabilityBody({
        position: row.position ?? { x: 0.5, y: 62, z: 0.5 },
        inWater: true,
        onGround: row.onGround ?? false,
        oxygen: row.oxygen,
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 77, type: "mob", name: "cod", position: { ...row.targetPos } }],
        blockAt: row.blockAt,
        press: (_keys, _durationMs, state) => {
          pressCount += 1;
          if (row.dropOxygenAfterPulse !== undefined) {
            state.oxygen = row.dropOxygenAfterPulse;
            state.position = { x: 2.0, y: 62, z: 0.5 };
          }
        },
      });
      const nav = stubNavigation(body);

      const result = await createMinecraftCapabilities({ body, navigation: nav }).engageEntity({
        delegationId: `aquatic-boundary-${row.label}`,
        entityId: 77,
        maxSwings: 1,
      });

      assert.equal(result.status, "blocked", result.summary);
      assert.equal(result.stopReason, row.expectedStopReason, result.summary);
      assert.equal(pressCount, row.expectedMaxPresses);
      assert.equal(nav.requests.length, 0);
      assert.equal(result.swings, 0);
    });
  }

  await t.test("aborts cleanly when cancelled during aquatic chase pulse", async () => {
    const controller = new AbortController();
    const body = createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      inWater: true,
      onGround: false,
      oxygen: 20,
      heldItem: { name: "stone_sword", count: 1 },
      entities: [{ id: 77, type: "mob", name: "cod", position: { x: 6.5, y: 62, z: 0.5 } }],
      blockAt: openWaterPool,
      pressOutcome: "cancelled",
      press: () => {
        controller.abort();
      },
    });
    const nav = stubNavigation(body);

    const result = await createMinecraftCapabilities({ body, navigation: nav }).engageEntity({
      delegationId: "aquatic-cancel",
      entityId: 77,
      maxSwings: 1,
      signal: controller.signal,
    });

    assert.equal(result.status, "cancelled", result.summary);
    assert.equal(result.stopReason, "aborted");
    assert.equal(result.swings, 0);
    assert.equal(nav.requests.length, 0);
  });

  await t.test("handles floatGuard release failure, look/press failures, budget timeout, pulse cap, post-swim minHealth, reacquire, shallow-bank nav fallback, shielded vertical rejection, and aquatic cooldown boundaries", async (t) => {
    await t.test("floatGuard release failure stops without diving", async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 63, z: 0.5 },
        inWater: true,
        onGround: false,
        oxygen: 20,
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 77, type: "mob", name: "cod", position: { x: 1.0, y: 59.5, z: 0.5 } }],
        blockAt: openWaterPool,
      });
      const wrappedBody: MinecraftCapabilityBody = {
        ...body,
        actions: {
          ...body.actions,
          floating: true,
          async floatGuard() {
            return makeWalkReceipt("blocked", "float_locked");
          },
        },
      };
      const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: stubNavigation(body) }).engageEntity({
        delegationId: "aquatic-float-release-fail",
        entityId: 77,
        maxSwings: 1,
      });
      assert.equal(result.status, "blocked", result.summary);
      assert.equal(result.stopReason, "press_failed");
      assert.equal(result.swings, 0);
    });

    for (const [label, lookOutcome, pressOutcome, expectedStopReason] of [
      ["look failure stops aquatic chase", "unknown", "completed", "look_failed"],
      ["press failure stops aquatic chase", "completed", "unknown", "press_failed"],
    ] as const) {
      await t.test(label, async () => {
        const body = createCapabilityBody({
          position: { x: 0.5, y: 62, z: 0.5 },
          inWater: true,
          onGround: false,
          oxygen: 20,
          heldItem: { name: "stone_sword", count: 1 },
          entities: [{ id: 77, type: "mob", name: "cod", position: { x: 6.5, y: 62, z: 0.5 } }],
          blockAt: openWaterPool,
          lookOutcome,
          pressOutcome,
        });
        const result = await createMinecraftCapabilities({ body, navigation: stubNavigation(body) }).engageEntity({
          delegationId: `aquatic-fail-${label}`,
          entityId: 77,
          maxSwings: 1,
        });
        assert.equal(result.status, "blocked", result.summary);
        assert.equal(result.stopReason, expectedStopReason);
      });
    }

    await t.test("returns timeout with fresh snapshot when look consumes remaining budget below 150ms", async () => {
      let now = 5_000;
      const body = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 },
        inWater: true,
        onGround: false,
        oxygen: 20,
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 77, type: "mob", name: "cod", position: { x: 6.5, y: 62, z: 0.5 } }],
        blockAt: openWaterPool,
        afterLook: () => {
          now += 900;
        },
      });
      const result = await createMinecraftCapabilities({ body, navigation: stubNavigation(body), now: () => now }).engageEntity({
        delegationId: "aquatic-budget-timeout",
        entityId: 77,
        maxSwings: 1,
        maxDurationMs: 1_000,
      });
      assert.equal(result.status, "blocked", result.summary);
      assert.equal(result.stopReason, "timeout");
      assert.notEqual(result.afterCaptureId, result.beforeCaptureId, "must capture fresh snapshot after look");
    });

    await t.test("caps aquatic chase at 12 pulses when target stays just out of reach", async () => {
      let pulses = 0;
      const body = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 },
        inWater: true,
        onGround: false,
        oxygen: 20,
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 77, type: "mob", name: "cod", position: { x: 5.5, y: 62, z: 0.5 } }],
        blockAt: openWaterPool,
        press: (_keys, _durationMs, state) => {
          pulses += 1;
          state.position = { x: state.position.x + 0.5, y: 62, z: 0.5 };
          body.setEntityPosition(77, { x: state.position.x + 5.0, y: 62, z: 0.5 });
        },
      });
      const result = await createMinecraftCapabilities({ body, navigation: stubNavigation(body) }).engageEntity({
        delegationId: "aquatic-pulse-cap",
        entityId: 77,
        maxSwings: 1,
      });
      assert.equal(result.status, "blocked", result.summary);
      assert.equal(result.stopReason, "out_of_reach");
      assert.equal(pulses, 12);
    });

    await t.test("stops on minHealth or target loss after a swim pulse", async () => {
      const lowHpBody = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 },
        inWater: true,
        onGround: false,
        oxygen: 20,
        health: 12,
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 77, type: "mob", name: "cod", position: { x: 6.5, y: 62, z: 0.5 } }],
        blockAt: openWaterPool,
        press: (_keys, _durationMs, state) => {
          state.health = 5;
          state.position = { x: 2.5, y: 62, z: 0.5 };
        },
      });
      const lowHp = await createMinecraftCapabilities({ body: lowHpBody, navigation: stubNavigation(lowHpBody) }).engageEntity({
        delegationId: "aquatic-post-min-health",
        entityId: 77,
        minHealth: 8,
        maxSwings: 1,
      });
      assert.equal(lowHp.stopReason, "min_health_reached");

      const lostBody = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 },
        inWater: true,
        onGround: false,
        oxygen: 20,
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 77, type: "mob", name: "cod", position: { x: 6.5, y: 62, z: 0.5 } }],
        blockAt: openWaterPool,
        press: () => {
          lostBody.removeEntity(77);
        },
      });
      const lost = await createMinecraftCapabilities({ body: lostBody, navigation: stubNavigation(lostBody) }).engageEntity({
        delegationId: "aquatic-post-target-lost",
        entityId: 77,
        maxSwings: 1,
        maxDurationMs: 1_500,
      });
      assert.equal(lost.stopReason, "target_lost");
    });

    await t.test("shallow water (head above water, onGround) falls back to navigation when blocked by a 2-high shore wall", async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 64, z: 0.5 },
        inWater: true,
        onGround: true,
        oxygen: 20,
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 42, type: "mob", name: "zombie", position: { x: 5.5, y: 64, z: 0.5 } }],
        blockAt: (x, y, z) => {
          if (x === 1 && (y === 64 || y === 65) && z === 0) return "stone";
          return openWaterPool(x, y, z);
        },
      });
      const nav = stubNavigation(body, { moveTo: { x: 3.5, y: 64, z: 0.5 } });
      const result = await createMinecraftCapabilities({ body, navigation: nav }).engageEntity({
        delegationId: "aquatic-shallow-wall-fallback",
        entityId: 42,
        maxSwings: 1,
      });
      assert.equal(result.hitsConfirmed, 1, result.summary);
      assert.equal(nav.requests.length, 1);
    });

    await t.test("shielded player in water rejects vertically out-of-reach target without invoking land navigation", async () => {
      const body = createCapabilityBody({
        position: { x: 0.5, y: 63, z: 0.5 },
        inWater: true,
        onGround: false,
        oxygen: 20,
        heldItem: { name: "stone_sword", count: 1 },
        slots: [{ slot: 45, name: "shield", count: 1 }],
        entities: [{ id: 77, type: "mob", name: "cod", position: { x: 1.0, y: 59.5, z: 0.5 } }],
        blockAt: openWaterPool,
      });
      const nav = stubNavigation(body);
      const result = await createMinecraftCapabilities({ body, navigation: nav }).engageEntity({
        delegationId: "aquatic-shielded-vertical-reject",
        entityId: 77,
        useOffHandShield: true,
        maxSwings: 1,
      });
      assert.equal(result.status, "blocked", result.summary);
      assert.equal(result.stopReason, "out_of_reach");
      assert.equal(nav.requests.length, 0);
    });

    await t.test("aquatic cooldown chase skips at low oxygen and cancels cleanly if aborted", async () => {
      const lowOxBody = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 },
        inWater: true,
        onGround: false,
        oxygen: 3,
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 77, type: "mob", name: "cod", position: { x: 2.2, y: 62, z: 0.5 } }],
        blockAt: openWaterPool,
      });
      let lowOxPresses = 0;
      const wrappedLowOx: MinecraftCapabilityBody = {
        ...lowOxBody,
        actions: {
          ...lowOxBody.actions,
          async hitEntity(req) {
            const receipt = await lowOxBody.actions.hitEntity(req);
            lowOxBody.setEntityPosition(77, { x: 4.5, y: 62, z: 0.5 });
            return receipt;
          },
          async pressKeys(req) {
            lowOxPresses += 1;
            return lowOxBody.actions.pressKeys(req);
          },
        },
      };
      const lowOxRes = await createMinecraftCapabilities({ body: wrappedLowOx, navigation: stubNavigation(lowOxBody) }).engageEntity({
        delegationId: "aquatic-cooldown-low-ox",
        entityId: 77,
        maxSwings: 2,
      });
      assert.equal(lowOxRes.stopReason, "low_oxygen");
      assert.equal(lowOxPresses, 0, "cooldown chase must not swim at low oxygen");

      const controller = new AbortController();
      const cancelBody = createCapabilityBody({
        position: { x: 0.5, y: 62, z: 0.5 },
        inWater: true,
        onGround: false,
        oxygen: 20,
        heldItem: { name: "stone_sword", count: 1 },
        entities: [{ id: 77, type: "mob", name: "cod", position: { x: 2.2, y: 62, z: 0.5 } }],
        blockAt: openWaterPool,
        pressOutcome: "cancelled",
        press: () => {
          controller.abort();
        },
      });
      const wrappedCancel: MinecraftCapabilityBody = {
        ...cancelBody,
        actions: {
          ...cancelBody.actions,
          async hitEntity(req) {
            const receipt = await cancelBody.actions.hitEntity(req);
            cancelBody.setEntityPosition(77, { x: 4.5, y: 62, z: 0.5 });
            return receipt;
          },
        },
      };
      const cancelRes = await createMinecraftCapabilities({ body: wrappedCancel, navigation: stubNavigation(cancelBody) }).engageEntity({
        delegationId: "aquatic-cooldown-cancel",
        entityId: 77,
        maxSwings: 2,
        signal: controller.signal,
      });
      assert.equal(cancelRes.status, "cancelled", cancelRes.summary);
      assert.equal(cancelRes.stopReason, "aborted");
      assert.equal(cancelRes.swings, 1);
    });

    await t.test("uses adaptive close pulse (180ms), dives on surface eye-reach gap, and retries darting strike out_of_reach", async (t) => {
      await t.test("uses 180ms close pulse when target is just outside 3.2m melee reach", async () => {
        const durations: number[] = [];
        const body = createCapabilityBody({
          position: { x: 0.5, y: 62, z: 0.5 },
          inWater: true,
          onGround: false,
          oxygen: 20,
          heldItem: { name: "stone_sword", count: 1 },
          entities: [{ id: 77, type: "mob", name: "cod", position: { x: 4.0, y: 62, z: 0.5 } }],
          blockAt: openWaterPool,
          press: (_keys, durationMs, state) => {
            durations.push(durationMs);
            state.position = { x: 2.0, y: 62, z: 0.5 };
          },
        });
        const result = await createMinecraftCapabilities({ body, navigation: stubNavigation(body) }).engageEntity({
          delegationId: "aquatic-close-pulse",
          entityId: 77,
          maxSwings: 1,
        });
        assert.equal(result.hitsConfirmed, 1, result.summary);
        assert.deepEqual(durations, [180]);
      });

      await t.test("surface player dives with sprint when cod is 2.6m below feet (4.2m below eye)", async () => {
        const presses: Array<{ keys: Record<string, boolean | undefined>; durationMs: number }> = [];
        const body = createCapabilityBody({
          position: { x: 0.5, y: 63.6, z: 0.5 },
          inWater: true,
          onGround: false,
          oxygen: 20,
          heldItem: { name: "stone_sword", count: 1 },
          entities: [{ id: 77, type: "mob", name: "cod", position: { x: 0.8, y: 61.0, z: 0.5 } }],
          blockAt: openWaterPool,
          press: (keys, durationMs, state) => {
            presses.push({ keys: { ...keys }, durationMs });
            state.position = { x: 0.8, y: 61.8, z: 0.5 };
          },
        });
        const result = await createMinecraftCapabilities({ body, navigation: stubNavigation(body) }).engageEntity({
          delegationId: "aquatic-surface-eye-dive",
          entityId: 77,
          maxSwings: 1,
        });
        assert.equal(result.hitsConfirmed, 1, result.summary);
        assert.equal(presses.length, 1);
        assert.equal(presses[0]!.keys.forward, true);
        assert.equal(presses[0]!.keys.sprint, true);
      });

      await t.test("skips redundant look call when already aligned with the swimming target", async () => {
        let lookCalls = 0;
        const body = createCapabilityBody({
          position: { x: 0.5, y: 62, z: 0.5 },
          yaw: -Math.PI / 2,
          inWater: true,
          onGround: false,
          oxygen: 20,
          heldItem: { name: "stone_sword", count: 1 },
          entities: [{ id: 77, type: "mob", name: "cod", position: { x: 5.5, y: 62, z: 0.5 } }],
          blockAt: openWaterPool,
          press: (_keys, _durationMs, state) => {
            state.position = { x: 3.5, y: 62, z: 0.5 };
          },
        });
        const wrappedBody: MinecraftCapabilityBody = {
          ...body,
          actions: {
            ...body.actions,
            async look(req) {
              lookCalls += 1;
              return body.actions.look(req);
            },
          },
        };
        const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: stubNavigation(body) }).engageEntity({
          delegationId: "aquatic-skip-redundant-look",
          entityId: 77,
          maxSwings: 1,
        });
        assert.equal(result.hitsConfirmed, 1, result.summary);
        assert.equal(lookCalls, 0);
      });

      await t.test("retries strike out_of_reach when fish darts away right before swing", async () => {
        let hitAttempts = 0;
        let chasePulses = 0;
        const body = createCapabilityBody({
          position: { x: 0.5, y: 62, z: 0.5 },
          inWater: true,
          onGround: false,
          oxygen: 20,
          heldItem: { name: "stone_sword", count: 1 },
          entities: [{ id: 77, type: "mob", name: "cod", position: { x: 3.1, y: 62, z: 0.5 } }],
          blockAt: openWaterPool,
          press: (_keys, _durationMs, state) => {
            chasePulses += 1;
            state.position = { x: 2.2, y: 62, z: 0.5 };
          },
        });
        const wrappedBody: MinecraftCapabilityBody = {
          ...body,
          actions: {
            ...body.actions,
            async hitEntity(req) {
              hitAttempts += 1;
              if (hitAttempts === 1) {
                body.setEntityPosition(77, { x: 3.6, y: 62, z: 0.5 });
                return Object.freeze({
                  ...makeWalkReceipt("rejected", "out_of_reach"),
                  actionId: "hit-darted-1",
                  actionType: "hit_entity",
                  sdkOutcome: "not_invoked",
                  summary: "entity 77 is 3.45 blocks away",
                });
              }
              return body.actions.hitEntity(req);
            },
          },
        };
        const result = await createMinecraftCapabilities({ body: wrappedBody, navigation: stubNavigation(body) }).engageEntity({
          delegationId: "aquatic-strike-out-of-reach-retry",
          entityId: 77,
          maxSwings: 1,
        });
        assert.equal(result.hitsConfirmed, 1, result.summary);
        assert.equal(hitAttempts, 2);
        assert.ok(chasePulses >= 1);
      });
    });
  });
});
