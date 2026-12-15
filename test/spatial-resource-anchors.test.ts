import assert from "node:assert/strict";
import test from "node:test";

import { PersistentFactStore } from "@ludensagent/minecraft-3d-memory";
import { openSpatialSession } from "@ludensagent/minecraft-3d-memory/storage/sqlite";

import { createSpatialFactsBridge } from "@ludensagent/cognitive-resources/spatial";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { readSpatialVisionCell } from "../src/spatial/memory.ts";
import { ResourcePatchIndex, packPatchOffsets, unpackPatchOffsets } from "../src/spatial/resource-patches.ts";
import {
  findUnmatchedExplicitQueryTargets,
  isExplicitStructuralBulkQuery,
  isResourceAnchorBlock,
  resourceMergeRadius,
} from "../src/spatial/semantics.ts";
import { createCapabilityBody } from "./fixtures/capability-body.ts";

import {
  actionResult,
  blockObservation,
  contextFor,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

test("stair patch notes expose the closest remembered blocks at both ends of a slope", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const context = contextFor(memory, "the_nether");
  const label = "nether_brick_stairs";
  await memory.ingestSnapshot(snapshotOf([
    blockObservation({ x: -139, y: 70, z: -227 }, label),
    blockObservation({ x: -139, y: 67, z: -227 }, label),
    blockObservation({ x: -140, y: 67, z: -227 }, label),
    blockObservation({ x: -139, y: 74, z: -226 }, label),
    blockObservation({ x: -140, y: 74, z: -226 }, label),
    blockObservation({ x: 1, y: 67, z: 0 }, label),
    blockObservation({ x: 2, y: 67, z: 0 }, label),
    blockObservation({ x: 21, y: 67, z: 0 }, label),
    blockObservation({ x: 22, y: 68, z: 0 }, label),
  ], { dimension: "the_nether" }));

  const cases = [
    { name: "equal distances break ties by coordinates", center: [-139, 67.5, -226.5],
      expected: "stairEndpoints: bottom=(-140,67,-227) -> top=(-140,74,-226)" },
    { name: "each endpoint uses the nearest block at its elevation", center: [-138.5, 67.5, -226.5],
      expected: "stairEndpoints: bottom=(-139,67,-227) -> top=(-139,74,-226)" },
    { name: "flat stairs", center: [1.5, 67.5, 0.5], expected: undefined },
    { name: "one block of relief", center: [21.5, 67.5, 0.5], expected: undefined },
  ];
  for (const { name, center, expected } of cases) {
    const result = await memory.searchAnchors({ scope: context.spatialScope, query: label, center }, context);
    const note = result.anchors[0]?.note;
    assert.ok(note, name);
    assert.equal(
      note.split("; ").find((part) => part.startsWith("stairEndpoints:")),
      expected,
      name,
    );
    if (expected !== undefined) {
      assert.ok(note.includes(`; ${expected}; area reference only — samplePosition=`), name);
    }
  }
});

test("only visible and action-confirmed blocks create resource and station anchors", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  const context = contextFor(memory);
  const search = () => memory.searchAnchors({ scope: context.spatialScope }, context);
  await assert.rejects(search, { code: "provider_unavailable" });
  await memory.initialize();
  const visible = [
    ["sugar_cane", "resource"],
    ["soul_sand", "resource"],
    ["crimson_stem", "resource"],
    ["nether_brick_fence", "resource"],
    ["diamond_block", "resource"],
    ["lectern", "station"],
    ["water_cauldron", "station"],
    ["lodestone", "station"],
    ["lava", "resource"],
  ] as const;
  const bulk = [
    "stone", "deepslate", "cobblestone", "granite", "diorite", "andesite", "tuff",
    "netherrack", "basalt", "blackstone", "end_stone", "dirt", "grass_block", "sand",
    "red_sand", "water", "oak_leaves", "short_grass",
  ];
  const contact = { x: 2, y: 64, z: 2 };
  const samples = [
    ...[...visible.map(([label]) => label), ...bulk].map((name, x) =>
      blockObservation({ x, y: 64, z: 0 }, name)),
    blockObservation({ x: 0, y: 64, z: 2 }, "spawner", { origin: "local_sensor" }),
    blockObservation({ x: 1, y: 64, z: 2 }, "bell", { origin: "local_sensor" }),
    blockObservation(contact, "clay", { origin: "local_sensor", key: "world.support_block" }),
    blockObservation({ x: 3, y: 64, z: 2 }, "beacon", { origin: "local_sensor", key: "world.body_cell_block" }),
  ];
  assert.equal((await memory.ingestSnapshot(snapshotOf(samples))).accepted, samples.length);
  for (const [x, name] of ["gold_block", "beacon"].entries()) {
    const added = await memory.ingestActionResult(actionResult({
      actionId: `place-${name}`,
      actionType: "place_cell",
      target: { position: { x, y: 64, z: 3 } },
      observedEffects: [{
        kind: "block.identity",
        target: `${x},64,3`,
        observed: { name },
        source: "readback",
        observedAt: BASE_TIME + 2,
      }],
    }));
    assert.equal(added.accepted, 1, JSON.stringify(added));
  }
  assert.deepEqual((await search()).anchors.map(({ label, category }) => [label, category]).sort(), [
    ...visible,
    ["gold_block", "resource"],
    ["beacon", "station"],
  ].sort());
  assert.equal((await search()).anchors.find(({ label }) => label === "beacon")?.origin, "self_placed");

  const placed = await memory.searchAnchors({ scope: contextFor(memory).spatialScope, query: "self_placed" }, contextFor(memory));
  assert.deepEqual(placed.anchors.map(({ label }) => label).sort(), ["beacon"]);

  const observedAt = BASE_TIME + 10;
  const rescanned = await memory.ingestSnapshot(snapshotOf([
    blockObservation({ x: 0, y: 64, z: 0 }, "sugar_cane", { origin: "local_sensor", observedAt }),
    blockObservation({ x: 5, y: 64, z: 0 }, "lectern", { origin: "local_sensor", observedAt, key: "world.support_block" }),
    blockObservation({ x: 6, y: 64, z: 0 }, "air", { origin: "local_sensor", observedAt }),
    blockObservation(contact, "clay", { origin: "local_sensor", observedAt, key: "world.support_block" }),
    blockObservation(contact, "clay", { observedAt }),
  ], { capturedAt: observedAt }));
  assert.equal(rescanned.accepted, 4, JSON.stringify(rescanned));
  const rescannedAnchors = (await search()).anchors;
  for (const label of ["sugar_cane", "lectern"]) {
    assert.equal(rescannedAnchors.find((anchor) => anchor.label === label)?.observedAt, BASE_TIME, label);
  }
  assert.ok(!rescannedAnchors.some(({ label }) => label === "water_cauldron"));
  assert.equal(rescannedAnchors.find(({ label }) => label === "clay")?.observedAt, observedAt);

  const mined = await memory.ingestActionResult(actionResult({
    actionId: "mine-gold",
    target: { position: { x: 0, y: 64, z: 3 } },
    observedEffects: [{
      kind: "block.identity",
      target: "0,64,3",
      observed: { name: "air" },
      source: "readback",
      observedAt: BASE_TIME + 20,
    }],
  }));
  assert.equal(mined.accepted, 1, JSON.stringify(mined));
  assert.ok(!(await search()).anchors.some(({ label }) => label === "gold_block"));
});

test("only Nether tree stems qualify as resource anchors", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const stems = [
    "melon_stem", "attached_melon_stem", "pumpkin_stem", "attached_pumpkin_stem", "mushroom_stem",
    "warped_stem", "crimson_stem", "stripped_warped_stem", "stripped_crimson_stem",
  ];
  const observed = await memory.ingestSnapshot(snapshotOf(stems.map((label, x) =>
    blockObservation({ x, y: 64, z: 0 }, label)
  )));
  assert.equal(observed.accepted, stems.length);
  const context = contextFor(memory);
  const result = await memory.searchAnchors({ scope: context.spatialScope, category: "resource" }, context);
  assert.deepEqual(result.anchors.map(({ label, approximateRadius }) => [label, approximateRadius]), [
    ["warped_stem", 16], ["crimson_stem", 16], ["stripped_warped_stem", 16], ["stripped_crimson_stem", 16],
  ]);
});

test("bilingual search matches unspaced phrases and preserves the original lexical tokens", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const labels = [
    "iron_ore", "deepslate_iron_ore", "oak_log", "nether_portal", "end_portal",
    "sugar_cane", "soul_sand", "nether_bricks", "nether_brick_stairs", "spawner",
    "gold_block", "crafting_table", "red_bed", "carrots", "wheat", "bell", "pointed_dripstone",
    "purple_shulker_box", "chest", "trapped_chest", "barrel", "ender_chest", "furnace", "respawn_anchor",
  ];
  const seeded = await memory.ingestSnapshot(snapshotOf(
    labels.map((label, x) => blockObservation({ x, y: 64, z: 0 }, label))
  ));
  assert.equal(seeded.accepted, labels.length, JSON.stringify(seeded));
  const context = contextFor(memory);
  const cases = [
    ["旧铁矿", ["iron_ore", "deepslate_iron_ore"]],
    ["找下界传送门位置", ["nether_portal", "end_portal"]],
    ["甘蔗", ["sugar_cane"]],
    ["附近有没有甘蔗", ["sugar_cane"]],
    ["REEDS", ["sugar_cane"]],
    ["灵魂沙", ["soul_sand"]],
    ...["下界砖 要塞", "fortress"].map((query) => [query, [
      "nether_bricks", "nether_brick_stairs", "spawner", "chest", "trapped_chest", "barrel",
      "purple_shulker_box", "ender_chest", "furnace",
    ]] as const),
    ["crops", ["carrots", "wheat", "sugar_cane"]],
    ["金块", ["gold_block"]],
    ["工作台", ["crafting_table"]],
    ["床", ["red_bed"]],
    ["床和矿床", ["red_bed"]],
    ["IRON_ORE 铁矿 矿床 河床 岩床 海床 机床 苗床", ["iron_ore", "deepslate_iron_ore"]],
    ["铁矿 矿床", ["iron_ore", "deepslate_iron_ore"]],
    ["钟", ["bell"]],
    ["钟乳石", ["pointed_dripstone"]],
    ["潜影盒", ["purple_shulker_box"]],
    ["箱子", ["chest", "trapped_chest", "barrel", "purple_shulker_box", "ender_chest"]],
    ["储物箱", ["chest", "trapped_chest", "barrel", "purple_shulker_box", "ender_chest"]],
    ["重生锚", ["respawn_anchor"]],
    ["牛", []],
    ["?", []],
    ["牛羊牧场", []],
    ["cow 牛 牛羊 动物 牧场", []],
    ["   ", labels],
  ] as const;
  for (const [query, expected] of cases) {
    const { anchors, totalMatched } = await memory.searchAnchors({ scope: context.spatialScope, query, limit: 64 }, context);
    assert.deepEqual(anchors.map(({ label }) => label).sort(), [...expected].sort(), query);
    assert.equal(totalMatched, expected.length, query);
  }
  const portals = await memory.searchAnchors({ scope: context.spatialScope, query: "portal" }, context);
  assert.deepEqual(portals.anchors.map(({ category }) => category), ["place", "place"]);
});

test("specific resource phrases narrow broad anchor matches", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const labels = [
    "iron_ore", "deepslate_iron_ore", "deepslate_lapis_ore", "copper_ore", "nether_quartz_ore",
    "oak_log", "birch_log", "dark_oak_log", "gold_ore", "gold_block", "chest", "barrel",
    "ancient_debris", "netherite_block",
  ];
  await memory.ingestSnapshot(snapshotOf(labels.map((label, x) =>
    blockObservation({ x, y: 64, z: 0 }, label)
  )));
  const context = contextFor(memory);
  const iron = ["iron_ore", "deepslate_iron_ore"];
  const ores = [...iron, "deepslate_lapis_ore", "copper_ore", "nether_quartz_ore", "gold_ore"];
  const oak = ["oak_log", "dark_oak_log"];
  for (const [query, expected] of [
    ["iron_ore deepslate_iron_ore 铁矿点 最近", iron],
    ["iron ore deepslate iron ore 铁矿石 位置", iron],
    ["oak log", oak],
    ["橡木原木", oak],
    ["dark oak wood", ["dark_oak_log"]],
    ["nether quartz ore", ["nether_quartz_ore"]],
    ["iron_ore resource", iron],
    ["observed iron_ore", iron],
    ["chest container", ["chest"]],
    ["gold block", ["gold_block"]],
    ["netherite", ["ancient_debris", "netherite_block"]],
    ["下界合金", ["ancient_debris", "netherite_block"]],
    ["debris", ["ancient_debris"]],
    ["矿石", ores],
    ["附近有什么矿点", ores],
    ["ores", ores],
    ["logs", [...oak, "birch_log"]],
    ["resource", labels.filter((label) => label !== "chest" && label !== "barrel")],
    ["container", ["chest", "barrel"]],
  ] as const) {
    const { anchors, totalMatched } = await memory.searchAnchors({ scope: context.spatialScope, query, limit: 64 }, context);
    assert.deepEqual(anchors.map(({ label }) => label).sort(), [...expected].sort(), query);
    assert.equal(totalMatched, expected.length, query);
  }
});

test("nearby restored anchors survive the result limit and filters apply before counting", async (t) => {
  const first = await createSpatialHarness();
  const memory = createMinecraftSpatialMemory(first.config);
  t.after(async () => {
    await memory.close();
    await first.dispose();
  });
  await first.memory.initialize();
  const ore = await first.memory.ingestSnapshot(snapshotOf([
    blockObservation({ x: 8, y: 64, z: 0 }, "iron_ore"),
  ]));
  assert.equal(ore.accepted, 1, JSON.stringify(ore));
  assert.equal((await first.memory.checkpoint()).factsCommitted, true);
  assert.equal((await first.memory.close()).completed, true);

  await memory.initialize();
  const fresh = Array.from({ length: 70 }, (_, index) =>
    blockObservation({ x: 200 + index * 20, y: 64, z: 0 }, "oak_log", { observedAt: BASE_TIME + index + 1 })
  );
  assert.equal((await memory.ingestSnapshot(snapshotOf(fresh, { capturedAt: BASE_TIME + 70 }))).accepted, 70);
  const context = contextFor(memory);
  const scope = context.spatialScope;
  const center = [0.5, 64.5, 0.5];
  const centered = await memory.searchAnchors({ scope, center, limit: 64 }, context);
  assert.equal(centered.anchors.length, 64);
  assert.equal(centered.totalMatched, 71);
  assert.equal(centered.anchors[0]?.label, "iron_ore");
  assert.equal(centered.anchors[0]?.stale, true);
  assert.deepEqual(centered.anchors[1]?.coordinates, [200, 64, 0]);
  const centerless = await memory.searchAnchors({ scope, limit: 64 }, context);
  assert.equal(centerless.anchors.length, 64);
  assert.equal(centerless.anchors.filter(({ label, stale }) => label === "oak_log" && !stale).length, 63);
  assert.deepEqual(centerless.anchors.map(({ label }) => label).slice(0, 3), ["oak_log", "iron_ore", "oak_log"]);
  assert.deepEqual(centerless.anchors[0]?.coordinates, [1580, 64, 0]);

  const observedAt = BASE_TIME + 100;
  const added = await memory.ingestSnapshot(snapshotOf([
    blockObservation({ x: -8, y: 64, z: 0 }, "iron_block", { observedAt }),
    blockObservation({ x: 4, y: 64, z: 0 }, "gold_block", { observedAt }),
    blockObservation({ x: 9, y: 64, z: 0 }, "ancient_debris", { observedAt }),
    blockObservation({ x: 1, y: 64, z: 0 }, "crafting_table", { observedAt }),
    blockObservation({ x: 2, y: 64, z: 0 }, "chest", { observedAt }),
  ], { capturedAt: observedAt }));
  assert.equal(added.accepted, 5, JSON.stringify(added));
  const tied = await memory.searchAnchors({ scope, center, query: "iron_" }, context);
  assert.deepEqual(tied.anchors.map(({ label, stale }) => [label, stale]), [
    ["iron_block", false], ["iron_ore", true],
  ]);

  const filtered = await memory.searchAnchors({
    scope,
    center: [0.48, 64.5, 0.5],
    category: "resource",
    maxDistance: 8,
    limit: 1,
  }, context);
  assert.equal(filtered.preFiltered, true);
  assert.equal(filtered.truncated, true);
  assert.deepEqual(filtered.anchors.map(({ label }) => label), ["gold_block"]);
  assert.equal(filtered.totalMatched, 3);
  assert.deepEqual(filtered.labelCounts, [
    { category: "resource", label: "gold_block", count: 1 },
    { category: "resource", label: "iron_block", count: 1 },
    { category: "resource", label: "iron_ore", count: 1 },
  ]);

  for (const [query, expected] of [
    [{ center, category: "container", maxDistance: 2 }, 1],
    [{ center, category: "station", maxDistance: 0.9 }, 0],
    [{ center, category: "all", maxDistance: 4 }, 3],
    [{ maxDistance: 1 }, 76],
    [{ center: [0, 64], maxDistance: 1 }, 76],
    [{ center, maxDistance: 0 }, 76],
    [{ center, maxDistance: -1 }, 76],
    [{ center, maxDistance: Number.NaN }, 76],
    [{ center, maxDistance: Number.POSITIVE_INFINITY }, 76],
  ] as const) {
    const result = await memory.searchAnchors({ scope, ...query }, context);
    assert.equal(result.totalMatched, expected, JSON.stringify(query));
  }

  const bridge = createSpatialFactsBridge({ port: memory, binding: memory.createWorldBinding() });
  assert.ok(bridge.searchAnchors);
  const bridged = await bridge.searchAnchors({ scope, center, query: "旧铁矿" }, context);
  assert.deepEqual(bridged.anchors.map(({ label, stale }) => [label, stale]), [["iron_ore", true]]);
});

test("category and rounded distance also constrain shaft landmarks", async (t) => {
  const visit = (x: number, y: number, z: number) => ({
    dimension: "overworld",
    position: { x, y, z },
    visitedAt: BASE_TIME,
    stale: false,
    fromPriorSession: false,
  });
  const visits = [
    { ...visit(40, 78, 40), visitedAt: BASE_TIME - 1 }, visit(-4, 72, -4), visit(-4, 72, 0), visit(0, 72, -4),
    ...Array.from({ length: 61 }, (_, index) => visit(0, 72 - index * 2, 0)),
  ];
  let footprintReads = 0;
  const overrides = {
    sessionId: "filtered-shaft-landmarks",
    readFootprints: () => {
      footprintReads++;
      return visits;
    },
  };
  const { memory, dispose } = await createSpatialHarness(overrides);
  t.after(dispose);
  await memory.initialize();
  const context = contextFor(memory);
  const scope = context.spatialScope;
  const center = [0.5, 72.5, 0.5];
  const shaft = await memory.searchAnchors({ scope, query: "竖井", category: "place", center, maxDistance: 1 }, context);
  assert.deepEqual(shaft.anchors.map(({ label }) => label), ["visited_shaft_entry"]);
  assert.equal(shaft.totalMatched, 1);
  assert.deepEqual(shaft.labelCounts, [{ category: "place", label: "visited_shaft_entry", count: 1 }]);

  for (const query of [
    { query: "shaft", category: "resource" },
    { query: "fortress", category: "resource" },
    { query: "fortress" },
    { query: "床" },
    { query: "牛" },
    { query: "?" },
  ] as const) {
    const result = await memory.searchAnchors({ scope, ...query }, context);
    assert.equal(result.totalMatched, 0, query.query);
    assert.deepEqual(result.labelCounts, [], query.query);
  }
  assert.equal(footprintReads, 2, "the shaft and unrestricted fortress queries each read footprints once");

  const whitespace = await memory.searchAnchors({ scope, query: "   " }, context);
  assert.ok(whitespace.anchors.some(({ label }) => label === "visited_shaft_entry"));
});

test("resource radii classify known blocks and preserve exact anchors", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const classifications = [
    [0, ["diamond_ore", "deepslate_emerald_ore", "ancient_debris", "spawner", "iron_block"]],
    [6, ["iron_ore", "deepslate_copper_ore", "amethyst_block", "quartz_block", "gravel"]],
    [16, ["oak_log", "stripped_oak_wood", "warped_hyphae", "kelp_plant", "nether_brick_slab", "nether_brick_wall"]],
  ] as const;
  for (const [radius, labels] of classifications) {
    for (const label of labels) {
      assert.equal(isResourceAnchorBlock(label), true, label);
      assert.equal(resourceMergeRadius(`MINECRAFT:${label.toUpperCase()}`), radius, label);
    }
  }
  const exact = classifications[0][1].flatMap((name, z) => [0, 1].map((x) =>
    blockObservation({ x, y: 64, z }, name)
  ));
  assert.equal((await memory.ingestSnapshot(snapshotOf(exact))).accepted, 10);
  const context = contextFor(memory);
  const { anchors } = await memory.searchAnchors({ scope: context.spatialScope, category: "resource" }, context);
  assert.equal(anchors.length, 10);
  for (const label of classifications[0][1]) {
    const matches = anchors.filter((anchor) => anchor.label === label);
    assert.deepEqual(matches.map(({ coordinates }) => coordinates[0]), [0, 1], label);
    assert.ok(matches.every(({ approximateRadius, observedCount, patchCount, span }) =>
      approximateRadius === undefined && observedCount === 1 && patchCount === undefined && span === undefined
    ), label);
  }
});

test("iron veins and forest patches stay within their original pivots", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const observed = await memory.ingestSnapshot(snapshotOf([
    ...[-16, -10, -9].map((x) => blockObservation({ x, y: 64, z: 0 }, "iron_ore")),
    ...Array.from({ length: 40 }, (_, i) => blockObservation({ x: 200 + i, y: 64, z: 0 }, "oak_log")),
  ]));
  assert.equal(observed.accepted, 43);
  const context = contextFor(memory);
  const scope = context.spatialScope;
  const find = (query: string, center?: readonly number[]) => memory.searchAnchors({ scope, query, center }, context);
  const rows = (anchors: Awaited<ReturnType<typeof find>>["anchors"]) =>
    anchors.map(({ coordinates, approximateRadius, patchCount }) => [coordinates[0], approximateRadius, patchCount]);
  assert.deepEqual(rows((await find("iron_ore")).anchors), [[-16, 6, 2], [-9, 6, 1]]);
  assert.deepEqual(rows((await find("oak_log")).anchors), [[208, 16, 17], [225, 16, 17], [236, 16, 6]]);
  assert.deepEqual(rows((await find("oak_log", [238.5, 64.5, 0.5])).anchors), [
    [238, 16, 6], [233, 16, 17], [216, 16, 17],
  ]);
  assert.equal(memory.readSummary("overworld").resources, 5);
});

test("overlapping search radii use the nearest pivot and break ties by backing ID", () => {
  const worldId = "pivot-order";
  const facts = new PersistentFactStore({ worldId });
  const index = new ResourcePatchIndex(worldId);
  const label = "oak_log";
  const source = { source: "vision", sessionId: "seeded" };
  const dim = "overworld";
  for (const [id, x] of [["z-left", -15], ["a-right", 5]] as const) {
    facts.upsertResource({
      id, worldId, dim, label, sourceCell: { x, y: 64, z: 0 },
      observedAt: BASE_TIME, source, revoked: false,
    });
  }
  index.seed(facts);
  index.syncBatch(facts, [
    { x: -5, y: 64, z: 0, dim },
    { x: -7, y: 64, z: 3, dim },
    { x: -5, y: 64, z: 0, dim: "nether" },
  ].map(({ dim, ...pos }) => ({
    dim, pos, rawName: label, isResource: true, mayIndexAnchor: true,
    source, observedAt: BASE_TIME + 1,
  })));
  assert.deepEqual(index.projectDimension(dim, [-4.5, 64.5, 0.5]).map(({ id, coordinates, patchCount }) =>
    [id, coordinates, patchCount]), [
    ["a-right", [-5, 64, 0], 2],
    ["z-left", [-7, 64, 3], 2],
  ]);
  assert.deepEqual(index.projectDimension("nether").map(({ coordinates, patchCount }) => [coordinates, patchCount]),
    [[[-5, 64, 0], 1]]);
});

test("patches throttle only timestamp writes and persist membership changes immediately", (t) => {
  const worldId = "patch-refresh";
  const dim = "overworld";
  const facts = new PersistentFactStore({ worldId });
  const writes = t.mock.method(facts, "upsertResource");
  const index = new ResourcePatchIndex(worldId);
  const sample = (x: number, offset: number, rawName = "iron_ore", sessionId = "first") => ({
    dim, pos: { x, y: 64, z: 0 }, rawName, isResource: rawName === "iron_ore", mayIndexAnchor: true,
    observedAt: BASE_TIME + offset, source: { source: "vision", sessionId },
  });
  const stored = () => facts.resources({ worldId, includeGone: true }).items[0]!;

  index.syncBatch(facts, [sample(0, 0)]);
  assert.equal(stored().hostData?.offsetsB64, "MEY=");
  index.seed(facts);
  index.syncBatch(facts, [sample(0, 14_999)]);
  assert.equal(index.projectDimension(dim)[0]?.observedAt, BASE_TIME + 14_999);
  assert.equal(stored().observedAt, BASE_TIME);
  assert.equal(writes.mock.callCount(), 1);

  index.syncBatch(facts, [sample(0, 15_000)]);
  assert.equal(stored().observedAt, BASE_TIME + 15_000);
  index.syncBatch(facts, [sample(1, 15_001)]);
  assert.equal(stored().hostData?.offsetsB64, "MEZxSg==");
  index.syncBatch(facts, [sample(1, 15_002, "iron_ore", "second")]);
  assert.equal(stored().source.sessionId, "second");
  index.syncBatch(facts, [sample(0, 15_003, "air")]);
  assert.equal(stored().hostData?.offsetsB64, "cUo=");
  assert.equal(writes.mock.callCount(), 5);
  index.syncBatch(facts, [sample(1, 15_004, "air")]);
  assert.equal(stored().revokedAt, BASE_TIME + 15_004);
});

test("a due patch refresh reuses packed offsets without visiting the other members", () => {
  const worldId = "patch-offset-reuse";
  const facts = new PersistentFactStore({ worldId });
  const index = new ResourcePatchIndex(worldId);
  const pivot = {
    dim: "overworld", pos: { x: 0, y: 64, z: 0 }, rawName: "iron_ore", isResource: true,
    mayIndexAnchor: true, observedAt: BASE_TIME, source: { source: "vision" },
  };
  let memberReads = 0;
  const neighbor = { get x() { memberReads++; return 1; }, y: 64, z: 0 };
  index.syncBatch(facts, [pivot, { ...pivot, pos: neighbor }]);
  memberReads = 0;
  index.syncBatch(facts, [{ ...pivot, observedAt: BASE_TIME + 15_000 }]);
  const [record] = facts.resources({ worldId }).items;
  assert.equal(record?.observedAt, BASE_TIME + 15_000);
  assert.equal(record?.hostData?.offsetsB64, "MEZxSg==");
  assert.equal(memberReads, 0);
});

test("depletion preserves the evidence time of completed batches across throttled refreshes", () => {
  const worldId = "throttled-depletion";
  const sample = (x: number, offset: number, rawName: string) => ({
    dim: "overworld", pos: { x, y: 64, z: 0 }, rawName, isResource: rawName === "iron_ore",
    mayIndexAnchor: true, observedAt: BASE_TIME + offset, source: { source: "vision" },
  });
  for (const [completedRefresh, revokedAt] of [[true, 100], [false, 10]] as const) {
    const facts = new PersistentFactStore({ worldId });
    const index = new ResourcePatchIndex(worldId);
    index.syncBatch(facts, [sample(0, 0, "iron_ore"), sample(1, 0, "iron_ore")]);
    const refresh = sample(1, 100, "iron_ore");
    const removals = [sample(1, 101, "air"), sample(0, 10, "air")];
    if (completedRefresh) index.syncBatch(facts, [refresh]);
    index.syncBatch(facts, completedRefresh ? removals : [refresh, ...removals]);
    assert.equal(facts.resources({ includeGone: true }).items[0]?.revokedAt, BASE_TIME + revokedAt);
    index.seed(facts);
    index.syncBatch(facts, [sample(0, 99, "iron_ore")]);
    assert.equal(index.projectDimension("overworld").length, completedRefresh ? 0 : 1);
  }
});

test("equal-time provenance conflicts keep the first stored source after a throttled refresh", () => {
  const worldId = "patch-provenance";
  const facts = new PersistentFactStore({ worldId });
  const index = new ResourcePatchIndex(worldId);
  const initial = {
    dim: "overworld", pos: { x: 0, y: 64, z: 0 }, rawName: "iron_ore", isResource: true,
    mayIndexAnchor: true, observedAt: BASE_TIME, source: { source: "vision", sessionId: "first" },
  };
  const refresh = { ...initial, observedAt: BASE_TIME + 1 };
  const other = { ...refresh, source: { source: "agent_action", sessionId: "second" } };
  index.syncBatch(facts, [initial]);
  index.syncBatch(facts, [refresh]);
  index.syncBatch(facts, [other]);
  assert.equal(index.projectDimension(initial.dim)[0]?.sessionId, "second");
  const stored = () => facts.resources({ worldId }).items[0]!;
  assert.equal(stored().observedAt, refresh.observedAt);
  assert.deepEqual(stored().source, initial.source);
  index.syncBatch(facts, [{ ...other, observedAt: BASE_TIME + 2 }]);
  assert.deepEqual(stored().source, other.source);
});

function denseResourceCells() {
  const pivot = { x: 0, y: 64, z: 0 };
  const candidates = Array.from({ length: 17 }, (_, x) =>
    Array.from({ length: 17 }, (_, y) =>
      Array.from({ length: 15 }, (_, z) => ({ x: x - 8, y: y + 56, z: z - 7 }))
    ).flat()
  ).flat();
  return [pivot, ...candidates.filter(({ x, y, z }) => x !== 0 || y !== 64 || z !== 0)].slice(0, 4200);
}

test("dense resource patches split at the persistence limit and retain their fixed pivots", async (t) => {
  const first = await createSpatialHarness();
  const reopened = createMinecraftSpatialMemory({ ...first.config, sessionId: "dense-reopen" });
  t.after(async () => {
    await reopened.close();
    await first.dispose();
  });
  await first.memory.initialize();

  const cells = denseResourceCells();
  const batch = await first.memory.ingestSnapshot(snapshotOf(cells.map((pos) => blockObservation(pos, "oak_log"))));
  assert.equal(batch.accepted, 4200, JSON.stringify(batch));
  const context = contextFor(first.memory);
  const query = { query: "oak_log", center: [0.5, 64.5, 0.5] };
  const initial = await first.memory.searchAnchors({ ...query, scope: context.spatialScope }, context);
  assert.deepEqual(initial.anchors.map(({ patchCount }) => patchCount), [4096, 104]);
  const id = initial.anchors[0]?.id;
  assert.ok(id);
  assert.equal((await first.memory.checkpoint()).factsCommitted, true);
  assert.equal((await first.memory.close()).completed, true);

  await reopened.initialize();
  assert.equal(reopened.readDiagnostics().pendingChanges, false);
  const reopenedContext = contextFor(reopened);
  const search = () => reopened.searchAnchors({ ...query, scope: reopenedContext.spatialScope }, reopenedContext);
  assert.deepEqual((await search()).anchors.map(({ patchCount, stale }) => [patchCount, stale]), [
    [4096, true], [104, true],
  ]);

  const pivot = { x: 0, y: 64, z: 0 };
  const offset = { x: 0, y: 64, z: 8 };
  const fromTime = BASE_TIME + 1;
  const revised = await reopened.ingestSnapshot(snapshotOf([
    blockObservation(pivot, "air", { observedAt: fromTime }),
    blockObservation(offset, "oak_log", { observedAt: fromTime }),
  ], { capturedAt: fromTime }));
  assert.equal(revised.accepted, 2, JSON.stringify(revised));
  const withoutPivot = (await search()).anchors;
  assert.deepEqual(withoutPivot.map(({ patchCount }) => patchCount).sort((a, b) => b! - a!), [4095, 104, 1]);
  assert.ok(withoutPivot.every(({ coordinates: [x, y, z] }) => x !== 0 || y !== 64 || z !== 0));

  const reobserved = await reopened.ingestSnapshot(snapshotOf([
    blockObservation(pivot, "oak_log", { observedAt: fromTime + 1 }),
  ], { capturedAt: fromTime + 1 }));
  assert.equal(reobserved.accepted, 1, JSON.stringify(reobserved));
  const restored = (await search()).anchors;
  assert.deepEqual(restored.map(({ patchCount }) => patchCount).sort((a, b) => b! - a!), [4096, 104, 1]);
  assert.equal(restored[0]?.id, id);
  assert.equal((await reopened.checkpoint()).factsCommitted, true);
});

test("seeding dense legacy resource rows splits patches without modifying the store", () => {
  const worldId = "dense-legacy";
  const dim = "overworld";
  const facts = new PersistentFactStore({ worldId });
  for (const [i, sourceCell] of denseResourceCells().entries()) {
    facts.upsertResource({
      id: `legacy-${i}`, worldId, dim, label: "oak_log", sourceCell,
      observedAt: BASE_TIME + i, source: { source: "vision" }, revoked: false,
    });
  }
  facts.confirmRevision(facts.revision);
  const index = new ResourcePatchIndex(worldId);
  index.seed(facts);
  assert.equal(facts.hasPendingChanges(), false);
  assert.deepEqual(index.projectDimension(dim).map(({ patchCount }) => patchCount), [4096, 104]);
});

test("FactStore write failures leave voxel evidence and unrelated resource writes intact", async (t) => {
  const { memory, databasePath, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const context = contextFor(memory);
  const scope = context.spatialScope;
  const sample = (x: number, label: string, offset = 0) =>
    blockObservation({ x, y: 64, z: 0 }, label, { observedAt: BASE_TIME + offset });
  assert.equal((await memory.ingestSnapshot(snapshotOf([
    sample(0, "diamond_ore"), sample(20, "emerald_ore"),
    sample(40, "iron_ore"), sample(41, "iron_ore", 2),
  ], { capturedAt: BASE_TIME + 2 }))).accepted, 4);
  const { anchors } = await memory.searchAnchors({ scope, category: "resource" }, context);
  const diamondId = anchors.find(({ label }) => label === "diamond_ore")?.id;
  const ironId = anchors.find(({ label }) => label === "iron_ore")?.id;
  assert.ok(diamondId && ironId);

  const prototype = PersistentFactStore.prototype;
  const { upsertResource, revokeResource, updateHostData } = prototype;
  const errors: string[] = [];
  t.mock.method(prototype, "revokeResource", function (
    this: PersistentFactStore, ...args: Parameters<typeof revokeResource>
  ) {
    if (args[0] === diamondId) {
      errors.push("revoke");
      throw new Error("injected revoke failure");
    }
    return revokeResource.apply(this, args);
  });
  t.mock.method(prototype, "upsertResource", function (
    this: PersistentFactStore, ...args: Parameters<typeof upsertResource>
  ) {
    if (args[0].label === "ancient_debris") {
      errors.push("upsert");
      throw new Error("injected upsert failure");
    }
    return upsertResource.apply(this, args);
  });
  t.mock.method(prototype, "updateHostData", function (
    this: PersistentFactStore, ...args: Parameters<typeof updateHostData>
  ) {
    if (args[0] === "resource" && args[1] === ironId) {
      errors.push("updateHostData");
      throw new Error("injected hostData failure");
    }
    return updateHostData.apply(this, args);
  });
  const report = await memory.ingestSnapshot(snapshotOf([
    sample(0, "air", 3), sample(20, "air", 3), sample(40, "air", 1),
    sample(60, "ancient_debris", 3), sample(80, "spawner", 3),
  ], { capturedAt: BASE_TIME + 3 }));
  assert.equal(report.accepted, 5, JSON.stringify(report));
  assert.deepEqual(errors.sort(), ["revoke", "updateHostData", "upsert"]);
  for (const [x, label] of [[0, "air"], [20, "air"], [40, "air"], [60, "ancient_debris"], [80, "spawner"]] as const) {
    const evidence = readSpatialVisionCell(memory, "overworld", { x, y: 64, z: 0 });
    assert.ok(evidence.observed, label);
    assert.equal(evidence.state.name, label, String(x));
  }

  const worldId = memory.readDiagnostics().backendWorldId;
  assert.equal((await memory.checkpoint()).factsCommitted, true);
  assert.equal((await memory.close()).completed, true);
  const persisted = await openSpatialSession({ databasePath, worldId, gameVersion: "1.20.1" });
  try {
    const rows = persisted.facts.resources({ includeGone: true }).items;
    assert.equal(rows.find(({ label }) => label === "emerald_ore")?.revoked, true);
    assert.equal(rows.find(({ label }) => label === "spawner")?.revoked, false);
  } finally {
    await persisted.close();
  }
});

test("mining a pivot persists only live cells and a depleted patch can be observed again", async (t) => {
  const first = await createSpatialHarness();
  const reopened = createMinecraftSpatialMemory({ ...first.config, sessionId: "patch-reopened" });
  const restored = createMinecraftSpatialMemory({ ...first.config, sessionId: "patch-restored" });
  t.after(async () => {
    await restored.close();
    await reopened.close();
    await first.dispose();
  });
  await first.memory.initialize();
  const sample = (x: number, name: string, offset: number, origin?: "local_sensor") =>
    blockObservation({ x, y: 64, z: 0 }, name, { observedAt: BASE_TIME + offset, origin });
  const find = (memory: typeof first.memory) => {
    const context = contextFor(memory);
    return memory.searchAnchors({
      scope: context.spatialScope,
      category: "resource",
      query: "iron_ore",
      center: [0.5, 64.5, 0.5],
    }, context);
  };
  assert.equal((await first.memory.ingestSnapshot(snapshotOf([
    sample(0, "iron_ore", 0), sample(2, "iron_ore", 2), sample(4, "iron_ore", 3),
  ], { capturedAt: BASE_TIME + 3 }))).accepted, 3);
  const [before] = (await find(first.memory)).anchors;
  assert.ok(before);
  assert.deepEqual(before.coordinates, [0, 64, 0]);
  assert.equal((await first.memory.ingestSnapshot(snapshotOf([
    sample(0, "air", 1, "local_sensor"),
  ], { capturedAt: BASE_TIME + 3 }))).accepted, 1);
  const [partial] = (await find(first.memory)).anchors;
  assert.ok(partial);
  assert.equal(partial.id, before.id);
  assert.equal(partial.observedAt, BASE_TIME + 3);
  assert.equal(partial.patchCount, 2);
  assert.deepEqual(partial.span, [3, 1, 1]);
  assert.deepEqual(partial.coordinates, [2, 64, 0]);

  assert.equal((await first.memory.checkpoint()).factsCommitted, true);
  assert.equal((await first.memory.close()).completed, true);
  await reopened.initialize();
  assert.equal(reopened.readDiagnostics().pendingChanges, false);
  const [stale] = (await find(reopened)).anchors;
  assert.equal(stale?.stale, true);
  assert.equal(stale?.patchCount, 2);
  assert.deepEqual(stale?.span, [3, 1, 1]);
  assert.deepEqual(stale?.coordinates, [2, 64, 0]);

  assert.equal((await reopened.ingestSnapshot(snapshotOf([
    sample(2, "diamond_ore", 5),
  ], { capturedAt: BASE_TIME + 5 }))).accepted, 1);
  const [last] = (await find(reopened)).anchors;
  assert.equal(last?.patchCount, 1);
  assert.deepEqual(last?.span, [1, 1, 1]);
  assert.deepEqual(last?.coordinates, [4, 64, 0]);
  assert.equal(reopened.readSummary("overworld").resources, 2);
  assert.equal((await reopened.ingestSnapshot(snapshotOf([
    sample(4, "air", 4),
  ], { capturedAt: BASE_TIME + 5 }))).accepted, 1);
  assert.deepEqual((await find(reopened)).anchors, []);

  assert.equal((await reopened.checkpoint()).factsCommitted, true);
  assert.equal((await reopened.close()).completed, true);
  await restored.initialize();
  assert.deepEqual((await find(restored)).anchors, []);
  assert.equal((await restored.ingestSnapshot(snapshotOf([
    sample(0, "iron_ore", 6),
  ], { capturedAt: BASE_TIME + 6 }))).accepted, 1);
  const [regrown] = (await find(restored)).anchors;
  assert.equal(regrown?.id, before.id);
  assert.equal(regrown?.stale, false);
  assert.equal(regrown?.patchCount, 1);
  assert.deepEqual(regrown?.coordinates, [0, 64, 0]);
});

test("legacy rows fold read-only and are retired only after the affected patch changes", async (t) => {
  const { memory, databasePath, dispose } = await createSpatialHarness({ sessionId: "restored-patches" });
  t.after(dispose);
  const worldId = memory.readDiagnostics().backendWorldId;
  const open = () => openSpatialSession({ databasePath, worldId, gameVersion: "1.20.1" });
  const prior = await open();
  try {
    const source = { source: "vision", sessionId: "legacy" };
    for (const [id, x, observedAt, column] of [
      ["legacy-first", 0, BASE_TIME, 0],
      ["legacy-second", 6, BASE_TIME + 1, 0],
      ["corrupt-offsets", 20, BASE_TIME, 0],
      ["other-first", 0, BASE_TIME, 50],
      ["other-second", 1, BASE_TIME, 50],
    ] as const) {
      prior.facts.upsertResource({
        id, worldId, dim: "overworld", label: "iron_ore", sourceCell: { x, y: 64, z: column },
        observedAt, source, revoked: false,
        ...(id === "corrupt-offsets" ? { hostData: { patchVersion: 1, offsetsB64: "not base64" } } : {}),
      });
    }
    assert.equal((await prior.checkpoint()).factsCommitted, true);
  } finally {
    await prior.close();
  }

  await memory.initialize();
  assert.equal(memory.readDiagnostics().pendingChanges, false);
  const context = contextFor(memory);
  const search = () => memory.searchAnchors({ scope: context.spatialScope, query: "iron_ore" }, context);
  const { anchors } = await search();
  assert.deepEqual(anchors.map(({ id, patchCount, stale }) => [id, patchCount, stale]), [
    ["legacy-first", 2, true], ["corrupt-offsets", 1, true], ["other-first", 2, true],
  ]);
  const observedAt = BASE_TIME + 1;
  assert.equal((await memory.ingestSnapshot(snapshotOf([
    blockObservation({ x: 0, y: 64, z: 0 }, "stone", { observedAt, origin: "local_sensor" }),
  ], { capturedAt: observedAt }))).accepted, 1);
  const [active] = (await search()).anchors;
  assert.deepEqual(active?.coordinates, [6, 64, 0]);
  assert.equal(active?.patchCount, 1);

  assert.equal((await memory.checkpoint()).factsCommitted, true);
  assert.equal((await memory.close()).completed, true);
  const persisted = await open();
  try {
    const rows = persisted.facts.resources({ includeGone: true }).items;
    assert.deepEqual(rows.map(({ id, revoked }) => [id, revoked]), [
      ["corrupt-offsets", false], ["legacy-first", false], ["legacy-second", true],
      ["other-first", false], ["other-second", false],
    ]);
    const backing = rows.find(({ id }) => id === "legacy-first");
    assert.deepEqual(backing?.sourceCell, { x: 0, y: 64, z: 0 });
    assert.deepEqual(backing?.hostData, {
      patchVersion: 1, mergeRadius: 6, count: 1, offsetsB64: "tl8=",
    });
  } finally {
    await persisted.close();
  }
});

test("patch offsets use sorted little-endian base-33 codes and reject corrupt payloads", () => {
  const pivot = { x: -10, y: 64, z: 30 };
  const first = { x: -26, y: 48, z: 14 };
  const last = { x: 6, y: 80, z: 46 };
  const encoded = packPatchOffsets(pivot, [
    last, { x: 7, y: 80, z: 46 }, { x: -26, y: 47, z: 14 }, { x: -26, y: 48, z: 13 },
    { x: -10, y: 64, z: 30.5 }, pivot, first,
  ]);
  // The corner codes are 0 and 35936, with 17968 at the pivot.
  assert.equal(encoded, "AAAwRmCM");
  assert.deepEqual(unpackPatchOffsets(pivot, encoded), [first, pivot, last]);
  assert.equal(packPatchOffsets(pivot, []), "");
  for (const corrupt of [null, 123, "", "###", "AA==", "////", "//8=", "AAA=garbage"]) {
    assert.equal(unpackPatchOffsets(pivot, corrupt), null, String(corrupt));
  }
});

test("result limits expose each matching resource label before showing additional patches", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const observations = [
    ...Array.from({ length: 15 }, (_, i) => blockObservation({ x: 20 * i, y: 64, z: 0 }, "oak_log")),
    blockObservation({ x: 600, y: 64, z: 0 }, "spawner"),
    blockObservation({ x: 700, y: 64, z: 0 }, "diamond_ore"),
    blockObservation({ x: 701, y: 64, z: 0 }, "diamond_ore"),
  ];
  assert.equal((await memory.ingestSnapshot(snapshotOf(observations))).accepted, 18);
  const context = contextFor(memory);
  const query = { scope: context.spatialScope, center: [0.5, 64.5, 0.5], category: "resource" } as const;
  const { anchors, totalMatched } = await memory.searchAnchors({ ...query, limit: 6 }, context);
  const leading = [
    ["oak_log", 0], ["spawner", 600], ["diamond_ore", 700],
    ["oak_log", 20], ["diamond_ore", 701], ["oak_log", 40],
  ];
  assert.deepEqual(anchors.map(({ label, coordinates }) => [label, coordinates[0]]), leading);
  assert.equal(totalMatched, 18);
  for (const limit of [1, 2, 3, 4, 5]) {
    const narrow = await memory.searchAnchors({ ...query, limit }, context);
    assert.deepEqual(narrow.anchors.map(({ label, coordinates }) => [label, coordinates[0]]), leading.slice(0, limit));
  }
  const first = anchors[0];
  assert.equal(first?.approximateRadius, 16);
  assert.equal(first?.patchCount, 1);
  assert.equal(Object.getOwnPropertyDescriptor(first, "patchCount")?.enumerable, false);
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first?.coordinates));
  const bridge = createSpatialFactsBridge({ port: memory, binding: memory.createWorldBinding() });
  const bridged = await bridge.searchAnchors!({ scope: query.scope, center: query.center, query: "oak_log", limit: 1 }, context);
  assert.match(bridged.anchors[0]?.note ?? "", /^R=16m area: only 1 observed cell/);
});

test("single-label searches promote the largest fortress patch and filter by observed count", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const observations = [
    ...Array.from({ length: 18 }, (_, i) => blockObservation({ x: 20 * i, y: 64, z: 0 }, "nether_bricks")),
    ...Array.from({ length: 40 }, (_, i) => blockObservation({
      x: 500 + Math.floor(i / 4), y: 64 + Math.floor(i / 2) % 2, z: i % 2,
    }, "nether_bricks")),
  ];
  assert.equal((await memory.ingestSnapshot(snapshotOf(observations))).accepted, 58);
  const context = contextFor(memory);
  const query = { scope: context.spatialScope, query: "nether_bricks", center: [0.5, 64.5, 0.5] };
  const { anchors, totalMatched } = await memory.searchAnchors({ ...query, limit: 4 }, context);
  assert.equal(totalMatched, 19);
  assert.deepEqual(anchors.map(({ coordinates: [x], observedCount, span }) => [x, observedCount, span]), [
    [0, 1, [1, 1, 1]], [500, 40, [10, 2, 2]], [20, 1, [1, 1, 1]], [40, 1, [1, 1, 1]],
  ]);
  assert.match(anchors[0]?.note ?? "", /only 1 observed cell .*isolated single block/);
  assert.match(anchors[1]?.note ?? "", /~40 observed cells, span 10x2x2m/);
  assert.ok(Object.isFrozen(anchors[1]?.span));
  const filtered = await memory.searchAnchors({ ...query, minCount: 6 }, context);
  assert.equal(filtered.totalMatched, 1);
  assert.equal(filtered.anchors[0]?.id, anchors[1]?.id);
  assert.deepEqual(filtered.labelCounts, [{ category: "resource", label: "nether_bricks", count: 1 }]);
  assert.equal((await memory.searchAnchors({ ...query, minCount: 6, maxDistance: 100 }, context)).totalMatched, 0);
  for (const minCount of [0, 1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal((await memory.searchAnchors({ ...query, minCount }, context)).totalMatched, 19, String(minCount));
  }

  const bridge = createSpatialFactsBridge({ port: memory, binding: memory.createWorldBinding() });
  const bridged = await bridge.searchAnchors!({ ...query, limit: 2 }, context);
  assert.deepEqual(bridged.anchors.map(({ note }) => note), anchors.slice(0, 2).map(({ note }) => note));
});

test("landmark searches rank high-signal matches first and cap only implicit masonry matches", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const samples = [
    ...[0, 20, 40, 60, 80].map((x) => blockObservation({ x, y: 52, z: 0 }, "nether_bricks")),
    blockObservation({ x: 80, y: 54, z: 0 }, "nether_bricks"),
    blockObservation({ x: 1, y: 52, z: 0 }, "nether_brick_fence"),
    blockObservation({ x: 2, y: 52, z: 0 }, "nether_brick_fence"),
    blockObservation({ x: 120, y: 52, z: 0 }, "spawner"),
    blockObservation({ x: 124, y: 52, z: 0 }, "nether_wart"),
    blockObservation({ x: 128, y: 52, z: 0 }, "nether_brick_stairs"),
    blockObservation({ x: 132, y: 52, z: 0 }, "chest"),
    blockObservation({ x: 136, y: 52, z: 0 }, "brewing_stand"),
  ];
  assert.equal((await memory.ingestSnapshot(snapshotOf(samples))).accepted, samples.length);
  const context = contextFor(memory);
  await memory.markPlace({
    action: "set", dim: context.spatialScope.spaceId, name: "opal",
    position: { x: 140, y: 52, z: 0 },
  });
  const cases = [
    { query: undefined, leading: ["spawner", "nether_wart", "nether_brick_stairs", "chest", "brewing_stand", "opal"], bricks: [0, 80, 20] },
    ...["fortress", "要塞", "堡垒"].map((query) => ({
      query, leading: ["spawner", "nether_wart", "nether_brick_stairs", "chest", "opal"], bricks: [0, 80, 20],
    })),
    ...["nether_bricks", "下界砖", "地狱砖"].map((query) => ({ query, leading: [], bricks: [0, 80, 20, 40, 60] })),
    { query: "fortress nether_brick_fence", leading: undefined, bricks: [0, 80, 20] },
  ];
  for (const { query, leading, bricks } of cases) {
    const options = { scope: context.spatialScope, query, center: [0.5, 52.5, 0.5], limit: 64 };
    const result = await memory.searchAnchors(options, context);
    if (leading !== undefined) {
      assert.deepEqual(result.anchors.slice(0, leading.length).map(({ label }) => label), leading, String(query));
    }
    const masonry = result.anchors.filter(({ label }) => label === "nether_bricks");
    assert.deepEqual(masonry.map(({ coordinates }) => coordinates[0]), bricks, String(query));
    assert.match(masonry[1]?.note ?? "", /y=52\.\.54, ~2 observed cells, span 1x3x1m/, String(query));
    const fence = result.anchors.find(({ label }) => label === "nether_brick_fence");
    if (fence !== undefined) assert.match(fence.note ?? "", /y=52, ~2 observed cells, span 2x1x1m/, String(query));
    assert.equal(result.labelCounts?.find(({ label }) => label === "nether_bricks")?.count, 5, String(query));
    assert.equal(result.totalMatched, result.anchors.length + 5 - bricks.length, String(query));
  }
});

test("explicit masonry queries identify the named material without using topology aliases", () => {
  for (const [query, block, expected] of [
    [undefined, "nether_bricks", false],
    ["FORTRESS 要塞 堡垒 corridor 走廊 spawner", "nether_bricks", false],
    ["minecraft:nether_brick_fence", "nether_brick_fence", true],
    ["near nether brick fence", "nether_brick_fence", true],
    ["near red nether bricks", "nether_bricks", false],
    ["near red nether bricks", "red_nether_bricks", true],
    ["附近的下界砖", "nether_bricks", true],
    ["prismarine", "prismarine", true],
    ["dark_prismarine", "prismarine", false],
    ["prismarine_bricks", "prismarine", false],
    ["purpur", "purpur_block", true],
    ["purpur", "spawner", false],
  ] as const) {
    assert.equal(isExplicitStructuralBulkQuery(query, block), expected, `${String(query)} / ${block}`);
  }
});

test("multi-label searches rank largest patches ahead of second-nearest representatives", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const blocks = [
    ["oak_log", [0, 20, 40, 1000, 1001]],
    ["iron_ore", [2, 10, 80, 81, 150, 151]],
    ["spruce_log", [4, 24, 25]],
  ] as const;
  const samples = blocks.flatMap(([label, positions]) =>
    positions.map((x) => blockObservation({ x, y: 64, z: 0 }, label))
  );
  assert.equal((await memory.ingestSnapshot(snapshotOf(samples))).accepted, 14);
  const context = contextFor(memory);
  const query = { scope: context.spatialScope, category: "resource", center: [0.5, 64.5, 0.5] } as const;
  const full = await memory.searchAnchors({ ...query, limit: 12 }, context);
  assert.deepEqual(full.anchors.map(({ coordinates: [x], observedCount }) => [x, observedCount]), [
    [0, 1], [2, 1], [4, 1],
    [24, 2], [80, 2], [1000, 2],
    [10, 1], [20, 1],
    [40, 1], [150, 2],
  ]);
  const prefix = await memory.searchAnchors({ ...query, limit: 4 }, context);
  assert.deepEqual(prefix.anchors, full.anchors.slice(0, 4));
});

test("indexes cobwebs, bookshelves, fungi, beehives, rails, wool, snow/ice, and end portal frames with tiered merge radii and bilingual aliases", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();

  const expectedTiers = [
    ["end_portal_frame", "station", undefined],
    ["bee_nest", "resource", undefined],
    ["beehive", "resource", undefined],
    ["tnt", "resource", undefined],
    ["dried_kelp_block", "resource", undefined],
    ["slime_block", "resource", undefined],
    ["honey_block", "resource", undefined],
    ["cobweb", "resource", 6],
    ["bookshelf", "resource", 6],
    ["chiseled_bookshelf", "resource", 6],
    ["powered_rail", "resource", 6],
    ["detector_rail", "resource", 6],
    ["activator_rail", "resource", 6],
    ["brown_mushroom", "resource", 6],
    ["red_mushroom", "resource", 6],
    ["warped_fungus", "resource", 6],
    ["crimson_fungus", "resource", 6],
    ["powder_snow", "resource", 6],
    ["white_wool", "resource", 6],
    ["black_wool", "resource", 6],
    ["rail", "resource", 16],
    ["cave_vines", "resource", 16],
    ["cave_vines_plant", "resource", 16],
    ["brown_mushroom_block", "resource", 16],
    ["red_mushroom_block", "resource", 16],
    ["packed_ice", "resource", 16],
    ["blue_ice", "resource", 16],
    ["kelp", "resource", 16],
    ["beetroots", "resource", 16],
    ["warped_stem", "resource", 16],
  ] as const;

  const noise = ["ice", "snow_block", "snow", "melon_stem", "mushroom_stem", "white_carpet"];
  const observations = [
    ...expectedTiers.map(([label], i) => blockObservation({ x: i * 24, y: 64, z: 0 }, label)),
    ...noise.map((label, i) => blockObservation({ x: i * 24, y: 64, z: 40 }, label)),
  ];
  assert.equal((await memory.ingestSnapshot(snapshotOf(observations))).accepted, observations.length);

  for (const label of noise) {
    assert.equal(isResourceAnchorBlock(label), false, `${label} must remain excluded`);
  }
  for (const [label, category, radius] of expectedTiers) {
    if (category === "resource") {
      assert.equal(isResourceAnchorBlock(label), true, label);
      assert.equal(resourceMergeRadius(label), radius ?? 0, label);
    }
  }

  const context = contextFor(memory);
  const all = await memory.searchAnchors({ scope: context.spatialScope, limit: 64 }, context);
  assert.deepEqual(
    all.anchors.map(({ label, category, approximateRadius }) => [label, category, approximateRadius]).sort(),
    expectedTiers.map(([label, category, radius]) => [label, category, radius]).sort(),
  );

  const aliasCases = [
    ["蛛网", ["cobweb"]],
    ["废弃矿井 蜘蛛网", ["cobweb"]],
    ["web", ["cobweb"]],
    ["cobwebs", ["cobweb"]],
    ["书架", ["bookshelf", "chiseled_bookshelf"]],
    ["books", ["bookshelf", "chiseled_bookshelf"]],
    ["末地门", ["end_portal_frame"]],
    ["传送门框架", ["end_portal_frame"]],
    ["羊毛", ["white_wool", "black_wool"]],
    ["wool", ["white_wool", "black_wool"]],
    ["动力铁轨", ["powered_rail"]],
    ["探测铁轨", ["detector_rail"]],
    ["激活铁轨", ["activator_rail"]],
    ["铁轨", ["rail", "powered_rail", "detector_rail", "activator_rail"]],
    ["rails", ["rail", "powered_rail", "detector_rail", "activator_rail"]],
    ["炸药", ["tnt"]],
    ["棕蘑菇", ["brown_mushroom", "brown_mushroom_block"]],
    ["红蘑菇", ["red_mushroom", "red_mushroom_block"]],
    ["蘑菇", ["brown_mushroom", "red_mushroom", "brown_mushroom_block", "red_mushroom_block"]],
    ["mushrooms", ["brown_mushroom", "red_mushroom", "brown_mushroom_block", "red_mushroom_block"]],
    ["诡异菌", ["warped_fungus"]],
    ["诡异菌柄", ["warped_stem"]],
    ["绯红菌", ["crimson_fungus"]],
    ["fungi", ["warped_fungus", "crimson_fungus"]],
    ["蜂巢", ["bee_nest", "beehive"]],
    ["蜂蜜", ["bee_nest", "beehive"]],
    ["hive", ["bee_nest", "beehive"]],
    ["蜂蜜块", ["honey_block"]],
    ["honey block", ["honey_block"]],
    ["黏液块", ["slime_block"]],
    ["slime block", ["slime_block"]],
    ["干海带块", ["dried_kelp_block"]],
    ["dried kelp block", ["dried_kelp_block"]],
    ["海带", ["kelp", "dried_kelp_block"]],
    ["发光浆果", ["cave_vines", "cave_vines_plant"]],
    ["glow_berries", ["cave_vines", "cave_vines_plant"]],
    ["细雪", ["powder_snow"]],
    ["蓝冰", ["blue_ice"]],
    ["浮冰", ["packed_ice"]],
  ] as const;

  for (const [query, expected] of aliasCases) {
    const res = await memory.searchAnchors({ scope: context.spatialScope, query, limit: 64 }, context);
    assert.deepEqual(res.anchors.map(({ label }) => label).sort(), [...expected].sort(), query);
  }
});

test("coordinate triples and axis-range clauses do not match container externalRefs or hijack resource anchor slots", async (t) => {
  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();
  const observations = [
    blockObservation({ x: 50, y: 45, z: -216 }, "iron_ore"),
    blockObservation({ x: 45, y: 40, z: -260 }, "iron_ore"),
    blockObservation({ x: 46, y: 40, z: -260 }, "iron_ore"),
    blockObservation({ x: 77, y: -10, z: -244 }, "deepslate_iron_ore"),
    blockObservation({ x: 91, y: 70, z: -251 }, "chest"),
    blockObservation({ x: 93, y: 70, z: -253 }, "smoker"),
    blockObservation({ x: -101, y: 50, z: -81 }, "furnace"),
    blockObservation({ x: 70, y: 63, z: -343 }, "barrel"),
    blockObservation({ x: 52, y: 35, z: -235 }, "crafting_table"),
  ];
  assert.equal((await memory.ingestSnapshot(snapshotOf(observations))).accepted, observations.length);
  const context = contextFor(memory);
  const center = [52.5, 35.5, -235.5] as const;

  for (const [query, expected] of [
    ["iron_ore near 52,35,-235", ["iron_ore", "deepslate_iron_ore", "iron_ore"]],
    ["iron_ore cluster near y 30-50 around x 20..70 z -230..-190", ["iron_ore", "deepslate_iron_ore", "iron_ore"]],
    ["iron_ore at (91, 70, -251)", ["iron_ore", "deepslate_iron_ore", "iron_ore"]],
    ["iron_ore y 30..50", ["iron_ore", "deepslate_iron_ore", "iron_ore"]],
    ["overworld iron_ore", ["iron_ore", "deepslate_iron_ore", "iron_ore"]],
    ["near 52,35,-235", ["crafting_table", "iron_ore", "deepslate_iron_ore", "chest", "smoker", "barrel", "furnace", "iron_ore"]],
    ["?", []],
  ] as const) {
    const res = await memory.searchAnchors({ scope: context.spatialScope, query, center, limit: 12 }, context);
    assert.deepEqual(res.anchors.map(({ label }) => label), expected, query);
  }
});

test("overworld lava creates 16m patch resource anchors with bilingual recall while the_nether lava sea stays unindexed", async (t) => {
  assert.equal(isResourceAnchorBlock("lava", "overworld"), true);
  assert.equal(isResourceAnchorBlock("minecraft:lava", "overworld"), true);
  assert.equal(isResourceAnchorBlock("lava", "the_nether"), false);
  assert.equal(resourceMergeRadius("lava"), 16);

  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();

  const overworldCtx = contextFor(memory, "overworld");
  const netherCtx = contextFor(memory, "the_nether");

  // Three adjacent visible overworld lava cells merge into one 16m patch anchor;
  // local_sensor lava must not index (zero x-ray boundary).
  await memory.ingestSnapshot(snapshotOf([
    blockObservation({ x: 10, y: -54, z: 20 }, "lava", { observedAt: BASE_TIME }),
    blockObservation({ x: 11, y: -54, z: 20 }, "lava", { observedAt: BASE_TIME }),
    blockObservation({ x: 12, y: -54, z: 21 }, "lava", { observedAt: BASE_TIME }),
    blockObservation({ x: 80, y: -54, z: 80 }, "lava", { origin: "local_sensor", observedAt: BASE_TIME }),
    blockObservation({ x: -10, y: -50, z: -10 }, "magma_block", { observedAt: BASE_TIME }),
  ], { dimension: "overworld", capturedAt: BASE_TIME }));

  // Nether lava ocean cells must stay unindexed.
  await memory.ingestSnapshot(snapshotOf([
    blockObservation({ x: 0, y: 31, z: 0 }, "lava", { observedAt: BASE_TIME }),
    blockObservation({ x: 32, y: 31, z: 0 }, "lava", { observedAt: BASE_TIME }),
  ], { dimension: "the_nether", capturedAt: BASE_TIME }));

  const netherLava = await memory.searchAnchors({ scope: netherCtx.spatialScope, query: "lava" }, netherCtx);
  assert.deepEqual(netherLava.anchors, []);

  for (const [query, expected] of [
    ["lava", ["lava"]],
    ["lava pool", ["lava"]],
    ["lava lake", ["lava"]],
    ["熔岩", ["lava"]],
    ["岩浆", ["lava"]],
    ["岩浆湖", ["lava"]],
    ["岩浆块", ["magma_block"]],
  ] as const) {
    const res = await memory.searchAnchors({ scope: overworldCtx.spatialScope, query, limit: 8 }, overworldCtx);
    assert.deepEqual(res.anchors.map(({ label }) => label), expected, query);
  }

  // Casting all observed lava cells into obsidian revokes the lava patch and indexes obsidian.
  await memory.ingestSnapshot(snapshotOf([
    blockObservation({ x: 10, y: -54, z: 20 }, "obsidian", { observedAt: BASE_TIME + 100 }),
    blockObservation({ x: 11, y: -54, z: 20 }, "obsidian", { observedAt: BASE_TIME + 100 }),
    blockObservation({ x: 12, y: -54, z: 21 }, "obsidian", { observedAt: BASE_TIME + 100 }),
  ], { dimension: "overworld", capturedAt: BASE_TIME + 100 }));

  const afterCast = await memory.searchAnchors({ scope: overworldCtx.spatialScope, query: "lava" }, overworldCtx);
  assert.deepEqual(afterCast.anchors, []);
  const obsAfter = await memory.searchAnchors({ scope: overworldCtx.spatialScope, query: "obsidian" }, overworldCtx);
  assert.deepEqual(obsAfter.anchors.map(({ label }) => label), ["obsidian"]);

  // Explicit target check reports lava unmatched when absent from query results.
  assert.deepEqual(
    findUnmatchedExplicitQueryTargets("lava diamond_ore", [{ label: "diamond_ore" }], [{ label: "diamond_ore", count: 1 }]),
    ["lava"]
  );
  assert.deepEqual(
    findUnmatchedExplicitQueryTargets("熔岩 铁矿", [{ label: "iron_ore" }], [{ label: "iron_ore", count: 1 }]),
    ["lava"]
  );
});

test("open_water anchors index 3x3+ DDA-visible water surfaces while ignoring 1x1/2x2 farm pits and revoking covered or replaced water", async (t) => {
  assert.equal(isResourceAnchorBlock("water", "overworld"), false);
  assert.equal(isResourceAnchorBlock("open_water", "overworld"), true);
  assert.equal(isResourceAnchorBlock("open_water", "the_nether"), false);
  assert.equal(resourceMergeRadius("open_water"), 16);

  const { memory, dispose } = await createSpatialHarness();
  t.after(dispose);
  await memory.initialize();

  const overworldCtx = contextFor(memory, "overworld");
  const netherCtx = contextFor(memory, "the_nether");

  // Non-qualifying water bodies: 1x1 farm irrigation pit, 1x2 trough, 2x2 pit,
  // local_sensor water behind walls, and nether water must never index.
  const nonQualifying: Array<ReturnType<typeof blockObservation>> = [
    blockObservation({ x: 87, y: 80, z: 42 }, "water", { observedAt: BASE_TIME }),
    blockObservation({ x: 100, y: 80, z: 42 }, "water", { observedAt: BASE_TIME }),
    blockObservation({ x: 101, y: 80, z: 42 }, "water", { observedAt: BASE_TIME }),
    blockObservation({ x: 110, y: 80, z: 42 }, "water", { observedAt: BASE_TIME }),
    blockObservation({ x: 111, y: 80, z: 42 }, "water", { observedAt: BASE_TIME }),
    blockObservation({ x: 110, y: 80, z: 43 }, "water", { observedAt: BASE_TIME }),
    blockObservation({ x: 111, y: 80, z: 43 }, "water", { observedAt: BASE_TIME }),
  ];
  // 4x4 local_sensor-only water pocket must stay unindexed (zero-x-ray).
  for (let dx = 0; dx < 4; dx += 1) {
    for (let dz = 0; dz < 4; dz += 1) {
      nonQualifying.push(
        blockObservation({ x: 140 + dx, y: 62, z: 40 + dz }, "water", {
          origin: "local_sensor",
          observedAt: BASE_TIME,
        })
      );
    }
  }
  await memory.ingestSnapshot(snapshotOf(nonQualifying, { dimension: "overworld", capturedAt: BASE_TIME }));

  const netherWater: Array<ReturnType<typeof blockObservation>> = [];
  for (let dx = 0; dx < 3; dx += 1) {
    for (let dz = 0; dz < 3; dz += 1) {
      netherWater.push(blockObservation({ x: dx, y: 32, z: dz }, "water", { observedAt: BASE_TIME }));
    }
  }
  await memory.ingestSnapshot(snapshotOf(netherWater, { dimension: "the_nether", capturedAt: BASE_TIME }));

  assert.deepEqual((await memory.searchAnchors({ scope: overworldCtx.spatialScope, query: "water" }, overworldCtx)).anchors, []);
  assert.deepEqual((await memory.searchAnchors({ scope: netherCtx.spatialScope, query: "water" }, netherCtx)).anchors, []);

  // A 3x3 DDA-visible swamp lake at y=62 (with underwater y=61 beneath it) plus
  // a separate lava pool and amethyst/dripstone blocks for alias disambiguation.
  const lakeObs: Array<ReturnType<typeof blockObservation>> = [
    blockObservation({ x: -30, y: 40, z: -30 }, "lava", { observedAt: BASE_TIME + 10 }),
    blockObservation({ x: -30, y: 45, z: -20 }, "amethyst_cluster", { observedAt: BASE_TIME + 10 }),
    blockObservation({ x: -30, y: 45, z: -10 }, "pointed_dripstone", { observedAt: BASE_TIME + 10 }),
  ];
  for (let dx = 0; dx < 3; dx += 1) {
    for (let dz = 0; dz < 3; dz += 1) {
      lakeObs.push(blockObservation({ x: 40 + dx, y: 62, z: 48 + dz }, "water", { observedAt: BASE_TIME + 10 }));
      lakeObs.push(blockObservation({ x: 40 + dx, y: 61, z: 48 + dz }, "water", { observedAt: BASE_TIME + 10 }));
    }
  }
  await memory.ingestSnapshot(snapshotOf(lakeObs, { dimension: "overworld", capturedAt: BASE_TIME + 10 }));

  const waterLookupCases = [
    ["water", ["open_water"]],
    ["open_water", ["open_water"]],
    ["lake", ["open_water"]],
    ["pond", ["open_water"]],
    ["river", ["open_water"]],
    ["水面", ["open_water"]],
    ["水域", ["open_water"]],
    ["湖泊", ["open_water"]],
    ["河流", ["open_water"]],
    ["找水", ["open_water"]],
    ["lava lake", ["lava"]],
    ["lava pool", ["lava"]],
    ["岩浆湖", ["lava"]],
    ["紫水晶", ["amethyst_cluster"]],
    ["滴水石", ["pointed_dripstone"]],
  ] as const;

  for (const [query, expected] of waterLookupCases) {
    const res = await memory.searchAnchors({ scope: overworldCtx.spatialScope, query, limit: 8 }, overworldCtx);
    assert.deepEqual(res.anchors.map(({ label }) => label), expected, query);
  }

  const lakeRes = await memory.searchAnchors({ scope: overworldCtx.spatialScope, query: "water", limit: 8 }, overworldCtx);
  assert.equal(lakeRes.anchors.length, 1);
  assert.equal(lakeRes.anchors[0]!.coordinates[1], 62, "indexes surface layer y=62 rather than underwater y=61");
  assert.equal(lakeRes.anchors[0]!.observedCount, 9);
  assert.match(lakeRes.anchors[0]!.note ?? "", /open water body/);
  assert.doesNotMatch(lakeRes.anchors[0]!.note ?? "", /block\.mine/);

  // Casting lava over one edge (obsidian at x=40) shrinks the surface below 3x3 and revokes the stale open_water anchor.
  const shrinkObs = [
    blockObservation({ x: 40, y: 62, z: 48 }, "obsidian", { observedAt: BASE_TIME + 50 }),
    blockObservation({ x: 40, y: 62, z: 49 }, "obsidian", { observedAt: BASE_TIME + 50 }),
    blockObservation({ x: 40, y: 62, z: 50 }, "obsidian", { observedAt: BASE_TIME + 50 }),
  ];
  await memory.ingestSnapshot(snapshotOf(shrinkObs, { dimension: "overworld", capturedAt: BASE_TIME + 50 }));

  const afterShrink = await memory.searchAnchors({ scope: overworldCtx.spatialScope, query: "water" }, overworldCtx);
  assert.deepEqual(afterShrink.anchors, [], "shrinking below 3x3 revokes open_water");
  const afterObsidian = await memory.searchAnchors({ scope: overworldCtx.spatialScope, query: "obsidian" }, overworldCtx);
  assert.deepEqual(afterObsidian.anchors.map(({ label }) => label), ["obsidian"]);

  // Covering a separate 3x3 lake from above at y+1 also revokes open_water.
  const lake2: Array<ReturnType<typeof blockObservation>> = [];
  for (let dx = 0; dx < 3; dx += 1) {
    for (let dz = 0; dz < 3; dz += 1) {
      lake2.push(blockObservation({ x: 80 + dx, y: 62, z: 80 + dz }, "water", { observedAt: BASE_TIME + 70 }));
    }
  }
  await memory.ingestSnapshot(snapshotOf(lake2, { dimension: "overworld", capturedAt: BASE_TIME + 70 }));
  assert.equal((await memory.searchAnchors({ scope: overworldCtx.spatialScope, query: "water" }, overworldCtx)).anchors.length, 1);
  await memory.ingestSnapshot(snapshotOf([
    blockObservation({ x: 80, y: 63, z: 80 }, "stone", { observedAt: BASE_TIME + 80 }),
  ], { dimension: "overworld", capturedAt: BASE_TIME + 80 }));
  assert.deepEqual(
    (await memory.searchAnchors({ scope: overworldCtx.spatialScope, query: "water" }, overworldCtx)).anchors,
    [],
    "covering surface water at y+1 drops below 9 open surface cells and revokes open_water"
  );

  // Explicit unmatched query target reports water/open_water when absent.
  assert.deepEqual(
    findUnmatchedExplicitQueryTargets("water iron_ore", [{ label: "iron_ore" }], [{ label: "iron_ore", count: 1 }]),
    ["water"]
  );
  assert.deepEqual(
    findUnmatchedExplicitQueryTargets("water iron_ore", [{ label: "open_water" }, { label: "iron_ore" }], [{ label: "open_water", count: 1 }, { label: "iron_ore", count: 1 }]),
    []
  );
});

test("warped_fungus and crimson_fungus anchors surface nearby observed biome and factual disambiguation in memory and spatial.query", async (t) => {
  const footprints = [
    { dimension: "the_nether", position: { x: -106, y: 51, z: -170 }, visitedAt: BASE_TIME, stale: false, fromPriorSession: false, biome: "crimson_forest" },
  ];
  const { memory, dispose } = await createSpatialHarness({ readFootprints: () => footprints });
  t.after(dispose);
  await memory.initialize();
  const netherCtx = contextFor(memory, "the_nether");

  await memory.ingestSnapshot(snapshotOf([
    // Lone warped_fungus observed inside crimson_forest (within 24m of crimson_forest footprint).
    blockObservation({ x: -106, y: 51, z: -174 }, "warped_fungus", { observedAt: BASE_TIME + 10 }),
    // Distant crimson_fungus seen far from any footprint (>24m).
    blockObservation({ x: 80, y: 51, z: 80 }, "crimson_fungus", { observedAt: BASE_TIME + 20 }),
  ], { dimension: "the_nether", capturedAt: BASE_TIME + 20 }));

  const warpedAnchors = await memory.searchAnchors({ scope: netherCtx.spatialScope, query: "warped" }, netherCtx);
  assert.equal(warpedAnchors.anchors.length, 1);
  assert.equal(warpedAnchors.anchors[0]?.label, "warped_fungus");
  assert.match(warpedAnchors.anchors[0]?.note ?? "", /(?:^|;\s*)near observed biome crimson_forest; lone warped_fungus/);

  const crimsonAnchors = await memory.searchAnchors({ scope: netherCtx.spatialScope, query: "crimson_fungus" }, netherCtx);
  assert.equal(crimsonAnchors.anchors.length, 1);
  assert.match(crimsonAnchors.anchors[0]?.note ?? "", /lone crimson_fungus can also grow in the other Nether forest/);

  const body = createCapabilityBody({
    dimension: "the_nether",
    position: { x: -100.5, y: 51, z: -170.5 },
  });
  const caps = createMinecraftCapabilities({
    body,
    spatial: memory,
  });
  const queried = await caps.querySpatial({ mode: "anchors", query: "warped" });
  assert.equal(queried.status, "completed", queried.summary);
  assert.ok(queried.summary.includes("[biome~crimson_forest]"), queried.summary);
  assert.ok(
    queried.summary.includes("lone warped_fungus/crimson_fungus can spawn naturally in the other Nether forest"),
    queried.summary
  );
});
