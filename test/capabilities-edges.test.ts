import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import type { MinecraftCapabilityDependencies } from "../src/capabilities/index.ts";
import { readMinecraftBlocks } from "../src/perception/blocks.ts";
import {
  block,
  createActionAdapter,
  createActionTransport,
  startActionAdapter,
} from "./fixtures/action-owner.ts";
import {
  createCapabilityBody,
  stubNavigation,
  type CapabilityBody,
  type CapabilityBodyOptions,
} from "./fixtures/capability-body.ts";

function capabilities(
  body: CapabilityBody,
  navigation?: ReturnType<typeof stubNavigation>,
  now?: () => number
) {
  return createMinecraftCapabilities({
    body,
    ...(navigation === undefined ? {} : { navigation }),
    ...(now === undefined ? {} : { now }),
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

test("the capability factory rejects a body without the required seams", () => {
  assert.throws(() => createMinecraftCapabilities(null as never), TypeError);
  assert.throws(
    () =>
      createMinecraftCapabilities({
        body: {} as never,
      } satisfies MinecraftCapabilityDependencies),
    TypeError
  );
  const body = flat();
  assert.throws(
    () => createMinecraftCapabilities({ body, worldGeneration: " " }),
    TypeError
  );
  assert.throws(
    () => createMinecraftCapabilities({ body, spatial: {} as never }),
    TypeError
  );
});

test("approach validates every request field before navigation is called", async () => {
  const body = flat();
  const navigation = stubNavigation(body);
  const service = capabilities(body, navigation);
  const cases = [
    { delegationId: "", target: { kind: "cell", position: { x: 1, y: 64, z: 0 } } },
    { delegationId: "x", target: { kind: "bad", position: { x: 1, y: 64, z: 0 } } },
    { delegationId: "x", target: { kind: "cell", position: { x: 1, y: Number.NaN, z: 0 } } },
    {
      delegationId: "x",
      target: { kind: "cell", position: { x: 1, y: 64, z: 0 } },
      arrival: { kind: "near", radius: 0 },
    },
    {
      delegationId: "x",
      target: { kind: "cell", position: { x: 1, y: 64, z: 0 } },
      arrival: { kind: "near", radius: 2, metric: "diagonal" },
    },
    { delegationId: "x", target: { kind: "entity", entityId: 1.5 } },
  ] as const;
  for (const request of cases) {
    const result = await service.approach(request as never);
    assert.equal(result.status, "rejected", JSON.stringify(request));
    assert.equal(result.stopReason, "invalid_input");
  }
  assert.equal(navigation.requests.length, 0);
});

test("approach maps every navigation terminal status without claiming success", async () => {
  const cases: readonly [NonNullable<Parameters<typeof stubNavigation>[1]>["status"], string][] = [
    ["PARTIAL", "partial"],
    ["TIMEOUT", "partial"],
    ["BUDGET_EXHAUSTED", "partial"],
    ["BLOCKED", "blocked"],
    ["NO_PATH", "blocked"],
    ["INSUFFICIENT_EVIDENCE", "blocked"],
    ["CANCELLED", "cancelled"],
    ["BUSY", "rejected"],
    ["UNAVAILABLE", "unavailable"],
    ["FAILED", "unknown"],
  ];
  for (const [navigationStatus, expected] of cases) {
    const body = flat();
    const result = await capabilities(
      body,
      stubNavigation(body, { status: navigationStatus })
    ).approach({
      delegationId: `map-${navigationStatus}`,
      target: { kind: "cell", position: { x: 2, y: 64, z: 0 } },
    });
    assert.equal(result.status, expected, navigationStatus);
  }
});

test("approach reports a navigation exception and a mid-call scope change", async () => {
  const body = flat();
  const throwing = {
    async travelTo(): Promise<never> {
      throw new Error("navigation exploded");
    },
  };
  const exception = await createMinecraftCapabilities({ body, navigation: throwing }).approach({
    delegationId: "throw",
    target: { kind: "cell", position: { x: 1, y: 64, z: 0 } },
  });
  assert.equal(exception.status, "unknown");
  assert.equal(exception.stopReason, "navigation_error");

  const changed = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [{ id: 3, name: "cow", type: "passive", position: { x: 2.5, y: 64, z: 0.5 } }],
  });
  const navigation = stubNavigation(changed, {
    moveTo: { x: 2.5, y: 64, z: 0.5 },
    after: () => changed.setDimension("the_nether", 9),
  });
  const scope = await capabilities(changed, navigation).approach({
    delegationId: "scope",
    target: { kind: "entity", entityId: 3 },
  });
  assert.equal(scope.status, "partial");
  assert.equal(scope.stopReason, "scope_changed");
});

test("approach rejects an entity whose observed identity differs from the request", async () => {
  const body = flat({
    entities: [{ id: 3, name: "cow", type: "passive", position: { x: 2.5, y: 64, z: 0.5 } }],
  });
  const result = await capabilities(body, stubNavigation(body)).approach({
    delegationId: "identity",
    target: { kind: "entity", entityId: 3, expectedName: "zombie" },
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.stopReason, "target_identity_mismatch");
});

test("descend and swim reject malformed bounds without dispatching", async () => {
  const service = capabilities(flat());
  const descendCases = [
    { target: { x: 1, y: 64, z: 0 }, maxDrop: 0 },
    { target: { x: 1, y: 64, z: 0 }, maxDrop: 17 },
    { target: { x: 1, y: 64, z: 0 }, maxDrop: 2, maxDurationMs: 0 },
    { target: { x: 1.5, y: 64, z: 0 }, maxDrop: 2 },
    { target: { x: 1, y: 66, z: 0 }, maxDrop: 2 },
  ] as const;
  for (const request of descendCases) {
    const result = await service.descend(request as never);
    assert.equal(result.status, "rejected", JSON.stringify(request));
  }
  const swimCases = [
    { mode: "dive" },
    { mode: "surface", target: { x: 1, y: 62, z: 0 } },
    { mode: "water_point" },
    { mode: "water_point", target: { x: NaN, y: 62, z: 0 } },
    { mode: "surface", maxActions: 0 },
    { mode: "surface", maxDurationMs: 10 },
  ] as const;
  for (const request of swimCases) {
    const result = await service.swim(request as never);
    assert.equal(result.status, "rejected", JSON.stringify(request));
  }
});

test("swim stops at its action budget and completes on a measured dry stance", async () => {
  const budget = flat({
    blockAt: (x, y) => (y === 62 && x === 9 ? "water" : y <= 61 ? "stone" : "air"),
  });
  const limited = await capabilities(budget).swim({
    mode: "water_point",
    target: { x: 9.5, y: 62, z: 0.5 },
    maxActions: 1,
    maxDurationMs: 2000,
  });
  assert.equal(limited.status, "partial");
  assert.match(limited.stopReason ?? "", /action_budget/);

  const shore = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    press: (_keys, _duration, state) => {
      state.position = { x: 2.5, y: 64, z: 0.5 };
      state.onGround = true;
      state.inWater = false;
    },
  });
  const dry = await capabilities(shore).swim({
    mode: "dry_shore",
    target: { x: 2.5, y: 64, z: 0.5 },
    maxActions: 6,
    maxDurationMs: 4000,
  });
  assert.equal(dry.status, "completed", dry.summary);
  assert.equal(dry.dryFooting, true);
  assert.equal(dry.enteredWater, false);
});

test("vehicle and flight reject malformed bounds and report unknown views", async () => {
  const body = flat();
  const service = capabilities(body);
  for (const request of [
    { entityId: 1.5 },
    { entityId: 1, maxDistance: 0 },
    { entityId: 1, maxDistance: 7 },
    { entityId: 1, timeoutMs: 10 },
  ] as const) {
    const result = await service.mountVehicle(request as never);
    assert.equal(result.status, "rejected", JSON.stringify(request));
  }
  for (const request of [
    { route: [] },
    { route: Array.from({ length: 33 }, (_, index) => ({ x: index, y: 64, z: 0 })) },
    { route: [{ x: 1, y: 64, z: 0 }], arrivalRadius: 0 },
    { route: [{ x: 1, y: 64, z: 0 }], maxActions: 0 },
    { route: [{ x: Number.NaN, y: 64, z: 0 }] },
  ] as const) {
    const result = await service.driveVehicle(request as never);
    assert.equal(result.status, "rejected", JSON.stringify(request));
  }
  const unknownView = await capabilities(flat({ vehicleUnknown: true })).mountVehicle({
    entityId: 1,
  });
  assert.equal(unknownView.status, "unknown");
  assert.equal(unknownView.stopReason, "vehicle_state_unknown");
});

test("mountVehicle maps interact failure, cancellation and an unconfirmed mount", async () => {
  const boat = { id: 5, name: "oak_boat", type: "object", position: { x: 1.5, y: 64, z: 0.5 } };
  const blocked = await capabilities(
    flat({ entities: [boat], interact: () => "blocked" })
  ).mountVehicle({ entityId: 5 });
  assert.equal(blocked.status, "blocked");

  const unknown = await capabilities(
    flat({ entities: [boat], interact: () => "unknown" })
  ).mountVehicle({ entityId: 5 });
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.stopReason, "mount_unknown");

  const cancelled = await capabilities(
    flat({ entities: [boat], interact: () => "cancelled" })
  ).mountVehicle({ entityId: 5 });
  assert.equal(cancelled.status, "cancelled");

  const unconfirmed = await capabilities(
    flat({
      entities: [{ ...boat, name: "cow" }],
      interact: () => "completed",
    })
  ).mountVehicle({ entityId: 5, timeoutMs: 500 });
  assert.equal(unconfirmed.status, "partial");
  assert.equal(unconfirmed.stopReason, "mount_not_confirmed");
});

test("glide validates rockets, blocks missing stock and stays unknown while airborne", async () => {
  const torso = { slot: 6, name: "elytra", count: 1 };
  for (const request of [
    { target: { x: NaN, y: 64, z: 0 } },
    { target: { x: 1, y: 64, z: 0 }, arrivalRadius: 0 },
    { target: { x: 1, y: 64, z: 0 }, rockets: { allow: "yes", max: 1 } },
    { target: { x: 1, y: 64, z: 0 }, rockets: { allow: true, max: 65 } },
    { target: { x: 1, y: 64, z: 0 }, maxDurationMs: 10 },
  ] as const) {
    const result = await capabilities(flat({ slots: [torso] })).glide(request as never);
    assert.equal(result.status, "rejected", JSON.stringify(request));
  }
  const noRockets = await capabilities(flat({ slots: [torso] })).glide({
    target: { x: 1, y: 64, z: 0 },
    rockets: { allow: true, max: 2 },
  });
  assert.equal(noRockets.status, "blocked");
  assert.equal(noRockets.stopReason, "no_rockets");

  const unreadable = await capabilities(
    flat({ slots: [torso], inventoryKnown: false })
  ).glide({ target: { x: 1, y: 64, z: 0 }, rockets: { allow: true, max: 2 } });
  assert.equal(unreadable.status, "blocked");
  assert.equal(unreadable.stopReason, "inventory_unreadable");

  const airborne = createCapabilityBody({
    position: { x: 0.5, y: 90, z: 0.5 },
    onGround: false,
    elytraFlying: true,
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
    slots: [torso],
    press: () => {
      // stay airborne
    },
  });
  const timeout = await capabilities(airborne).glide({
    target: { x: 40.5, y: 90, z: 0.5 },
    maxDurationMs: 1000,
  });
  assert.equal(timeout.status, "unknown");
  assert.equal(timeout.stopReason, "still_airborne");
  assert.equal(timeout.landed, false);

  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await capabilities(flat({ slots: [torso] })).glide({
    target: { x: 1, y: 64, z: 0 },
    signal: aborted.signal,
  });
  assert.equal(cancelled.status, "cancelled");
});

test("portal and editing validation rejects malformed requests before any action", async () => {
  const service = capabilities(flat());
  const portalCases = [
    { entrance: { x: 0.5, y: 64, z: 0 }, expectedBlock: "nether_portal" },
    { entrance: { x: 1, y: 64, z: 0 }, expectedBlock: "wooden_door" },
    { entrance: { x: 1, y: 64, z: 0 }, expectedBlock: "nether_portal", maxWaitMs: 10 },
  ] as const;
  for (const request of portalCases) {
    const result = await service.traversePortal(request as never);
    assert.equal(result.status, "rejected", JSON.stringify(request));
  }
  for (const request of [
    { direction: "X", mode: "tunnel", length: 1, authorization: { edit: true } },
    { direction: "E", mode: "cave", length: 1, authorization: { edit: true } },
    { direction: "E", mode: "tunnel", length: 0, authorization: { edit: true } },
    { direction: "E", mode: "tunnel", length: 1, authorization: { edit: true, maxActions: 0 } },
  ] as const) {
    const result = await service.excavate(request as never);
    assert.equal(result.status, "rejected", JSON.stringify(request));
  }
  for (const request of [
    {
      position: { x: 1, y: 64, z: 0 },
      item: "",
      support: { x: 0, y: 64, z: 0 },
      face: "up",
      authorization: { edit: true },
    },
    {
      position: { x: 1, y: 64, z: 0 },
      item: "cobblestone",
      support: { x: 0, y: 64, z: 0 },
      face: "up",
      authorization: { edit: true, maxActions: 0 },
    },
    {
      position: { x: 1, y: 64, z: 0 },
      item: "cobblestone",
      support: { x: 0, y: 64, z: 0 },
      face: "sideways",
      authorization: { edit: true },
    },
  ] as const) {
    const result = await service.placeBlock(request as never);
    assert.equal(result.status, "rejected", JSON.stringify(request));
  }
  const badTool = service.toolRequirement({ position: { x: 1.5, y: 64, z: 0 } });
  assert.equal(badTool.status, "rejected");
});

test("excavate stops on gravity, headroom, unobserved cells and unknown effects", async () => {
  const gravity = flat({
    blockAt: (x, y, z) => (y === 64 && x === 1 && z === 0 ? "sand" : y <= 63 ? "stone" : "air"),
  });
  const gravityResult = await capabilities(gravity).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(gravityResult.stopReason, "gravity_block");
  assert.equal(gravity.calls.length, 0);

  const tunnelColumn = flat({
    heldItem: { name: "stone_pickaxe", count: 1 },
    blockAt: (x, y, z) =>
      y === 64 && x === 1 && z === 0
        ? "dirt"
        : y === 65 && x === 1 && z === 0
          ? "stone"
          : y <= 63
            ? "stone"
            : "air",
  });
  const tunnelResult = await capabilities(tunnelColumn).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(tunnelResult.status, "completed");
  assert.deepEqual(tunnelResult.cells, [
    { x: 1, y: 65, z: 0 },
    { x: 1, y: 64, z: 0 },
  ]);

  const headroom = flat({
    blockAt: (x, y, z) =>
      y === 64 && x === 1 && z === 0
        ? "dirt"
        : y === 65 && x === 1 && z === 0
          ? "stone"
          : y === 66 && x === 1 && z === 0
            ? "gravel"
            : y <= 63
              ? "stone"
              : "air",
  });
  const headroomResult = await capabilities(headroom).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(headroomResult.stopReason, "headroom_blocked");

  const unobserved = flat({
    blockAt: (x, y, z) => (x === 1 && y === 64 && z === 0 ? null : y <= 63 ? "stone" : "air"),
  });
  const unobservedResult = await capabilities(unobserved).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(unobservedResult.stopReason, "cell_not_observed");

  const unknown = flat({
    blockAt: (x, y, z) => (y === 64 && x === 1 && z === 0 ? "dirt" : y <= 63 ? "stone" : "air"),
    mine: () => "unknown",
  });
  const unknownResult = await capabilities(unknown).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(unknownResult.status, "unknown");

  const cancelled = flat({
    blockAt: (x, y, z) => (y === 64 && x === 1 && z === 0 ? "dirt" : y <= 63 ? "stone" : "air"),
  });
  const controller = new AbortController();
  controller.abort();
  const cancelledResult = await capabilities(cancelled).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
    signal: controller.signal,
  });
  assert.equal(cancelledResult.status, "cancelled");
  assert.equal(cancelled.calls.length, 0);
});

test("placeBlock separates unobserved, occupied, liquid and overlapping targets", async () => {
  const cases: readonly [
    CapabilityBodyOptions,
    { readonly x: number; readonly y: number; readonly z: number },
    string
  ][] = [
    [
      { blockAt: (x, y) => (x === 2 && y === 64 ? null : y <= 63 ? "stone" : "air") },
      { x: 2, y: 64, z: 0 },
      "cell_not_observed",
    ],
    [
      { blockAt: (x, y) => (x === 2 && y === 64 ? "stone" : y <= 63 ? "stone" : "air") },
      { x: 2, y: 64, z: 0 },
      "target_occupied",
    ],
    [
      { blockAt: (x, y) => (x === 2 && y === 64 ? "water" : y <= 63 ? "stone" : "air") },
      { x: 2, y: 64, z: 0 },
      "target_liquid",
    ],
    [
      {
        blockAt: (x, y, z) =>
          y === 64 && x === 1 && z === 0 ? "stone" : y <= 63 ? "stone" : "air",
      },
      { x: 0, y: 64, z: 0 },
      "target_overlaps_body",
    ],
    [
      {
        inventoryKnown: false,
        blockAt: (x, y, z) =>
          y === 64 && x === 1 && z === 0 ? "stone" : y <= 63 ? "stone" : "air",
      },
      { x: 2, y: 64, z: 0 },
      "inventory_unreadable",
    ],
  ];
  for (const [options, position, stopReason] of cases) {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      slots: [{ slot: 36, name: "cobblestone", count: 2 }],
      ...options,
    });
    const result = await capabilities(body).placeBlock({
      position,
      item: "cobblestone",
      support: { x: 1, y: 64, z: 0 },
      face: "west",
      authorization: { edit: true },
    });
    assert.equal(result.status, "blocked", stopReason);
    assert.equal(result.stopReason, stopReason);
  }

  const unknown = flat({
    slots: [{ slot: 36, name: "cobblestone", count: 2 }],
    blockAt: (x, y) => (x === 1 && y === 64 ? "stone" : y <= 63 ? "stone" : "air"),
    place: () => "unknown",
  });
  const unknownResult = await capabilities(unknown).placeBlock({
    position: { x: 2, y: 64, z: 0 },
    item: "cobblestone",
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(unknownResult.status, "unknown");

  const partial = flat({
    slots: [{ slot: 36, name: "cobblestone", count: 2 }],
    blockAt: (x, y) => (x === 1 && y === 64 ? "stone" : y <= 63 ? "stone" : "air"),
    place: () => "partial",
  });
  const partialResult = await capabilities(partial).placeBlock({
    position: { x: 2, y: 64, z: 0 },
    item: "cobblestone",
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(partialResult.status, "partial");

  const controller = new AbortController();
  controller.abort();
  const cancelled = await capabilities(
    flat({
      slots: [{ slot: 36, name: "cobblestone", count: 2 }],
      blockAt: (x, y, z) =>
        y === 64 && x === 1 && z === 0 ? "stone" : y <= 63 ? "stone" : "air",
    })
  ).placeBlock({
    position: { x: 2, y: 64, z: 0 },
    item: "cobblestone",
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
    signal: controller.signal,
  });
  assert.equal(cancelled.status, "cancelled");
});

test("placeTorch places, reads back and reports consumption on the success path", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    slots: [{ slot: 36, name: "torch", count: 2 }],
    blockAt: (x, y, z) =>
      y === 64 && x === 1 && z === 0 ? "stone" : y <= 63 ? "stone" : "air",
  });
  const result = await capabilities(body).placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.placed, true);
  assert.equal(result.consumed, 1);
  assert.equal(result.alreadySatisfied, false);
});

test("toolRequirement covers the declared tool classes and unloaded targets", () => {
  const cases: readonly [string, string, string][] = [
    ["dirt", "shovel", "none"],
    ["oak_log", "axe", "none"],
    ["minecraft:stripped_acacia_log", "axe", "none"],
    ["stripped_bamboo_block", "axe", "none"],
    ["mangrove_roots", "axe", "none"],
    ["ladder", "axe", "none"],
    ["carved_pumpkin", "axe", "none"],
    ["jack_o_lantern", "axe", "none"],
    ["campfire", "axe", "none"],
    ["soul_campfire", "axe", "none"],
    ["oak_leaves", "shears", "none"],
    ["sculk", "hoe", "none"],
    ["hay_block", "hoe", "none"],
    ["nether_brick_fence", "pickaxe", "wooden"],
    ["stone_brick_stairs", "pickaxe", "wooden"],
    ["cobblestone_wall", "pickaxe", "wooden"],
    ["cut_copper_stairs", "pickaxe", "stone"],
    ["waxed_exposed_cut_copper_slab", "pickaxe", "stone"],
    ["oak_stairs", "axe", "none"],
    ["crimson_fence", "axe", "none"],
    ["stone", "pickaxe", "wooden"],
    ["coal_ore", "pickaxe", "wooden"],
    ["iron_ore", "pickaxe", "stone"],
    ["diamond_ore", "pickaxe", "iron"],
    ["obsidian", "pickaxe", "diamond"],
  ];
  for (const [blockName, toolClass, minimumTier] of cases) {
    const body = flat({
      heldItem: { name: `${minimumTier === "none" ? "wooden" : minimumTier}_${toolClass}`, count: 1 },
      blockAt: (_x, y) => (y === 64 ? blockName : y <= 63 ? "stone" : "air"),
    });
    const result = capabilities(body).toolRequirement({ position: { x: 2, y: 64, z: 0 } });
    assert.equal(result.required?.toolClass, toolClass, blockName);
    assert.equal(result.required?.minimumTier, minimumTier, blockName);
  }
  const air = flat({ blockAt: (_x, y) => (y <= 63 ? "stone" : "air") });
  assert.equal(capabilities(air).toolRequirement({ position: { x: 2, y: 64, z: 0 } }).required, null);

  const unloaded = flat({ blockAt: () => null });
  const missing = capabilities(unloaded).toolRequirement({ position: { x: 2, y: 64, z: 0 } });
  assert.equal(missing.status, "blocked");
  assert.equal(missing.block, null);
});

test("holdItem and fishOnce surface cancellation, unknown receipts and unloaded aims", async () => {
  const cancelledHold = await capabilities(
    flat({ slots: [{ slot: 36, name: "shield", count: 1 }], holdOutcome: "cancelled" })
  ).holdItem({ item: "shield", durationMs: 100 });
  assert.equal(cancelledHold.status, "cancelled");

  const unknownHold = await capabilities(
    flat({ slots: [{ slot: 36, name: "shield", count: 1 }], holdOutcome: "unknown" })
  ).holdItem({ item: "shield", durationMs: 100 });
  assert.equal(unknownHold.status, "unknown");

  const invalidHold = await capabilities(flat()).holdItem({ item: "shield", durationMs: 10 });
  assert.equal(invalidHold.status, "rejected");

  const unloadedAim = await capabilities(
    flat({
      slots: [{ slot: 36, name: "fishing_rod", count: 1 }],
      blockAt: (x, y) => (x === 2 && y === 62 ? null : y <= 61 ? "stone" : "air"),
    })
  ).fishOnce({ aim: { x: 2, y: 62, z: 0 }, maxWaitMs: 1000 });
  assert.equal(unloadedAim.status, "blocked");
  assert.equal(unloadedAim.stopReason, "aim_not_observed");

  const lookCancelled = await capabilities(
    flat({
      slots: [{ slot: 36, name: "fishing_rod", count: 1 }],
      blockAt: (x, y) => (x === 2 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
      lookOutcome: "cancelled",
    })
  ).fishOnce({ aim: { x: 2, y: 62, z: 0 }, maxWaitMs: 1000 });
  assert.equal(lookCancelled.status, "cancelled");
  assert.equal(lookCancelled.usePerformed, false);
});

test("pickup reports unavailable navigation, non-arrival and invalid input", async () => {
  const drop = {
    id: 11,
    name: "item",
    type: "object",
    position: { x: 2.5, y: 64, z: 0.5 },
    item: { name: "diamond", count: 1 },
  };
  const body = flat({ entities: [drop] });
  const unavailable = await capabilities(body).pickup({
    entityId: 11,
    delegationId: "pickup-no-nav",
  });
  assert.equal(unavailable.status, "unavailable");

  const blocked = await capabilities(
    body,
    stubNavigation(body, { status: "BLOCKED", stopReason: "no_path" })
  ).pickup({ entityId: 11, delegationId: "pickup-blocked" });
  assert.equal(blocked.status, "blocked");

  const invalid = await capabilities(body, stubNavigation(body)).pickup({
    entityId: 1.5,
    delegationId: "bad",
  });
  assert.equal(invalid.status, "rejected");
  const invalidId = await capabilities(body, stubNavigation(body)).pickup({
    entityId: 11,
    delegationId: "",
  });
  assert.equal(invalidId.status, "rejected");
  const invalidConfirm = await capabilities(body, stubNavigation(body)).pickup({
    entityId: 11,
    delegationId: "bad-confirm",
    confirmMs: 10,
  });
  assert.equal(invalidConfirm.status, "rejected");

  const unreadable = await capabilities(
    flat({ entities: [drop], inventoryKnown: false }),
    stubNavigation(body)
  ).pickup({ entityId: 11, delegationId: "pickup-unreadable" });
  assert.equal(unreadable.status, "blocked");
  assert.equal(unreadable.stopReason, "inventory_unreadable");
});

test("fact helpers validate bounds and filters and preserve unknown vehicle state", () => {
  const body = flat({
    entities: [
      { id: 11, name: "item", type: "object", position: { x: 1.5, y: 64, z: 0.5 }, item: { name: "diamond", count: 1 } },
      { id: 12, name: "item", type: "object", position: { x: 2.5, y: 64, z: 0.5 }, item: { name: "stick", count: 4 } },
    ],
  });
  const service = capabilities(body);
  assert.throws(() => service.readDropFacts({ maxDistance: 0 }), TypeError);
  assert.throws(() => service.readDropFacts({ item: "" }), TypeError);
  assert.equal(service.readDropFacts({ item: "stick" }).drops.length, 1);
  assert.equal(service.readDropFacts({ item: "stick" }).drops[0]?.item, "stick");

  assert.throws(() => service.readSupplyFacts({ needs: [] }), TypeError);
  assert.throws(
    () => service.readSupplyFacts({ needs: [{ item: "", count: 1 }] }),
    TypeError
  );
  assert.throws(
    () => service.readSupplyFacts({ needs: [{ item: "diamond", count: -1 }] }),
    TypeError
  );

  const unknown = capabilities(flat({ vehicleUnknown: true })).readVehicleFacts();
  assert.equal(unknown.status, "unknown");
  assert.equal(unknown.riding, null);
});

function portalBody(overrides: CapabilityBodyOptions = {}): CapabilityBody {
  return createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      y <= 63 ? "stone" : y === 64 && x === 1 && z === 0 ? "nether_portal" : "air",
    ...overrides,
  });
}

test("continuous capabilities observe cancellation between bounded actions", async () => {
  const descending = flat({
    blockAt: (x, y, z) =>
      y <= 61 || (x === 0 && y === 63 && z === 0) ? "stone" : "air",
    press: () => {
      // never lands
    },
  });
  const descendAbort = new AbortController();
  const descendPromise = capabilities(descending).descend({
    target: { x: 2, y: 62, z: 0 },
    maxDrop: 3,
    maxDurationMs: 3000,
    signal: descendAbort.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 250));
  descendAbort.abort();
  const descendResult = await descendPromise;
  assert.equal(descendResult.status, "cancelled");

  const swimming = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    blockAt: (x, y) => (x >= 0 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
    pressDelayMs: 80,
  });
  const swimAbort = new AbortController();
  const swimPromise = capabilities(swimming).swim({
    mode: "water_point",
    target: { x: 20.5, y: 62, z: 0.5 },
    maxActions: 20,
    maxDurationMs: 4000,
    signal: swimAbort.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 180));
  swimAbort.abort();
  const swimResult = await swimPromise;
  assert.equal(swimResult.status, "cancelled");
});

test("swim maps unknown actions, look failure and scope changes", async () => {
  const unknownPress = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    blockAt: (x, y) => (x >= 0 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
    pressOutcome: "unknown",
  });
  const unknownResult = await capabilities(unknownPress).swim({
    mode: "water_point",
    target: { x: 4.5, y: 62, z: 0.5 },
    maxActions: 4,
    maxDurationMs: 2000,
  });
  assert.equal(unknownResult.status, "unknown");
  assert.equal(unknownResult.stopReason, "movement_unknown");

  const cancelledLook = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    blockAt: (x, y) => (x >= 0 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
    lookOutcome: "cancelled",
  });
  const lookResult = await capabilities(cancelledLook).swim({
    mode: "water_point",
    target: { x: 4.5, y: 62, z: 0.5 },
    maxActions: 4,
    maxDurationMs: 2000,
  });
  assert.equal(lookResult.status, "cancelled");

  const scoped = createCapabilityBody({
    position: { x: 0.5, y: 62, z: 0.5 },
    inWater: true,
    blockAt: (x, y) => (x >= 0 && y === 62 ? "water" : y <= 61 ? "stone" : "air"),
    onCapture: (seq, state) => {
      if (seq === 3) {
        state.dimension = "the_nether";
        state.epoch = 8;
      }
    },
  });
  const scopeResult = await capabilities(scoped).swim({
    mode: "water_point",
    target: { x: 20.5, y: 62, z: 0.5 },
    maxActions: 6,
    maxDurationMs: 2000,
  });
  assert.equal(scopeResult.status, "unknown");
  assert.equal(scopeResult.stopReason, "scope_changed");
});

test("driveVehicle observes cancellation, vehicle loss and scope changes", async () => {
  const driving = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    pressDelayMs: 80,
  });
  const abort = new AbortController();
  const pending = capabilities(driving).driveVehicle({
    route: [{ x: 40.5, y: 64, z: 0.5 }],
    maxActions: 40,
    maxDurationMs: 5000,
    signal: abort.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 180));
  abort.abort();
  assert.equal((await pending).status, "cancelled");

  const lost = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    press: (_keys, _duration, state) => {
      state.vehicle = null;
    },
  });
  const lostResult = await capabilities(lost).driveVehicle({
    route: [{ x: 9.5, y: 64, z: 0.5 }],
    maxActions: 10,
  });
  assert.equal(lostResult.status, "blocked");
  assert.equal(lostResult.stopReason, "vehicle_lost");

  const scoped = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    vehicle: { entityId: 5, name: "oak_boat", type: "object" },
    onCapture: (seq, state) => {
      if (seq === 3) {
        state.dimension = "the_nether";
        state.epoch = 8;
      }
    },
  });
  const scopeResult = await capabilities(scoped).driveVehicle({
    route: [{ x: 40.5, y: 64, z: 0.5 }],
    maxActions: 20,
    maxDurationMs: 3000,
  });
  assert.equal(scopeResult.status, "unknown");
  assert.equal(scopeResult.stopReason, "scope_changed");
});

test("glide observes takeoff cancellation/unknown and steering failures", async () => {
  const torso = { slot: 6, name: "elytra", count: 1 };
  const cancelledTakeoff = await capabilities(
    flat({ slots: [torso], pressOutcome: "cancelled" })
  ).glide({ target: { x: 1, y: 64, z: 0 } });
  assert.equal(cancelledTakeoff.status, "cancelled");

  const unknownTakeoff = await capabilities(
    flat({ slots: [torso], pressOutcome: "unknown" })
  ).glide({ target: { x: 1, y: 64, z: 0 } });
  assert.equal(unknownTakeoff.status, "unknown");
  assert.equal(unknownTakeoff.stopReason, "takeoff_unknown");

  for (const outcome of ["cancelled", "unknown"] as const) {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 80, z: 0.5 },
      onGround: false,
      elytraFlying: true,
      blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
      slots: [torso],
      press: () => {
        // stay airborne
      },
      lookOutcome: outcome,
    });
    const result = await capabilities(body).glide({
      target: { x: 40.5, y: 80, z: 0.5 },
      maxDurationMs: 2000,
    });
    assert.equal(result.status, outcome === "cancelled" ? "cancelled" : "unknown");
  }
});

test("portal traversal reports entry failure, scope change and an unmeasured exit", async () => {
  const entryBlocked = portalBody({
    press: () => {
      // does not enter
    },
  });
  const blocked = await capabilities(entryBlocked).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 1000,
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.stopReason, "portal_entry_not_reached");

  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await capabilities(portalBody()).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    signal: aborted.signal,
  });
  assert.equal(cancelled.status, "cancelled");

  const scoped = portalBody({
    onCapture: (seq, state) => {
      if (seq === 2) {
        state.dimension = "the_nether";
        state.epoch = 8;
      }
    },
  });
  const scopeResult = await capabilities(scoped).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
  });
  assert.equal(scopeResult.status, "unknown");
  assert.equal(scopeResult.stopReason, "scope_changed");

  let unloaded = false;
  const exitUnreadable = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      unloaded && x === 1 && z === 0
        ? null
        : y <= 63
          ? "stone"
          : y === 64 && x === 1 && z === 0
            ? "nether_portal"
            : "air",
    press: (_keys, _duration, state) => {
      state.position = { x: 1.5, y: 64, z: 0.5 };
      state.dimension = "the_nether";
      state.epoch = 8;
      setTimeout(() => {
        unloaded = true;
      }, 50);
    },
  });
  const exitResult = await capabilities(exitUnreadable).traversePortal({
    entrance: { x: 1, y: 64, z: 0 },
    expectedBlock: "nether_portal",
    maxWaitMs: 3000,
  });
  assert.equal(exitResult.status, "partial");
  assert.equal(exitResult.stopReason, "exit_not_measured");
});

test("editing reports action-scope change, partial effects and missing supports", async () => {
  const scoped = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) =>
      y === 64 && x >= 1 && x <= 3 && z === 0 ? "dirt" : y <= 63 ? "stone" : "air",
    onCapture: (seq, state) => {
      if (seq === 3) {
        state.dimension = "the_nether";
        state.epoch = 8;
      }
    },
  });
  const scopeResult = await capabilities(scoped).excavate({
    direction: "E",
    mode: "tunnel",
    length: 3,
    authorization: { edit: true },
  });
  assert.equal(scopeResult.status, "unknown");
  assert.equal(scopeResult.stopReason, "scope_changed");

  const partial = flat({
    blockAt: (x, y, z) =>
      y === 64 && x >= 1 && x <= 2 && z === 0 ? "dirt" : y <= 63 ? "stone" : "air",
    mine: () => "partial",
  });
  const partialResult = await capabilities(partial).excavate({
    direction: "E",
    mode: "tunnel",
    length: 2,
    authorization: { edit: true },
  });
  assert.equal(partialResult.status, "partial");

  const supportMissing = flat({
    slots: [{ slot: 36, name: "cobblestone", count: 2 }],
  });
  const supportResult = await capabilities(supportMissing).placeBlock({
    position: { x: 2, y: 64, z: 0 },
    item: "cobblestone",
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(supportResult.stopReason, "support_missing");

  const torchOccupied = flat({
    slots: [{ slot: 36, name: "torch", count: 1 }],
    blockAt: (x, y) =>
      x === 1 && y === 64 ? "stone" : x === 2 && y === 64 ? "stone" : y <= 63 ? "stone" : "air",
  });
  const occupied = await capabilities(torchOccupied).placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(occupied.stopReason, "target_occupied");

  const torchSupport = flat({
    slots: [{ slot: 36, name: "torch", count: 1 }],
  });
  const noSupport = await capabilities(torchSupport).placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(noSupport.stopReason, "support_missing");

  const torchInventory = flat({
    slots: [{ slot: 36, name: "torch", count: 1 }],
    inventoryKnown: false,
    blockAt: (x, y) => (x === 1 && y === 64 ? "stone" : y <= 63 ? "stone" : "air"),
  });
  const noInventory = await capabilities(torchInventory).placeTorch({
    position: { x: 2, y: 64, z: 0 },
    support: { x: 1, y: 64, z: 0 },
    face: "west",
    authorization: { edit: true },
  });
  assert.equal(noInventory.stopReason, "inventory_unreadable");
});

test("pickup and fishing observe cancellation, scope change and unconfirmed holds", async () => {
  const drop = {
    id: 11,
    name: "item",
    type: "object",
    position: { x: 2.5, y: 64, z: 0.5 },
    item: { name: "diamond", count: 1 },
  };
  const scoped = flat({ entities: [drop] });
  const scopeResult = await capabilities(
    scoped,
    stubNavigation(scoped, {
      moveTo: { x: 2.5, y: 64, z: 0.5 },
      after: () => scoped.setDimension("the_nether", 8),
    })
  ).pickup({ entityId: 11, delegationId: "pickup-scope", confirmMs: 1000 });
  assert.equal(scopeResult.status, "unknown");
  assert.equal(scopeResult.stopReason, "scope_changed");

  const waiting = flat({ entities: [drop] });
  const abort = new AbortController();
  const pending = capabilities(waiting, stubNavigation(waiting)).pickup({
    entityId: 11,
    delegationId: "pickup-cancel",
    confirmMs: 2000,
    signal: abort.signal,
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  abort.abort();
  assert.equal((await pending).status, "cancelled");

  const rod = { slot: 36, name: "fishing_rod", count: 1 };
  const unknownCast = await capabilities(
    flat({ slots: [rod], holdOutcome: "unknown" })
  ).fishOnce({ maxWaitMs: 1000 });
  assert.equal(unknownCast.status, "unknown");

  const cancelledCast = await capabilities(
    flat({ slots: [rod], holdOutcome: "cancelled" })
  ).fishOnce({ maxWaitMs: 1000 });
  assert.equal(cancelledCast.status, "cancelled");
  assert.equal(cancelledCast.usePerformed, false);
});

test("the bounded block reader maps transport faults to unknown, never air", () => {
  const base = {
    onlineState: "online" as const,
    capturedAt: 1,
    sourceEpoch: 1,
    environmentRevision: "env",
    worldIdentity: "ludens:world",
    dimension: "overworld",
    positions: [{ x: 0, y: 64, z: 0 }],
  };
  const missing = readMinecraftBlocks({ ...base, bot: {} });
  assert.equal(missing.facts[0]?.status, "unknown");
  assert.equal(missing.facts[0]?.diagnostic, "the transport does not expose bot.blockAt");

  const throwing = readMinecraftBlocks({
    ...base,
    bot: {
      blockAt() {
        throw new Error("read failed");
      },
    },
  });
  assert.equal(throwing.facts[0]?.status, "unknown");
  assert.match(throwing.facts[0]?.diagnostic ?? "", /read failed/);

  const unnamed = readMinecraftBlocks({ ...base, bot: { blockAt: () => ({ stateId: 1 }) } });
  assert.equal(unnamed.facts[0]?.status, "unknown");
  assert.equal(unnamed.facts[0]?.block, null);

  const propertyFault = readMinecraftBlocks({
    ...base,
    bot: {
      blockAt: () => ({
        name: "stone",
        stateId: 1,
        getProperties() {
          throw new Error("no properties");
        },
      }),
    },
  });
  assert.equal(propertyFault.facts[0]?.status, "observed");
  assert.equal(propertyFault.facts[0]?.block, "stone");
  assert.equal(propertyFault.facts[0]?.properties, null);

  const offline = readMinecraftBlocks({ ...base, onlineState: "offline", bot: null });
  assert.equal(offline.facts[0]?.status, "unknown");
});

test("excavate clears stairs 3-high top-down, skips passable steps, and enforces action_budget and out_of_reach", async () => {
  // Stairs mode clears [y+2, y+1, y] top-down at step 1 (x=1, y=63 -> cells y=65,64,63).
  const stairs = flat({
    heldItem: { name: "stone_pickaxe", count: 1 },
    blockAt: (x, y, z) =>
      x === 1 && z === 0 && (y === 65 || y === 64 || y === 63)
        ? "stone"
        : y <= 62
          ? "stone"
          : "air",
  });
  const stairsResult = await capabilities(stairs).excavate({
    direction: "E",
    mode: "stairs",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(stairsResult.status, "completed");
  assert.equal(stairsResult.residual, 0);
  assert.deepEqual(stairsResult.cells, [
    { x: 1, y: 65, z: 0 },
    { x: 1, y: 64, z: 0 },
    { x: 1, y: 63, z: 0 },
  ]);

  // Step 1 is already air, step 2 has stone at y=64..65 -> skips step 1 and mines step 2.
  const skipAir = flat({
    heldItem: { name: "stone_pickaxe", count: 1 },
    blockAt: (x, y, z) =>
      x === 2 && z === 0 && (y === 64 || y === 65)
        ? "stone"
        : y <= 63
          ? "stone"
          : "air",
  });
  const skipResult = await capabilities(skipAir).excavate({
    direction: "E",
    mode: "tunnel",
    length: 2,
    authorization: { edit: true },
  });
  assert.equal(skipResult.status, "completed");
  assert.equal(skipResult.residual, 0);
  assert.deepEqual(skipResult.cells, [
    { x: 2, y: 65, z: 0 },
    { x: 2, y: 64, z: 0 },
  ]);

  // Tight maxActions stops mid-column with partial/action_budget.
  const budgeted = flat({
    heldItem: { name: "stone_pickaxe", count: 1 },
    blockAt: (x, y, z) =>
      x === 1 && z === 0 && (y === 64 || y === 65)
        ? "stone"
        : y <= 63
          ? "stone"
          : "air",
  });
  const budgetResult = await capabilities(budgeted).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true, maxActions: 1 },
  });
  assert.equal(budgetResult.status, "partial");
  assert.equal(budgetResult.stopReason, "action_budget");
  assert.equal(budgetResult.cells.length, 1);

  // Length exceeding EDIT_REACH reports factual progress and residual steps.
  const longTunnel = flat({
    heldItem: { name: "stone_pickaxe", count: 1 },
    blockAt: (x, y, z) =>
      x >= 1 && x <= 6 && z === 0 && (y === 64 || y === 65)
        ? "stone"
        : y <= 63
          ? "stone"
          : "air",
  });
  const reachResult = await capabilities(longTunnel).excavate({
    direction: "E",
    mode: "tunnel",
    length: 6,
    authorization: { edit: true, maxActions: 24 },
  });
  assert.equal(reachResult.status, "partial");
  assert.equal(reachResult.stopReason, "out_of_reach");
  assert.ok(reachResult.cells.length > 0);
  assert.ok(reachResult.residual > 0);
  assert.match(reachResult.summary, /excavated \d+ block\(s\)/);
});

test("pickup delegates 3D proximity arrival with step, drop, and jump modes", async () => {
  let capturedRequest: Record<string, unknown> | null = null;
  const drop = {
    id: 21,
    name: "item",
    type: "object",
    position: { x: 2.5, y: 63.1, z: 0.5 },
    item: { name: "cobblestone", count: 1 },
  };
  const body = flat({ entities: [drop] });
  const nav = {
    ...stubNavigation(body, {
      moveTo: { x: 2.5, y: 63, z: 0.5 },
      after: () => {
        body.removeEntity(21);
        body.addItem("cobblestone", 1, 36);
      },
    }),
    async travelTo(req: Record<string, unknown>) {
      capturedRequest = req;
      return stubNavigation(body, {
        moveTo: { x: 2.5, y: 63, z: 0.5 },
        after: () => {
          body.removeEntity(21);
          body.addItem("cobblestone", 1, 36);
        },
      }).travelTo(req as never);
    },
  };
  const result = await capabilities(body, nav as never).pickup({
    entityId: 21,
    delegationId: "pickup-3d",
    confirmMs: 1000,
  });
  assert.equal(result.status, "completed");
  assert.deepEqual(capturedRequest?.["arrival"], {
    kind: "near",
    radius: 1.25,
    metric: "3d",
  });
  assert.deepEqual(capturedRequest?.["budget"], {
    maxWallTimeMs: 15_000,
  });
  assert.deepEqual(capturedRequest?.["allowedModes"], [
    "walk",
    "step",
    "drop",
    "jump",
  ]);
});

test("pickup completes when drop is auto-collected during a blocked approach without fabricating gain", async (t) => {
  await t.test("mid-approach auto-collection completes despite BLOCKED navigation", async () => {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      entities: [
        {
          id: 22,
          name: "item",
          type: "object",
          position: { x: 2.5, y: 64, z: 0.5 },
          item: { name: "cobblestone", count: 1 },
        },
      ],
    });
    const nav = stubNavigation(body, {
      status: "BLOCKED",
      stopReason: "blocked",
      after: () => {
        body.removeEntity(22);
        body.addItem("cobblestone", 1, 36);
      },
    });
    const result = await capabilities(body, nav).pickup({
      entityId: 22,
      delegationId: "pickup-mid-approach",
      confirmMs: 500,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.pickupObserved, true);
    assert.equal(result.collected, 1);
  });

  await t.test("drop disappearing mid-approach without inventory gain stays blocked", async () => {
    const body = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      entities: [
        {
          id: 23,
          name: "item",
          type: "object",
          position: { x: 2.5, y: 64, z: 0.5 },
          item: { name: "apple", count: 1 },
        },
      ],
    });
    const nav = stubNavigation(body, {
      status: "BLOCKED",
      stopReason: "blocked",
      after: () => {
        body.removeEntity(23);
      },
    });
    const result = await capabilities(body, nav).pickup({
      entityId: 23,
      delegationId: "pickup-despawn-mid-approach",
      confirmMs: 500,
    });
    assert.equal(result.status, "blocked");
    assert.equal(result.pickupObserved, null);
  });
});

test("pickup collects shore-adjacent water drops from dry shore and blocks open-water drops with drop_in_water without swimming", async (t) => {
  await t.test("near-shore water drop routes to adjacent standable shore cell instead of failing on water target", async () => {
    const body = createCapabilityBody({
      position: { x: 37.5, y: 63, z: 6.5 },
      entities: [
        {
          id: 447024,
          name: "item",
          type: "object",
          position: { x: 40.2, y: 62.88, z: 6.5 },
          item: { name: "ender_eye", count: 1 },
        },
      ],
      blockAt: (x, y, z) => {
        if (x >= 40 && y <= 62) return "water";
        if (x <= 39 && y <= 62) return "grass_block";
        return "air";
      },
    });
    let capturedTarget: unknown = null;
    const nav = {
      travelTo: async (req: Record<string, unknown>) => {
        capturedTarget = req.target;
        return stubNavigation(body, {
          moveTo: { x: 39.5, y: 63, z: 6.5 },
          after: () => {
            body.removeEntity(447024);
            body.addItem("ender_eye", 1, 36);
          },
        }).travelTo(req as never);
      },
    };
    const result = await capabilities(body, nav as never).pickup({
      entityId: 447024,
      delegationId: "pickup-near-shore-water",
      confirmMs: 500,
    });
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.collected, 1);
    assert.deepEqual(capturedTarget, { kind: "cell", position: { x: 39, y: 63, z: 6 } });
  });

  await t.test("open-water drop with no adjacent dry shore blocks with drop_in_water and zero navigation calls", async () => {
    const body = createCapabilityBody({
      position: { x: 250.5, y: 63, z: -23.5 },
      entities: [
        {
          id: 430205,
          name: "item",
          type: "object",
          position: { x: 253.5, y: 62.88, z: -34.5 },
          item: { name: "ender_eye", count: 1 },
        },
      ],
      blockAt: (x, y, z) => {
        if (x === 250 && z === -24 && y <= 62) return "grass_block";
        if (y <= 62) return "water";
        return "air";
      },
    });
    let travelCalls = 0;
    const nav = {
      travelTo: async () => {
        travelCalls += 1;
        assert.fail("must not invoke land travelTo or swim silently for open-water drop");
      },
    };
    const result = await capabilities(body, nav as never).pickup({
      entityId: 430205,
      delegationId: "pickup-open-water",
      confirmMs: 500,
    });
    assert.equal(result.status, "blocked", result.summary);
    assert.equal(result.stopReason, "drop_in_water", result.summary);
    assert.equal(travelCalls, 0);
    assert.match(result.summary, /floating in water.*move\.swim/i, result.summary);
    assert.doesNotMatch(result.summary, /standing feet require air/i, result.summary);
  });

  await t.test("water drop drifting out of shore reach during approach blocks with drop_in_water instead of stepping into water", async () => {
    const body = createCapabilityBody({
      position: { x: 37.5, y: 63, z: 6.5 },
      entities: [
        {
          id: 447025,
          name: "item",
          type: "object",
          position: { x: 40.2, y: 62.88, z: 6.5 },
          item: { name: "ender_eye", count: 1 },
        },
      ],
      blockAt: (x, y) => {
        if (x >= 40 && y <= 62) return "water";
        if (x <= 39 && y <= 62) return "grass_block";
        return "air";
      },
    });
    let travelCalls = 0;
    const nav = {
      travelTo: async (req: Record<string, unknown>) => {
        travelCalls += 1;
        return stubNavigation(body, {
          moveTo: { x: 39.5, y: 63, z: 6.5 },
          after: () => {
            body.setEntityPosition(447025, { x: 42.5, y: 62.88, z: 6.5 });
          },
        }).travelTo(req as never);
      },
    };
    const result = await capabilities(body, nav as never).pickup({
      entityId: 447025,
      delegationId: "pickup-drifted-water",
      confirmMs: 500,
    });
    assert.equal(result.status, "blocked", result.summary);
    assert.equal(result.stopReason, "drop_in_water", result.summary);
    assert.equal(travelCalls, 1, "must not dispatch :exact into the water cell");
    assert.match(result.summary, /drifted out of pickup reach in water.*move\.swim/i, result.summary);
  });
});

test("gather emits a factual Minecraft 1.20.1 block-name note when short_grass has no observed target", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
  });
  const result = await capabilities(body).gather({
    block: "short_grass",
    count: 2,
    maxRadius: 3,
    authorization: { edit: true },
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.stopReason, "no_observed_target");
  assert.match(result.summary, /Minecraft Java 1\.20\.1 this block is named "grass"/);
});

test("excavate advances step-by-step down stairs when moveStep is available and preserves failure summaries", async () => {
  const world = new Map<string, string>();
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  for (let step = 1; step <= 4; step += 1) {
    const y = 64 - step;
    world.set(key(step, y + 2, 0), "stone");
    world.set(key(step, y + 1, 0), "stone");
    world.set(key(step, y, 0), "stone");
    world.set(key(step, y - 1, 0), "stone");
  }
  const base = flat({
    heldItem: { name: "stone_pickaxe", count: 1 },
    blockAt: (x, y, z) => {
      const explicit = world.get(key(x, y, z));
      if (explicit !== undefined) return explicit;
      return y <= 63 ? "stone" : "air";
    },
  });
  const baseMine = base.actions.mineCell.bind(base.actions);
  const movedPositions: Array<{ x: number; y: number; z: number }> = [];
  const stepBody = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    actions: {
      ...base.actions,
      async mineCell(req: { position: { x: number; y: number; z: number } }) {
        world.set(key(req.position.x, req.position.y, req.position.z), "air");
        return baseMine(req as never);
      },
      async moveStep(req: { direction: string; distance: number }) {
        const nextX = base.state.position.x + (req.direction === "E" ? 1 : 0);
        const nextY = base.state.position.y - 1;
        base.state.position = { x: nextX, y: nextY, z: base.state.position.z };
        movedPositions.push({ ...base.state.position });
        return {
          actionId: `move-${movedPositions.length}`,
          actionType: "move.step",
          status: "completed",
          stopReason: null,
          summary: "stepped forward",
          observedOutcome: "confirmed",
          effectsKnown: true,
          resourceChanges: [],
        };
      },
    },
  });

  // 4-step descending staircase would exceed 3.5-block reach from a standstill,
  // but completes cleanly because excavate advances into each cleared step.
  const result = await capabilities(stepBody).excavate({
    direction: "E",
    mode: "stairs",
    length: 4,
    authorization: { edit: true },
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.residual, 0);
  assert.equal(result.cells.length, 12);
  assert.equal(movedPositions.length, 4);
  assert.deepEqual(movedPositions[3], { x: 4.5, y: 60, z: 0.5 });

  // Failed mineCell preserves underlying receipt.summary details (e.g. slot hints).
  const hintBody = flat({
    heldItem: { name: "stone_pickaxe", count: 1 },
    blockAt: (x, y, z) => (x === 1 && z === 0 && (y === 64 || y === 65) ? "stone" : y <= 63 ? "stone" : "air"),
  });
  hintBody.actions.mineCell = async () =>
    ({
      actionId: "mine-hint",
      actionType: "block.mine",
      status: "rejected",
      stopReason: "inventory_slot_empty",
      summary: "slot 36 does not hold stone_pickaxe (matching stacks in slots: 38)",
      observedOutcome: "not_observed",
      effectsKnown: true,
      resourceChanges: [],
    }) as never;
  const failed = await capabilities(hintBody).excavate({
    direction: "E",
    mode: "tunnel",
    length: 1,
    authorization: { edit: true },
  });
  assert.equal(failed.status, "rejected");
  assert.match(failed.summary, /matching stacks in slots: 38/);

  // When walkWaypoints is available, excavate steers directly into each cleared
  // stair cell with allowStepDown=true and ingests excavated cells into spatial.
  const stairWorld = new Map<string, string>();
  for (let step = 1; step <= 3; step += 1) {
    const y = 64 - step;
    stairWorld.set(key(step, y + 2, 0), "stone");
    stairWorld.set(key(step, y + 1, 0), "stone");
    stairWorld.set(key(step, y, 0), "stone");
    stairWorld.set(key(step, y - 1, 0), "stone");
  }
  const wpBase = flat({
    heldItem: { name: "stone_pickaxe", count: 1 },
    position: { x: 0.84, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      const explicit = stairWorld.get(key(x, y, z));
      if (explicit !== undefined) return explicit;
      return y <= 63 ? "stone" : "air";
    },
  });
  const wpMine = wpBase.actions.mineCell.bind(wpBase.actions);
  const wpCalls: Array<{ x: number; y: number; z: number; allowStepDown?: boolean }> = [];
  let spatialIngests = 0;
  const wpBody = Object.assign(Object.create(Object.getPrototypeOf(wpBase)), wpBase, {
    actions: {
      ...wpBase.actions,
      async mineCell(req: { position: { x: number; y: number; z: number } }) {
        stairWorld.set(key(req.position.x, req.position.y, req.position.z), "air");
        return wpMine(req as never);
      },
      async walkWaypoints(req: {
        waypoints: readonly { x: number; y: number; z: number }[];
        allowStepDown?: boolean;
      }) {
        const dest = req.waypoints[0]!;
        wpCalls.push({ ...dest, allowStepDown: req.allowStepDown });
        wpBase.state.position = { x: dest.x, y: dest.y, z: dest.z };
        return {
          actionId: `wp-${wpCalls.length}`,
          actionType: "move.walk_waypoints",
          status: "completed",
          stopReason: null,
          summary: "walked to stair center",
          observedOutcome: "confirmed",
          effectsKnown: true,
          resourceChanges: [],
        };
      },
    },
  });
  const wpCapabilities = createMinecraftCapabilities({
    body: wpBody,
    spatial: {
      async ingestSnapshot() {
        spatialIngests += 1;
        return { ok: true, accepted: 4, gaps: 0 };
      },
    },
    worldGeneration: "generation-1",
  });
  const wpResult = await wpCapabilities.excavate({
    direction: "E",
    mode: "stairs",
    length: 3,
    authorization: { edit: true },
  });
  assert.equal(wpResult.status, "completed", wpResult.summary);
  assert.equal(wpCalls.length, 3);
  assert.deepEqual(wpCalls[0], { x: 1.5, y: 63, z: 0.5, allowStepDown: true });
  assert.deepEqual(wpCalls[2], { x: 3.5, y: 61, z: 0.5, allowStepDown: true });
  assert.equal(spatialIngests, 2, "fresh stair and support facts span two bounded sample batches");

  // Bare-handed excavation on stone stops immediately with tool_required_for_harvest
  // without auto-equipping or calling mineCell.
  let bareMineCalls = 0;
  const bareBody = flat({
    heldItem: null,
    blockAt: (x, y, z) =>
      x === 1 && z === 0 && (y === 64 || y === 65)
        ? "stone"
        : y <= 63
          ? "stone"
          : "air",
  });
  const bareMine = Object.assign(
    Object.create(Object.getPrototypeOf(bareBody)),
    bareBody,
    {
      actions: {
        ...bareBody.actions,
        async mineCell() {
          bareMineCalls += 1;
          throw new Error("should not dig stone bare-handed");
        },
      },
    }
  );
  const bareResult = await capabilities(bareMine).excavate({
    direction: "E",
    mode: "tunnel",
    length: 2,
    authorization: { edit: true },
  });
  assert.equal(bareResult.status, "blocked");
  assert.equal(bareResult.stopReason, "tool_required_for_harvest");
  assert.equal(bareMineCalls, 0);
  assert.match(bareResult.summary, /empty hand/);
});

test("excavate honors an explicit empty hand across dirt digs and at the harvest guard", async (t) => {
  const cases = [
    { nextBlock: "dirt", status: "completed", stopReason: null, mined: 4 },
    { nextBlock: "stone", status: "partial", stopReason: "tool_required_for_harvest", mined: 2 },
  ];
  for (const scenario of cases) {
    await t.test(`dirt followed by ${scenario.nextBlock}`, async (t) => {
      const transport = createActionTransport({
        blocks: [
          block("dirt", { x: 1, y: 64, z: 0 }),
          block("dirt", { x: 1, y: 65, z: 0 }),
          block(scenario.nextBlock, { x: 2, y: 64, z: 0 }),
          block(scenario.nextBlock, { x: 2, y: 65, z: 0 }),
        ],
        items: [{ name: "iron_sword", count: 1, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = bot.inventory.slots[36];
      const blockAt = bot.blockAt.bind(bot);
      bot.blockAt = (position, extraInfos) =>
        blockAt(position, extraInfos) ?? block(position.y <= 63 ? "stone" : "air", position);
      const handsAtDig: (string | null)[] = [];
      const dig = bot.dig.bind(bot);
      bot.dig = async (target) => {
        handsAtDig.push(bot.heldItem?.name ?? null);
        await dig(target);
        if (handsAtDig.length === 1) {
          // The first dirt drop fills the initially selected hotbar slot.
          const pickup = { name: "dirt", count: 1, slot: 40 };
          bot.items.push(pickup);
          bot.inventory.slots[40] = pickup;
          bot.heldItem = pickup;
        }
      };

      const result = await createMinecraftCapabilities({ body: adapter }).excavate({
        direction: "E", mode: "tunnel", length: 2, authorization: { edit: true },
        tool: { item: "empty", inventorySlot: 40 },
      });

      assert.equal(result.status, scenario.status, result.summary);
      assert.equal(result.stopReason, scenario.stopReason, result.summary);
      assert.equal(result.cells.length, scenario.mined, result.summary);
      assert.deepEqual(handsAtDig, Array(scenario.mined).fill(null));
      assert.deepEqual(bot.calls.filter(({ method }) => method === "setQuickBarSlot").map(({ args }) => args[0]), [4, 1]);
      assert.ok(bot.calls.every(({ method }) => method !== "equip"));
      if (scenario.nextBlock === "stone") assert.match(result.summary, /before breaking stone .* with empty hand:/);
    });
  }
});

test("gather reports the hand used for flora and only clears it on request", async (t) => {
  const cases = [
    { label: "oak leaves with omitted tool", blockName: "oak_leaves", bareHand: false },
    { label: "grass with omitted tool", blockName: "grass", bareHand: false },
    { label: "oak leaves with empty hand", blockName: "oak_leaves", bareHand: true },
    { label: "grass with empty hand", blockName: "grass", bareHand: true, inventorySlot: 40 },
  ];
  for (const scenario of cases) {
    await t.test(scenario.label, async (t) => {
      const transport = createActionTransport({
        blocks: [
          block(scenario.blockName, { x: 1, y: 64, z: 0 }),
          block(scenario.blockName, { x: 2, y: 65, z: 1 }),
        ],
        items: [{ name: "shears", count: 1, slot: 36 }],
      });
      const adapter = createActionAdapter(transport);
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = bot.inventory.slots[36];
      const blockAt = bot.blockAt.bind(bot);
      bot.blockAt = (position, extraInfos) =>
        blockAt(position, extraInfos) ?? block("air", position);
      const handsAtDig: string[] = [];
      const dig = bot.dig.bind(bot);
      bot.dig = (target) => {
        handsAtDig.push(bot.heldItem?.name ?? "empty");
        return dig(target);
      };

      const result = await createMinecraftCapabilities({ body: adapter }).gather({
        block: scenario.blockName, count: 2, maxRadius: 4, collectDrops: false,
        authorization: { edit: true },
        ...(scenario.bareHand ? { tool: { item: "empty", inventorySlot: scenario.inventorySlot } } : {}),
      });

      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.minedCount, 2);
      assert.deepEqual(handsAtDig, scenario.bareHand ? ["empty", "empty"] : ["shears", "shears"]);
      assert.deepEqual(
        bot.calls.filter(({ method }) => ["equip", "unequip", "setQuickBarSlot"].includes(method))
          .map(({ method, args }) => [method, ...args]),
        scenario.bareHand ? [["setQuickBarSlot", scenario.inventorySlot === undefined ? 1 : 4]] : []
      );
      if (scenario.bareHand) {
        assert.match(result.summary, /with empty hand/);
        assert.doesNotMatch(result.summary, /shears harvest/);
        assert.ok(result.diagnostics.every((note) => !note.includes("shears harvest")));
      } else {
        const note = `shears harvest the ${scenario.blockName} block itself`;
        assert.match(result.summary, /with shears/);
        assert.ok(result.summary.includes(note), result.summary);
        assert.ok(result.diagnostics.some((diagnostic) => diagnostic.includes(note)));
      }
    });
  }
});

test("gather aggregates tool mismatch evidence without changing the held item", async (t) => {
  const cases = [
    { block: "acacia_log", held: "diamond_pickaxe", toolClass: "axe",
      note: /non-matching diamond_pickaxe mined at bare-hand speed and cost 2 durability across 2 blocks without speed benefit.*pass tool: \{ item: "empty" \} to avoid tool wear.*no axe observed in inventory/ },
    { block: "hay_block", held: "diamond_sword", toolClass: "hoe",
      note: /non-matching diamond_sword mined at bare-hand speed and cost 4 durability across 2 blocks without speed benefit.*no hoe observed in inventory/ },
    { block: "glass", held: "diamond_sword",
      note: /^non-matching diamond_sword mined at bare-hand speed and cost 4 durability across 2 blocks without speed benefit \(pass tool: \{ item: "empty" \} to avoid tool wear\)/ },
    { block: "cobweb", held: "diamond_sword" },
    { block: "bamboo", held: "diamond_sword" },
    { block: "acacia_log", held: "dirt", toolClass: "axe",
      tools: [{ name: "iron_axe", slot: 9 }, { name: "stone_axe", slot: 37 }],
      note: /axe in inventory: stone_axe slot 37, iron_axe slot 9 — omitting tool keeps self\.held_item; pass tool: \{ item, inventorySlot \} or call item\.equip/ },
    { block: "acacia_log", held: "empty", toolClass: "axe", note: /no axe observed in inventory/ },
    { block: "dirt", held: "empty", toolClass: "shovel", tools: [{ name: "stone_shovel", slot: 37 }],
      note: /shovel in inventory: stone_shovel slot 37/ },
    { block: "dirt", held: "empty" },
    { block: "acacia_log", held: "stone_axe" },
    { block: "acacia_log", held: "stone_axe", breaksOnFirstDig: true, toolClass: "axe",
      note: /^mined with empty hand at bare-hand speed; avg 0\.3s\/block;/ },
    { block: "iron_ore", held: "wooden_pickaxe" },
  ];
  for (const scenario of cases) {
    await t.test(`${scenario.held} on ${scenario.block} (${scenario.breaksOnFirstDig ? "breaks mid-batch" : scenario.toolClass ?? "quiet"})`, async (t) => {
      const transport = createActionTransport({
        blocks: [
          block(scenario.block, { x: 1, y: 64, z: 0 }),
          block(scenario.block, { x: 2, y: 65, z: 1 }),
        ],
        items: [
          ...(scenario.held === "empty" ? [] : [{ name: scenario.held, count: 1, slot: 36, durabilityUsed: 0 }]),
          ...(scenario.tools ?? []).map((tool) => ({ ...tool, count: 1 })),
        ],
      });
      let actionNow = 1_000;
      let gatherNow = 1_000;
      const adapter = createActionAdapter(transport, { now: () => actionNow });
      const bot = await startActionAdapter(adapter, transport);
      t.after(() => adapter.shutdown());
      bot.heldItem = bot.inventory.slots[36];
      bot.inventory.items = () => bot.inventory.slots.filter((item) => item !== null);
      const blockAt = bot.blockAt.bind(bot);
      bot.blockAt = (position, extraInfos) => blockAt(position, extraInfos) ?? block("air", position);
      const handsAtDig: string[] = [];
      const dig = bot.dig.bind(bot);
      bot.dig = async (target) => {
        handsAtDig.push(bot.heldItem?.name ?? "empty");
        await dig(target);
        const firstDig = handsAtDig.length === 1;
        if (scenario.breaksOnFirstDig) {
          const duration = firstDig ? 50 : 300;
          actionNow += duration;
          gatherNow += duration;
          if (firstDig) {
            bot.inventory.slots[36] = null;
            bot.heldItem = null;
          }
        } else {
          actionNow += firstDig ? 200 : 400;
          gatherNow += 500;
        }
        if (bot.heldItem?.name === "diamond_pickaxe" && handsAtDig.length === 1) {
          bot.heldItem.durabilityUsed = 1;
        }
      };

      const result = await createMinecraftCapabilities({ body: adapter, now: () => gatherNow }).gather({
        block: scenario.block, count: 2, maxRadius: 4, collectDrops: false, authorization: { edit: true },
      });

      assert.equal(result.status, "completed", result.summary);
      assert.equal(result.minedCount, 2);
      assert.deepEqual(handsAtDig, [scenario.held, scenario.breaksOnFirstDig ? "empty" : scenario.held]);
      assert.equal(bot.calls.some(({ method }) => ["equip", "unequip", "setQuickBarSlot"].includes(method)), false);
      const note = result.diagnostics.find((diagnostic) => diagnostic.includes("bare-hand speed"));
      if (scenario.note === undefined) {
        assert.equal(note, undefined);
        assert.doesNotMatch(result.summary, /effective tool class:/);
      } else {
        assert.ok(note, result.summary);
        assert.match(note, scenario.note);
        if (scenario.toolClass === undefined) {
          assert.doesNotMatch(result.summary, /effective tool class:/);
        } else {
          assert.ok(note.includes(`effective tool class: ${scenario.toolClass}`), note);
        }
        assert.match(note, /avg 0\.3s\/block/);
        assert.ok(result.summary.includes(note), result.summary);
      }
    });
  }
});
