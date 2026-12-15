import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";

import { createMinecraftAdapterModule } from "../src/module.ts";
import {
  createMinecraftSpatialMemory,
  MINECRAFT_SPATIAL_RECALL_VOCABULARY,
} from "../src/spatial/index.ts";
import {
  blockObservation,
  contextFor,
  createSpatialHarness,
  snapshotOf,
} from "./fixtures/spatial-fixtures.ts";

test("spatial memory declares spatial.read.partition-summaries/v1 and summarizes morphology, cross-section roofs, foliage, and zero-x-ray tags", async (t) => {
  const harness = await createSpatialHarness();
  await harness.memory.initialize();
  t.after(async () => {
    await harness.dispose();
  });

  const scope = harness.memory.createScope("overworld");
  const context = contextFor(harness.memory, "overworld");

  const described = await harness.memory.describe({ scope }, context);
  assert.ok(
    described.spaces[0]?.capabilities.some(
      (cap) => cap.operationId === "spatial.read.partition-summaries/v1",
    ),
    "describe() must declare spatial.read.partition-summaries/v1",
  );

  const observations = [];

  // 1) Section (cx=0, sy=1, cz=0): wide 6x6x4 dark underground cave at x=2..7, y=18..21, z=2..7
  for (let x = 2; x <= 7; x += 1) {
    for (let z = 2; z <= 7; z += 1) {
      observations.push(blockObservation({ x, y: 17, z }, "stone"));
      for (let y = 18; y <= 21; y += 1) {
        observations.push(blockObservation({ x, y, z }, "air"));
      }
      observations.push(blockObservation({ x, y: 22, z }, "stone"));
    }
  }
  // Hidden ore behind wall observed ONLY via local_rescan (must never leak into tags!)
  observations.push(
    blockObservation({ x: 1, y: 18, z: 2 }, "diamond_ore", {
      origin: "local_sensor",
      method: "local_rescan",
    }),
  );

  // 2) Section (cx=2, sy=1, cz=0): narrow 1x3 tunnel at x=34, y=18..20, z=1..12
  for (let z = 1; z <= 12; z += 1) {
    observations.push(blockObservation({ x: 34, y: 17, z }, "stone"));
    observations.push(blockObservation({ x: 34, y: 18, z }, "air"));
    observations.push(blockObservation({ x: 34, y: 19, z }, "air"));
    observations.push(blockObservation({ x: 34, y: 20, z }, "air"));
    observations.push(blockObservation({ x: 34, y: 21, z }, "stone"));
  }

  // 3) Section (cx=4, sy=1, cz=0): lit 4x4 cave with torch at x=66..69, y=18..20, z=2..5
  for (let x = 66; x <= 69; x += 1) {
    for (let z = 2; z <= 5; z += 1) {
      observations.push(blockObservation({ x, y: 17, z }, "deepslate"));
      for (let y = 18; y <= 20; y += 1) {
        const block = x === 66 && y === 18 && z === 2 ? "torch" : "air";
        observations.push(blockObservation({ x, y, z }, block));
      }
      observations.push(blockObservation({ x, y: 21, z }, "deepslate"));
    }
  }

  // 4) Section (cx=6, sy=4, cz=0): open forest with oak_leaves canopy over grass_block
  for (let x = 98; x <= 105; x += 1) {
    for (let z = 2; z <= 9; z += 1) {
      observations.push(blockObservation({ x, y: 65, z }, "grass_block"));
      for (let y = 66; y <= 70; y += 1) {
        observations.push(blockObservation({ x, y, z }, "air"));
      }
      observations.push(blockObservation({ x, y: 71, z }, "oak_leaves"));
    }
  }

  // 5) Cross-section tall cavern: open air in (cx=8, sy=0, cz=0) y=10..15 with stone roof in (cx=8, sy=1, cz=0) y=18
  for (let x = 130; x <= 135; x += 1) {
    for (let z = 2; z <= 7; z += 1) {
      observations.push(blockObservation({ x, y: 9, z }, "stone"));
      for (let y = 10; y <= 15; y += 1) {
        observations.push(blockObservation({ x, y, z }, "air"));
      }
      observations.push(blockObservation({ x, y: 18, z }, "stone"));
    }
  }

  // 6) Section (cx=10, sy=4, cz=0): water body + lava hazard
  for (let x = 160; x <= 165; x += 1) {
    for (let z = 0; z <= 4; z += 1) {
      observations.push(blockObservation({ x, y: 64, z }, "water"));
    }
  }
  observations.push(blockObservation({ x: 166, y: 64, z: 0 }, "lava"));

  await harness.memory.ingestSnapshot(snapshotOf(observations, { dimension: "overworld" }));

  const res = await harness.memory.readPartitionSummaries({ scope }, context);
  assert.equal(res.truncated, false);
  const byId = new Map(res.summaries.map((s) => [s.partitionId, s]));

  const darkCave = byId.get("section:0,0,1");
  assert.ok(darkCave !== undefined, "expected dark cave section:0,0,1");
  assert.equal(darkCave.enclosedRatio, 1);
  assert.equal(darkCave.maxHorizontalSpan, 6);
  assert.deepEqual(darkCave.verticalClearanceRange, [4, 4]);
  assert.equal(darkCave.walkableCount, 36);
  assert.equal(darkCave.tags?.["light:artificial"], undefined);
  assert.equal(darkCave.tags?.diamond_ore, undefined, "local_rescan solid must not leak into tags");
  assert.ok((darkCave.tags?.stone ?? 0) > 0);

  const narrowTunnel = byId.get("section:2,0,1");
  assert.ok(narrowTunnel !== undefined, "expected narrow tunnel section:2,0,1");
  assert.equal(narrowTunnel.maxHorizontalSpan, 1, "1-wide tunnel must have maxHorizontalSpan=1");
  assert.equal(narrowTunnel.enclosedRatio, 1);

  const litCave = byId.get("section:4,0,1");
  assert.ok(litCave !== undefined, "expected lit cave section:4,0,1");
  assert.equal(litCave.tags?.["light:artificial"], 1);
  assert.equal(litCave.tags?.torch, 1);

  const forest = byId.get("section:6,0,4");
  assert.ok(forest !== undefined, "expected forest section:6,0,4");
  assert.equal(forest.enclosedRatio, 0, "oak_leaves canopy must not count as an enclosing roof");
  assert.equal(forest.terrainRelief, 0);
  assert.equal(forest.maxHorizontalSpan, 8);

  const tallCavernLower = byId.get("section:8,0,0");
  assert.ok(tallCavernLower !== undefined, "expected lower cavern section:8,0,0");
  assert.equal(
    tallCavernLower.enclosedRatio,
    1,
    "stone roof in sy=1 must enclose unroofed air columns directly below in sy=0",
  );

  const waterAndLava = byId.get("section:10,0,4");
  assert.ok(waterAndLava !== undefined, "expected water/lava section:10,0,4");
  assert.equal(waterAndLava.tags?.water, 30);
  assert.deepEqual(waterAndLava.hazardTags, ["lava"]);
});

test("partition summaries persist via sidecar on checkpoint and backfill from sqlite when sidecar is missing", async (t) => {
  const harness = await createSpatialHarness();
  await harness.memory.initialize();
  t.after(async () => {
    await harness.dispose();
  });
  const databasePath = harness.databasePath;
  const sidecarPath = join(dirname(databasePath), "partition-summaries.json");

  const observations = [];
  for (let x = 2; x <= 6; x += 1) {
    for (let z = 2; z <= 6; z += 1) {
      observations.push(blockObservation({ x, y: 19, z }, "stone"));
      observations.push(blockObservation({ x, y: 20, z }, "air"));
      observations.push(blockObservation({ x, y: 21, z }, "air"));
      observations.push(blockObservation({ x, y: 22, z }, "stone"));
    }
  }

  await harness.memory.ingestSnapshot(snapshotOf(observations, { dimension: "overworld" }));
  await harness.memory.checkpoint();
  await harness.memory.close();
  assert.equal(existsSync(sidecarPath), true, "checkpoint must persist partition-summaries.json sidecar");

  // Reopen with sidecar intact
  const second = createMinecraftSpatialMemory(harness.config);
  await second.initialize();
  const scope2 = second.createScope("overworld");
  const res2 = await second.readPartitionSummaries({ scope: scope2 }, contextFor(second, "overworld"));
  assert.equal(res2.summaries.length, 1);
  assert.equal(res2.summaries[0]!.maxHorizontalSpan, 5);
  await second.close();

  // Delete sidecar and reopen: cold lazy SQLite backfill must recover the exact summary
  await rm(sidecarPath, { force: true });
  const third = createMinecraftSpatialMemory(harness.config);
  await third.initialize();
  const scope3 = third.createScope("overworld");
  const res3 = await third.readPartitionSummaries({ scope: scope3 }, contextFor(third, "overworld"));
  assert.equal(res3.summaries.length, 1);
  assert.equal(res3.summaries[0]!.maxHorizontalSpan, 5);
  assert.equal(res3.summaries[0]!.enclosedRatio, 1);
  await third.close();
});

test("adapter module exposes MINECRAFT_SPATIAL_RECALL_VOCABULARY through spatialFor", () => {
  const mod = createMinecraftAdapterModule({ spatial: true });
  const bound = mod.spatialFor?.({
    environment: {
      sourceId: "src",
      sourceEpoch: "1",
      worldId: "w1",
      generation: "g1",
    },
    world: { worldId: "w1", worldKey: "w1", generation: "g1" },
    dimension: "overworld",
  }) as { readonly recallVocabulary?: readonly unknown[] } | undefined;
  assert.ok(bound !== undefined, "expected spatialFor binding");
  assert.equal(bound.recallVocabulary, MINECRAFT_SPATIAL_RECALL_VOCABULARY);
  assert.ok(MINECRAFT_SPATIAL_RECALL_VOCABULARY.length >= 8);
});

test("partition summaries inject observed footprint biome tags within the 32-tag cap and expose Nether biome recall predicates", async (t) => {
  const footprints = [
    { dimension: "the_nether", position: { x: 4, y: 36, z: 4 }, visitedAt: 1_000, stale: false, fromPriorSession: false, biome: "crimson_forest" },
    { dimension: "the_nether", position: { x: 8, y: 36, z: 6 }, visitedAt: 2_000, stale: false, fromPriorSession: false, biome: "crimson_forest" },
    { dimension: "the_nether", position: { x: 36, y: 36, z: 4 }, visitedAt: 3_000, stale: false, fromPriorSession: false, biome: "warped_forest" },
    { dimension: "overworld", position: { x: 4, y: 36, z: 4 }, visitedAt: 4_000, stale: false, fromPriorSession: false, biome: "plains" },
  ];
  const harness = await createSpatialHarness({ readFootprints: () => footprints });
  await harness.memory.initialize();
  t.after(async () => {
    await harness.dispose();
  });

  const scope = harness.memory.createScope("the_nether");
  const context = contextFor(harness.memory, "the_nether");

  // Section (0,0,2): crimson_forest with 32 distinct block types + 1 lone warped_fungus (must NOT exceed 32 tags or match warped_forest!)
  const distinctMaterials = Array.from({ length: 32 }, (_, idx) => `block_kind_${idx}`);
  const observations = [
    ...distinctMaterials.map((name, idx) =>
      blockObservation({ x: idx % 16, y: 34 + Math.floor(idx / 16), z: 2 }, name)
    ),
    blockObservation({ x: 4, y: 36, z: 4 }, "warped_fungus"),
    blockObservation({ x: 36, y: 35, z: 4 }, "warped_nylium"),
    blockObservation({ x: 36, y: 36, z: 4 }, "air"),
  ];
  await harness.memory.ingestSnapshot(snapshotOf(observations, { dimension: "the_nether" }));

  const res = await harness.memory.readPartitionSummaries({ scope }, context);
  const byId = new Map(res.summaries.map((s) => [s.partitionId, s]));

  const crimson = byId.get("section:0,0,2");
  assert.ok(crimson !== undefined, "expected section:0,0,2");
  assert.equal(crimson.tags?.["biome:crimson_forest"], 2);
  assert.equal(crimson.tags?.["biome:plains"], undefined, "other dimension footprints must not leak");
  assert.ok(
    Object.keys(crimson.tags ?? {}).length <= 32,
    `merged tags must respect maxTagsPerSummary=32, got ${Object.keys(crimson.tags ?? {}).length}`
  );

  const warped = byId.get("section:2,0,2");
  assert.ok(warped !== undefined, "expected section:2,0,2");
  assert.equal(warped.tags?.["biome:warped_forest"], 1);
  assert.equal(warped.tags?.warped_nylium, 1);

  const warpedConcept = MINECRAFT_SPATIAL_RECALL_VOCABULARY.find((c) => c.concept === "warped_forest");
  assert.ok(warpedConcept !== undefined, "expected warped_forest recall concept");
  assert.ok(warpedConcept.aliases.includes("诡异森林"));
  assert.ok(warpedConcept.predicate.includeTags?.includes("biome:warped_forest"));
  assert.ok(warpedConcept.predicate.includeTags?.includes("warped_nylium"));
  assert.equal(
    warpedConcept.predicate.includeTags?.includes("warped_fungus"),
    false,
    "lone warped_fungus must NOT be treated as a warped_forest biome confirmation tag"
  );
});
