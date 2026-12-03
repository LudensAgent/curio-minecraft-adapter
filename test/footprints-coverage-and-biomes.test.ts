import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createMinecraftFootprintLedger,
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
      label: "asymmetric Nether extent surfaces NE/SW <4m and S/E short bearings",
      entries: asymmetric,
      expected: "less-visited bearings: NE/SW <4m, S <=38m, E <=115m",
    },
    {
      label: "single explored bearing lists all seven unvisited octants",
      entries: oneDirectionOnly,
      expected: "less-visited bearings: NE/E/SE/S/SW/W/NW <4m",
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
    assert.equal(multi, "observed biomes: nether_wastes (3), warped_forest (2 @(128,58,-208))");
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
      "observed biomes: basalt_deltas (1), soul_sand_valley (1 @(30,60,0)), warped_forest (1 @(20,60,0)), +2 more"
    );
    assert.doesNotMatch(multi ?? "", /\b(should|explore|go|try|avoid|target|recommend)\b/i);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
    assert.match(obs.summary, /less-visited bearings: NE\/E\/SE\/S\/SW\/W\/NW <4m/, obs.summary);
    assert.match(obs.summary, /observed biomes: nether_wastes \(2\), crimson_forest \(1 @\(0,64,-120\)\)/, obs.summary);
  } finally {
    await host.shutdown();
    await rm(dir, { recursive: true, force: true });
  }
});
