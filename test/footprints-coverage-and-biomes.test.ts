import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createMinecraftFootprintLedger,
  formatUndergroundVisitedSummary,
  formatVisitedBiomesSummary,
  formatVisitedCoverageGaps,
  type MinecraftFootprintFact,
} from "../src/spatial/footprints.ts";
import { createMinecraftAdapterModule } from "../src/module.ts";
import { block, createActionTransport } from "./fixtures/action-owner.ts";
import { moduleHostInput } from "./fixtures/module-catalog.ts";

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function footprint(
  x: number,
  y: number,
  z: number,
  visitedAt: number,
  options: { readonly dimension?: string; readonly biome?: string } = {}
): MinecraftFootprintFact {
  return {
    dimension: options.dimension ?? "the_nether",
    position: { x, y, z },
    visitedAt,
    stale: false,
    fromPriorSession: false,
    ...(options.biome === undefined ? {} : { biome: options.biome }),
  };
}

test("formatVisitedCoverageGaps reports unvisited and short compass octants without prescribing strategy", () => {
  const origin = footprint(7, 58, -64, 1);
  // Matches the asymmetric Nether profile: N 349m, NW 328m, W 222m, SE 147m, E 115m, S 38m, NE/SW unvisited.
  const asymmetric = [
    origin,
    footprint(59, 48, -409, 2),   // N ~349m
    footprint(-141, 61, -357, 3), // NW ~328m
    footprint(-211, 41, -107, 4), // W ~222m
    footprint(133, 56, 11, 5),    // SE ~147m
    footprint(122, 56, -64, 6),   // E 115m
    footprint(7, 58, -26, 7),     // S 38m
    footprint(500, 64, 500, 8, { dimension: "overworld" }), // other dimension ignored
  ];

  const oneDirectionOnly = [origin, footprint(7, 58, -164, 2)];

  const uniformAllEight = [
    origin,
    footprint(7, 58, -264, 2),    // N 200m
    footprint(148, 58, -205, 3),  // NE 200m
    footprint(207, 58, -64, 4),   // E 200m
    footprint(148, 58, 77, 5),    // SE 200m
    footprint(7, 58, 136, 6),     // S 200m
    footprint(-134, 58, 77, 7),   // SW 200m
    footprint(-193, 58, -64, 8),  // W 200m
    footprint(-134, 58, -205, 9), // NW 200m
  ];

  const smallLocalCluster = [origin, footprint(27, 58, -64, 2)]; // max 20m < 32m threshold

  const cases = [
    {
      label: "asymmetric Nether extent surfaces NE/SW <4m and S/E short bearings with explicit origin",
      entries: asymmetric,
      expected: "less-visited bearings from (7,58,-64): NE/SW <4m, S <=38m, E <=115m",
    },
    {
      label: "single explored bearing lists all seven unvisited octants with explicit origin",
      entries: oneDirectionOnly,
      expected: "less-visited bearings from (7,58,-64): NE/E/SE/S/SW/W/NW <4m",
    },
    {
      label: "uniform eight-direction exploration omits gap clause",
      entries: uniformAllEight,
      expected: null,
    },
    {
      label: "radius below 32m omits gap clause",
      entries: smallLocalCluster,
      expected: null,
    },
    {
      label: "empty dimension returns null",
      entries: [],
      expected: null,
    },
  ] as const;

  for (const row of cases) {
    const actual = formatVisitedCoverageGaps(row.entries, { dimension: "the_nether" });
    assert.equal(actual, row.expected, row.label);
    if (actual !== null) {
      assert.doesNotMatch(actual, /\b(should|explore|go|try|avoid|target|recommend)\b/i, row.label);
    }
  }
});

test("footprint ledger persists observed biomes with legacy compatibility and formatVisitedBiomesSummary formats counts and locations", async () => {
  const dir = await mkdtemp(join(tmpdir(), "footprint-biomes-"));
  try {
    const filePath = join(dir, "visited-footprints.json");
    // Legacy v1 file without biome field loads cleanly without fabricating biomes.
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        worldIdentity: "w1",
        worldGeneration: "g1",
        buckets: [{ dimension: "the_nether", x: 0, y: 60, z: 0, visitedAt: 1000 }],
      }),
      "utf8"
    );

    const ledger = createMinecraftFootprintLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "w1",
      worldGeneration: "g1",
      persistThrottleMs: 5_000,
    });
    assert.equal(formatVisitedBiomesSummary(ledger.readAll(2_000), { dimension: "the_nether" }), null);

    // Same cell with newly observed biome is recorded immediately despite throttle.
    assert.equal(ledger.record("the_nether", { x: 0, y: 60, z: 0 }, 2_000, "nether_wastes"), true);
    // Subsequent tick missing biome at same cell does NOT wipe the observed biome.
    ledger.record("the_nether", { x: 0, y: 60, z: 0 }, 10_000);
    assert.equal(
      ledger.readAll(10_000).find((f) => f.position.x === 0 && f.position.z === 0)?.biome,
      "nether_wastes"
    );

    // Single biome across multiple buckets.
    ledger.record("the_nether", { x: 20, y: 60, z: 0 }, 11_000, "nether_wastes");
    ledger.record("the_nether", { x: 40, y: 60, z: 0 }, 12_000, "nether_wastes");
    assert.equal(
      formatVisitedBiomesSummary(ledger.readAll(12_000), { dimension: "the_nether" }),
      "observed biomes: nether_wastes (3 visited)"
    );

    // Multiple biomes include representative coordinates for secondary biomes and respect dimension isolation.
    ledger.record("the_nether", { x: 120, y: 56, z: -200 }, 13_000, "warped_forest");
    ledger.record("the_nether", { x: 128, y: 58, z: -208 }, 14_000, "warped_forest");
    ledger.record("overworld", { x: 0, y: 64, z: 0 }, 15_000, "plains");
    ledger.flush();

    const reloaded = createMinecraftFootprintLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "w1",
      worldGeneration: "g1",
    });
    const multi = formatVisitedBiomesSummary(reloaded.readAll(16_000), { dimension: "the_nether" });
    assert.equal(multi, "observed biomes: nether_wastes (3), warped_forest (2 @(120,56,-200))");
    assert.equal(
      formatVisitedBiomesSummary(reloaded.readAll(16_000), { dimension: "overworld" }),
      "observed biomes: plains (1 visited)"
    );
    assert.equal(
      formatVisitedBiomesSummary(
        [
          footprint(0, 60, 0, 1, { biome: "nether_wastes" }),
          footprint(10, 60, 0, 2, { biome: "crimson_forest" }),
          footprint(20, 60, 0, 3, { biome: "warped_forest" }),
          footprint(30, 60, 0, 4, { biome: "soul_sand_valley" }),
          footprint(40, 60, 0, 5, { biome: "basalt_deltas" }),
        ],
        { dimension: "the_nether", maxBiomes: 3 }
      ),
      "observed biomes: nether_wastes (1), crimson_forest (1 @(10,60,0)), warped_forest (1 @(20,60,0)), +2 more"
    );
    assert.doesNotMatch(multi ?? "", /\b(should|explore|go|try|avoid|target|recommend)\b/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatVisitedBiomesSummary uses coarse count buckets and earliest coordinates for cache stability", () => {
  const makeVisits = (biome: string, count: number, startX = 0, startAt = 1_000) =>
    Array.from({ length: count }, (_, idx) =>
      footprint(startX + idx * 8, 64, 0, startAt + idx * 1_000, { dimension: "overworld", biome })
    );

  const cases: ReadonlyArray<{ readonly label: string; readonly count: number; readonly expected: string }> = [
    { label: "exact single-digit upper bound", count: 9, expected: "observed biomes: savanna (9 visited)" },
    { label: "10+ lower bound", count: 10, expected: "observed biomes: savanna (10+ visited)" },
    { label: "10+ upper bound", count: 24, expected: "observed biomes: savanna (10+ visited)" },
    { label: "25+ lower bound", count: 25, expected: "observed biomes: savanna (25+ visited)" },
    { label: "50+ lower bound", count: 50, expected: "observed biomes: savanna (50+ visited)" },
    { label: "100+ lower bound", count: 149, expected: "observed biomes: savanna (100+ visited)" },
    { label: "100+ mid-bucket stability", count: 183, expected: "observed biomes: savanna (100+ visited)" },
    { label: "250+ lower bound", count: 250, expected: "observed biomes: savanna (250+ visited)" },
    { label: "500+ lower bound", count: 500, expected: "observed biomes: savanna (500+ visited)" },
    { label: "1000+ lower bound", count: 1000, expected: "observed biomes: savanna (1000+ visited)" },
  ];
  for (const { label, count, expected } of cases) {
    assert.equal(
      formatVisitedBiomesSummary(makeVisits("savanna", count), { dimension: "overworld" }),
      expected,
      label
    );
  }

  // Incremental exploration inside already-observed dominant and secondary biomes keeps the summary byte-identical.
  const before = formatVisitedBiomesSummary(
    [
      ...makeVisits("savanna", 149, 0, 1_000),
      ...makeVisits("beach", 19, 200, 200_000),
    ],
    { dimension: "overworld" }
  );
  const after = formatVisitedBiomesSummary(
    [
      ...makeVisits("savanna", 183, 0, 1_000),
      ...makeVisits("beach", 21, 200, 200_000),
    ],
    { dimension: "overworld" }
  );
  assert.equal(before, "observed biomes: savanna (100+), beach (10+ @(200,64,0))");
  assert.equal(after, before);

  // Out-of-order input still selects the earliest retained visit coordinate deterministically.
  assert.equal(
    formatVisitedBiomesSummary(
      [
        footprint(0, 64, 0, 1_000, { dimension: "overworld", biome: "savanna" }),
        footprint(20, 64, 0, 2_000, { dimension: "overworld", biome: "savanna" }),
        footprint(300, 64, 0, 5_000, { dimension: "overworld", biome: "forest" }),
        footprint(120, 64, -40, 3_000, { dimension: "overworld", biome: "forest" }),
      ],
      { dimension: "overworld" }
    ),
    "observed biomes: savanna (2), forest (2 @(120,64,-40))"
  );
});

test("module spatial_memory summary surfaces coverage gaps and observed biomes from grounded snapshots", async () => {
  const dir = await mkdtemp(join(tmpdir(), "module-spatial-biomes-"));
  const transport = createActionTransport({
    dimension: "the_nether",
    onGround: false,
    blocks: [
      block("netherrack", { x: 0, y: 63, z: 0 }),
      block("netherrack", { x: 0, y: 63, z: -80 }),
      block("netherrack", { x: 0, y: 63, z: -120 }),
    ],
  });
  const module = createMinecraftAdapterModule({ createBot: transport.createBot, spatial: true });
  let now = 1_700_000_000_000;
  const host = await module.createHost({
    ...(await moduleHostInput(dir, transport)),
    clock: () => now,
  });
  const memory = () =>
    host.readRunObservations?.().find((o) => o.id === "minecraft:spatial_memory:the_nether");
  try {
    const lease = host.openLease({ portId: "p", scopeId: "s" });
    const init = lease.gameAdapterPort.initialize?.();
    await waitFor(() => transport.bots.length === 1, "bot");
    const bot = transport.bots[0]!;
    bot.emit("spawn");
    await init;

    // Attach biome metadata onto bot's blockAt return value (feet cell y=64 reads biome).
    const originalBlockAt = bot.blockAt.bind(bot);
    let currentBiome = "nether_wastes";
    bot.blockAt = (pos: { x: number; y: number; z: number }) => {
      const found = originalBlockAt(pos);
      if (found) return { ...found, biome: { name: currentBiome } };
      return { name: "air", position: pos, biome: { name: currentBiome } };
    };

    for (const [x, y, z, biome] of [
      [0, 64, 0, "nether_wastes"],
      [0, 64, -80, "nether_wastes"],
      [0, 64, -120, "crimson_forest"],
    ] as const) {
      now += 6_000;
      currentBiome = biome;
      bot.setPosition(x, y, z);
      bot.entity.onGround = true;
      const unsub = host.subscribeObservations?.(() => {});
      unsub?.();
    }

    const obs = memory();
    assert.ok(obs, "spatial_memory observation emitted");
    assert.match(obs.summary, /less-visited bearings from \(0,64,0\): NE\/E\/SE\/S\/SW\/W\/NW <4m/, obs.summary);
    assert.match(obs.summary, /observed biomes: nether_wastes \(2\), crimson_forest \(1 @\(0,64,-120\)\)/, obs.summary);
    assert.match(obs.summary, /omit bounds for symmetric box around center\/self/, obs.summary);
    assert.doesNotMatch(obs.summary, /underground visited/, "the_nether must not emit overworld underground summary");
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("overworld spatial_memory places origin-anchored less-visited bearings before underground visited", async () => {
  const dir = await mkdtemp(join(tmpdir(), "module-overworld-order-"));
  const transport = createActionTransport({
    dimension: "overworld",
    onGround: false,
    blocks: [
      block("grass_block", { x: 120, y: 66, z: 26 }),
      block("stone", { x: 136, y: 29, z: 0 }),
      block("stone", { x: 136, y: 21, z: -16 }),
      block("stone", { x: 136, y: 17, z: -24 }),
      block("stone", { x: 136, y: 17, z: -33 }),
    ],
  });
  const module = createMinecraftAdapterModule({ createBot: transport.createBot, spatial: true });
  let now = 1_700_200_000_000;
  const host = await module.createHost({
    ...(await moduleHostInput(dir, transport)),
    clock: () => now,
  });
  const memory = () =>
    host.readRunObservations?.().find((o) => o.id === "minecraft:spatial_memory:overworld");
  try {
    const lease = host.openLease({ portId: "p", scopeId: "s" });
    const init = lease.gameAdapterPort.initialize?.();
    await waitFor(() => transport.bots.length === 1, "bot");
    const bot = transport.bots[0]!;
    bot.emit("spawn");
    await init;

    for (const [x, y, z] of [
      [120, 67, 26],
      [136, 30, 0],
      [136, 22, -16],
      [136, 18, -24],
      [136, 18, -33],
    ] as const) {
      now += 6_000;
      bot.setPosition(x, y, z);
      bot.entity.onGround = true;
      const unsub = host.subscribeObservations?.(() => {});
      unsub?.();
    }

    const obs = memory();
    assert.ok(obs, "overworld spatial_memory emitted");
    const bearingsIdx = obs.summary.indexOf("less-visited bearings from (120,67,26):");
    const undergroundIdx = obs.summary.indexOf("underground visited (y<=40):");
    assert.ok(bearingsIdx >= 0, `expected anchored less-visited bearings in ${obs.summary}`);
    assert.ok(undergroundIdx >= 0, `expected underground visited in ${obs.summary}`);
    assert.ok(
      bearingsIdx < undergroundIdx,
      `expected origin-anchored bearings before underground visited: ${obs.summary}`
    );
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});

test("formatUndergroundVisitedSummary reports overworld underground bounds with cache-stable counts and no strategy", () => {
  const overworldDeep = [
    footprint(-300, 68, 200, 1, { dimension: "overworld" }), // surface excluded
    footprint(300, 64, 150, 2, { dimension: "overworld" }),  // surface excluded
    footprint(-80, 38, 120, 3, { dimension: "overworld" }),
    footprint(-40, 16, 200, 4, { dimension: "overworld" }),
    footprint(-20, -12, 240, 5, { dimension: "overworld" }),
    footprint(20, -58, 300, 6, { dimension: "overworld" }),
    footprint(10, -54, 260, 7, { dimension: "overworld" }),
    footprint(-500, -40, -500, 8, { dimension: "the_nether" }), // other dim ignored
  ];

  const overworldShallow = [
    footprint(-20, 36, 100, 1, { dimension: "overworld" }),
    footprint(-10, 28, 112, 2, { dimension: "overworld" }),
    footprint(0, 20, 124, 3, { dimension: "overworld" }),
    footprint(10, 12, 136, 4, { dimension: "overworld" }),
  ];

  const tooFew = [
    footprint(0, 30, 0, 1, { dimension: "overworld" }),
    footprint(4, 24, 4, 2, { dimension: "overworld" }),
    footprint(8, 18, 8, 3, { dimension: "overworld" }),
  ];

  const cases = [
    {
      label: "overworld underground + deep stratum",
      entries: overworldDeep,
      dim: "overworld",
      expected: "underground visited (y<=40): x=-80..20 z=120..300 y=-58..38 (100x180m, 5 visited; deep y<0: x=-20..20 z=240..300, 40x60m)",
    },
    {
      label: "overworld shallow underground omits deep clause",
      entries: overworldShallow,
      dim: "overworld",
      expected: "underground visited (y<=40): x=-20..10 z=100..136 y=12..36 (30x36m, 4 visited)",
    },
    {
      label: "below minBuckets omits summary",
      entries: tooFew,
      dim: "overworld",
      expected: null,
    },
    {
      label: "the_nether omits overworld underground summary",
      entries: overworldDeep.map((f) => ({ ...f, dimension: "the_nether" })),
      dim: "the_nether",
      expected: null,
    },
    {
      label: "the_end omits overworld underground summary",
      entries: overworldDeep.map((f) => ({ ...f, dimension: "the_end" })),
      dim: "the_end",
      expected: null,
    },
  ] as const;

  for (const row of cases) {
    const actual = formatUndergroundVisitedSummary(row.entries, { dimension: row.dim });
    assert.equal(actual, row.expected, row.label);
    if (actual !== null) {
      assert.doesNotMatch(actual, /\b(should|explore|go|try|avoid|target|recommend)\b/i, row.label);
    }
  }

  // Coarse count stability: adding extra buckets inside the same bounds keeps the string byte-identical.
  const tenBuckets = Array.from({ length: 12 }, (_, idx) =>
    footprint(-20 + idx * 2, 10 - idx, 100 + idx * 4, 1_000 + idx, { dimension: "overworld" })
  );
  const fifteenBuckets = [
    ...tenBuckets,
    footprint(-10, 5, 110, 2_000, { dimension: "overworld" }),
    footprint(-8, 4, 114, 2_001, { dimension: "overworld" }),
    footprint(-6, 3, 118, 2_002, { dimension: "overworld" }),
  ];
  const before = formatUndergroundVisitedSummary(tenBuckets, { dimension: "overworld" });
  const after = formatUndergroundVisitedSummary(fifteenBuckets, { dimension: "overworld" });
  assert.equal(before, "underground visited (y<=40): x=-20..2 z=100..144 y=-1..10 (22x44m, 10+ visited; deep y<0: x=2..2 z=144..144, 0x0m)");
  assert.equal(after, before);
});
