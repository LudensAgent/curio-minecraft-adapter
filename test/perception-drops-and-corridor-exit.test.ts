import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";

import { createMinecraftAdapterModule, MINECRAFT_ADAPTER_ID, type MinecraftAdapterHost } from "../src/module.ts";
import { isEntityOccludedByTerrain } from "../src/perception/blocks.ts";
import { DEFAULT_ENTITY_VISIBILITY_CONFIG, scanMinecraftEntities } from "../src/perception/entity-visibility.ts";
import { castVisibilityRay, type MinecraftVisibilityBlockSample } from "../src/perception/visibility.ts";
import { readMinecraftVisibilityEntities } from "../src/perception/visibility-seam.ts";
import { resolveConnectedSurfaceExit, type MinecraftFootprintFact } from "../src/spatial/footprints.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/index.ts";
import { blockObservation, snapshotOf } from "./fixtures/spatial-fixtures.ts";
import { createActionTransport, block } from "./fixtures/action-owner.ts";
import { moduleHostInput } from "./fixtures/module-catalog.ts";

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const pocketPose = { eye: { x: 0.5, y: 2.62, z: 0.5 }, yaw: -Math.PI / 2, pitch: 0 };
const step = (x: number, y: number) => x < 2 ? y === 1 : y === 0;

const occupiesItemCell = (x: number, y: number, z: number) => x === 3 && y === 1 && z === 0;

for (const [label, itemY, itemZ, stone, seen] of [
  ["open lower pocket past a step", 1.15, 0.5, step, true],
  ["solid wall", 1.15, 0.5, (x: number, y: number) => step(x, y) || x === 2, false],
  ["solid ceiling", 1.15, 0.5, (x: number, y: number) => step(x, y) || (x >= 2 && y === 2), false],
  ["opaque item cell at high fractional Y", 1.92, 0.5, occupiesItemCell, false],
  ["opaque item cell near a horizontal edge", 1.15, 0.1, occupiesItemCell, false],
] as const) {
  test(`compact drop occlusion respects terrain — ${label}`, async () => {
    const position = { x: 3.5, y: itemY, z: itemZ };
    const observed = await scanMinecraftEntities({
      pose: pocketPose,
      scope: {
        ownerId: "owner", worldIdentity: "world", worldGeneration: "generation",
        dimension: "overworld", sourceEpoch: 1, environmentRevision: "revision",
      },
      config: DEFAULT_ENTITY_VISIBILITY_CONFIG,
      candidates: [{ entityId: 1482, name: "item", type: "other", position, height: 0.25, observedAt: 1 }],
      candidatesTruncated: false,
      castRay: (direction, maxDistance, maxSteps) => castVisibilityRay({
        pose: pocketPose,
        bounds: { minY: -64, height: 384 },
        direction,
        maxDistance,
        maxSteps,
        readBlock: ({ x, y, z }): MinecraftVisibilityBlockSample => stone(x, y, z)
          ? { status: "observed", name: "stone", stateId: 1, properties: {}, shapes: [[0, 0, 0, 1, 1, 1]], observedAt: 1 }
          : { status: "observed", name: "air", stateId: 0, properties: {}, shapes: [], observedAt: 1 },
      }),
      now: () => 1,
      yieldControl: async () => {},
      isScopeCurrent: () => true,
    });
    assert.deepEqual(
      {
        seen: observed.seen.map(({ entityId, point }) => ({ entityId, point })),
        occluded: isEntityOccludedByTerrain((x, y, z) => stone(x, y, z) ? "stone" : "air", pocketPose.eye, position, 0.25),
      },
      { seen: seen ? [{ entityId: 1482, point: "body_90" }] : [], occluded: !seen }
    );
  });
}

function visits(
  cells: readonly (readonly [number, number, number])[],
  dimension = "overworld"
): MinecraftFootprintFact[] {
  return cells.map(([x, y, z], index) => ({
    dimension,
    position: { x, y, z },
    visitedAt: index + 1,
    stale: false,
    fromPriorSession: false,
  }));
}

const currentPosition = { x: -68, y: 36, z: -57 };
const corridor = visits([
  [-110, 74, -56], [-97, 67, -56], [-94, 62, -57], [-90, 58, -57],
  [-86, 54, -57], [-82, 50, -57], [-78, 46, -57], [-74, 42, -57],
  [-70, 38, -57], ...Array.from({ length: 33 }, (_, i) => [-127, -61 + i * 4, -117] as const),
]);
const westExit = {
  position: { x: -97, y: 67, z: -56 },
  horizontalDistance: 29,
  verticalDelta: 31,
  bearing: "W",
};
const distantShaft = visits([
  [-12, 74, -12], [7, 39, 3], [7, 42, 3], [7, 46, 3], [7, 50, 3],
  [7, 54, 3], [7, 58, 3], [7, 62, 3], [7, 67, 3],
]);

for (const [label, entries, position, expected] of [
  ["neighbor seed before the current visit is recorded", corridor, currentPosition, westExit],
  ["exact bucket seed", [...corridor, ...visits([[-68, 36, -57]], "the_nether"),
    { ...corridor[0]!, position: currentPosition, visitedAt: 100 }], currentPosition, westExit],
  ["eleven below the reference", corridor, { x: -94, y: 63, z: -57 }, null],
  ["twelve below the reference", corridor, { x: -94, y: 62, z: -57 },
    { ...westExit, horizontalDistance: 3, verticalDelta: 5 }],
  ["empty dimension", visits([[-68, 36, -57]], "the_nether"), currentPosition, null],
  ["neighbor seed more than seven meters away", distantShaft, { x: 0, y: 36, z: 0 }, null],
  ["separate shafts in adjacent buckets", [...distantShaft, ...visits([[0, 36, 0]])], { x: 0, y: 36, z: 0 }, null],
  ["any stance within seven meters can seed a bucket", [
    ...distantShaft.filter(({ position }) => position.y !== 39),
    ...visits([[7, 36, 3], [7, 39, 0]]).map((entry) => ({ ...entry, visitedAt: entry.visitedAt + 100 })),
  ], { x: 0, y: 39, z: 0 }, {
    position: { x: 7, y: 67, z: 3 }, horizontalDistance: 8, verticalDelta: 28, bearing: "SE",
  }],
  ["fallback seed is already at a surface mouth", visits([[-12, 68, -12], [0, 61, 0]]),
    { x: 0, y: 56, z: 0 }, null],
] as const) {
  test(`resolves a corridor exit from visited stances — ${label}`, () => {
    assert.deepEqual(resolveConnectedSurfaceExit(entries, { dimension: "overworld", currentPosition: position }), expected);
  });
}

for (const nonOverworld of ["the_nether", "the_end"] as const) {
  test(`resolveConnectedSurfaceExit returns null outside overworld — ${nonOverworld}`, () => {
    const dimCorridor = visits(
      [
        [-110, 74, -56], [-97, 67, -56], [-94, 63, -57], [-90, 59, -57],
        [-86, 55, -57], [-82, 51, -57], [-78, 47, -57], [-74, 43, -57],
        [-70, 39, -57],
      ],
      nonOverworld
    );
    assert.equal(
      resolveConnectedSurfaceExit(dimCorridor, {
        dimension: nonOverworld,
        currentPosition,
        anchor: { x: -110, y: 74, z: -56 },
      }),
      null
    );
  });
}

test("Non-overworld dimensions never emit minecraft:corridor_exit observations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "nether-no-corridor-exit-"));
  const netherCorridor = [
    { x: -110, y: 74, z: -56 },
    { x: -97, y: 67, z: -56 },
    { x: -94, y: 63, z: -57 },
    { x: -90, y: 59, z: -57 },
    { x: -86, y: 55, z: -57 },
    { x: -82, y: 51, z: -57 },
    { x: -78, y: 47, z: -57 },
    { x: -74, y: 43, z: -57 },
    { x: -70, y: 39, z: -57 },
  ];
  const transport = createActionTransport({
    dimension: "the_nether",
    onGround: true,
    blocks: netherCorridor.map(({ x, y, z }) => block("netherrack", { x, y: y - 1, z })),
  });
  let now = 1_700_000_000_000;
  const module = createMinecraftAdapterModule({ createBot: transport.createBot, spatial: true });
  const host = await module.createHost({
    ...(await moduleHostInput(directory, transport)),
    clock: () => now,
  });
  try {
    const lease = host.openLease({ portId: "port-nether-exit", scopeId: "scope-nether-exit" });
    const initialized = lease.gameAdapterPort.initialize?.();
    await waitFor(() => transport.bots.length === 1, "nether bot");
    const bot = transport.bots[0]!;
    bot.emit("spawn");
    await initialized;
    bot.entity.onGround = true;
    for (const { x, y, z } of netherCorridor) {
      now += 1_000;
      bot.setPosition(x + 0.5, y, z + 0.5);
      host.subscribeObservations?.(() => {})?.();
      await setImmediate();
    }
    bot.setPosition(currentPosition.x + 0.5, currentPosition.y, currentPosition.z + 0.5);
    const observations = host.readRunObservations?.() ?? [];
    assert.ok(observations.some(({ id }) => id === "minecraft:spatial_memory:the_nether"));
    assert.equal(
      observations.find(({ id }) => id === "minecraft:corridor_exit:the_nether"),
      undefined
    );
  } finally {
    await host.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

const verticalShaft = visits([
  [-12, 73, -12], [0, 36, 0], [0, 40, 0], [0, 44, 0],
  [0, 48, 0], [0, 52, 0], [0, 56, 0], [0, 60, 0], [0, 62, 0],
]);

for (const [label, upperCells, expected] of [
  ["closer mouth wins over higher mouth", [[-4, 67, 1], [4, 66, 0]],
    { position: { x: 4, y: 66, z: 0 }, horizontalDistance: 4, verticalDelta: 30, bearing: "E" }],
  ["higher mouth breaks a distance tie", [[-4, 67, 0], [4, 66, 0]],
    { position: { x: -4, y: 67, z: 0 }, horizontalDistance: 4, verticalDelta: 31, bearing: "W" }],
  ["more recent visit breaks a height and distance tie", [[-4, 67, 0], [4, 67, 0]],
    { position: { x: 4, y: 67, z: 0 }, horizontalDistance: 4, verticalDelta: 31, bearing: "E" }],
  ["one high neighboring column is an outlier", [[0, 67, 0], [-4, 74, 0]],
    { position: { x: 0, y: 67, z: 0 }, horizontalDistance: 0, verticalDelta: 31, bearing: "here" }],
  ["two high neighboring columns exclude a buried cell", [[0, 67, 0], [-4, 74, 0], [4, 74, 0]], null],
] as const) {
  test(`selects the visited surface mouth — ${label}`, () => {
    const upperVisits = visits(upperCells).map((entry) => ({ ...entry, visitedAt: entry.visitedAt + 100 }));
    assert.deepEqual(resolveConnectedSurfaceExit([...verticalShaft, ...upperVisits], {
      dimension: "overworld", currentPosition: { x: 0, y: 36, z: 0 },
    }), expected);
  });
}

test("Spatial memory stays stable as the current corridor exit changes with the player's position", async () => {
  const directory = await mkdtemp(join(tmpdir(), "corridor-exit-"));
  const transport = createActionTransport({
    dimension: "overworld", onGround: false,
    blocks: [block("crafting_table", { x: -110, y: 73, z: -56 })],
  });
  const module = createMinecraftAdapterModule({ createBot: transport.createBot, spatial: true });
  let now = 1_700_000_000_000;
  const host = await module.createHost({
    ...(await moduleHostInput(directory, transport)),
    clock: () => now,
  });
  try {
    const lease = host.openLease({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.();
    await waitFor(() => transport.bots.length === 1, "the bot");
    const bot = transport.bots[0]!;
    bot.emit("spawn");
    await initialized;
    for (const { position: { x, y, z } } of corridor) {
      now += 1_000;
      bot.setPosition(x + 0.5, y, z + 0.5);
      bot.entity.onGround = true;
      host.subscribeObservations?.(() => {})?.();
    }
    await waitFor(() => host.readRunObservations?.().some(observation =>
      observation.id === "minecraft:spatial_memory:overworld" && observation.summary.includes("1 stations/places")
    ) === true, "the recorded crafting table");
    const readsBefore = bot.calls.filter(({ method }) => method === "blockAt").length;
    let memorySummary: string | undefined;
    for (const [label, position, exit] of [
      ["inside corridor", currentPosition, "current corridor exit @(-97,67,-56) 29m W +31y"],
      ["closer to exit", { x: -94, y: 62, z: -57 }, "current corridor exit @(-97,67,-56) 3m W +5y"],
      ["near surface", { x: -94, y: 63, z: -57 }, undefined],
    ] as const) {
      bot.setPosition(position.x + 0.5, position.y, position.z + 0.5);
      const observations = host.readRunObservations?.() ?? [];
      const memory = observations.find(({ id }) => id === "minecraft:spatial_memory:overworld");
      const corridor = observations.find(({ id }) => id === "minecraft:corridor_exit:overworld");
      assert.ok(memory, label);
      assert.equal(memory.source, MINECRAFT_ADAPTER_ID, label);
      assert.match(memory.summary, /1 stations\/places/, label);
      assert.match(memory.summary, /deepest y=-61 @\(-127,-61,-117\)/, label);
      assert.doesNotMatch(memory.summary, /resident sections|corridor exit/, label);
      memorySummary ??= memory.summary;
      assert.equal(memory.summary, memorySummary, label);
      assert.equal(corridor?.summary, exit, label);
      if (exit !== undefined) assert.equal(corridor?.source, MINECRAFT_ADAPTER_ID, label);
    }
    assert.equal(bot.calls.filter(({ method }) => method === "blockAt").length, readsBefore);
  } finally {
    await host.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Spatial memory keeps its entrance across two shaft mouths while the corridor exit follows the player", async () => {
  const directory = await mkdtemp(join(tmpdir(), "two-shaft-mouths-"));
  // Each shaft has alternating stone ledges and a surface mouth at y=68.
  const ledges = Array.from({ length: 13 }, (_, i) => ({ y: 20 + 4 * i, z: i % 2 }));
  const stances = [
    { x: -2, y: 72, z: 0 },
    ...ledges.map((ledge) => ({ x: 0, ...ledge })).reverse(),
    { x: 4, y: 20, z: 0 }, { x: 8, y: 19, z: 0 }, { x: 13, y: 21, z: 0 },
    ...ledges.map((ledge) => ({ x: 16, ...ledge })),
  ];
  const transport = createActionTransport({
    dimension: "overworld", onGround: false,
    blocks: stances.map(({ x, y, z }) => block("stone", { x, y: y - 1, z })),
  });
  let now = 1_700_000_000_000;
  const module = createMinecraftAdapterModule({ createBot: transport.createBot, spatial: true });
  const host = await module.createHost({ ...(await moduleHostInput(directory, transport)), clock: () => now });
  try {
    const lease = host.openLease({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.();
    await waitFor(() => transport.bots.length === 1, "the bot");
    const bot = transport.bots[0]!;
    bot.emit("spawn");
    await initialized;
    bot.entity.onGround = true;
    for (const { x, y, z } of stances) {
      now += 1_000;
      bot.setPosition(x + 0.5, y, z + 0.5);
      host.subscribeObservations?.(() => {})?.();
      await setImmediate();
    }

    // Keep the recorded visits fixed while sampling live poses.
    bot.entity.onGround = false;
    bot.setPosition(-1.5, 72, 0.5);
    const memoryId = "minecraft:spatial_memory:overworld";
    const memory = host.readRunObservations?.().find(({ id }) => id === memoryId);
    assert.ok(memory);
    assert.ok(memory.summary.includes("deepest y=19 @(8,19,0), entry @(0,68,0) 2m via @(0,44,0)"), memory.summary);
    for (const [x, y, exit] of [
      [8, 68, undefined],
      [15, 68, undefined],
      [4, 20, "current corridor exit @(0,68,0) 4m W +48y"],
      [13, 21, "current corridor exit @(16,68,0) 3m E +47y"],
    ] as const) {
      bot.setPosition(x + 0.5, y, 0.5);
      const observations = host.readRunObservations?.() ?? [];
      const position = `at (${x},${y},0)`;
      assert.equal(observations.find(({ id }) => id === memoryId)?.summary, memory.summary, position);
      assert.equal(observations.find(({ id }) => id === "minecraft:corridor_exit:overworld")?.summary, exit, position);
    }
  } finally {
    await host.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

test("Spatial memory reports the eight most common resource labels regardless of bot position", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spatial-resource-summary-"));
  const transport = createActionTransport({ dimension: "overworld", onGround: false });
  let spatial: ReturnType<typeof createMinecraftSpatialMemory> | undefined;
  const module = createMinecraftAdapterModule({
    createBot: transport.createBot,
    spatial: true,
    spatialFactory: (config) => {
      spatial = createMinecraftSpatialMemory(config);
      return spatial;
    },
  });
  const host = await module.createHost(await moduleHostInput(directory, transport));
  try {
    const lease = host.openLease({ portId: "port", scopeId: "scope" });
    const initialized = lease.gameAdapterPort.initialize?.();
    await waitFor(() => transport.bots.length === 1, "the bot");
    const bot = transport.bots[0]!;
    bot.emit("spawn");
    await initialized;
    assert.ok(spatial);
    const { sourceEpoch, adapterWorldIdentity } = spatial.readDiagnostics();
    const { environmentRevision } = await host.readEnvironmentIdentity();
    const labels = [
      "diamond_ore", "diamond_ore", "ancient_debris", "coal_ore", "copper_ore",
      "emerald_ore", "gold_ore", "iron_ore", "lapis_ore", "redstone_ore", "oak_log", "oak_log",
    ];
    const evidence = snapshotOf(
      labels.map((label, x) => blockObservation({ x, y: 64, z: 0 }, label)),
      { sourceEpoch, worldIdentity: adapterWorldIdentity },
    );
    const seeded = await spatial.ingestSnapshot({ ...evidence, environmentRevision });
    assert.equal(seeded.accepted, 12, JSON.stringify(seeded));

    let originalSummary: string | undefined;
    for (const [x, y, z] of [[0.5, 64, 0.5], [100.5, 30, -20.5]] as const) {
      bot.setPosition(x, y, z);
      const memory = host.readRunObservations?.().find(({ id }) => id === "minecraft:spatial_memory:overworld");
      assert.ok(memory);
      assert.ok(memory.summary.includes(
        "11 resources [diamond_ore=2, ancient_debris=1, coal_ore=1, copper_ore=1, emerald_ore=1, gold_ore=1, iron_ore=1, lapis_ore=1, +2 kinds]"
      ), memory.summary);
      originalSummary ??= memory.summary;
      assert.equal(memory.summary, originalSummary);
    }
  } finally {
    await host.shutdown();
    await rm(directory, { recursive: true, force: true });
  }
});

const dropPosition = { x: -69.5, y: 35.3, z: -57.6 };
const rawIron = { name: "raw_iron", count: 1 };

for (const [label, getDroppedItem, expectedItem, expectedText] of [
  ["synchronized stack", () => ({ name: "raw_iron", count: 1.9 }), rawIron, "item:raw_iron x1 (id=1482)"],
  ["absent stack", undefined, undefined, "item (id=1482)"],
  ["unreadable stack", () => { throw new Error("metadata not ready"); }, undefined, "item (id=1482)"],
  ["invalid stack", () => ({ name: "raw_iron", count: Infinity }), undefined, "item (id=1482)"],
] as const) {
  test(`Seen entities preserves factual drop identity and existing mob text — ${label}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "drop-perception-"));
    const drop = {
      id: 1482, name: "item", type: "other", isValid: true, height: 0.25,
      position: dropPosition, getDroppedItem,
    };
    const transport = createActionTransport({
      position: { x: -69.5, y: 35, z: -60.5 },
      minY: -64,
      height: 384,
      blocks: Array.from({ length: 7 }, (_, i) => -61 + i).flatMap((z) =>
        [35, 36, 37].map((y) => ({
          ...block("air", { x: -70, y, z }),
          shapes: [],
        }))
      ),
      entities: [
        drop,
        {
          id: 1483, name: "zombie", type: "hostile", isValid: true, height: 1.95,
          position: { x: -69.5, y: 35, z: -55.5 },
        },
      ],
    });
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: false,
      entities: { scan: { softDeadlineMs: 200 }, validityMs: 5_000 },
    });
    let now = 1_700_000_000_000;
    const host = (await module.createHost({
      ...(await moduleHostInput(directory, transport)),
      clock: () => now,
    })) as MinecraftAdapterHost;
    try {
      const lease = host.openLease({ portId: "port", scopeId: "scope" });
      const initialized = lease.gameAdapterPort.initialize?.();
      await waitFor(() => transport.bots.length === 1, "the bot");
      const bot = transport.bots[0]!;
      bot.entity.yaw = Math.PI;
      bot.emit("spawn");
      await initialized;
      const candidates = readMinecraftVisibilityEntities(bot, now).candidates;
      assert.deepEqual(candidates.find(({ entityId }) => entityId === 1482)?.item, expectedItem);
      await waitFor(() => host.readPerceptionSummary().entityStatus === "fresh", "the entity scan");
      now += 400;
      const summary = host.readPerceptionSummary();
      assert.equal(summary.entities[0]?.entityId, 1482);
      assert.deepEqual(summary.entities[0]?.position, dropPosition);
      assert.deepEqual(summary.entities[0]?.item, expectedItem);
      assert.equal(
        host.readRunObservations().find(({ summary }) => summary.startsWith("Seen entities"))?.summary,
        `Seen entities: ${expectedText}, S, ~3m (0-16 blocks) @(-70,35,-58), 0.4s ago; zombie (hostile), S, 0-16 blocks, 0.4s ago`
      );
    } finally {
      await host.shutdown();
      await rm(directory, { recursive: true, force: true });
    }
  });
}
