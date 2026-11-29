import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  createCapabilityBody,
  stubNavigation,
  type CapabilityBody,
  type CapabilityBodyOptions,
} from "./fixtures/capability-body.ts";

function capabilities(body: CapabilityBody, navigation?: ReturnType<typeof stubNavigation>) {
  return createMinecraftCapabilities({
    body,
    ...(navigation === undefined ? {} : { navigation }),
    worldGeneration: "generation-1",
  });
}

function flat(overrides: CapabilityBodyOptions = {}): CapabilityBody {
  return createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    ...overrides,
  });
}

test("descend refuses lava landing cells and lava support", async () => {
  const lavaFeet = flat({
    blockAt: (x, y, z) =>
      x === 2 && y === 62 && z === 0
        ? "lava"
        : y <= 61 || (x === 0 && y === 63 && z === 0)
          ? "stone"
          : "air",
  });
  const feet = await capabilities(lavaFeet).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(feet.status, "blocked");
  assert.equal(feet.stopReason, "landing_in_lava");

  const lavaSupport = flat({
    blockAt: (x, y, z) =>
      x === 2 && y === 61 && z === 0
        ? "lava"
        : y <= 61 || (x === 0 && y === 63 && z === 0)
          ? "stone"
          : "air",
  });
  const lavaHead = flat({
    blockAt: (x, y, z) =>
      x === 2 && y === 63 && z === 0
        ? "lava"
        : y <= 61 || (x === 0 && y === 63 && z === 0)
          ? "stone"
          : "air",
  });
  const head = await capabilities(lavaHead).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(head.stopReason, "landing_in_lava");

  const support = await capabilities(lavaSupport).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(support.stopReason, "landing_in_lava");
});

test("descend never reports a landing whose measured feet or head is lava", async () => {
  let lavaAtLanding = false;
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (lavaAtLanding && x === 2 && (y === 62 || y === 63) && z === 0) return "lava";
      return y <= 61 || (x === 0 && y === 63 && z === 0) ? "stone" : "air";
    },
    press: (_keys, _duration, state) => {
      state.position = { x: 2.5, y: 62, z: 0.5 };
      state.onGround = true;
      lavaAtLanding = true;
    },
  });
  const result = await capabilities(body).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
    maxDurationMs: 2000,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "landing_in_lava");
});

test("swim refuses a dry shore whose head or support is lava", async () => {
  const headLava = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    blockAt: (x, y) =>
      x === 2 && y === 64 ? "lava" : y <= 61 ? "stone" : "air",
  });
  const head = await capabilities(headLava).swim({
    mode: "dry_shore",
    target: { x: 2.5, y: 63, z: 0.5 },
  });
  assert.equal(head.status, "rejected");
  assert.equal(head.stopReason, "target_not_dry_shore");

  const supportLava = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    blockAt: (x, y) =>
      x === 2 && y === 62 ? "lava" : y <= 61 ? "stone" : "air",
  });
  const support = await capabilities(supportLava).swim({
    mode: "dry_shore",
    target: { x: 2.5, y: 63, z: 0.5 },
  });
  assert.equal(support.status, "blocked");
  assert.equal(support.stopReason, "shore_support_missing");
});

test("swim never treats lava as a dry shore or continues control inside lava", async () => {
  const lavaTarget = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    blockAt: (x, y) =>
      x === 2 && y === 62 ? "lava" : y <= 61 ? "stone" : "air",
  });
  const rejected = await capabilities(lavaTarget).swim({
    mode: "dry_shore",
    target: { x: 2.5, y: 62, z: 0.5 },
  });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.stopReason, "target_not_dry_shore");

  const enteringLava = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    blockAt: (x, y) => {
      if (y < 62) return "stone";
      if (x === 5 && y === 62) return "lava";
      if (y === 62) return "water";
      return "air";
    },
    press: (_keys, _duration, state) => {
      state.position = { x: 5.5, y: 62, z: 0.5 };
      state.inWater = false;
    },
  });
  const inLava = await capabilities(enteringLava).swim({
    mode: "water_point",
    target: { x: 9.5, y: 62, z: 0.5 },
    maxActions: 6,
    maxDurationMs: 2000,
  });
  assert.equal(inLava.status, "blocked");
  assert.equal(inLava.stopReason, "in_lava");
});

test("swim stops when oxygen becomes unknown under a minimum budget", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    oxygen: 10,
    blockAt: (x, y) => (x >= 0 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
    onCapture: (seq, state) => {
      if (seq === 3) state.oxygen = null;
    },
  });
  const result = await capabilities(body).swim({
    mode: "water_point",
    target: { x: 5.5, y: 62, z: 0.5 },
    minOxygen: 5,
    maxActions: 4,
    maxDurationMs: 3000,
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "oxygen_unavailable");
  assert.equal(result.oxygen, null);
});

function scopeChangedBody(overrides: CapabilityBodyOptions = {}): CapabilityBody {
  return flat({
    ...overrides,
    afterLook: (state) => {
      state.dimension = "the_nether";
      state.epoch = 9;
    },
  });
}

test("descend, swim, drive, portal entry and fishing re-check scope before the next dispatch", async () => {
  const descendBody = scopeChangedBody({
    blockAt: (x, y, z) =>
      y <= 61 || (x === 0 && y === 63 && z === 0) ? "stone" : "air",
  });
  const descend = await capabilities(descendBody).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(descend.status, "unknown");
  assert.equal(descend.stopReason, "scope_changed");
  assert.equal(descendBody.calls.some((call) => call.startsWith("press:")), false);

  const swimBody = scopeChangedBody({
    inWater: true,
    blockAt: (x, y) => (x >= 0 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
  });
  const swim = await capabilities(swimBody).swim({
    mode: "water_point",
    target: { x: 6.5, y: 62, z: 0.5 },
    maxActions: 4,
  });
  assert.equal(swim.status, "unknown");
  assert.equal(swim.stopReason, "scope_changed");
  assert.equal(swimBody.calls.some((call) => call.startsWith("press:")), false);

  const driveBody = scopeChangedBody({
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
  });
  const drive = await capabilities(driveBody).driveVehicle({
    route: [{ x: 9.5, y: 64, z: 0.5 }],
    maxActions: 4,
  });
  assert.equal(drive.status, "unknown");
  assert.equal(drive.stopReason, "scope_changed");
  assert.equal(driveBody.calls.some((call) => call.startsWith("press:")), false);

  const portalBody = scopeChangedBody({
    blockAt: (x, y, z) =>
      y <= 63 ? "stone" : y === 64 && x === 1 && z === 0 ? "nether_portal" : "air",
  });
  const portal = await capabilities(portalBody).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 1000,
  });
  assert.equal(portal.status, "unknown");
  assert.equal(portal.stopReason, "scope_changed");
  assert.equal(portalBody.calls.some((call) => call.startsWith("press:")), false);

  const fishBody = scopeChangedBody({
    slots: [{ slot: 36, name: "fishing_rod", count: 1 }],
    blockAt: (x, y) => (x === 2 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
  });
  const fish = await capabilities(fishBody).fishOnce({
    aim: { x: 2, y: 62, z: 0 },
    maxWaitMs: 1000,
  });
  assert.equal(fish.status, "unknown");
  assert.equal(fish.stopReason, "scope_changed");
  assert.equal(fishBody.calls.some((call) => call.startsWith("hold:")), false);
});

test("glide and explicit item actions stop when scope changes after an observation", async () => {
  const torso = { slot: 6, name: "elytra", count: 1 };
  const rockets = { slot: 36, name: "firework_rocket", count: 3 };
  let uses = 0;
  const flightBody = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [torso, rockets],
    press: () => {
      // stay airborne
    },
    use: () => {
      uses += 1;
      return "completed";
    },
    afterLook: (state) => {
      state.dimension = "the_nether";
      state.epoch = 9;
    },
  });
  const glide = await capabilities(flightBody).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    rockets: { allow: true, max: 3 },
    maxDurationMs: 3000,
  });
  assert.equal(glide.status, "unknown");
  assert.equal(glide.stopReason, "scope_changed");
  assert.equal(glide.rocketsUsed, 1);
  assert.equal(flightBody.calls.filter((call) => call === "use:firework_rocket").length, 1);

  const holdBody = flat({
    slots: [{ slot: 36, name: "shield", count: 1 }],
    onCapture: (seq, state) => {
      if (seq === 1) {
        state.dimension = "the_nether";
        state.epoch = 9;
      }
    },
  });
  const hold = await capabilities(holdBody).holdItem({ item: "shield", durationMs: 100 });
  assert.equal(hold.status, "blocked");
  assert.equal(hold.stopReason, "scope_changed");
  assert.equal(holdBody.calls.some((call) => call.startsWith("hold:")), false);
});

test("glide does not dispatch another rocket after its time budget expires", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [
      { slot: 6, name: "elytra", count: 1 },
      { slot: 36, name: "firework_rocket", count: 4 },
    ],
    press: () => {
      // stay airborne
    },
    lookDelayMs: 1400,
    use: () => "completed",
  });
  const result = await capabilities(body).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    rockets: { allow: true, max: 4 },
    maxDurationMs: 1000,
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.rocketsUsed, 1);
  assert.equal(body.calls.filter((call) => call === "use:firework_rocket").length, 1);
});

test("async waits revalidate scope before using a new snapshot", async () => {
  const descendBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      y <= 61 || (x === 0 && y === 63 && z === 0) ? "stone" : "air",
    press: (_keys, _duration, state) => {
      state.position = { x: 2.5, y: 62, z: 0.5 };
      state.onGround = false;
    },
    onCapture: (seq, state) => {
      if (seq === 3) {
        state.position = { x: 9.5, y: 70, z: 9.5 };
        state.onGround = true;
        state.dimension = "the_nether";
        state.epoch = 9;
      }
    },
  });
  const descend = await capabilities(descendBody).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
    maxDurationMs: 2000,
  });
  assert.equal(descend.status, "unknown");
  assert.equal(descend.stopReason, "scope_changed");
  assert.deepEqual(descend.position, { x: 2.5, y: 62, z: 0.5 });

  const flightBody = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [{ slot: 6, name: "elytra", count: 1 }],
    press: () => {
      // stay airborne
    },
    onCapture: (seq, state) => {
      if (seq === 3) {
        state.position = { x: 9.5, y: 80, z: 9.5 };
        state.dimension = "the_nether";
        state.epoch = 9;
      }
    },
  });
  const flight = await capabilities(flightBody).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    maxDurationMs: 3000,
  });
  assert.equal(flight.status, "unknown");
  assert.equal(flight.stopReason, "scope_changed");
  assert.deepEqual(flight.position, { x: 0.5, y: 90, z: 0.5 });

  const drop = {
    id: 11,
    name: "item",
    type: "object",
    position: { x: 2.5, y: 64, z: 0.5 },
    item: { name: "diamond", count: 1 },
  };
  const pickupBody = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [drop],
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    onCapture: (seq, state) => {
      if (seq === 3) {
        state.position = { x: 9.5, y: 70, z: 9.5 };
        state.dimension = "the_nether";
        state.epoch = 9;
      }
    },
  });
  const navigation = stubNavigation(pickupBody, {
    moveTo: { x: 2.5, y: 64, z: 0.5 },
    after: () => {
      pickupBody.removeEntity(11);
      pickupBody.addItem("diamond", 1);
    },
  });
  const pickup = await capabilities(pickupBody, navigation).pickup({
    entityId: 11,
    delegationId: "wait-scope",
    confirmMs: 2000,
  });
  assert.equal(pickup.status, "unknown");
  assert.equal(pickup.stopReason, "scope_changed");
  assert.equal(pickup.collected, null);
  assert.deepEqual(pickup.position, { x: 2.5, y: 64, z: 0.5 });
});

test("activation polling stops on a scope change instead of reading the new world", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "flint_and_steel", count: 2 }],
    blockAt: (x, y, z) =>
      x === 1 && y === 63 && z === 0 ? "obsidian" : y <= 63 ? "stone" : "air",
    onCapture: (seq, state) => {
      if (seq === 3) {
        state.dimension = "the_nether";
        state.epoch = 9;
      }
    },
  });
  const result = await capabilities(body).activatePortal({
    frame: { x: 1, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "scope_changed");
  assert.equal(result.activated, false);
});

test("fractional radii are accepted by vehicle, drive, glide and swim", async () => {
  const boat = { id: 5, name: "oak_boat", type: "object", position: { x: 1.5, y: 64, z: 0.5 } };
  const mount = await capabilities(flat({ entities: [boat] })).mountVehicle({
    entityId: 5,
    maxDistance: 2.5,
  });
  assert.notEqual(mount.status, "rejected");

  const drive = await capabilities(
    flat({ vehicle: { entityId: 5, name: "oak_boat", type: "object" } })
  ).driveVehicle({
    route: [{ x: 0.5, y: 64, z: 0.5 }],
    arrivalRadius: 1.5,
  });
  assert.equal(drive.status, "completed", drive.summary);

  const glide = await capabilities(
    flat({
      slots: [{ slot: 6, name: "elytra", count: 1 }],
      press: (_keys, _duration, state) => {
        state.onGround = true;
      },
    })
  ).glide({
    target: { x: 0.5, y: 64, z: 0.5 },
    arrivalRadius: 2.5,
    maxDurationMs: 2000,
  });
  assert.notEqual(glide.status, "rejected");

  const swim = await capabilities(
    createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      inWater: true,
      blockAt: (x, y) => (x === 1 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
      press: (_keys, _duration, state) => {
        state.position = { x: 1.5, y: 62, z: 0.5 };
      },
    })
  ).swim({
    mode: "water_point",
    target: { x: 1.5, y: 62, z: 0.5 },
    maxDistance: 2.5,
    maxActions: 4,
  });
  assert.notEqual(swim.status, "rejected");
});
