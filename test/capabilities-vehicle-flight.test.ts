import assert from "node:assert/strict";
import test from "node:test";

import type { MinecraftActionResult } from "../src/actions/types.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import type { MinecraftDriveVehicleRequest } from "../src/capabilities/types.ts";
import {
  CAPABILITY_EPOCH,
  CAPABILITY_NOW,
  CAPABILITY_OWNER,
  CAPABILITY_WORLD,
  createCapabilityBody,
  stubNavigation,
  type CapabilityBody,
} from "./fixtures/capability-body.ts";

function capabilities(body: CapabilityBody, navigation?: ReturnType<typeof stubNavigation>) {
  return createMinecraftCapabilities({
    body,
    ...(navigation === undefined ? {} : { navigation }),
    worldGeneration: "generation-1",
  });
}

const BOAT = { id: 5, name: "oak_boat", type: "object" };

function steerReceipt(
  status: MinecraftActionResult["status"],
  stopReason: string | null
): MinecraftActionResult {
  const confirmed = status === "completed";
  return Object.freeze({
    actionId: `steer:${status}:${stopReason ?? "none"}`,
    actionType: "steer_vehicle",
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
    observedOutcome: confirmed
      ? "confirmed"
      : status === "unknown"
        ? "unknown"
        : "not_observed",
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
    summary: `steer ${status}`,
  });
}

const BEARING_CASES = [
  ["N", { x: 0, z: -1 }],
  ["NE", { x: Math.SQRT1_2, z: -Math.SQRT1_2 }],
  ["E", { x: 1, z: 0 }],
  ["SE", { x: Math.SQRT1_2, z: Math.SQRT1_2 }],
  ["S", { x: 0, z: 1 }],
  ["SW", { x: -Math.SQRT1_2, z: Math.SQRT1_2 }],
  ["W", { x: -1, z: 0 }],
  ["NW", { x: -Math.SQRT1_2, z: -Math.SQRT1_2 }],
] as const;

function mountedBoatBody(
  position: { x: number; y: number; z: number },
  bodyOptions: Parameters<typeof createCapabilityBody>[0] = {}
): CapabilityBody {
  return createCapabilityBody({
    position,
    vehicle: { entityId: 5, name: "oak_boat", type: "object", position },
    ...bodyOptions,
  });
}

/** Moves the mounted boat along the requested yaw, like a bounded steer. */
function moveAlongSteer(
  body: CapabilityBody,
  speed = 0.8,
  onSteer?: (request: { readonly targetYaw: number }) => void
): void {
  body.actions.steerVehicle = async (request) => {
    onSteer?.(request);
    const vehicle = body.state.vehicle;
    const current = vehicle?.position;
    if (vehicle !== undefined && vehicle !== null && current !== undefined && current !== null) {
      vehicle.position = {
        x: current.x - Math.sin(request.targetYaw) * speed,
        y: current.y,
        z: current.z - Math.cos(request.targetYaw) * speed,
      };
    }
    return steerReceipt("completed", null);
  };
}

test("findItem explains unsupported wildcard patterns and preserves the query", async () => {
  const body = createCapabilityBody({ slots: [{ slot: 36, name: "acacia_boat", count: 1 }] });
  const surface = capabilities(body);
  for (const item of ["*boat*", "acacia_b?at"]) {
    const result = await surface.findItem({ item });
    assert.equal(result.query, item);
    assert.equal(result.backpackCount, 0);
    assert.match(result.summary, /patterns.*not expanded.*acacia_boat.*player\.status/);
  }
  for (const item of ["acacia_boat", "*", "all"]) {
    const result = await surface.findItem({ item });
    assert.equal(result.backpackCount, 1);
    assert.doesNotMatch(result.summary, /not expanded/);
  }
});

test("mountVehicle confirms the exact caller-supplied vehicle identity", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [{ ...BOAT, position: { x: 1.5, y: 64, z: 0.5 } }],
  });
  const result = await capabilities(body).mountVehicle({
    entityId: 5,
    expectedName: "oak_boat",
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.riding, true);
  assert.equal(result.vehicle?.entityId, "5");
  assert.equal(body.state.vehicle?.entityId, 5);
});

test("mountVehicle refuses a mismatched or unobserved vehicle without acting", async () => {
  const body = createCapabilityBody({
    entities: [{ ...BOAT, position: { x: 1.5, y: 64, z: 0.5 } }],
  });
  const mismatch = await capabilities(body).mountVehicle({
    entityId: 5,
    expectedName: "dark_oak_boat",
  });
  assert.equal(mismatch.status, "blocked");
  assert.equal(mismatch.stopReason, "vehicle_identity_mismatch");
  assert.equal(body.calls.length, 0);

  const missing = await capabilities(createCapabilityBody()).mountVehicle({ entityId: 5 });
  assert.equal(missing.status, "blocked");
  assert.equal(missing.stopReason, "vehicle_not_observed");
});

test("driveVehicle follows caller waypoints and keeps the same vehicle mounted", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
  });
  const result = await capabilities(body).driveVehicle({
    route: [
      { x: 2.5, y: 64, z: 0.5 },
      { x: 5.5, y: 64, z: 0.5 },
    ],
    maxActions: 40,
    maxDurationMs: 5000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.waypointsReached, 2);
  assert.equal(result.riding, true);
  assert.equal(result.vehicleEntityId, "5");
  assert.equal(body.state.vehicle?.entityId, 5, "drive never dismounts on its own");
});

test("driveVehicle stops when the body is not mounted, loses the vehicle or changes identity", async () => {
  const unmounted = createCapabilityBody();
  const notMounted = await capabilities(unmounted).driveVehicle({
    route: [{ x: 2.5, y: 64, z: 0.5 }],
  });
  assert.equal(notMounted.status, "blocked");
  assert.equal(notMounted.stopReason, "not_mounted");

  const changed = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    press: (_keys, _duration, state) => {
      state.vehicle = { entityId: 6, name: "spruce_boat", type: "object" };
    },
  });
  const changedResult = await capabilities(changed).driveVehicle({
    route: [{ x: 9.5, y: 64, z: 0.5 }],
    maxActions: 10,
  });
  assert.equal(changedResult.status, "blocked");
  assert.equal(changedResult.stopReason, "vehicle_changed");
});

test("driveVehicle reports no progress instead of repeating control forever", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    press: () => {
      // deliberate no movement
    },
  });
  const result = await capabilities(body).driveVehicle({
    route: [{ x: 9.5, y: 64, z: 0.5 }],
    maxActions: 30,
    maxDurationMs: 5000,
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.stopReason, "no_progress");
});

test("driveVehicle turns each caller-supplied bearing into one measured endpoint", async () => {
  const position = { x: 0.5, y: 64, z: 0.5 };
  for (const [direction, unit] of BEARING_CASES) {
    const body = mountedBoatBody(position);
    const yaws: number[] = [];
    moveAlongSteer(body, 0.8, (request) => yaws.push(request.targetYaw));
    const result = await capabilities(body).driveVehicle({
      direction,
      distance: 2,
      maxActions: 10,
      maxDurationMs: 5000,
    });
    assert.equal(result.status, "completed", `${direction}: ${result.summary}`);
    assert.equal(result.stopReason, null, direction);
    assert.equal(result.waypointsTotal, 1, direction);
    assert.equal(result.waypointsReached, 1, direction);
    assert.ok(
      Math.abs((yaws[0] ?? Number.NaN) - Math.atan2(-unit.x, -unit.z)) < 1e-9,
      `${direction}: first target yaw ${yaws[0]} must point along the compass vector`
    );
    assert.equal(body.state.vehicle?.entityId, 5, direction);
  }
});

test("driveVehicle reaches a caller-supplied bearing endpoint across water", async () => {
  const start = { x: 0.5, y: 64, z: 0.5 };
  const body = mountedBoatBody(start, {
    inWater: true,
    blockAt: (_x, y) => (y <= 63 ? "water" : "air"),
  });
  moveAlongSteer(body);
  const result = await capabilities(body).driveVehicle({
    direction: "E",
    distance: 5,
    maxActions: 30,
    maxDurationMs: 5000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.waypointsReached, 1);
  assert.ok(result.position !== null);
  assert.ok(
    Math.hypot(result.position.x - 5.5, result.position.z - 0.5) <= 1.5,
    `ended at ${JSON.stringify(result.position)}, expected near (5.5, 64, 0.5)`
  );
  assert.doesNotMatch(result.summary, /dry_shore/);
  assert.equal(body.state.vehicle?.entityId, 5, "drive never dismounts on its own");
});

test("driveVehicle rejects ambiguous, incomplete or out-of-contract bearings before acting", async () => {
  const position = { x: 0.5, y: 64, z: 0.5 };
  const route = [{ x: 1.5, y: 64, z: 0.5 }];
  const cases: Array<[string, MinecraftDriveVehicleRequest]> = [
    ["route and direction + distance", { route, direction: "E", distance: 2 }],
    ["route and distance", { route, distance: 2 }],
    ["route and direction", { route, direction: "E" }],
    ["neither target form", {}],
    ["direction without distance", { direction: "E" }],
    ["distance without direction", { distance: 2 }],
    ["unknown direction", { direction: "X" as never, distance: 2 }],
    ["distance below minimum", { direction: "E", distance: 0 }],
    ["distance above maximum", { direction: "E", distance: 257 }],
    ["non-finite distance", { direction: "E", distance: Number.NaN }],
    ["empty route", { route: [] }],
    [
      "route above maximum",
      { route: Array.from({ length: 33 }, () => ({ x: 1.5, y: 64, z: 0.5 })) },
    ],
  ];
  for (const [label, request] of cases) {
    const body = mountedBoatBody(position);
    const result = await capabilities(body).driveVehicle(request);
    assert.equal(result.status, "rejected", label);
    assert.equal(result.stopReason, "invalid_input", label);
    assert.equal(body.calls.length, 0, `${label}: no action before validation`);
    assert.equal(body.state.vehicle?.entityId, 5, label);
  }
});

test("driveVehicle stops at a shoreline, reports dry-shore facts and never dismounts", async () => {
  const position = { x: 6, y: 64, z: 0.5 };
  for (const stopReason of [
    "vehicle_obstructed",
    "vehicle_unsupported_surface",
    "vehicle_terrain_unknown",
  ]) {
    const body = mountedBoatBody(position, {
      inWater: true,
      blockAt: (x, y) => {
        if (y <= 63) return x >= 8 ? "sand" : "water";
        if (y === 64) return x >= 8 ? "air" : "water";
        return "air";
      },
    });
    let steers = 0;
    body.actions.steerVehicle = async () => {
      steers += 1;
      return steerReceipt("partial", stopReason);
    };
    const result = await capabilities(body).driveVehicle({
      direction: "E",
      distance: 12,
      maxActions: 20,
      maxDurationMs: 5000,
    });
    assert.equal(result.status, "blocked", stopReason);
    assert.equal(result.stopReason, stopReason, stopReason);
    assert.match(
      result.summary,
      /observed nearby dry_shore cells: \(8,64,0\)/,
      stopReason
    );
    assert.equal(steers, 1, `${stopReason}: the stop ends the loop immediately`);
    assert.equal(body.state.vehicle?.entityId, 5, "no automatic dismount");
    assert.equal(body.calls.includes("dismount"), false);
  }
});

test("driveVehicle reports no dry-shore facts for an unrelated steering stop", async () => {
  const position = { x: 6, y: 64, z: 0.5 };
  const body = mountedBoatBody(position, {
    inWater: true,
    blockAt: (x, y) => {
      if (y <= 63) return x >= 8 ? "sand" : "water";
      if (y === 64) return x >= 8 ? "air" : "water";
      return "air";
    },
  });
  body.actions.steerVehicle = async () => steerReceipt("partial", "vehicle_corrected");
  const result = await capabilities(body).driveVehicle({
    direction: "E",
    distance: 12,
    maxActions: 20,
    maxDurationMs: 5000,
  });
  assert.equal(result.stopReason, "vehicle_corrected");
  assert.doesNotMatch(result.summary, /dry_shore/);
});

test("driveVehicle keeps a completed bearing drive when the dry-shore scan is unreadable", async () => {
  const position = { x: 0.5, y: 64, z: 0.5 };
  const body = mountedBoatBody(position);
  moveAlongSteer(body);
  body.readBlocks = () => {
    throw new Error("block reads are unavailable");
  };
  const result = await capabilities(body).driveVehicle({
    direction: "E",
    distance: 2,
    maxActions: 10,
    maxDurationMs: 5000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.doesNotMatch(result.summary, /dry_shore/);
  assert.equal(body.state.vehicle?.entityId, 5);
});

test("driveVehicle cancels a bearing drive on AbortSignal without dismounting", async () => {
  const controller = new AbortController();
  const position = { x: 0.5, y: 64, z: 0.5 };
  const body = mountedBoatBody(position);
  body.actions.steerVehicle = async () => {
    controller.abort();
    return steerReceipt("completed", null);
  };
  const result = await capabilities(body).driveVehicle({
    direction: "S",
    distance: 16,
    signal: controller.signal,
    maxActions: 20,
    maxDurationMs: 5000,
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "aborted");
  assert.equal(body.state.vehicle?.entityId, 5);
});

test("glide requires an observed elytra and counts every rocket from a receipt", async () => {
  const noElytra = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
  });
  const refused = await capabilities(noElytra).glide({
    target: { x: 1.5, y: 64, z: 0.5 },
  });
  assert.equal(refused.status, "blocked");
  assert.equal(refused.stopReason, "elytra_not_equipped");

  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [
      { slot: 6, name: "elytra", count: 1 },
      { slot: 36, name: "firework_rocket", count: 3 },
    ],
    press: (_keys, _duration, state) => {
      state.onGround = true;
    },
    use: (_item, state) => {
      state.onGround = true;
      state.elytraFlying = false;
      return "completed";
    },
  });
  const result = await capabilities(body).glide({
    target: { x: 2.5, y: 64, z: 0.5 },
    arrivalRadius: 4,
    rockets: { allow: true, max: 2 },
    maxDurationMs: 5000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.rocketsUsed, 1);
  assert.equal(result.landed, true);
  assert.equal(body.calls.filter((call) => call === "use:firework_rocket").length, 1);
});

test("glide reports an unconfirmed rocket effect as unknown and never claims arrival", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [
      { slot: 6, name: "elytra", count: 1 },
      { slot: 36, name: "firework_rocket", count: 2 },
    ],
    press: () => {
      // stay on the ground; the launch rocket is the next uncertainty
    },
    use: () => "unknown",
  });
  const result = await capabilities(body).glide({
    target: { x: 8.5, y: 64, z: 0.5 },
    rockets: { allow: true, max: 2 },
    maxDurationMs: 3000,
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "rocket_unknown");
  assert.equal(result.landed, false);
});

test("glide detects a crash-like health drop while airborne", async () => {
  let capture = 0;
  const body = createCapabilityBody({
    position: { x: 0.5, y: 70, z: 0.5 },
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [{ slot: 6, name: "elytra", count: 1 }],
    press: (_keys, _duration, state) => {
      state.onGround = false;
      state.elytraFlying = true;
    },
    onCapture: (_seq, state) => {
      capture += 1;
      if (capture === 3) state.health = 15;
    },
  });
  const result = await capabilities(body).glide({
    target: { x: 6.5, y: 70, z: 0.5 },
    maxDurationMs: 5000,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "crashed");
  assert.equal(result.crashed, true);
  assert.equal(result.landed, false);
});
