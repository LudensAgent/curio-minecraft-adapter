import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { readContractDefinition, validateDataValue } from "@ludens/capabilities/validation/contracts";
import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { readDropFacts } from "../src/capabilities/facts.ts";
import {
  formatSpatialMemoryFreshnessNote,
  formatVisitedExtentSummary,
  queryDeepestFootprints,
  summarizeVisitedExtent,
  type MinecraftFootprintFact,
} from "../src/spatial/footprints.ts";
import {
  createCapabilityBody,
  stubNavigation,
  type CapabilityBody,
} from "./fixtures/capability-body.ts";
import {
  actionResult,
  ADAPTER_WORLD_IDENTITY,
  blockObservation,
  createSpatialHarness,
  GENERATION,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

function capabilities(body: CapabilityBody, navigation?: ReturnType<typeof stubNavigation>) {
  return createMinecraftCapabilities({
    body,
    ...(navigation === undefined ? {} : { navigation }),
    worldGeneration: "generation-1",
  });
}

test("spatial.query reports bed origin in its anchors, summary and declared Base output", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const foot = { x: 1, y: 64, z: 0 };
  const village = { x: 4, y: 64, z: 0 };
  const observedAt = 1_700_000_000_002;
  assert.equal((await memory.ingestActionResult(actionResult({
    actionType: "place_cell",
    target: { position: foot },
    observedEffects: [{
      kind: "block.identity", target: "1,64,0", observed: { name: "red_bed" },
      source: "readback", observedAt,
    }],
  }))).accepted, 1);
  assert.equal((await memory.ingestSnapshot(snapshotOf([
    blockObservation(village, "white_bed", { observedAt }),
  ]))).accepted, 1);

  const body = createCapabilityBody({
    position: { x: 0.5, y: 64.5, z: 0.5 },
    worldIdentity: ADAPTER_WORLD_IDENTITY,
  });
  const capability = createMinecraftCapabilities({ body, spatial: memory, worldGeneration: GENERATION });
  const inputs = { mode: "anchors", query: "bed" } as const;
  const result = await capability.querySpatial(inputs);
  assert.equal(result.status, "completed", result.summary);
  const expected = [
    { label: "red_bed", origin: "self_placed" },
    { label: "white_bed", origin: "observed" },
  ];
  assert.deepEqual(result.anchors.map(({ label, origin }) => ({ label, origin })), expected);
  assert.match(result.summary, /red_bed@\(1,64,0\) 1m \[self-placed\]/);
  assert.match(result.summary, /white_bed@\(4,64,0\) 4m\]/);

  const { mineCell, placeCell } = body.actions;
  const { ownerId, ...environment } = body.readEnvironmentIdentity();
  assert.ok(ownerId !== undefined);
  const template = createMinecraftBaseTemplates({
    actions: {
      async moveStep() { assert.fail("read-only spatial.query attempted movement"); },
      mineCell,
      placeCell,
    },
    capabilities: () => capability,
    environment: () => ({ ...environment, ownerId, worldGeneration: GENERATION }),
  }).find((entry) => entry.implementationId === "minecraft.base.spatial_query");
  assert.ok(template);
  const { output } = await template.invoke({ operationId: "query-bed", inputs, reservedEffects: [] });
  const asset = JSON.parse(await readFile(new URL(
    "../assets/contracts/minecraft-java-1.20.1/spatial-query.output.contract.json", import.meta.url
  ), "utf8"));
  const contract = readContractDefinition(asset, {
    id: "ludens.minecraft.java.contract.spatial.query.output", version: "1",
  });
  validateDataValue(contract.output, output, "spatial.query output");
  assert.ok(output !== null && typeof output === "object" && "anchors" in output);
  assert.deepEqual(output.anchors, result.anchors);
  assert.ok("summary" in output && typeof output.summary === "string");
  assert.match(output.summary, /2 matched.*counts: red_bed=1, white_bed=1/);
});

test("spatial.query counts distant anchors and qualifies distance-filtered counts", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64.5, z: 0.5 },
    worldIdentity: ADAPTER_WORLD_IDENTITY,
  });
  const capability = createMinecraftCapabilities({ body, spatial: memory, worldGeneration: GENERATION });
  const logs = Array.from({ length: 65 }, (_, i) =>
    blockObservation({ x: i + 1, y: 64, z: 0 }, "oak_log")
  );
  const portal = Array.from({ length: 12 }, (_, i) =>
    blockObservation({ x: 194, y: 64, z: i }, "obsidian")
  );
  const chest = blockObservation({ x: 195, y: 64, z: 0 }, "chest");
  assert.equal((await memory.ingestSnapshot(snapshotOf([...logs, ...portal, chest]))).accepted, 78);

  const inputs = { query: "observed", limit: 3 } as const;
  const all = await capability.querySpatial(inputs);
  assert.equal(all.anchors.length, 3);
  assert.equal(all.truncated, true);
  assert.match(all.summary, /78 matched.*counts: oak_log=65, obsidian=12, chest=1/);

  const resources = await capability.querySpatial({ ...inputs, category: "resource" });
  assert.match(resources.summary, /77 matched.*counts: oak_log=65, obsidian=12$/);

  const containers = await capability.querySpatial({ ...inputs, category: "container" });
  assert.equal(containers.anchors.length, 0);
  assert.equal(containers.truncated, true);
  assert.match(containers.summary, /1 matched.*counts: chest=1$/);

  const bounded = await capability.querySpatial({ ...inputs, category: "resource", maxDistance: 4 });
  assert.equal(bounded.anchors.length, 3);
  assert.equal(bounded.truncated, true);
  assert.match(bounded.summary, /at least 4 matched.*counts: oak_log>=4$/);

  const legacy = createMinecraftCapabilities({
    body,
    worldGeneration: GENERATION,
    spatial: {
      ...memory,
      async searchAnchors(query, context) {
        const { anchors, truncated, diagnostics } = await memory.searchAnchors(query, context);
        return { anchors, truncated, diagnostics };
      },
    },
  });
  const fallback = await legacy.querySpatial(inputs);
  assert.equal(fallback.truncated, true);
  assert.match(fallback.summary, /at least 64 matched.*counts: oak_log>=64$/);

  const extraOres = Array.from({ length: 15 }, (_, i) =>
    blockObservation({ x: 200 + i, y: 64, z: 0 }, `a${String(i).padStart(2, "0")}_ore`)
  );
  await memory.ingestSnapshot(snapshotOf([
    ...extraOres,
    blockObservation({ x: -1, y: 64, z: 0 }, "z_ore"),
  ]));
  const partial = await capability.querySpatial({ ...inputs, category: "resource" });
  assert.match(partial.summary, /at least 92 matched.*counts: oak_log=65, obsidian=12, a00_ore=1/);
});

test("drop facts carry identity, position, time and current existence only", () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [
      {
        id: 11,
        name: "item",
        type: "object",
        position: { x: 2.5, y: 64, z: 0.5 },
        item: { name: "diamond", count: 2 },
      },
      { id: 12, name: "cow", type: "passive", position: { x: 3.5, y: 64, z: 0.5 } },
    ],
  });
  const first = capabilities(body).readDropFacts({ maxDistance: 8.5 });
  assert.equal(first.drops.length, 1);
  assert.equal(first.drops[0]?.item, "diamond");
  assert.equal(first.drops[0]?.count, 2);
  assert.equal(first.drops[0]?.entityId, "11");
  assert.equal(first.drops[0]?.captureId, first.captureId);
  assert.equal(first.dimension, "overworld");
  assert.equal(first.complete, false);
  assert.equal(first.unidentifiedEntities, 1);

  body.removeEntity(11);
  const later = capabilities(body).readDropFacts({ maxDistance: 8 });
  assert.equal(later.drops.length, 0, "a remembered drop is not current existence");
  assert.equal(later.complete, false);
});

test("supply arithmetic reports shortfall and keeps an unknown inventory unknown", () => {
  const body = createCapabilityBody({
    slots: [{ slot: 36, name: "diamond", count: 2 }],
  });
  const known = capabilities(body).readSupplyFacts({
    needs: [
      { item: "diamond", count: 5 },
      { item: "iron_ingot", count: 1 },
    ],
  });
  assert.equal(known.inventoryKnown, true);
  assert.deepEqual(known.facts[0], {
    item: "diamond",
    have: 2,
    required: 5,
    shortfall: 3,
  });
  assert.equal(known.facts[1]?.have, 0);
  assert.equal(known.facts[1]?.shortfall, 1);

  const unknown = createCapabilityBody({ inventoryKnown: false });
  const unknownResult = capabilities(unknown).readSupplyFacts({
    needs: [{ item: "diamond", count: 5 }],
  });
  assert.equal(unknownResult.inventoryKnown, false);
  assert.equal(unknownResult.facts[0]?.have, null);
  assert.equal(unknownResult.facts[0]?.shortfall, null);
});

test("vehicle facts separate riding identity, velocity and hull from an unknown view", () => {
  const riding = createCapabilityBody({
    vehicle: {
      entityId: 5,
      name: "oak_boat",
      type: "object",
      position: { x: 1.5, y: 64, z: 0.5 },
      velocity: { x: 0.2, y: 0, z: -0.1 },
    },
    blockAt: (_x, y) => (y <= 63 ? "stone" : "air"),
  });
  const fact = capabilities(riding).readVehicleFacts();
  assert.equal(fact.status, "completed");
  assert.equal(fact.riding, true);
  assert.equal(fact.vehicle?.name, "oak_boat");
  assert.deepEqual(fact.vehicle?.velocity, { x: 0.2, y: 0, z: -0.1 });
  assert.equal(fact.hull?.cells, 18);
  assert.equal(fact.hull?.clear, true);

  const blocked = createCapabilityBody({
    vehicle: {
      entityId: 5,
      name: "oak_boat",
      type: "object",
      position: { x: 1.5, y: 64, z: 0.5 },
    },
    blockAt: (x, y, z) => (x === 0 && y === 64 && z === 1 ? "stone" : y <= 63 ? "stone" : "air"),
  });
  const blockedFact = capabilities(blocked).readVehicleFacts();
  assert.equal(blockedFact.hull?.blocked, 1);
  assert.equal(blockedFact.hull?.clear, false);

  const unknownHull = createCapabilityBody({
    vehicle: {
      entityId: 5,
      name: "oak_boat",
      type: "object",
      position: { x: 1.5, y: 64, z: 0.5 },
    },
    blockAt: (x, y, z) =>
      x === 0 && y === 64 && z === 1 ? null : y <= 63 ? "stone" : "air",
  });
  const unknownFact = capabilities(unknownHull).readVehicleFacts();
  assert.equal(unknownFact.hull?.unknown, 1);
  assert.equal(unknownFact.hull?.clear, null);

  const lavaHull = createCapabilityBody({
    vehicle: {
      entityId: 5,
      name: "oak_boat",
      type: "object",
      position: { x: 1.5, y: 64, z: 0.5 },
    },
    blockAt: (x, y, z) =>
      x === 0 && y === 64 && z === 1 ? "lava" : y <= 63 ? "stone" : "air",
  });
  const lavaFact = capabilities(lavaHull).readVehicleFacts();
  assert.equal(lavaFact.hull?.blocked, 1);
  assert.equal(lavaFact.hull?.clear, false);

  const idle = createCapabilityBody();
  const idleFact = capabilities(idle).readVehicleFacts();
  assert.equal(idleFact.riding, false);
  assert.equal(idleFact.vehicle, null);
});

test("holdItem performs one bounded use with the exact item and reports the hand readback", async () => {
  const body = createCapabilityBody({
    slots: [{ slot: 36, name: "shield", count: 1 }],
  });
  const result = await capabilities(body).holdItem({
    item: "shield",
    durationMs: 250,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.heldBefore, null);
  assert.equal(result.heldAfter, "shield");
  assert.equal(result.durationMs, 250);
  assert.equal(body.calls.filter((call) => call.startsWith("hold:shield:250")).length, 1);

  const missing = await capabilities(createCapabilityBody()).holdItem({
    item: "shield",
    durationMs: 250,
  });
  assert.equal(missing.status, "partial");
  assert.equal(missing.stopReason, "missing_item");
});

test("fishOnce makes one bounded cast and never fabricates a bite or catch", async () => {
  const body = createCapabilityBody({
    slots: [{ slot: 36, name: "fishing_rod", count: 1 }],
    blockAt: (x, y, z) =>
      y === 62 && x >= 1 && x <= 3 && z === 0 ? "water" : y <= 61 ? "stone" : "air",
  });
  const result = await capabilities(body).fishOnce({
    aim: { x: 2, y: 62, z: 0 },
    maxWaitMs: 1000,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "bite_not_observable");
  assert.equal(result.usePerformed, true);
  assert.equal(result.biteObserved, null);
  assert.equal(body.calls.filter((call) => call.startsWith("hold:fishing_rod")).length, 1);

  const noRod = await capabilities(createCapabilityBody()).fishOnce({
    aim: { x: 2, y: 62, z: 0 },
    maxWaitMs: 1000,
  });
  assert.equal(noRod.status, "blocked");
  assert.equal(noRod.stopReason, "missing_item");
  assert.equal(noRod.usePerformed, false);

  const dryAim = await capabilities(
    createCapabilityBody({
      slots: [{ slot: 36, name: "fishing_rod", count: 1 }],
      blockAt: (_x, y) => (y <= 61 ? "stone" : "air"),
    })
  ).fishOnce({ aim: { x: 2, y: 62, z: 0 }, maxWaitMs: 1000 });
  assert.equal(dryAim.status, "rejected");
  assert.equal(dryAim.stopReason, "aim_not_water");
});

test("pickup completes only when the drop disappears and the inventory increases", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [
      {
        id: 11,
        name: "item",
        type: "object",
        position: { x: 2.5, y: 64, z: 0.5 },
        item: { name: "diamond", count: 2 },
      },
    ],
  });
  const navigation = stubNavigation(body, {
    moveTo: { x: 2.5, y: 64, z: 0.5 },
    after: () => {
      body.removeEntity(11);
      body.addItem("diamond", 2);
    },
  });
  const result = await capabilities(body, navigation).pickup({
    entityId: 11,
    delegationId: "pickup-diamond",
    confirmMs: 1000,
  });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.item, "diamond");
  assert.equal(result.collected, 2);
  assert.equal(result.pickupObserved, true);
  assert.equal(navigation.requests[0]?.delegationId, "pickup-diamond");
});

test("pickup corrects a cell arrival outside the player's pickup box within the original budget", async (t) => {
  const drop = {
    id: 11, name: "item", type: "object",
    position: { x: 2.1, y: 63, z: 0.5 },
    item: { name: "diamond", count: 1 },
  };
  for (const [label, position, budget, correction] of [
    ["one block above", { x: 2.5, y: 64, z: 0.5 }, 3, true],
    ["far edge of adjacent cell", { x: 3.9, y: 63, z: 0.5 }, 3, true],
    ["adjacent ledge within reach", { x: 3.2, y: 63.5, z: 0.5 }, 3, false],
    ["insufficient budget for correction", { x: 2.5, y: 64, z: 0.5 }, 1, false],
  ] as const) {
    await t.test(label, async () => {
      const body = createCapabilityBody({ position, entities: [drop] });
      const nav = stubNavigation(body);
      const travel = nav.travelTo;
      nav.travelTo = async (request) => {
        if (request.arrival?.kind === "exact") {
          assert.deepEqual(request.target, { kind: "cell", position: { x: 2, y: 63, z: 0 } });
          assert.equal(request.budget?.maxSearchRuns, 2);
          body.setPosition(drop.position);
        }
        const result = await travel(request);
        if (request.arrival?.kind === "exact" || label === "adjacent ledge within reach") {
          setTimeout(() => { body.removeEntity(11); body.addItem("diamond", 1); }, 30);
        }
        return {
          ...result, budget: {
            ...result.budget,
            limits: { ...result.budget.limits, maxSearchRuns: budget },
            remaining: { ...result.budget.remaining, searchRuns: budget - 1 },
          },
        };
      };
      const result = await capabilities(body, nav).pickup({
        entityId: 11, delegationId: "pickup-ledge", confirmMs: 500, budget: { maxSearchRuns: budget },
      });
      assert.equal(result.stopReason, budget === 1 ? "maxSearchRuns" : null, result.summary);
      assert.equal(result.collected, budget === 1 ? 0 : 1, result.summary);
      assert.equal(nav.requests.length, correction ? 2 : 1);
    });
  }
});

test("pickup without an observed disappearance stays partial", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [
      {
        id: 11,
        name: "item",
        type: "object",
        position: { x: 2.5, y: 64, z: 0.5 },
        item: { name: "diamond", count: 2 },
      },
    ],
  });
  const navigation = stubNavigation(body, { moveTo: { x: 2.5, y: 64, z: 0.5 } });
  const result = await capabilities(body, navigation).pickup({
    entityId: 11,
    delegationId: "pickup-stays",
    confirmMs: 500,
  });
  assert.equal(result.status, "partial");
  assert.equal(result.stopReason, "pickup_not_observed");
  assert.equal(result.pickupObserved, false);
});

test("pickup reports an out-of-reach drop if the exact approach also misses it", async () => {
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    entities: [{
      id: 11, name: "item", type: "object",
      position: { x: 0.5, y: 63, z: 0.5 }, item: { name: "diamond", count: 1 },
    }],
  });
  const nav = stubNavigation(body);
  const result = await capabilities(body, nav).pickup({ entityId: 11, delegationId: "missed-drop", confirmMs: 500 });
  assert.equal(nav.requests.length, 2);
  assert.equal(result.stopReason, "pickup_out_of_reach");
  assert.equal(result.pickupObserved, false);
});

test("pickup refuses an unobserved drop or one without item identity", async () => {
  const missing = await capabilities(createCapabilityBody()).pickup({
    entityId: 11,
    delegationId: "pickup-missing",
  });
  assert.equal(missing.status, "blocked");
  assert.equal(missing.stopReason, "drop_not_observed");

  const plain = createCapabilityBody({
    entities: [{ id: 11, name: "item", type: "object", position: { x: 1.5, y: 64, z: 0.5 } }],
  });
  const unknown = await capabilities(plain).pickup({
    entityId: 11,
    delegationId: "pickup-plain",
  });
  assert.equal(unknown.status, "blocked");
  assert.equal(unknown.stopReason, "drop_identity_unknown");
});

test("pickup fails fast with inventory_full when usable slots 9..44 are full and no partial stack exists, but allows stacking into a partial stack", async () => {
  const fullSlots: { slot: number; name: string; count: number }[] = [];
  for (let slot = 9; slot <= 44; slot += 1) {
    fullSlots.push({ slot, name: "cobbled_deepslate", count: 64 });
  }
  const fullBody = createCapabilityBody({
    position: { x: 0.5, y: -56, z: 0.5 },
    slots: fullSlots,
    entities: [
      {
        id: 11,
        name: "item",
        type: "object",
        position: { x: 1.0, y: -56, z: 0.5 },
        item: { name: "diamond", count: 3 },
      },
    ],
  });
  const fullNav = stubNavigation(fullBody, { moveTo: { x: 1.0, y: -56, z: 0.5 } });
  const blocked = await capabilities(fullBody, fullNav).pickup({
    entityId: 11,
    delegationId: "pickup-full",
    confirmMs: 500,
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.stopReason, "inventory_full");
  assert.match(blocked.summary, /slots 9\.\.44/);
  assert.equal(fullNav.requests.length, 0, "must not waste navigation when inventory is full");

  const partialSlots = fullSlots.map((entry) =>
    entry.slot === 36 ? { slot: 36, name: "diamond", count: 1 } : entry
  );
  const partialBody = createCapabilityBody({
    position: { x: 0.5, y: -56, z: 0.5 },
    slots: partialSlots,
    entities: [
      {
        id: 12,
        name: "item",
        type: "object",
        position: { x: 1.0, y: -56, z: 0.5 },
        item: { name: "diamond", count: 2 },
      },
    ],
  });
  const partialNav = stubNavigation(partialBody, {
    moveTo: { x: 1.0, y: -56, z: 0.5 },
    after: () => {
      partialBody.removeEntity(12);
      partialBody.addItem("diamond", 2);
    },
  });
  const stacked = await capabilities(partialBody, partialNav).pickup({
    entityId: 12,
    delegationId: "pickup-partial-stack",
    confirmMs: 1000,
  });
  assert.equal(stacked.status, "completed", stacked.summary);
  assert.equal(stacked.collected, 2);
});

test("a drop without a measured distance is incomplete, not silently absent", () => {
  const snapshot = {
    captureId: "drop-unmeasured",
    snapshotSeq: 1,
    capturedAt: 1,
    sourceId: "fixture",
    sourceEpoch: 1,
    environmentRevision: "env",
    worldIdentity: "ludens:world",
    dimension: "overworld",
    onlineState: "online",
    scope: {
      radius: 16,
      maxEntities: 24,
      maxInventorySlots: 46,
      observations: 1,
      truncated: false,
      domains: [],
    },
    completeness: "complete",
    observations: [
      Object.freeze({
        key: "entity.11.item",
        subject: { kind: "entity", entityId: "11" },
        property: { namespace: "minecraft", name: "entity.item" },
        status: "observed",
        origin: "local_sensor",
        observedAt: 1,
        method: "fixture",
        evidenceRef: "entity.11.item",
        value: {
          type: "json",
          schemaId: "minecraft.inventory_slot.v1",
          value: { name: "diamond", count: 1 },
        },
      }),
    ],
  };
  const result = readDropFacts(
    { body: { captureSnapshot: () => snapshot } } as never,
    { maxDistance: 16 }
  );
  assert.deepEqual(result.drops, []);
  assert.equal(result.unidentifiedEntities, 0);
  assert.equal(result.complete, false);
});

test("visited staircase footprints expose upper shaft entry in extent summary and spatial.query deepest while keeping isolated far points excluded", async () => {
  const hutOrigin: MinecraftFootprintFact = {
    dimension: "overworld",
    position: { x: -102, y: 64, z: -48 },
    visitedAt: 100,
    stale: true,
    fromPriorSession: true,
  };
  // Diagonal staircase descending from (-94, 60, -54) (10m from hutOrigin)
  // down 31 buckets (4 blocks per step, y=60..-60) to (-126, -61, -116) (67m horizontally from hut).
  const stairSteps: MinecraftFootprintFact[] = [];
  for (let i = 0; i <= 30; i += 1) {
    stairSteps.push({
      dimension: "overworld",
      position: {
        x: -94 - i,
        y: 60 - i * 4,
        z: -54 - i * 2,
      },
      visitedAt: 200 + i,
      stale: true,
      fromPriorSession: true,
    });
  }
  const bottom: MinecraftFootprintFact = {
    dimension: "overworld",
    position: { x: -126, y: -61, z: -116 },
    visitedAt: 400,
    stale: true,
    fromPriorSession: true,
  };
  const isolatedFarDeep: MinecraftFootprintFact = {
    dimension: "overworld",
    position: { x: 80, y: -63, z: 80 },
    visitedAt: 500,
    stale: false,
    fromPriorSession: false,
  };

  // 1. Visited extent summary exposes upper entry for connected deep shaft.
  const shaftFootprints = [hutOrigin, ...stairSteps, bottom];
  const extent = summarizeVisitedExtent(shaftFootprints, { dimension: "overworld" });
  assert.ok(extent !== null);
  assert.deepEqual(extent.deepest, bottom);
  assert.deepEqual(extent.deepestEntry, {
    position: { x: -94, y: 60, z: -54 },
    horizontalDistance: 10,
    waypoints: [{ x: -100, y: 36, z: -66 }, { x: -106, y: 12, z: -78 }, { x: -112, y: -12, z: -90 }],
  });
  const extentText = formatVisitedExtentSummary(extent);
  assert.match(extentText, /deepest y=-61 @\(-126,-61,-116\), entry @\(-94,60,-54\) 10m via @\(-100,36,-66\), @\(-106,12,-78\), @\(-112,-12,-90\)\)/);

  // 2. queryDeepestFootprints + spatial.query(mode="deepest") retain connected shaft bottom (h=67.3m > 64m)
  // because its upper entry (-93, 64? -> y > 70 - 8 = 62 -> add mouth at (-93, 63, -54)) is 8m <= 64m from live feet,
  // while excluding isolatedFarDeep (no nearby upper entry).
  const mouthAtSurface: MinecraftFootprintFact = {
    dimension: "overworld",
    position: { x: -93, y: 63, z: -54 },
    visitedAt: 199,
    stale: true,
    fromPriorSession: true,
  };
  const allFootprints = [hutOrigin, mouthAtSurface, ...stairSteps, bottom, isolatedFarDeep];
  const center = { x: -100.5, y: 70, z: -53.5 };
  const deepMatches = queryDeepestFootprints(allFootprints, {
    dimension: "overworld",
    center,
    maxHorizontalDistance: 64,
    limit: 3,
  });
  assert.ok(deepMatches.points.length >= 1);
  assert.deepEqual(deepMatches.points[0]!.position, { x: -126, y: -61, z: -116 });
  assert.deepEqual(deepMatches.points[0]!.upperEntry, {
    position: { x: -93, y: 63, z: -54 },
    horizontalDistance: 8,
    waypoints: [{ x: -100, y: 36, z: -66 }, { x: -106, y: 12, z: -78 }, { x: -112, y: -12, z: -90 }],
  });
  assert.ok(
    deepMatches.points.every((p) => p.position.x !== 80),
    "isolated far point without nearby upper entry must stay excluded"
  );

  const baseBody = createCapabilityBody({
    position: { x: -100.5, y: 70, z: -53.5 },
    blockAt: (x, y, z) => (y <= -62 || y === 69 || (x === -93 && z === -54 && y === 62) ? "stone" : "air"),
  });
  const caps = createMinecraftCapabilities({
    body: {
      ...baseBody,
      readFootprints: () => allFootprints,
    },
    worldGeneration: "generation-1",
  });
  const spatialDeepest = await caps.querySpatial({ mode: "deepest", maxHorizontalDistance: 64 });
  assert.equal(spatialDeepest.status, "completed");
  assert.match(
    spatialDeepest.summary,
    /\(-126,-61,-116\) y=-61 h=66\.9m entry=@\(-93,63,-54\)\(8m\) via @\(-100,36,-66\), @\(-106,12,-78\), @\(-112,-12,-90\) \[dry_solid\] \(prior_session\)/
  );

  // 3. Buried shallow cave (-110, 60, -56) and underground shaft steps (-94, 60, -54), (-96, 64, -51)
  // beneath higher visited hillside ground (y=72) and separated by >7m rock wall from the deep shaft
  // are neither bridged nor selected as surface mouths; instead the true surface collar (-101, 72, -46)
  // is reported without climbing onto the y=78 roof above it.
  const hillySurface: MinecraftFootprintFact[] = [
    { dimension: "overworld", position: { x: -102, y: 64, z: -48 }, visitedAt: 100, stale: true, fromPriorSession: true },
    { dimension: "overworld", position: { x: -109, y: 72, z: -56 }, visitedAt: 110, stale: false, fromPriorSession: false },
    { dimension: "overworld", position: { x: -94, y: 72, z: -54 }, visitedAt: 111, stale: false, fromPriorSession: false },
    { dimension: "overworld", position: { x: -96, y: 72, z: -51 }, visitedAt: 112, stale: false, fromPriorSession: false },
    // Buried shallow dead-end pit beneath y=72 hill (8+ blocks away from real shaft)
    { dimension: "overworld", position: { x: -110, y: 60, z: -56 }, visitedAt: 120, stale: false, fromPriorSession: false },
    { dimension: "overworld", position: { x: -110, y: 52, z: -52 }, visitedAt: 121, stale: false, fromPriorSession: false },
    // True shaft climbing from (-94,60,-54) up to surface collar (-101,72,-46) (3 steps of 4y)
    { dimension: "overworld", position: { x: -96, y: 64, z: -51 }, visitedAt: 196, stale: true, fromPriorSession: true },
    { dimension: "overworld", position: { x: -99, y: 68, z: -48 }, visitedAt: 197, stale: true, fromPriorSession: true },
    { dimension: "overworld", position: { x: -101, y: 72, z: -46 }, visitedAt: 198, stale: true, fromPriorSession: true },
    // Roof visit above collar — BFS must stop at ground collar (-101,72,-46) rather than climbing onto roof
    { dimension: "overworld", position: { x: -101, y: 78, z: -46 }, visitedAt: 199, stale: false, fromPriorSession: false },
    ...stairSteps,
    bottom,
  ];
  const hillyExtent = summarizeVisitedExtent(hillySurface, { dimension: "overworld" });
  assert.ok(hillyExtent?.deepestEntry !== undefined);
  assert.deepEqual(hillyExtent.deepestEntry.position, { x: -101, y: 72, z: -46 });
});

test("formatSpatialMemoryFreshnessNote distinguishes routable restored voxel corridors from strict stale mode", () => {
  for (const tc of [
    {
      label: "default routable restored voxel map",
      input: { restoredVoxelBaseline: true, hasRestoredFacts: true, staleRestoredEvidence: false },
      expected:
        "restored voxel corridors remain routable via move.travel_to (verified live along route; prior-session anchors may have changed while offline); ",
    },
    {
      label: "default restored anchors without voxel baseline",
      input: { restoredVoxelBaseline: false, hasRestoredFacts: true },
      expected: "prior-session anchors may have changed while offline; ",
    },
    {
      label: "fresh current-session memory only",
      input: { restoredVoxelBaseline: false, hasRestoredFacts: false, staleRestoredEvidence: false },
      expected: "",
    },
    {
      label: "strict staleRestoredEvidence=true",
      input: { restoredVoxelBaseline: true, hasRestoredFacts: false, staleRestoredEvidence: true },
      expected: "remembered/restored facts may be stale until re-observed; ",
    },
  ] as const) {
    assert.equal(formatSpatialMemoryFreshnessNote(tc.input), tc.expected, tc.label);
  }
});
