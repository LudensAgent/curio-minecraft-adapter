import assert from "node:assert/strict";
import test from "node:test";

import { findItem } from "../src/capabilities/facts.ts";
import type { MinecraftContainerFact } from "../src/inventory/types.ts";
import { observedItemOf } from "../src/inventory/window.ts";
import {
  captureMinecraftSnapshot,
  potionEffectOf,
  type MinecraftObservation,
} from "../src/perception/snapshot.ts";

const NOW = 1_700_000_000_000;
const SERVER = "127.0.0.1:25565";
const REVISION = `minecraft-env:1:ready:overworld:${SERVER}`;

function byKey(observations: readonly MinecraftObservation[]): Map<string, MinecraftObservation> {
  return new Map(observations.map((observation) => [observation.key, observation]));
}

function nbtItem(name: string, count: number, potion: string | null, slot?: number) {
  return {
    name,
    count,
    ...(slot === undefined ? {} : { slot }),
    nbt:
      potion === null
        ? null
        : {
            type: "compound",
            value: { Potion: { type: "string", value: `minecraft:${potion}` } },
          },
    maxDurability: null,
    durabilityUsed: null,
  };
}

test("potionEffectOf normalizes prismarine-nbt and simplified NBT shapes", () => {
  const cases = [
    ["prismarine-nbt compound", { nbt: { type: "compound", value: { Potion: { type: "string", value: "minecraft:water_breathing" } } } }, "water_breathing"],
    ["nested value object", { nbt: { value: { Potion: { value: "minecraft:long_invisibility" } } } }, "long_invisibility"],
    ["nested string", { nbt: { value: { Potion: "minecraft:night_vision" } } }, "night_vision"],
    ["flat string", { nbt: { Potion: "minecraft:swiftness" } }, "swiftness"],
    ["missing nbt", { name: "potion" }, null],
    ["null nbt", { nbt: null }, null],
    ["non-string potion", { nbt: { value: { Potion: 5 } } }, null],
    ["blank after prefix", { nbt: { value: { Potion: { value: "minecraft:  " } } } }, null],
    ["non-object item", "potion", null],
  ] as const;
  for (const [label, item, expected] of cases) {
    assert.equal(potionEffectOf(item), expected, label);
  }
});

test("snapshot surfaces potion effects on held, off-hand, slot, and summary facts", () => {
  const slots: Array<unknown> = Array.from({ length: 46 }, () => null);
  slots[9] = nbtItem("potion", 1, "water_breathing", 9);
  slots[10] = nbtItem("potion", 1, "night_vision", 10);
  slots[45] = nbtItem("splash_potion", 1, "swiftness", 45);
  const snapshot = captureMinecraftSnapshot({
    bot: {
      health: 20,
      inventory: { slots },
      heldItem: nbtItem("potion", 1, "long_water_breathing", 9),
    },
    capturedAt: NOW,
    captureId: "potion-metadata",
    snapshotSeq: 1,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: REVISION,
    worldIdentity: SERVER,
    onlineState: "online",
    dimension: "overworld",
    observedGameVersion: "1.20.1",
    configuredGameVersion: "1.20.1",
    selfEntityId: null,
  });
  const facts = byKey(snapshot.observations);

  assert.deepEqual(facts.get("self.held_item")?.value, {
    type: "json",
    schemaId: "minecraft.inventory_slot.v1",
    value: { name: "potion", count: 1, slot: 9, potion: "long_water_breathing" },
  });
  assert.deepEqual(facts.get("self.held_item_summary")?.value, {
    type: "string",
    value:
      "potion x1 (long_water_breathing) [s9, in inventory]; off-hand: splash_potion x1 (swiftness)",
  });

  const slotNine = facts.get("inventory.slot.9")?.value;
  assert.ok(slotNine?.type === "json");
  assert.deepEqual(slotNine.value, {
    name: "potion",
    count: 1,
    potion: "water_breathing",
  });

  const summary = facts.get("inventory.summary")?.value;
  assert.ok(summary?.type === "string");
  assert.ok(summary.value.includes("potion x1 (water_breathing) [s9]"), summary.value);
  assert.ok(summary.value.includes("potion x1 (night_vision) [s10]"), summary.value);
  assert.ok(summary.value.includes("splash_potion x1 (swiftness) [s45 off-hand]"), summary.value);
});

test("observedItemOf carries the normalized potion effect only when present", () => {
  const potion = observedItemOf(nbtItem("potion", 1, "water_breathing"));
  assert.equal(potion?.potion, "water_breathing");

  const plain = observedItemOf({ name: "stone", count: 1 });
  assert.ok(plain !== null);
  assert.equal(Object.hasOwn(plain, "potion"), false);
});

function windowSlot(slot: number, name: string, count: number, potion?: string) {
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
      ...(potion === undefined ? {} : { potion }),
      enchants: null,
      slot,
    },
  };
}

function inventorySlot(name: string, count: number, potion?: string) {
  return {
    key: `inventory.slot.${name}`,
    subject: { kind: "self" as const },
    property: { namespace: "minecraft", name: "inventory.slot" },
    status: "observed" as const,
    value: {
      type: "json" as const,
      schemaId: "minecraft.inventory_slot.v1",
      value: { name, count, ...(potion === undefined ? {} : { potion }) },
    },
    origin: "current_view" as const,
    observedAt: NOW,
    method: "state",
    evidenceRef: name,
  };
}

test("find_item labels potion effects in backpack and container summaries", async () => {
  const observedSlots = [
    { ...inventorySlot("potion", 2, "water_breathing"), key: "inventory.slot.9" },
    { ...inventorySlot("potion", 1, "night_vision"), key: "inventory.slot.10" },
  ];
  const containerFacts: MinecraftContainerFact[] = [
    {
      worldIdentity: "world-a",
      worldGeneration: "gen-1",
      dimension: "overworld",
      sourceEpoch: 1,
      blockName: "chest",
      observedAt: NOW,
      stale: false,
      fromPriorSession: false,
      confirmedEmpty: false,
      position: { x: 5, y: 64, z: 0 },
      slots: [
        windowSlot(0, "potion", 1, "water_breathing"),
        windowSlot(1, "potion", 1, "night_vision"),
        windowSlot(2, "stone", 2),
      ],
    },
  ];
  const deps = {
    body: {
      captureSnapshot: () => ({
        captureId: "cap-1",
        snapshotSeq: 1,
        capturedAt: NOW,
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
          observations: observedSlots.length + 2,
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
            observedAt: NOW,
            method: "state",
            evidenceRef: "e0",
          },
          {
            key: "inventory.empty_slots",
            subject: { kind: "self" as const },
            property: { namespace: "minecraft", name: "inventory.empty_slots" },
            status: "observed" as const,
            value: { type: "number" as const, value: 44 },
            origin: "current_view" as const,
            observedAt: NOW,
            method: "state",
            evidenceRef: "e1",
          },
          ...observedSlots,
        ],
      }),
      readContainerFacts: () => containerFacts,
      readBlocks: (positions: readonly { x: number; y: number; z: number }[]) => ({
        facts: positions.map(() => ({ status: "observed" as const, block: "chest" })),
      }),
      readEnvironmentIdentity: () => ({
        adapterId: "minecraft-mineflayer",
        worldIdentity: "world-a",
        dimension: "overworld",
        onlineState: "online",
        environmentRevision: "rev-1",
      }),
    },
    clock: () => NOW,
  };

  const result = await findItem(deps as never, { item: "potion" });
  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.backpackCount, 3);
  assert.ok(
    result.summary.includes("backpack=3 [potion(water_breathing) x2, potion(night_vision) x1]"),
    result.summary
  );
  assert.ok(
    result.summary.includes("(potion(night_vision) x1, potion(water_breathing) x1)"),
    result.summary
  );
  assert.ok(result.summary.includes("[w0,w1]"), result.summary);
  assert.deepEqual(
    result.containers[0]?.items,
    [{ item: "potion", count: 2, slots: [0, 1] }]
  );
});
