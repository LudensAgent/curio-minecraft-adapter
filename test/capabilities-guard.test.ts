import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  createCapabilityContext,
  dispatchBlocker,
} from "../src/capabilities/common.ts";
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

function changedOnCapture(seq: number) {
  return (captureSeq: number, state: { dimension: string; epoch: number }) => {
    if (captureSeq === seq) {
      state.dimension = "the_nether";
      state.epoch = 9;
    }
  };
}

test("dispatchBlocker separates abort, deadline and scope changes", () => {
  const body = flat();
  const context = createCapabilityContext(body, {});
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(dispatchBlocker(context, aborted.signal), {
    status: "cancelled",
    stopReason: "aborted",
  });
  assert.deepEqual(dispatchBlocker(context, undefined, context.now() - 1), {
    status: "blocked",
    stopReason: "timeout",
  });
  assert.deepEqual(dispatchBlocker(context, undefined, context.now() - 1, true), {
    status: "unknown",
    stopReason: "timeout",
  });
  body.setDimension("the_nether", 9);
  assert.deepEqual(dispatchBlocker(context, undefined), {
    status: "blocked",
    stopReason: "scope_changed",
  });
  assert.deepEqual(dispatchBlocker(context, undefined, undefined, true), {
    status: "unknown",
    stopReason: "scope_changed",
  });
  assert.equal(dispatchBlocker(context, undefined, context.now() + 1000)?.stopReason, "scope_changed");
});

test("first-dispatch guards stop descend, mount, pickup, editing and fishing", async () => {
  const descendBody = flat({
    blockAt: (x, y, z) =>
      y <= 61 || (x === 0 && y === 63 && z === 0) ? "stone" : "air",
    onCapture: changedOnCapture(1),
  });
  const descend = await capabilities(descendBody).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(descend.status, "blocked");
  assert.equal(descend.stopReason, "scope_changed");
  assert.equal(descendBody.calls.some((call) => call === "look"), false);

  const boat = { id: 5, name: "oak_boat", type: "object", position: { x: 1.5, y: 64, z: 0.5 } };
  const mountBody = flat({ entities: [boat], onCapture: changedOnCapture(1) });
  const mount = await capabilities(mountBody).mountVehicle({ entityId: 5 });
  assert.equal(mount.status, "blocked");
  assert.equal(mount.stopReason, "scope_changed");
  assert.equal(mountBody.calls.some((call) => call.startsWith("interact")), false);

  const drop = {
    id: 11,
    name: "item",
    type: "object",
    position: { x: 2.5, y: 64, z: 0.5 },
    item: { name: "diamond", count: 1 },
  };
  const pickupBody = flat({ entities: [drop], onCapture: changedOnCapture(1) });
  const navigation = stubNavigation(pickupBody);
  const pickup = await capabilities(pickupBody, navigation).pickup({
    entityId: 11,
    delegationId: "guard-pickup",
  });
  assert.equal(pickup.status, "blocked");
  assert.equal(pickup.stopReason, "scope_changed");
  assert.equal(navigation.requests.length, 0);

  const placeBody = flat({
    slots: [{ slot: 36, name: "cobblestone", count: 2 }],
    blockAt: (x, y, z) =>
      y === 64 && x === 1 && z === 0 ? "stone" : y <= 63 ? "stone" : "air",
    onCapture: changedOnCapture(1),
  });
  const place = await capabilities(placeBody).placeBlock({
    position: { x: 2, y: 64, z: 0 },
    item: "cobblestone",
    support: { x: 1, y: 64, z: 0 },
    face: "east",
    authorization: { edit: true },
  });
  assert.equal(place.status, "blocked");
  assert.equal(place.stopReason, "scope_changed");
  assert.equal(placeBody.calls.some((call) => call.startsWith("place:")), false);

  const torchBody = flat({
    slots: [{ slot: 36, name: "torch", count: 1 }],
    blockAt: (x, y) =>
      x === 1 && y === 64 ? "stone" : y <= 63 ? "stone" : "air",
    onCapture: changedOnCapture(1),
  });
  const torch = await capabilities(torchBody).placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 1, y: 64, z: 0 },
    face: "east",
    authorization: { edit: true },
  });
  assert.equal(torch.status, "blocked");
  assert.equal(torch.stopReason, "scope_changed");
  assert.equal(torchBody.calls.some((call) => call.startsWith("place:")), false);

  const fishBody = flat({
    slots: [{ slot: 36, name: "fishing_rod", count: 1 }],
    blockAt: (x, y) => (x === 2 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
    onCapture: changedOnCapture(1),
  });
  const fish = await capabilities(fishBody).fishOnce({
    aim: { x: 2, y: 62, z: 0 },
    maxWaitMs: 1000,
  });
  assert.equal(fish.status, "blocked");
  assert.equal(fish.stopReason, "scope_changed");
  assert.equal(fishBody.calls.some((call) => call.startsWith("hold:")), false);
});

test("flight, drive and activation use the same guard before their first dispatch", async () => {
  const flightBody = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [{ slot: 6, name: "elytra", count: 1 }],
    onCapture: changedOnCapture(1),
  });
  const flight = await capabilities(flightBody).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    maxDurationMs: 2000,
  });
  assert.equal(flight.status, "blocked");
  assert.equal(flight.stopReason, "scope_changed");
  assert.equal(flightBody.calls.some((call) => call.startsWith("press:")), false);

  const driveBody = flat({
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    onCapture: changedOnCapture(2),
  });
  const drive = await capabilities(driveBody).driveVehicle({
    route: [{ x: 9.5, y: 64, z: 0.5 }],
    maxActions: 4,
  });
  assert.equal(drive.status, "blocked");
  assert.equal(drive.stopReason, "scope_changed");
  assert.equal(driveBody.calls.some((call) => call === "look"), false);

  const activationBody = flat({
    slots: [{ slot: 36, name: "flint_and_steel", count: 1 }],
    blockAt: (x, y, z) =>
      x === 1 && y === 63 && z === 0 ? "obsidian" : y <= 63 ? "stone" : "air",
    onCapture: changedOnCapture(1),
  });
  const activation = await capabilities(activationBody).activatePortal({
    frame: { x: 1, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "nether_portal",
    item: "flint_and_steel",
    inventorySlot: 36,
  });
  assert.equal(activation.status, "blocked");
  assert.equal(activation.stopReason, "scope_changed");
  assert.equal(activationBody.calls.some((call) => call.startsWith("use:")), false);
});

test("activation refuses an unreadable body, a dead body and lava", async () => {
  const request = {
    frame: { x: 1, y: 63, z: 0 },
    expectedFrameBlock: "obsidian",
    portalCell: { x: 1, y: 64, z: 0 },
    expectedPortal: "nether_portal" as const,
    item: "flint_and_steel",
    inventorySlot: 36,
  };
  const blockAt = (x: number, y: number, z: number) =>
    x === 1 && y === 63 && z === 0 ? "obsidian" : y <= 63 ? "stone" : "air";
  const slots = [{ slot: 36, name: "flint_and_steel", count: 1 }];

  const unreadable = await capabilities(
    flat({ slots, blockAt, positionUnknown: true })
  ).activatePortal(request);
  assert.equal(unreadable.stopReason, "position_unreadable");

  const dead = await capabilities(flat({ slots, blockAt, alive: false })).activatePortal(request);
  assert.equal(dead.stopReason, "body_not_alive");

  const lava = await capabilities(flat({ slots, blockAt, inLava: true })).activatePortal(request);
  assert.equal(lava.stopReason, "unsafe_body_state");
});
