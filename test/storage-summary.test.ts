import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { findItem, querySpatial } from "../src/capabilities/facts.ts";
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
    ledger1.flush();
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
    ledger2.flush();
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
  const sameDimOnly = facts.slice(0, 3);
  const storageCases = [
    {
      label: "verified only (single dim)",
      facts: [facts[1]!],
      items: "cobblestone x64, raw_iron x1",
      scope: "complete across remembered containers; unlisted items are 0 in remembered storage; ",
    },
    {
      label: "mixed provenance (single dim)",
      facts: sameDimOnly,
      items: "verified: cobblestone x64, raw_iron x1; unverified (prior_session/stale, re-open to confirm): raw_iron x3",
      scope: "complete across remembered containers; unlisted items are 0 in remembered storage; ",
    },
    {
      label: "mixed provenance with other-dim containers",
      facts,
      items: "verified: cobblestone x64, raw_iron x1; unverified (prior_session/stale, re-open to confirm): raw_iron x3",
      scope: 'complete for overworld only; 1 remembered container(s) in other dimensions are omitted here — unlisted items may exist in other dimensions (use inventory.find_item("<name>") or workspace.needs for cross-dimension stock); ',
    },
    {
      label: "prior session only (single dim)",
      facts: [facts[0]!],
      items: "verified: none; unverified (prior_session/stale, re-open to confirm): raw_iron x3",
      scope: "complete across remembered containers; unlisted items are 0 in remembered storage; ",
    },
    {
      label: "stale current session (single dim)",
      facts: [{ ...facts[1]!, stale: true }],
      items: "verified: none; unverified (prior_session/stale, re-open to confirm): cobblestone x64, raw_iron x1",
      scope: "complete across remembered containers; unlisted items are 0 in remembered storage; ",
    },
  ];
  for (const entry of storageCases) {
    const summary = formatRememberedStorageObservation(entry.facts, "overworld")?.summary;
    assert.ok(
      summary?.includes(`): ${entry.items} (${entry.scope}inventory.find_item queries this same ledger + backpack, not a live scan`),
      `${entry.label}: ${summary}`
    );
  }
  assert.doesNotMatch(obs.summary, /unlisted items are 0 in remembered storage/);
  assert.doesNotMatch(obs.summary, /diamond/);
  assert.match(obs.summary, /call with "<name>" for coordinates or "\*" for per-container breakdown/);

  // All-empty containers report empty honestly without fabricating items.
  const emptyObs = formatRememberedStorageObservation([facts[2]!], "overworld");
  assert.ok(emptyObs !== null);
  assert.match(emptyObs.summary, /1 containers: 0 non-empty, 1 empty/);
  assert.match(emptyObs.summary, /1 from prior session/);
  assert.match(emptyObs.summary, /no stored items recorded \(/);
  assert.match(emptyObs.summary, /inventory\.find_item queries only this ledger \+ backpack, not unopened containers/);

  const emptyWithOtherDim = formatRememberedStorageObservation([facts[2]!, facts[3]!], "overworld");
  assert.ok(emptyWithOtherDim !== null);
  assert.match(emptyWithOtherDim.summary, /no stored items recorded in overworld \(/);
  assert.match(emptyWithOtherDim.summary, /1 remembered container\(s\) in other dimensions are omitted here/);

  // >16 distinct items truncate cleanly.
  const manySlots = Array.from({ length: 18 }, (_, i) =>
    windowSlot(i, `item_${String(i).padStart(2, "0")}`, 20 - i)
  );
  for (const stale of [false, true]) {
    const label = stale ? "unverified truncation" : "verified truncation";
    const cappedObs = formatRememberedStorageObservation(
      [makeContainerFact({ position: { x: 0, y: 64, z: 0 }, slots: manySlots, stale })],
      "overworld"
    );
    assert.ok(cappedObs !== null, label);
    assert.match(cappedObs.summary, /\+2 more item type\(s\)/, label);
    assert.doesNotMatch(cappedObs.summary, /complete across remembered containers|unlisted items are 0/, label);
    assert.match(cappedObs.summary, /inventory\.find_item queries this same ledger \+ backpack, not a live scan/, label);
  }
  const cappedWithOtherDim = formatRememberedStorageObservation(
    [makeContainerFact({ position: { x: 0, y: 64, z: 0 }, slots: manySlots }), facts[3]!],
    "overworld"
  );
  assert.ok(cappedWithOtherDim !== null);
  assert.match(cappedWithOtherDim.summary, /1 remembered container\(s\) in other dimensions are omitted here;/);
  assert.doesNotMatch(cappedWithOtherDim.summary, /complete for overworld only|unlisted items are 0/);
});

test("remembered storage reports full containers by freshness and observed storage slots", () => {
  const occupied = Array.from({ length: 27 }, (_, slot) => windowSlot(slot, "stone", 1));
  const fullChest = { slots: [...occupied, { namespace: "player" as const, slot: 36, item: null }] };
  const withRoom = {
    slots: [...occupied.slice(0, 26), { namespace: "window" as const, slot: 26, item: null }],
  };
  const stations = ["furnace", "minecraft:smoker", "blast_furnace"].map((blockName) => ({
    blockName,
    slots: occupied.slice(0, 3),
  }));
  const cases = [
    {
      label: "only local storage with observed window slots contributes to capacity",
      records: [
        fullChest, withRoom, ...stations,
        { confirmedEmpty: true, slots: occupied.map(({ namespace, slot }) => ({ namespace, slot, item: null })) },
        { slots: [] }, { slots: [playerSlot(36, "stone", 1)] },
        { ...fullChest, dimension: "the_nether" },
      ],
      counts: "1/3 verified",
    },
    {
      label: "no capacity phrase for a free slot, a zero-count stack or a full smelting station",
      records: [withRoom, { slots: [...occupied.slice(0, 26), windowSlot(26, "stone", 0)] }, ...stations],
      counts: null,
    },
    {
      label: "a five-slot hopper and a colored shulker box are storage",
      records: [
        { blockName: "hopper", slots: occupied.slice(0, 5) },
        { ...fullChest, blockName: "minecraft:red_shulker_box" },
      ],
      counts: "2/2 verified",
    },
    {
      label: "stale and prior-session capacity are both unverified",
      records: [
        fullChest, { ...fullChest, stale: true },
        { ...fullChest, fromPriorSession: true }, { ...withRoom, stale: true },
      ],
      counts: "1/1 verified, 2/3 unverified",
    },
    {
      label: "only prior-session storage is full",
      records: [{ ...fullChest, stale: true, fromPriorSession: true }],
      counts: "1/1 unverified",
    },
  ];
  for (const { label, records, counts } of cases) {
    const facts = records.map((record, x) =>
      makeContainerFact({ position: { x, y: 64, z: 0 }, ...record })
    );
    const observation = formatRememberedStorageObservation(facts, "overworld");
    assert.ok(observation, label);
    if (counts === null) {
      assert.doesNotMatch(observation.summary, /full/, label);
    } else {
      assert.equal(
        observation.summary.match(/; storage last seen full \(0 free slots\): ([^;)]+)/)?.[1],
        counts,
        `${label}: ${observation.summary}`
      );
    }
  }
});

test("findItem reports wildcard breakdowns and bases request sufficiency on verified counts", async (t) => {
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

  const fixture = {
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
  };
  const deps = fixture as never;

  for (const wildcard of ["*", "all", "ALL"]) {
    const res = await findItem(deps, { item: wildcard });
    assert.equal(res.status, "completed", wildcard);
    assert.equal(res.backpackCount, 8, wildcard);
    assert.equal(res.knownContainerTotal, 47, wildcard);
    assert.equal(res.containers.length, 3, wildcard);
    assert.match(res.summary, /known_containers=47 \(verified=40, unverified=7\)/, wildcard);
    if (wildcard === "*") {
      assert.match(res.summary, /stored_types\(4\): copper_ingot, raw_iron, coal, torch \(all remembered types; ledger only\) \[/);
    } else {
      assert.doesNotMatch(res.summary, /stored_types/);
    }
    assert.match(res.summary, /furnace@\(2,64,0\)/, wildcard);
    assert.match(res.summary, /raw_iron x3/, wildcard);
    assert.match(res.summary, /\(prior_session\)/, wildcard);
    assert.match(res.summary, /copper_ingot x38/, wildcard);
    assert.match(res.summary, /confirmed_empty=1/, wildcard);
  }
  const limited = await findItem(deps, { item: "*", maxContainers: 1 });
  assert.match(limited.summary, /stored_types\(2\): copper_ingot, torch \(ledger only\) \[/);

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

  const snapshot = fixture.body.captureSnapshot();
  const slotObservation = snapshot.observations[2]!;
  await t.test("findItem excludes zero-count window slots", async () => {
    const zeroDeps = {
      ...fixture,
      body: {
        ...fixture.body,
        readContainerFacts: () => [makeContainerFact({
          position: { x: 1, y: 64, z: 1 },
          slots: [windowSlot(24, "obsidian", 3), windowSlot(2, "obsidian", 0)],
        })],
        readBlocks: () => ({ facts: [] }),
      },
    } as never;
    const result = await findItem(zeroDeps, { item: "obsidian" });
    assert.deepEqual(result.containers[0]?.items, [{ item: "obsidian", count: 3, slots: [24] }]);
    assert.match(result.summary, /\[w24\]/);
  });
  for (const [label, slots, hint] of [
    ["single high slot", [24], "[w24]"],
    ["bounded slot hint", [24, 11, 6, 5, 4, 2, 0], "[w0,w2,w4,w5,w6,w11,+1]"],
  ] as const) {
    await t.test(label, async () => {
      const slotDeps = {
        ...fixture,
        body: {
          ...fixture.body,
          readContainerFacts: () => [makeContainerFact({
            position: { x: 1, y: 64, z: 1 },
            slots: Array.from({ length: 27 }, (_, index) => windowSlot(index,
              slots.some((slot) => slot === index) ? "obsidian" : "stone", index === 24 ? 3 : 1)).reverse(),
          })],
          readBlocks: () => ({ facts: [] }),
        },
      } as never;
      const result = await findItem(slotDeps, { item: "obsidian" });
      assert.deepEqual(result.containers[0]?.items[0]?.slots, [...slots].sort((a, b) => a - b));
      assert.ok(result.summary.includes(hint), result.summary);
      const wildcard = await findItem(slotDeps, { item: "*" });
      assert.deepEqual(wildcard.containers[0]?.items.find(({ item }) => item === "obsidian")?.slots,
        [...slots].sort((a, b) => a - b));
    });
  }
  await t.test("shows all Round 14 stored item types before the inline summary cutoff", async () => {
    const chestItems = [
      ["cobblestone", 839], ["dirt", 67], ["diorite", 63], ["raw_copper", 14],
      ["lapis_lazuli", 5], ["arrow", 1], ["copper_ingot", 1], ["granite", 1],
      ["gravel", 1], ["pink_wool", 1], ["stone_pickaxe", 1], ["wooden_axe", 1],
    ] as const;
    const round14Facts = [
      makeContainerFact({
        blockName: "furnace", position: { x: -164, y: 64, z: -41 },
        stale: true, fromPriorSession: true, slots: [windowSlot(1, "coal", 31)],
      }),
      makeContainerFact({
        blockName: "furnace", position: { x: -178, y: 66, z: -43 },
        stale: true, fromPriorSession: true, slots: [windowSlot(1, "coal", 7)],
      }),
      makeContainerFact({
        position: { x: -160, y: 63, z: -61 }, stale: true, fromPriorSession: true,
        slots: chestItems.map(([name, count], index) => windowSlot(index, name, count)),
      }),
      makeContainerFact({
        blockName: "furnace", position: { x: -165, y: 64, z: -41 },
        stale: true, fromPriorSession: true, confirmedEmpty: true,
      }),
    ];
    const round14Deps = {
      ...fixture,
      body: {
        ...fixture.body,
        captureSnapshot: () => ({
          ...snapshot,
          observations: [
            ...snapshot.observations.slice(0, 2),
            ...[64, 64, 2].map((count, index) => ({
              ...slotObservation,
              key: `inventory.slot.${36 + index}`,
              value: { ...slotObservation.value, value: { name: "torch", count } },
            })),
          ],
        }),
        readContainerFacts: () => round14Facts,
        readBlocks: () => ({ facts: [] }),
      },
    } as never;

    const result = await findItem(round14Deps, { item: "*" });
    const inlineSummary = result.summary.slice(0, 280);
    assert.equal(result.status, "completed", result.summary);
    assert.ok(inlineSummary.includes(
      "stored_types(13): cobblestone, dirt, diorite, coal, raw_copper, lapis_lazuli, " +
      "arrow, copper_ingot, granite, gravel, pink_wool, stone_pickaxe, wooden_axe " +
      "(all remembered types; ledger only)"
    ), inlineSummary);
    assert.equal(result.backpackCount, 130);
    assert.equal(result.knownContainerTotal, 1033);
    assert.equal(result.containers.length, 3);
    assert.deepEqual(result.containers.find(({ blockName }) => blockName === "chest")?.items,
      chestItems.map(([item, count], index) => ({ item, count, slots: [index] })));
    assert.deepEqual(result.containers.filter(({ blockName }) => blockName === "furnace").map(({ items }) => items),
      [[{ item: "coal", count: 31, slots: [1] }], [{ item: "coal", count: 7, slots: [1] }]]);
    assert.ok(result.summary.includes(`[${chestItems.map(([item, count]) => `${item} x${count}`).join(", ")}] (prior_session)`), result.summary);
    assert.match(result.summary, /furnace@\(-164,64,-41\) [\d.]+m W \[coal x31\] \(prior_session\)/);
    assert.match(result.summary, /furnace@\(-178,66,-43\) [\d.]+m W \+2y \[coal x7\] \(prior_session\)/);
    assert.match(result.summary, /confirmed_empty=1/);
  });

  const itemQueryDeps = {
    ...fixture,
    body: {
      ...fixture.body,
      captureSnapshot: () => ({
        ...snapshot,
        observations: [
          ...snapshot.observations.slice(0, 2),
          ...([
            ["wheat_seeds", 13],
            ["coal_ore", 4],
            ["cooked_porkchop", 2],
            ["iron_pickaxe", 1],
            ["stone_pickaxe", 2],
            ["deepslate_iron_ore", 3],
            ["raw_iron_block", 5],
          ] as const).map(([name, count], index) => ({
            ...slotObservation,
            key: `inventory.slot.${36 + index}`,
            value: { type: "json", schemaId: "minecraft.inventory_slot.v1", value: { name, count } },
          })),
        ],
      }),
      readContainerFacts: () => [
        makeContainerFact({
          position: { x: 5, y: 64, z: 0 },
          slots: [windowSlot(0, "coal_ore", 6), playerSlot(36, "coal_ore", 40)],
        }),
        makeContainerFact({
          blockName: "furnace",
          position: { x: 8, y: 64, z: 0 },
          slots: [windowSlot(0, "coal_ore", 50)],
        }),
      ],
    },
  } as never;

  const matchingCases = [
    ["wheat", 3, 0, "backpack=0;", "short=3", "wheat_seeds x13"],
    ["coal", 1, 0, "backpack=0;", "short=1", "coal_ore x10"],
    ["raw_iron", 1, 0, "backpack=0;", "short=1", null],
    ["porkchop", 2, 2, "backpack=2 [cooked_porkchop x2]", "sufficient", null],
    ["pickaxe", 3, 3, "backpack=3 [stone_pickaxe x2, iron_pickaxe x1]", "sufficient", null],
    ["iron_ore", 3, 3, "backpack=3 [deepslate_iron_ore x3]", "sufficient", null],
  ] as const;
  for (const [item, count, backpackCount, backpack, requested, related] of matchingCases) {
    await t.test(`matches item tokens for ${item}`, async () => {
      const res = await findItem(itemQueryDeps, { item, count });
      assert.equal(res.status, "completed", res.summary);
      assert.equal(res.backpackCount, backpackCount, res.summary);
      assert.equal(res.knownContainerTotal, 0, res.summary);
      assert.ok(res.summary.includes(backpack), res.summary);
      assert.ok(res.summary.includes(`requested=${count} (${requested})`), res.summary);
      if (related === null) {
        assert.doesNotMatch(res.summary, /related_not_counted=/);
      } else {
        assert.ok(res.summary.includes(`related_not_counted=[${related}]`), res.summary);
      }
    });
  }

  for (const [size, lastShown, more] of [[13, "item_12 x9", ""], [18, "item_15 x6", ", +2"], [21, "item_15 x6", ", +5"]] as const) {
    await t.test(`shows a bounded wildcard preview for ${size} item types`, async () => {
      const wideChestDeps = {
        ...fixture,
        body: {
          ...fixture.body,
          readContainerFacts: () => [
            makeContainerFact({
              position: { x: 5, y: 64, z: 0 },
              slots: Array.from({ length: size }, (_, i) =>
                windowSlot(i, `item_${String(i).padStart(2, "0")}`, 21 - i)
              ),
            }),
          ],
        },
      } as never;
      const res = await findItem(wideChestDeps, { item: "*" });
      assert.equal(res.status, "completed", res.summary);
      assert.equal(res.containers[0]?.items.length, size, res.summary);
      assert.ok(res.summary.includes(`${lastShown}${more}]`), res.summary);
      assert.doesNotMatch(res.summary, /item_1[67] x/);
      if (size === 21) {
        assert.match(res.summary, /stored_types\(21\): item_00, .*item_19, \+1 more \(ledger only\) \[/);
        assert.doesNotMatch(res.summary, /item_20/);
      }
    });
  }

  await t.test("describes missing bread as a ledger-only result", async () => {
    const res = await findItem(deps, { item: "bread" });
    assert.equal(res.status, "completed", res.summary);
    assert.equal(res.knownContainerTotal, 0, res.summary);
    assert.match(res.summary, /\(0 in 4 remembered container\(s\); ledger only, does not live-scan unopened containers\)/);
  });

  await t.test("findItem surfaces remembered placed stations and filters broken or replaced loaded blocks", async () => {
    const stationAnchors = [
      { category: "station", label: "chipped_anvil", coordinates: [3, 64, 0], stale: true, observedAt: 12_000 },
      { category: "station", label: "anvil", coordinates: [12, 64, 0], stale: true, observedAt: 11_000 },
      { category: "station", label: "damaged_anvil", coordinates: [5, 64, 0], stale: false, observedAt: 13_000 },
      { category: "station", label: "anvil", coordinates: [6, 64, 0], stale: false, observedAt: 13_000 },
      { category: "station", label: "water_cauldron", coordinates: [0, 64, 4], stale: false, observedAt: 14_000 },
    ] as const;
    const loadedStationMap = new Map<string, { status: "observed" | "not_loaded"; block: string | null }>([
      ["3,64,0", { status: "observed", block: "minecraft:damaged_anvil" }],
      ["12,64,0", { status: "not_loaded", block: null }],
      ["5,64,0", { status: "observed", block: "air" }],
      ["6,64,0", { status: "observed", block: "crafting_table" }],
      ["0,64,4", { status: "observed", block: "water_cauldron" }],
    ]);
    const makeStationDeps = (opts?: { unreadableFeet?: boolean; throwSpatial?: boolean }) => ({
      ...fixture,
      body: {
        ...fixture.body,
        captureSnapshot: () => {
          const snap = fixture.body.captureSnapshot();
          return opts?.unreadableFeet
            ? { ...snap, observations: snap.observations.filter((o) => o.key !== "self.position") }
            : snap;
        },
        readContainerFacts: () => [],
        readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
          facts: positions.map((p) => loadedStationMap.get(`${p.x},${p.y},${p.z}`) ?? { status: "not_loaded" as const, block: null }),
        }),
      },
      spatial: {
        createScope: (dim: string) => ({ dimension: dim }),
        searchAnchors: async ({ category, query }: { category?: string; query?: string }) => {
          if (opts?.throwSpatial) throw new Error("spatial unavailable");
          if (category !== "station") return { anchors: [] };
          return {
            anchors: stationAnchors.filter((a) => query === undefined || a.label.includes(query)),
          };
        },
      },
    }) as never;

    for (const tc of [
      {
        label: "anvil query resolves live degraded damaged_anvil + unloaded stale anvil while dropping air and crafting_table",
        item: "anvil",
        expected:
          'placed_stations=2 [damaged_anvil@(3,64,0) 3.6m, anvil@(12,64,0) 12.5m (stale)] (note: find_item searches carried/stored items; use spatial.query(category="station", query="anvil") for placed station blocks)',
      },
      {
        label: "prefixed damaged_anvil query normalizes station family to anvil",
        item: "minecraft:damaged_anvil",
        expected:
          'placed_stations=2 [damaged_anvil@(3,64,0) 3.6m, anvil@(12,64,0) 12.5m (stale)] (note: find_item searches carried/stored items; use spatial.query(category="station", query="anvil") for placed station blocks)',
      },
      {
        label: "powder_snow_cauldron query matches placed water_cauldron via cauldron family",
        item: "powder_snow_cauldron",
        expected:
          'placed_stations=1 [water_cauldron@(0,64,4) 4.6m] (note: find_item searches carried/stored items; use spatial.query(category="station", query="cauldron") for placed station blocks)',
      },
      {
        label: "enchanting_table with zero remembered anchors emits placed_stations=0 station guidance",
        item: "enchanting_table",
        expected:
          'placed_stations=0 (note: find_item searches carried/stored items; use spatial.query(category="station") to locate placed station blocks)',
      },
      {
        label: "furnace stays on container guidance without placed_stations",
        item: "furnace",
        expected:
          'note: find_item searches carried/stored items; use spatial.query(category="container") to locate placed container blocks',
      },
    ] as const) {
      const res = await findItem(makeStationDeps(), { item: tc.item });
      assert.equal(res.status, "completed", `${tc.label}: ${res.summary}`);
      assert.ok(res.summary.includes(tc.expected), `${tc.label}: ${res.summary}`);
      if (tc.item === "furnace") assert.doesNotMatch(res.summary, /placed_stations=/);
    }

    const noFeet = await findItem(makeStationDeps({ unreadableFeet: true }), { item: "anvil" });
    assert.match(noFeet.summary, /placed_stations=2 \[damaged_anvil@\(3,64,0\), anvil@\(12,64,0\) \(stale\)\]/);

    const fallback = await findItem(makeStationDeps({ throwSpatial: true }), { item: "anvil" });
    assert.equal(fallback.status, "completed");
    assert.match(fallback.summary, /placed_stations=0/);
  });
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
    ledger.flush();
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

test("container ledger shortens verified staleness window for smelting stations with non-empty input slot", () => {
  for (const tc of [
    {
      label: "furnace with raw_iron input expires after 10s",
      blockName: "furnace",
      slots: [windowSlot(0, "raw_iron", 3), windowSlot(1, "coal", 2)],
      freshAt: 11_000,
      staleAt: 11_001,
    },
    {
      label: "lit_blast_furnace with raw_iron input expires after 5s",
      blockName: "minecraft:lit_blast_furnace",
      slots: [windowSlot(0, "raw_iron", 3)],
      freshAt: 6_000,
      staleAt: 6_001,
    },
    {
      label: "smoker with porkchop input expires after 5s",
      blockName: "smoker",
      slots: [windowSlot(0, "porkchop", 2)],
      freshAt: 6_000,
      staleAt: 6_001,
    },
    {
      label: "furnace with empty input slot keeps full 300s verified window",
      blockName: "furnace",
      slots: [windowSlot(1, "coal", 4), windowSlot(2, "iron_ingot", 2)],
      freshAt: 300_999,
      staleAt: 301_001,
    },
    {
      label: "chest with slot 0 occupied keeps full 300s verified window",
      blockName: "chest",
      slots: [windowSlot(0, "raw_iron", 3)],
      freshAt: 300_999,
      staleAt: 301_001,
    },
  ] as const) {
    const ledger = createMinecraftContainerLedger({
      staleAfterMs: 300_000,
      worldIdentity: "world-a",
      worldGeneration: "gen-1",
    });
    ledger.record(
      makeContainerFact({
        blockName: tc.blockName,
        position: { x: 2, y: 64, z: 0 },
        observedAt: 1_000,
        slots: [...tc.slots],
      })
    );
    assert.equal(ledger.readAll(tc.freshAt)[0]?.stale, false, `${tc.label} fresh`);
    assert.equal(ledger.readAll(tc.staleAt)[0]?.stale, true, `${tc.label} stale`);
  }
});

test("findItem includes compass bearing and signed elevation delta for same-dimension containers", async () => {
  const fixture = {
    body: {
      captureSnapshot: () => ({
        captureId: "cap-bearing",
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
          observations: 2,
          truncated: false,
          domains: ["self", "inventory"],
        },
        completeness: "complete" as const,
        observations: [
          {
            key: "self.position",
            subject: { kind: "self" as const },
            property: { namespace: "minecraft", name: "position" },
            status: "observed" as const,
            value: { type: "json" as const, schemaId: "minecraft.vec3.v1", value: { x: -2, y: 67, z: -3 } },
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
            value: { type: "number" as const, value: 36 },
            origin: "current_view" as const,
            observedAt: 15_000,
            method: "state",
            evidenceRef: "e1",
          },
        ],
      }),
      readContainerFacts: () => [
        makeContainerFact({
          blockName: "furnace",
          position: { x: 30, y: 18, z: -46 },
          fromPriorSession: true,
          stale: true,
          slots: [windowSlot(0, "raw_iron", 7)],
        }),
        makeContainerFact({
          blockName: "chest",
          position: { x: 6, y: 67, z: -3 },
          slots: [windowSlot(0, "raw_iron", 2)],
        }),
        makeContainerFact({
          blockName: "chest",
          dimension: "nether",
          position: { x: 0, y: 64, z: 0 },
          slots: [windowSlot(0, "raw_iron", 4)],
        }),
      ],
      readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
        facts: positions.map((pos) => ({
          status: "observed" as const,
          block: pos.y === 18 ? "furnace" : "chest",
        })),
      }),
      readEnvironmentIdentity: () => ({
        adapterId: "minecraft-mineflayer",
        worldIdentity: "world-a",
        dimension: "overworld",
        onlineState: "online" as const,
        environmentRevision: "rev-1",
      }),
    },
    spatial: {
      createScope: (dim: string) => ({ dim }),
      searchAnchors: async () => ({
        anchors: [
          {
            category: "container",
            label: "barrel",
            coordinates: [-2, 72, 7],
            observedAt: 14_000,
            stale: false,
          },
        ],
        truncated: false,
      }),
    },
    clock: () => 15_000,
  };

  for (const [label, query, expected, forbidden] of [
    [
      "specific item includes bearing and negative elevation",
      "raw_iron",
      [
        "chest@(6,67,-3) 8.5m E x2 [w0]",
        "furnace@(30,18,-46) 72.2m NE -49y x7 [w0] (prior_session)",
        "chest@(0,64,0) [nether] x4 [w0]",
        "unopened_containers=1 [barrel@(-2,72,7) 11.9m S +5y]",
      ],
      [],
    ],
    [
      "wildcard query also includes bearing and elevation",
      "*",
      [
        "chest@(6,67,-3) 8.5m E [raw_iron x2]",
        "furnace@(30,18,-46) 72.2m NE -49y [raw_iron x7] (prior_session)",
      ],
      [],
    ],
  ] as const) {
    const result = await findItem(fixture as never, { item: query });
    for (const piece of expected) {
      assert.ok(result.summary.includes(piece), `${label}: missing "${piece}" in ${result.summary}`);
    }
    for (const piece of forbidden) {
      assert.ok(!result.summary.includes(piece), `${label}: unexpected "${piece}" in ${result.summary}`);
    }
  }
});

test("querySpatial appends factual container ledger previews while keeping unopened and broken containers clean", async () => {
  const containerFacts = [
    makeContainerFact({
      blockName: "furnace",
      position: { x: 30, y: 18, z: -46 },
      fromPriorSession: true,
      stale: true,
      slots: [windowSlot(0, "raw_iron", 7)],
    }),
    makeContainerFact({
      blockName: "chest",
      position: { x: 25, y: 18, z: -46 },
      slots: [
        windowSlot(0, "cobblestone", 64),
        windowSlot(1, "coal", 12),
        windowSlot(2, "torch", 8),
        windowSlot(3, "stick", 4),
      ],
    }),
    makeContainerFact({
      blockName: "barrel",
      position: { x: 24, y: 18, z: -46 },
      confirmedEmpty: true,
      slots: [],
    }),
    makeContainerFact({
      blockName: "chest",
      position: { x: 26, y: 18, z: -46 },
      stale: true,
      slots: [windowSlot(0, "iron_ingot", 3)],
    }),
    makeContainerFact({
      blockName: "chest",
      position: { x: 27, y: 18, z: -46 },
      slots: [windowSlot(0, "diamond", 2)],
    }),
  ];
  const blockAt = new Map<string, string>([
    ["30,18,-46", "furnace"],
    ["25,18,-46", "chest"],
    ["24,18,-46", "barrel"],
    ["26,18,-46", "chest"],
    // Broken container must not project stale ledger contents.
    ["27,18,-46", "air"],
  ]);
  const fixture = {
    body: {
      captureSnapshot: () => ({
        captureId: "cap-spatial-container",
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
          observations: 1,
          truncated: false,
          domains: ["self"],
        },
        completeness: "complete" as const,
        observations: [
          {
            key: "self.position",
            subject: { kind: "self" as const },
            property: { namespace: "minecraft", name: "position" },
            status: "observed" as const,
            value: { type: "json" as const, schemaId: "minecraft.vec3.v1", value: { x: 22, y: 18, z: -46 } },
            origin: "current_view" as const,
            observedAt: 15_000,
            method: "state",
            evidenceRef: "e0",
          },
        ],
      }),
      readContainerFacts: () => containerFacts,
      readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
        facts: positions.map((pos) => ({
          status: "observed" as const,
          block: blockAt.get(`${pos.x},${pos.y},${pos.z}`) ?? "chest",
        })),
      }),
      readEnvironmentIdentity: () => ({
        adapterId: "minecraft-mineflayer",
        worldIdentity: "world-a",
        dimension: "overworld",
        onlineState: "online" as const,
        environmentRevision: "rev-1",
      }),
    },
    spatial: {
      createScope: (dim: string) => ({ dim }),
      searchAnchors: async () => ({
        anchors: [
          { category: "container", label: "furnace", coordinates: [30, 18, -46], observedAt: 1_000, stale: true, origin: "self_placed" },
          { category: "container", label: "chest", coordinates: [25, 18, -46], observedAt: 14_000, stale: false },
          { category: "container", label: "barrel", coordinates: [24, 18, -46], observedAt: 14_000, stale: false },
          { category: "container", label: "chest", coordinates: [26, 18, -46], observedAt: 2_000, stale: true },
          { category: "container", label: "chest", coordinates: [27, 18, -46], observedAt: 14_000, stale: false },
          { category: "container", label: "barrel", coordinates: [28, 18, -46], observedAt: 14_000, stale: false },
        ],
        truncated: false,
      }),
    },
    clock: () => 15_000,
  };

  const result = await querySpatial(fixture as never, { category: "container" });
  assert.equal(result.status, "completed");
  for (const [label, expected] of [
    ["prior-session furnace preview", "furnace@(30,18,-46) 8.5m E [self-placed] [remembered: raw_iron x7 (prior_session)] (stale)"],
    ["verified chest bounded top-3 preview", "chest@(25,18,-46) 3.6m E [stored: cobblestone x64, coal x12, torch x8, +1]"],
    ["verified confirmed-empty barrel", "barrel@(24,18,-46) 2.6m E [stored: empty]"],
    ["stale same-session chest preview", "chest@(26,18,-46) 4.6m E [remembered: iron_ingot x3 (stale)] (stale)"],
    ["unopened barrel has no fabricated preview", "barrel@(28,18,-46) 6.5m E"],
  ] as const) {
    assert.ok(result.summary.includes(expected), `${label}: missing "${expected}" in ${result.summary}`);
  }
  assert.ok(!result.summary.includes("diamond"), `broken container must not show diamond: ${result.summary}`);
});
