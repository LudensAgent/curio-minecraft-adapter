import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  createRecentQueriedResourceStore,
  formatRecentlyQueriedResourcesObservation,
  isRecordableResourceQuery,
  MAX_RECENT_QUERIED_RESOURCES,
} from "../src/spatial/recent-queried-resources.ts";
import { createMinecraftSpatialMemory } from "../src/spatial/memory.ts";
import { createMinecraftAdapterModule, type MinecraftAdapterHost } from "../src/module.ts";
import { createActionTransport } from "./fixtures/action-owner.ts";
import { moduleHostInput } from "./fixtures/module-catalog.ts";
import { blockObservation, snapshotOf } from "./fixtures/spatial-fixtures.ts";

function makeResourceSnapshot(options: {
  readonly observedAt: number;
  readonly dimension: string;
  readonly worldIdentity?: string;
  readonly blocks: ReadonlyArray<{
    readonly x: number;
    readonly y: number;
    readonly z: number;
    readonly name: string;
  }>;
}) {
  return snapshotOf(
    options.blocks.map((b) =>
      blockObservation({ x: b.x, y: b.y, z: b.z }, b.name, { observedAt: options.observedAt })
    ),
    {
      sourceEpoch: 1,
      dimension: options.dimension,
      worldIdentity: options.worldIdentity ?? "world-recent-resources",
      capturedAt: options.observedAt,
    }
  );
}

test("isRecordableResourceQuery filters empty and generic category-only queries", () => {
  const cases = [
    { query: undefined, expected: false },
    { query: "", expected: false },
    { query: "   ", expected: false },
    { query: "resource", expected: false },
    { query: "RESOURCES", expected: false },
    { query: "all", expected: false },
    { query: "lava", expected: true },
    { query: "熔岩", expected: true },
    { query: "iron_ore diamond_ore", expected: true },
  ] as const;

  for (const tc of cases) {
    assert.equal(isRecordableResourceQuery(tc.query), tc.expected, String(tc.query));
  }
});

test("RecentQueriedResourceStore maintains a 5-slot LRU across dimensions with live reconciliation and safe persistence", () => {
  const store = createRecentQueriedResourceStore(MAX_RECENT_QUERIED_RESOURCES);

  // Empty store formats to null.
  assert.equal(formatRecentlyQueriedResourcesObservation(store.snapshot()), null);

  // Deduplicates multiple patches of the same (dim, label) and keeps top-ranked match.
  assert.equal(
    store.recordMatches(
      "overworld",
      [
        { id: "r:lava:1", label: "lava", coordinates: [75, -55, 160], observedCount: 35 },
        { id: "r:lava:2", label: "lava", coordinates: [130, -55, 156], observedCount: 13 },
      ],
      1_000
    ),
    true
  );
  assert.deepEqual(
    store.snapshot().map((e) => `${e.label}@${e.dim}:${e.position.x},${e.position.y},${e.position.z}[${e.observedCount}]`),
    ["lava@overworld:75,-55,160[35]"]
  );

  // Insert 5 more distinct entries across overworld & the_nether -> evicts oldest past 5.
  store.recordMatches("overworld", [{ id: "r:obs:1", label: "obsidian", coordinates: [84, -55, 174], observedCount: 37 }], 2_000);
  store.recordMatches("overworld", [{ id: "r:iron:1", label: "deepslate_iron_ore", coordinates: [125, -29, 159], observedCount: 2 }], 3_000);
  store.recordMatches("the_nether", [{ id: "r:nether:spawner", label: "spawner", coordinates: [12, 64, -88], observedCount: 1 }], 4_000);
  store.recordMatches("the_nether", [{ id: "r:nether:gravel", label: "gravel", coordinates: [20, 32, -10], observedCount: 9 }], 5_000);
  store.recordMatches("overworld", [{ id: "r:log:1", label: "dark_oak_log", coordinates: [127, 67, 162], observedCount: 154 }], 6_000);

  assert.equal(store.snapshot().length, 5);
  assert.deepEqual(
    store.snapshot().map((e) => `${e.dim}:${e.label}`),
    [
      "overworld:dark_oak_log",
      "the_nether:gravel",
      "the_nether:spawner",
      "overworld:deepslate_iron_ore",
      "overworld:obsidian",
    ]
  );

  // Re-querying an existing resource promotes it to front (index 0) without duplicating.
  assert.equal(
    store.recordMatches(
      "overworld",
      [{ id: "r:obs:1", label: "obsidian", coordinates: [84, -55, 174], observedCount: 37 }],
      7_000
    ),
    true
  );
  assert.deepEqual(
    store.snapshot().map((e) => `${e.dim}:${e.label}`),
    [
      "overworld:obsidian",
      "overworld:dark_oak_log",
      "the_nether:gravel",
      "the_nether:spawner",
      "overworld:deepslate_iron_ore",
    ]
  );

  // Same label in a different dimension is tracked distinctly with its own dim tag.
  store.recordMatches(
    "overworld",
    [{ id: "r:ow:gravel", label: "gravel", coordinates: [109, 23, 172], observedCount: 8 }],
    8_000
  );
  assert.deepEqual(
    store.snapshot().map((e) => `${e.dim}:${e.label}`),
    [
      "overworld:gravel",
      "overworld:obsidian",
      "overworld:dark_oak_log",
      "the_nether:gravel",
      "the_nether:spawner",
    ]
  );

  // Live reconciliation:
  // - exact id updated (obsidian count 37 -> 31)
  // - exact id revoked -> falls back to nearest active patch of same (dim, label) (overworld gravel -> [111,23,172])
  // - all patches revoked -> entry dropped (the_nether spawner)
  const liveByDim: Record<string, Array<{ id: string; label: string; coordinates: [number, number, number]; observedCount: number }>> = {
    overworld: [
      { id: "r:ow:gravel:near", label: "gravel", coordinates: [111, 23, 172], observedCount: 6 },
      { id: "r:ow:gravel:far", label: "gravel", coordinates: [200, 23, 172], observedCount: 20 },
      { id: "r:obs:1", label: "obsidian", coordinates: [84, -55, 174], observedCount: 31 },
      { id: "r:log:1", label: "dark_oak_log", coordinates: [127, 67, 162], observedCount: 154 },
    ],
    the_nether: [
      { id: "r:nether:gravel", label: "gravel", coordinates: [20, 32, -10], observedCount: 9 },
    ],
  };
  const reconciled = store.reconcileAndRead((dim) => liveByDim[dim] ?? []);
  assert.equal(reconciled.changed, true);
  assert.deepEqual(
    reconciled.entries.map((e) => `${e.label} [${e.dim}]@(${e.position.x},${e.position.y},${e.position.z})[${e.observedCount}]`),
    [
      "gravel [overworld]@(111,23,172)[6]",
      "obsidian [overworld]@(84,-55,174)[31]",
      "dark_oak_log [overworld]@(127,67,162)[154]",
      "gravel [the_nether]@(20,32,-10)[9]",
    ]
  );

  // Second reconciliation with identical live state reports changed=false (cache-stable).
  const stable = store.reconcileAndRead((dim) => liveByDim[dim] ?? []);
  assert.equal(stable.changed, false);

  // Format includes dimension tags, coordinates, and unambiguous count labels (not [N] block-state syntax).
  assert.equal(
    formatRecentlyQueriedResourcesObservation(stable.entries),
    "Recently queried resources (newest first, max 5): gravel [overworld]@(111,23,172) (x6); obsidian [overworld]@(84,-55,174) (x31); dark_oak_log [overworld]@(127,67,162) (x154); gravel [the_nether]@(20,32,-10) (x9)"
  );

  // Serialization round-trip and foreign/malformed/invalid-entry rejection.
  const serialized = store.serialize("world-a");
  const restored = createRecentQueriedResourceStore(MAX_RECENT_QUERIED_RESOURCES);
  restored.load(serialized, "world-b");
  assert.equal(restored.snapshot().length, 0, "foreign worldId must not load");
  restored.load("{bad json", "world-a");
  assert.equal(restored.snapshot().length, 0, "malformed JSON must start empty");
  restored.load(
    JSON.stringify({
      version: 1,
      worldId: "world-a",
      entries: [
        null,
        { dim: "", label: "lava", id: "bad", position: { x: 0, y: 0, z: 0 }, observedCount: 1, queriedAt: 1 },
        { dim: "overworld", label: "lava", id: "ok", position: { x: 1, y: 2, z: 3 }, observedCount: 4, queriedAt: 10 },
        { dim: "overworld", label: "lava", id: "dup", position: { x: 9, y: 9, z: 9 }, observedCount: 9, queriedAt: 11 },
      ],
    }),
    "world-a"
  );
  assert.deepEqual(
    restored.snapshot().map((e) => e.id),
    ["ok"],
    "invalid and duplicate persisted entries are ignored"
  );
  restored.load(serialized, "world-a");
  assert.deepEqual(restored.snapshot(), stable.entries);
});

test("MinecraftSpatialMemory tracks recently queried resources across dimensions, persists across restart, and surfaces stably in readRunObservations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "recent-queried-resources-"));
  const dbPath = join(directory, "spatial.sqlite");
  let memory: ReturnType<typeof createMinecraftSpatialMemory> | undefined;
  let reopened: ReturnType<typeof createMinecraftSpatialMemory> | undefined;
  try {
    const createMemory = () =>
      createMinecraftSpatialMemory({
        databasePath: dbPath,
        world: {
          worldId: "world-recent-resources",
          adapterWorldIdentity: "world-recent-resources",
          generation: "default",
        },
        sourceEpoch: 1,
        gameVersion: "1.20.1",
      });

    memory = createMemory();
    await memory.initialize();

    await memory.ingestSnapshot(
      makeResourceSnapshot({
        observedAt: 10_000,
        dimension: "overworld",
        blocks: [
          { x: 75, y: -55, z: 160, name: "lava" },
          { x: 84, y: -55, z: 174, name: "obsidian" },
          { x: 125, y: -29, z: 159, name: "deepslate_iron_ore" },
        ],
      })
    );
    await memory.ingestSnapshot(
      makeResourceSnapshot({
        observedAt: 11_000,
        dimension: "the_nether",
        blocks: [{ x: 12, y: 64, z: -88, name: "nether_quartz_ore" }],
      })
    );

    // Negative check: unqueried observed resources do not auto-populate the LRU.
    assert.deepEqual(memory.readRecentlyQueriedResources(), []);

    const owScope = memory.createScope("overworld");
    const netherScope = memory.createScope("the_nether");
    const ctxFor = (scope: ReturnType<typeof memory.createScope>) => ({
      scope: { type: "agent" as const, agentId: "test-agent" },
      spatialScope: scope,
    });

    // Unfiltered / generic queries must not pollute the LRU.
    await memory.searchAnchors({ scope: owScope, limit: 16 }, ctxFor(owScope));
    await memory.searchAnchors({ scope: owScope, query: "resource", limit: 16 }, ctxFor(owScope));
    assert.deepEqual(memory.readRecentlyQueriedResources(), []);

    // Explicit queries (English + Chinese) promote resources newest-first with their dimension.
    await memory.searchAnchors({ scope: owScope, query: "lava", limit: 16 }, ctxFor(owScope));
    await memory.searchAnchors({ scope: owScope, query: "黑曜石", limit: 16 }, ctxFor(owScope));
    await memory.searchAnchors({ scope: netherScope, query: "nether_quartz_ore", limit: 16 }, ctxFor(netherScope));

    assert.deepEqual(
      memory.readRecentlyQueriedResources().map((e) => `${e.label}@${e.dim}:(${e.position.x},${e.position.y},${e.position.z})`),
      [
        "nether_quartz_ore@the_nether:(12,64,-88)",
        "obsidian@overworld:(84,-55,174)",
        "lava@overworld:(75,-55,160)",
      ]
    );

    // Persist via checkpoint + close, then reopen and verify durability.
    await memory.checkpoint();
    await memory.close();
    memory = undefined;

    reopened = createMemory();
    await reopened.initialize();
    assert.deepEqual(
      reopened.readRecentlyQueriedResources().map((e) => `${e.label}@${e.dim}:(${e.position.x},${e.position.y},${e.position.z})`),
      [
        "nether_quartz_ore@the_nether:(12,64,-88)",
        "obsidian@overworld:(84,-55,174)",
        "lava@overworld:(75,-55,160)",
      ]
    );

    // Revoking lava in overworld drops it cleanly on the next per-run read.
    await reopened.ingestSnapshot(
      makeResourceSnapshot({
        observedAt: 20_000,
        dimension: "overworld",
        blocks: [{ x: 75, y: -55, z: 160, name: "stone" }],
      })
    );
    assert.deepEqual(
      reopened.readRecentlyQueriedResources().map((e) => `${e.label}@${e.dim}`),
      ["nether_quartz_ore@the_nether", "obsidian@overworld"]
    );
    await reopened.close();
    reopened = undefined;

    // Verify MinecraftAdapterHost.readRunObservations emits stable-ID observation
    // that refreshes per run and stays byte-identical as the player moves.
    const transport = createActionTransport();
    const module = createMinecraftAdapterModule({
      createBot: transport.createBot,
      spatial: {
        databasePath: join(directory, "host-spatial.sqlite"),
      },
      spatialCheckpointIntervalMs: 0,
      idleStatusRefreshIntervalMs: 0,
    });
    const host = (await module.createHost(
      await moduleHostInput(directory, transport)
    )) as MinecraftAdapterHost;
    const lease = host.openLease({ portId: "port-rqr", scopeId: "scope-rqr" });
    try {
      const init = lease.gameAdapterPort.initialize?.() ?? Promise.resolve();
      for (let i = 0; i < 100 && transport.bots.length === 0; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const bot = transport.bots[0]!;
      bot.emit("spawn");
      await init;

      const hostSpatial = host.spatial!;
      const hostWorldIdentity = hostSpatial.readDiagnostics().adapterWorldIdentity;
      await hostSpatial.ingestSnapshot(
        makeResourceSnapshot({
          observedAt: 30_000,
          dimension: "overworld",
          worldIdentity: hostWorldIdentity,
          blocks: [{ x: 75, y: -55, z: 160, name: "lava" }],
        })
      );
      const scope = hostSpatial.createScope("overworld");
      await hostSpatial.searchAnchors(
        { scope, query: "lava", limit: 8 },
        { scope: { type: "agent", agentId: "host-test" }, spatialScope: scope }
      );

      const obs1 = host.readRunObservations().find((o) => o.id === "minecraft:recent_queried_resources");
      assert.ok(obs1, "expected minecraft:recent_queried_resources observation");
      assert.equal(
        obs1.summary,
        "Recently queried resources (newest first, max 5): lava [overworld]@(75,-55,160) (x1)"
      );

      // Subsequent read without new queries produces byte-identical summary & observedAt (cache-friendly).
      const obs2 = host.readRunObservations().find((o) => o.id === "minecraft:recent_queried_resources");
      assert.deepEqual(obs2, obs1);
    } finally {
      await lease.gameAdapterPort.shutdown?.();
    }
  } finally {
    await memory?.close().catch(() => undefined);
    await reopened?.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
});

test("formatRecentlyQueriedResourcesObservation disambiguates count from crop age and flags unverified crop maturity", () => {
  const cases = [
    {
      label: "7 wheat blocks cannot be misread as wheat[7] / age=7 mature",
      entry: {
        dim: "overworld",
        label: "wheat",
        id: "r:wheat:1",
        position: { x: -140, y: 71, z: 127 },
        observedCount: 7,
        queriedAt: 1000,
      },
      expected: "Recently queried resources (newest first, max 5): wheat [overworld]@(-140,71,127) (x7, crop; maturity unverified)",
      forbidden: "[7]",
    },
    {
      label: "namespaced carrots crop carries unverified maturity note",
      entry: {
        dim: "overworld",
        label: "minecraft:carrots",
        id: "r:carrots:1",
        position: { x: 10, y: 64, z: 20 },
        observedCount: 4,
        queriedAt: 1001,
      },
      expected: "Recently queried resources (newest first, max 5): minecraft:carrots [overworld]@(10,64,20) (x4, crop; maturity unverified)",
      forbidden: "[4]",
    },
    {
      label: "nether_wart in the_nether carries unverified maturity note",
      entry: {
        dim: "the_nether",
        label: "nether_wart",
        id: "r:wart:1",
        position: { x: -7, y: 34, z: 24 },
        observedCount: 3,
        queriedAt: 1002,
      },
      expected: "Recently queried resources (newest first, max 5): nether_wart [the_nether]@(-7,34,24) (x3, crop; maturity unverified)",
      forbidden: "[3]",
    },
    {
      label: "non-crop ore omits crop maturity note while still using xN count",
      entry: {
        dim: "overworld",
        label: "iron_ore",
        id: "r:iron:1",
        position: { x: -189, y: 38, z: 135 },
        observedCount: 7,
        queriedAt: 1003,
      },
      expected: "Recently queried resources (newest first, max 5): iron_ore [overworld]@(-189,38,135) (x7)",
      forbidden: "crop",
    },
  ] as const;

  for (const row of cases) {
    const rendered = formatRecentlyQueriedResourcesObservation([row.entry]);
    assert.equal(rendered, row.expected, row.label);
    assert.equal(rendered?.includes(row.forbidden), false, `${row.label}: must not include ${row.forbidden}`);
  }
});
