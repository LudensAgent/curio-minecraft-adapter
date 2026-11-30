import assert from "node:assert/strict";
import test from "node:test";

import { createSpatialFactsBridge } from "@ludens/cognitive-resources/spatial";

import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";

import {
  actionResult,
  blockObservation,
  contextFor,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

const BASE_TIME = 1_700_000_000_000;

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
  ] as const;
  const bulk = [
    "stone", "deepslate", "cobblestone", "granite", "diorite", "andesite", "tuff",
    "netherrack", "basalt", "blackstone", "end_stone", "dirt", "grass_block", "sand",
    "red_sand", "gravel", "water", "lava", "oak_leaves", "short_grass",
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
    ["下界砖 要塞", ["nether_bricks", "nether_brick_stairs", "spawner"]],
    ["fortress", ["nether_bricks", "nether_brick_stairs", "spawner"]],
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
    blockObservation({ x: 200 + index, y: 64, z: 0 }, "oak_log", { observedAt: BASE_TIME + index + 1 })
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
  assert.ok(centerless.anchors.every(({ label, stale }) => label === "oak_log" && stale === false));
  assert.deepEqual(centerless.anchors[0]?.coordinates, [269, 64, 0]);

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
    visit(40, 72, 40), visit(-4, 72, -4), visit(-4, 72, 0), visit(0, 72, -4),
    ...Array.from({ length: 31 }, (_, index) => visit(0, 72 - index * 4, 0)),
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
    { query: "fortress" },
    { query: "床" },
    { query: "牛" },
    { query: "?" },
  ] as const) {
    const result = await memory.searchAnchors({ scope, ...query }, context);
    assert.equal(result.totalMatched, 0, query.query);
    assert.deepEqual(result.labelCounts, [], query.query);
  }
  assert.equal(footprintReads, 1);

  const whitespace = await memory.searchAnchors({ scope, query: "   " }, context);
  assert.ok(whitespace.anchors.some(({ label }) => label === "visited_shaft_entry"));
});
