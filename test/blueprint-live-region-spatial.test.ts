import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { SpatialFactsPort } from "@ludensagent/cognitive-resources/spatial";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import { createMinecraftAdapterModule } from "../src/module.ts";
import { readSpatialVisionCell } from "../src/spatial/memory.ts";
import { block, createActionAdapter, createActionTransport, startActionAdapter } from "./fixtures/action-owner.ts";
import { MODULE_WORLD, moduleHostInput } from "./fixtures/module-catalog.ts";
import { contextFor, createSpatialHarness } from "./fixtures/spatial-fixtures.ts";

const eyeCell = { x: 0, y: 65, z: 0 };
const clear = { x: 1, y: 65, z: 0 };
const wall = { x: 2, y: 65, z: 0 };
const hidden = { x: 3, y: 65, z: 0 };

const corridor = [
  block("air", eyeCell),
  block("air", clear),
  block("stone", wall),
  block("diamond_ore", hidden),
  block("air", { x: 4, y: 65, z: 0 }),
];

async function startSpatialAdapter(t: TestContext, blocks: ReturnType<typeof block>[]) {
  const transport = createActionTransport({ blocks });
  const adapter = createActionAdapter(transport);
  t.after(() => adapter.shutdown());
  const bot = await startActionAdapter(adapter, transport);
  const pose = adapter.captureSnapshot({ includeNotableBlocks: false });
  const { memory, dispose } = await createSpatialHarness({
    sourceEpoch: pose.sourceEpoch,
    world: {
      worldId: "save-alpha",
      generation: "gen-1",
      adapterWorldIdentity: pose.worldIdentity,
    },
  });
  t.after(dispose);
  await memory.initialize();
  return { adapter, bot, memory };
}

test("verified snapshot positions validate at capture and persist empty cells and solid state", async (t) => {
  const farmland = { x: 1, y: 64, z: 0 };
  const { adapter, memory } = await startSpatialAdapter(t, [
    block("air", eyeCell),
    block("air", clear),
    block("farmland", farmland, { props: { moisture: 7 } }),
    block("oak_planks", wall),
  ]);

  for (const [label, verifiedViewCells] of [
    ["fractional coordinate", [{ ...clear, x: 1.25 }]],
    ["over limit", Array.from({ length: 129 }, () => clear)],
    ["non-array", null],
  ] as const) {
    assert.throws(
      () => Reflect.apply(adapter.captureSnapshot, adapter, [{ verifiedViewCells }]),
      { name: "TypeError", message: /verifiedViewCells/ },
      label
    );
  }

  const snap = adapter.captureSnapshot({
    navigationSampleRadius: 2,
    sampleCells: [clear, wall, farmland],
    verifiedViewCells: [clear, wall, farmland, clear],
  });
  assert.equal(snap.observations.find((obs) => obs.key === "world.nav_block.2,65,0")?.origin, "local_sensor");
  const verified = snap.observations.filter((obs) => obs.key.startsWith("world.verified_view_block."));
  assert.equal(verified.length, 3);
  assert.ok(verified.every((obs) => obs.origin === "current_view" && obs.method === "bot.blockAt.dda"));
  assert.ok(!snap.observations.some((obs) => obs.key.startsWith("world.sample_block.")));

  await memory.ingestSnapshot(snap);
  const clearRead = await readCell(memory, contextFor(memory), clear);
  assert.equal(clearRead.coverage.observedEmpty, 1);
  const solidRead = await readCell(memory, contextFor(memory), wall);
  assert.equal(solidRead.elements[0]?.material, "oak_planks");
  const evidence = readSpatialVisionCell(memory, "overworld", farmland);
  assert.equal(evidence.observed, true);
  if (evidence.observed) {
    assert.equal(evidence.source, "vision");
    assert.deepEqual(evidence.state.properties, { moisture: "7" });
  }
});

test("inspectBox remembers visible air omitted from its result and keeps wall-hidden cells unknown", async (t) => {
  const { adapter, memory } = await startSpatialAdapter(t, corridor);
  const caps = createMinecraftCapabilities({ body: adapter, spatial: memory });
  const result = caps.inspectBox({ min: clear, max: hidden, includeEmpty: false });
  assert.equal(result.status, "completed");
  assert.deepEqual(result.cells.map(({ position, status, block }) => [position, status, block]), [
    [wall, "observed", "stone"],
    [hidden, "occluded", undefined],
  ]);
  // Use the memory ingestion queue to await inspectBox's asynchronous write.
  await memory.ingestSnapshot(adapter.captureSnapshot({ includeNotableBlocks: false }));
  const context = contextFor(memory);
  assert.equal((await readCell(memory, context, clear)).coverage.observedEmpty, 1);
  assert.equal((await readCell(memory, context, wall)).elements[0]?.material, "stone");
  const hiddenRead = await readCell(memory, context, hidden);
  assert.equal(hiddenRead.coverage.unknown, 1);
  assert.equal(hiddenRead.elements[0]?.material ?? null, null);
});

test("inspectBox surveys 512 visible cells and remembers evidence beyond one snapshot", async (t) => {
  const floor = ["stone", "stone", "deepslate", "andesite", "diorite", "granite", "tuff", "gravel"];
  const notable = ["deepslate_diamond_ore", "rail", "oak_planks", "lava"];
  const blocks = Array.from({ length: 512 }, (_, index) => {
    const x = index % 8;
    const y = 63 + Math.floor(index / 64);
    const z = Math.floor(index / 8) % 8;
    const name = y > 63 ? "air" : z === 7 ? notable[x] ?? "stone" : floor[x]!;
    return block(name, { x, y, z });
  });
  const { adapter, memory } = await startSpatialAdapter(t, blocks);
  const caps = createMinecraftCapabilities({ body: adapter, spatial: memory });
  const min = { x: 0, y: 63, z: 0 };
  const max = { x: 7, y: 70, z: 7 };
  const result = caps.inspectBox({ min, max, includeEmpty: false });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.counts, { total: 512, observed: 512, empty: 448, occluded: 0, notLoaded: 0 });
  assert.equal(result.cells.length, 64);
  assert.match(result.summary, /floors=62@\(0,63,0\),\(0,63,1\),\(1,63,0\) air_y=64\.\.70/);
  const bulkStart = result.summary.indexOf("stonex");
  assert.ok(bulkStart >= 0, result.summary);
  for (const name of notable) {
    const index = result.summary.indexOf(`${name}x1@`);
    assert.ok(index >= 0 && index < bulkStart, result.summary);
  }

  const upperAir = caps.inspectBox({ min: { ...min, y: 70 }, max });
  assert.match(upperAir.summary, /floors=0 air_y=70\.\.70/);
  await memory.ingestSnapshot(adapter.captureSnapshot({ includeNotableBlocks: false }));
  const context = contextFor(memory);
  assert.equal((await readCell(memory, context, { x: 7, y: 69, z: 7 })).coverage.observedEmpty, 1);
  assert.equal((await readCell(memory, context, { x: 0, y: 63, z: 7 })).elements[0]?.material, "deepslate_diamond_ore");
});

test("region inspection and build flushing fail closed from an opaque or unloaded eye voxel", async (t) => {
  for (const [label, eyeBlock, expectedEyeStatus] of [
    ["opaque", "stone", "observed"],
    ["unloaded", null, "not_loaded"],
  ] as const) {
    await t.test(label, async (t) => {
      const { adapter, bot, memory } = await startSpatialAdapter(t, corridor);
      if (eyeBlock === null) bot.removeBlock(eyeCell);
      else bot.setBlock(block(eyeBlock, eyeCell));
      const caps = createMinecraftCapabilities({ body: adapter, spatial: memory });
      const inspected = caps.inspectBox({ min: eyeCell, max: wall });
      assert.deepEqual(inspected.cells.map(({ status }) => status), [
        expectedEyeStatus, "occluded", "occluded",
      ]);
      const built = await caps.applyBuildBatch({
        steps: [{ kind: "place", item: "stone", position: wall }],
      });
      assert.equal(built.stepOutcomes[0]?.alreadySatisfied, true);
      const wallRead = await readCell(memory, contextFor(memory), wall);
      assert.equal(wallRead.coverage.observedOccupied, 1);
      assert.equal(wallRead.elements[0]?.material ?? null, null);
    });
  }
});

test("an already-satisfied build batch flushes visible state and redacts an occluded cell", async (t) => {
  const farmland = { x: 1, y: 64, z: 1 };
  const crop = { ...farmland, y: 65 };
  const { adapter, memory } = await startSpatialAdapter(t, [
    ...corridor.filter(({ name }) => name !== "stone"),
    block("cobblestone", wall),
    block("farmland", farmland, { props: { moisture: 7 } }),
    block("wheat", crop, { props: { age: 7 } }),
  ]);
  const caps = createMinecraftCapabilities({ body: adapter, spatial: memory });
  const result = await caps.applyBuildBatch({
    steps: [
      { kind: "mine", position: clear },
      { kind: "place", position: wall, item: "cobblestone" },
      { kind: "place", position: hidden, item: "diamond_ore" },
      { kind: "use_item", position: farmland, item: "wheat_seeds" },
    ],
  });
  assert.equal(result.status, "completed", result.summary);
  assert.deepEqual(result.stepOutcomes.map(({ alreadySatisfied }) => alreadySatisfied), [true, true, true, true]);
  assert.deepEqual(result.actions, []);

  const context = contextFor(memory);
  assert.equal((await readCell(memory, context, clear)).coverage.observedEmpty, 1);
  assert.equal((await readCell(memory, context, wall)).elements[0]?.material, "cobblestone");
  assert.equal((await readCell(memory, context, farmland)).elements[0]?.material, "farmland");
  assert.equal((await readCell(memory, context, crop)).elements[0]?.material, "wheat");
  const hiddenRead = await readCell(memory, context, hidden);
  assert.equal(hiddenRead.coverage.observedOccupied, 1);
  assert.equal(hiddenRead.elements[0]?.material ?? null, null);
  const hiddenEvidence = readSpatialVisionCell(memory, "overworld", hidden);
  assert.equal(hiddenEvidence.observed && hiddenEvidence.source, "local_rescan");
});

test("the live host observes and remembers visible region cells across movement", async (t) => {
  const roof = { ...clear, y: 66 };
  const transport = createActionTransport({
    blocks: [...corridor, block("air", roof)],
  });
  const directory = await mkdtemp(join(tmpdir(), "blueprint-live-region-"));
  const module = createMinecraftAdapterModule({
    createBot: (options) => {
      const bot = transport.createBot(options);
      const spawned = transport.bots.at(-1)!;
      queueMicrotask(() => spawned.emit("spawn"));
      return bot;
    },
    spatial: true,
  });
  const host = await module.createHost(await moduleHostInput(directory, transport));
  t.after(async () => {
    await host.shutdown();
    await rm(directory, { recursive: true, force: true });
  });
  const bounds = { min: clear, max: { ...hidden, y: 66 } };
  assert.ok(host.observeSpatialRegion);
  assert.deepEqual(await host.observeSpatialRegion(bounds), []);
  const lease = host.openLease({ portId: "port", scopeId: "scope" });
  await lease.gameAdapterPort.initialize?.();
  assert.deepEqual(await host.observeSpatialRegion(bounds, AbortSignal.abort()), []);

  const result = await host.observeSpatialRegion(bounds);
  assert.deepEqual(result, [
    { ...clear, status: "observed", actual: "empty", empty: true },
    { ...roof, status: "observed", actual: "empty", empty: true },
    { ...wall, status: "observed", actual: "stone", empty: false },
  ]);
  const bot = transport.bots[0]!;
  bot.setBlock(block("stone", eyeCell));
  assert.deepEqual(await host.observeSpatialRegion({ min: eyeCell, max: wall }), [
    { ...eyeCell, status: "observed", actual: "stone", empty: false },
  ]);
  bot.removeBlock(eyeCell);
  assert.deepEqual(await host.observeSpatialRegion(bounds), []);

  bot.setPosition(4.5, 64, 0.5);
  assert.deepEqual(await host.observeSpatialRegion({ min: clear, max: clear }), []);
  assert.deepEqual(await host.observeSpatialRegion({
    min: { ...clear, x: 100 }, max: { ...clear, x: 101 },
  }), []);

  const spatial = host.spatialFacts;
  const identity = host.readSpatialIdentity?.("overworld");
  assert.ok(spatial && identity);
  const context = {
    scope: { type: "world" as const, worldId: MODULE_WORLD.worldId },
    spatialScope: identity.scope,
  };
  for (const pos of [clear, roof]) {
    assert.equal((await readCell(spatial, context, pos)).coverage.observedEmpty, 1);
  }
  assert.equal((await readCell(spatial, context, wall)).elements[0]?.material, "stone");
  assert.equal((await readCell(spatial, context, hidden)).coverage.unknown, 1);

  // A fully loaded air volume exceeds the live cell cap without any occlusion.
  bot.setPosition(40.5, 64, 0.5);
  bot.blockAt = (pos) => block("air", pos);
  const large = await host.observeSpatialRegion({
    min: { x: 32, y: 57, z: -8 },
    max: { x: 48, y: 73, z: 8 },
  });
  assert.equal(large.length, 4_096);
  assert.ok(large.some(({ x, y, z }) => x === 40 && y === 65 && z === 0));
  assert.ok(!large.some(({ x, y, z }) => x === 32 && y === 57 && z === -8));
  const last = large.at(-1)!;
  assert.equal((await readCell(spatial, context, last)).coverage.observedEmpty, 1);

  await host.shutdown();
  assert.deepEqual(await host.observeSpatialRegion(bounds), []);
});

async function readCell(
  port: SpatialFactsPort,
  context: Parameters<SpatialFactsPort["readWindow"]>[1],
  position: { x: number; y: number; z: number }
) {
  assert.ok(context.spatialScope);
  const coords = [position.x, position.y, position.z] as const;
  const result = await port.readWindow({
    scope: context.spatialScope,
    target: {
      kind: "metric-window",
      bounds: {
        kind: "bounds-3d",
        frameRef: context.spatialScope.frameRef,
        min: coords,
        max: coords,
      },
    },
    fields: ["occupancy", "material"],
    limits: {
      maxElements: 1,
      maxPartitions: 1,
      maxSnapshotBytes: 1_000_000,
      maxResultBytes: 1_000_000,
      timeoutMs: 5_000,
    },
  }, context);
  return result.snapshot;
}
