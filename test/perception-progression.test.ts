import assert from "node:assert/strict";
import test from "node:test";

import {
  MinecraftProgressionTracker,
  parseSelfAdvancementMessage,
} from "../src/perception/progression.ts";
import type { MinecraftObservationSnapshot } from "../src/perception/snapshot.ts";

function fakeSnapshot(input: {
  capturedAt: number;
  dimension?: string;
  items?: readonly string[];
  held?: string | null;
}): MinecraftObservationSnapshot {
  const observations = [
    ...(input.items ?? []).map((name, index) => ({
      key: `self:inventory.slot.${36 + index}`,
      subject: { kind: "self" as const },
      property: { namespace: "minecraft" as const, name: `inventory.slot.${36 + index}` },
      status: "observed" as const,
      value: {
        type: "json" as const,
        schemaId: "minecraft.inventory_slot.v1",
        value: { slot: 36 + index, name, count: 1 },
      },
      origin: "local_sensor" as const,
      observedAt: input.capturedAt,
      method: "inventory",
      evidenceRef: `self:inventory.slot.${36 + index}`,
    })),
    ...(input.held !== undefined && input.held !== null
      ? [
          {
            key: "self:self.held_item",
            subject: { kind: "self" as const },
            property: { namespace: "minecraft" as const, name: "self.held_item" },
            status: "observed" as const,
            value: {
              type: "json" as const,
              schemaId: "minecraft.item_stack.v1",
              value: { name: input.held, count: 1 },
            },
            origin: "local_sensor" as const,
            observedAt: input.capturedAt,
            method: "heldItem",
            evidenceRef: "self:self.held_item",
          },
        ]
      : []),
  ];
  return {
    captureId: `cap-${input.capturedAt}`,
    snapshotSeq: 1,
    capturedAt: input.capturedAt,
    sourceId: "minecraft-mineflayer",
    sourceEpoch: 1,
    environmentRevision: "rev-1",
    worldIdentity: "w1",
    dimension: input.dimension ?? "overworld",
    onlineState: "online",
    scope: {
      radius: 16,
      maxEntities: 24,
      maxInventorySlots: 46,
      observations: observations.length,
      truncated: false,
      domains: ["self", "inventory"],
    },
    completeness: "complete",
    observations,
  };
}

test("parseSelfAdvancementMessage accepts own advancements and ignores others", () => {
  assert.equal(
    parseSelfAdvancementMessage(
      "CurioFresh has made the advancement [Getting an Upgrade]",
      "CurioFresh"
    ),
    "Getting an Upgrade"
  );
  assert.equal(
    parseSelfAdvancementMessage(
      "CurioFresh has completed the challenge [Cover Me in Debris]",
      "curiofresh"
    ),
    "Cover Me in Debris"
  );
  assert.equal(
    parseSelfAdvancementMessage(
      "OtherPlayer has made the advancement [Diamonds!]",
      "CurioFresh"
    ),
    null
  );
  assert.equal(
    parseSelfAdvancementMessage("Hello world", "CurioFresh"),
    null
  );
});

test("MinecraftProgressionTracker reports unknown before first observation, then tracks observed items, dimensions, and advancements", () => {
  const tracker = new MinecraftProgressionTracker();
  const initial = tracker.readSummary(1_000);
  assert.equal(initial.status, "unknown");
  assert.equal(initial.reached, 0);

  tracker.observeSnapshot(
    fakeSnapshot({
      capturedAt: 2_000,
      items: ["oak_log", "crafting_table", "cobblestone", "stone_pickaxe"],
    })
  );
  let summary = tracker.readSummary(2_000);
  assert.equal(summary.status, "available");
  assert.equal(summary.reached, 4);
  const starter = summary.tracks.find((t) => t.id === "starter");
  assert.ok(starter !== undefined);
  assert.equal(starter.reached, 4);
  assert.ok(starter.nextUnreached?.includes("furnace"));

  const unlocked = tracker.observeSystemMessage(
    "Curio has made the advancement [Diamonds!]",
    "Curio",
    3_000
  );
  assert.equal(unlocked, "Diamonds!");
  tracker.observeDimension("the_nether", 4_000);

  summary = tracker.readSummary(4_000);
  assert.equal(summary.reached, 6);
  const diamond = summary.tracks.find((t) => t.id === "diamond");
  const nether = summary.tracks.find((t) => t.id === "nether_end");
  assert.equal(diamond?.reached, 1);
  assert.equal(nether?.reached, 1);
  assert.ok(summary.recentUnlocks?.includes("Diamonds!"));
});
