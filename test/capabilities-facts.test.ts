import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { readContractDefinition, validateDataValue } from "@ludensagent/capabilities/validation/contracts";
import { createMinecraftBaseTemplates } from "../src/base/index.ts";
import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { readDropFacts } from "../src/capabilities/facts.ts";
import { matchesSpatialFortressQuery } from "../src/spatial/semantics.ts";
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

function spatialQueryTemplate(body: CapabilityBody, capability: ReturnType<typeof createMinecraftCapabilities>) {
  const { ownerId, ...environment } = body.readEnvironmentIdentity();
  assert.ok(ownerId !== undefined);
  const template = createMinecraftBaseTemplates({
    actions: {
      ...body.actions,
      async moveStep() { assert.fail("read-only spatial.query attempted movement"); },
    },
    capabilities: () => capability,
    environment: () => ({ ...environment, ownerId, worldGeneration: GENERATION }),
  }).find((entry) => entry.implementationId === "minecraft.base.spatial_query");
  assert.ok(template);
  return template;
}

async function readSpatialQueryContract(kind: "input" | "output") {
  const asset: unknown = JSON.parse(await readFile(new URL(
    `../assets/contracts/minecraft-java-1.20.1/spatial-query.${kind}.contract.json`, import.meta.url
  ), "utf8"));
  return readContractDefinition(asset, {
    id: `ludens.minecraft.java.contract.spatial.query.${kind}`, version: "1",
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
  assert.match(result.summary, /red_bed@\(1,64,0\) 1m E \[reachable @\(0,64,0\)\] \[self-placed\]/);
  assert.match(result.summary, /white_bed@\(4,64,0\) 4m E\]/);

  const template = spatialQueryTemplate(body, capability);
  const { output } = await template.invoke({ operationId: "query-bed", inputs, reservedEffects: [] });
  const contract = await readSpatialQueryContract("output");
  validateDataValue(contract.output, output, "spatial.query output");
  assert.ok(output !== null && typeof output === "object" && "anchors" in output);
  assert.deepEqual(output.anchors, result.anchors);
  assert.ok("summary" in output && typeof output.summary === "string");
  assert.match(output.summary, /2 matched.*counts: red_bed=1, white_bed=1/);
});

test("spatial.query distinguishes stronghold and Nether fortress aliases in recorded observations", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const stronghold = ["end_portal_frame", "end_portal", "bookshelf", "spawner"];
  const masonry = ["nether_bricks", "nether_brick_stairs"];
  const observed = [...stronghold, ...masonry];
  await memory.ingestSnapshot(snapshotOf(observed.map((label, x) => blockObservation({ x, y: 64, z: 0 }, label))));
  const body = createCapabilityBody({ worldIdentity: ADAPTER_WORLD_IDENTITY });
  const capability = createMinecraftCapabilities({ body, spatial: memory, worldGeneration: GENERATION });

  for (const { query, fortress, matches } of [
    ...["stronghold", "strongholds", "末地要塞", "附近的末地要塞"].map((query) =>
      ({ query, fortress: false, matches: stronghold })),
    ...["fortress", "下界要塞", "要塞", "堡垒"].map((query) =>
      ({ query, fortress: true, matches: [...masonry, "spawner"] })),
    { query: "末地要塞和下界要塞", fortress: true, matches: observed },
  ]) {
    assert.equal(matchesSpatialFortressQuery(query), fortress, query);
    const result = await capability.querySpatial({ query });
    assert.equal(result.status, "completed", result.summary);
    assert.deepEqual(new Set(result.anchors.map(({ label }) => label)), new Set(matches), query);
  }

  const resources = await capability.querySpatial({ query: "末地要塞", category: "resource" });
  assert.deepEqual(new Set(resources.anchors.map(({ label }) => label)), new Set(["bookshelf", "spawner"]));
  assert.doesNotMatch(resources.summary, /0 direct matches for:/);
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
  const diamonds = Array.from({ length: 65 }, (_, i) =>
    blockObservation({ x: -i - 1, y: 64, z: 0 }, "diamond_ore")
  );
  const logs = [1, 2, 3].map((x) => blockObservation({ x, y: 64, z: 0 }, "oak_log"));
  const portal = [0, 1].map((z) => blockObservation({ x: 194, y: 64, z }, "obsidian"));
  const chest = blockObservation({ x: 195, y: 64, z: 0 }, "chest");
  assert.equal((await memory.ingestSnapshot(snapshotOf([...diamonds, ...logs, ...portal, chest]))).accepted, 71);

  for (const [label, center, summaryOffset, noteOffset] of [
    ["diamond_ore", { x: 1.5, y: 76.5, z: -1.5 }, /12.3m SW -12y/, undefined],
    ["oak_log", { x: 1.5, y: 60.5, z: 0.5 }, /4m \+4y/, /span 3x1x1m, \+4y\); area reference only/],
    ["oak_log", { x: 0.5, y: 65.5, z: -0.5 }, /1.7m SE -1y/, /span 3x1x1m, SE -1y\); area reference only/],
  ] as const) {
    const relative = await capability.querySpatial({ query: label, center, limit: 1 });
    assert.match(relative.summary, summaryOffset, label);
    if (noteOffset !== undefined) assert.match(relative.anchors[0]?.note ?? "", noteOffset, label);
  }

  const inputs = { query: "observed", limit: 3 } as const;
  const all = await capability.querySpatial(inputs);
  assert.equal(all.anchors.length, 3);
  assert.equal(all.truncated, true);
  assert.match(all.summary, /68 matched.*counts: diamond_ore=65, chest=1, oak_log=1, obsidian=1/);

  const resources = await capability.querySpatial({ ...inputs, category: "resource" });
  assert.match(resources.summary, /67 matched.*counts: diamond_ore=65, oak_log=1, obsidian=1;/);
  const diamond = resources.anchors.find(({ label }) => label === "diamond_ore");
  assert.ok(diamond);
  assert.deepEqual(diamond.position, { x: -1, y: 64, z: 0 });
  assert.equal(diamond.samplePosition, undefined);
  assert.equal(diamond.precision, undefined);
  assert.equal(diamond.observedCount, 1);
  assert.match(resources.summary, /diamond_ore@\(-1,64,0\)/);

  const oak = resources.anchors.find(({ label }) => label === "oak_log");
  assert.ok(oak);
  assert.ok(!("position" in oak));
  assert.equal(oak.precision, "approximate");
  assert.deepEqual(oak.approximateCenter, { x: 1, y: 64, z: 0 });
  assert.deepEqual(oak.samplePosition, { x: 1, y: 64, z: 0 });
  const obsidian = (await capability.querySpatial({ query: "obsidian" })).anchors[0];
  assert.equal(obsidian?.approximateRadius, 6);
  assert.equal(obsidian?.position, undefined);
  assert.deepEqual(obsidian?.samplePosition, { x: 194, y: 64, z: 0 });
  assert.equal(oak.approximateRadius, 16);
  assert.equal(oak.observedCount, 3);
  assert.equal(oak.patchCount, 3);
  assert.deepEqual(oak.span, { x: 3, y: 1, z: 1 });
  assert.match(oak.note ?? "", /~3 observed cells.*area reference only/);
  assert.match(resources.summary, /oak_log~near\(1,64,0\)±16m\[patch=3, span 3x1x1m\]/);
  assert.match(resources.summary, /obsidian~near\(194,64,0\)±6m\[vein=2, span 1x1x2m\]/);
  assert.match(resources.summary, /samplePosition=\(x,y,z\).*do NOT pass approximateCenter to block\.mine\/container\.open/);

  const containers = await capability.querySpatial({ ...inputs, category: "container" });
  assert.equal(containers.anchors.length, 1);
  assert.equal(containers.truncated, false);
  assert.deepEqual(containers.anchors[0]?.position, { x: 195, y: 64, z: 0 });
  assert.equal(containers.anchors[0]?.precision, undefined);
  assert.match(containers.summary, /1 matched.*counts: chest=1$/);

  const bounded = await capability.querySpatial({ ...inputs, category: "resource", maxDistance: 4 });
  assert.equal(bounded.anchors.length, 3);
  assert.equal(bounded.truncated, true);
  assert.match(bounded.summary, /5 matched.*counts: diamond_ore=4, oak_log=1;/);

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
  assert.match(fallback.summary, /at least 64 matched.*counts: diamond_ore>=61, chest>=1, oak_log>=1, obsidian>=1;/);

  const extraOres = Array.from({ length: 33 }, (_, i) =>
    blockObservation({ x: 200 + i, y: 64, z: 0 }, `a${String(i).padStart(2, "0")}_ore`)
  );
  await memory.ingestSnapshot(snapshotOf(extraOres));
  const partial = await capability.querySpatial({ ...inputs, category: "resource" });
  assert.match(partial.summary, /100 matched.*counts: diamond_ore=65, a00_ore=1, a01_ore=1/);
});

test("spatial.query distinguishes isolated blocks from fortress patches and filters by observed count", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const body = createCapabilityBody({
    position: { x: 0.5, y: 64.5, z: 0.5 },
    worldIdentity: ADAPTER_WORLD_IDENTITY,
  });
  const isolated = Array.from({ length: 65 }, (_, i) =>
    blockObservation({ x: 20 * i, y: 64, z: 0 }, "nether_bricks")
  );
  const fortress = Array.from({ length: 24 }, (_, i) => blockObservation({
    x: 1_400 + Math.floor(i / 4), y: 64 + Math.floor(i / 2) % 2, z: i % 2,
  }, "nether_bricks"));
  assert.equal((await memory.ingestSnapshot(snapshotOf([...isolated, ...fortress]))).accepted, 89);

  const capability = createMinecraftCapabilities({ body, spatial: memory, worldGeneration: GENERATION });
  const inputs = { category: "resource", query: "nether_bricks", limit: 2 } as const;
  const all = await capability.querySpatial({ ...inputs, minCount: 1 });
  assert.equal(all.status, "completed", all.summary);
  assert.equal(all.truncated, true);
  assert.match(all.summary, /66 matched/);
  assert.match(all.summary, /nether_bricks~near\(0,64,0\)±16m\[single=1, 1x1x1m\]/);
  assert.match(all.summary, /nether_bricks~near\(1400,64,0\)±16m\[patch=24, span 6x2x2m\]/);

  const explicitTwelve = await capability.querySpatial({ category: "resource", query: "nether_bricks", limit: 12 });
  assert.equal(explicitTwelve.anchors.length, 12);
  assert.equal((explicitTwelve.summary.match(/nether_bricks~near\(/g) ?? []).length, 12);
  assert.doesNotMatch(explicitTwelve.summary, /\+\d+ more\]/);

  const defaultSixteen = await capability.querySpatial({ category: "resource", query: "nether_bricks" });
  assert.equal(defaultSixteen.anchors.length, 16);
  assert.equal((defaultSixteen.summary.match(/nether_bricks~near\(/g) ?? []).length, 8);
  assert.match(defaultSixteen.summary, /\+8 more\]/);

  const minCount = 6;
  const filtered = await capability.querySpatial({ ...inputs, minCount });
  assert.equal(filtered.status, "completed", filtered.summary);
  assert.equal(filtered.truncated, false);
  assert.deepEqual(filtered.anchors.map(({ approximateCenter, observedCount, span }) =>
    ({ approximateCenter, observedCount, span })), [
    { approximateCenter: { x: 1_400, y: 64, z: 0 }, observedCount: 24, span: { x: 6, y: 2, z: 2 } },
  ]);
  assert.match(filtered.summary, /1 matched.*counts: nether_bricks=1;/);
  assert.equal((await capability.querySpatial({ ...inputs, minCount: 4096 })).anchors.length, 0);

  const legacy = createMinecraftCapabilities({
    body,
    worldGeneration: GENERATION,
    spatial: {
      ...memory,
      async searchAnchors({ minCount, ...query }, context) {
        assert.equal(minCount, 6);
        const { anchors, truncated, totalMatched, labelCounts, diagnostics } =
          await memory.searchAnchors(query, context);
        return { anchors, truncated, totalMatched, labelCounts, diagnostics };
      },
    },
  });
  const fallback = await legacy.querySpatial({ ...inputs, minCount });
  assert.deepEqual(fallback.anchors, filtered.anchors);
  assert.match(fallback.summary, /at least 1 matched \(truncated\).*counts: nether_bricks>=1;/);

  const template = spatialQueryTemplate(body, capability);
  const [inputContract, outputContract] = await Promise.all([
    readSpatialQueryContract("input"), readSpatialQueryContract("output"),
  ]);
  for (const [minimum, expected] of [[1, all], [6, filtered]] as const) {
    const templateInputs = { ...inputs, minCount: minimum };
    assert.equal(template.validateInputs?.(templateInputs).ok, true);
    validateDataValue(inputContract.input, templateInputs, "spatial.query input");
    const { output } = await template.invoke({
      operationId: `query-fortress-${minimum}`, inputs: templateInputs, reservedEffects: [],
    });
    validateDataValue(outputContract.output, output, "spatial.query output");
    assert.ok(output !== null && typeof output === "object" &&
      "anchors" in output && "status" in output && "truncated" in output);
    assert.equal(output.status, "completed");
    assert.equal(output.truncated, expected.truncated);
    assert.deepEqual(output.anchors, expected.anchors);
  }

  for (const invalid of [0, 1.5, 4097, Number.NaN]) {
    const invalidInputs = { ...inputs, minCount: invalid };
    const rejected = await capability.querySpatial(invalidInputs);
    assert.equal(rejected.status, "rejected", String(invalid));
    assert.equal(rejected.stopReason, "invalid_input", String(invalid));
    assert.match(rejected.summary, /minCount must be an integer between 1 and 4096/, String(invalid));
    assert.equal(template.validateInputs?.(invalidInputs).ok, false, String(invalid));
    assert.throws(
      () => validateDataValue(inputContract.input, invalidInputs, "spatial.query input"),
      { name: "SkillValidationFailure" },
      String(invalid)
    );
  }
});

test("filtered queries report reachable and bounded frontier endpoints through the Base contract", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const feet = { x: 0.5, y: 64, z: 0.5 };
  const body = createCapabilityBody({ position: feet, worldIdentity: ADAPTER_WORLD_IDENTITY });
  const corridor = Array.from({ length: 8 }, (_, x) =>
    Array.from({ length: 10 }, (_, dy) => {
      const y = 59 + dy;
      const name = y <= 63 || x === 7 ? "stone" : "air";
      return {
        ...blockObservation({ x, y, z: 0 }, name),
        value: { type: "json" as const, schemaId: "minecraft.block_state.v1", value: { name } },
      };
    })
  ).flat();
  await memory.ingestSnapshot(snapshotOf([
    ...corridor,
    blockObservation({ x: 4, y: 64, z: 1 }, "diamond_ore"),
    blockObservation({ x: 12, y: 64, z: 0 }, "furnace"),
  ]));
  const now = () => 1_700_000_000_000;
  const capability = createMinecraftCapabilities({ body, spatial: memory, worldGeneration: GENERATION, now });
  const template = spatialQueryTemplate(body, capability);
  const contract = await readSpatialQueryContract("output");
  for (const [query, expectedStatus, summaryPattern] of [
    ["diamond_ore", "reachable", /\[reachable @\(\d+,64,0\)\]/],
    ["furnace", "frontier", /\[frontier=@\(6,64,0\) rem=6m\]/],
  ] as const) {
    const result = await capability.querySpatial({ query });
    assert.equal(result.anchors[0]?.nearestFrontier?.status, expectedStatus, result.summary);
    assert.match(result.summary, summaryPattern);
    const { output } = await template.invoke({ operationId: query, inputs: { query }, reservedEffects: [] });
    validateDataValue(contract.output, output, "spatial.query output");
    assert.ok(output !== null && typeof output === "object" && "anchors" in output);
    assert.deepEqual(output.anchors, result.anchors);
  }

  for (const retrySucceeds of [true, false]) {
    const prepareCaps: (number | undefined)[] = [];
    const capabilityWithPrepareError = createMinecraftCapabilities({
      body, worldGeneration: GENERATION, now, spatial: {
        ...memory,
        async searchRouteCandidate(request) {
          const cap = request.budget?.maxPrepareSections;
          prepareCaps.push(cap);
          if (cap !== 0 || !retrySucceeds) throw new Error("prepare failed");
          return memory.searchRouteCandidate(request);
        },
      },
    });
    const result = await capabilityWithPrepareError.querySpatial({ query: "furnace" });
    assert.deepEqual(prepareCaps, [48, 0]);
    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.anchors[0]?.nearestFrontier?.status, retrySucceeds ? "frontier" : undefined);
  }

  const controller = new AbortController();
  const cancelled = createMinecraftCapabilities({
    body, worldGeneration: GENERATION, now, spatial: {
      ...memory,
      async searchRouteCandidate(request) {
        assert.equal(request.signal, controller.signal);
        controller.abort();
        return memory.searchRouteCandidate(request);
      },
    },
  });
  const result = await cancelled.querySpatial({ query: "furnace", signal: controller.signal });
  assert.equal(result.status, "cancelled", result.summary);
  assert.equal(result.stopReason, "cancelled");
  assert.deepEqual(result.anchors, []);
});

test("gather's missing-target diagnostic distinguishes remembered patches from exact coordinates", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  assert.equal((await memory.ingestSnapshot(snapshotOf([
    blockObservation({ x: 4, y: 63, z: 0 }, "diamond_ore"),
    blockObservation({ x: 5, y: 63, z: 0 }, "oak_log"),
    blockObservation({ x: 5, y: 64, z: 0 }, "oak_log"),
  ]))).accepted, 3);
  const body = createCapabilityBody({
    position: { x: 0.5, y: 63, z: 0.5 },
    worldIdentity: ADAPTER_WORLD_IDENTITY,
  });
  const capability = createMinecraftCapabilities({ body, spatial: memory, worldGeneration: GENERATION });
  for (const { block, hint } of [
    { block: "diamond_ore", hint: /previously observed in spatial memory.*: \(4,63,0\)/ },
    { block: "oak_log", hint: /previously observed in spatial memory.*: ~near\(5,63,0\)±16m/ },
  ]) {
    const result = await capability.gather({
      block,
      count: 1,
      maxRadius: 16,
      authorization: { edit: true, maxActions: 8 },
    });
    assert.equal(result.status, "blocked", block);
    assert.equal(result.stopReason, "no_observed_target", block);
    assert.match(result.summary, /direct line of sight/, block);
    assert.match(result.summary, hint, block);
  }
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
  assert.match(missing.summary, /not currently visible within 32m/);
  assert.match(missing.summary, /occluded behind terrain\/foliage/);
  assert.match(missing.summary, /compare your inventory count/);
  assert.doesNotMatch(missing.summary, /it may already have been auto-collected/i);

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

test("pickup widens live snapshot capture radius from budget.maxDistance and keeps drop_not_observed factual", async () => {
  const cases = [
    { label: "default budget uses 32m radius", maxDistance: undefined, expectedRadius: 32, dropX: 20.5, found: true },
    { label: "small maxDistance clamps up to 16m floor", maxDistance: 8, expectedRadius: 16, dropX: 14.5, found: true },
    { label: "explicit maxDistance=20 captures 19m drop", maxDistance: 20, expectedRadius: 20, dropX: 19.5, found: true },
    { label: "large maxDistance clamps to 64m cap", maxDistance: 80, expectedRadius: 64, dropX: 50.5, found: true },
    { label: "drop outside requested 20m radius reports factual 20m bound", maxDistance: 20, expectedRadius: 20, dropX: 25.5, found: false },
  ] as const;

  for (const row of cases) {
    const captureCalls: Array<{ readonly radius?: number; readonly maxEntities?: number } | undefined> = [];
    const baseBody = createCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      entities: [
        {
          id: 42,
          name: "item",
          type: "object",
          position: { x: row.dropX, y: 64, z: 0.5 },
          item: { name: "ender_eye", count: 1 },
        },
      ],
    });
    const body = {
      ...baseBody,
      captureSnapshot(options?: { readonly radius?: number; readonly maxEntities?: number }) {
        captureCalls.push(options);
        const snap = baseBody.captureSnapshot(options);
        const limit = options?.radius ?? 16;
        if (Math.abs(row.dropX - 0.5) <= limit) return snap;
        // Strip entities beyond the requested capture radius to exercise real filtering.
        return {
          ...snap,
          observations: snap.observations.filter(
            (obs) => !(obs.subject.kind === "entity" && obs.subject.entityId === "42")
          ),
        };
      },
    };
    const nav = stubNavigation(baseBody, {
      moveTo: { x: row.dropX, y: 64, z: 0.5 },
      after: () => {
        baseBody.removeEntity(42);
        baseBody.addItem("ender_eye", 1, 36);
      },
    });
    const result = await capabilities(body, nav).pickup({
      entityId: 42,
      delegationId: `pickup-radius-${row.label}`,
      confirmMs: 500,
      ...(row.maxDistance === undefined ? {} : { budget: { maxDistance: row.maxDistance } }),
    });
    assert.ok(captureCalls.length >= 1, row.label);
    for (const call of captureCalls) {
      assert.deepEqual(call, { radius: row.expectedRadius, maxEntities: 128 }, row.label);
    }
    if (row.found) {
      assert.equal(result.status, "completed", `${row.label}: ${result.summary}`);
      assert.equal(result.collected, 1, row.label);
      assert.equal(nav.requests.length, 1, row.label);
    } else {
      assert.equal(result.status, "blocked", row.label);
      assert.equal(result.stopReason, "drop_not_observed", row.label);
      assert.match(result.summary, new RegExp(`within ${row.expectedRadius}m`), row.label);
      assert.match(result.summary, /occluded behind terrain\/foliage/, row.label);
      assert.equal(nav.requests.length, 0, row.label);
    }
  }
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

  const treadFloors = new Set(stairSteps.map(({ position: { x, y, z } }) => `${x},${y - 1},${z}`));
  const baseBody = createCapabilityBody({
    position: { x: -100.5, y: 70, z: -53.5 },
    blockAt: (x, y, z) => (y <= -62 || y === 69 || treadFloors.has(`${x},${y},${z}`) || (x === -93 && z === -54 && y === 62) ? "stone" : "air"),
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
  assert.match(
    spatialDeepest.summary,
    /underground visited \(y<=40\): x=-126\.\.80 z=-116\.\.80 y=-63\.\.40 \(206x196m, 25\+ visited; deep y<0: x=-126\.\.80 z=-116\.\.80, 206x196m\)/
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

test("inspectBox keeps single-cell stations, shulker boxes, beds, and bookshelves in topSolids ahead of bulk terrain", () => {
  const bulkTypes = [
    "stone",
    "cobblestone",
    "dirt",
    "granite",
    "diorite",
    "andesite",
    "deepslate",
  ] as const;
  const blocks = new Map<string, string>();
  bulkTypes.forEach((name, row) => {
    for (let dx = 0; dx < 3; dx += 1) {
      blocks.set(`${2 + dx},63,${row - 3}`, name);
    }
  });
  blocks.set("2,64,-2", "anvil");
  blocks.set("2,64,-1", "enchanting_table");
  blocks.set("2,64,0", "blue_shulker_box");
  blocks.set("2,64,1", "bookshelf");
  blocks.set("2,64,2", "red_bed");

  const body = createCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => blocks.get(`${x},${y},${z}`) ?? "air",
  });
  const result = capabilities(body).inspectBox({
    min: { x: 2, y: 63, z: -3 },
    max: { x: 4, y: 64, z: 3 },
    includeProperties: false,
  });
  assert.equal(result.status, "completed", result.summary);
  for (const notable of ["anvilx1@(2,64,-2)", "enchanting_tablex1@(2,64,-1)", "blue_shulker_boxx1@(2,64,0)", "bookshelfx1@(2,64,1)", "red_bedx1@(2,64,2)"]) {
    assert.ok(result.summary.includes(notable), `expected ${notable} in ${result.summary}`);
  }
});
