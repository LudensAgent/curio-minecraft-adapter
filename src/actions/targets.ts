/**
 * Read-only target helpers for B05 actions.
 *
 * Every helper returns a bounded fact or a sentinel (`null`, `"unknown"`).
 * A missing chunk is not air; an unreadable inventory is not empty.
 */

import { createHash } from "node:crypto";

import { Vec3 } from "vec3";

import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type { MinecraftBlockFace } from "./types.ts";
import type {
  MinecraftActionBotBlock,
  MinecraftActionBotEntity,
  MinecraftActionBotInventory,
  MinecraftActionBotItem,
  MinecraftActionBotView,
  MinecraftActionVec3,
} from "./bot.ts";

export const AIR_BLOCKS: ReadonlySet<string> = new Set([
  "air",
  "cave_air",
  "void_air",
]);

/** Blocks treated as replaceable for the exact-target placement precheck. */
export const REPLACEABLE_BLOCKS: ReadonlySet<string> = new Set([
  ...AIR_BLOCKS,
  "water",
  "lava",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "snow",
  "fire",
  "soul_fire",
]);

/** Blocks a melee swing can pass through for a simple occlusion precheck. */
export const PASSABLE_HIT_BLOCKS: ReadonlySet<string> = new Set([
  ...AIR_BLOCKS,
  "water",
  "bubble_column",
  "short_grass",
  "grass",
  "tall_grass",
  "fern",
  "large_fern",
  "vine",
  "torch",
  "wall_torch",
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function vec3Of(value: unknown): MinecraftActionVec3 | null {
  const record = isRecord(value) ? value : null;
  if (!record) return null;
  const x = finiteNumber(record.x);
  const y = finiteNumber(record.y);
  const z = finiteNumber(record.z);
  return x === null || y === null || z === null ? null : { x, y, z };
}

export function isIntegerCell(position: unknown): position is MinecraftBlockPosition {
  if (!isRecord(position)) return false;
  return (
    Number.isInteger(position.x) &&
    Number.isInteger(position.y) &&
    Number.isInteger(position.z)
  );
}

export function cellKey(position: MinecraftBlockPosition): string {
  return `${position.x},${position.y},${position.z}`;
}

export const FACE_VECTORS: Readonly<
  Record<MinecraftBlockFace, { readonly x: number; readonly y: number; readonly z: number }>
> = Object.freeze({
  up: { x: 0, y: 1, z: 0 },
  down: { x: 0, y: -1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  east: { x: 1, y: 0, z: 0 },
  west: { x: -1, y: 0, z: 0 },
});

/**
 * Resolves an optional `(support, face)` pair against `position`.
 *
 * When both are omitted, returns `{ ok: true, hasPair: false }`. When both are
 * supplied or only one is supplied, returns `{ ok: true, hasPair: true, support, face }`
 * by deriving the mathematically unique orthogonal partner, or returns
 * `{ ok: false }` if a lone `support` is not orthogonally adjacent by an
 * integer unit step.
 */
export function resolveOptionalSupportAndFace(
  position: MinecraftBlockPosition,
  support: MinecraftBlockPosition | undefined,
  face: MinecraftBlockFace | undefined
):
  | { readonly ok: true; readonly hasPair: false }
  | {
      readonly ok: true;
      readonly hasPair: true;
      readonly support: MinecraftBlockPosition;
      readonly face: MinecraftBlockFace;
    }
  | { readonly ok: false; readonly reason: string } {
  if (support === undefined && face === undefined) {
    return { ok: true, hasPair: false };
  }
  if (support !== undefined && face !== undefined) {
    return { ok: true, hasPair: true, support, face };
  }
  if (face !== undefined) {
    const vec = FACE_VECTORS[face];
    return {
      ok: true,
      hasPair: true,
      support: { x: position.x - vec.x, y: position.y - vec.y, z: position.z - vec.z },
      face,
    };
  }
  const dx = position.x - support!.x;
  const dy = position.y - support!.y;
  const dz = position.z - support!.z;
  if (
    !Number.isInteger(dx) ||
    !Number.isInteger(dy) ||
    !Number.isInteger(dz) ||
    Math.abs(dx) + Math.abs(dy) + Math.abs(dz) !== 1
  ) {
    return {
      ok: false,
      reason: "must be orthogonally adjacent to position when face is omitted",
    };
  }
  const match = (
    Object.entries(FACE_VECTORS) as Array<
      [MinecraftBlockFace, { readonly x: number; readonly y: number; readonly z: number }]
    >
  ).find(([, vec]) => vec.x === dx && vec.y === dy && vec.z === dz);
  return { ok: true, hasPair: true, support: support!, face: match![0] };
}

export function blockNameOf(block: unknown): string | null {
  const record = isRecord(block) ? (block as MinecraftActionBotBlock) : null;
  return record && typeof record.name === "string" && record.name.length > 0
    ? record.name
    : null;
}

export function blockStateIdOf(block: unknown): number | null {
  const record = isRecord(block) ? (block as MinecraftActionBotBlock) : null;
  return record ? finiteNumber(record.stateId) : null;
}

export function blockPropertiesOf(block: unknown): Record<string, unknown> | null {
  if (!isRecord(block) || typeof block.getProperties !== "function") return null;
  try {
    const value = block.getProperties();
    return isRecord(value) ? { ...value } : null;
  } catch {
    return null;
  }
}

export function blockIsDiggable(block: unknown): boolean {
  const record = isRecord(block) ? (block as MinecraftActionBotBlock) : null;
  return record?.diggable !== false;
}

export function readBlock(
  bot: MinecraftActionBotView,
  position: MinecraftBlockPosition
): { status: "observed"; block: unknown } | { status: "not_loaded" } | { status: "unknown"; diagnostic: string } {
  if (typeof bot.blockAt !== "function") {
    return { status: "unknown", diagnostic: "bot.blockAt is unavailable" };
  }
  try {
    const block = bot.blockAt(new Vec3(position.x, position.y, position.z));
    if (block === null || block === undefined) return { status: "not_loaded" };
    return { status: "observed", block };
  } catch (error) {
    return { status: "unknown", diagnostic: describeError(error) };
  }
}

export function readEquipmentSlot(
  bot: MinecraftActionBotView,
  destination: "off-hand" | "head" | "torso" | "legs" | "feet"
): unknown {
  const slots = isRecord(bot.inventory) ? (bot.inventory as MinecraftActionBotInventory).slots : null;
  if (!Array.isArray(slots)) return null;
  const index = { head: 5, torso: 6, legs: 7, feet: 8, "off-hand": 45 }[destination];
  return slots[index];
}

export function inventoryItems(bot: MinecraftActionBotView): readonly MinecraftActionBotItem[] | null {
  if (!isRecord(bot.inventory) || typeof (bot.inventory as MinecraftActionBotInventory).items !== "function") {
    return null;
  }
  try {
    const items = (bot.inventory as { items(): unknown }).items();
    if (!Array.isArray(items)) return null;
    return items.filter(isRecord) as MinecraftActionBotItem[];
  } catch {
    return null;
  }
}

export function findInventoryItem(
  bot: MinecraftActionBotView,
  itemName: string,
  inventorySlot?: number
): { item: MinecraftActionBotItem } | { reason: string } {
  const items = inventoryItems(bot);
  if (items === null) return { reason: "inventory_unreadable" };
  if (inventorySlot !== undefined) {
    const inSlot = items.find((item) => finiteNumber(item.slot) === inventorySlot);
    if (!inSlot) return { reason: "inventory_slot_empty" };
    if (inSlot.name !== itemName) return { reason: "inventory_slot_mismatch" };
    return { item: inSlot };
  }
  const matching = items.filter((item) => item.name === itemName);
  if (matching.length === 0) return { reason: "missing_item" };
  return { item: matching[0] };
}

/**
 * Item identity beyond the display name. Two stacks with the same name are
 * not interchangeable when metadata, NBT or durability differ.
 */
export interface MinecraftItemIdentity {
  readonly name: string;
  readonly type: number | null;
  readonly metadata: number | null;
  readonly nbtHash: string | null;
  readonly durabilityUsed: number | null;
  readonly maxDurability: number | null;
}

function nbtText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (Buffer.isBuffer(value)) return value.toString("base64");
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function itemIdentityOf(item: unknown): MinecraftItemIdentity | null {
  if (!isRecord(item)) return null;
  const name = typeof item.name === "string" && item.name.length > 0 ? item.name : null;
  if (name === null) return null;
  const nbt = nbtText(item.nbt);
  return {
    name,
    type: finiteNumber(item.type),
    metadata: finiteNumber(item.metadata),
    nbtHash:
      nbt === null
        ? null
        : createHash("sha256").update(nbt, "utf8").digest("hex"),
    durabilityUsed: finiteNumber(item.durabilityUsed),
    maxDurability: finiteNumber(item.maxDurability),
  };
}

export function sameItemIdentity(
  left: unknown,
  right: unknown
): boolean {
  const a = itemIdentityOf(left);
  const b = itemIdentityOf(right);
  return (
    a !== null &&
    b !== null &&
    a.name === b.name &&
    a.type === b.type &&
    a.metadata === b.metadata &&
    a.nbtHash === b.nbtHash &&
    a.durabilityUsed === b.durabilityUsed &&
    a.maxDurability === b.maxDurability
  );
}

export function itemSlotOf(item: unknown): number | null {
  return isRecord(item) ? finiteNumber(item.slot) : null;
}

export function itemCountOf(item: unknown): number | null {
  return isRecord(item) ? finiteNumber(item.count) : null;
}

export type MinecraftHandReadback =
  | { readonly known: true; readonly item: MinecraftActionBotItem | null }
  | { readonly known: false };

/** Distinguishes an empty main hand from a transport without hand readback. */
export function handReadback(bot: MinecraftActionBotView): MinecraftHandReadback {
  const held = bot.heldItem;
  if (held === undefined) return { known: false };
  if (held === null) return { known: true, item: null };
  if (!isRecord(held) || typeof held.name !== "string") return { known: false };
  return { known: true, item: held as MinecraftActionBotItem };
}

export function findItemAtSlot(
  bot: MinecraftActionBotView,
  slot: number
): MinecraftActionBotItem | null {
  const items = inventoryItems(bot);
  if (items === null) return null;
  return items.find((item) => finiteNumber(item.slot) === slot) ?? null;
}

export function countSignature(bot: MinecraftActionBotView): Map<string, number> | null {
  const items = inventoryItems(bot);
  if (items === null) return null;
  const result = new Map<string, number>();
  for (const item of items) {
    if (typeof item.name !== "string") return null;
    const count = finiteNumber(item.count);
    if (count === null) return null;
    result.set(item.name, (result.get(item.name) ?? 0) + count);
  }
  return result;
}

export function inventorySignature(map: Map<string, number> | null): string | null {
  return map === null ? null : JSON.stringify([...map.entries()]);
}

export function countDelta(
  before: Map<string, number> | null,
  after: Map<string, number> | null
): readonly { item: string; before: number | null; after: number | null; delta: number | null }[] {
  if (before === null || after === null) return [];
  const names = new Set([...before.keys(), ...after.keys()]);
  const changes: { item: string; before: number | null; after: number | null; delta: number | null }[] = [];
  for (const name of [...names].sort()) {
    const a = before.get(name) ?? 0;
    const b = after.get(name) ?? 0;
    if (a !== b) changes.push({ item: name, before: a, after: b, delta: b - a });
  }
  return changes;
}

export function entityNameOf(entity: unknown): string | null {
  const record = isRecord(entity) ? (entity as MinecraftActionBotEntity) : null;
  return record && typeof record.name === "string" && record.name.length > 0
    ? record.name
    : null;
}

export function findEntity(
  bot: MinecraftActionBotView,
  entityId: number
): MinecraftActionBotEntity | null {
  const entities = isRecord(bot.entities) ? bot.entities : null;
  if (!entities) return null;
  const candidate = entities[String(entityId)];
  if (!isRecord(candidate)) return null;
  return candidate as MinecraftActionBotEntity;
}

export function selfPosition(bot: MinecraftActionBotView): MinecraftActionVec3 | null {
  const entity = isRecord(bot.entity) ? bot.entity : null;
  return entity ? vec3Of(entity.position) : null;
}

/** Horizontal body speed in blocks per game tick; null when unreadable. */
export function selfHorizontalSpeed(bot: MinecraftActionBotView): number | null {
  const entity = isRecord(bot.entity) ? bot.entity : null;
  const velocity = entity === null ? null : vec3Of(entity.velocity);
  return velocity === null ? null : Math.hypot(velocity.x, velocity.z);
}

/** Landing readback: grounded state and support status, honest when unknown. */
export function landingStateOf(
  bot: MinecraftActionBotView,
  feet: MinecraftActionVec3 | null
): {
  readonly onGround: boolean | null;
  readonly supportStatus: string | null;
} {
  const entity = isRecord(bot.entity) ? bot.entity : null;
  const onGround =
    entity !== null && typeof entity.onGround === "boolean"
      ? entity.onGround
      : null;
  const supportPosition =
    feet === null
      ? null
      : {
          x: Math.floor(feet.x),
          y: Math.floor(feet.y + 0.05) - 1,
          z: Math.floor(feet.z),
        };
  const support =
    supportPosition === null ? null : readBlock(bot, supportPosition);
  return {
    onGround,
    supportStatus: support === null ? null : support.status,
  };
}

export function selfEyePosition(bot: MinecraftActionBotView): MinecraftActionVec3 | null {
  const entity = isRecord(bot.entity) ? bot.entity : null;
  if (!entity) return null;
  const position = vec3Of(entity.position);
  const eyeHeight = finiteNumber(entity.eyeHeight);
  if (position === null || eyeHeight === null) return null;
  return { x: position.x, y: position.y + eyeHeight, z: position.z };
}

export function selfRotation(
  bot: MinecraftActionBotView
): { yaw: number; pitch: number } | null {
  const entity = isRecord(bot.entity) ? bot.entity : null;
  if (!entity) return null;
  const yaw = finiteNumber(entity.yaw);
  const pitch = finiteNumber(entity.pitch);
  return yaw === null || pitch === null ? null : { yaw, pitch };
}

export function distance(a: MinecraftActionVec3, b: MinecraftActionVec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function horizontalDistance(a: MinecraftActionVec3, b: MinecraftActionVec3): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`.slice(0, 256);
  try {
    return String(error).slice(0, 256);
  } catch {
    return "unknown error";
  }
}

export function blockReadback(block: unknown): Record<string, unknown> | null {
  if (!isRecord(block)) return null;
  const name = blockNameOf(block);
  if (name === null) return null;
  const stateId = blockStateIdOf(block);
  const properties = blockPropertiesOf(block);
  return {
    name,
    ...(stateId === null ? {} : { stateId }),
    ...(properties === null ? {} : { properties }),
  };
}

export function normalizeYaw(yaw: number): number {
  const twoPi = Math.PI * 2;
  return ((yaw + Math.PI) % twoPi + twoPi) % twoPi - Math.PI;
}
