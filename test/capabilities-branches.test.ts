import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  booleanValue,
  entityViews,
  heldItemOf,
  inventoryCounts,
  inventorySlotOf,
  jsonValue,
  numberValue,
  stringValue,
  vehicleOf,
} from "../src/capabilities/observe.ts";
import type { MinecraftObservationSnapshot } from "../src/perception/snapshot.ts";
import { readMinecraftBlocks } from "../src/perception/blocks.ts";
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

function portalBody(overrides: CapabilityBodyOptions = {}): CapabilityBody {
  return createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      y <= 63 ? "stone" : y === 64 && x === 1 && z === 0 ? "nether_portal" : "air",
    ...overrides,
  });
}

function flat(overrides: CapabilityBodyOptions = {}): CapabilityBody {
  return createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    ...overrides,
  });
}

test("approach reports a moved entity and an identity change after ARRIVED", async () => {
  const moved = flat({
    entities: [{ id: 3, name: "cow", type: "passive", position: { x: 10.5, y: 64, z: 0.5 } }],
  });
  const movedResult = await capabilities(
    moved,
    stubNavigation(moved, { moveTo: { x: 0.5, y: 64, z: 0.5 } })
  ).approach({ delegationId: "moved", target: { kind: "entity", entityId: 3 } });
  assert.equal(movedResult.status, "partial");
  assert.equal(movedResult.stopReason, "target_out_of_reach");

  const changed = flat({
    entities: [{ id: 3, name: "cow", type: "passive", position: { x: 2.5, y: 64, z: 0.5 } }],
  });
  const changedResult = await capabilities(
    changed,
    stubNavigation(changed, {
      moveTo: { x: 2.5, y: 64, z: 0.5 },
      after: () => changed.setEntityName(3, "zombie"),
    })
  ).approach({ delegationId: "changed", target: { kind: "entity", entityId: 3, expectedName: "cow" } });
  assert.equal(changedResult.status, "partial");
  assert.equal(changedResult.stopReason, "target_identity_changed");
});

test("descend refuses horizontal jumps, fluid landings, blocked bodies and missing support", async () => {
  const far = flat();
  const farResult = await capabilities(far).descend({
    target: { x: 6, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(farResult.stopReason, "target_not_horizontally_reachable");

  const fluidFeet = flat({
    blockAt: (_x, y) => (y <= 61 ? "stone" : y === 62 ? "water" : "air"),
  });
  const fluidResult = await capabilities(fluidFeet).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(fluidResult.stopReason, "landing_in_fluid");

  const bodyBlocked = flat({
    blockAt: (x, y) =>
      y <= 61 || (x === 2 && (y === 62 || y === 63)) ? "stone" : "air",
  });
  const blockedResult = await capabilities(bodyBlocked).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(blockedResult.stopReason, "landing_body_blocked");

  const noSupport = flat({
    blockAt: (x, y, z) =>
      x === 2 && y === 61
        ? "air"
        : y <= 61 || (x === 0 && y === 63 && z === 0)
          ? "stone"
          : "air",
  });
  const supportResult = await capabilities(noSupport).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(supportResult.stopReason, "landing_support_missing");
});

test("descend maps look/press uncertainty, landing timeouts and an exceeded drop", async () => {
  const ledge = (overrides: CapabilityBodyOptions) =>
    flat({
      blockAt: (x, y, z) =>
        y <= 61 || (x === 0 && y === 63 && z === 0) ? "stone" : "air",
      ...overrides,
    });

  const lookCancelled = await capabilities(ledge({ lookOutcome: "cancelled" })).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(lookCancelled.status, "cancelled");

  const lookUnknown = await capabilities(ledge({ lookOutcome: "unknown" })).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(lookUnknown.status, "unknown");
  assert.equal(lookUnknown.stopReason, "look_unknown");

  const pressUnknown = await capabilities(ledge({ pressOutcome: "unknown" })).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(pressUnknown.status, "unknown");
  assert.equal(pressUnknown.stopReason, "movement_unknown");

  const wrongPlace = await capabilities(
    ledge({
      press: (_keys, _duration, state) => {
        state.position = { x: 4.5, y: 62, z: 0.5 };
        state.onGround = true;
      },
    })
  ).descend({ target: { x: 2, y: 62, z: 0 }, maxDrop: 3, maxDurationMs: 500 });
  assert.equal(wrongPlace.status, "partial");
  assert.equal(wrongPlace.stopReason, "landing_off_target");

  const airborne = await capabilities(
    ledge({
      press: (_keys, _duration, state) => {
        state.onGround = false;
      },
    })
  ).descend({ target: { x: 2, y: 62, z: 0 }, maxDrop: 3, maxDurationMs: 500 });
  assert.equal(airborne.status, "unknown");
  assert.equal(airborne.stopReason, "landing_not_confirmed");

  const tooDeep = await capabilities(
    ledge({
      press: (_keys, _duration, state) => {
        state.position = { x: 2.5, y: 60, z: 0.5 };
        state.onGround = true;
      },
    })
  ).descend({ target: { x: 2, y: 62, z: 0 }, maxDrop: 2, maxDurationMs: 2000 });
  assert.equal(tooDeep.status, "partial");
  assert.equal(tooDeep.stopReason, "exceeded_max_drop");

  const scoped = ledge({
    onCapture: (seq, state) => {
      if (seq === 3) {
        state.dimension = "the_nether";
        state.epoch = 8;
      }
    },
    press: () => {
      // never lands
    },
  });
  const scopeResult = await capabilities(scoped).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
    maxDurationMs: 2000,
  });
  assert.equal(scopeResult.status, "unknown");
  assert.equal(scopeResult.stopReason, "scope_changed");

  const unreadable = await capabilities(flat({ positionUnknown: true })).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
  });
  assert.equal(unreadable.status, "blocked");
  assert.equal(unreadable.stopReason, "position_unreadable");
});

test("swim covers unreadable starts, scope changes, target classes and look failures", async () => {
  const unreadable = await capabilities(flat({ positionUnknown: true })).swim({
    mode: "surface",
  });
  assert.equal(unreadable.status, "blocked");
  assert.equal(unreadable.stopReason, "position_unreadable");

  const scoped = flat({
    onCapture: (seq, state) => {
      if (seq === 1) {
        state.dimension = "the_nether";
        state.epoch = 8;
      }
    },
  });
  const scopeResult = await capabilities(scoped).swim({ mode: "surface" });
  assert.equal(scopeResult.status, "blocked");
  assert.equal(scopeResult.stopReason, "scope_changed");

  const dryTarget = flat({
    blockAt: (x, y) => (x === 2 && y === 62 ? "stone" : y <= 61 ? "stone" : "air"),
  });
  const notWater = await capabilities(dryTarget).swim({
    mode: "water_point",
    target: { x: 2.5, y: 62, z: 0.5 },
  });
  assert.equal(notWater.status, "rejected");
  assert.equal(notWater.stopReason, "target_not_water");

  const missingShore = flat({
    blockAt: (x, y) => (x === 2 && y === 61 ? "air" : y <= 61 ? "stone" : "air"),
  });
  const shore = await capabilities(missingShore).swim({
    mode: "dry_shore",
    target: { x: 2.5, y: 62, z: 0.5 },
  });
  assert.equal(shore.status, "blocked");
  assert.equal(shore.stopReason, "shore_support_missing");

  const lookUnknown = await capabilities(
    createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      inWater: true,
      blockAt: (x, y) => (x >= 0 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
      lookOutcome: "unknown",
    })
  ).swim({
    mode: "water_point",
    target: { x: 4.5, y: 62, z: 0.5 },
    maxActions: 4,
  });
  assert.equal(lookUnknown.status, "unknown");
  assert.equal(lookUnknown.stopReason, "look_unknown");

  const pressing = await capabilities(
    createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      inWater: true,
      blockAt: (x, y) => (x >= 0 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
      pressOutcome: "cancelled",
    })
  ).swim({
    mode: "water_point",
    target: { x: 4.5, y: 62, z: 0.5 },
    maxActions: 4,
  });
  assert.equal(pressing.status, "cancelled");

  const surfacing = await capabilities(
    createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      inWater: true,
      oxygen: 14,
      blockAt: (_x, y) => (y <= 61 ? "stone" : "air"),
      press: (_keys, _duration, state) => {
        state.oxygen = 18;
      },
    })
  ).swim({ mode: "surface", maxActions: 4, maxDurationMs: 3000 });
  assert.equal(surfacing.status, "completed", surfacing.summary);
  assert.equal(surfacing.surfaced, true);
  assert.equal(surfacing.oxygen, 18);

  // Surface mode stops early with ceiling_blocked when a solid block is directly overhead.
  const ceilingResult = await capabilities(
    createCapabilityBody({
      position: { x: 0.5, y: 60, z: 0.5 },
      inWater: true,
      oxygen: 10,
      blockAt: (_x, y) => (y === 62 ? "stone" : y <= 61 ? "water" : "air"),
    })
  ).swim({ mode: "surface", maxActions: 10, maxDurationMs: 3000 });
  assert.equal(ceilingResult.status, "blocked");
  assert.equal(ceilingResult.stopReason, "ceiling_blocked");
  assert.equal(ceilingResult.actions.length, 0);

  // Surface mode keeps pressing jump during stability confirmation instead of sinking idle.
  const treadKeys: Array<Record<string, boolean>> = [];
  const treading = await capabilities(
    createCapabilityBody({
      position: { x: 0.5, y: 62, z: 0.5 },
      inWater: true,
      oxygen: 14,
      blockAt: (_x, y) => (y === 62 ? "water" : y <= 61 ? "stone" : "air"),
      press: (keys, _duration, state) => {
        treadKeys.push({ ...keys });
        state.oxygen = 19;
      },
    })
  ).swim({ mode: "surface", maxActions: 6, maxDurationMs: 4000 });
  assert.equal(treading.status, "completed", treading.summary);
  assert.ok(treadKeys.length >= 2, `expected active jump treading during confirmation, got ${treadKeys.length}`);
  assert.ok(treadKeys.every((keys) => keys.jump === true && keys.forward !== true));

  // dry_shore rises vertically first (jump only, no forward) when deep underwater facing a solid shore wall.
  const climbKeys: Array<Record<string, boolean>> = [];
  const wallClimb = await capabilities(
    createCapabilityBody({
      position: { x: 0.5, y: 60, z: 0.5 },
      inWater: true,
      oxygen: 18,
      blockAt: (x, y) => {
        if (x >= 1 && y <= 62) return "stone";
        if (x <= 0 && y <= 62 && y >= 60) return "water";
        return y <= 59 ? "stone" : "air";
      },
      press: (keys, _duration, state) => {
        climbKeys.push({ ...keys });
        if (keys.jump && !keys.forward) {
          state.position = { x: 0.5, y: 62.5, z: 0.5 };
        } else if (keys.forward) {
          state.position = { x: 1.5, y: 63, z: 0.5 };
          state.inWater = false;
          state.onGround = true;
        }
      },
    })
  ).swim({
    mode: "dry_shore",
    target: { x: 1.5, y: 63, z: 0.5 },
    maxActions: 8,
    maxDurationMs: 5000,
  });
  assert.equal(wallClimb.status, "completed", wallClimb.summary);
  assert.ok(climbKeys.length >= 2);
  assert.deepEqual(climbKeys[0], { jump: true });
  assert.equal(climbKeys[1]?.forward, true);
});

test("mount reports already-mounted, out-of-reach, waiting cancellation and another vehicle", async () => {
  const boat = { id: 5, name: "oak_boat", type: "object", position: { x: 1.5, y: 64, z: 0.5 } };
  const same = await capabilities(
    flat({
      entities: [boat],
      vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    })
  ).mountVehicle({ entityId: 5 });
  assert.equal(same.status, "completed");
  assert.equal(same.stopReason, "already_mounted");

  const other = await capabilities(
    flat({
      entities: [boat],
      vehicle: { entityId: 6, name: "spruce_boat", type: "object" },
    })
  ).mountVehicle({ entityId: 5 });
  assert.equal(other.status, "blocked");
  assert.equal(other.stopReason, "already_mounted_other");

  const far = flat({
    entities: [{ ...boat, position: { x: 20.5, y: 64, z: 0.5 } }],
  });
  const outOfReach = await capabilities(far).mountVehicle({ entityId: 5, maxDistance: 4 });
  assert.equal(outOfReach.stopReason, "vehicle_out_of_reach");

  const cow = flat({
    entities: [{ id: 5, name: "cow", type: "passive", position: { x: 1.5, y: 64, z: 0.5 } }],
  });
  const abort = new AbortController();
  const waiting = capabilities(cow).mountVehicle({ entityId: 5, timeoutMs: 3000, signal: abort.signal });
  await new Promise((resolve) => setTimeout(resolve, 100));
  abort.abort();
  assert.equal((await waiting).status, "cancelled");

  const mountedOther = flat({
    entities: [{ ...boat, name: "cow" }],
    interact: (_id, state) => {
      state.vehicle = { entityId: 6, name: "spruce_boat", type: "object" };
      return "completed";
    },
  });
  const otherResult = await capabilities(mountedOther).mountVehicle({ entityId: 5 });
  assert.equal(otherResult.status, "partial");
  assert.equal(otherResult.stopReason, "mounted_other_vehicle");
});

test("drive covers unknown state, unreadable position, action budget and uncertain actions", async () => {
  const unknown = await capabilities(flat({ vehicleUnknown: true })).driveVehicle({
    route: [{ x: 2.5, y: 64, z: 0.5 }],
  });
  assert.equal(unknown.stopReason, "vehicle_state_unknown");

  const unreadable = await capabilities(
    flat({ positionUnknown: true, vehicle: { entityId: 5, name: "oak_boat", type: "object" } })
  ).driveVehicle({ route: [{ x: 2.5, y: 64, z: 0.5 }] });
  assert.equal(unreadable.status, "blocked");
  assert.equal(unreadable.stopReason, "position_unreadable");

  const budget = flat({ vehicle: { entityId: 5, name: "oak_boat", type: "object" } });
  const budgetResult = await capabilities(budget).driveVehicle({
    route: [{ x: 40.5, y: 64, z: 0.5 }],
    maxActions: 1,
  });
  assert.equal(budgetResult.status, "partial");
  assert.equal(budgetResult.stopReason, "action_budget");

  for (const outcome of ["look", "press"] as const) {
    const body = flat({
      vehicle: { entityId: 5, name: "oak_boat", type: "object" },
      ...(outcome === "look" ? { lookOutcome: "cancelled" } : { pressOutcome: "cancelled" }),
    });
    const result = await capabilities(body).driveVehicle({
      route: [{ x: 9.5, y: 64, z: 0.5 }],
      maxActions: 4,
    });
    assert.equal(result.status, "cancelled", outcome);
  }

  const unknownPress = flat({
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    pressOutcome: "unknown",
  });
  const unknownResult = await capabilities(unknownPress).driveVehicle({
    route: [{ x: 9.5, y: 64, z: 0.5 }],
    maxActions: 4,
  });
  assert.equal(unknownResult.status, "unknown");
  assert.equal(unknownResult.stopReason, "movement_unknown");

  const unknownLook = flat({
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    lookOutcome: "unknown",
  });
  const lookResult = await capabilities(unknownLook).driveVehicle({
    route: [{ x: 9.5, y: 64, z: 0.5 }],
    maxActions: 4,
  });
  assert.equal(lookResult.status, "unknown");
  assert.equal(lookResult.stopReason, "look_unknown");
});

test("glide keeps flight distance unknown when a sample loses the position", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [{ slot: 6, name: "elytra", count: 1 }],
    press: () => {
      // stay airborne
    },
    positionUnknownAt: 2,
  });
  const result = await capabilities(body).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    maxDurationMs: 1000,
  });
  assert.equal(result.status, "unknown");
  assert.equal(result.flightDistance, null);
});

test("glide does not complete a landing far above the target", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [{ slot: 6, name: "elytra", count: 1 }],
    press: (_keys, _duration, state) => {
      state.onGround = true;
    },
  });
  const result = await capabilities(body).glide({
    target: { x: 0.5, y: 64, z: 0.5 },
    arrivalRadius: 4,
    maxDurationMs: 2000,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "landed_short");
});

test("mountVehicle stops when the scope changes while waiting", async () => {
  const body = flat({
    entities: [{ id: 5, name: "cow", type: "passive", position: { x: 1.5, y: 64, z: 0.5 } }],
    onCapture: (seq, state) => {
      if (seq === 2) {
        state.dimension = "the_nether";
        state.epoch = 8;
      }
    },
  });
  const result = await capabilities(body).mountVehicle({ entityId: 5, timeoutMs: 2000 });
  assert.equal(result.status, "unknown");
  assert.equal(result.stopReason, "scope_changed");
});

test("glide covers unreadable starts, cancelled rockets and a mid-flight rocket failure", async () => {
  const torso = { slot: 6, name: "elytra", count: 1 };
  const rockets = { slot: 36, name: "firework_rocket", count: 3 };
  const unreadable = await capabilities(flat({ slots: [torso], positionUnknown: true })).glide({
    target: { x: 1, y: 64, z: 0 },
  });
  assert.equal(unreadable.stopReason, "position_unreadable");

  const launchCancelled = await capabilities(
    flat({
      slots: [torso, rockets],
      use: () => "cancelled",
    })
  ).glide({
    target: { x: 1, y: 64, z: 0 },
    rockets: { allow: true, max: 2 },
  });
  assert.equal(launchCancelled.status, "cancelled");

  let uses = 0;
  const midFlight = createCapabilityBody({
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
      return uses >= 2 ? "unknown" : "completed";
    },
  });
  const midResult = await capabilities(midFlight).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    rockets: { allow: true, max: 2 },
    maxDurationMs: 3000,
  });
  assert.equal(midResult.status, "unknown");
  assert.equal(midResult.stopReason, "rocket_unknown");
  assert.equal(midResult.rocketsUsed, 1);

  const landedShort = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [torso],
    press: (_keys, _duration, state) => {
      state.onGround = true;
    },
  });
  const shortResult = await capabilities(landedShort).glide({
    target: { x: 40.5, y: 64, z: 0.5 },
    maxDurationMs: 2000,
  });
  assert.equal(shortResult.status, "partial");
  assert.equal(shortResult.stopReason, "landed_short");
});

test("portal entry observes look/press uncertainty and a missing exit support", async () => {
  const portal = (overrides: CapabilityBodyOptions): CapabilityBody =>
    createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      blockAt: (x, y, z) =>
        y <= 63 ? "stone" : y === 64 && x === 1 && z === 0 ? "nether_portal" : "air",
      ...overrides,
    });

  for (const outcome of ["cancelled", "unknown"] as const) {
    const result = await capabilities(portal({ lookOutcome: outcome })).traversePortal({
      entrance: { x: 1, y: 64, z: 0 },
      expectedBlock: "nether_portal",
    });
    assert.equal(result.status, outcome === "cancelled" ? "cancelled" : "unknown", outcome);
  }

  const pressUnknown = await capabilities(portal({ pressOutcome: "unknown" })).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
  });
  assert.equal(pressUnknown.status, "unknown");
  assert.equal(pressUnknown.stopReason, "movement_unknown");

  const pressCancelled = await capabilities(portal({ pressOutcome: "cancelled" })).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
  });
  assert.equal(pressCancelled.status, "cancelled");

  const noExitSupport = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      x === 1 && z === 0
        ? y === 64
          ? "nether_portal"
          : null
        : y <= 63
          ? "stone"
          : "air",
    press: (_keys, _duration, state) => {
      state.position = { x: 1.5, y: 64, z: 0.5 };
      state.dimension = "the_nether";
      state.epoch = 8;
    },
  });
  const exitResult = await capabilities(noExitSupport).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 3000,
  });
  assert.equal(exitResult.status, "partial");
  assert.equal(exitResult.stopReason, "exit_not_measured");
});

test("editing covers passable cells, rejection and pending placement results", async () => {
  const passable = flat({
    blockAt: (x, y) => (x === 1 && y === 64 ? "air" : y <= 63 ? "stone" : "air"),
  });
  const passableResult = await capabilities(passable).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(passableResult.stopReason, "cell_already_passable");

  const unknownPosition = await capabilities(flat({ positionUnknown: true })).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(unknownPosition.stopReason, "position_unreadable");

  const validTorch = {
    position: { x: 2, y: 64, z: 0 },
    support: { x: 1, y: 64, z: 0 },
    face: "west" as const,
    authorization: { edit: true as const },
  };
  const torchWorld = (overrides: CapabilityBodyOptions): CapabilityBody =>
    flat({
      slots: [{ slot: 36, name: "torch", count: 2 }],
      blockAt: (x, y) => (x === 1 && y === 64 ? "stone" : y <= 63 ? "stone" : "air"),
      ...overrides,
    });

  const torchUnknown = await capabilities(torchWorld({ place: () => "unknown" })).placeTorch(validTorch);
  assert.equal(torchUnknown.status, "unknown");
  const torchPartial = await capabilities(torchWorld({ place: () => "partial" })).placeTorch(validTorch);
  assert.equal(torchPartial.status, "partial");

  const torchAbort = new AbortController();
  torchAbort.abort();
  const torchCancelled = await capabilities(torchWorld({})).placeTorch({
    ...validTorch,
    signal: torchAbort.signal,
  });
  assert.equal(torchCancelled.status, "cancelled");

  const torchNoAuth = await capabilities(torchWorld({})).placeTorch({
    ...validTorch,
    authorization: { edit: false } as unknown as { edit: true },
  });
  assert.equal(torchNoAuth.stopReason, "edit_authorization_required");

  const torchUnloaded = await capabilities(
    torchWorld({ blockAt: (x, y) => (x === 2 && y === 64 ? null : y <= 63 ? "stone" : "air") })
  ).placeTorch(validTorch);
  assert.equal(torchUnloaded.stopReason, "cell_not_observed");

  const noTool = flat({
    blockAt: (_x, y) => (y === 64 ? "stone" : y <= 63 ? "stone" : "air"),
  });
  const noToolResult = capabilities(noTool).toolRequirement({ position: { x: 2, y: 64, z: 0 } });
  assert.equal(noToolResult.heldItem, null);
  assert.equal(noToolResult.heldItemKnown, true);
  assert.equal(noToolResult.satisfied, false);
});

test("pickup maps all navigation statuses and reports a missing inventory gain", async () => {
  const drop = {
    id: 11,
    name: "item",
    type: "object",
    position: { x: 2.5, y: 64, z: 0.5 },
    item: { name: "diamond", count: 1 },
  };
  const statuses: readonly [NonNullable<Parameters<typeof stubNavigation>[1]>["status"], string][] = [
    ["PARTIAL", "partial"],
    ["CANCELLED", "cancelled"],
    ["BUSY", "rejected"],
    ["UNAVAILABLE", "unavailable"],
    ["NO_PATH", "blocked"],
    ["INSUFFICIENT_EVIDENCE", "blocked"],
    ["FAILED", "unknown"],
  ];
  for (const [status, expected] of statuses) {
    const body = flat({ entities: [drop] });
    const result = await capabilities(body, stubNavigation(body, { status })).pickup({
      entityId: 11,
      delegationId: `pickup-${status}`,
    });
    assert.equal(result.status, expected, status);
  }

  const throwingBody = flat({ entities: [drop] });
  const throwing = {
    requests: [] as unknown[],
    async travelTo(): Promise<never> {
      throw new Error("navigation exploded after dispatch");
    },
  };
  const unknownResult = await capabilities(throwingBody, throwing as never).pickup({
    entityId: 11,
    delegationId: "pickup-navigation-error",
  });
  assert.equal(unknownResult.status, "unknown");
  assert.equal(unknownResult.stopReason, "internal_error");

  const noGain = flat({ entities: [drop] });
  const result = await capabilities(
    noGain,
    stubNavigation(noGain, {
      moveTo: { x: 2.5, y: 64, z: 0.5 },
      after: () => noGain.removeEntity(11),
    })
  ).pickup({ entityId: 11, delegationId: "pickup-no-gain", confirmMs: 1000 });
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "no_inventory_gain");
});

test("shared helpers keep abort and position validation explicit", async () => {
  const { assertBlockPosition, assertFiniteVec3, sleep } = await import(
    "../src/capabilities/common.ts"
  );
  assert.equal(await sleep(0), true);
  const controller = new AbortController();
  const pending = sleep(10_000, controller.signal);
  controller.abort();
  assert.equal(await pending, false);
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  assert.equal(await sleep(5, alreadyAborted.signal), false);
  assert.throws(() => assertBlockPosition(null, "position"), TypeError);
  assert.throws(() => assertBlockPosition([], "position"), TypeError);
  assert.throws(() => assertBlockPosition({ x: 1.5, y: 1, z: 1 }, "position"), TypeError);
  assert.throws(() => assertFiniteVec3({ x: Number.NaN, y: 0, z: 0 }, "target"), TypeError);
});

test("approach rejects missing/unknown request shapes and survives a failed after-capture", async () => {
  const body = flat();
  const service = capabilities(body, stubNavigation(body));
  const missing = await service.approach({
    delegationId: "missing",
    target: null,
  } as never);
  assert.equal(missing.status, "rejected");
  const badArrival = await service.approach({
    delegationId: "bad-arrival",
    target: { kind: "cell", position: { x: 1, y: 64, z: 0 } },
    arrival: { kind: "elsewhere" },
  } as never);
  assert.equal(badArrival.status, "rejected");

  const flaky = flat({ captureThrowsAfter: 1 });
  const result = await capabilities(flaky, stubNavigation(flaky)).approach({
    delegationId: "after-capture",
    target: { kind: "cell", position: { x: 1, y: 64, z: 0 } },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.afterCaptureId, null);
});

test("swim and excavate stop on a lost position between iterations", async () => {
  const swimBody = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    oxygen: 10,
    blockAt: (_x, y) => (y <= 61 ? "stone" : "air"),
    positionUnknownAt: 2,
  });
  const swimResult = await capabilities(swimBody).swim({
    mode: "surface",
    maxActions: 3,
    maxDurationMs: 1000,
  });
  assert.equal(swimResult.status, "partial");
  assert.match(swimResult.stopReason ?? "", /^not_surfaced:/);

  const digBody = flat({
    blockAt: (x, y, z) =>
      y === 64 && x >= 1 && x <= 2 && z === 0 ? "dirt" : y <= 63 ? "stone" : "air",
    positionUnknownAt: 2,
  });
  const digResult = await capabilities(digBody).excavate({
    direction: "E",
    mode: "tunnel",
    length: 2,
    authorization: { edit: true },
  });
  assert.equal(digResult.status, "unknown");
  assert.equal(digResult.stopReason, "position_unreadable");
});

test("excavate maps cancelled and rejected receipts and torch validation", async () => {
  const blockMap = (x: number, y: number, z: number) =>
    y === 64 && x === 1 && z === 0 ? "dirt" : y <= 63 ? "stone" : "air";
  const cancelled = await capabilities(flat({ blockAt: blockMap, mine: () => "cancelled" })).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(cancelled.status, "cancelled");

  const rejected = await capabilities(flat({ blockAt: blockMap, mine: () => "rejected" })).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(rejected.status, "rejected");

  const body = flat({
    slots: [{ slot: 36, name: "torch", count: 1 }],
    blockAt: (x, y) => (x === 1 && y === 64 ? "stone" : y <= 63 ? "stone" : "air"),
  });
  const badPosition = await capabilities(body).placeTorch({
    position: { x: 1.5, y: 64, z: 0 },
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(badPosition.status, "rejected");
  const badFace = await capabilities(body).placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 1, y: 64, z: 0 },
    face: "diagonal" as never,
    authorization: { edit: true },
  });
  assert.equal(badFace.status, "rejected");
});

test("toolRequirement keeps an unclassified block unknown instead of claiming no tool", () => {
  const body = flat({
    blockAt: (_x, y) => (y === 64 ? "bedrock" : y <= 63 ? "stone" : "air"),
  });
  const result = capabilities(body).toolRequirement({ position: { x: 2, y: 64, z: 0 } });
  assert.equal(result.required, null);
  assert.equal(result.satisfied, null);

  const metal = flat({
    heldItem: { name: "stone_pickaxe", count: 1 },
    blockAt: (_x, y) => (y === 64 ? "copper_block" : y <= 63 ? "stone" : "air"),
  });
  const metalResult = capabilities(metal).toolRequirement({ position: { x: 2, y: 64, z: 0 } });
  assert.equal(metalResult.required?.toolClass, "pickaxe");
  assert.equal(metalResult.satisfied, true);

  const ironBlockWeak = flat({
    heldItem: { name: "wooden_pickaxe", count: 1 },
    blockAt: (_x, y) => (y === 64 ? "iron_block" : y <= 63 ? "stone" : "air"),
  });
  const ironWeak = capabilities(ironBlockWeak).toolRequirement({
    position: { x: 2, y: 64, z: 0 },
  });
  assert.equal(ironWeak.required?.minimumTier, "stone");
  assert.equal(ironWeak.satisfied, false);
  const goldBlock = flat({
    heldItem: { name: "stone_pickaxe", count: 1 },
    blockAt: (_x, y) => (y === 64 ? "gold_block" : y <= 63 ? "stone" : "air"),
  });
  const gold = capabilities(goldBlock).toolRequirement({ position: { x: 2, y: 64, z: 0 } });
  assert.equal(gold.required?.minimumTier, "iron");
  assert.equal(gold.satisfied, false);

  const sapling = flat({
    blockAt: (_x, y) => (y === 64 ? "oak_sapling" : y <= 63 ? "stone" : "air"),
  });
  const saplingResult = capabilities(sapling).toolRequirement({
    position: { x: 2, y: 64, z: 0 },
  });
  assert.equal(saplingResult.required, null);
  assert.equal(saplingResult.satisfied, null);
});

test("glide covers an unreadable torso, cancelled/failed rockets and an in-flight abort", async () => {
  const unequipped = await capabilities(
    flat({ torsoUnknown: true, slots: [{ slot: 6, name: "elytra", count: 1 }] })
  ).glide({
    target: { x: 1, y: 64, z: 0 },
  });
  assert.equal(unequipped.status, "blocked");
  assert.equal(unequipped.stopReason, "elytra_state_unknown");

  const torso = { slot: 6, name: "elytra", count: 1 };
  const rockets = { slot: 36, name: "firework_rocket", count: 3 };
  const unconfirmed = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [torso, rockets],
    press: () => {
      // stay airborne
    },
    useConsumes: false,
  });
  const unconfirmedResult = await capabilities(unconfirmed).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    rockets: { allow: true, max: 2 },
    maxDurationMs: 1000,
  });
  assert.equal(unconfirmedResult.rocketsUsed, 0);
  assert.match(unconfirmedResult.diagnostics.join(" "), /not confirmed as a consumption/);

  let calls = 0;
  const cancelledMidFlight = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [torso, rockets],
    press: () => {
      // stay airborne
    },
    use: () => {
      calls += 1;
      return calls === 1 ? "completed" : "cancelled";
    },
  });
  const cancelledResult = await capabilities(cancelledMidFlight).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    rockets: { allow: true, max: 2 },
    maxDurationMs: 2000,
  });
  assert.equal(cancelledResult.status, "cancelled");

  const abortedBody = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [torso],
    press: () => {
      // stay airborne
    },
  });
  const abort = new AbortController();
  const pending = capabilities(abortedBody).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    maxDurationMs: 3000,
    signal: abort.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  abort.abort();
  assert.equal((await pending).status, "cancelled");
});

test("pickup and fishing cover unverifiable pickups, rejected holds and unknown aims", async () => {
  const drop = {
    id: 11,
    name: "item",
    type: "object",
    position: { x: 2.5, y: 64, z: 0.5 },
    item: { name: "diamond", count: 1 },
  };
  const unverified = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [drop],
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    inventoryUnknownAt: 2,
  });
  const unverifiedResult = await capabilities(
    unverified,
    stubNavigation(unverified, {
      moveTo: { x: 2.5, y: 64, z: 0.5 },
      after: () => unverified.removeEntity(11),
    })
  ).pickup({ entityId: 11, delegationId: "pickup-unverified", confirmMs: 1000 });
  assert.equal(unverifiedResult.status, "unknown");
  assert.equal(unverifiedResult.stopReason, "pickup_unverified");

  const rejectedHold = await capabilities(
    flat({ slots: [{ slot: 36, name: "shield", count: 1 }], holdOutcome: "rejected" })
  ).holdItem({ item: "shield", durationMs: 100 });
  assert.equal(rejectedHold.status, "rejected");

  const rod = { slot: 36, name: "fishing_rod", count: 1 };
  const unknownAim = await capabilities(
    flat({
      slots: [rod],
      blockAt: (x, y) => (x === 2 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
      lookOutcome: "unknown",
    })
  ).fishOnce({ aim: { x: 2, y: 62, z: 0 }, maxWaitMs: 1000 });
  assert.equal(unknownAim.status, "unknown");

  const rejectedCast = await capabilities(
    flat({
      slots: [rod],
      blockAt: (x, y) => (x === 2 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
      holdOutcome: "rejected",
    })
  ).fishOnce({ aim: { x: 2, y: 62, z: 0 }, maxWaitMs: 1000 });
  assert.equal(rejectedCast.status, "rejected");
});

test("observation helpers map malformed JSON shapes to unknown", () => {
  const make = (key: string, raw: unknown, schemaId = "minecraft.entity_ref.v1") =>
    ({
      key,
      subject: { kind: "self" },
      property: { namespace: "minecraft", name: key },
      status: "observed",
      origin: "local_sensor",
      observedAt: 1,
      method: "fixture",
      evidenceRef: key,
      value: { type: "json", schemaId, value: raw },
    }) as unknown as MinecraftObservationSnapshot["observations"][number];
  const snapshot = {
    captureId: "c",
    snapshotSeq: 1,
    capturedAt: 1,
    sourceId: "fixture",
    sourceEpoch: 1,
    environmentRevision: "env",
    worldIdentity: "ludens:world",
    dimension: "overworld",
    onlineState: "online",
    scope: { radius: 1, maxEntities: 1, maxInventorySlots: 46, observations: 0, truncated: false, domains: [] },
    completeness: "partial",
    observations: [
      make("self.vehicle", "not-an-object"),
      make("self.vehicle.raw", { entityId: 5 }),
      make("self.held_item", "not-an-object", "minecraft.inventory_slot.v1"),
      make("self.held_item", { name: 1 }, "minecraft.inventory_slot.v1"),
      make("inventory.slot.5", "not-an-object", "minecraft.inventory_slot.v1"),
      make("inventory.slot.4", { count: 1 }, "minecraft.inventory_slot.v1"),
      make("inventory.slot.6", { count: 1 }, "minecraft.inventory_slot.v1"),
      make("inventory.slot.7", null, "minecraft.inventory_slot.v1"),
      Object.freeze({
        key: "inventory.empty_slots",
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: "inventory.empty_slots" },
        status: "observed",
        origin: "reported",
        observedAt: 1,
        method: "fixture",
        evidenceRef: "inventory.empty_slots",
        value: { type: "number", value: 40 },
      }),
      Object.freeze({
        key: "self.yaw",
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: "self.yaw" },
        status: "observed",
        origin: "local_sensor",
        observedAt: 1,
        method: "fixture",
        evidenceRef: "self.yaw",
        value: { type: "number", value: 1 },
      }),
      Object.freeze({
        key: "entity.2.position",
        subject: { kind: "entity", entityId: "2" },
        property: { namespace: "minecraft", name: "entity.position" },
        status: "observed",
        origin: "local_sensor",
        observedAt: 1,
        method: "fixture",
        evidenceRef: "entity.2.position",
        value: { type: "json", schemaId: "minecraft.vec3.v1", value: { x: 0, y: 0, z: 0 } },
      }),
      Object.freeze({
        key: "entity.10.position",
        subject: { kind: "entity", entityId: "10" },
        property: { namespace: "minecraft", name: "entity.position" },
        status: "observed",
        origin: "local_sensor",
        observedAt: 1,
        method: "fixture",
        evidenceRef: "entity.10.position",
        value: { type: "json", schemaId: "minecraft.vec3.v1", value: { x: 0, y: 0, z: 0 } },
      }),
    ],
  } as unknown as MinecraftObservationSnapshot;
  assert.deepEqual(vehicleOf(snapshot), { known: false, riding: null, vehicle: null });
  assert.equal(
    vehicleOf({
      ...snapshot,
      observations: [make("self.vehicle", { entityId: 5 })],
    }).known,
    false
  );
  assert.deepEqual(heldItemOf(snapshot), { known: false, item: null });
  assert.deepEqual(
    heldItemOf({ ...snapshot, observations: [make("self.held_item", null, "minecraft.inventory_slot.v1")] }),
    { known: true, item: null }
  );
  assert.equal(
    jsonValue({ ...snapshot, observations: [make("inventory.slot.8", null, "minecraft.inventory_slot.v1")] }, "inventory.slot.8"),
    null
  );
  assert.equal(
    heldItemOf({ ...snapshot, observations: [make("self.held_item", "x", "minecraft.inventory_slot.v1")] }).known,
    false
  );
  assert.deepEqual(inventorySlotOf(snapshot, 5), { known: false, item: null });
  assert.deepEqual(inventorySlotOf(snapshot, 4), { known: false, item: null });
  assert.deepEqual(inventorySlotOf(snapshot, 6), { known: false, item: null });
  assert.deepEqual(inventorySlotOf(snapshot, 7), { known: false, item: null });
  assert.equal(inventoryCounts(snapshot)?.size, 0);
  assert.equal(
    inventoryCounts({
      ...snapshot,
      observations: [
        Object.freeze({
          key: "inventory.empty_slots",
          subject: { kind: "self" },
          property: { namespace: "minecraft", name: "inventory.empty_slots" },
          status: "observed",
          origin: "reported",
          observedAt: 1,
          method: "fixture",
          evidenceRef: "inventory.empty_slots",
          value: { type: "number", value: 40 },
        }),
        make("inventory.slot.9", { name: "dirt", count: 1 }, "minecraft.entity_ref.v1"),
        make("inventory.slot.10", "bad", "minecraft.inventory_slot.v1"),
      ],
    } as unknown as MinecraftObservationSnapshot)?.size,
    0
  );
  assert.deepEqual(inventorySlotOf(snapshot, 8), { known: true, item: null });
  // Equal distances sort by numeric entity id; both remain present.
  assert.deepEqual(
    entityViews(snapshot).map((entry) => entry.entityId),
    ["2", "10"]
  );
});


test("approach maps non-empty navigation action evidence", async () => {
  const body = flat();
  const base = stubNavigation(body);
  const navigation = {
    requests: [] as Parameters<typeof base.travelTo>[0][],
    async travelTo(request: Parameters<typeof base.travelTo>[0]) {
      const result = await base.travelTo(request);
      const action = await body.actions.look({ yaw: 0, pitch: 0 });
      return { ...result, actions: [action] };
    },
  };
  const result = await capabilities(body, navigation).approach({
    delegationId: "actions",
    target: { kind: "cell", position: { x: 1, y: 64, z: 0 } },
  });
  assert.equal(result.status, "completed");
  assert.equal(result.actions.length, 1);
  assert.equal(result.actions[0]?.actionType, "look");
});

test("portal and vehicle start from an unreadable body and keep unknown states", async () => {
  const portalUnreadable = await capabilities(portalBody({ positionUnknown: true })).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
  });
  assert.equal(portalUnreadable.stopReason, "position_unreadable");

  const portalMidEntry = portalBody({ positionUnknownAt: 2 });
  const midEntry = await capabilities(portalMidEntry).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 1000,
  });
  assert.equal(
    midEntry.stopReason === "portal_entry_not_reached" ||
      midEntry.stopReason === "transition_not_observed",
    true,
    midEntry.stopReason ?? "missing stop reason"
  );

  const waitingBody = portalBody({
    press: (_keys, _duration, state) => {
      state.position = { x: 1.5, y: 64, z: 0.5 };
    },
  });
  const abort = new AbortController();
  const pending = capabilities(waitingBody).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 4000,
    signal: abort.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 300));
  abort.abort();
  assert.equal((await pending).status, "cancelled");

  const mountUnreadable = await capabilities(
    flat({
      positionUnknown: true,
      entities: [{ id: 5, name: "oak_boat", type: "object", position: { x: 1.5, y: 64, z: 0.5 } }],
    })
  ).mountVehicle({ entityId: 5 });
  assert.equal(mountUnreadable.stopReason, "position_unreadable");

  const drifting = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    vehicleUnknownAt: 3,
  });
  const driftResult = await capabilities(drifting).driveVehicle({
    route: [{ x: 40.5, y: 64, z: 0.5 }],
    maxActions: 10,
  });
  assert.equal(driftResult.status, "unknown");
  assert.equal(driftResult.stopReason, "vehicle_state_unknown");

  const positionLost = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    positionUnknownAt: 2,
    pressDelayMs: 10,
  });
  const lostResult = await capabilities(positionLost).driveVehicle({
    route: [{ x: 9.5, y: 64, z: 0.5 }],
    maxActions: 2,
    maxDurationMs: 1000,
  });
  assert.equal(lostResult.status, "partial");
});

test("fishing rejects unreadable inventories and malformed aims", async () => {
  const unreadable = await capabilities(
    flat({
      slots: [{ slot: 36, name: "fishing_rod", count: 1 }],
      inventoryKnown: false,
    })
  ).fishOnce({ maxWaitMs: 1000 });
  assert.equal(unreadable.status, "blocked");
  assert.equal(unreadable.stopReason, "inventory_unreadable");

  const invalidAim = await capabilities(
    flat({ slots: [{ slot: 36, name: "fishing_rod", count: 1 }] })
  ).fishOnce({ aim: { x: 1.5, y: 62, z: 0 }, maxWaitMs: 1000 });
  assert.equal(invalidAim.status, "rejected");
});

test("mount and glide observe a state transition that becomes unreadable or out of scope", async () => {
  const mount = flat({
    entities: [{ id: 5, name: "cow", type: "passive", position: { x: 1.5, y: 64, z: 0.5 } }],
    vehicleUnknownAt: 2,
  });
  const mountResult = await capabilities(mount).mountVehicle({
    entityId: 5,
    timeoutMs: 1000,
  });
  assert.equal(mountResult.status, "unknown");
  assert.equal(mountResult.stopReason, "vehicle_state_unknown");

  const torso = { slot: 6, name: "elytra", count: 1 };
  const scoped = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [torso],
    press: () => {
      // stay airborne
    },
    onCapture: (seq, state) => {
      if (seq === 3) {
        state.dimension = "the_nether";
        state.epoch = 8;
      }
    },
  });
  const scopeResult = await capabilities(scoped).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    maxDurationMs: 3000,
  });
  assert.equal(scopeResult.status, "unknown");
  assert.equal(scopeResult.stopReason, "scope_changed");
});

test("every capability returns a typed result for a null request", async () => {
  const body = flat();
  const service = capabilities(body, stubNavigation(body));
  const calls: readonly [string, () => Promise<{ status: string }>][] = [
    ["approach", () => service.approach(null as never)],
    ["approachVisible", () => service.approachVisible(null as never)],
    ["descend", () => service.descend(null as never)],
    ["swim", () => service.swim(null as never)],
    ["mountVehicle", () => service.mountVehicle(null as never)],
    ["driveVehicle", () => service.driveVehicle(null as never)],
    ["glide", () => service.glide(null as never)],
    ["activatePortal", () => service.activatePortal(null as never)],
    ["traversePortal", () => service.traversePortal(null as never)],
    ["excavate", () => service.excavate(null as never)],
    ["placeBlock", () => service.placeBlock(null as never)],
    ["placeTorch", () => service.placeTorch(null as never)],
    ["holdItem", () => service.holdItem(null as never)],
    ["fishOnce", () => service.fishOnce(null as never)],
    ["pickup", () => service.pickup(null as never)],
  ];
  for (const [name, invoke] of calls) {
    const result = await invoke();
    assert.equal(
      ["completed", "partial", "blocked", "rejected", "cancelled", "unknown", "unavailable"].includes(
        result.status
      ),
      true,
      `${name} returned ${result.status}`
    );
  }
  const tool = service.toolRequirement(null as never);
  assert.equal(tool.status, "rejected");
  assert.equal(service.readDropFacts(null as never).drops.length, 0);
});

test("the block reader reports a non-Error throw without inventing a state", () => {
  const fact = readMinecraftBlocks({
    onlineState: "online",
    capturedAt: 1,
    sourceEpoch: 1,
    environmentRevision: "env",
    worldIdentity: "ludens:world",
    dimension: "overworld",
    positions: [{ x: 0, y: 64, z: 0 }],
    bot: {
      blockAt() {
        throw "boom";
      },
    },
  }).facts[0];
  assert.equal(fact?.status, "unknown");
  assert.equal(fact?.diagnostic, "boom");

  const unprintable = readMinecraftBlocks({
    onlineState: "online",
    capturedAt: 1,
    sourceEpoch: 1,
    environmentRevision: "env",
    worldIdentity: "ludens:world",
    dimension: "overworld",
    positions: [{ x: 0, y: 64, z: 0 }],
    bot: {
      blockAt() {
        throw {
          toString() {
            throw new Error("no string");
          },
        };
      },
    },
  }).facts[0];
  assert.equal(unprintable?.status, "unknown");
  assert.equal(unprintable?.diagnostic, "unknown error");
});

test("observation helpers keep absent samples unknown", () => {
  const snapshot = {
    captureId: "c",
    snapshotSeq: 1,
    capturedAt: 1,
    sourceId: "fixture",
    sourceEpoch: 1,
    environmentRevision: "env",
    worldIdentity: "ludens:world",
    dimension: "overworld",
    onlineState: "online",
    scope: {
      radius: 1,
      maxEntities: 1,
      maxInventorySlots: 46,
      observations: 0,
      truncated: false,
      domains: [],
    },
    completeness: "partial",
    observations: Object.freeze([
      Object.freeze({
        key: "self.vehicle",
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: "self.vehicle" },
        status: "unknown",
        origin: "local_sensor",
        observedAt: 1,
        method: "fixture",
        evidenceRef: "self.vehicle",
      }),
      Object.freeze({
        key: "inventory.slot.6",
        subject: { kind: "self" },
        property: { namespace: "minecraft", name: "inventory.slot.6" },
        status: "unknown",
        origin: "reported",
        observedAt: 1,
        method: "fixture",
        evidenceRef: "inventory.slot.6",
      }),
    ]),
  } as unknown as MinecraftObservationSnapshot;
  assert.equal(booleanValue(snapshot, "self.on_ground"), null);
  assert.equal(numberValue(snapshot, "self.oxygen"), null);
  assert.equal(stringValue(snapshot, "environment.dimension"), null);
  assert.equal(jsonValue(snapshot, "self.position"), null);
  assert.deepEqual(vehicleOf(snapshot), { known: false, riding: null, vehicle: null });
  assert.deepEqual(heldItemOf(snapshot), { known: false, item: null });
  assert.equal(inventoryCounts(snapshot), null);
  assert.deepEqual(inventorySlotOf(snapshot, 6), { known: false, item: null });
  assert.deepEqual(inventorySlotOf(snapshot, 7), { known: false, item: null });
  assert.deepEqual(
    jsonValue(
      {
        ...snapshot,
        observations: [
          Object.freeze({
            key: "self.position",
            subject: { kind: "self" },
            property: { namespace: "minecraft", name: "self.position" },
            status: "observed",
            origin: "local_sensor",
            observedAt: 1,
            method: "fixture",
            evidenceRef: "self.position",
            value: { type: "json", schemaId: "minecraft.vec3.v1", value: { x: 1, y: 2, z: 3 } },
          }),
        ],
      } as unknown as MinecraftObservationSnapshot,
      "self.position",
      "minecraft.vec3.v1"
    ),
    { x: 1, y: 2, z: 3 }
  );
});
