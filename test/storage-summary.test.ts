import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { findItem } from "../src/capabilities/facts.ts";
import {
  createMinecraftContainerLedger,
  formatRememberedStorageObservation,
  isRememberedContainerStillPresent,
  reconcileLoadedContainers,
} from "../src/inventory/ledger.ts";
import type { MinecraftContainerFact } from "../src/inventory/types.ts";
import { mapContainerFactsToBatches } from "../src/observations/intake.ts";

function makeContainerFact(
  overrides: Partial<MinecraftContainerFact> & {
    readonly position: { readonly x: number; readonly y: number; readonly z: number };
  }
): MinecraftContainerFact {
  return {
    worldIdentity: "world-a",
    worldGeneration: "gen-1",
    dimension: "overworld",
    sourceEpoch: 1,
    blockName: "chest",
    observedAt: 10_000,
    stale: false,
    fromPriorSession: false,
    confirmedEmpty: false,
    slots: [],
    ...overrides,
  };
}

function windowSlot(slot: number, name: string, count: number) {
  return {
    namespace: "window" as const,
    slot,
    item: {
      name,
      count,
      type: 1,
      metadata: 0,
      nbtHash: null,
      durabilityUsed: null,
      maxDurability: null,
      customName: null,
      enchants: null,
      slot,
    },
  };
}

function playerSlot(slot: number, name: string, count: number) {
  return {
    namespace: "player" as const,
    slot,
    item: {
      name,
      count,
      type: 1,
      metadata: 0,
      nbtHash: null,
      durabilityUsed: null,
      maxDurability: null,
      customName: null,
      enchants: null,
      slot,
    },
  };
}

test("container ledger distinguishes persisted prior-session entries from live-session entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "curio-ledger-prior-"));
  const filePath = join(dir, "container-ledger.json");
  try {
    const ledger1 = createMinecraftContainerLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "world-a",
      worldGeneration: "gen-1",
    });
    ledger1.record(
      makeContainerFact({
        blockName: "furnace",
        position: { x: 1, y: 64, z: 2 },
        observedAt: 1_000,
        slots: [windowSlot(0, "raw_iron", 3)],
      })
    );
    const liveRead = ledger1.readAll(5_000);
    assert.equal(liveRead.length, 1);
    assert.equal(liveRead[0]!.stale, false);
    assert.equal(liveRead[0]!.fromPriorSession, false);

    // Reloading in a new process marks persisted entries both stale and fromPriorSession.
    const ledger2 = createMinecraftContainerLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "world-a",
      worldGeneration: "gen-1",
    });
    const reloaded = ledger2.readAll(6_000);
    assert.equal(reloaded.length, 1);
    assert.equal(reloaded[0]!.stale, true);
    assert.equal(reloaded[0]!.fromPriorSession, true);

    // Re-observing the same container clears both flags.
    ledger2.record(
      makeContainerFact({
        blockName: "furnace",
        position: { x: 1, y: 64, z: 2 },
        observedAt: 7_000,
        slots: [windowSlot(0, "raw_iron", 3)],
      })
    );
    const refreshed = ledger2.readAll(8_000);
    assert.equal(refreshed[0]!.stale, false);
    assert.equal(refreshed[0]!.fromPriorSession, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatRememberedStorageObservation summarizes window items honestly and caps distinct items", () => {
  assert.equal(formatRememberedStorageObservation([], "overworld"), null);

  const facts: MinecraftContainerFact[] = [
    makeContainerFact({
      blockName: "furnace",
      position: { x: -10, y: 67, z: 5 },
      observedAt: 10_000,
      stale: true,
      fromPriorSession: true,
      slots: [windowSlot(0, "raw_iron", 3), playerSlot(36, "diamond", 99)],
    }),
    makeContainerFact({
      blockName: "chest",
      position: { x: -12, y: 67, z: 5 },
      observedAt: 12_000,
      stale: false,
      fromPriorSession: false,
      slots: [windowSlot(0, "cobblestone", 64), windowSlot(1, "raw_iron", 1)],
    }),
    makeContainerFact({
      blockName: "chest",
      position: { x: -14, y: 67, z: 5 },
      observedAt: 11_000,
      stale: true,
      fromPriorSession: true,
      confirmedEmpty: true,
      slots: [],
    }),
    makeContainerFact({
      blockName: "chest",
      dimension: "the_nether",
      position: { x: 0, y: 60, z: 0 },
      observedAt: 9_000,
      slots: [windowSlot(0, "netherrack", 10)],
    }),
  ];

  const obs = formatRememberedStorageObservation(facts, "overworld");
  assert.ok(obs !== null);
  assert.equal(obs.observedAt, 12_000);
  assert.match(obs.summary, /overworld, 3 containers: 2 non-empty, 1 empty/);
  assert.match(obs.summary, /2 from prior session/);
  assert.match(obs.summary, /\+1 other-dim/);
  const storageCases = [
    { label: "verified only", facts: [facts[1]!], items: "cobblestone x64, raw_iron x1" },
    {
      label: "mixed provenance",
      facts,
      items: "verified: cobblestone x64, raw_iron x1; unverified (prior_session/stale, re-open to confirm): raw_iron x3",
    },
    {
      label: "prior session only",
      facts: [facts[0]!],
      items: "verified: none; unverified (prior_session/stale, re-open to confirm): raw_iron x3",
    },
    {
      label: "stale current session",
      facts: [{ ...facts[1]!, stale: true }],
      items: "verified: none; unverified (prior_session/stale, re-open to confirm): cobblestone x64, raw_iron x1",
    },
  ];
  for (const entry of storageCases) {
    const summary = formatRememberedStorageObservation(entry.facts, "overworld")?.summary;
    assert.ok(summary?.includes(`): ${entry.items} (call inventory.find_item`), `${entry.label}: ${summary}`);
  }
  assert.doesNotMatch(obs.summary, /diamond/);
  assert.match(obs.summary, /item="\*"/);

  // All-empty containers report empty honestly without fabricating items.
  const emptyObs = formatRememberedStorageObservation([facts[2]!], "overworld");
  assert.ok(emptyObs !== null);
  assert.match(emptyObs.summary, /1 containers: 0 non-empty, 1 empty/);
  assert.match(emptyObs.summary, /1 from prior session/);
  assert.match(emptyObs.summary, /no stored items recorded/);

  // >16 distinct items truncate cleanly.
  const manySlots = Array.from({ length: 18 }, (_, i) =>
    windowSlot(i, `item_${String(i).padStart(2, "0")}`, 20 - i)
  );
  const cappedObs = formatRememberedStorageObservation(
    [makeContainerFact({ position: { x: 0, y: 64, z: 0 }, slots: manySlots })],
    "overworld"
  );
  assert.ok(cappedObs !== null);
  assert.match(cappedObs.summary, /\+2 more item type\(s\)/);
});

test("findItem reports wildcard breakdowns and bases request sufficiency on verified counts", async () => {
  const containerFacts: MinecraftContainerFact[] = [
    makeContainerFact({
      blockName: "furnace",
      position: { x: 2, y: 64, z: 0 },
      observedAt: 10_000,
      stale: true,
      fromPriorSession: true,
      slots: [windowSlot(0, "raw_iron", 3), windowSlot(1, "coal", 2)],
    }),
    makeContainerFact({
      blockName: "chest",
      position: { x: 5, y: 64, z: 0 },
      observedAt: 12_000,
      stale: false,
      fromPriorSession: false,
      slots: [windowSlot(0, "copper_ingot", 38), windowSlot(1, "torch", 2)],
    }),
    makeContainerFact({
      blockName: "chest",
      position: { x: 8, y: 64, z: 0 },
      observedAt: 11_000,
      stale: false,
      fromPriorSession: false,
      confirmedEmpty: true,
      slots: [],
    }),
    makeContainerFact({
      position: { x: 10, y: 64, z: 0 },
      stale: true,
      slots: [windowSlot(0, "copper_ingot", 2)],
    }),
  ];

  const deps = {
    body: {
      captureSnapshot: () => ({
        captureId: "cap-1",
        snapshotSeq: 1,
        capturedAt: 15_000,
        sourceId: "minecraft-mineflayer",
        sourceEpoch: 1,
        environmentRevision: "rev-1",
        worldIdentity: "world-a",
        dimension: "overworld",
        onlineState: "online" as const,
        scope: {
          radius: 16,
          maxEntities: 16,
          maxInventorySlots: 46,
          observations: 3,
          truncated: false,
          domains: [],
        },
        completeness: "complete" as const,
        observations: [
          {
            key: "self.position",
            subject: { kind: "self" as const },
            property: { namespace: "minecraft", name: "position" },
            status: "observed" as const,
            value: { type: "json" as const, schemaId: "minecraft.vec3.v1", value: { x: 0, y: 64, z: 0 } },
            origin: "current_view" as const,
            observedAt: 15_000,
            method: "state",
            evidenceRef: "e0",
          },
          {
            key: "inventory.empty_slots",
            subject: { kind: "self" as const },
            property: { namespace: "minecraft", name: "inventory.empty_slots" },
            status: "observed" as const,
            value: { type: "number" as const, value: 30 },
            origin: "current_view" as const,
            observedAt: 15_000,
            method: "state",
            evidenceRef: "e1",
          },
          {
            key: "inventory.slot.36",
            subject: { kind: "self" as const },
            property: { namespace: "minecraft", name: "inventory.slot" },
            status: "observed" as const,
            value: {
              type: "json" as const,
              schemaId: "minecraft.inventory_slot.v1",
              value: { name: "torch", count: 8 },
            },
            origin: "current_view" as const,
            observedAt: 15_000,
            method: "state",
            evidenceRef: "e2",
          },
        ],
      }),
      readContainerFacts: () => containerFacts,
      readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
        facts: positions.map((pos) => {
          const match = containerFacts.find(
            (c) =>
              c.position.x === pos.x &&
              c.position.y === pos.y &&
              c.position.z === pos.z
          );
          return { status: "observed" as const, block: match?.blockName ?? "chest" };
        }),
      }),
      readEnvironmentIdentity: () => ({
        adapterId: "minecraft-mineflayer",
        worldIdentity: "world-a",
        dimension: "overworld",
        onlineState: "online" as const,
        environmentRevision: "rev-1",
      }),
    },
    clock: () => 15_000,
  } as never;

  for (const wildcard of ["*", "all", "ALL"]) {
    const res = await findItem(deps, { item: wildcard });
    assert.equal(res.status, "completed", wildcard);
    assert.equal(res.backpackCount, 8, wildcard);
    assert.equal(res.knownContainerTotal, 47, wildcard);
    assert.equal(res.containers.length, 3, wildcard);
    assert.match(res.summary, /known_containers=47 \(verified=40, unverified=7\)/, wildcard);
    assert.match(res.summary, /furnace@\(2,64,0\)/, wildcard);
    assert.match(res.summary, /raw_iron x3/, wildcard);
    assert.match(res.summary, /\(prior_session\)/, wildcard);
    assert.match(res.summary, /copper_ingot x38/, wildcard);
    assert.match(res.summary, /confirmed_empty=1/, wildcard);
  }

  // Specific item query still filters strictly.
  const ironRes = await findItem(deps, { item: "raw_iron", count: 3 });
  assert.equal(ironRes.status, "completed");
  assert.equal(ironRes.backpackCount, 0);
  assert.equal(ironRes.knownContainerTotal, 3);
  assert.equal(ironRes.containers.length, 1);
  assert.equal(ironRes.containers[0]!.fromPriorSession, true);
  assert.match(ironRes.summary, /\(prior_session\)/);
  assert.match(ironRes.summary, /known_containers=3 \(verified=0, unverified=3\)/);
  assert.match(ironRes.summary, /requested=3 \(unverified_only: 0 verified \+ 3 unverified; re-open to confirm\)/);
  assert.doesNotMatch(ironRes.summary, /\(sufficient\)/);

  const requestCases = [
    ["backpack and verified storage satisfy request", "torch", 10, "known_containers=2 [", "sufficient"],
    ["verified-only shortfall", "torch", 11, "known_containers=2 [", "short=1"],
    ["verified storage satisfies request", "copper_ingot", 38, "known_containers=40 (verified=38, unverified=2)", "sufficient"],
    ["stale storage could cover shortfall", "copper_ingot", 39, "known_containers=40 (verified=38, unverified=2)", "unverified_only: 38 verified + 2 unverified; re-open to confirm"],
    ["shortfall even with stale storage", "copper_ingot", 41, "known_containers=40 (verified=38, unverified=2)", "short=3 verified; 2 unverified"],
  ] as const;
  for (const [label, item, count, containers, requested] of requestCases) {
    const res = await findItem(deps, { item, count });
    assert.ok(res.summary.includes(containers), `${label}: ${res.summary}`);
    assert.ok(res.summary.includes(`requested=${count} (${requested})`), `${label}: ${res.summary}`);
  }
});

test("mapContainerFactsToBatches ignores player slots and records fromPriorSession", () => {
  const batches = mapContainerFactsToBatches(
    [
      makeContainerFact({
        position: { x: 1, y: 64, z: 2 },
        stale: true,
        fromPriorSession: true,
        slots: [windowSlot(0, "raw_iron", 3), playerSlot(36, "stone_sword", 1)],
      }),
    ],
    {
      world: { adapterId: "minecraft-mineflayer", worldId: "world-a", generation: "gen-1" },
      recordedAt: 20_000,
    }
  );
  assert.equal(batches.length, 1);
  const assertion = batches[0]!.observations[0]!;
  assert.equal(assertion.kind, "assertion");
  assert.equal(assertion.value.type, "json");
  const val = assertion.value.value as {
    items: Record<string, number>;
    fromPriorSession: boolean;
  };
  assert.deepEqual(val.items, { raw_iron: 3 });
  assert.equal(val.fromPriorSession, true);
});

test("reconcileLoadedContainers prunes broken or replaced containers while preserving intact, lit-variant, unloaded, and other-dim entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "mc-ledger-prune-"));
  const filePath = join(dir, "container-ledger.json");
  try {
    const ledger = createMinecraftContainerLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "world-a",
      worldGeneration: "gen-1",
    });
    // 1. Broken furnace -> air (must be pruned)
    ledger.record(
      makeContainerFact({
        position: { x: 1, y: 64, z: 1 },
        blockName: "furnace",
        slots: [windowSlot(0, "raw_iron", 3)],
      })
    );
    // 2. Furnace replaced by cobblestone -> must be pruned
    ledger.record(
      makeContainerFact({
        position: { x: 2, y: 64, z: 1 },
        blockName: "furnace",
        slots: [windowSlot(2, "iron_ingot", 3)],
      })
    );
    // 3. Intact furnace observed as lit_furnace -> preserved
    ledger.record(
      makeContainerFact({
        position: { x: 3, y: 64, z: 1 },
        blockName: "furnace",
        slots: [windowSlot(0, "raw_iron", 1)],
      })
    );
    // 4. Unloaded chest (status !== "observed") -> preserved
    ledger.record(
      makeContainerFact({
        position: { x: 100, y: 64, z: 100 },
        blockName: "chest",
        slots: [windowSlot(0, "coal", 12)],
      })
    );
    // 5. Nether chest -> preserved (different dimension)
    ledger.record(
      makeContainerFact({
        dimension: "the_nether",
        position: { x: 1, y: 64, z: 1 },
        blockName: "chest",
        slots: [windowSlot(0, "blaze_rod", 2)],
      })
    );

    const blockMap = new Map<string, { status: string; block: string | null }>([
      ["1,64,1", { status: "observed", block: "air" }],
      ["2,64,1", { status: "observed", block: "cobblestone" }],
      ["3,64,1", { status: "observed", block: "minecraft:lit_furnace" }],
      ["100,64,100", { status: "unobserved", block: null }],
    ]);

    const before = ledger.readAll(12_000);
    assert.equal(before.length, 5);
    const removed = reconcileLoadedContainers(ledger, before, "overworld", (positions) => ({
      facts: positions.map(
        (p) => blockMap.get(`${p.x},${p.y},${p.z}`) ?? { status: "unobserved", block: null }
      ),
    }));
    assert.equal(removed, 2);

    const after = ledger.readAll(12_000);
    assert.equal(after.length, 3);
    const obs = formatRememberedStorageObservation(after, "overworld");
    assert.ok(obs !== null);
    assert.match(obs.summary, /raw_iron x1/);
    assert.match(obs.summary, /coal x12/);
    assert.doesNotMatch(obs.summary, /raw_iron x4/);
    assert.doesNotMatch(obs.summary, /iron_ingot/);

    // Persisted cleanup survives reload from disk.
    const reloaded = createMinecraftContainerLedger({
      filePath,
      staleAfterMs: 60_000,
      worldIdentity: "world-a",
      worldGeneration: "gen-1",
    });
    assert.equal(reloaded.readAll(12_000).length, 3);

    // Block matching helper cases
    assert.equal(isRememberedContainerStillPresent("furnace", "lit_furnace"), true);
    assert.equal(isRememberedContainerStillPresent("minecraft:chest", "chest"), true);
    assert.equal(isRememberedContainerStillPresent("furnace", "air"), false);
    assert.equal(isRememberedContainerStillPresent("furnace", "chest"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
