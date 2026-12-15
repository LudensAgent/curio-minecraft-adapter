/**
 * B07 window observation and bounded click transactions.
 *
 * The SDK window object, its slots and its cursor never leave this package.
 * A transaction captures the window/session identity before its first write,
 * records every click, and reports the before/after slot state plus any
 * residue. On 1.20.1, ordinary slot clicks update the SDK model optimistically.
 * The locked SDK's `_syncWindow` requests the server's slots and carried item.
 */

import { createHash, randomUUID } from "node:crypto";

import { potionEffectOf, type MinecraftBlockPosition } from "../perception/snapshot.ts";
import { enchantmentLabelsOf } from "./workstation-protocol.ts";
import type { MinecraftActionBotView } from "../actions/bot.ts";
import type { MinecraftBlockFace } from "../actions/types.ts";
import {
  MinecraftActionInterruption,
  MinecraftActionRejection,
  type MinecraftActionExecution,
} from "../actions/execution.ts";
import {
  blockNameOf,
  blockPropertiesOf,
  describeError,
  distance,
  FACE_VECTORS,
  isRecord,
  readBlock,
  selfEyePosition,
  selfPosition,
  vec3Of,
} from "../actions/targets.ts";
import type {
  MinecraftContainerFact,
  MinecraftContainerTarget,
  MinecraftItemConstraint,
  MinecraftObservedItem,
  MinecraftWindowClickObservation,
  MinecraftWindowEvidence,
  MinecraftWindowSlotObservation,
  MinecraftWindowSlotRef,
  MinecraftWindowSnapshot,
} from "./types.ts";

export interface MinecraftWindowContext {
  readonly ownerId: string;
  readonly sourceEpoch: number;
  readonly dimension: string;
  readonly environmentRevision: string;
  readonly worldIdentity: string;
  readonly worldGeneration: string;
}

interface RawWindow {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly title?: unknown;
  readonly slots?: unknown;
  readonly inventoryStart?: unknown;
  readonly inventoryEnd?: unknown;
  readonly hotbarStart?: unknown;
  readonly craftingResultSlot?: unknown;
  readonly selectedItem?: unknown;
  readonly close?: unknown;
}

interface WindowSession {
  readonly sessionId: string;
  readonly window: object;
  readonly context: MinecraftWindowContext;
  revision: number;
}

export interface OpenContainerBinding {
  readonly target: MinecraftContainerTarget;
  readonly blockName: string;
  readonly partnerPosition?: MinecraftBlockPosition;
}

const sessions = new WeakMap<object, WindowSession>();
const openContainerBindings = new WeakMap<object, OpenContainerBinding>();

export function readOpenContainerBinding(window: unknown): OpenContainerBinding | null {
  return isRecord(window) ? (openContainerBindings.get(window) ?? null) : null;
}

export const CONTAINER_WINDOW_TYPES: ReadonlySet<string> = new Set([
  "minecraft:generic_9x1",
  "minecraft:generic_9x2",
  "minecraft:generic_9x3",
  "minecraft:generic_9x4",
  "minecraft:generic_9x5",
  "minecraft:generic_9x6",
  "minecraft:generic_3x3",
  "minecraft:chest",
  "minecraft:barrel",
  "minecraft:ender_chest",
  "minecraft:hopper",
  "minecraft:dispenser",
  "minecraft:dropper",
  "minecraft:shulker_box",
  "minecraft:trapped_chest",
  "minecraft:container",
]);

export const CRAFTING_WINDOW_TYPES: ReadonlySet<string> = new Set([
  "minecraft:crafting",
  "minecraft:inventory",
]);

export const DOUBLE_CHEST_SLOT_COUNT = 54;
const MAX_CLICKS = 128;
const MAX_TRANSACTION_CLICKS = 512;
const MAX_CONTAINER_REACH = 4.5;

const CHEST_LID_BLOCKS: ReadonlySet<string> = new Set([
  "chest",
  "trapped_chest",
  "ender_chest",
]);

const NON_CONDUCTIVE_FULL_CUBE_BLOCKS: ReadonlySet<string> = new Set([
  "glowstone",
  "sea_lantern",
  "tnt",
  "piston",
  "sticky_piston",
  "observer",
  "glass",
  "tinted_glass",
  "ice",
  "slime_block",
  "honey_block",
  "beacon",
  "spawner",
  "barrier",
  "redstone_block",
]);

const CONDUCTIVE_NON_FULL_CUBE_BLOCKS = new Set(["soul_sand"]);

const NON_BLOCKING_CHEST_LID_NAME_RE =
  /(?:^|_)air$|^water$|^lava$|_(?:slab|stairs|fence|fence_gate|wall|door|trapdoor|carpet|bed|pane|glass|leaves|shulker_box|sign|banner|button|pressure_plate|rail|head|skull|pot|torch|lantern|campfire)$|^(?:chest|trapped_chest|ender_chest|shulker_box|farmland|dirt_path|snow|torch|lantern|hopper|anvil|chipped_anvil|damaged_anvil|cauldron|water_cauldron|lava_cauldron|powder_snow_cauldron|composter|lectern|enchanting_table|brewing_stand|scaffolding|iron_bars|chain|end_rod|lightning_rod|grindstone|stonecutter|bell|campfire|daylight_detector|cake|flower_pot|decorated_pot|cactus|chorus_plant|chorus_flower|azalea|flowering_azalea|pointed_dripstone|small_amethyst_bud|medium_amethyst_bud|large_amethyst_bud|amethyst_cluster|lever|tripwire_hook|redstone_wire|repeater|comparator)$/;

export interface ChestLidBlocker {
  readonly chestPosition: MinecraftBlockPosition;
  readonly blockerPosition: MinecraftBlockPosition;
  readonly blockerName: string;
  readonly isPartnerHalf: boolean;
}

function isFullUnitCubeShape(shapes: unknown): boolean {
  if (!Array.isArray(shapes) || shapes.length !== 1) return false;
  const box = shapes[0];
  return (
    Array.isArray(box) &&
    box.length === 6 &&
    box[0] === 0 &&
    box[1] === 0 &&
    box[2] === 0 &&
    box[3] === 1 &&
    box[4] === 1 &&
    box[5] === 1
  );
}

function blocksChestLid(block: unknown): boolean {
  if (!isRecord(block) || block.boundingBox !== "block" || block.transparent === true) {
    return false;
  }
  const name = blockNameOf(block);
  if (name === null || NON_CONDUCTIVE_FULL_CUBE_BLOCKS.has(name)) return false;
  if (CONDUCTIVE_NON_FULL_CUBE_BLOCKS.has(name)) return true;
  if (Array.isArray(block.shapes)) {
    return isFullUnitCubeShape(block.shapes);
  }
  if (name.endsWith("_slab") && blockPropertiesOf(block)?.type === "double") {
    return true;
  }
  return !NON_BLOCKING_CHEST_LID_NAME_RE.test(name);
}

const DOUBLE_CHEST_LEFT_OFFSETS: Readonly<Record<string, readonly [number, number]>> = {
  north: [1, 0],
  east: [0, 1],
  south: [-1, 0],
  west: [0, -1],
};

function doubleChestPartnerOffset(
  facing: unknown,
  type: unknown
): { readonly dx: number; readonly dz: number } | null {
  if ((type !== "left" && type !== "right") || typeof facing !== "string") return null;
  const base = DOUBLE_CHEST_LEFT_OFFSETS[facing];
  if (base === undefined) return null;
  const sign = type === "left" ? 1 : -1;
  return { dx: base[0] * sign, dz: base[1] * sign };
}

export function findDoubleChestPartnerPosition(
  bot: MinecraftActionBotView,
  position: MinecraftBlockPosition,
  chestBlock: unknown,
  chestName: string | null = blockNameOf(chestBlock)
): MinecraftBlockPosition | undefined {
  if (chestName !== "chest" && chestName !== "trapped_chest") return undefined;
  const props = blockPropertiesOf(chestBlock);
  const offset = doubleChestPartnerOffset(props?.facing, props?.type);
  if (offset === null) return undefined;
  const partnerPos: MinecraftBlockPosition = Object.freeze({
    x: position.x + offset.dx,
    y: position.y,
    z: position.z + offset.dz,
  });
  const partner = readBlock(bot, partnerPos);
  const partnerProps = partner.status === "observed" ? blockPropertiesOf(partner.block) : null;
  const oppositeType = props?.type === "left" ? "right" : "left";
  return partner.status === "observed" &&
    blockNameOf(partner.block) === chestName &&
    partnerProps?.facing === props?.facing &&
    partnerProps?.type === oppositeType
    ? partnerPos
    : undefined;
}

export function chestLidBlocker(
  bot: MinecraftActionBotView,
  position: MinecraftBlockPosition,
  chestBlock: unknown
): ChestLidBlocker | null {
  const result = findChestLidBlocker(bot, position, chestBlock, blockNameOf(chestBlock), false);
  return result?.blocker ?? null;
}

function findChestLidBlocker(
  bot: MinecraftActionBotView,
  position: MinecraftBlockPosition,
  chestBlock: unknown,
  chestName: string | null,
  includeSittingCats: boolean
): { kind: "solid_lid" | "sitting_cat"; blocker: ChestLidBlocker } | null {
  if (chestName === null || !CHEST_LID_BLOCKS.has(chestName)) return null;
  const entities = includeSittingCats && isRecord(bot.entities) ? Object.values(bot.entities) : [];
  const blockerAbove = (chestPosition: MinecraftBlockPosition, isPartnerHalf: boolean) => {
    const blockerPosition = { ...chestPosition, y: chestPosition.y + 1 };
    const above = readBlock(bot, blockerPosition);
    if (above.status === "observed" && blocksChestLid(above.block)) {
      const blockerName = blockNameOf(above.block) ?? "solid block";
      return { kind: "solid_lid" as const, blocker: { chestPosition, blockerPosition, blockerName, isPartnerHalf } };
    }
    const sittingCat = entities.some((entity) => {
      if (!isRecord(entity) || entity.name !== "cat" || entity.isValid === false) return false;
      const pos = vec3Of(entity.position);
      const { x, y, z } = blockerPosition;
      if (pos === null || pos.x < x || pos.x >= x + 1 || pos.y < y || pos.y >= y + 1 || pos.z < z || pos.z >= z + 1) {
        return false;
      }
      // Minecraft 1.20.1 uses bit 0 of the tameable entity flags for sitting.
      const flags: unknown = Array.isArray(entity.metadata) ? entity.metadata[17] : undefined;
      return (typeof flags === "number" && (flags & 0x01) !== 0) ||
        entity.sitting === true || entity.isSitting === true || entity.pose === "sitting";
    });
    return sittingCat
      ? { kind: "sitting_cat" as const, blocker: { chestPosition, blockerPosition, blockerName: "cat", isPartnerHalf } }
      : null;
  };

  const blocker = blockerAbove(position, false);
  if (blocker !== null) return blocker;
  const partnerPos = findDoubleChestPartnerPosition(bot, position, chestBlock, chestName);
  return partnerPos === undefined ? null : blockerAbove(partnerPos, true);
}

export type ContainerOpenBlocker =
  | (ChestLidBlocker & { readonly kind: "solid_lid" | "sitting_cat" })
  | {
      readonly kind: "shulker_opening";
      readonly blockerPosition: MinecraftBlockPosition;
      readonly blockerName: string;
      readonly facing: MinecraftBlockFace;
    };

export function containerOpenBlocker(
  bot: MinecraftActionBotView,
  position: MinecraftBlockPosition,
  block: unknown
): ContainerOpenBlocker | null {
  const name = blockNameOf(block);
  if (name === null) return null;
  if (name !== "shulker_box" && !name.endsWith("_shulker_box")) {
    const result = findChestLidBlocker(bot, position, block, name, true);
    return result === null ? null : { ...result.blocker, kind: result.kind };
  }

  const direction = blockPropertiesOf(block)?.facing;
  const facing = typeof direction === "string" && Object.hasOwn(FACE_VECTORS, direction)
    ? direction as MinecraftBlockFace
    : "up";
  const offset = FACE_VECTORS[facing];
  const blockerPosition = { x: position.x + offset.x, y: position.y + offset.y, z: position.z + offset.z };
  const adjacent = readBlock(bot, blockerPosition);
  if (adjacent.status !== "observed" || !isRecord(adjacent.block)) return null;
  const { shapes, boundingBox } = adjacent.block;
  const blocked = Array.isArray(shapes)
    ? shapes.some((box: unknown) => {
        if (!Array.isArray(box) || box.length !== 6) return false;
        const bounds: readonly unknown[] = box;
        if (!bounds.every((value) => typeof value === "number")) return false;
        const [x0, y0, z0, x1, y1, z1] = bounds;
        if (!(x1 > x0 && y1 > y0 && z1 > z0)) return false;
        // The lid protrudes halfway into the cell, from the shared face.
        switch (facing) {
          case "up": return y0 < 0.5;
          case "down": return y1 > 0.5;
          case "north": return z1 > 0.5;
          case "south": return z0 < 0.5;
          case "east": return x0 < 0.5;
          case "west": return x1 > 0.5;
        }
      })
    : boundingBox === "block";
  return blocked
    ? { kind: "shulker_opening", blockerPosition, blockerName: blockNameOf(adjacent.block) ?? "solid block", facing }
    : null;
}

export function formatContainerBlockedMessage(
  blockName: string,
  position: MinecraftBlockPosition,
  blocker: ContainerOpenBlocker
): string {
  if (blocker.kind === "solid_lid") return formatChestLidBlockedMessage(blockName, position, blocker);
  const target = `${blockName} at (${position.x},${position.y},${position.z})`;
  if (blocker.kind === "shulker_opening") {
    const { x, y, z } = blocker.blockerPosition;
    return `${target} cannot open because ${blocker.blockerName} at (${x},${y},${z}) blocks its ${blocker.facing} opening`;
  }
  const { x, y, z } = blocker.chestPosition;
  const half = blocker.isPartnerHalf ? ` on its connected half at (${x},${y},${z})` : "";
  return `${target} cannot open because a sitting cat blocks the lid${half}`;
}

export function formatChestLidBlockedMessage(
  chestName: string,
  position: MinecraftBlockPosition,
  blocker: ChestLidBlocker
): string {
  const targetStr = `(${position.x},${position.y},${position.z})`;
  const blockerStr = `(${blocker.blockerPosition.x},${blocker.blockerPosition.y},${blocker.blockerPosition.z})`;
  if (blocker.isPartnerHalf) {
    const partnerStr = `(${blocker.chestPosition.x},${blocker.chestPosition.y},${blocker.chestPosition.z})`;
    return `${chestName} at ${targetStr} cannot open because solid block ${blocker.blockerName} at ${blockerStr} blocks the lid above its connected half at ${partnerStr}`;
  }
  return `${chestName} at ${targetStr} cannot open because solid block ${blocker.blockerName} at ${blockerStr} blocks the lid above it`;
}

function rawWindowOf(value: unknown): RawWindow | null {
  return isRecord(value) ? (value as RawWindow) : null;
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function activeWindowObject(bot: MinecraftActionBotView): object | null {
  if (isRecord(bot.currentWindow)) return bot.currentWindow;
  if (isRecord(bot.inventory)) return bot.inventory;
  return null;
}

export function windowTypeOf(window: unknown): string | null {
  const raw = rawWindowOf(window);
  return raw && typeof raw.type === "string" ? raw.type : null;
}

function windowSlots(window: unknown): readonly unknown[] | null {
  const raw = rawWindowOf(window);
  if (!raw || !Array.isArray(raw.slots)) return null;
  return raw.slots;
}

export function enchantmentNamesOf(enchants: unknown): readonly string[] | null {
  if (!Array.isArray(enchants)) return null;
  const names = enchants.map((entry: unknown) => {
    const raw = typeof entry === "string" ? entry : isRecord(entry) ? entry.name : null;
    return typeof raw === "string" ? raw.trim().replace(/^minecraft:/, "") : null;
  });
  return Object.freeze(names.filter((name): name is string => typeof name === "string" && name.length > 0));
}

export function observedItemOf(value: unknown): MinecraftObservedItem | null {
  if (!isRecord(value)) return null;
  if (typeof value.name !== "string" || value.name.length === 0) return null;
  const count = finite(value.count);
  if (count === null) return null;
  const nbt = nbtHash(value.nbt);
  const customName =
    typeof value.customName === "string" && value.customName.length > 0
      ? value.customName
      : null;
  const potion = potionEffectOf(value);
  const enchantLabels = enchantmentLabelsOf(value.enchants);
  return Object.freeze({
    name: value.name,
    count,
    type: finite(value.type),
    metadata: finite(value.metadata),
    nbtHash: nbt,
    durabilityUsed: finite(value.durabilityUsed),
    maxDurability: finite(value.maxDurability),
    customName,
    ...(potion === null ? {} : { potion }),
    enchants: enchantmentNamesOf(value.enchants),
    ...(enchantLabels !== null && enchantLabels.length > 0 ? { enchantLabels } : {}),
    slot: finite(value.slot),
  });
}

function nbtHash(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = Buffer.isBuffer(value)
    ? value.toString("base64")
    : JSON.stringify(value);
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function itemMatchesConstraint(
  item: MinecraftObservedItem | null,
  constraint: MinecraftItemConstraint
): boolean {
  if (item === null || item.name !== constraint.name) return false;
  if (constraint.count !== undefined && item.count !== constraint.count) {
    return false;
  }
  if (
    constraint.metadata !== undefined &&
    item.metadata !== constraint.metadata
  ) {
    return false;
  }
  if (
    constraint.nbtHash !== undefined &&
    item.nbtHash !== constraint.nbtHash
  ) {
    return false;
  }
  if (
    constraint.durabilityUsed !== undefined &&
    item.durabilityUsed !== constraint.durabilityUsed
  ) {
    return false;
  }
  if (
    constraint.customName !== undefined &&
    item.customName !== constraint.customName
  ) {
    return false;
  }
  if (constraint.potion !== undefined) {
    const expectedPotion = constraint.potion.replace(/^minecraft:/, "").trim();
    if ((item.potion ?? null) !== expectedPotion) return false;
  }
  if (constraint.enchants !== undefined) {
    const observed = item.enchants ?? [];
    if (constraint.enchants.some((id) => !observed.includes(id))) return false;
  }
  return true;
}

export function sameItemState(
  left: MinecraftObservedItem | null,
  right: MinecraftObservedItem | null
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.name === right.name &&
    left.type === right.type &&
    left.metadata === right.metadata &&
    left.nbtHash === right.nbtHash &&
    (left.potion ?? null) === (right.potion ?? null) &&
    left.durabilityUsed === right.durabilityUsed &&
    left.maxDurability === right.maxDurability
  );
}

function sessionFor(
  window: object,
  context: MinecraftWindowContext
): WindowSession {
  const existing = sessions.get(window);
  if (
    existing !== undefined &&
    existing.context.ownerId === context.ownerId &&
    existing.context.sourceEpoch === context.sourceEpoch
  ) {
    return existing;
  }
  const created: WindowSession = {
    sessionId: `minecraft-window:${context.ownerId}:${context.sourceEpoch}:${randomUUID()}`,
    window,
    context,
    revision: 0,
  };
  sessions.set(window, created);
  return created;
}

export function captureWindow(
  bot: MinecraftActionBotView,
  context: MinecraftWindowContext,
  now: number
): MinecraftWindowSnapshot {
  const window = activeWindowObject(bot);
  if (window === null) {
    return Object.freeze({
      ownerId: context.ownerId,
      sessionId: `minecraft-window:${context.ownerId}:${context.sourceEpoch}:closed`,
      windowId: -1,
      windowType: "closed",
      title: null,
      state: "closed",
      sourceEpoch: context.sourceEpoch,
      dimension: context.dimension,
      environmentRevision: context.environmentRevision,
      observedAt: now,
      revision: 0,
      inventoryStart: 0,
      inventoryEnd: 0,
      hotbarStart: 0,
      craftingResultSlot: -1,
      slots: Object.freeze([]),
      playerSlots: Object.freeze([]),
      cursorKnown: false,
      cursor: null,
    });
  }
  const session = sessionFor(window, context);
  session.revision += 1;
  const raw = rawWindowOf(window) ?? {};
  const slots = windowSlots(window);
  const slotObservations: MinecraftWindowSlotObservation[] = [];
  if (slots !== null) {
    for (let index = 0; index < slots.length; index += 1) {
      slotObservations.push(
        Object.freeze({
          namespace: "window" as const,
          slot: index,
          item: observedItemOf(slots[index]),
        })
      );
    }
  }
  const playerSlots = playerSlotObservations(bot, window, slots);
  const cursorKnown = raw !== null && "selectedItem" in raw;
  return Object.freeze({
    ownerId: context.ownerId,
    sessionId: session.sessionId,
    windowId: finite(raw.id) ?? -1,
    windowType: typeof raw.type === "string" ? raw.type : "unknown",
    title: typeof raw.title === "string" ? raw.title : null,
    state: bot.currentWindow !== null && bot.currentWindow !== undefined ? "open" : "inventory",
    sourceEpoch: context.sourceEpoch,
    dimension: context.dimension,
    environmentRevision: context.environmentRevision,
    observedAt: now,
    revision: session.revision,
    inventoryStart: finite(raw.inventoryStart) ?? 0,
    inventoryEnd: finite(raw.inventoryEnd) ?? 0,
    hotbarStart: finite(raw.hotbarStart) ?? 0,
    craftingResultSlot: finite(raw.craftingResultSlot) ?? -1,
    slots: Object.freeze(slotObservations),
    playerSlots: Object.freeze(playerSlots),
    cursorKnown,
    cursor: cursorKnown ? observedItemOf(raw.selectedItem) : null,
  });
}

function playerSlotObservations(
  bot: MinecraftActionBotView,
  window: unknown,
  slots: readonly unknown[] | null
): MinecraftWindowSlotObservation[] {
  if (slots === null) return [];
  const raw = rawWindowOf(window) ?? {};
  const open = rawWindowOf(bot.currentWindow);
  const player = rawWindowOf(bot.inventory);
  const observations: MinecraftWindowSlotObservation[] = [];
  if (open === null) {
    const limit = Math.min(slots.length, 46);
    for (let index = 0; index < limit; index += 1) {
      observations.push(
        Object.freeze({
          namespace: "player" as const,
          slot: index,
          item: observedItemOf(slots[index]),
        })
      );
    }
    return observations;
  }
  const openStart = finite(raw.inventoryStart);
  const openEnd = finite(raw.inventoryEnd);
  const playerStart = finite(player?.inventoryStart);
  const playerEnd = finite(player?.inventoryEnd);
  if (
    openStart === null ||
    openEnd === null ||
    playerStart === null ||
    playerEnd === null
  ) {
    return observations;
  }
  for (let playerSlot = playerStart; playerSlot < playerEnd; playerSlot += 1) {
    const openSlot = openStart + (playerSlot - playerStart);
    if (openSlot < 0 || openSlot >= slots.length || openSlot >= openEnd) continue;
    observations.push(
      Object.freeze({
        namespace: "player" as const,
        slot: playerSlot,
        item: observedItemOf(slots[openSlot]),
      })
    );
  }
  return observations;
}

/**
 * Translates a caller slot reference into the active window's own index.
 * Armor/offhand slots are not part of a container window and stay
 * unaddressable instead of being silently guessed.
 */
export function resolveWindowIndex(
  bot: MinecraftActionBotView,
  window: unknown,
  ref: MinecraftWindowSlotRef
): number | null {
  const slots = windowSlots(window);
  if (slots === null) return null;
  if (ref.namespace === "window") {
    return Number.isInteger(ref.slot) && ref.slot >= 0 && ref.slot < slots.length
      ? ref.slot
      : null;
  }
  const raw = rawWindowOf(window) ?? {};
  const open = rawWindowOf(bot.currentWindow);
  if (open === null) {
    return Number.isInteger(ref.slot) && ref.slot >= 0 && ref.slot < slots.length
      ? ref.slot
      : null;
  }
  const openStart = finite(raw.inventoryStart);
  const openEnd = finite(raw.inventoryEnd);
  const player = rawWindowOf(bot.inventory);
  const playerStart = finite(player?.inventoryStart);
  const playerEnd = finite(player?.inventoryEnd);
  if (
    openStart === null ||
    openEnd === null ||
    playerStart === null ||
    playerEnd === null
  ) {
    return null;
  }
  if (ref.slot < playerStart || ref.slot >= playerEnd) return null;
  const index = openStart + (ref.slot - playerStart);
  return index >= openStart && index < openEnd ? index : null;
}

export const PLAYER_EQUIPMENT_DESTINATIONS: Readonly<
  Record<number, "head" | "torso" | "legs" | "feet" | "off-hand">
> = Object.freeze({
  5: "head",
  6: "torso",
  7: "legs",
  8: "feet",
  45: "off-hand",
});

export function isEquipmentPlayerSlot(ref: MinecraftWindowSlotRef): boolean {
  return ref.namespace === "player" && Object.hasOwn(PLAYER_EQUIPMENT_DESTINATIONS, ref.slot);
}

/**
 * Returns the vanilla Java 1.20.1 player armor slot index (5..8) that accepts
 * `itemName`, or `null` when the item is not wearable in an armor slot.
 */
export function armorSlotIndexForItem(itemName: string): 5 | 6 | 7 | 8 | null {
  if (
    itemName.endsWith("_helmet") ||
    itemName === "turtle_helmet" ||
    itemName === "carved_pumpkin" ||
    itemName.endsWith("_skull") ||
    itemName.endsWith("_head")
  ) {
    return 5;
  }
  if (itemName.endsWith("_chestplate") || itemName === "elytra") {
    return 6;
  }
  if (itemName.endsWith("_leggings")) {
    return 7;
  }
  if (itemName.endsWith("_boots")) {
    return 8;
  }
  return null;
}

/**
 * Reads empty player storage/hotbar slots (9..44) from `bot.inventory.slots`.
 * Returns `null` when the player inventory slots array cannot be read.
 */
export function findEmptyPlayerStorageSlots(
  bot: MinecraftActionBotView,
  limit = 3,
  exclude?: ReadonlySet<number>
): number[] | null {
  const slots = windowSlots(bot.inventory);
  if (slots === null) return null;
  const maxSlot = Math.min(44, slots.length - 1);
  const empty: number[] = [];
  for (let slot = 9; slot <= maxSlot; slot += 1) {
    if (exclude?.has(slot)) continue;
    if (slots[slot] === null) {
      empty.push(slot);
      if (empty.length >= limit) break;
    }
  }
  return empty;
}

/**
 * Produces an actionable factual diagnostic when a caller slot reference is
 * unaddressable in the active or target container/workstation window.
 */
export function describeUnaddressablePlayerSlot(
  bot: MinecraftActionBotView,
  ref: MinecraftWindowSlotRef,
  label: string,
  mode: "source" | "destination",
  windowLabel = "a container window"
): string {
  if (ref.namespace !== "player") {
    return `${label} (${ref.namespace}:${ref.slot}) is not addressable in this window`;
  }
  const dest = PLAYER_EQUIPMENT_DESTINATIONS[ref.slot];
  if (dest !== undefined) {
    const playerSlots = windowSlots(bot.inventory);
    const held = playerSlots !== null && ref.slot < playerSlots.length
      ? observedItemOf(playerSlots[ref.slot])
      : undefined;
    const heldNote = held !== undefined && held !== null ? `, holds ${held.name}` : "";
    const emptySlots = findEmptyPlayerStorageSlots(bot, 3);
    const emptyNote =
      emptySlots === null
        ? ""
        : emptySlots.length > 0
          ? `; empty slots: ${emptySlots.join(", ")}`
          : "; inventory slots 9..44 are full (free a slot first)";
    if (mode === "source") {
      const targetSlot = emptySlots !== null && emptySlots.length > 0 ? emptySlots[0]! : 9;
      const moveHint =
        emptySlots !== null && emptySlots.length === 0
          ? `free a slot in 9..44 first, then unequip via item.equip({ item: "empty", destination: "${dest}" }) or item.transfer to slots 9..44`
          : `unequip it first via item.equip({ item: "empty", destination: "${dest}" }) or item.transfer({ source: { namespace: "player", slot: ${ref.slot} }, destination: { namespace: "player", slot: ${targetSlot} }, count: 1 })${emptyNote}, then retry with that slot`;
      return `${label} player slot ${ref.slot} (equipped ${dest}${heldNote}) is not addressable while ${windowLabel} is open (only player slots 9..44 are exposed); ${moveHint}`;
    }
    return `${label} player slot ${ref.slot} (equipped ${dest}${heldNote}) is not addressable while ${windowLabel} is open; use inventory slots 9..44${emptyNote}`;
  }
  if (ref.slot >= 0 && ref.slot <= 4) {
    return `${label} player slot ${ref.slot} (2x2 crafting grid) is not addressable while ${windowLabel} is open; use inventory slots 9..44`;
  }
  return `${label} player slot ${ref.slot} is not addressable in this window; use inventory slots 9..44`;
}

export function cursorOccupiedMessage(bot: MinecraftActionBotView, cursor: unknown, when: string): string {
  const held = isRecord(cursor) ? cursor : null;
  const name = typeof held?.name === "string" && held.name.length > 0 ? held.name : "items";
  const count = finite(held?.count);
  const fact = `the cursor holds ${name}${count === null ? "" : ` x${count}`} ${when}`;
  const window = activeWindowObject(bot);
  const slots = windowSlots(window);
  for (let slot = 9; slot <= 44; slot += 1) {
    const index = resolveWindowIndex(bot, window, { namespace: "player", slot });
    if (index !== null && slots?.[index] === null) {
      return `${fact}. Clear the cursor via window.click({ slot: { namespace: "player", slot: ${slot} }, button: 0, mode: 0 })`;
    }
  }
  if (bot.currentWindow === null || bot.currentWindow === undefined) {
    const armorSlot = armorSlotIndexForItem(name);
    if (armorSlot !== null) {
      const armorIdx = resolveWindowIndex(bot, window, { namespace: "player", slot: armorSlot });
      if (armorIdx !== null && slots?.[armorIdx] === null) {
        const dest = PLAYER_EQUIPMENT_DESTINATIONS[armorSlot];
        return `${fact}. There are no empty player slots (9..44) visible, but the matching ${dest} armor slot (player:${armorSlot}) is empty; clear the cursor via window.click({ slot: { namespace: "player", slot: ${armorSlot} }, button: 0, mode: 0 })`;
      }
    }
  }
  return `${fact}. There are no empty player slots (9..44) visible. A window.click with button 0, mode 0 can merge into a matching partial stack up to its remaining capacity, or place the items in an empty writable slot in the current window if available.`;
}

export function requireEmptyCursor(
  bot: MinecraftActionBotView,
  operation: string,
  cursor: unknown = rawWindowOf(activeWindowObject(bot))?.selectedItem
): void {
  if (cursor !== null && cursor !== undefined) {
    throw new MinecraftActionRejection("cursor_occupied", cursorOccupiedMessage(bot, cursor, `before ${operation}`));
  }
}

export interface WindowTransaction {
  readonly window: object;
  readonly initial: MinecraftWindowSnapshot;
  readonly clicks: MinecraftWindowClickObservation[];
  click(index: number, button: 0 | 1, mode: 0 | 1 | 2 | 3 | 4): Promise<void>;
  observe(): MinecraftWindowSnapshot;
  itemAt(index: number): MinecraftObservedItem | null | undefined;
  cursor(): MinecraftObservedItem | null | undefined;
  resolve(ref: MinecraftWindowSlotRef): number | null;
  playerSlot(index: number): MinecraftWindowSlotRef;
  sync(): Promise<boolean>;
  evidence(serverSynced: boolean): MinecraftWindowEvidence;
  isActive(): boolean;
}

export function requireWindowTransaction(
  execution: MinecraftActionExecution,
  context: MinecraftWindowContext,
  maxClicks?: number
): WindowTransaction {
  const clickBudget =
    maxClicks !== undefined && Number.isFinite(maxClicks)
      ? Math.min(MAX_TRANSACTION_CLICKS, Math.max(MAX_CLICKS, Math.floor(maxClicks)))
      : MAX_CLICKS;
  const bot = execution.bot;
  const window = activeWindowObject(bot);
  if (window === null) {
    throw new MinecraftActionRejection(
      "window_unavailable",
      "no player inventory or open window is readable"
    );
  }
  if (typeof bot.clickWindow !== "function") {
    throw new MinecraftActionRejection(
      "unsupported",
      "the transport does not support window clicks"
    );
  }
  const capture = () => captureWindow(bot, context, execution.now());
  const initial = capture();
  // Entries stay mutable until evidence is assembled: a click that was sent
  // but interrupted before its confirmation must not disappear from the
  // transaction record.
  const clicks: {
    namespace: "window" | "player";
    slot: number;
    button: 0 | 1;
    mode: 0 | 1 | 2 | 3 | 4;
    at: number;
    confirmed: boolean;
  }[] = [];
  let serverSynced = false;

  const transaction: WindowTransaction = {
    window,
    initial,
    clicks,
    isActive() {
      const open = bot.currentWindow;
      if (open === null || open === undefined) {
        return window === bot.inventory;
      }
      return open === window;
    },
    resolve(ref) {
      return resolveWindowIndex(bot, window, ref);
    },
    playerSlot(index) {
      return { namespace: "player", slot: index };
    },
    observe() {
      return captureWindow(bot, context, execution.now());
    },
    itemAt(index) {
      const slots = windowSlots(window);
      if (slots === null || index < 0 || index >= slots.length) return undefined;
      return observedItemOf(slots[index]);
    },
    cursor() {
      const raw = rawWindowOf(window);
      if (raw === null || !("selectedItem" in raw)) return undefined;
      return observedItemOf(raw.selectedItem);
    },
    async sync() {
      // Mineflayer attaches `_syncWindow` lazily on `inject_allowed` (after
      // `createBot` returns), so fall back to `_syncWindow` at call time if the
      // `syncWindow` alias was not wired before plugin injection completed.
      const sdkInternals = bot as {
        readonly syncWindow?: (target: unknown) => Promise<void>;
        readonly _syncWindow?: (target: unknown) => Promise<void>;
      };
      const syncFn =
        typeof sdkInternals.syncWindow === "function"
          ? sdkInternals.syncWindow
          : typeof sdkInternals._syncWindow === "function"
            ? sdkInternals._syncWindow
            : null;
      if (syncFn === null) return false;
      execution.checkContext();
      await wrapperWithSignal(execution, () => syncFn.call(bot, window));
      serverSynced = true;
      return true;
    },
    async click(index, button, mode) {
      if (!transaction.isActive()) {
        if (clicks.length > 0) {
          throw new MinecraftActionInterruption(
            "environment_changed",
            "the window changed after this transaction had already clicked"
          );
        }
        throw new MinecraftActionRejection(
          "window_changed",
          "the window this transaction started in is no longer active"
        );
      }
      if (clicks.length >= clickBudget) {
        throw new MinecraftActionInterruption(
          "timeout",
          `the transaction exceeded its ${clickBudget} click budget`
        );
      }
      execution.checkContext();
      const observation = {
        namespace: "window" as const,
        slot: index,
        button,
        mode,
        at: execution.now(),
        confirmed: false,
      };
      // Record before the call: an interrupted in-flight click may already
      // have reached the server.
      clicks.push(observation);
      await wrapperWithSignal(execution, () =>
        bot.clickWindow?.(index, button, mode)
      );
      observation.confirmed = true;
    },
    evidence(afterSync) {
      const after = captureWindow(bot, context, execution.now());
      const residue: MinecraftWindowSlotObservation[] = [];
      const raw = rawWindowOf(window) ?? {};
      const inventoryStart = finite(raw.inventoryStart) ?? after.inventoryStart;
      for (let index = 0; index < inventoryStart; index += 1) {
        const item = observedItemOf(windowSlots(window)?.[index]);
        if (item !== null) {
          residue.push(
            Object.freeze({ namespace: "window" as const, slot: index, item })
          );
        }
      }
      return Object.freeze({
        sessionId: after.sessionId,
        windowId: after.windowId,
        windowType: after.windowType,
        before: initial,
        after,
        clicks: Object.freeze(
          clicks.map((click) => Object.freeze({ ...click }))
        ),
        serverSynced: afterSync ?? serverSynced,
        cursorResidue: after.cursor,
        residue: Object.freeze(residue),
      });
    },
  };
  return transaction;
}

async function wrapperWithSignal(
  execution: MinecraftActionExecution,
  start: () => Promise<unknown> | unknown,
  operation?: "open_window"
): Promise<void> {
  const signal = execution.signal;
  if (signal.aborted) {
    throw new MinecraftActionInterruption(
      execution.abortCause() ?? "aborted",
      "the action was interrupted"
    );
  }
  const promise = Promise.resolve(execution.runSdk(start, operation));
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(
        new MinecraftActionInterruption(
          execution.abortCause() ?? "aborted",
          "the action was interrupted"
        )
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

export interface OpenContainerResult {
  readonly transaction: WindowTransaction;
  readonly binding: OpenContainerBinding;
}

export interface ObservedStationMatch extends MinecraftBlockPosition {
  readonly eyeDistance: number;
}

export function findNearestObservedStationBlock(
  bot: MinecraftActionBotView,
  expectedBlock: string,
  radius = 6,
  excludePos?: MinecraftBlockPosition
): ObservedStationMatch | null {
  const eye = selfEyePosition(bot);
  if (eye === null || typeof bot.blockAt !== "function") return null;
  const minX = Math.ceil(eye.x - radius - 0.5);
  const maxX = Math.floor(eye.x + radius - 0.5);
  const minY = Math.ceil(eye.y - radius - 0.5);
  const maxY = Math.floor(eye.y + radius - 0.5);
  const minZ = Math.ceil(eye.z - radius - 0.5);
  const maxZ = Math.floor(eye.z + radius - 0.5);
  let nearest: ObservedStationMatch | null = null;
  for (let x = minX; x <= maxX; x++) {
    for (let y = minY; y <= maxY; y++) {
      for (let z = minZ; z <= maxZ; z++) {
        if (excludePos?.x === x && excludePos.y === y && excludePos.z === z) continue;
        const eyeDistance = distance(eye, { x: x + 0.5, y: y + 0.5, z: z + 0.5 });
        if (eyeDistance > radius || (nearest !== null && eyeDistance >= nearest.eyeDistance)) continue;
        const read = readBlock(bot, { x, y, z });
        if (read.status === "observed" && blockNameOf(read.block) === expectedBlock) {
          nearest = { x, y, z, eyeDistance };
        }
      }
    }
  }
  return nearest;
}

export function stationMismatchHint(bot: MinecraftActionBotView, target: MinecraftContainerTarget): string {
  const near = findNearestObservedStationBlock(bot, target.expectedBlock, 6, target.position);
  return near === null
    ? ""
    : `; nearest observed ${target.expectedBlock} within 6m is at (${near.x},${near.y},${near.z}) (${near.eyeDistance.toFixed(2)}m from eye)`;
}

export function validateContainerOpenPreflight(
  bot: MinecraftActionBotView,
  target: MinecraftContainerTarget,
  opener?: (block: unknown) => Promise<unknown>
): { readonly block: unknown; readonly name: string; readonly open: (block: unknown) => Promise<unknown> } {
  const open = opener ?? bot.openBlock?.bind(bot);
  if (typeof open !== "function") {
    throw new MinecraftActionRejection(
      "unsupported",
      "the transport does not support opening this window"
    );
  }
  requireEmptyCursor(bot, "opening another window");
  const read = readBlock(bot, target.position);
  if (read.status === "not_loaded") {
    throw new MinecraftActionRejection(
      "target_not_loaded",
      `block (${target.position.x},${target.position.y},${target.position.z}) is not loaded`
    );
  }
  if (read.status === "unknown") {
    throw new MinecraftActionRejection("target_unreadable", read.diagnostic);
  }
  const name = blockNameOf(read.block);
  if (name !== target.expectedBlock) {
    throw new MinecraftActionRejection(
      "target_mismatch",
      `block is ${name ?? "unknown"}, expected ${target.expectedBlock} at (${target.position.x},${target.position.y},${target.position.z})${stationMismatchHint(bot, target)}`
    );
  }
  const eye = selfEyePosition(bot);
  const center = {
    x: target.position.x + 0.5,
    y: target.position.y + 0.5,
    z: target.position.z + 0.5,
  };
  const dist = eye === null ? null : distance(eye, center);
  if (dist !== null && dist > MAX_CONTAINER_REACH) {
    const feet = selfPosition(bot);
    const player = feet === null ? "" : `player feet (${feet.x},${feet.y},${feet.z}), `;
    throw new MinecraftActionRejection(
      "out_of_reach",
      `the ${target.expectedBlock} at (${target.position.x},${target.position.y},${target.position.z}) is ${dist.toFixed(2)} blocks from eye, beyond the ${MAX_CONTAINER_REACH}-block interaction reach; ${player}${dist.toFixed(2)}m > ${MAX_CONTAINER_REACH}m`
    );
  }
  const blocker = containerOpenBlocker(bot, target.position, read.block);
  if (blocker !== null) {
    throw new MinecraftActionRejection(
      "container_blocked",
      formatContainerBlockedMessage(name, target.position, blocker)
    );
  }
  return { block: read.block, name, open };
}

export async function openContainer(
  execution: MinecraftActionExecution,
  context: MinecraftWindowContext,
  target: MinecraftContainerTarget,
  acceptsType: (type: string) => boolean,
  opener?: (block: unknown) => Promise<unknown>,
  maxClicks?: number
): Promise<OpenContainerResult> {
  const bot = execution.bot;
  const { block: targetBlock, name, open } = validateContainerOpenPreflight(bot, target, opener);

  // If a prior container window is still open and the cursor is empty, close it
  // cleanly before opening the caller's requested container so stale windows
  // cannot trap subsequent station or crafting calls.
  if (bot.currentWindow !== null && bot.currentWindow !== undefined) {
    const closed = await closeIfActive(execution, bot.currentWindow);
    if (!closed && bot.currentWindow !== null && bot.currentWindow !== undefined) {
      throw new MinecraftActionRejection(
        "window_already_open",
        "a window is already open and could not be closed"
      );
    }
  }

  try {
    await wrapperWithSignal(execution, () => open(targetBlock), "open_window");
  } catch (error) {
    if (error instanceof MinecraftActionInterruption || error instanceof MinecraftActionRejection) throw error;

    const { x, y, z } = target.position;
    const afterRead = readBlock(bot, target.position);
    const actual = afterRead.status === "observed" ? blockNameOf(afterRead.block) ?? "unknown" : afterRead.status;
    if (afterRead.status !== "observed" || actual !== name) {
      throw new MinecraftActionRejection(
        "target_mismatch",
        `block is ${actual} after the window open failed, expected ${name} at (${x},${y},${z})`
      );
    }
    const afterBlocker = containerOpenBlocker(bot, target.position, afterRead.block);
    if (afterBlocker !== null) {
      throw new MinecraftActionRejection(
        "container_blocked",
        formatContainerBlockedMessage(name, target.position, afterBlocker)
      );
    }
    const detail = describeError(error);
    if (/windowOpen.*timeout|did not fire within timeout/i.test(detail)) {
      throw new MinecraftActionRejection(
        "window_unavailable",
        `the server did not open the ${name} window at (${x},${y},${z}) before timeout (possible lid or entity obstruction, blocked line of sight, server protection, or server lag). ${detail}`
      );
    }
    throw error;
  }
  const opened = bot.currentWindow;
  if (!isRecord(opened)) {
    throw new MinecraftActionRejection(
      "window_unavailable",
      "the server did not open a window for the container"
    );
  }
  const type = windowTypeOf(opened);
  if (type === null || !acceptsType(type)) {
    // Close only the window this action opened; a later holder is unaffected.
    await closeIfActive(execution, opened);
    const stationHint =
      type === "minecraft:furnace" ||
      type === "minecraft:blast_furnace" ||
      type === "minecraft:smoker"
        ? " (use furnace.operate for furnaces)"
        : type === "minecraft:brewing_stand"
          ? " (use brewing.operate for brewing stands)"
          : "";
    throw new MinecraftActionRejection(
      "unexpected_window",
      `opened window type ${type ?? "unknown"} is not the requested container${stationHint}`
    );
  }
  const transaction = requireWindowTransaction(execution, context, maxClicks);
  const partnerPosition =
    transaction.initial.inventoryStart === DOUBLE_CHEST_SLOT_COUNT
      ? findDoubleChestPartnerPosition(bot, target.position, targetBlock, name)
      : undefined;
  const binding: OpenContainerBinding = Object.freeze({
    target: Object.freeze({ position: target.position, expectedBlock: name }),
    blockName: name,
    ...(partnerPosition === undefined ? {} : { partnerPosition }),
  });
  openContainerBindings.set(transaction.window, binding);
  return { transaction, binding };
}

export function containerFactOf(
  snapshot: MinecraftWindowSnapshot,
  target: MinecraftContainerTarget,
  blockName: string,
  context: MinecraftWindowContext
): MinecraftContainerFact {
  const slots = snapshot.slots.filter((slot) => slot.slot < snapshot.inventoryStart);
  return Object.freeze({
    worldIdentity: context.worldIdentity,
    worldGeneration: context.worldGeneration,
    dimension: context.dimension,
    sourceEpoch: context.sourceEpoch,
    position: target.position,
    blockName,
    observedAt: snapshot.observedAt,
    stale: false,
    confirmedEmpty: slots.every((slot) => slot.item === null),
    slots: Object.freeze(slots),
  });
}

/**
 * Emit Mineflayer's window-level `'close'` event so plugin listeners attached
 * via `window.once('close', ...)` (such as `openFurnace`'s `craft_progress_bar`
 * listener on `bot._client`) are detached even when closed via `bot.closeWindow`
 * or a server-driven `close_window` packet.
 */
export function emitWindowClose(window: unknown): void {
  if (isRecord(window) && typeof window.emit === "function") {
    try {
      (window.emit as (event: string) => unknown)("close");
    } catch {
      // Best-effort listener cleanup.
    }
  }
}

export async function closeIfActive(
  execution: MinecraftActionExecution,
  window: unknown
): Promise<boolean> {
  const bot = execution.bot;
  if (bot.currentWindow !== window) {
    emitWindowClose(window);
    return false;
  }
  const task = (): Promise<unknown> | unknown => {
    if (typeof bot.closeWindow === "function") {
      return bot.closeWindow(window);
    }
    if (isRecord(window) && typeof window.close === "function") {
      return (window.close as () => unknown)();
    }
    throw new MinecraftActionRejection(
      "unsupported",
      "the transport cannot close a window"
    );
  };
  try {
    if (execution.signal.aborted) {
      // The permit is already revoked; a bounded cleanup may still send the
      // close packet for the window this action opened.
      execution.runCleanup(["close_window", "window_click"], task);
    } else {
      await wrapperWithSignal(execution, task);
    }
  } catch {
    return false;
  }
  const closed = bot.currentWindow === null || bot.currentWindow === undefined;
  if (closed) emitWindowClose(window);
  return closed;
}

