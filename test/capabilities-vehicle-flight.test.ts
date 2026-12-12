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

test("placeVehicle places a boat or raft onto water and rejects non-boat items without dispatch", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "oak_boat", count: 1 }],
  });
  const baseUse = body.actions.useItem.bind(body.actions);
  body.actions.useItem = async (req) => {
    const receipt = await baseUse(req);
    return Object.freeze({
      ...receipt,
      observedEffects: [
        {
          kind: "entity.spawned",
          target: "42",
          observed: { id: 42, name: "boat", position: { x: 2.5, y: 63.5, z: 0.5 } },
          source: "readback",
          observedAt: CAPABILITY_NOW,
        },
      ],
    });
  };
  const ok = await capabilities(body).placeVehicle({
    item: "oak_boat",
    inventorySlot: 36,
    target: { x: 2, y: 63, z: 0, expectedBlock: "water" },
  });
  assert.equal(ok.status, "completed", ok.summary);
  assert.equal(ok.spawnedEntityId, 42);
  assert.equal(ok.item, "oak_boat");
  assert.match(ok.summary, /as entity 42 \(boat\)/);

  // mountVehicle accepts wood boat/raft item aliases (e.g. birch_boat, bamboo_raft)
  // for a spawned Java 1.20.1 `boat` entity and forwards `boat` to actions.interact,
  // while still rejecting chest_boat vs plain boat mismatches.
  const interactExpectedNames: Array<string | undefined> = [];
  const mountBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [{ id: 42, name: "boat", type: "object", position: { x: 2.0, y: 64, z: 0.5 } }],
    interact: () => {
      mountBody.setVehicle({ id: 42, entityId: 42, name: "boat", type: "object", position: { x: 2.0, y: 64, z: 0.5 } } as never);
      return "completed";
    },
  });
  const baseInteract = mountBody.actions.interact.bind(mountBody.actions);
  mountBody.actions.interact = async (req) => {
    if (req.target.kind === "entity") interactExpectedNames.push(req.target.expectedName);
    return baseInteract(req);
  };
  const chestMismatch = await capabilities(mountBody).mountVehicle({
    entityId: 42,
    expectedName: "birch_chest_boat",
  });
  assert.equal(chestMismatch.status, "blocked");
  assert.equal(chestMismatch.stopReason, "vehicle_identity_mismatch");
  const woodAliasMount = await capabilities(mountBody).mountVehicle({
    entityId: 42,
    expectedName: "birch_boat",
  });
  assert.equal(woodAliasMount.status, "completed", woodAliasMount.summary);
  assert.deepEqual(interactExpectedNames, ["boat"]);

  const callsBefore = body.calls.length;
  const bad = await capabilities(body).placeVehicle({
    item: "cobblestone",
    target: { x: 2, y: 63, z: 0 },
  });
  assert.equal(bad.status, "rejected");
  assert.equal(bad.stopReason, "invalid_input");
  assert.equal(body.calls.length, callsBefore, "non-boat item must reject before dispatch");

  // Receipt propagation table: cancelled, unknown, blocked, and pre-aborted signal.
  for (const row of [
    { label: "cancelled", receiptStatus: "cancelled" as const, stopReason: "aborted", expectedStatus: "cancelled" },
    { label: "unknown", receiptStatus: "unknown" as const, stopReason: "timeout", expectedStatus: "unknown" },
    { label: "blocked", receiptStatus: "blocked" as const, stopReason: "out_of_reach", expectedStatus: "blocked" },
  ]) {
    body.actions.useItem = async () =>
      Object.freeze({
        ...steerReceipt(row.receiptStatus, row.stopReason),
        actionType: "use_item" as const,
        summary: row.label,
      });
    const res = await capabilities(body).placeVehicle({
      item: "oak_boat",
      target: { x: 2, y: 63, z: 0 },
    });
    assert.equal(res.status, row.expectedStatus, `placeVehicle ${row.label}`);
    assert.equal(res.spawnedEntityId, null, `placeVehicle ${row.label} spawnedEntityId`);
  }

  const preAborted = new AbortController();
  preAborted.abort();
  const abortedRes = await capabilities(body).placeVehicle({
    item: "oak_boat",
    target: { x: 2, y: 63, z: 0 },
    signal: preAborted.signal,
  });
  assert.equal(abortedRes.status, "cancelled");
  assert.equal(abortedRes.stopReason, "aborted");
});

test("driveVehicle tolerates transient vehicle_corrected syncs and still reaches bearing endpoint", async () => {
  const start = { x: 0.5, y: 64, z: 0.5 };
  const body = mountedBoatBody(start, {
    inWater: true,
    blockAt: (_x, y) => (y <= 63 ? "water" : "air"),
  });
  let ticks = 0;
  body.actions.steerVehicle = async (request) => {
    ticks += 1;
    const vehicle = body.state.vehicle!;
    const current = vehicle.position!;
    // Server sends 2 transient corrections early on, then clean progress.
    if (ticks <= 2) {
      vehicle.position = {
        x: current.x - Math.sin(request.targetYaw) * 0.4,
        y: current.y,
        z: current.z - Math.cos(request.targetYaw) * 0.4,
      };
      return steerReceipt("partial", "vehicle_corrected");
    }
    vehicle.position = {
      x: current.x - Math.sin(request.targetYaw) * 0.9,
      y: current.y,
      z: current.z - Math.cos(request.targetYaw) * 0.9,
    };
    return steerReceipt("completed", null);
  };
  const result = await capabilities(body).driveVehicle({
    direction: "E",
    distance: 4,
    maxActions: 20,
    maxDurationMs: 5000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.waypointsReached, 1);
  assert.ok(ticks >= 4);
});

test("dismountVehicle supports plain dismount, rapid boat recovery, non-boat refusal, and out-of-reach reporting", async (t) => {
  await t.test("recover=false dismounts without attacking the boat", async () => {
    const pos = { x: 0.5, y: 64, z: 0.5 };
    const body = mountedBoatBody(pos, {
      entities: [{ id: 5, name: "oak_boat", type: "object", position: pos }],
    });
    const res = await capabilities(body).dismountVehicle({ recover: false });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(res.dismounted, true);
    assert.equal(res.recovered, false);
    assert.equal(body.calls.some((c) => c.startsWith("hit:")), false);
  });

  await t.test("recover=true breaks the dismounted boat and confirms carried boat recovery", async () => {
    const pos = { x: 0.5, y: 64, z: 0.5 };
    const body = mountedBoatBody(pos, {
      entities: [{ id: 5, name: "oak_boat", type: "object", position: { x: 1.5, y: 64, z: 0.5 } }],
      slots: [{ slot: 36, name: "cobblestone", count: 4 }],
    });
    let hits = 0;
    const baseHit = body.actions.hitEntity.bind(body.actions);
    body.actions.hitEntity = async (req) => {
      hits += 1;
      const receipt = await baseHit(req);
      if (hits >= 3) {
        body.removeEntity(5);
        body.addItem("oak_boat", 1, 37);
      }
      return receipt;
    };
    const res = await capabilities(body).dismountVehicle({ recover: true, recoverTimeoutMs: 4000 });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(res.dismounted, true);
    assert.equal(res.recovered, true);
    assert.equal(res.recoveredItem, "oak_boat");
    assert.equal(hits, 3);
  });

  await t.test("recover=true continues striking through non-lethal effect_unconfirmed hits until the boat breaks", async () => {
    const pos = { x: 0.5, y: 64, z: 0.5 };
    const body = mountedBoatBody(pos, {
      entities: [{ id: 5, name: "boat", type: "object", position: { x: 1.5, y: 64, z: 0.5 } }],
      slots: [{ slot: 36, name: "cobblestone", count: 4 }],
    });
    let hits = 0;
    body.actions.hitEntity = async () => {
      hits += 1;
      if (hits < 3) {
        // Real Mineflayer behavior: attack packet returned, but non-lethal damage on a boat is unobservable.
        return Object.freeze({
          ...steerReceipt("unknown", "effect_unconfirmed"),
          actionType: "hit_entity" as const,
          sdkOutcome: "returned" as const,
          summary: "hit_entity sent one attack to entity 5; entity still tracked",
        });
      }
      body.removeEntity(5);
      body.addItem("birch_boat", 1, 37);
      return Object.freeze({
        ...steerReceipt("completed", null),
        actionType: "hit_entity" as const,
        summary: "entity 5 removed",
      });
    };
    const res = await capabilities(body).dismountVehicle({ recover: true, recoverTimeoutMs: 4000 });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(res.dismounted, true);
    assert.equal(res.recovered, true);
    assert.equal(res.recoveredItem, "birch_boat");
    assert.equal(hits, 3);
  });

  await t.test("negative safety: recover=true refuses to hit a non-boat vehicle (horse)", async () => {
    const pos = { x: 0.5, y: 64, z: 0.5 };
    const body = createCapabilityBody({
      position: pos,
      vehicle: { entityId: 9, name: "horse", type: "mob", position: pos },
      entities: [{ id: 9, name: "horse", type: "mob", position: pos }],
    });
    const res = await capabilities(body).dismountVehicle({ recover: true });
    assert.equal(res.status, "partial", res.summary);
    assert.equal(res.stopReason, "vehicle_not_recoverable");
    assert.equal(res.dismounted, true);
    assert.equal(res.recovered, false);
    assert.equal(body.calls.some((c) => c.startsWith("hit:")), false);
  });

  await t.test("recover=true stops cleanly with vehicle_out_of_reach if the boat drifted away", async () => {
    const pos = { x: 0.5, y: 64, z: 0.5 };
    const body = mountedBoatBody(pos, {
      entities: [{ id: 5, name: "oak_boat", type: "object", position: { x: 5.5, y: 64, z: 0.5 } }],
    });
    const res = await capabilities(body).dismountVehicle({ recover: true });
    assert.equal(res.status, "partial", res.summary);
    assert.equal(res.stopReason, "vehicle_out_of_reach");
    assert.equal(res.dismounted, true);
    assert.equal(res.recovered, false);
    assert.equal(body.calls.some((c) => c.startsWith("hit:")), false);
  });

  await t.test("recover=true preserves unknown and cancelled outcomes during strike and scope change", async () => {
    const pos = { x: 0.5, y: 64, z: 0.5 };
    for (const row of [
      { label: "strike unknown", hitStatus: "unknown" as const, stopReason: "timeout", expectedStatus: "unknown" },
      { label: "strike cancelled", hitStatus: "cancelled" as const, stopReason: "aborted", expectedStatus: "cancelled" },
    ]) {
      const body = mountedBoatBody(pos, {
        entities: [{ id: 5, name: "oak_boat", type: "object", position: { x: 1.2, y: 64, z: 0.5 } }],
      });
      body.actions.hitEntity = async () =>
        Object.freeze({
          ...steerReceipt(row.hitStatus, row.stopReason),
          actionType: "hit_entity" as const,
          summary: row.label,
        });
      const res = await capabilities(body).dismountVehicle({ recover: true });
      assert.equal(res.status, row.expectedStatus, row.label);
      assert.equal(res.dismounted, true, row.label);
      assert.equal(res.recovered, false, row.label);
    }

    // Scope change during recovery returns unknown + scope_changed.
    const scopeBody = mountedBoatBody(pos, {
      entities: [{ id: 5, name: "oak_boat", type: "object", position: { x: 1.2, y: 64, z: 0.5 } }],
    });
    const baseDismount = scopeBody.actions.dismount.bind(scopeBody.actions);
    scopeBody.actions.dismount = async (req) => {
      const r = await baseDismount(req);
      scopeBody.setDimension("nether", CAPABILITY_EPOCH + 1);
      return r;
    };
    const scopeRes = await capabilities(scopeBody).dismountVehicle({ recover: true });
    assert.equal(scopeRes.status, "unknown");
    assert.equal(scopeRes.stopReason, "scope_changed");

    // Pre-aborted signal cancels before dispatch.
    const preAborted = new AbortController();
    preAborted.abort();
    const cancelBody = mountedBoatBody(pos, {
      entities: [{ id: 5, name: "oak_boat", type: "object", position: { x: 1.2, y: 64, z: 0.5 } }],
    });
    const cancelRes = await capabilities(cancelBody).dismountVehicle({
      recover: true,
      signal: preAborted.signal,
    });
    assert.equal(cancelRes.status, "cancelled");
    assert.equal(cancelBody.calls.length, 0);
  });

  await t.test("recover=true handles time_limit, recover_hits_exhausted, inventory_full, and recovery_incomplete", async () => {
    const pos = { x: 0.5, y: 64, z: 0.5 };

    // time_limit when clock passes recoverTimeoutMs during strikes.
    let fakeNow = CAPABILITY_NOW;
    const tlBody = mountedBoatBody(pos, {
      entities: [{ id: 5, name: "oak_boat", type: "object", position: { x: 1.2, y: 64, z: 0.5 } }],
    });
    const tlHit = tlBody.actions.hitEntity.bind(tlBody.actions);
    tlBody.actions.hitEntity = async (req) => {
      const r = await tlHit(req);
      fakeNow += 10_000;
      return r;
    };
    const tlRes = await createMinecraftCapabilities({
      body: tlBody,
      navigation: stubNavigation(),
      now: () => fakeNow,
    }).dismountVehicle({ recover: true, recoverTimeoutMs: 2_000 });
    assert.equal(tlRes.status, "partial");
    assert.equal(tlRes.stopReason, "time_limit");

    // recover_hits_exhausted when boat never breaks after 16 strikes.
    const exhaustBody = mountedBoatBody(pos, {
      entities: [{ id: 5, name: "oak_boat", type: "object", position: { x: 1.2, y: 64, z: 0.5 } }],
    });
    const exhaustRes = await capabilities(exhaustBody).dismountVehicle({
      recover: true,
      recoverTimeoutMs: 5_000,
    });
    assert.equal(exhaustRes.status, "partial");
    assert.equal(exhaustRes.stopReason, "recover_hits_exhausted");

    // inventory_full vs recovery_incomplete when boat breaks but no boat item delta appears.
    for (const row of [
      { label: "inventory_full", fullSlots: true, expectedReason: "inventory_full" },
      { label: "recovery_incomplete", fullSlots: false, expectedReason: "recovery_incomplete" },
    ]) {
      let tickNow = CAPABILITY_NOW;
      let broken = false;
      const slots = row.fullSlots
        ? Array.from({ length: 36 }, (_, i) => ({ slot: 9 + i, name: "cobblestone", count: 64 }))
        : [{ slot: 36, name: "cobblestone", count: 4 }];
      const body = mountedBoatBody(pos, {
        entities: [{ id: 5, name: "oak_boat", type: "object", position: { x: 1.2, y: 64, z: 0.5 } }],
        slots,
      });
      const baseHit = body.actions.hitEntity.bind(body.actions);
      body.actions.hitEntity = async (req) => {
        const r = await baseHit(req);
        body.removeEntity(5);
        broken = true;
        return r;
      };
      const res = await createMinecraftCapabilities({
        body,
        navigation: stubNavigation(),
        now: () => {
          if (broken) tickNow += 600;
          return tickNow;
        },
      }).dismountVehicle({ recover: true, recoverTimeoutMs: 1_000 });
      assert.equal(res.status, "partial", row.label);
      assert.equal(res.stopReason, row.expectedReason, row.label);
    }
  });

  await t.test("recover=true collects a dropped boat item via pickup() when not auto-collected", async () => {
    const pos = { x: 0.5, y: 64, z: 0.5 };
    const body = mountedBoatBody(pos, {
      entities: [
        { id: 5, name: "oak_boat", type: "object", position: { x: 1.5, y: 64, z: 0.5 } },
        {
          id: 77,
          name: "item",
          type: "object",
          position: { x: 100, y: 64, z: 0.5 },
          item: { name: "oak_boat", count: 1 },
        },
      ],
      slots: [{ slot: 36, name: "cobblestone", count: 4 }],
    });
    const baseHit = body.actions.hitEntity.bind(body.actions);
    body.actions.hitEntity = async (req) => {
      const r = await baseHit(req);
      body.removeEntity(5);
      body.setEntityPosition(77, { x: 1.6, y: 64, z: 0.5 });
      return r;
    };
    const nav = stubNavigation();
    let travelCalled = 0;
    nav.travelTo = async () => {
      travelCalled += 1;
      body.removeEntity(77);
      body.addItem("oak_boat", 1, 37);
      return {
        delegationId: "dismount-pickup",
        status: "ARRIVED",
        stopReason: null,
        summary: "arrived at drop",
        startedAt: CAPABILITY_NOW,
        returnedAt: CAPABILITY_NOW + 100,
        beforeCaptureId: "cap-before",
        afterCaptureId: "cap-after",
        actions: [],
        diagnostics: [],
        scope: null,
        target: { x: 1, y: 64, z: 0 },
        position: { x: 1.6, y: 64, z: 0.5 },
        distanceToTarget: 0.1,
        progress: {
          stepsAttempted: 1,
          stepsCompleted: 1,
          distanceMoved: 1.1,
          remainingDistance: 0.1,
        },
        editsUsed: 0,
        failureFact: null,
      } as never;
    };
    let pickupNow = CAPABILITY_NOW;
    const res = await createMinecraftCapabilities({
      body,
      navigation: nav,
      now: () => {
        pickupNow += 50;
        return pickupNow;
      },
    }).dismountVehicle({ recover: true, recoverTimeoutMs: 4_000 });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(res.dismounted, true);
    assert.equal(res.recovered, true);
    assert.equal(res.recoveredItem, "oak_boat");
    assert.ok(travelCalled >= 1, "expected pickup() to drive toward dropped boat entity");
  });
});
