/**
 * Plain unenchanted durable-tool resolution, depletion rollover, and factual
 * lower-durability reporting for `block.excavate`, `block.gather`, and
 * `edit-assist`.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createMinecraftCapabilities } from "../src/capabilities/index.ts";
import {
  formatLowerDurabilityPlainToolsFact,
  resolvePlainDurableToolSlots,
} from "../src/capabilities/observe.ts";
import type { MinecraftObservation, MinecraftObservationSnapshot } from "../src/perception/snapshot.ts";
import {
  CAPABILITY_EPOCH,
  CAPABILITY_NOW,
  CAPABILITY_OWNER,
  CAPABILITY_WORLD,
  createCapabilityBody,
} from "./fixtures/capability-body.ts";

interface DurableSlotSpec {
  slot: number;
  name: string;
  count: number;
  durabilityUsed?: number;
  maxDurability?: number;
  enchanted?: number;
  customName?: string;
  potion?: string;
}

function makeInventorySnapshot(
  slots: readonly DurableSlotSpec[],
  options: { readonly readable?: boolean } = {}
): MinecraftObservationSnapshot {
  const observations: MinecraftObservation[] = [];
  if (options.readable !== false) {
    observations.push({
      key: "inventory.empty_slots",
      subject: { kind: "self" },
      status: "observed",
      value: { type: "number", value: Math.max(0, 36 - slots.length) },
      observedAt: CAPABILITY_NOW,
    });
  }
  for (const s of slots) {
    observations.push({
      key: `inventory.slot.${s.slot}`,
      subject: { kind: "self" },
      status: "observed",
      value: {
        type: "json",
        schemaId: "minecraft.inventory_slot.v1",
        value: {
          name: s.name,
          count: s.count,
          ...(s.durabilityUsed === undefined ? {} : { durabilityUsed: s.durabilityUsed }),
          ...(s.maxDurability === undefined ? {} : { maxDurability: s.maxDurability }),
          ...(s.enchanted === undefined ? {} : { enchanted: s.enchanted }),
          ...(s.customName === undefined ? {} : { customName: s.customName }),
          ...(s.potion === undefined ? {} : { potion: s.potion }),
        },
      },
      observedAt: CAPABILITY_NOW,
    });
  }
  return {
    captureId: "cap-plain-tools",
    capturedAt: CAPABILITY_NOW,
    scope: {
      worldIdentity: CAPABILITY_WORLD,
      worldGeneration: "gen-1",
      dimension: "overworld",
      characterId: "Curio",
      sourceEpoch: CAPABILITY_EPOCH,
      ownerId: CAPABILITY_OWNER,
    },
    observations,
  };
}

function createDurableCapabilityBody(options: {
  readonly position: { x: number; y: number; z: number };
  readonly initialSlots: readonly DurableSlotSpec[];
  readonly blockAt: (x: number, y: number, z: number) => string | null;
}) {
  const slotMap = new Map<number, DurableSlotSpec>(
    options.initialSlots.map((slot) => [slot.slot, { ...slot }])
  );
  const mineCalls: Array<{ readonly item: string | null; readonly slot: number | null }> = [];
  const base = createCapabilityBody({
    position: options.position,
    blockAt: options.blockAt,
    slots: options.initialSlots.map(({ slot, name, count }) => ({ slot, name, count })),
  });
  let heldSlot: number | null = options.initialSlots[0]?.slot ?? null;

  const withDurableSlots = (snap: MinecraftObservationSnapshot): MinecraftObservationSnapshot => {
    const filtered = snap.observations.filter(
      (obs) => !/^inventory\.slot\.\d+$/.test(obs.key) && obs.key !== "self.held_item"
    );
    const heldSpec = heldSlot === null ? null : (slotMap.get(heldSlot) ?? null);
    filtered.push({
      key: "self.held_item",
      subject: { kind: "self" },
      status: "observed",
      value: {
        type: "json",
        schemaId: "minecraft.inventory_slot.v1",
        value:
          heldSpec === null
            ? null
            : {
                name: heldSpec.name,
                count: heldSpec.count,
                slot: heldSpec.slot,
                ...(heldSpec.durabilityUsed === undefined ? {} : { durabilityUsed: heldSpec.durabilityUsed }),
                ...(heldSpec.maxDurability === undefined ? {} : { maxDurability: heldSpec.maxDurability }),
                ...(heldSpec.enchanted === undefined ? {} : { enchanted: heldSpec.enchanted }),
                ...(heldSpec.customName === undefined ? {} : { customName: heldSpec.customName }),
              },
      },
      observedAt: snap.capturedAt,
    });
    for (const s of slotMap.values()) {
      filtered.push({
        key: `inventory.slot.${s.slot}`,
        subject: { kind: "self" },
        status: "observed",
        value: {
          type: "json",
          schemaId: "minecraft.inventory_slot.v1",
          value: {
            name: s.name,
            count: s.count,
            ...(s.durabilityUsed === undefined ? {} : { durabilityUsed: s.durabilityUsed }),
            ...(s.maxDurability === undefined ? {} : { maxDurability: s.maxDurability }),
            ...(s.enchanted === undefined ? {} : { enchanted: s.enchanted }),
            ...(s.customName === undefined ? {} : { customName: s.customName }),
          },
        },
        observedAt: snap.capturedAt,
      });
    }
    return { ...snap, observations: filtered };
  };

  return {
    mineCalls,
    slotMap,
    body: {
      ...base,
      captureSnapshot(request?: Parameters<typeof base.captureSnapshot>[0]) {
        return withDurableSlots(base.captureSnapshot(request));
      },
      actions: {
        ...base.actions,
        async mineCell(request: Parameters<typeof base.actions.mineCell>[0]) {
          const requestedItem = request.tool?.item ?? null;
          const requestedSlot = request.tool?.inventorySlot ?? null;
          mineCalls.push({ item: requestedItem, slot: requestedSlot });
          if (requestedItem !== null && requestedItem !== "empty") {
            if (requestedSlot === null) {
              const matching = [...slotMap.values()].filter((s) => s.name === requestedItem);
              if (matching.length === 0) {
                return {
                  actionId: `mine-missing-${mineCalls.length}`,
                  status: "rejected" as const,
                  stopReason: "missing_item",
                  summary: `the inventory does not contain ${requestedItem}`,
                  startedAt: CAPABILITY_NOW,
                  finishedAt: CAPABILITY_NOW,
                  observedOutcome: "not_observed" as const,
                  effectsKnown: true,
                  sdkOutcome: "not_invoked" as const,
                };
              }
              if (matching.length > 1) {
                return {
                  actionId: `mine-ambiguous-${mineCalls.length}`,
                  status: "rejected" as const,
                  stopReason: "inventory_slot_required",
                  summary: `switching to ${requestedItem} requires an explicit inventorySlot`,
                  startedAt: CAPABILITY_NOW,
                  finishedAt: CAPABILITY_NOW,
                  observedOutcome: "not_observed" as const,
                  effectsKnown: true,
                  sdkOutcome: "not_invoked" as const,
                };
              }
              heldSlot = matching[0]!.slot;
            } else {
              const found = slotMap.get(requestedSlot);
              if (found === undefined || found.name !== requestedItem) {
                return {
                  actionId: `mine-mismatch-${mineCalls.length}`,
                  status: "rejected" as const,
                  stopReason: "missing_item",
                  summary: `slot ${requestedSlot} does not hold ${requestedItem}`,
                  startedAt: CAPABILITY_NOW,
                  finishedAt: CAPABILITY_NOW,
                  observedOutcome: "not_observed" as const,
                  effectsKnown: true,
                  sdkOutcome: "not_invoked" as const,
                };
              }
              heldSlot = requestedSlot;
            }
          }
          const receipt = await base.actions.mineCell({
            position: request.position,
            ...(request.expectedBlock === undefined ? {} : { expectedBlock: request.expectedBlock }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          });
          if (receipt.status === "completed" && heldSlot !== null) {
            const used = slotMap.get(heldSlot);
            if (used !== undefined && used.maxDurability !== undefined && used.durabilityUsed !== undefined) {
              used.durabilityUsed += 1;
              if (used.durabilityUsed >= used.maxDurability) {
                slotMap.delete(heldSlot);
                heldSlot = null;
              }
            }
          }
          return receipt;
        },
      },
    },
  };
}

test("resolvePlainDurableToolSlots orders lowest durability first and fails closed on non-plain stacks", async (t) => {
  const cases = [
    {
      name: "orders lowest remaining durability first across main inventory and hotbar",
      slots: [
        { slot: 13, name: "stone_pickaxe", count: 1, durabilityUsed: 82, maxDurability: 131 },
        { slot: 31, name: "stone_pickaxe", count: 1, durabilityUsed: 118, maxDurability: 131 },
        { slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 129, maxDurability: 131 },
      ],
      expectedSlots: [27, 31, 13],
    },
    {
      name: "breaks equal-durability ties by preferring hotbar then lowest slot",
      slots: [
        { slot: 12, name: "stone_pickaxe", count: 1, durabilityUsed: 121, maxDurability: 131 },
        { slot: 38, name: "stone_pickaxe", count: 1, durabilityUsed: 121, maxDurability: 131 },
        { slot: 36, name: "stone_pickaxe", count: 1, durabilityUsed: 121, maxDurability: 131 },
      ],
      expectedSlots: [36, 38, 12],
    },
    {
      name: "ignores armor and off-hand slots",
      slots: [
        { slot: 45, name: "stone_pickaxe", count: 1, durabilityUsed: 130, maxDurability: 131 },
        { slot: 36, name: "stone_pickaxe", count: 1, durabilityUsed: 100, maxDurability: 131 },
      ],
      expectedSlots: [36],
    },
    {
      name: "fails closed (null) if any matching stack is enchanted",
      slots: [
        { slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 129, maxDurability: 131 },
        { slot: 36, name: "stone_pickaxe", count: 1, durabilityUsed: 10, maxDurability: 131, enchanted: 1 },
      ],
      expectedSlots: null,
    },
    {
      name: "fails closed (null) if any matching stack has a customName",
      slots: [
        { slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 129, maxDurability: 131 },
        { slot: 36, name: "stone_pickaxe", count: 1, durabilityUsed: 10, maxDurability: 131, customName: "Lucky" },
      ],
      expectedSlots: null,
    },
    {
      name: "fails closed (null) if any matching stack lacks durability metadata",
      slots: [
        { slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 129, maxDurability: 131 },
        { slot: 36, name: "stone_pickaxe", count: 1 },
      ],
      expectedSlots: null,
    },
  ] as const;

  for (const row of cases) {
    await t.test(row.name, () => {
      const snap = makeInventorySnapshot(row.slots);
      const resolved = resolvePlainDurableToolSlots(snap, "stone_pickaxe");
      if (row.expectedSlots === null) {
        assert.equal(resolved, null);
      } else {
        assert.ok(resolved !== null);
        assert.deepEqual(
          resolved.map((c) => c.slot),
          row.expectedSlots
        );
      }
    });
  }

  await t.test("returns null when inventory is unreadable", () => {
    const snap = makeInventorySnapshot(
      [{ slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 129, maxDurability: 131 }],
      { readable: false }
    );
    assert.equal(resolvePlainDurableToolSlots(snap, "stone_pickaxe"), null);
  });

  await t.test("formatLowerDurabilityPlainToolsFact reports lower plain copies only when pinned slot is fresher", () => {
    const snap = makeInventorySnapshot([
      { slot: 13, name: "stone_pickaxe", count: 1, durabilityUsed: 82, maxDurability: 131 },
      { slot: 31, name: "stone_pickaxe", count: 1, durabilityUsed: 118, maxDurability: 131 },
      { slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 129, maxDurability: 131 },
    ]);
    const note = formatLowerDurabilityPlainToolsFact(snap, "stone_pickaxe", 13);
    assert.ok(note !== null && note.includes("s27 2/131") && note.includes("s31 13/131"), String(note));
    assert.equal(formatLowerDurabilityPlainToolsFact(snap, "stone_pickaxe", 27), null);
  });
});

test("block.excavate consumes lowest-durability plain tools with rollover, honors pinned slots, and never upgrades tier", async (t) => {
  const makeTunnelBlockAt = () => {
    const dug = new Set<string>();
    return (x: number, y: number, z: number): string | null => {
      if (y <= 63) return "netherrack";
      if (x === 0 && z === 0 && (y === 64 || y === 65)) return "air";
      if (dug.has(`${x},${y},${z}`)) return "air";
      return "netherrack";
    };
  };

  await t.test("unpinned plain stone_pickaxe burns s27 (2/131) to breakage then rolls over to s36 (49/131)", async () => {
    const harness = createDurableCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      blockAt: makeTunnelBlockAt(),
      initialSlots: [
        { slot: 36, name: "stone_pickaxe", count: 1, durabilityUsed: 82, maxDurability: 131 },
        { slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 129, maxDurability: 131 },
      ],
    });
    const caps = createMinecraftCapabilities({ body: harness.body, now: () => CAPABILITY_NOW });
    const result = await caps.excavate({
      mode: "tunnel",
      direction: "E",
      length: 2,
      tool: { item: "stone_pickaxe" },
      authorization: { edit: true, maxActions: 16 },
    });

    assert.equal(result.status, "completed", result.summary);
    assert.equal(result.stepsCompleted, 2, result.summary);
    assert.deepEqual(
      harness.mineCalls.map((c) => c.slot),
      [27, 27, 36, 36],
      JSON.stringify(harness.mineCalls)
    );
    assert.equal(harness.slotMap.has(27), false, "s27 must be consumed to breakage");
    assert.match(result.summary, /rolled over depleted stone_pickaxe -> s36 \(49\/131\)/);
  });

  await t.test("pinned inventorySlot 36 is strictly honored while emitting factual lower-durability note", async () => {
    const harness = createDurableCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      blockAt: makeTunnelBlockAt(),
      initialSlots: [
        { slot: 36, name: "stone_pickaxe", count: 1, durabilityUsed: 82, maxDurability: 131 },
        { slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 129, maxDurability: 131 },
      ],
    });
    const caps = createMinecraftCapabilities({ body: harness.body, now: () => CAPABILITY_NOW });
    const result = await caps.excavate({
      mode: "tunnel",
      direction: "E",
      length: 1,
      tool: { item: "stone_pickaxe", inventorySlot: 36 },
      authorization: { edit: true, maxActions: 10 },
    });

    assert.equal(result.status, "completed", result.summary);
    assert.deepEqual(
      harness.mineCalls.map((c) => c.slot),
      [36, 36],
      "must strictly honor caller-pinned slot 36 without auto-switching"
    );
    assert.match(result.summary, /lower-durability plain stone_pickaxe carried \(s27 2\/131\)/);
  });

  await t.test("enchanted copy present fails closed with inventory_slot_required and 0 blocks mined", async () => {
    const harness = createDurableCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      blockAt: makeTunnelBlockAt(),
      initialSlots: [
        { slot: 36, name: "stone_pickaxe", count: 1, durabilityUsed: 10, maxDurability: 131, enchanted: 1 },
        { slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 129, maxDurability: 131 },
      ],
    });
    const caps = createMinecraftCapabilities({ body: harness.body, now: () => CAPABILITY_NOW });
    const result = await caps.excavate({
      mode: "tunnel",
      direction: "E",
      length: 1,
      tool: { item: "stone_pickaxe" },
      authorization: { edit: true, maxActions: 10 },
    });

    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "inventory_slot_required", result.summary);
    assert.equal(result.cells.length, 0);
  });

  await t.test("negative autonomy: never upgrades from depleted stone_pickaxe to carried iron_pickaxe", async () => {
    const harness = createDurableCapabilityBody({
      position: { x: 0.5, y: 64, z: 0.5 },
      blockAt: makeTunnelBlockAt(),
      initialSlots: [
        { slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 129, maxDurability: 131 },
        { slot: 38, name: "iron_pickaxe", count: 1, durabilityUsed: 0, maxDurability: 250 },
      ],
    });
    const caps = createMinecraftCapabilities({ body: harness.body, now: () => CAPABILITY_NOW });
    const result = await caps.excavate({
      mode: "tunnel",
      direction: "E",
      length: 2,
      tool: { item: "stone_pickaxe" },
      authorization: { edit: true, maxActions: 16 },
    });

    assert.equal(result.status, "rejected", result.summary);
    assert.equal(result.stopReason, "missing_item", result.summary);
    assert.ok(
      harness.mineCalls.every((c) => c.item === "stone_pickaxe" && c.slot !== 38),
      `must never switch to iron_pickaxe: ${JSON.stringify(harness.mineCalls)}`
    );
    assert.equal(harness.slotMap.get(38)?.durabilityUsed, 0);
  });
});

test("block.gather consumes lowest-durability plain tool and rolls over on breakage", async () => {
  const harness = createDurableCapabilityBody({
    position: { x: 0.5, y: 64, z: 0.5 },
    blockAt: (x, y, z) => {
      if (y <= 63) return "stone";
      if (y === 64 && z === 0 && (x === 1 || x === 2)) return "netherrack";
      return "air";
    },
    initialSlots: [
      { slot: 36, name: "stone_pickaxe", count: 1, durabilityUsed: 91, maxDurability: 131 },
      { slot: 27, name: "stone_pickaxe", count: 1, durabilityUsed: 130, maxDurability: 131 },
    ],
  });
  const caps = createMinecraftCapabilities({ body: harness.body, now: () => CAPABILITY_NOW });
  const result = await caps.gather({
    block: "netherrack",
    count: 2,
    collectDrops: false,
    tool: { item: "stone_pickaxe" },
    authorization: { edit: true, maxActions: 16 },
  });

  assert.equal(result.status, "completed", result.summary);
  assert.equal(result.minedCount, 2, result.summary);
  assert.deepEqual(
    harness.mineCalls.map((c) => c.slot),
    [27, 36],
    JSON.stringify(harness.mineCalls)
  );
  assert.equal(harness.slotMap.has(27), false, "s27 must be consumed to breakage");
  assert.match(result.summary, /rolled over depleted stone_pickaxe -> s36 \(40\/131\)/);
});
