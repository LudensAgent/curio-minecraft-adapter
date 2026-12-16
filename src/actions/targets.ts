/**
 * Read-only target helpers for B05 actions.
 *
 * Every helper returns a bounded fact or a sentinel (`null`, `"unknown"`).
 * A missing chunk is not air; an unreadable inventory is not empty.
 */

import { createHash } from "node:crypto";

import { Vec3 } from "vec3";

import { readMountedVehicle, type MinecraftBlockPosition } from "../perception/snapshot.ts";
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
  // Vanilla Java 1.20.1 plants that placement replaces; kelp is not replaceable.
  "seagrass",
  "tall_seagrass",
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
  "soul_torch", "soul_wall_torch", "redstone_torch", "redstone_wall_torch",
  "dead_bush", "seagrass", "tall_seagrass", "kelp", "kelp_plant",
  "glow_lichen", "hanging_roots", "spore_blossom", "sugar_cane",
  "cobweb", "snow", "fire", "soul_fire",
  "redstone_wire", "tripwire", "tripwire_hook", "lever",
  "rail", "powered_rail", "detector_rail", "activator_rail",
  "brown_mushroom", "red_mushroom", "crimson_fungus", "warped_fungus",
  "crimson_roots", "warped_roots", "nether_sprouts",
  "wheat", "carrots", "potatoes", "beetroots", "sweet_berry_bush",
  "cave_vines", "cave_vines_plant", "twisting_vines", "twisting_vines_plant",
  "weeping_vines", "weeping_vines_plant", "sculk_vein", "pink_petals",
  "dandelion", "poppy", "blue_orchid", "allium", "azure_bluet",
  "red_tulip", "orange_tulip", "white_tulip", "pink_tulip",
  "oxeye_daisy", "cornflower", "lily_of_the_valley", "wither_rose", "torchflower",
  "sunflower", "lilac", "rose_bush", "peony", "pitcher_plant",
]);

export function isPassableHitBlock(blockName: string): boolean {
  return PASSABLE_HIT_BLOCKS.has(blockName) || /_(?:sapling|carpet|button|pressure_plate|sign|banner)$/.test(blockName);
}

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

/** Overlap with a standing body's 0.60 by 1.80 block bounding box. */
export function bodyOverlapsCell(feet: MinecraftActionVec3, position: MinecraftBlockPosition): boolean {
  return (
    feet.x + 0.3 > position.x &&
    feet.x - 0.3 < position.x + 1 &&
    feet.z + 0.3 > position.z &&
    feet.z - 0.3 < position.z + 1 &&
    feet.y + 1.8 > position.y &&
    feet.y < position.y + 1
  );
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
  | { readonly known: true; readonly item: (MinecraftActionBotItem & { readonly name: string }) | null }
  | { readonly known: false };

/** Distinguishes an empty main hand from a transport without hand readback. */
export function handReadback(bot: MinecraftActionBotView): MinecraftHandReadback {
  const held = bot.heldItem;
  if (held === undefined) return { known: false };
  if (held === null) return { known: true, item: null };
  if (!isRecord(held) || typeof held.name !== "string") return { known: false };
  return { known: true, item: held as typeof held & { readonly name: string } };
}

const WOOD_SUFFIXES: readonly string[] = [
  "_log",
  "_wood",
  "_stem",
  "_hyphae",
  "_planks",
  "_slab",
  "_stairs",
  "_fence",
  "_fence_gate",
  "_door",
  "_trapdoor",
  "_button",
  "_pressure_plate",
  "_sign",
  "_hanging_sign",
  "_mosaic",
];

const WOOD_PREFIXES: readonly string[] = [
  "oak_",
  "spruce_",
  "birch_",
  "jungle_",
  "acacia_",
  "dark_oak_",
  "mangrove_",
  "cherry_",
  "bamboo_",
  "crimson_",
  "warped_",
];

const AXE_BLOCKS: ReadonlySet<string> = new Set([
  "bookshelf",
  "chest",
  "barrel",
  "crafting_table",
  "fletching_table",
  "cartography_table",
  "smithing_table",
  "loom",
  "lectern",
  "composter",
  "note_block",
  "jukebox",
  "beehive",
  "bee_nest",
  "melon",
  "pumpkin",
  "mangrove_roots",
  "ladder",
  "carved_pumpkin",
  "jack_o_lantern",
  "campfire",
  "soul_campfire",
]);

const PICKAXE_BLOCKS: ReadonlySet<string> = new Set([
  "stone",
  "cobblestone",
  "deepslate",
  "cobbled_deepslate",
  "granite",
  "diorite",
  "andesite",
  "tuff",
  "calcite",
  "basalt",
  "blackstone",
  "obsidian",
  "crying_obsidian",
  "netherrack",
  "end_stone",
  "netherite_block",
  "iron_block",
  "gold_block",
  "copper_block",
  "coal_block",
  "raw_iron_block",
  "raw_copper_block",
  "raw_gold_block",
  "amethyst_block",
  "diamond_block",
  "emerald_block",
  "redstone_block",
  "lapis_block",
  "furnace",
  "blast_furnace",
  "stone_bricks",
  "bricks",
  "mossy_cobblestone",
  "smooth_stone",
  "sandstone",
  "red_sandstone",
  "quartz_block",
  "prismarine",
  "terracotta",
  "glazed_terracotta",
  "concrete",
  "iron_bars",
  "rail",
  "anvil",
  "enchanting_table",
  "brewing_stand",
  "cauldron",
  "spawner",
  "magma_block",
  "nether_bricks",
  "nether_brick_fence",
  "purpur_block",
  "smoker",
  "stonecutter",
  "grindstone",
  "chain",
  "lantern",
  "soul_lantern",
  "hopper",
  "dispenser",
  "dropper",
  "observer",
  "piston",
  "sticky_piston",
  "bell",
]);

const SHOVEL_BLOCKS: ReadonlySet<string> = new Set([
  "dirt",
  "coarse_dirt",
  "rooted_dirt",
  "grass_block",
  "podzol",
  "mycelium",
  "farmland",
  "dirt_path",
  "sand",
  "red_sand",
  "gravel",
  "clay",
  "snow",
  "snow_block",
  "soul_sand",
  "soul_soil",
  "mud",
  "muddy_mangrove_roots",
]);

const SHEARS_BLOCKS: ReadonlySet<string> = new Set(["cobweb"]);

const HOE_BLOCKS: ReadonlySet<string> = new Set([
  "sponge",
  "wet_sponge",
  "sculk",
  "sculk_catalyst",
  "sculk_shrieker",
  "sculk_sensor",
  "calibrated_sculk_sensor",
  "hay_block",
  "target",
  "dried_kelp_block",
  "nether_wart_block",
  "warped_wart_block",
  "shroomlight",
  "moss_block",
]);

const DIAMOND_TIER_BLOCKS: ReadonlySet<string> = new Set([
  "obsidian",
  "crying_obsidian",
  "ancient_debris",
  "netherite_block",
]);

const IRON_TIER_BLOCKS: ReadonlySet<string> = new Set([
  "gold_block",
  "diamond_block",
  "emerald_block",
  "raw_gold_block",
]);

const STONE_TIER_BLOCKS: ReadonlySet<string> = new Set([
  "iron_block",
  "copper_block",
  "lapis_block",
  "raw_iron_block",
  "raw_copper_block",
]);

const IRON_TIER_SUFFIXES: readonly string[] = [
  "diamond_ore",
  "deepslate_diamond_ore",
  "emerald_ore",
  "deepslate_emerald_ore",
  "gold_ore",
  "deepslate_gold_ore",
  "nether_gold_ore",
  "redstone_ore",
  "deepslate_redstone_ore",
];

const STONE_TIER_SUFFIXES: readonly string[] = [
  "iron_ore",
  "deepslate_iron_ore",
  "copper_ore",
  "deepslate_copper_ore",
  "lapis_ore",
  "deepslate_lapis_ore",
];

const TIER_ORDER: Readonly<Record<string, number>> = Object.freeze({
  none: 0,
  wooden: 1,
  golden: 1,
  stone: 2,
  iron: 3,
  diamond: 4,
  netherite: 5,
});

type ToolRequirement = {
  readonly toolClass: "pickaxe" | "axe" | "shovel" | "hoe" | "shears" | "none";
  readonly minimumTier: "none" | "wooden" | "stone" | "iron" | "diamond" | "netherite";
};

export function toolRequirementFor(block: string): ToolRequirement | null {
  const bare = block.startsWith("minecraft:") ? block.slice("minecraft:".length) : block;
  const unstripped = bare.startsWith("stripped_") ? bare.slice("stripped_".length) : bare;
  if (SHEARS_BLOCKS.has(bare)) return { toolClass: "shears", minimumTier: "none" };
  if (bare.includes("leaves") || bare.endsWith("_wool")) {
    return { toolClass: "shears", minimumTier: "none" };
  }
  const woodPrefixed =
    WOOD_PREFIXES.some((prefix) => unstripped.startsWith(prefix)) &&
    WOOD_SUFFIXES.some((suffix) => unstripped.endsWith(suffix));
  if (woodPrefixed || unstripped === "bamboo_block" || AXE_BLOCKS.has(bare)) {
    return { toolClass: "axe", minimumTier: "none" };
  }
  if (SHOVEL_BLOCKS.has(bare)) return { toolClass: "shovel", minimumTier: "none" };
  if (DIAMOND_TIER_BLOCKS.has(bare)) {
    return { toolClass: "pickaxe", minimumTier: "diamond" };
  }
  if (IRON_TIER_BLOCKS.has(bare)) {
    return { toolClass: "pickaxe", minimumTier: "iron" };
  }
  if (
    STONE_TIER_BLOCKS.has(bare) ||
    (bare.includes("copper") && (bare.endsWith("_stairs") || bare.endsWith("_slab") ||
      bare.startsWith("cut_copper") || bare.endsWith("_cut_copper")))
  ) {
    return { toolClass: "pickaxe", minimumTier: "stone" };
  }
  if (IRON_TIER_SUFFIXES.some((suffix) => bare === suffix || bare.endsWith(`_${suffix}`))) {
    return { toolClass: "pickaxe", minimumTier: "iron" };
  }
  if (STONE_TIER_SUFFIXES.some((suffix) => bare === suffix || bare.endsWith(`_${suffix}`))) {
    return { toolClass: "pickaxe", minimumTier: "stone" };
  }
  if (bare.endsWith("_ore") || bare === "coal_ore" || bare === "deepslate_coal_ore") {
    return { toolClass: "pickaxe", minimumTier: "wooden" };
  }
  if (
    PICKAXE_BLOCKS.has(bare) ||
    bare.endsWith("_stone") ||
    bare.endsWith("_bricks") ||
    bare.endsWith("_terracotta") ||
    bare.endsWith("_stairs") ||
    bare.endsWith("_slab") ||
    bare.endsWith("_wall") ||
    bare.startsWith("deepslate_") ||
    bare.startsWith("quartz_")
  ) {
    return { toolClass: "pickaxe", minimumTier: "wooden" };
  }
  if (HOE_BLOCKS.has(bare)) {
    return { toolClass: "hoe", minimumTier: "none" };
  }
  // Unclassified blocks stay unknown instead of being reported as "no tool".
  return null;
}

export function heldMatchesToolClass(itemName: string, toolClass: ToolRequirement["toolClass"]): boolean {
  const heldName = itemName.startsWith("minecraft:") ? itemName.slice("minecraft:".length) : itemName;
  if (toolClass === "none") return true;
  if (toolClass === "shears") return heldName === "shears";
  return heldName.endsWith(`_${toolClass}`) || heldName === toolClass;
}

export function heldMatchesToolRequirement(
  itemName: string,
  required: ToolRequirement
): boolean {
  if (required.toolClass === "none") return true;
  if (!heldMatchesToolClass(itemName, required.toolClass)) return false;
  if (required.minimumTier === "none") return true;
  const heldName = itemName.startsWith("minecraft:") ? itemName.slice("minecraft:".length) : itemName;
  const tierName = required.toolClass === "shears" ? "iron" : heldName.split("_")[0];
  const heldTier = TIER_ORDER[tierName] ?? 0;
  return heldTier >= (TIER_ORDER[required.minimumTier] ?? 0);
}

const INSTANT_MINE_BLOCKS: ReadonlySet<string> = new Set([
  "grass", "short_grass", "tall_grass", "fern", "large_fern", "dead_bush",
  "torch", "wall_torch", "soul_torch", "soul_wall_torch", "redstone_torch",
  "redstone_wall_torch", "fire", "soul_fire", "sugar_cane", "wheat", "carrots",
  "potatoes", "beetroots", "nether_wart", "redstone_wire", "tripwire",
  "slime_block", "honey_block", "tnt", "scaffolding", "spore_blossom", "pink_petals",
  "crimson_roots", "warped_roots", "nether_sprouts", "hanging_roots",
  "dandelion", "poppy", "blue_orchid", "allium", "azure_bluet", "oxeye_daisy",
  "cornflower", "lily_of_the_valley", "wither_rose", "torchflower",
  "lily_pad", "sweet_berry_bush", "sunflower", "lilac", "rose_bush", "peony",
  "pitcher_plant", "seagrass", "tall_seagrass", "kelp", "kelp_plant",
  "cave_vines", "cave_vines_plant", "twisting_vines", "twisting_vines_plant",
  "weeping_vines", "weeping_vines_plant", "sculk_vein",
]);

const SHEARS_WEAR_BLOCKS: ReadonlySet<string> = new Set([
  "grass", "short_grass", "tall_grass", "fern", "large_fern", "dead_bush",
  "tripwire", "cobweb", "vine", "glow_lichen", "seagrass",
]);

/** Vanilla Java 1.20.1 durability cost before modifiers such as Unbreaking. */
export function vanillaBlockMineDurabilityCost(itemName: string, blockName: string): number {
  const item = itemName.startsWith("minecraft:") ? itemName.slice("minecraft:".length) : itemName;
  const block = blockName.startsWith("minecraft:") ? blockName.slice("minecraft:".length) : blockName;
  if (item === "shears") {
    return SHEARS_WEAR_BLOCKS.has(block) || block.endsWith("_leaves") || block.endsWith("_wool") ? 1 : 0;
  }
  if (INSTANT_MINE_BLOCKS.has(block) || /_(sapling|mushroom|fungus|tulip)$/.test(block)) return 0;
  if (/_(pickaxe|axe|shovel|hoe)$/.test(item)) return 1;
  return item.endsWith("_sword") || item === "trident" ? 2 : 0;
}

type ObservedInventoryTool = { readonly name: string; readonly slot: number | null };

export function matchingInventoryTools(
  candidates: readonly ObservedInventoryTool[],
  required: ToolRequirement
): ObservedInventoryTool[] {
  const slotRank = (slot: number | null): number => slot === null ? 45 : slot >= 36 ? slot - 36 : slot;
  const seen = new Set<string>();
  return candidates
    .filter(({ name, slot }) =>
      (slot === null || (Number.isInteger(slot) && slot >= 9 && slot <= 44)) &&
      heldMatchesToolRequirement(name, required))
    .sort((a, b) => slotRank(a.slot) - slotRank(b.slot))
    .filter(({ name, slot }) => {
      const key = `${name}:${slot ?? "?"}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 3);
}

export function observeInventoryToolsForRequirement(
  bot: MinecraftActionBotView,
  required: ToolRequirement
): ObservedInventoryTool[] {
  const candidates = (inventoryItems(bot) ?? []).flatMap((item) =>
    typeof item.name === "string" ? [{ name: item.name, slot: itemSlotOf(item) }] : []
  );
  return matchingInventoryTools(candidates, required);
}

export type HighTierPickaxeName = "iron" | "diamond" | "netherite";
export type LowTierPickaxeName = "wooden" | "stone";

export interface HighTierPickaxeOverkill {
  readonly heldTier: HighTierPickaxeName;
  readonly minimumTier: LowTierPickaxeName;
}

export interface ObservedPickaxeCandidate {
  readonly name: string;
  readonly slot: number | null;
  readonly durabilityRemaining?: number | null;
  readonly maxDurability?: number | null;
}

/**
 * Pure factual lookup: returns non-null when an iron/diamond/netherite pickaxe
 * mines a pickaxe-class block that is already harvestable by a wooden or stone
 * pickaxe. Never selects or switches tools.
 */
export function highTierPickaxeOverkillForBlock(
  itemName: string,
  blockName: string
): HighTierPickaxeOverkill | null {
  const bareItem = itemName.startsWith("minecraft:") ? itemName.slice("minecraft:".length) : itemName;
  let heldTier: HighTierPickaxeName | null = null;
  if (bareItem === "iron_pickaxe") heldTier = "iron";
  else if (bareItem === "diamond_pickaxe") heldTier = "diamond";
  else if (bareItem === "netherite_pickaxe") heldTier = "netherite";
  if (heldTier === null) return null;
  const required = toolRequirementFor(blockName);
  if (required === null || required.toolClass !== "pickaxe") return null;
  if (required.minimumTier !== "wooden" && required.minimumTier !== "stone") return null;
  return { heldTier, minimumTier: required.minimumTier };
}

export function formatLowerTierPickaxes(
  candidates: readonly ObservedPickaxeCandidate[],
  heldTier: HighTierPickaxeName,
  minimumTier: LowTierPickaxeName
): string[] {
  const heldRank = TIER_ORDER[heldTier] ?? 0;
  const minRank = TIER_ORDER[minimumTier] ?? 0;
  const slotRank = (slot: number | null): number => (slot === null ? 45 : slot >= 36 ? slot - 36 : slot);
  const eligible = candidates
    .filter(({ name, slot }) => {
      if (slot !== null && (!Number.isInteger(slot) || slot < 9 || slot > 44)) return false;
      const bare = name.startsWith("minecraft:") ? name.slice("minecraft:".length) : name;
      if (!bare.endsWith("_pickaxe") || bare === "golden_pickaxe") return false;
      const tier = bare.slice(0, -"_pickaxe".length);
      const rank = TIER_ORDER[tier] ?? 0;
      return rank >= minRank && rank < heldRank;
    })
    .sort((left, right) => {
      const lr = left.durabilityRemaining ?? -1;
      const rr = right.durabilityRemaining ?? -1;
      if (lr !== rr) return rr - lr;
      return slotRank(left.slot) - slotRank(right.slot);
    });
  const seen = new Set<string>();
  const formatted: string[] = [];
  for (const entry of eligible) {
    const key = `${entry.name}:${entry.slot ?? "?"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const bare = entry.name.startsWith("minecraft:") ? entry.name.slice("minecraft:".length) : entry.name;
    const slotText = entry.slot === null ? "" : ` slot ${entry.slot}`;
    const durText =
      typeof entry.durabilityRemaining === "number" &&
      typeof entry.maxDurability === "number" &&
      entry.maxDurability > 0
        ? ` (${entry.durabilityRemaining}/${entry.maxDurability})`
        : "";
    formatted.push(`${bare}${slotText}${durText}`);
    if (formatted.length >= 3) break;
  }
  return formatted;
}

export function formatOverTierPickaxeWearFact(options: {
  readonly toolName: string;
  readonly heldTier: HighTierPickaxeName;
  readonly minimumTier: LowTierPickaxeName;
  readonly wearCount: number;
  readonly blockScope: string;
  readonly remainingDurability: number | null;
  readonly maxDurability: number | null;
  readonly lowerTierPickaxes: readonly string[];
}): string | null {
  if (
    options.wearCount <= 0 ||
    (options.lowerTierPickaxes.length === 0 &&
      options.heldTier !== "diamond" &&
      options.heldTier !== "netherite")
  ) {
    return null;
  }
  const durText =
    options.remainingDurability !== null &&
    options.maxDurability !== null &&
    options.maxDurability > 0
      ? `, ${options.remainingDurability}/${options.maxDurability} left`
      : "";
  const lowerClause =
    options.lowerTierPickaxes.length > 0
      ? `; lower-tier pickaxe in inventory: ${options.lowerTierPickaxes.join(", ")}`
      : "";
  return `used ${options.toolName} (-${options.wearCount} dur${durText}) on ${options.blockScope} harvestable by ${options.minimumTier}_pickaxe+${lowerClause}`;
}

/** Vanilla Java 1.20.1 loot rules, independent of whether a drop was observed. */
export function shearsHarvestNote(block: string): string | null {
  const guidance = 'for non-shear drops where available, pass tool: { item: "empty" } or a non-shears item';
  if (block.endsWith("_leaves")) {
    return `shears harvest the ${block} block itself and suppress non-shear drops such as saplings or apples; ${guidance}`;
  }
  switch (block) {
    case "grass":
    case "fern":
      return `shears harvest the ${block} block itself and suppress wheat seed drops; ${guidance}`;
    case "tall_grass":
    case "large_fern":
      return `shears harvest two ${block === "tall_grass" ? "grass" : "fern"} items from ${block} and suppress wheat seed drops; ${guidance}`;
    case "dead_bush":
      return `shears harvest the dead_bush block itself and suppress stick drops; ${guidance}`;
    case "vine":
    case "seagrass":
    case "glow_lichen":
    case "hanging_roots":
      return `shears harvest the ${block} block itself`;
    case "tall_seagrass":
      return "shears harvest two seagrass items from tall_seagrass";
    default:
      return null;
  }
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
  const mountedPosition = readMountedVehicle(bot)?.position ?? null;
  if (mountedPosition !== null) return mountedPosition;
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
          y: Math.floor(feet.y + 0.15) - 1,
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
  const position = selfPosition(bot);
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

export type CellLookupState = "solid" | "non_solid" | "not_loaded";

export type CellSealabilityResult =
  | { readonly placeable: true }
  | { readonly placeable: false; readonly reason: "unknown" }
  | {
      readonly placeable: false;
      readonly reason:
        | "body_overlap"
        | "out_of_reach"
        | "no_solid_support"
        | "no_visible_face";
    };

const SEAL_FACE_SAMPLE_UV: readonly (readonly [number, number])[] = Object.freeze([
  [0.5, 0.5],
  [0.15, 0.15],
  [0.15, 0.85],
  [0.85, 0.15],
  [0.85, 0.85],
]);

const SEAL_FACE_ORDER: readonly MinecraftBlockFace[] = Object.freeze([
  "up",
  "north",
  "south",
  "east",
  "west",
  "down",
]);

function isSealRayClear(
  origin: MinecraftActionVec3,
  targetPoint: MinecraftActionVec3,
  targetCell: MinecraftBlockPosition,
  lookup: (pos: MinecraftBlockPosition) => CellLookupState
): boolean {
  const dx = targetPoint.x - origin.x;
  const dy = targetPoint.y - origin.y;
  const dz = targetPoint.z - origin.z;
  if (Math.hypot(dx, dy, dz) < 1e-6) return true;
  let vx = Math.floor(origin.x);
  let vy = Math.floor(origin.y);
  let vz = Math.floor(origin.z);
  const startX = vx;
  const startY = vy;
  const startZ = vz;
  const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
  const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
  const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
  const tDeltaX = stepX === 0 ? Infinity : Math.abs(1 / dx);
  const tDeltaY = stepY === 0 ? Infinity : Math.abs(1 / dy);
  const tDeltaZ = stepZ === 0 ? Infinity : Math.abs(1 / dz);
  let tMaxX =
    stepX > 0 ? (vx + 1 - origin.x) / dx : stepX < 0 ? (origin.x - vx) / -dx : Infinity;
  let tMaxY =
    stepY > 0 ? (vy + 1 - origin.y) / dy : stepY < 0 ? (origin.y - vy) / -dy : Infinity;
  let tMaxZ =
    stepZ > 0 ? (vz + 1 - origin.z) / dz : stepZ < 0 ? (origin.z - vz) / -dz : Infinity;

  for (let step = 0; step < 32; step += 1) {
    if (vx === targetCell.x && vy === targetCell.y && vz === targetCell.z) {
      return true;
    }
    if (vx !== startX || vy !== startY || vz !== startZ) {
      if (lookup({ x: vx, y: vy, z: vz }) === "solid") {
        return false;
      }
    }
    const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
    if (nextT > 1) return true;
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      vx += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      vy += stepY;
      tMaxY += tDeltaY;
    } else {
      vz += stepZ;
      tMaxZ += tDeltaZ;
    }
  }
  return true;
}

/**
 * Evaluates whether a solid block can be placed at `target` right now from the
 * player's current `feet` and `eye` pose using the same reach, body-overlap,
 * adjacent solid-support, and 5-sample DDA face-visibility rules as `placeCell`.
 */
export function evaluateCellSealability(
  target: MinecraftBlockPosition,
  feet: MinecraftActionVec3 | null,
  eye: MinecraftActionVec3 | null,
  readCell: (pos: MinecraftBlockPosition) => CellLookupState,
  interactReach = 4.5
): CellSealabilityResult {
  if (
    feet !== null &&
    feet.x + 0.3 > target.x &&
    feet.x - 0.3 < target.x + 1 &&
    feet.y + 1.8 > target.y &&
    feet.y < target.y + 1 &&
    feet.z + 0.3 > target.z &&
    feet.z - 0.3 < target.z + 1
  ) {
    return { placeable: false, reason: "body_overlap" };
  }
  if (
    eye !== null &&
    distance(eye, { x: target.x + 0.5, y: target.y + 0.5, z: target.z + 0.5 }) >
      interactReach
  ) {
    return { placeable: false, reason: "out_of_reach" };
  }
  const cache = new Map<string, CellLookupState>();
  const lookup = (pos: MinecraftBlockPosition): CellLookupState => {
    const key = cellKey(pos);
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const next = readCell(pos);
    cache.set(key, next);
    return next;
  };

  let foundSolid = false;
  let foundUnloaded = false;
  for (const candidateFace of SEAL_FACE_ORDER) {
    const vec = FACE_VECTORS[candidateFace];
    const support = {
      x: target.x - vec.x,
      y: target.y - vec.y,
      z: target.z - vec.z,
    };
    const state = lookup(support);
    if (state === "not_loaded") {
      foundUnloaded = true;
      continue;
    }
    if (state !== "solid") continue;
    foundSolid = true;
    if (eye === null) return { placeable: true };
    const faceCenterX = support.x + 0.5 + 0.5 * vec.x;
    const faceCenterY = support.y + 0.5 + 0.5 * vec.y;
    const faceCenterZ = support.z + 0.5 + 0.5 * vec.z;
    const signedDistance =
      (eye.x - faceCenterX) * vec.x +
      (eye.y - faceCenterY) * vec.y +
      (eye.z - faceCenterZ) * vec.z;
    if (signedDistance <= 1e-4) continue;
    const eps = 0.01;
    for (const [u, w] of SEAL_FACE_SAMPLE_UV) {
      const point =
        vec.x !== 0
          ? {
              x: support.x + (vec.x > 0 ? 1 + eps : -eps),
              y: support.y + u,
              z: support.z + w,
            }
          : vec.y !== 0
            ? {
                x: support.x + u,
                y: support.y + (vec.y > 0 ? 1 + eps : -eps),
                z: support.z + w,
              }
            : {
                x: support.x + u,
                y: support.y + w,
                z: support.z + (vec.z > 0 ? 1 + eps : -eps),
              };
      if (isSealRayClear(eye, point, target, lookup)) {
        return { placeable: true };
      }
    }
  }
  if (foundSolid) return { placeable: false, reason: "no_visible_face" };
  if (foundUnloaded) return { placeable: false, reason: "unknown" };
  return { placeable: false, reason: "no_solid_support" };
}

function describeSealBlocker(
  reason: "body_overlap" | "out_of_reach" | "no_solid_support" | "no_visible_face"
): string {
  switch (reason) {
    case "body_overlap":
      return "overlaps player body";
    case "out_of_reach":
      return "is outside reach";
    case "no_solid_support":
      return "has no adjacent solid support";
    case "no_visible_face":
      return "has no visible support face from current eye";
  }
}

/**
 * Formats an honest, geometry-verified `block.place` diagnostic for exposed
 * fluid without recommending targets that lack a visible support face or
 * overlap the player's body.
 */
export function formatFluidSealHint(
  breachPos: MinecraftBlockPosition,
  fluidPos: MinecraftBlockPosition,
  fluidName: string,
  feet: MinecraftActionVec3 | null,
  eye: MinecraftActionVec3 | null,
  readCell: (pos: MinecraftBlockPosition) => CellLookupState
): string {
  const bpCoord = cellKey(breachPos);
  const fpCoord = cellKey(fluidPos);
  const bpCheck = evaluateCellSealability(breachPos, feet, eye, readCell);
  const bpCanSeal = bpCheck.placeable || bpCheck.reason === "unknown";
  const isReplaceableFluid = fluidName === "water" || fluidName === "lava";
  if (!isReplaceableFluid) {
    if (bpCanSeal) return `cell (${bpCoord}) can be sealed with block.place`;
    return bpCheck.reason === "body_overlap"
      ? `step clear of (${bpCoord}) before sealing (${bpCoord}) with block.place`
      : `cell (${bpCoord}) ${describeSealBlocker(bpCheck.reason)}`;
  }
  const fpCheck = evaluateCellSealability(fluidPos, feet, eye, readCell);
  const fpCanSeal = fpCheck.placeable || fpCheck.reason === "unknown";
  if (bpCanSeal && fpCanSeal) {
    return `cell (${bpCoord}) or replaceable ${fluidName} at (${fpCoord}) can be sealed with block.place`;
  }
  if (bpCanSeal && !fpCheck.placeable && fpCheck.reason !== "unknown") {
    return `cell (${bpCoord}) can be sealed with block.place (${fluidName} cell (${fpCoord}) ${describeSealBlocker(fpCheck.reason)})`;
  }
  if (!bpCheck.placeable && bpCheck.reason !== "unknown" && fpCanSeal) {
    return `replaceable ${fluidName} at (${fpCoord}) can be sealed with block.place (cell (${bpCoord}) ${describeSealBlocker(bpCheck.reason)})`;
  }
  const bpReason =
    !bpCheck.placeable && bpCheck.reason !== "unknown"
      ? describeSealBlocker(bpCheck.reason)
      : "cannot be placed directly";
  const fpReason =
    !fpCheck.placeable && fpCheck.reason !== "unknown"
      ? describeSealBlocker(fpCheck.reason)
      : "cannot be placed directly";
  return bpCheck.placeable === false && bpCheck.reason === "body_overlap"
    ? `step clear of (${bpCoord}) before sealing (${bpCoord}) with block.place (${fluidName} cell (${fpCoord}) ${fpReason})`
    : `neither (${bpCoord}) (${bpReason}) nor (${fpCoord}) (${fpReason}) has a directly clickable support face from current pose`;
}
