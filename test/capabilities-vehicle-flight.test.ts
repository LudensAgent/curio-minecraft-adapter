import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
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
