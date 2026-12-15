/**
 * Read-only views over B04 snapshots and B10 bounded block reads.
 *
 * Every helper keeps unknown distinct from false/zero/empty. No helper
 * resolves a remembered fact, scans the world, or promotes `local_sensor`
 * evidence to `current_view`.
 */

import type { MinecraftObservation, MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type { MinecraftBlockReadFact, MinecraftEntityPathBarrier } from "../perception/blocks.ts";
import type { MinecraftCapabilityVec3, MinecraftPortalKind, MinecraftVehicleFact } from "./types.ts";
import { finiteVec3 } from "./common.ts";

export const AIR_BLOCKS: ReadonlySet<string> = new Set(["air", "cave_air", "void_air"]);

export const WATER_BLOCKS: ReadonlySet<string> = new Set([
  "water",
  "bubble_column",
  "kelp",
  "kelp_plant",
  "seagrass",
  "tall_seagrass",
]);

export const FLUID_BLOCKS: ReadonlySet<string> = new Set([
  ...WATER_BLOCKS,
  "lava",
  "flowing_water",
  "flowing_lava",
]);

/** Blocks a 0.6x1.8 body can occupy without a collision. */
export const BODY_PASSABLE: ReadonlySet<string> = new Set([
  ...AIR_BLOCKS,
  ...WATER_BLOCKS,
  "lava",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "dandelion",
  "poppy",
  "blue_orchid",
  "allium",
  "azure_bluet",
  "tulip",
  "oxeye_daisy",
  "cornflower",
  "lily_of_the_valley",
  "wither_rose",
  "snow",
  "torch",
  "wall_torch",
  "redstone_wire",
  "rail",
  "ladder",
  "vine",
  "cobweb",
  "lily_pad",
]);

/** Blocks that do not provide a standing surface. */
export const NON_SUPPORT_BLOCKS: ReadonlySet<string> = new Set([
  ...BODY_PASSABLE,
  "fire",
  "soul_fire",
]);

export const LAVA_BLOCKS: ReadonlySet<string> = new Set(["lava", "flowing_lava"]);

export const PORTAL_BLOCKS: ReadonlySet<string> = new Set([
  "nether_portal",
  "end_portal",
  "end_gateway",
]);

export function observationOf(
  snapshot: MinecraftObservationSnapshot,
  key: string
): MinecraftObservation | null {
  return snapshot.observations.find((observation) => observation.key === key) ?? null;
}

export function booleanValue(
  snapshot: MinecraftObservationSnapshot,
  key: string
): boolean | null {
  const observation = observationOf(snapshot, key);
  if (
    observation === null ||
    observation.status !== "observed" ||
    observation.value?.type !== "boolean"
  ) {
    return null;
  }
  return observation.value.value;
}

export function numberValue(
  snapshot: MinecraftObservationSnapshot,
  key: string
): number | null {
  const observation = observationOf(snapshot, key);
  if (
    observation === null ||
    observation.status !== "observed" ||
    observation.value?.type !== "number"
  ) {
    return null;
  }
  return observation.value.value;
}

export function stringValue(
  snapshot: MinecraftObservationSnapshot,
  key: string
): string | null {
  const observation = observationOf(snapshot, key);
  if (
    observation === null ||
    observation.status !== "observed" ||
    observation.value?.type !== "string"
  ) {
    return null;
  }
  return observation.value.value;
}

export function jsonValue(
  snapshot: MinecraftObservationSnapshot,
  key: string,
  schemaId?: string
): unknown | null {
  const observation = observationOf(snapshot, key);
  if (
    observation === null ||
    observation.status !== "observed" ||
    observation.value?.type !== "json"
  ) {
    return null;
  }
  if (schemaId !== undefined && observation.value.schemaId !== schemaId) return null;
  return observation.value.value;
}

export function feetOf(snapshot: MinecraftObservationSnapshot): MinecraftCapabilityVec3 | null {
  return finiteVec3(jsonValue(snapshot, "self.position", "minecraft.vec3.v1"));
}

export function onGroundOf(snapshot: MinecraftObservationSnapshot): boolean | null {
  return booleanValue(snapshot, "self.on_ground");
}

export function oxygenOf(snapshot: MinecraftObservationSnapshot): number | null {
  return numberValue(snapshot, "self.oxygen");
}

export function healthOf(snapshot: MinecraftObservationSnapshot): number | null {
  return numberValue(snapshot, "self.health");
}

export function velocityOf(
  snapshot: MinecraftObservationSnapshot
): MinecraftCapabilityVec3 | null {
  return finiteVec3(jsonValue(snapshot, "self.velocity", "minecraft.vec3.v1"));
}

export function supportBlockOf(snapshot: MinecraftObservationSnapshot): string | null {
  return stringValue(snapshot, "world.support_block");
}

export interface MinecraftVehicleView {
  readonly known: boolean;
  readonly riding: boolean | null;
  readonly vehicle: MinecraftVehicleFact | null;
}

export function vehicleOf(snapshot: MinecraftObservationSnapshot): MinecraftVehicleView {
  const observation = observationOf(snapshot, "self.vehicle");
  if (
    observation === null ||
    observation.status !== "observed" ||
    observation.value?.type !== "json" ||
    observation.value.schemaId !== "minecraft.entity_ref.v1"
  ) {
    return { known: false, riding: null, vehicle: null };
  }
  const raw = observation.value.value;
  if (raw === null) {
    return { known: true, riding: false, vehicle: null };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { known: false, riding: null, vehicle: null };
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.entityId !== "string") {
    return { known: false, riding: null, vehicle: null };
  }
  return {
    known: true,
    riding: true,
    vehicle: Object.freeze({
      entityId: record.entityId,
      name: typeof record.name === "string" ? record.name : null,
      type: typeof record.type === "string" ? record.type : null,
      position: finiteVec3(record.position),
      velocity: finiteVec3(record.velocity),
      observedAt: observation.observedAt,
    }),
  };
}

export interface MinecraftHeldItemView {
  readonly known: boolean;
  readonly item: { readonly name: string; readonly count: number } | null;
}

export function heldItemOf(snapshot: MinecraftObservationSnapshot): MinecraftHeldItemView {
  const observation = observationOf(snapshot, "self.held_item");
  if (
    observation === null ||
    observation.status !== "observed" ||
    observation.value?.type !== "json" ||
    observation.value.schemaId !== "minecraft.inventory_slot.v1"
  ) {
    return { known: false, item: null };
  }
  const raw = observation.value.value;
  if (raw === null) return { known: true, item: null };
  if (typeof raw !== "object" || Array.isArray(raw)) return { known: false, item: null };
  const record = raw as Record<string, unknown>;
  if (typeof record.name !== "string" || typeof record.count !== "number") {
    return { known: false, item: null };
  }
  return {
    known: true,
    item: Object.freeze({ name: record.name, count: record.count }),
  };
}

/** Null when the inventory could not be read; an empty map is a real empty inventory. */
export function inventoryCounts(
  snapshot: MinecraftObservationSnapshot
): Map<string, number> | null {
  const readable = observationOf(snapshot, "inventory.empty_slots");
  if (readable === null || readable.status !== "observed") return null;
  const counts = new Map<string, number>();
  for (const observation of snapshot.observations) {
    if (!/^inventory\.slot\.\d+$/.test(observation.key)) continue;
    if (
      observation.status !== "observed" ||
      observation.value?.type !== "json" ||
      observation.value.schemaId !== "minecraft.inventory_slot.v1"
    ) {
      continue;
    }
    const raw = observation.value.value;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.count !== "number") continue;
    counts.set(record.name, (counts.get(record.name) ?? 0) + record.count);
  }
  return counts;
}

export interface MinecraftUsableInventoryCapacity {
  readonly emptyUsable: number;
  readonly hasPartialStack: boolean;
}

/**
 * Inspect player-usable inventory slots (9..44 for empty slots, plus 45
 * offhand for an existing partial stack) to determine whether a dropped item
 * can fit. Returns null when the inventory listing or any usable slot is
 * unreadable so unknown is never mistaken for full.
 */
export function usableInventoryCapacityFor(
  snapshot: MinecraftObservationSnapshot,
  itemName: string
): MinecraftUsableInventoryCapacity | null {
  const readable = observationOf(snapshot, "inventory.empty_slots");
  if (readable === null || readable.status !== "observed") return null;
  const bySlot = new Map<number, MinecraftObservation>();
  for (const observation of snapshot.observations) {
    const match = /^inventory\.slot\.(\d+)$/.exec(observation.key);
    if (match === null) continue;
    bySlot.set(Number(match[1]), observation);
  }
  let emptyUsable = 0;
  let hasPartialStack = false;
  for (let slot = 9; slot <= 45; slot += 1) {
    const obs = bySlot.get(slot);
    if (obs === undefined) {
      if (slot <= 44) emptyUsable += 1;
      continue;
    }
    if (
      obs.status !== "observed" ||
      obs.value?.type !== "json" ||
      obs.value.schemaId !== "minecraft.inventory_slot.v1"
    ) {
      return null;
    }
    const raw = obs.value.value;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.count !== "number") return null;
    if (record.name === itemName) {
      const maxStack = typeof record.maxDurability === "number" ? 1 : 64;
      if (record.count < maxStack) hasPartialStack = true;
    }
  }
  return Object.freeze({ emptyUsable, hasPartialStack });
}

export interface PlainDurableToolCandidate {
  readonly slot: number;
  readonly remainingDurability: number;
  readonly maxDurability: number;
}

/**
 * Resolves all player-inventory copies (`slots 9..44`) of `itemName` when EVERY
 * matching copy is a plain, unenchanted, unnamed durable tool with observed
 * durability, ordered from lowest positive remaining durability first (hotbar
 * tie-break, then slot ascending).
 *
 * Returns `null` (fail closed) whenever the inventory is unreadable or any
 * matching stack is enchanted, custom-named, potion-tagged, or lacks observed
 * durability so callers fall back to strict `inventory_slot_required`.
 */
export function resolvePlainDurableToolSlots(
  snapshot: MinecraftObservationSnapshot,
  itemName: string
): readonly PlainDurableToolCandidate[] | null {
  const readable = observationOf(snapshot, "inventory.empty_slots");
  if (readable === null || readable.status !== "observed") return null;
  const candidates: PlainDurableToolCandidate[] = [];
  for (const observation of snapshot.observations) {
    const match = /^inventory\.slot\.(\d+)$/.exec(observation.key);
    if (match === null) continue;
    const slot = Number(match[1]);
    if (slot < 9 || slot > 44) continue;
    if (
      observation.status !== "observed" ||
      observation.value?.type !== "json" ||
      observation.value.schemaId !== "minecraft.inventory_slot.v1"
    ) {
      continue;
    }
    const raw = observation.value.value;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (record.name !== itemName) continue;
    if (typeof record.count !== "number" || record.count <= 0) continue;
    if (
      (typeof record.enchanted === "number" && record.enchanted > 0) ||
      (typeof record.customName === "string" && record.customName.length > 0) ||
      (typeof record.potion === "string" && record.potion.length > 0)
    ) {
      return null;
    }
    const maxDurability =
      typeof record.maxDurability === "number" &&
      Number.isFinite(record.maxDurability) &&
      record.maxDurability > 0
        ? record.maxDurability
        : null;
    const durabilityUsed =
      typeof record.durabilityUsed === "number" &&
      Number.isFinite(record.durabilityUsed) &&
      record.durabilityUsed >= 0
        ? record.durabilityUsed
        : null;
    if (maxDurability === null || durabilityUsed === null) {
      return null;
    }
    const remainingDurability = Math.max(0, maxDurability - durabilityUsed);
    candidates.push(Object.freeze({ slot, remainingDurability, maxDurability }));
  }
  candidates.sort((a, b) => {
    const aLive = a.remainingDurability > 0 ? 0 : 1;
    const bLive = b.remainingDurability > 0 ? 0 : 1;
    if (aLive !== bLive) return aLive - bLive;
    if (a.remainingDurability !== b.remainingDurability) {
      return a.remainingDurability - b.remainingDurability;
    }
    const aHotbar = a.slot >= 36 && a.slot <= 44 ? 0 : 1;
    const bHotbar = b.slot >= 36 && b.slot <= 44 ? 0 : 1;
    if (aHotbar !== bHotbar) return aHotbar - bHotbar;
    return a.slot - b.slot;
  });
  return Object.freeze(candidates);
}

/**
 * Purely factual note surfaced when the caller explicitly pinned a higher-durability
 * plain tool slot while lower-durability plain copies of the exact same item remain
 * in inventory. Never auto-switches away from the caller's pinned slot.
 */
export function formatLowerDurabilityPlainToolsFact(
  snapshot: MinecraftObservationSnapshot,
  itemName: string,
  pinnedSlot: number
): string | null {
  const candidates = resolvePlainDurableToolSlots(snapshot, itemName);
  if (candidates === null || candidates.length < 2) return null;
  const pinned = candidates.find((candidate) => candidate.slot === pinnedSlot);
  if (pinned === undefined) return null;
  const lower = candidates.filter(
    (candidate) =>
      candidate.slot !== pinnedSlot &&
      candidate.remainingDurability > 0 &&
      candidate.remainingDurability < pinned.remainingDurability
  );
  if (lower.length === 0) return null;
  const listed = lower
    .slice(0, 3)
    .map((c) => `s${c.slot} ${c.remainingDurability}/${c.maxDurability}`)
    .join(", ");
  return `lower-durability plain ${itemName} carried (${listed}); omitting inventorySlot in tool: { item: "${itemName}" } consumes lowest-durability plain copies first and rolls over on breakage`;
}

export interface MinecraftInventorySlotView {
  readonly known: boolean;
  readonly item: { readonly name: string; readonly count: number } | null;
}

export function inventorySlotOf(
  snapshot: MinecraftObservationSnapshot,
  index: number
): MinecraftInventorySlotView {
  const observation = observationOf(snapshot, `inventory.slot.${index}`);
  if (observation === null) {
    // The snapshot omits empty slots and records unreadable ones as unknown.
    // A missing key is therefore a confirmed empty slot only when the slot
    // listing itself was readable; otherwise it stays unknown.
    const listing = observationOf(snapshot, "inventory.empty_slots");
    return { known: listing !== null && listing.status === "observed", item: null };
  }
  if (observation.status !== "observed" || observation.value?.type !== "json") {
    return { known: false, item: null };
  }
  const raw = observation.value.value;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { known: false, item: null };
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.name !== "string") return { known: false, item: null };
  return {
    known: true,
    item: Object.freeze({
      name: record.name,
      count: typeof record.count === "number" ? record.count : 1,
    }),
  };
}

export interface MinecraftEntityView {
  readonly entityId: string;
  readonly category?: string;
  readonly type: string | null;
  readonly name: string | null;
  readonly position: MinecraftCapabilityVec3 | null;
  readonly distance: number | null;
  readonly height?: number;
  readonly width?: number;
  readonly observedAt: number;
  readonly item: { readonly name: string; readonly count: number } | null;
  readonly uuid?: string;
  readonly barrier?: MinecraftEntityPathBarrier;
  readonly baby?: boolean;
  readonly offHandItem?: string;
  readonly mainHandItem?: string;
}

export function entityViews(
  snapshot: MinecraftObservationSnapshot
): readonly MinecraftEntityView[] {
  const byId = new Map<
    string,
    {
      type: string | null;
      category?: string;
      name: string | null;
      uuid?: string;
      position: MinecraftCapabilityVec3 | null;
      distance: number | null;
      height?: number;
      width?: number;
      observedAt: number;
      item: { name: string; count: number } | null;
      barrier?: MinecraftEntityPathBarrier;
      baby?: boolean;
      offHandItem?: string;
      mainHandItem?: string;
    }
  >();
  for (const observation of snapshot.observations) {
    const match = /^entity\.([^.]+)\.([a-z_]+)$/.exec(observation.key);
    if (match === null || observation.status !== "observed") continue;
    const entityId = match[1];
    const field = match[2];
    const entry = byId.get(entityId) ?? {
      type: null,
      name: null,
      position: null,
      distance: null,
      observedAt: observation.observedAt,
      item: null,
    };
    entry.observedAt = Math.max(entry.observedAt, observation.observedAt);
    if (field === "type" && observation.value?.type === "string") entry.type = observation.value.value;
    if (field === "category" && observation.value?.type === "string") entry.category = observation.value.value;
    if (field === "name" && observation.value?.type === "string") entry.name = observation.value.value;
    if (field === "uuid" && observation.value?.type === "string") entry.uuid = observation.value.value;
    if (field === "baby" && observation.value?.type === "boolean") entry.baby = observation.value.value;
    if (field === "off_hand" && observation.value?.type === "string") entry.offHandItem = observation.value.value;
    if (field === "main_hand" && observation.value?.type === "string") entry.mainHandItem = observation.value.value;
    if (field === "position") entry.position = finiteVec3(observation.value?.value);
    if (field === "distance" && observation.value?.type === "number") {
      entry.distance = observation.value.value;
    }
    if (field === "height" && observation.value?.type === "number" && observation.value.value > 0) {
      entry.height = observation.value.value;
    }
    if (field === "width" && observation.value?.type === "number" && observation.value.value > 0) {
      entry.width = observation.value.value;
    }
    if (field === "item" && observation.value?.type === "json") {
      const raw = observation.value.value;
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        const record = raw as Record<string, unknown>;
        if (typeof record.name === "string" && typeof record.count === "number") {
          entry.item = { name: record.name, count: record.count };
        }
      }
    }
    if (field === "barrier" && observation.value?.type === "json" &&
        observation.value.schemaId === "minecraft.entity_barrier.v1") {
      const raw = observation.value.value;
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        const { block, label, position: rawPosition, open } = raw as Record<string, unknown>;
        const position = finiteVec3(rawPosition);
        if (typeof block === "string" && typeof label === "string" && position !== null &&
            Number.isInteger(position.x) && Number.isInteger(position.y) && Number.isInteger(position.z) &&
            (open === undefined || typeof open === "boolean")) {
          entry.barrier = { block, label, position, ...(open === undefined ? {} : { open }) };
        }
      }
    }
    byId.set(entityId, entry);
  }
  return Object.freeze(
    [...byId.entries()]
      .map(([entityId, entry]) => Object.freeze({ entityId, ...entry }))
      .sort((left, right) =>
        (left.distance ?? Infinity) - (right.distance ?? Infinity) ||
        Number(left.entityId) - Number(right.entityId)
      )
  );
}

export function entityById(
  snapshot: MinecraftObservationSnapshot,
  entityId: number
): MinecraftEntityView | null {
  return entityViews(snapshot).find((entity) => entity.entityId === String(entityId)) ?? null;
}

/**
 * B09/B10 visibility: only the crosshair entity hit is a current-view sighting.
 * `local_sensor` proximity never satisfies it.
 */
export function visibleEntityById(
  snapshot: MinecraftObservationSnapshot,
  entityId: number
): { readonly name: string | null; readonly position: MinecraftCapabilityVec3 | null } | null {
  const observation = observationOf(snapshot, "view.target_entity");
  if (
    observation === null ||
    observation.origin !== "current_view" ||
    observation.status !== "observed" ||
    observation.value?.type !== "json" ||
    observation.value.schemaId !== "minecraft.entity_hit.v1"
  ) {
    return null;
  }
  const raw = observation.value.value;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const rawId = record.entityId;
  if (typeof rawId !== "string" && typeof rawId !== "number") return null;
  if (String(rawId) !== String(entityId)) return null;
  return {
    name: typeof record.name === "string" ? record.name : null,
    position: finiteVec3(record.position),
  };
}

export function isWaterBlock(fact: MinecraftBlockReadFact): boolean {
  if (fact.status !== "observed" || fact.block === null) return false;
  if (WATER_BLOCKS.has(fact.block) || fact.block === "flowing_water") return true;
  return fact.properties?.waterlogged === true || fact.properties?.waterlogged === "true";
}

/** Hazardous molten fluid; never a dry footing, landing or shore. */
export function isLavaBlock(fact: MinecraftBlockReadFact): boolean {
  return fact.status === "observed" && fact.block !== null && LAVA_BLOCKS.has(fact.block);
}

export function isPassableBlock(fact: MinecraftBlockReadFact): boolean {
  return fact.status === "observed" && fact.block !== null && BODY_PASSABLE.has(fact.block);
}

export function isSupportBlock(fact: MinecraftBlockReadFact): boolean {
  return (
    fact.status === "observed" &&
    fact.block !== null &&
    !NON_SUPPORT_BLOCKS.has(fact.block)
  );
}

export function portalKindOf(name: string | null): MinecraftPortalKind | null {
  return name !== null && PORTAL_BLOCKS.has(name) ? (name as MinecraftPortalKind) : null;
}

export function entityMatchesName(
  entity: MinecraftEntityView,
  expected: string | undefined
): boolean {
  if (expected === undefined) return true;
  const needle = expected.trim().toLowerCase();
  return [entity.name, entity.type]
    .filter((value): value is string => typeof value === "string")
    .some((value) => value.toLowerCase() === needle);
}
