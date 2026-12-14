/**
 * Minecraft 1.20.1 domain design specification for Ludens's game-agnostic L5
 * blueprint-design Subagent (`blueprint__design`).
 *
 * Supplies objective game mechanics, material/block vocabulary, construction
 * ergonomics, and a deterministic static feasibility validator. Never encodes
 * a mandatory strategy, fixed walkthrough, or automatic action queue.
 */

import {
  MINECRAFT_BLUEPRINT_CODEC,
  type BlueprintFormatCodec,
  type SpatialBlueprintBounds,
  type SpatialBlueprintCell,
  type SpatialCellCoord,
} from "./blueprint-codec.ts";

interface SpatialBlueprintObservedCell extends SpatialCellCoord {
  readonly status: string;
  readonly actual: string | null;
  readonly empty: boolean;
  readonly properties?: Readonly<Record<string, string | number | boolean>>;
}

interface SpatialConstructionPhase {
  readonly phaseId: string;
  readonly title: string;
  readonly cells: readonly SpatialCellCoord[];
  readonly suggestedVantage?: SpatialCellCoord;
  readonly dependsOn?: readonly string[];
  readonly goal?: string;
  readonly note?: string;
}

export interface SpatialConstructionRoute {
  readonly phases: readonly SpatialConstructionPhase[];
  readonly prerequisites?: readonly string[];
  readonly warnings?: readonly string[];
  readonly designedBy?: string;
}

export interface BlueprintDesignValidationIssue {
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly cell?: SpatialCellCoord;
}

export interface BlueprintInPlaceTransformation {
  readonly from: readonly string[];
  readonly to: string;
  readonly placeWhenEmpty?: string;
}

export interface BlueprintEquivalentMaterialGroup {
  readonly members: readonly string[];
  readonly placeWith?: string;
}

export interface BlueprintCropMaturityRule {
  readonly crop: string;
  readonly property?: string;
  readonly matureValue?: string | number | boolean;
  readonly plantWith?: string;
}

export interface BlueprintCultivationRules {
  readonly substrateLabels: readonly string[];
  readonly crops: readonly BlueprintCropMaturityRule[];
}

export interface BlueprintDesignDomainSpec {
  readonly domainId: string;
  readonly representation: string;
  readonly designPrompt: string;
  readonly nonSupportingLabels?: readonly string[];
  readonly fluidLabels?: readonly string[];
  readonly toleratedEmptyLabels?: readonly string[];
  readonly placementGeometryFailureReasons?: readonly string[];
  readonly inPlaceTransformations?: readonly BlueprintInPlaceTransformation[];
  readonly equivalentMaterialGroups?: readonly BlueprintEquivalentMaterialGroup[];
  readonly subgradeMaterialGroup?: BlueprintEquivalentMaterialGroup;
  readonly cultivationRules?: BlueprintCultivationRules;
  readonly normalizeDesign?: (input: {
    readonly title: string;
    readonly cells: readonly SpatialBlueprintCell[];
    readonly route: SpatialConstructionRoute;
    readonly observedCells?: readonly SpatialBlueprintObservedCell[];
    readonly siteBounds?: SpatialBlueprintBounds;
  }) => {
    readonly cells: readonly SpatialBlueprintCell[];
    readonly route: SpatialConstructionRoute;
  };
  readonly validateDesign?: (input: {
    readonly title: string;
    readonly cells: readonly SpatialBlueprintCell[];
    readonly phases?: readonly SpatialConstructionPhase[];
    readonly observedCells?: readonly SpatialBlueprintObservedCell[];
    readonly siteBounds?: SpatialBlueprintBounds;
  }) => readonly BlueprintDesignValidationIssue[];
  readonly codec?: BlueprintFormatCodec;
}

const CULTIVATION_SUBSTRATES: ReadonlySet<string> = new Set(["farmland", "soul_sand"]);

const CROP_BLOCKS: ReadonlySet<string> = new Set([
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "melon_stem",
  "pumpkin_stem",
]);

const PASSABLE_ABOVE_FARMLAND: ReadonlySet<string> = new Set([
  "empty",
  "air",
  "cave_air",
  "void_air",
  "torch",
  "wall_torch",
  "lantern",
  ...CROP_BLOCKS,
]);

const FLUID_BLOCKS: ReadonlySet<string> = new Set(["water", "lava"]);

const CLEARABLE_DOOR_HEADROOM: ReadonlySet<string> = new Set([
  "empty", "air", "cave_air", "void_air",
  "grass", "tall_grass", "fern", "large_fern", "dead_bush", "vine",
  "torch", "wall_torch", ...FLUID_BLOCKS, ...CROP_BLOCKS,
]);

const NON_SUPPORTING_BLOCKS: ReadonlySet<string> = new Set([
  ...CLEARABLE_DOOR_HEADROOM,
  "dandelion", "poppy", "blue_orchid", "allium", "azure_bluet", "oxeye_daisy", "cornflower",
  "lily_of_the_valley", "wither_rose", "red_tulip", "orange_tulip", "white_tulip", "pink_tulip",
  "sunflower", "lilac", "rose_bush", "peony", "pink_petals", "torchflower", "pitcher_plant", "snow",
  "torchflower_crop", "pitcher_crop", "sweet_berry_bush", "sugar_cane", "nether_wart",
  "oak_leaves", "spruce_leaves", "birch_leaves", "jungle_leaves", "acacia_leaves", "dark_oak_leaves",
  "mangrove_leaves", "cherry_leaves", "azalea_leaves", "flowering_azalea_leaves",
  "soul_torch", "soul_wall_torch", "redstone_torch", "redstone_wall_torch",
]);

const DYE_COLORS = [
  "white", "light_gray", "gray", "black", "brown", "red", "orange", "yellow",
  "lime", "green", "cyan", "light_blue", "blue", "purple", "magenta", "pink",
];

const DYE_COLOR_SET: ReadonlySet<string> = new Set(DYE_COLORS);
const DYED_BLOCK_SUFFIXES = ["_carpet", "_bed", "_wool", "_wall_banner", "_banner", "_shulker_box"] as const;
const DYED_BLOCK_EXEMPTIONS: ReadonlySet<string> = new Set(["moss_carpet"]);

function invalidDyedBlockPrefix(label: string): string | undefined {
  if (DYED_BLOCK_EXEMPTIONS.has(label)) return undefined;
  for (const suffix of DYED_BLOCK_SUFFIXES) {
    if (!label.endsWith(suffix)) continue;
    const prefix = label.slice(0, -suffix.length);
    if (!DYE_COLOR_SET.has(prefix)) return suffix;
    return undefined;
  }
  return undefined;
}

const WOOD_FAMILIES = [
  "oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry", "bamboo", "crimson", "warped",
];

const TOLERATED_EMPTY_FIXTURE_BLOCKS: ReadonlySet<string> = new Set([
  ...DYE_COLORS.flatMap((color) => [
    `${color}_shulker_box`, `${color}_bed`, `${color}_candle`, `${color}_carpet`, `${color}_banner`, `${color}_wall_banner`,
  ]),
  ...WOOD_FAMILIES.flatMap((wood) => [
    `${wood}_sign`, `${wood}_wall_sign`, `${wood}_hanging_sign`, `${wood}_wall_hanging_sign`,
    `${wood}_pressure_plate`, `${wood}_button`,
  ]),

  // Storage, cooking, and workstations.
  "chest", "trapped_chest", "barrel", "ender_chest", "shulker_box", "decorated_pot", "bookshelf", "chiseled_bookshelf", "hopper",
  "furnace", "blast_furnace", "smoker", "campfire", "soul_campfire",
  "crafting_table", "stonecutter", "cartography_table", "fletching_table", "smithing_table", "grindstone", "loom",
  "anvil", "chipped_anvil", "damaged_anvil", "enchanting_table", "brewing_stand", "lectern", "composter",
  "cauldron", "water_cauldron", "lava_cauldron", "powder_snow_cauldron", "jukebox", "note_block", "bell",
  "beacon", "conduit", "respawn_anchor", "lodestone",

  // Lighting, furnishings, and room controls.
  "torch", "wall_torch", "soul_torch", "soul_wall_torch", "redstone_torch", "redstone_wall_torch",
  "lantern", "soul_lantern", "end_rod", "sea_pickle", "candle", "moss_carpet", "ladder", "flower_pot",
  ...[
    "oak_sapling", "spruce_sapling", "birch_sapling", "jungle_sapling", "acacia_sapling", "dark_oak_sapling",
    "mangrove_propagule", "cherry_sapling", "bamboo", "fern", "dandelion", "poppy", "blue_orchid", "allium",
    "azure_bluet", "red_tulip", "orange_tulip", "white_tulip", "pink_tulip", "oxeye_daisy", "cornflower",
    "lily_of_the_valley", "wither_rose", "torchflower", "red_mushroom", "brown_mushroom", "crimson_fungus",
    "warped_fungus", "crimson_roots", "warped_roots", "azalea_bush", "flowering_azalea_bush", "cactus", "dead_bush",
  ].map((plant) => `potted_${plant}`),
  "armor_stand", // Entity ID included as a fixture label.
  "cake", "turtle_egg", "dragon_egg",
  "skeleton_skull", "skeleton_wall_skull", "wither_skeleton_skull", "wither_skeleton_wall_skull",
  "player_head", "player_wall_head", "zombie_head", "zombie_wall_head", "creeper_head", "creeper_wall_head",
  "dragon_head", "dragon_wall_head", "piglin_head", "piglin_wall_head",
  "stone_pressure_plate", "polished_blackstone_pressure_plate", "light_weighted_pressure_plate", "heavy_weighted_pressure_plate",
  "stone_button", "polished_blackstone_button", "lever",

  // Planted farmland crops (allowed in y+1 "empty" farm clearance cells across planting/harvesting/rotation).
  ...CROP_BLOCKS,
  "attached_melon_stem", "attached_pumpkin_stem", "torchflower_crop", "pitcher_crop",
]);

const WALK_PASSABLE_BLOCKS: ReadonlySet<string> = new Set([
  ...[...NON_SUPPORTING_BLOCKS].filter((label) => !FLUID_BLOCKS.has(label)),
  "nether_portal",
  ...[...TOLERATED_EMPTY_FIXTURE_BLOCKS].filter((label) =>
    /(?:^|_)(carpet|pressure_plate|button|sign|banner|ladder|lever|torch|candle)$/.test(label)),
]);
const CARDINAL_DIRECTIONS = [[-1, 0], [1, 0], [0, -1], [0, 1]] as const;
const STAIR_OR_SLAB = /_(stairs|slab)$/;
const UNPLACEABLE_TRANSIENT_BLOCKS: ReadonlySet<string> = new Set([
  "fire",
  "soul_fire",
]);
const PORTAL_TITLE_PATTERN = /portal|传送门|下界门|地狱门/i;

function keyOf(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function adjacentKeys({ x, y, z }: SpatialCellCoord): string[] {
  return [
    keyOf(x - 1, y, z), keyOf(x + 1, y, z),
    keyOf(x, y - 1, z), keyOf(x, y + 1, z),
    keyOf(x, y, z - 1), keyOf(x, y, z + 1),
  ];
}

function hydrates(water: SpatialCellCoord, farmland: SpatialCellCoord): boolean {
  return (water.y === farmland.y || water.y === farmland.y + 1) &&
    Math.max(Math.abs(water.x - farmland.x), Math.abs(water.z - farmland.z)) <= 4;
}

function observedGap(obs: SpatialBlueprintObservedCell | undefined, nonSupporting = NON_SUPPORTING_BLOCKS) {
  if (obs?.status === "observed" && (obs.empty || obs.actual === null || nonSupporting.has(obs.actual))) return obs;
}

function observedSolid(obs: SpatialBlueprintObservedCell | undefined) {
  return obs?.status === "observed" && !obs.empty && obs.actual !== null && !NON_SUPPORTING_BLOCKS.has(obs.actual);
}

function isLowerDoor({ expect, properties }: SpatialBlueprintCell) {
  return expect.endsWith("_door") && properties?.half !== "upper";
}

function isWalkPassable(block: SpatialBlueprintCell | undefined): boolean {
  if (!block) return true;
  const { expect, properties } = block;
  return WALK_PASSABLE_BLOCKS.has(expect) || expect.endsWith("_door") || expect.endsWith("_fence_gate") ||
    (expect.endsWith("_trapdoor") && (properties?.open === true || properties?.open === "true"));
}

function validateWalkableAccess(
  siteBounds: SpatialBlueprintBounds | undefined,
  plannedByKey: ReadonlyMap<string, SpatialBlueprintCell>,
  observedByKey: ReadonlyMap<string, SpatialBlueprintObservedCell>,
  lowerDoors: readonly SpatialBlueprintCell[],
  phases: readonly SpatialConstructionPhase[],
): BlueprintDesignValidationIssue[] {
  const inside = ({ x, y, z }: SpatialCellCoord, margin = 0) => {
    if (!siteBounds) return true;
    const { min, max } = siteBounds;
    return x >= min.x - margin && x <= max.x + margin && y >= min.y - margin && y <= max.y + margin &&
      z >= min.z - margin && z <= max.z + margin;
  };
  const supportsWalking = (block: SpatialBlueprintCell) =>
    !isWalkPassable(block) && !FLUID_BLOCKS.has(block.expect) && block.expect !== "bubble_column";
  const occupancy = new Map<string, SpatialBlueprintCell>();
  const observedFooting = new Set<string>();
  for (const [key, { x, y, z, status, empty, actual }] of observedByKey) {
    if (status !== "observed" || empty || actual === null) continue;
    const block = { x, y, z, expect: actual };
    occupancy.set(key, block);
    if (supportsWalking(block)) observedFooting.add(key);
  }
  const canCheckThresholds = siteBounds !== undefined && observedFooting.size > 0;
  for (const [key, block] of plannedByKey) {
    occupancy.set(key, block);
  }
  const blockAt = (x: number, y: number, z: number) => occupancy.get(keyOf(x, y, z));
  const obsidianAt = (x: number, y: number, z: number) => blockAt(x, y, z)?.expect === "obsidian";

  // Enumerate only stances with known footing. Unread body cells cannot prove a blocker.
  const stances = new Map<string, SpatialCellCoord>();
  const portalBases = new Map<string, SpatialCellCoord>();
  const addPortalBase = (x: number, y: number, z: number) => {
    portalBases.set(keyOf(x, y, z), { x, y, z });
  };
  let lowestPlannedFootY = Infinity;
  for (const [footKey, bottom] of occupancy) {
    const { x, y: footY, z } = bottom;
    const y = footY + 1;
    const stance = { x, y, z };
    if ((inside(stance) || (inside(stance, 1) && observedFooting.has(footKey))) && supportsWalking(bottom) &&
        isWalkPassable(blockAt(x, y, z)) && isWalkPassable(blockAt(x, y + 1, z))) {
      stances.set(keyOf(x, y, z), stance);
      if (inside(bottom) && plannedByKey.has(footKey) && !CULTIVATION_SUBSTRATES.has(bottom.expect)) {
        lowestPlannedFootY = Math.min(lowestPlannedFootY, footY);
      }
    }
    if (bottom.expect !== "obsidian" || !canCheckThresholds) continue;
    if (blockAt(x, y, z)?.expect === "nether_portal") addPortalBase(x, y, z);

    // An unlit portal has a supported opening with two pillars and a lintel.
    for (const [dx, dz] of [[1, 0], [0, 1]] as const) {
      if (!obsidianAt(x - dx, y, z - dz)) continue;
      const column = (offset: number, row: number) => blockAt(x + dx * offset, row, z + dz * offset);
      const opening = [];
      for (let offset = 0; column(offset, footY)?.expect === "obsidian" && isWalkPassable(column(offset, y)); offset++) {
        opening.push(offset);
      }
      if (opening.length < 2) continue;
      for (let row = y; column(-1, row)?.expect === "obsidian" && column(opening.length, row)?.expect === "obsidian"; row++) {
        if (row >= y + 3 && opening.every((offset) => column(offset, row)?.expect === "obsidian")) {
          for (const offset of opening) addPortalBase(x + dx * offset, y, z + dz * offset);
          break;
        }
        if (!opening.every((offset) => isWalkPassable(column(offset, row)))) break;
      }
    }
  }

  const issues: BlueprintDesignValidationIssue[] = [];
  const maxY = siteBounds?.max.y ?? Infinity;
  const hasAdjacentStance = (x: number, y: number, z: number) =>
    CARDINAL_DIRECTIONS.some(([dx, dz]) => stances.has(keyOf(x + dx, y, z + dz)));
  for (const [key, { x, y, z }] of stances) {
    if (plannedByKey.get(key)?.expect !== "empty") continue;
    const foot = plannedByKey.get(keyOf(x, y - 1, z));
    if (!foot || CULTIVATION_SUBSTRATES.has(foot.expect)) continue;
    const stepsUp = hasAdjacentStance(x, y + 1, z);
    if (!stepsUp && !hasAdjacentStance(x, y - 1, z)) continue;
    const topY = Math.min(maxY, stepsUp && !STAIR_OR_SLAB.test(foot.expect) ? foot.y + 3 : foot.y + 2);
    for (let clearanceY = foot.y + 2; clearanceY <= topY; clearanceY++) {
      const clearance = plannedByKey.get(keyOf(x, clearanceY, z));
      if (clearance && isWalkPassable(clearance)) continue;
      const purpose = clearanceY === foot.y + 2
        ? "y+2 for two blocks of body clearance"
        : "y+3 for jump headroom on a full-block Δy=+1 step-up";
      issues.push({
        code: "incomplete_step_clearance",
        severity: "error",
        cell: { x, y: clearanceY, z },
        message: `The tread at (${x},${foot.y},${z}) declares "empty" at y+1. Reserve "empty" at ${purpose} so blueprint__plan can flag obstructions for clearing.`,
      });
    }
  }

  if (!canCheckThresholds) return issues;
  const { min, max } = siteBounds;
  // A wide opening has several base cells, any one of which can give access.
  const targets: { isPortal: boolean; cell: SpatialCellCoord; keys: readonly string[] }[] = [];
  const groupedPortalBases = new Set<string>();
  for (const [key, base] of portalBases) {
    if (groupedPortalBases.has(key)) continue;
    const opening = [base];
    groupedPortalBases.add(key);
    for (const { x, y, z } of opening) {
      for (const [dx, dz] of CARDINAL_DIRECTIONS) {
        const neighborKey = keyOf(x + dx, y, z + dz);
        const neighbor = portalBases.get(neighborKey);
        if (!neighbor || groupedPortalBases.has(neighborKey)) continue;
        groupedPortalBases.add(neighborKey);
        opening.push(neighbor);
      }
    }
    const basesInSite = opening.filter((stance) => inside(stance)).sort((a, b) => a.x - b.x || a.z - b.z);
    if (basesInSite.length) targets.push({
      isPortal: true, cell: basesInSite[0], keys: basesInSite.map(({ x, y, z }) => keyOf(x, y, z)),
    });
  }

  const doorKeys = new Set<string>();
  const doorways = lowerDoors.filter((door) => inside(door));
  for (const { x, y, z } of doorways) doorKeys.add(keyOf(x, y, z));
  if (doorways.length) {
    const keys = new Set(doorKeys);
    for (const { x, y, z, properties } of doorways) {
      const facing = properties?.facing;
      for (const [dx, dz] of CARDINAL_DIRECTIONS) {
        if ((facing === "north" || facing === "south") && dx !== 0) continue;
        if ((facing === "east" || facing === "west") && dz !== 0) continue;
        keys.add(keyOf(x + dx, y, z + dz));
      }
    }
    const { x, y, z } = doorways[0];
    targets.push({ isPortal: false, cell: { x, y, z }, keys: [...keys] });
  }
  if (targets.length === 0) return issues;

  const rootVantages = new Set(phases.flatMap(({ dependsOn, suggestedVantage }) =>
    !dependsOn?.length && suggestedVantage && inside(suggestedVantage)
      ? [keyOf(suggestedVantage.x, suggestedVantage.y, suggestedVantage.z)] : []));
  const entries = [...stances].filter(([key, { x, y, z }]) =>
    !portalBases.has(key) && !doorKeys.has(key) && observedFooting.has(keyOf(x, y - 1, z)) &&
    (Math.min(x - min.x, max.x - x, z - min.z, max.z - z) <= 1 || rootVantages.has(key)));
  if (entries.length === 0) return issues;

  const reachableFromEntries = (starts: typeof entries, checkJumpHeadroom: boolean) => {
    const queue = starts.map(([, stance]) => stance);
    const reached = new Set(starts.map(([key]) => key));
    for (const { x, y, z } of queue) {
      const foot = blockAt(x, y - 1, z)!;
      const canJump = !checkJumpHeadroom || STAIR_OR_SLAB.test(foot.expect) || isWalkPassable(blockAt(x, y + 2, z));
      for (const [dx, dz] of CARDINAL_DIRECTIONS) {
        for (const dy of [-1, 0, 1]) {
          if (dy === 1 && !canJump) continue;
          const key = keyOf(x + dx, y + dy, z + dz);
          const next = stances.get(key);
          if (!next || reached.has(key)) continue;
          reached.add(key);
          queue.push(next);
        }
      }
    }
    return reached;
  };
  const minEntryY = Math.min(...entries.map(([, stance]) => stance.y));
  const lowerEntries = entries.filter(([, stance]) => stance.y <= minEntryY + 1);
  // All base cells grouped into one portal opening share the same sill height.
  const needsLowerGround = ({ isPortal, cell }: (typeof targets)[number]) =>
    isPortal && lowerEntries.length < entries.length && minEntryY <= cell.y - 2 &&
    (lowestPlannedFootY < cell.y - 1 || !entries.some(([, stance]) => Math.abs(stance.y - cell.y) <= 1));
  for (const [starts, thresholds] of [
    [entries, targets.filter((target) => !needsLowerGround(target))],
    [lowerEntries, targets.filter(needsLowerGround)],
  ] as const) {
    if (thresholds.length === 0) continue;
    const reached = reachableFromEntries(starts, true);
    const unreachable = thresholds.filter(({ keys }) => !keys.some((key) => reached.has(key)));
    if (unreachable.length === 0) continue;
    // If relaxing jump clearance from the same ground restores the route, report the ceiling.
    const reachedWithoutJumpCheck = reachableFromEntries(starts, false);
    const groundLevels = [...new Set(starts.map(([, { y }]) => y - 1))].sort((a, b) => a - b).join(", ");
    for (const { isPortal, cell, keys } of unreachable) {
      const kind = isPortal ? "Portal opening" : "Exterior doorway (one required)";
      issues.push({
        code: "unreachable_access_threshold",
        severity: "error",
        cell,
        message: `${kind} at (${cell.x},${cell.y},${cell.z}) is unreachable from entry ground y=${groundLevels}. ` +
          (keys.some((key) => reachedWithoutJumpCheck.has(key))
            ? "Clear jump headroom at y+2 above the lower stance on each blocked step-up."
            : "Provide a continuous approach with solid footing, two blocks of body clearance and |Δy| <= 1 per cardinal step."),
      });
    }
  }
  return issues;
}

function validateBuildingEnvelope(
  plannedByKey: ReadonlyMap<string, SpatialBlueprintCell>,
  lowerDoors: readonly SpatialBlueprintCell[],
): BlueprintDesignValidationIssue[] {
  const issues: BlueprintDesignValidationIssue[] = [];

  // 1. Check that lower doors are not blocked immediately along their passage axis.
  const doorBlocker = (x: number, y: number, z: number): { cell: SpatialCellCoord; blocker: string } | undefined => {
    const upper = plannedByKey.get(keyOf(x, y + 1, z));
    if (upper !== undefined && !isWalkPassable(upper)) {
      return { cell: { x, y: y + 1, z }, blocker: upper.expect };
    }
    const lower = plannedByKey.get(keyOf(x, y, z));
    if (lower !== undefined && !isWalkPassable(lower) && !STAIR_OR_SLAB.test(lower.expect)) {
      return { cell: { x, y, z }, blocker: lower.expect };
    }
    return undefined;
  };
  for (const { x, y, z, expect, properties } of lowerDoors) {
    const facing = properties?.facing;
    let blocked: { cell: SpatialCellCoord; blocker: string } | undefined;
    if (facing === "north" || facing === "south") {
      blocked = doorBlocker(x, y, z - 1) ?? doorBlocker(x, y, z + 1);
    } else if (facing === "east" || facing === "west") {
      blocked = doorBlocker(x - 1, y, z) ?? doorBlocker(x + 1, y, z);
    } else {
      const xBlocked = doorBlocker(x - 1, y, z) ?? doorBlocker(x + 1, y, z);
      const zBlocked = doorBlocker(x, y, z - 1) ?? doorBlocker(x, y, z + 1);
      if (xBlocked !== undefined && zBlocked !== undefined) blocked = xBlocked;
    }
    if (blocked !== undefined) {
      const { cell, blocker } = blocked;
      issues.push({
        code: "door_passage_blocked",
        severity: "error",
        cell,
        message: `Door "${expect}" at (${x},${y},${z}) is blocked along its passage by planned "${blocker}" at (${cell.x},${cell.y},${cell.z}). Keep 1x2 walkable clearance immediately outside and inside every doorway.`,
      });
    }
  }

  const isNonSubgradeSolid = (cell: SpatialBlueprintCell | undefined): boolean =>
    cell !== undefined &&
    cell.role !== "subgrade" &&
    !NON_SUPPORTING_BLOCKS.has(cell.expect) &&
    !CULTIVATION_SUBSTRATES.has(cell.expect);

  const isBuildingWallBlock = (cell: SpatialBlueprintCell | undefined): boolean =>
    isNonSubgradeSolid(cell) &&
    !TOLERATED_EMPTY_FIXTURE_BLOCKS.has(cell!.expect) &&
    !STAIR_OR_SLAB.test(cell!.expect) &&
    !cell!.expect.endsWith("_door") &&
    !cell!.expect.endsWith("_fence_gate") &&
    !cell!.expect.endsWith("_trapdoor") &&
    !cell!.expect.endsWith("_fence") &&
    !cell!.expect.endsWith("_wall");

  const wallCountByY = new Map<number, number>();
  let wallCellCount = 0;
  let wMinX = Infinity, wMaxX = -Infinity;
  let wMinY = Infinity, wMaxY = -Infinity;
  let wMinZ = Infinity, wMaxZ = -Infinity;
  for (const cell of plannedByKey.values()) {
    if (!isBuildingWallBlock(cell)) continue;
    wallCellCount += 1;
    wallCountByY.set(cell.y, (wallCountByY.get(cell.y) ?? 0) + 1);
    wMinX = Math.min(wMinX, cell.x);
    wMaxX = Math.max(wMaxX, cell.x);
    wMinY = Math.min(wMinY, cell.y);
    wMaxY = Math.max(wMaxY, cell.y);
    wMinZ = Math.min(wMinZ, cell.z);
    wMaxZ = Math.max(wMaxZ, cell.z);
  }
  if (wallCellCount < 8 || wMaxX - wMinX < 3 || wMaxZ - wMinZ < 3 || wMaxY - wMinY < 1) {
    return issues;
  }

  const ox = wMinX - 1;
  const oz = wMinZ - 1;
  const width = wMaxX - wMinX + 3;
  const depth = wMaxZ - wMinZ + 3;
  const idxOf = (x: number, z: number) => (x - ox) + (z - oz) * width;
  const floodExterior = (isBlocked: (x: number, z: number) => boolean): Uint8Array => {
    const visited = new Uint8Array(width * depth);
    const queueX: number[] = [ox];
    const queueZ: number[] = [oz];
    visited[0] = 1;
    for (let head = 0; head < queueX.length; head += 1) {
      const cx = queueX[head];
      const cz = queueZ[head];
      for (const [dx, dz] of CARDINAL_DIRECTIONS) {
        const nx = cx + dx;
        const nz = cz + dz;
        if (nx < ox || nx >= ox + width || nz < oz || nz >= oz + depth) continue;
        const nIdx = idxOf(nx, nz);
        if (visited[nIdx] === 1 || isBlocked(nx, nz)) continue;
        visited[nIdx] = 1;
        queueX.push(nx);
        queueZ.push(nz);
      }
    }
    return visited;
  };

  const wallAt = (x: number, y: number, z: number) => isBuildingWallBlock(plannedByKey.get(keyOf(x, y, z)));

  // 2. Locate enclosed hollow rooms (walls >= 2 courses tall enclosing >= 4 interior columns).
  const enclosedByY = new Map<number, Set<number>>();
  const groundRooms: { y: number; cols: { x: number; z: number }[] }[] = [];
  for (let y = wMinY; y <= wMaxY - 1; y += 1) {
    if ((wallCountByY.get(y) ?? 0) < 4 || (wallCountByY.get(y + 1) ?? 0) < 4) continue;
    const isWallJamb = (x: number, z: number) =>
      wallAt(x, y + 1, z) && (wallAt(x, y, z) || wallAt(x, y + 2, z));
    const isDoorwayOpening = (x: number, z: number): boolean => {
      if (wallAt(x, y, z) || wallAt(x, y + 1, z)) return false;
      if ((isWallJamb(x - 1, z) && isWallJamb(x + 1, z)) || (isWallJamb(x, z - 1) && isWallJamb(x, z + 1))) {
        return true;
      }
      // Support 2-wide doorways under a lintel on an exterior wall line.
      if (!wallAt(x, y + 2, z)) return false;
      const openPerpZ = !wallAt(x, y + 2, z - 1) || !wallAt(x, y + 2, z + 1);
      if (openPerpZ && (
        (isWallJamb(x - 1, z) && wallAt(x + 1, y + 2, z) && isWallJamb(x + 2, z)) ||
        (isWallJamb(x + 1, z) && wallAt(x - 1, y + 2, z) && isWallJamb(x - 2, z))
      )) return true;
      const openPerpX = !wallAt(x - 1, y + 2, z) || !wallAt(x + 1, y + 2, z);
      return openPerpX && (
        (isWallJamb(x, z - 1) && wallAt(x, y + 2, z + 1) && isWallJamb(x, z + 2)) ||
        (isWallJamb(x, z + 1) && wallAt(x, y + 2, z - 1) && isWallJamb(x, z - 2))
      );
    };
    const isShellColumn = (x: number, z: number): boolean => {
      if (x < wMinX || x > wMaxX || z < wMinZ || z > wMaxZ) return false;
      if (wallAt(x, y + 1, z)) return true;
      if (wallAt(x, y, z) && wallAt(x, y + 2, z)) return true;
      const lower = plannedByKey.get(keyOf(x, y, z));
      if (lower?.expect.endsWith("_door") || lower?.expect.endsWith("_fence_gate")) return true;
      return isDoorwayOpening(x, z);
    };

    const exterior = floodExterior(isShellColumn);
    const enclosed = new Set<number>();
    const prevEnclosed = enclosedByY.get(y - 1);
    const groundCols: { x: number; z: number }[] = [];
    for (let z = wMinZ; z <= wMaxZ; z += 1) {
      for (let x = wMinX; x <= wMaxX; x += 1) {
        const idx = idxOf(x, z);
        if (exterior[idx] === 1 || isShellColumn(x, z) || wallAt(x, y, z)) continue;
        enclosed.add(idx);
        if (!prevEnclosed?.has(idx)) groundCols.push({ x, z });
      }
    }
    if (enclosed.size > 0) enclosedByY.set(y, enclosed);
    if (groundCols.length >= 4) {
      // Skip upper headroom slices above an open-front ground floor that already sits on a planned solid floor.
      const isUpperHeadroomSlice = [2, 3].some((depthOffset) =>
        groundCols.every(({ x, z }) => {
          for (let dy = 1; dy < depthOffset; dy += 1) {
            const cell = plannedByKey.get(keyOf(x, y - dy, z));
            if (wallAt(x, y - dy, z)) return false;
            if (cell !== undefined && !isWalkPassable(cell) && !TOLERATED_EMPTY_FIXTURE_BLOCKS.has(cell.expect)) {
              return false;
            }
          }
          return isNonSubgradeSolid(plannedByKey.get(keyOf(x, y - depthOffset, z)));
        }),
      );
      if (!isUpperHeadroomSlice) groundRooms.push({ y, cols: groundCols });
    }
  }

  // 3. Detect solid-filled building volumes when no hollow enclosed room exists.
  if (groundRooms.length === 0) {
    const isEnclosingNeighbor = (x: number, y: number, z: number) => {
      const cell = plannedByKey.get(keyOf(x, y, z));
      if (isNonSubgradeSolid(cell) || cell?.expect.endsWith("_door") === true) return true;
      return cell !== undefined && (cell.expect === "empty" || TOLERATED_EMPTY_FIXTURE_BLOCKS.has(cell.expect)) && (
        (wallAt(x - 1, y, z) && wallAt(x + 1, y, z)) ||
        (wallAt(x, y, z - 1) && wallAt(x, y, z + 1))
      );
    };
    const strictSolidByY = new Map<number, Set<number>>();
    for (let y = wMinY; y <= wMaxY; y += 1) {
      if ((wallCountByY.get(y) ?? 0) < 9) continue;
      const layer = new Set<number>();
      for (let z = wMinZ + 1; z <= wMaxZ - 1; z += 1) {
        for (let x = wMinX + 1; x <= wMaxX - 1; x += 1) {
          if (
            wallAt(x, y, z) &&
            isEnclosingNeighbor(x - 1, y, z) &&
            isEnclosingNeighbor(x + 1, y, z) &&
            isEnclosingNeighbor(x, y, z - 1) &&
            isEnclosingNeighbor(x, y, z + 1)
          ) {
            layer.add(idxOf(x, z));
          }
        }
      }
      if (layer.size >= 4) strictSolidByY.set(y, layer);
    }

    // Find non-tapering vertical pairs (y, y+1) that share a >= 2x2 solid interior core.
    const solidCorePairs: { y: number; cols: SpatialCellCoord[]; has3x3: boolean }[] = [];
    for (let y = wMinY; y <= wMaxY - 1; y += 1) {
      const lower = strictSolidByY.get(y);
      const upper = strictSolidByY.get(y + 1);
      if (lower === undefined || upper === undefined) continue;
      // Exclude tapered pitched/gable roof caps whose interior shrinks sharply per layer.
      if (upper.size * 5 < lower.size * 4) continue;
      const inCore = (x: number, z: number) => {
        if (x < wMinX + 1 || x > wMaxX - 1 || z < wMinZ + 1 || z > wMaxZ - 1) return false;
        const idx = idxOf(x, z);
        return lower.has(idx) && upper.has(idx) && plannedByKey.get(keyOf(x, y + 2, z))?.expect !== "farmland";
      };
      const sharedCols: SpatialCellCoord[] = [];
      let has2x2 = false;
      let has3x3 = false;
      for (let z = wMinZ + 1; z <= wMaxZ - 1; z += 1) {
        for (let x = wMinX + 1; x <= wMaxX - 1; x += 1) {
          if (!inCore(x, z)) continue;
          sharedCols.push({ x, y, z });
          if (!inCore(x + 1, z) || !inCore(x, z + 1) || !inCore(x + 1, z + 1)) continue;
          has2x2 = true;
          if (
            inCore(x + 2, z) && inCore(x + 2, z + 1) &&
            inCore(x, z + 2) && inCore(x + 1, z + 2) && inCore(x + 2, z + 2)
          ) {
            has3x3 = true;
          }
        }
      }
      if (has2x2) solidCorePairs.push({ y, cols: sharedCols, has3x3 });
    }

    if (solidCorePairs.length > 0) {
      const largePair = solidCorePairs.find((pair) => pair.has3x3);
      const minSolidY = solidCorePairs[0].y;
      const maxSolidY = solidCorePairs[solidCorePairs.length - 1].y + 1;
      let hasBuildingIndicator = lowerDoors.length > 0;
      if (!hasBuildingIndicator && largePair === undefined) {
        for (const cell of plannedByKey.values()) {
          if (cell.y < minSolidY || cell.y > maxSolidY) continue;
          if (TOLERATED_EMPTY_FIXTURE_BLOCKS.has(cell.expect)) {
            hasBuildingIndicator = true;
            break;
          }
          if (cell.expect === "empty") {
            const wallFlankedX = wallAt(cell.x - 1, cell.y, cell.z) && wallAt(cell.x + 1, cell.y, cell.z);
            const wallFlankedZ = wallAt(cell.x, cell.y, cell.z - 1) && wallAt(cell.x, cell.y, cell.z + 1);
            if (wallFlankedX || wallFlankedZ) {
              hasBuildingIndicator = true;
              break;
            }
          }
        }
      }
      const flagged = largePair ?? (hasBuildingIndicator ? solidCorePairs[0] : undefined);
      if (flagged !== undefined) {
        const first = flagged.cols[0];
        issues.push({
          code: "solid_building_interior",
          severity: "error",
          cell: first,
          message: `${flagged.cols.length} interior column(s) starting at (${first.x},${first.y},${first.z}) are filled solid across multiple wall layers with no hollow room. Prefer four explicit perimeter wall regions over a solid or hollow:true box, and place interior "empty" headroom regions AFTER all wall regions so walls never overwrite the room solid.`,
        });
      }
    }
    return issues;
  }

  // 4. Verify continuous planned floor for the ground-floor room (and any planned upper room).
  const lowestRoomY = groundRooms[0].y;
  for (const { y, cols } of groundRooms) {
    if (y > lowestRoomY && !cols.some(({ x, z }) => plannedByKey.get(keyOf(x, y, z))?.expect === "empty")) {
      continue;
    }
    const missingFloor: { x: number; z: number }[] = [];
    for (const { x, z } of cols) {
      const below = plannedByKey.get(keyOf(x, y - 1, z));
      if (isNonSubgradeSolid(below)) continue;
      if (below?.expect === "ladder" || below?.expect.endsWith("_trapdoor")) continue;
      const below2 = plannedByKey.get(keyOf(x, y - 2, z));
      if ((below === undefined || below.expect === "empty") &&
          (below2?.expect === "ladder" || STAIR_OR_SLAB.test(below2?.expect ?? ""))) continue;
      missingFloor.push({ x, z });
    }
    if (missingFloor.length > 0) {
      const first = missingFloor[0];
      issues.push({
        code: "missing_building_floor",
        severity: "error",
        cell: { x: first.x, y: y - 1, z: first.z },
        message: `${missingFloor.length}/${cols.length} interior floor cell(s) at y=${y - 1} inside the enclosed room (starting at (${first.x},${y - 1},${first.z})) have no planned solid floor. Declare a continuous solid floor region across the full interior footprint at y=${y - 1} before interior "empty" headroom at y>=${y}.`,
      });
    }
  }

  // 5. Verify each ground-floor enclosed room component has a passable entrance from outside.
  const groundCols = groundRooms[0].cols;
  const isImpassableWallColumn = (x: number, z: number): boolean => {
    if (x < wMinX || x > wMaxX || z < wMinZ || z > wMaxZ) return false;
    return wallAt(x, lowestRoomY + 1, z) || (wallAt(x, lowestRoomY, z) && wallAt(x, lowestRoomY + 2, z));
  };
  const passableExterior = floodExterior(isImpassableWallColumn);
  const groundColSet = new Set(groundCols.map(({ x, z }) => idxOf(x, z)));
  const visitedRoom = new Set<number>();
  for (const start of groundCols) {
    const startIdx = idxOf(start.x, start.z);
    if (visitedRoom.has(startIdx)) continue;
    const component: { x: number; z: number }[] = [start];
    visitedRoom.add(startIdx);
    for (let head = 0; head < component.length; head += 1) {
      const { x, z } = component[head];
      for (const [dx, dz] of CARDINAL_DIRECTIONS) {
        const nx = x + dx;
        const nz = z + dz;
        if (nx < wMinX || nx > wMaxX || nz < wMinZ || nz > wMaxZ) continue;
        const nIdx = idxOf(nx, nz);
        if (!groundColSet.has(nIdx) || visitedRoom.has(nIdx)) continue;
        visitedRoom.add(nIdx);
        component.push({ x: nx, z: nz });
      }
    }
    if (component.length < 4) continue;
    if (component.some(({ x, z }) => passableExterior[idxOf(x, z)] === 1)) continue;
    const hasVerticalExit = component.some(({ x, z }) => {
      for (let vy = lowestRoomY - 1; vy <= lowestRoomY + 2; vy += 1) {
        const expect = plannedByKey.get(keyOf(x, vy, z))?.expect;
        if (expect === "ladder" || expect?.endsWith("_trapdoor") || expect?.endsWith("_stairs")) return true;
      }
      return false;
    });
    if (hasVerticalExit) continue;
    const first = component[0];
    issues.push({
      code: "missing_building_doorway",
      severity: "error",
      cell: { x: first.x, y: lowestRoomY, z: first.z },
      message: `The enclosed room at y=${lowestRoomY} (${component.length} interior cells, starting at (${first.x},${lowestRoomY},${first.z})) has no passable entrance from outside. Add a "*_door" (with half "lower"/"upper" or "empty" at y+1) or a full 1x2 "empty" doorway AFTER wall regions (a 1x1 hole or window is not walkable).`,
    });
  }

  return issues;
}

function validateNetherPortalFrames(
  title: string,
  plannedByKey: ReadonlyMap<string, SpatialBlueprintCell>,
  observedByKey: ReadonlyMap<string, SpatialBlueprintObservedCell>,
): BlueprintDesignValidationIssue[] {
  const plannedObsidian: SpatialBlueprintCell[] = [];
  let hasPlannedPortal = false;
  for (const cell of plannedByKey.values()) {
    if (cell.expect === "obsidian") plannedObsidian.push(cell);
    else if (cell.expect === "nether_portal") hasPlannedPortal = true;
  }
  if (plannedObsidian.length < 4) return [];

  const xs = new Set<number>();
  const ys = new Set<number>();
  const zs = new Set<number>();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const { x, y, z } of plannedObsidian) {
    xs.add(x);
    ys.add(y);
    zs.add(z);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const hasPlanarFrameOpening = (axis: "x" | "z", fixedCoord: number): boolean => {
    const byCol = new Map<number, Set<number>>();
    for (const c of plannedObsidian) {
      if ((axis === "x" ? c.z : c.x) !== fixedCoord) continue;
      const col = axis === "x" ? c.x : c.z;
      let colYs = byCol.get(col);
      if (!colYs) {
        colYs = new Set<number>();
        byCol.set(col, colYs);
      }
      colYs.add(c.y);
    }
    const pillarRanges = new Map<number, { minY: number; maxY: number }>();
    for (const [col, colYs] of byCol) {
      let minRunY = Infinity;
      let maxRunY = -Infinity;
      for (const y of colYs) {
        if (colYs.has(y + 1)) {
          if (y < minRunY) minRunY = y;
          if (y + 1 > maxRunY) maxRunY = y + 1;
        }
      }
      if (minRunY <= maxRunY) pillarRanges.set(col, { minY: minRunY, maxY: maxRunY });
    }
    const pillars = [...pillarRanges.keys()].sort((a, b) => a - b);
    for (let i = 0; i < pillars.length - 1; i += 1) {
      const left = pillars[i];
      const right = pillars[i + 1];
      if (right - left < 2) continue;
      const lInfo = pillarRanges.get(left)!;
      const rInfo = pillarRanges.get(right)!;
      const overlapMinY = Math.max(lInfo.minY, rInfo.minY);
      const overlapMaxY = Math.min(lInfo.maxY, rInfo.maxY);
      for (let y = overlapMinY; y <= overlapMaxY; y += 1) {
        for (let col = left + 1; col < right; col += 1) {
          const x = axis === "x" ? col : fixedCoord;
          const z = axis === "x" ? fixedCoord : col;
          if (plannedByKey.get(keyOf(x, y, z))?.expect !== "obsidian") return true;
        }
      }
    }
    return false;
  };
  const planarFrameCandidate = ys.size >= 3 && (
    (zs.size === 1 && hasPlanarFrameOpening("x", minZ)) ||
    (xs.size === 1 && hasPlanarFrameOpening("z", minX))
  );
  if (!planarFrameCandidate && !PORTAL_TITLE_PATTERN.test(title) && !hasPlannedPortal) return [];

  const occupancy = new Map<string, string>();
  const obsidianCoords: SpatialCellCoord[] = [];
  for (const [key, { x, y, z, status, empty, actual }] of observedByKey) {
    if (status === "observed" && !empty && actual !== null) {
      occupancy.set(key, actual);
      if (actual === "obsidian" && !plannedByKey.has(key)) obsidianCoords.push({ x, y, z });
    }
  }
  for (const [key, { x, y, z, expect }] of plannedByKey) {
    occupancy.set(key, expect);
    if (expect === "obsidian") obsidianCoords.push({ x, y, z });
  }
  const isObsidian = (x: number, y: number, z: number) => occupancy.get(keyOf(x, y, z)) === "obsidian";
  const isPortalInteriorOpen = (x: number, y: number, z: number) => {
    const label = occupancy.get(keyOf(x, y, z));
    return label === undefined || label === "empty" || label === "nether_portal";
  };

  for (const { x, y: footY, z } of obsidianCoords) {
    const y0 = footY + 1;
    for (const [dx, dz] of [[1, 0], [0, 1]] as const) {
      if (!isObsidian(x - dx, y0, z - dz)) continue;
      for (let w = 0; w <= 21; w += 1) {
        const cx = x + dx * w;
        const cz = z + dz * w;
        if (isObsidian(cx, y0, cz)) {
          if (w >= 2) {
            for (let h = 1; h <= 21; h += 1) {
              const rowY = y0 + h;
              let allTopObsidian = true;
              for (let u = 0; u < w; u += 1) {
                if (!isObsidian(x + dx * u, rowY, z + dz * u)) {
                  allTopObsidian = false;
                  break;
                }
              }
              if (h >= 3 && allTopObsidian) {
                let usesPlannedObsidian = false;
                for (let u = 0; u < w && !usesPlannedObsidian; u += 1) {
                  if (plannedByKey.get(keyOf(x + dx * u, footY, z + dz * u))?.expect === "obsidian" ||
                      plannedByKey.get(keyOf(x + dx * u, rowY, z + dz * u))?.expect === "obsidian") {
                    usesPlannedObsidian = true;
                  }
                }
                for (let v = 0; v < h && !usesPlannedObsidian; v += 1) {
                  if (plannedByKey.get(keyOf(x - dx, y0 + v, z - dz))?.expect === "obsidian" ||
                      plannedByKey.get(keyOf(cx, y0 + v, cz))?.expect === "obsidian") {
                    usesPlannedObsidian = true;
                  }
                }
                if (usesPlannedObsidian) return [];
              }
              if (!isObsidian(x - dx, rowY, z - dz) || !isObsidian(cx, rowY, cz)) break;
              let rowOpen = true;
              for (let u = 0; u < w; u += 1) {
                if (!isPortalInteriorOpen(x + dx * u, rowY, z + dz * u)) {
                  rowOpen = false;
                  break;
                }
              }
              if (!rowOpen) break;
            }
          }
          break;
        }
        if (!isObsidian(cx, footY, cz) || !isPortalInteriorOpen(cx, y0, cz)) break;
      }
    }
  }

  return [{
    code: "invalid_nether_portal_frame",
    severity: "error",
    cell: { x: plannedObsidian[0].x, y: plannedObsidian[0].y, z: plannedObsidian[0].z },
    message: `Planned obsidian (${plannedObsidian.length} cells spanning x=${minX}..${maxX}, y=${minY}..${maxY}, z=${minZ}..${maxZ}) does not form a valid vertical Nether portal frame. Minecraft Java 1.20.1 requires a rectangular interior opening >= 2 wide x 3 tall (max 21x21) filled only with "empty" (or already-lit "nether_portal", never "fire"), bounded by continuous obsidian on the bottom sill, top lintel, and both vertical pillars (4 corners optional; minimum 10 obsidian for a 4x5 frame). Do not copy a malformed observed obsidian frame; redesign a valid frame and overwrite stray blocks.`,
  }];
}

export const MINECRAFT_BLUEPRINT_DESIGN_PROMPT = [
  "Minecraft Java 1.20.1 Voxel Architecture & Terrain Rules (factual mechanics only):",
  "1. Block vocabulary: use exact lowercase Minecraft block ids (e.g., dirt, grass_block, farmland, water, lava, wheat, cobblestone, oak_planks, oak_log, oak_fence, oak_door, torch, glass, obsidian) or \"empty\" for required-empty air/clearance cells.",
  "2. Farm & Irrigation mechanics:",
  "   - To hydrate `farmland`, provide `water` within Chebyshev horizontal distance <= 4 (max(|dx|,|dz|) <= 4) at the same y level or y+1. Unhydrated farmland (moisture=0) without crops reverts on random ticks to `dirt`.",
  "   - A single central `water` source cell at (cx, y, cz) irrigates up to a 9x9 farmland area around it; larger farms or buildings (up to 16x16x16 / 16,384 cells) are fully supported via compact box `regions[]` + point `cells[]` overrides and optional block `properties` (e.g. `facing`, `half`, `axis`, `waterlogged`).",
  "   - Include solid containment around any placed `water` (and a solid block below `water` and `farmland` so water never spills out or floats over a pit).",
  "   - On flat ground, excavate recessed `water` basin cells at ground y. Preserve or build a solid floor at y-1 and solid containment on all four horizontal sides before pouring. Existing solid `dirt` and `grass_block` can contain the water.",
  "   - Preserve observed natural solid soil (`dirt`, `grass_block`, `stone`, etc.) beneath open farms and level plots: align `farmland`/`water` with the dominant observed surface layer and use `\"role\": \"subgrade\"` only to backfill observed pits/cavities, rather than excavating intact natural ground just to replace it with a full-footprint `cobblestone` sub-floor beneath `farmland`.",
  "   - An actor at `feet.y` of 65.0 on full-block ground stands on the surface block at `y = Math.floor(feet.y) - 1` (64). When a request gives a standing y, use the observed solid surface layer for recessed `water` and tilled `farmland` (y = 64, below the air layer at y = 65).",
  "   - Use a hoe to convert `dirt` or `grass_block` to `farmland` in place. For these conversions, never clear farmland targets to \"empty\" first.",
  "   - Every `farmland` cell MUST have \"empty\" or a crop (`wheat`, `carrots`, `potatoes`, `beetroots`, `melon_stem`, `pumpkin_stem`) directly above it at y+1; a solid block directly above farmland turns it back to dirt.",
  "   - Water/lava placement uses `item.use` with `water_bucket` / `lava_bucket` (after scooping a source block with an empty `bucket`). If `water_bucket` is not in availableMaterials and no natural water is observed at the chosen y level, list `water_bucket` (or `bucket` + water source) in `route.prerequisites` OR place the plot at observed natural water shoreline y.",
  "3. Terrain leveling and architectural components",
  "   - Inspect the footprint heightmap for depressions and check any reported perimeter apron drops. Canopy (`*_leaves`, logs), `grass`/`tall_grass` and `fern`/`large_fern` can obstruct placement sightlines. In `p1_clear_level`, clear obstructions (`expect: \"empty\"`) and backfill pits, holes and foundation gaps down to observed solid ground with blocks such as `dirt` or `cobblestone`. Never bridge a hollow wall ring, floor, `farmland` or `water` cell over an observed cavity or non-supporting vegetation.",
  "   - Equivalent natural materials satisfy the same target within each group. On empty targets, `grass_block`, `coarse_dirt`, `podzol`, `mycelium` and `rooted_dirt` use `placeWith: \"dirt\"`. `stone`, `andesite`, `diorite`, `granite` and `tuff` use `placeWith: \"cobblestone\"`. `deepslate` uses `placeWith: \"cobbled_deepslate\"`. `farmland` and `dirt_path` remain distinct functional blocks.",
  "   - Use `\"role\": \"subgrade\"` only on observed pit-backfill or observed rough footing in `regions[]` or `cells[]` to allow interchangeable solid fill with `dirt` as the default placement. Do not declare unobserved underground `\"role\": \"subgrade\"` layers beneath already-observed solid ground unless the cell directly above is planned `\"empty\"` (excavated). Keep architectural walls, portal frames and farm blocks at their specified materials and roles.",
  "   - Keep continuous solid footing beneath interior ground-floor walking space (`expect: \"empty\"`), each `*_door` sill and both entry and exit thresholds (along `facing` and its opposite), and each phase's `suggestedVantage` when used.",
  "   - Grade bumps and fill pits within `siteBounds` around doorways and walkways. Where the observed perimeter apron drops just outside `siteBounds`, avoid an unguarded doorway or vantage leading into the pit and record the adjacent pit coordinates in `route.warnings`.",
  "   - Declare 1-2 blocks of \"empty\" clearance over ground, floors or crops where headroom or sunlight is needed so reconciliation identifies obstructions.",
  "   - Enclosed buildings MUST declare: (a) a continuous solid floor across the entire interior footprint (`cobblestone`, `stone_bricks`, `*_planks`, not subgrade), (b) four explicit perimeter walls (or interior `expect: \"empty\"` AFTER wall boxes so rooms never fill solid), and (c) >= 2-3 blocks of headroom. `*_log`/`*_wood` use `properties.axis` (\"x\"/\"y\"/\"z\"); infill walls may use `glass`, `glass_pane` or `*_fence`.",
  "   - Enclosed buildings MUST have a passable entrance (`*_door` or 1x2 \"empty\" opening, never sealed or 1x1) with clear outside/inside cells (no blocking walls/chests/furnaces). A `*_door` uses `facing`, `half` (\"lower\"/\"upper\"), `hinge` (\"left\"/\"right\") and `open` (true/false); reserve y+1 as \"empty\" or `half: \"upper\"`, with lintel at y+2. When wood is available for a requested door, declare `*_door` and list it in `route.prerequisites` if uncrafted.",
  "   - Stepped, pitched or overhanging roofs can use `*_stairs` with `properties` for `facing`, `half` (\"bottom\"/\"top\") and `shape` (e.g. \"straight\"), or `*_slab` with `properties.type` (\"bottom\"/\"top\"/\"double\").",
  "   - `*_trapdoor`, `*_fence_gate`, `wall_torch` and `ladder` use horizontal `facing` (north/south/east/west). Other lighting options include `torch` and `lantern`.",
  "   - The standing player hitbox is 0.6 blocks wide by 1.8 high. Reserving >= 3 blocks of \"empty\" headroom over walking space prevents ceiling suffocation and camera clipping. Allow separate space for fixtures such as `crafting_table`, `furnace` or `chest`. A `*_bed` spans 2 horizontal blocks.",
  "   - Access Infrastructure & Existing-Frame Inclusion: When building or repairing stairs, ramps, walkways, bridges or portal and doorway landings, include kept existing frame, portal and step blocks inside `siteBounds`. Initial reconciliation marks already-present blocks `matched` and keeps them in the blueprint for explosion patrol.",
  "   - Nether Portal Geometry: A valid vertical Nether portal needs a rectangular \"empty\" interior opening >= 2 wide x 3 tall (up to 21x21) bounded by continuous `obsidian` on the bottom sill, top lintel, and both vertical pillars (4 corners optional; minimum 4x5 outer = 10 `obsidian`, so a hut enclosing a portal with sill at y needs roof ceiling at y+5 or lintel cleanly integrated at y+4). Never declare `fire` or `soul_fire` in a blueprint (keep unlit openings \"empty\" and ignite after building), and NEVER copy a malformed/too-narrow observed obsidian frame—redesign a valid 2x3+ opening and overwrite stray blocks.",
  "   - Connect stairs and ramps to the lower perimeter ground inside `siteBounds` with <= 1 block of rise or drop per cardinal step (|Δy| <= 1), >= 2 blocks of body clearance, and a clear y+2 cell above the lower stance on a full-block jump.",
  "     Backfill approach-side pits where the lowest tread would end >= 2 blocks above the ground, even with a higher ledge behind the frame.",
  "   - Above each planned stair or ramp tread at block y, reserve `expect: \"empty\"` at y+1 and y+2, plus y+3 above the lower full block on a Δy=+1 step-up. `blueprint__plan` flags pillar and rubble obstructions in these cells as `misplaced` for clearing.",
  "4. Resumable construction and placement access (`route.phases`)",
  "   - Assign every cell in `cells[]` to a phase. Order the chosen building components bottom-up from clearing, leveling and foundation through lower walls, upper walls, roof and interior fixtures. Each solid needs a face-connected path to existing terrain or earlier construction.",
  "   - Separate ground-level clearing, pit backfill, and foundation phases from raised perimeter edging, walls, or upper layers via `dependsOn` (do not bundle multi-layer site clearing, subgrade backfill, foundation, and raised perimeter edging/walls into one phase, or early upper perimeter blocks can occlude unfinished lower ground).",
  "   - For planned farm irrigation, excavate and contain the basin before pouring `water` in the water phase. Set `dependsOn` for the later tilling phase to include the water phase, and set `dependsOn` for the later planting phase to include the tilling phase. Never combine planned `water` with the `farmland` it irrigates, or planned `farmland` with its crops, in the same phase.",
  "   - Roof overhangs and lintels placed early can hide lower wall supports (`support_face_not_visible`). From a fixed vantage, near floor cells can hide far supports. Place the far floor cells first when they share a sightline.",
  "   - Set `suggestedVantage` to a reachable adjacent standing position outside the phase cells. On a surface with its top at feet.y, `eye.y = feet.y + 1.62`. Allow ~3.5-4.2 blocks of working placement reach from the eye to a visible face (survival limit ~4.5 blocks).",
  "   - Clicking a full block's `up` face requires `eye.y > support.y + 1`. With feet at y, the highest cell placeable this way is y+1. At y+2 or higher, click a visible side face of an already-placed neighbor or step up.",
  "   - Give layers >= 2 blocks above surrounding ground a dedicated upper phase. Choose an elevated, reachable `suggestedVantage` or describe temporary step-up/pillar access in `phase.note`.",
  "   - If upper walls or roofs >= 2 blocks above ground require temporary pillars (e.g. `dirt` or `cobblestone` scaffolding alongside exterior walls or inside the room), include a final cleanup phase whose `dependsOn` lists the applicable upper wall and roof phases.",
  "     Reserve `expect: \"empty\"` for the air cells in a 1-block exterior perimeter collar within `siteBounds` from ground + 1 through roof height, and for interior clearance. Keep planned overhangs and fixtures at their specified blocks. `blueprint__plan` flags observed leftover pillar blocks in the reserved cells as `misplaced` for dismantling before completion.",
  "     During cleanup, `blueprint__plan` preserves placed interior fixtures and furnishings such as chests, beds, furnaces, workstations, lighting, carpets, and signs in `expect: \"empty\"` clearance cells.",
  "5. Architectural Craft & Lived-In Vocabulary (match `intent`, biome and `availableMaterials`; keep shelters/farms/repairs compact)",
  "   - Style & relief: follow the aesthetic, silhouette and palette requested in `intent`. Separate base/plinth, corner frame/pilasters (`*_log` `axis: \"y\"`, `stone_bricks`, `cut_sandstone`), infill walls, and inset `glass_pane`/`*_fence`/`*_trapdoor` openings with `*_stairs`/`*_slab` sills or shutters.",
  "   - Roofs by form (no flat same-facing stair sheets or thick solid cakes): pitched/gable roofs use 1-block-thick opposing `*_stairs` strips stepping inward by 1 block per layer (`facing: \"east\"`/`\"west\"`, 1-block overhang in the roof phase inside `siteBounds`), `*_slab` ridge and gable triangles; flat, desert, modern or fortified roofs use `*_slab`/`*_stairs` cornices, `*_wall`/crenellated parapets or terraces; towers or pavilions use stepped eaves or tapered crowns. On >= 7x7 footprints, add style-fit accents (porch, balcony, buttress or chimney).",
  "   - Entries, zones & variants: install `*_door` when wood is available (1-block-per-step entry stairs if raised, 1x2 clear thresholds), group interiors into functional zones matching `intent` with warm lighting (`lantern`/`wall_torch`), and add light exterior grounding in spare margin. You may use low-cost craftable architectural variants from available wood/stone/sand families (`*_stairs`, `*_slab`, `*_fence`, `*_trapdoor`, `*_door`, `*_wall`, `stone_bricks`, `cut_sandstone`, `glass_pane`, `barrel`, `chest`, `lantern`) and list uncrafted items in `route.prerequisites`. Dyed textiles (`*_bed`, `*_carpet`, `*_wool`, `*_banner`, `*_shulker_box`) ALWAYS use a dye color prefix (`white_carpet`, `red_bed`—NEVER a wood species), only when wool or textiles fit `intent`. Keep masses in `regions[]` and focal accents in ~15-45 `cells[]`.",
  "   - Material budget fit: for compact functional shelters, portal huts, and utility enclosures, prioritize the abundant bulk materials reported in `availableMaterials` (e.g. `cobblestone` / `cobbled_deepslate` when wood is scarce) and keep wall/roof bulk within or close to `availableMaterials` rather than specifying large uncarried wood shells.",
].join("\n");

const SUBGRADE_PLACE_WITH = "dirt";
const MAX_AUTO_BACKFILL_DEPTH = 16;
const MAX_REPORTED_PIT_COORDS = 24;

function computeFootprintAndGroundCourse(
  plannedByKey: ReadonlyMap<string, SpatialBlueprintCell>,
  observedByKey: ReadonlyMap<string, SpatialBlueprintObservedCell>,
) {
  // Use the most common natural footing height, favoring the higher course in a tie.
  const footingCounts = new Map<number, number>();
  let groundCourseY = -Infinity;
  let bestCount = 0;
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const cell of plannedByKey.values()) {
    const { x, y, z } = cell;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
    if (NON_SUPPORTING_BLOCKS.has(cell.expect)) continue;
    const belowKey = keyOf(x, y - 1, z);
    if (!plannedByKey.has(belowKey) && observedSolid(observedByKey.get(belowKey))) {
      const count = (footingCounts.get(y) ?? 0) + 1;
      footingCounts.set(y, count);
      if (count > bestCount || (count === bestCount && y > groundCourseY)) {
        groundCourseY = y;
        bestCount = count;
      }
    }
  }
  const distanceFromFootprint = (x: number, z: number) =>
    Math.max(0, minX - x, x - maxX, minZ - z, z - maxZ);
  return { groundCourseY, bestCount, distanceFromFootprint };
}

function findSubBoundsCavity(
  x: number,
  startY: number,
  z: number,
  siteMinY: number,
  plannedByKey: ReadonlyMap<string, SpatialBlueprintCell>,
  observedByKey: ReadonlyMap<string, SpatialBlueprintObservedCell>,
  nonSupporting: ReadonlySet<string> = NON_SUPPORTING_BLOCKS,
): SpatialCellCoord | undefined {
  if (!Number.isFinite(siteMinY) || startY < siteMinY) return undefined;
  for (let y = startY; y >= siteMinY; y -= 1) {
    const key = keyOf(x, y, z);
    if (plannedByKey.has(key) || !observedGap(observedByKey.get(key), nonSupporting)) return undefined;
  }
  const belowSiteKey = keyOf(x, siteMinY - 1, z);
  return !plannedByKey.has(belowSiteKey) && observedGap(observedByKey.get(belowSiteKey), nonSupporting)
    ? { x, y: siteMinY - 1, z }
    : undefined;
}

/**
 * Deterministically backfills unplanned observed terrain pits beneath planned
 * footings, thresholds, farm/water cells, ground-floor walking surfaces, and
 * phase `suggestedVantage` stances within `siteBounds`, inserting them as
 * `role: "subgrade"` cells into the earliest clearing/root phase before
 * static validation runs. Never overwrites explicit planned cells, never writes
 * outside `siteBounds`, and never fabricates floating fill over cavities that
 * extend below `siteBounds.min.y`.
 */
export function normalizeMinecraftBlueprintDesign(input: {
  readonly title: string;
  readonly cells: readonly SpatialBlueprintCell[];
  readonly route: SpatialConstructionRoute;
  readonly observedCells?: readonly SpatialBlueprintObservedCell[];
  readonly siteBounds?: SpatialBlueprintBounds;
}): {
  readonly cells: readonly SpatialBlueprintCell[];
  readonly route: SpatialConstructionRoute;
} {
  if (!input.observedCells?.length || input.cells.length === 0) {
    return { cells: input.cells, route: input.route };
  }
  const plannedByKey = new Map<string, SpatialBlueprintCell>();
  for (const cell of input.cells) {
    plannedByKey.set(keyOf(cell.x, cell.y, cell.z), cell);
  }
  const plannedSolidAt = (key: string) => {
    const cell = plannedByKey.get(key);
    return cell !== undefined && !NON_SUPPORTING_BLOCKS.has(cell.expect);
  };
  const observedByKey = new Map<string, SpatialBlueprintObservedCell>();
  for (const obs of input.observedCells) {
    observedByKey.set(keyOf(obs.x, obs.y, obs.z), obs);
  }
  const siteBounds = input.siteBounds;
  const siteMinY = siteBounds?.min.y ?? -Infinity;
  const inSiteBounds = ({ x, y, z }: SpatialCellCoord): boolean => {
    if (siteBounds === undefined) return true;
    const { min, max } = siteBounds;
    return x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z;
  };

  const backfillByKey = new Map<string, SpatialBlueprintCell>();
  const backfillColumn = (
    x: number,
    startY: number,
    z: number,
    gapSet: ReadonlySet<string> = NON_SUPPORTING_BLOCKS,
  ) => {
    if (!inSiteBounds({ x, y: startY, z })) return;
    if (findSubBoundsCavity(x, startY, z, siteMinY, plannedByKey, observedByKey, gapSet) !== undefined) {
      return;
    }
    const pending: SpatialCellCoord[] = [];
    let y = startY;
    for (; inSiteBounds({ x, y, z }) && startY - y < MAX_AUTO_BACKFILL_DEPTH; y -= 1) {
      const key = keyOf(x, y, z);
      const planned = plannedByKey.get(key);
      if (planned !== undefined) {
        if (NON_SUPPORTING_BLOCKS.has(planned.expect)) return;
        break;
      }
      if (backfillByKey.has(key)) break;
      if (!observedGap(observedByKey.get(key), gapSet)) break;
      pending.push({ x, y, z });
    }
    if (pending.length === 0) return;
    // Refuse unbounded backfill if no non-gap support was reached within MAX_AUTO_BACKFILL_DEPTH.
    if (
      startY - y >= MAX_AUTO_BACKFILL_DEPTH &&
      inSiteBounds({ x, y, z }) &&
      !plannedSolidAt(keyOf(x, y, z)) &&
      observedGap(observedByKey.get(keyOf(x, y, z)), gapSet)
    ) {
      return;
    }
    for (const coord of pending) {
      const key = keyOf(coord.x, coord.y, coord.z);
      backfillByKey.set(key, { ...coord, expect: SUBGRADE_PLACE_WITH, role: "subgrade" });
    }
  };

  // 1. Farmland, water, and lower-door sill pits.
  const lowerDoors: SpatialBlueprintCell[] = [];
  for (const cell of plannedByKey.values()) {
    const { x, y, z, expect } = cell;
    const door = isLowerDoor(cell);
    if (door) lowerDoors.push(cell);
    if (expect !== "farmland" && expect !== "water" && !door) continue;
    const belowKey = keyOf(x, y - 1, z);
    if (!plannedByKey.has(belowKey) && observedGap(observedByKey.get(belowKey))) {
      backfillColumn(x, y - 1, z, NON_SUPPORTING_BLOCKS);
    }
  }

  // 2. Doorway thresholds inside footprint.
  const { groundCourseY, bestCount, distanceFromFootprint } = computeFootprintAndGroundCourse(
    plannedByKey,
    observedByKey,
  );
  for (const { x, y, z, properties } of lowerDoors) {
    const facing = properties?.facing;
    const alongX = facing === "east" || facing === "west";
    if (!alongX && facing !== "north" && facing !== "south") continue;
    for (const delta of [-1, 1]) {
      const tx = alongX ? x + delta : x;
      const tz = alongX ? z : z + delta;
      if (distanceFromFootprint(tx, tz) !== 0) continue;
      const belowKey = keyOf(tx, y - 1, tz);
      if (plannedSolidAt(keyOf(tx, y, tz)) || plannedByKey.has(belowKey)) continue;
      if (observedGap(observedByKey.get(belowKey), FLUID_BLOCKS)) {
        backfillColumn(tx, y - 1, tz, FLUID_BLOCKS);
      }
    }
  }

  // 3. Foundation column pits and ground-floor interior walking pits.
  if (bestCount > 0) {
    const foundationColumns = new Map<string, { x: number; z: number; minY: number; maxY: number }>();
    for (const { x, y, z, expect } of plannedByKey.values()) {
      if (y > groundCourseY || NON_SUPPORTING_BLOCKS.has(expect)) continue;
      const key = `${x},${z}`;
      const column = foundationColumns.get(key);
      if (column) {
        column.minY = Math.min(column.minY, y);
        column.maxY = Math.max(column.maxY, y);
      } else {
        foundationColumns.set(key, { x, z, minY: y, maxY: y });
      }
    }
    for (const { x, z, minY, maxY } of foundationColumns.values()) {
      const belowKey = keyOf(x, minY - 1, z);
      if (!plannedByKey.has(belowKey) && observedGap(observedByKey.get(belowKey))) {
        backfillColumn(x, minY - 1, z, NON_SUPPORTING_BLOCKS);
      }
      for (let y = minY + 1; y < maxY; y += 1) {
        const key = keyOf(x, y, z);
        if (!plannedByKey.has(key) && observedGap(observedByKey.get(key))) {
          backfillColumn(x, y, z, NON_SUPPORTING_BLOCKS);
        }
      }
    }
    for (const { x, y, z, expect } of plannedByKey.values()) {
      if (expect !== "empty" || y !== groundCourseY) continue;
      const belowKey = keyOf(x, y - 1, z);
      if (!plannedByKey.has(belowKey) && observedGap(observedByKey.get(belowKey), FLUID_BLOCKS)) {
        backfillColumn(x, y - 1, z, FLUID_BLOCKS);
      }
    }
  }

  // 4. Phase suggestedVantage footing pits inside siteBounds.
  for (const phase of input.route.phases) {
    const vantage = phase.suggestedVantage;
    if (vantage === undefined) continue;
    const footY = vantage.y - 1;
    const belowKey = keyOf(vantage.x, footY, vantage.z);
    if (!plannedByKey.has(belowKey) && observedGap(observedByKey.get(belowKey))) {
      backfillColumn(vantage.x, footY, vantage.z, NON_SUPPORTING_BLOCKS);
    }
  }

  if (backfillByKey.size === 0) {
    return { cells: input.cells, route: input.route };
  }
  const addedCells = [...backfillByKey.values()].sort(
    (a, b) => a.y - b.y || a.x - b.x || a.z - b.z,
  );
  const addedCoords: SpatialCellCoord[] = addedCells.map(({ x, y, z }) => ({ x, y, z }));
  const cells = [...addedCells, ...input.cells];
  const phases = input.route.phases;
  if (phases.length === 0) {
    return { cells, route: input.route };
  }
  const clearPhaseIdx = phases.findIndex((phase) => phase.phaseId === "p1_clear_level");
  const rootPhaseIdx = clearPhaseIdx >= 0
    ? clearPhaseIdx
    : Math.max(0, phases.findIndex((phase) => !(phase.dependsOn?.length)));
  const updatedPhases = phases.map((phase, index) =>
    index === rootPhaseIdx
      ? { ...phase, cells: [...addedCoords, ...phase.cells] }
      : phase,
  );
  return {
    cells,
    route: { ...input.route, phases: updatedPhases },
  };
}

function validateMinecraftBlueprintDesign(input: {
  readonly title: string;
  readonly cells: readonly SpatialBlueprintCell[];
  readonly phases?: readonly SpatialConstructionPhase[];
  readonly observedCells?: readonly SpatialBlueprintObservedCell[];
  readonly siteBounds?: SpatialBlueprintBounds;
}): readonly BlueprintDesignValidationIssue[] {
  const issues: BlueprintDesignValidationIssue[] = [];
  const plannedByKey = new Map<string, SpatialBlueprintCell>();
  const clearedBeforeReplacement = new Set<string>();
  const plannedWater: SpatialCellCoord[] = [];
  const farmlandCells: SpatialBlueprintCell[] = [];
  const cropCells: SpatialBlueprintCell[] = [];

  for (const cell of input.cells) {
    if (
      cell.expect === "material" ||
      cell.expect === "override_material" ||
      cell.expect.startsWith("<")
    ) {
      issues.push({
        code: "invalid_block_placeholder",
        severity: "error",
        message: `cell (${cell.x},${cell.y},${cell.z}) uses placeholder label "${cell.expect}"; use an exact lowercase Minecraft block id (e.g. dirt, cobblestone, farmland, water) or "empty".`,
        cell: { x: cell.x, y: cell.y, z: cell.z },
      });
    }
    const badDyedSuffix = invalidDyedBlockPrefix(cell.expect);
    if (badDyedSuffix !== undefined) {
      issues.push({
        code: "invalid_dyed_block_prefix",
        severity: "error",
        message: `cell (${cell.x},${cell.y},${cell.z}) uses invalid block id "${cell.expect}"; "*${badDyedSuffix}" requires a Minecraft dye color prefix (e.g. "white${badDyedSuffix}", "brown${badDyedSuffix}", "red${badDyedSuffix}"), never a wood species.`,
        cell: { x: cell.x, y: cell.y, z: cell.z },
      });
    }
    if (UNPLACEABLE_TRANSIENT_BLOCKS.has(cell.expect)) {
      issues.push({
        code: "unplaceable_transient_block",
        severity: "error",
        message: `cell (${cell.x},${cell.y},${cell.z}) declares "${cell.expect}", which cannot be placed as a building block. Keep unlit portal openings and fireboxes as "empty" (or use "campfire"/"soul_campfire") and ignite after construction.`,
        cell: { x: cell.x, y: cell.y, z: cell.z },
      });
    }
    const key = keyOf(cell.x, cell.y, cell.z);
    const previous = plannedByKey.get(key);
    if (previous !== undefined && NON_SUPPORTING_BLOCKS.has(previous.expect)) clearedBeforeReplacement.add(key);
    plannedByKey.set(key, cell);
    if (cell.expect === "water") {
      plannedWater.push(cell);
    } else if (cell.expect === "farmland") {
      farmlandCells.push(cell);
    } else if (CROP_BLOCKS.has(cell.expect)) {
      cropCells.push(cell);
    }
  }

  const plannedSolidAt = (key: string) => {
    const cell = plannedByKey.get(key);
    return cell !== undefined && !NON_SUPPORTING_BLOCKS.has(cell.expect);
  };
  const observedByKey = new Map<string, SpatialBlueprintObservedCell>();
  for (const obs of input.observedCells ?? []) {
    observedByKey.set(keyOf(obs.x, obs.y, obs.z), obs);
  }
  const observedWater = [...observedByKey.values()].filter((obs) => obs.status === "observed" && obs.actual === "water");

  // 1. Every farmland cell must be irrigated (water within Chebyshev <= 4 at y or y+1).
  const finalWater = [
    ...plannedWater,
    ...observedWater.filter(({ x, y, z }) => !plannedByKey.has(keyOf(x, y, z))),
  ];
  const hydratedFarmland: SpatialBlueprintCell[] = [];
  let unhydratedCount = 0;
  let firstUnhydrated: SpatialCellCoord | undefined;
  for (const cell of farmlandCells) {
    if (finalWater.some((water) => hydrates(water, cell))) {
      hydratedFarmland.push(cell);
    } else {
      unhydratedCount += 1;
      firstUnhydrated ??= { x: cell.x, y: cell.y, z: cell.z };
    }
  }
  if (unhydratedCount > 0) {
    issues.push({
      code: "unhydrated_farmland",
      severity: "error",
      message: `${unhydratedCount}/${farmlandCells.length} farmland cell(s) have no water within 4 horizontal blocks at the same y (or y+1); add a contained water source cell in the blueprint or align with observed water.`,
      ...(firstUnhydrated === undefined ? {} : { cell: firstUnhydrated }),
    });
  }

  // 2. Farmland cannot have a solid non-crop block declared directly above it.
  for (const cell of farmlandCells) {
    const above = plannedByKey.get(keyOf(cell.x, cell.y + 1, cell.z));
    if (above !== undefined && !PASSABLE_ABOVE_FARMLAND.has(above.expect)) {
      issues.push({
        code: "farmland_blocked_above",
        severity: "error",
        message: `farmland at (${cell.x},${cell.y},${cell.z}) has solid block "${above.expect}" declared directly above it at y+1, which reverts farmland to dirt.`,
        cell: { x: cell.x, y: cell.y + 1, z: cell.z },
      });
    }
  }

  // 3. Crops must sit directly on farmland (declared in blueprint or already observed).
  for (const cell of cropCells) {
    const belowKey = keyOf(cell.x, cell.y - 1, cell.z);
    const belowPlanned = plannedByKey.get(belowKey);
    const belowObserved = observedByKey.get(belowKey);
    const hasFarmland =
      belowPlanned !== undefined
        ? belowPlanned.expect === "farmland"
        : belowObserved?.status === "observed" && belowObserved.actual === "farmland";
    if (!hasFarmland) {
      const belowDetail =
        belowPlanned !== undefined
          ? `, but (${cell.x},${cell.y - 1},${cell.z}) is planned as "${belowPlanned.expect}"` +
            (FLUID_BLOCKS.has(belowPlanned.expect)
              ? `; override (${cell.x},${cell.y},${cell.z}) to "empty" in cells[] after the crop region`
              : "")
          : belowObserved?.status === "observed" && belowObserved.actual !== null
            ? `, but (${cell.x},${cell.y - 1},${cell.z}) is observed as "${belowObserved.actual}"`
            : "";
      issues.push({
        code: "crop_missing_farmland",
        severity: "error",
        message: `crop "${cell.expect}" at (${cell.x},${cell.y},${cell.z}) requires farmland directly below at (${cell.x},${cell.y - 1},${cell.z})${belowDetail}.`,
        cell: { x: cell.x, y: cell.y, z: cell.z },
      });
    }
  }

  // 4. Warn if placed water/lava has an observed open horizontal edge not bounded in blueprint.
  for (const cell of input.cells) {
    if (!FLUID_BLOCKS.has(cell.expect)) continue;
    const neighbors = [
      { x: cell.x + 1, y: cell.y, z: cell.z },
      { x: cell.x - 1, y: cell.y, z: cell.z },
      { x: cell.x, y: cell.y, z: cell.z + 1 },
      { x: cell.x, y: cell.y, z: cell.z - 1 },
    ];
    for (const n of neighbors) {
      const nk = keyOf(n.x, n.y, n.z);
      const nPlanned = plannedByKey.get(nk);
      if (nPlanned !== undefined) {
        if (nPlanned.expect === "empty") {
          issues.push({
            code: "fluid_may_spill",
            severity: "warning",
            message: `${cell.expect} at (${cell.x},${cell.y},${cell.z}) borders planned empty cell (${n.x},${n.y},${n.z}) and may spill.`,
            cell: { x: cell.x, y: cell.y, z: cell.z },
          });
          break;
        }
        continue;
      }
      const nObs = observedByKey.get(nk);
      if (nObs !== undefined && nObs.status === "observed" && nObs.empty) {
        issues.push({
          code: "fluid_may_spill",
          severity: "warning",
          message: `${cell.expect} at (${cell.x},${cell.y},${cell.z}) borders observed air at (${n.x},${n.y},${n.z}); add rim containment if spilling is undesired.`,
          cell: { x: cell.x, y: cell.y, z: cell.z },
        });
        break;
      }
    }
  }

  // 5. Check route coverage and farm prerequisites when construction phases are supplied.
  if (input.phases?.length) {
    // Match blueprint__plan: take the first ready phase, or fall back to the first remaining.
    const remaining = [...input.phases];
    const execRank = new Map<string, number>();
    const phaseByKey = new Map<string, string>();
    const clearedRankByKey = new Map<string, number>();
    while (remaining.length > 0) {
      const ready = remaining.findIndex((phase) => phase.dependsOn?.every((id) => execRank.has(id)) ?? true);
      const [phase] = remaining.splice(Math.max(0, ready), 1);
      execRank.set(phase.phaseId, execRank.size);
      for (const { x, y, z } of phase.cells) {
        const key = keyOf(x, y, z);
        const earlierPhase = phaseByKey.get(key);
        if (earlierPhase === undefined) {
          phaseByKey.set(key, phase.phaseId);
        } else if (earlierPhase !== phase.phaseId && clearedBeforeReplacement.has(key)) {
          // A repeated cell with an explicit clearing target can be rebuilt by a later phase.
          if (!clearedRankByKey.has(key)) clearedRankByKey.set(key, execRank.get(earlierPhase)!);
          phaseByKey.set(key, phase.phaseId);
        }
      }
    }

    const uncovered = input.cells.length - phaseByKey.size;
    if (uncovered > 0) {
      issues.push({
        code: "phase_coverage_gap",
        severity: "warning",
        message: `${uncovered} blueprint cell(s) are not assigned to any construction route phase.`,
      });
    }

    const rankOf = (id: string) => execRank.get(id)!;
    const dependencies = new Map(input.phases.map(({ phaseId, dependsOn }) => [phaseId, dependsOn ?? []]));
    const hasDependsOn = input.phases.some((phase) => (phase.dependsOn?.length ?? 0) > 0);
    const ancestorsByPhase = new Map<string, Set<string>>();
    const strictlyPrecedes = (earlierId: string, laterId: string): boolean => {
      if (rankOf(earlierId) >= rankOf(laterId)) return false;
      if (!hasDependsOn) return true;
      let ancestors = ancestorsByPhase.get(laterId);
      if (ancestors === undefined) {
        ancestors = new Set<string>();
        const pending = [...dependencies.get(laterId)!];
        while (pending.length > 0) {
          const id = pending.pop()!;
          if (ancestors.has(id)) continue;
          ancestors.add(id);
          pending.push(...(dependencies.get(id) ?? []));
        }
        ancestorsByPhase.set(laterId, ancestors);
      }
      return ancestors.has(earlierId);
    };

    for (const { x, y, z } of plannedWater) {
      const wPhase = phaseByKey.get(keyOf(x, y, z));
      if (wPhase === undefined) continue;
      const wRank = rankOf(wPhase);
      const bottomKey = keyOf(x, y - 1, z);
      const containment = [
        bottomKey,
        keyOf(x - 1, y, z), keyOf(x + 1, y, z),
        keyOf(x, y, z - 1), keyOf(x, y, z + 1),
      ];
      let lateContainment: string | undefined;
      let firstRimGap: string | undefined;
      for (const key of containment) {
        const phase = phaseByKey.get(key);
        if (!plannedSolidAt(key) || phase === undefined || rankOf(phase) <= wRank) continue;
        if ((clearedRankByKey.get(key) ?? Infinity) <= wRank) {
          lateContainment ??= key;
        } else if (observedGap(observedByKey.get(key))) {
          if (key !== bottomKey && plannedByKey.get(key)?.expect === "farmland") {
            // The dirt backfill can contain the water before the rim is tilled.
            firstRimGap ??= key;
          } else {
            lateContainment ??= key;
          }
        }
      }
      if (firstRimGap !== undefined) {
        issues.push({
          code: "water_rim_backfill_before_pour",
          severity: "warning",
          cell: { x, y, z },
          message: `Water at (${x},${y},${z}) borders gaps or clearable cover along the farmland rim, starting at (${firstRimGap}). Backfill the rim with dirt before pouring water so the soil contains the channel before tilling.`,
        });
      }
      if (lateContainment === undefined) continue;
      issues.push({
        code: "farm_phase_order",
        severity: "error",
        cell: { x, y, z },
        message: `Water at (${x},${y},${z}) needs solid bottom and rim containment. Build the containment at (${lateContainment}) in or before the water phase "${wPhase}" to prevent spills.`,
      });
      break;
    }

    const prematureFarmland = hydratedFarmland.find((cell) => {
      const fPhase = phaseByKey.get(keyOf(cell.x, cell.y, cell.z));
      const naturalWaterReady = observedWater.some((water) => {
        if (!hydrates(water, cell)) return false;
        const key = keyOf(water.x, water.y, water.z);
        const replacement = plannedByKey.get(key);
        if (replacement === undefined || replacement.expect === "water") return true;
        const replacementPhase = phaseByKey.get(key);
        return fPhase !== undefined && (replacementPhase === undefined || rankOf(replacementPhase) > rankOf(fPhase));
      });
      if (naturalWaterReady) return false;
      return fPhase === undefined || !plannedWater.some((water) => {
        const wPhase = phaseByKey.get(keyOf(water.x, water.y, water.z));
        return wPhase !== undefined && hydrates(water, cell) && strictlyPrecedes(wPhase, fPhase);
      });
    });
    if (prematureFarmland) {
      const { x, y, z } = prematureFarmland;
      const fPhase = phaseByKey.get(keyOf(x, y, z));
      const hydratingWater = plannedWater.find((water) => hydrates(water, prematureFarmland));
      const wPhase = hydratingWater ? phaseByKey.get(keyOf(hydratingWater.x, hydratingWater.y, hydratingWater.z)) : undefined;
      const phaseHint =
        fPhase !== undefined && wPhase !== undefined
          ? fPhase === wPhase
            ? ` Currently both farmland and irrigation water share phase "${fPhase}"; split them into separate phases and list the water phase in the tilling phase's dependsOn.`
            : ` Irrigation water is in phase "${wPhase}" and farmland is in phase "${fPhase}"; list "${wPhase}" in "${fPhase}" dependsOn (with "${wPhase}" ordered earlier).`
          : "";
      issues.push({
        code: "farm_phase_order",
        severity: "error",
        cell: { x, y, z },
        message: `Farmland at (${x},${y},${z}) needs water when tilling starts. Place its irrigation water in an earlier phase and list that water phase in the tilling phase's dependsOn.${phaseHint}`,
      });
    }
    const prematureCrop = cropCells.find(({ x, y, z }) => {
      const belowKey = keyOf(x, y - 1, z);
      if (plannedByKey.get(belowKey)?.expect !== "farmland") return false;
      const fPhase = phaseByKey.get(belowKey);
      const cPhase = phaseByKey.get(keyOf(x, y, z));
      return fPhase === undefined || cPhase === undefined || !strictlyPrecedes(fPhase, cPhase);
    });
    if (prematureCrop !== undefined) {
      const { x, y, z, expect } = prematureCrop;
      const fPhase = phaseByKey.get(keyOf(x, y - 1, z));
      const cPhase = phaseByKey.get(keyOf(x, y, z));
      const phaseHint =
        fPhase !== undefined && cPhase !== undefined
          ? fPhase === cPhase
            ? ` Currently both farmland and "${expect}" share phase "${fPhase}"; split planting into a separate later phase depending on "${fPhase}".`
            : ` Farmland is in phase "${fPhase}" and "${expect}" is in phase "${cPhase}"; list "${fPhase}" in "${cPhase}" dependsOn (with "${fPhase}" ordered earlier).`
          : "";
      issues.push({
        code: "farm_phase_order",
        severity: "error",
        cell: { x, y, z },
        message: `Plant "${expect}" at (${x},${y},${z}) in a later phase and use dependsOn to require the farmland tilling phase below it.${phaseHint}`,
      });
    }
  }

  // 6. Reserve upper halves bottom-up so a malformed upper cell cannot start another door.
  const lowerDoors = [...plannedByKey.values()]
    .filter(isLowerDoor)
    .sort((a, b) => a.y - b.y);
  const upperDoorCells = new Set<string>();
  for (const { x, y, z, expect } of lowerDoors) {
    if (upperDoorCells.has(keyOf(x, y, z))) continue;
    const aboveKey = keyOf(x, y + 1, z);
    upperDoorCells.add(aboveKey);
    const above = plannedByKey.get(aboveKey);
    let blocker: string;
    if (above !== undefined) {
      if (above.expect === "empty" || (above.expect === expect && above.properties?.half === "upper")) continue;
      blocker = `planned "${above.expect}"`;
    } else {
      const obsAbove = observedByKey.get(aboveKey);
      if (obsAbove?.status !== "observed" || obsAbove.empty || obsAbove.actual === null ||
          CLEARABLE_DOOR_HEADROOM.has(obsAbove.actual) || obsAbove.actual === expect) continue;
      blocker = `observed "${obsAbove.actual}"`;
    }
    issues.push({
      code: "door_headroom_blocked",
      severity: "error",
      cell: { x, y: y + 1, z },
      message: `The lower "${expect}" at (${x},${y},${z}) has its upper half blocked by ${blocker} at (${x},${y + 1},${z}). Declare "empty" or the matching door with half "upper" at y+1 and place the lintel at y+2.`,
    });
  }

  const siteMinY = input.siteBounds?.min.y ?? -Infinity;
  const reportedPitKeys = new Set<string>();
  const reportSubBoundsCavity = (cell: SpatialCellCoord) => {
    issues.push({
      code: "sub_bounds_cavity",
      severity: "warning",
      cell,
      message: `The surveyed cavity at (${cell.x},${cell.y},${cell.z}) is below siteBounds.min.y (${siteMinY}) and cannot be backfilled within siteBounds. Record it in route.warnings or expand siteBounds.min.y to include it.`,
    });
  };
  const reportFootingPits = (use: string, pits: readonly SpatialCellCoord[]) => {
    const unreported = pits.filter(({ x, y, z }) => {
      const key = keyOf(x, y, z);
      if (reportedPitKeys.has(key)) return false;
      reportedPitKeys.add(key);
      return true;
    });
    const inBounds = unreported
      .filter(({ y }) => y >= siteMinY)
      .sort((a, b) => a.y - b.y || a.x - b.x || a.z - b.z);
    const [first] = inBounds;
    if (first) {
      const listed = inBounds
        .slice(0, MAX_REPORTED_PIT_COORDS)
        .map(({ x, y, z }) => `(${x},${y},${z})`)
        .join(", ");
      const overflow = inBounds.length > MAX_REPORTED_PIT_COORDS
        ? ` (+${inBounds.length - MAX_REPORTED_PIT_COORDS} more)`
        : "";
      issues.push({
        code: "unfilled_terrain_pit",
        severity: "error",
        cell: first,
        message: `${inBounds.length} ${use} cell(s) need solid footing. Backfill each gap (${listed}${overflow}) down to observed solid ground in p1_clear_level.`,
      });
    }
    const firstSubBounds = unreported.find(({ y }) => y < siteMinY);
    if (firstSubBounds) reportSubBoundsCavity(firstSubBounds);
  };

  const sillAndFarmPits: SpatialCellCoord[] = [];
  for (const cell of plannedByKey.values()) {
    const { x, y, z, expect } = cell;
    if (expect !== "farmland" && expect !== "water" && !isLowerDoor(cell)) continue;
    const belowKey = keyOf(x, y - 1, z);
    const below = plannedByKey.get(belowKey);
    if (below ? NON_SUPPORTING_BLOCKS.has(below.expect) : observedGap(observedByKey.get(belowKey))) {
      sillAndFarmPits.push({ x, y: y - 1, z });
    }
  }
  reportFootingPits("farm or door sill", sillAndFarmPits);

  const { groundCourseY, bestCount, distanceFromFootprint } = computeFootprintAndGroundCourse(
    plannedByKey,
    observedByKey,
  );
  const thresholdPits: SpatialCellCoord[] = [];
  for (const { x, y, z, properties } of lowerDoors) {
    const facing = properties?.facing;
    const alongX = facing === "east" || facing === "west";
    if (!alongX && facing !== "north" && facing !== "south") continue;
    for (const delta of [-1, 1]) {
      const tx = alongX ? x + delta : x;
      const tz = alongX ? z : z + delta;
      const belowKey = keyOf(tx, y - 1, tz);
      const gap = observedGap(observedByKey.get(belowKey), FLUID_BLOCKS);
      if (!gap || plannedSolidAt(keyOf(tx, y, tz)) || plannedSolidAt(belowKey)) continue;
      const foot = { x: tx, y: y - 1, z: tz };
      if (distanceFromFootprint(tx, tz) === 0) {
        thresholdPits.push(foot);
      } else if ((gap.actual !== null && FLUID_BLOCKS.has(gap.actual)) || !observedSolid(observedByKey.get(keyOf(tx, y - 2, tz)))) {
        reportedPitKeys.add(belowKey);
        issues.push({
          code: "adjacent_perimeter_pit",
          severity: "warning",
          cell: foot,
          message: `The doorway at (${x},${y},${z}) has no solid threshold at (${belowKey}) outside the footprint and no confirmed safe step down. Record this hazard in route.warnings.`,
        });
      }
    }
  }
  reportFootingPits("doorway threshold", thresholdPits);

  if (bestCount > 0) {
    const foundationColumns = new Map<string, { x: number; z: number; minY: number; maxY: number }>();
    for (const { x, y, z, expect } of plannedByKey.values()) {
      if (y > groundCourseY || NON_SUPPORTING_BLOCKS.has(expect)) continue;
      const key = `${x},${z}`;
      const column = foundationColumns.get(key);
      if (column) {
        column.minY = Math.min(column.minY, y);
        column.maxY = Math.max(column.maxY, y);
      } else {
        foundationColumns.set(key, { x, z, minY: y, maxY: y });
      }
    }
    const foundationPits: SpatialCellCoord[] = [];
    for (const { x, z, minY, maxY } of foundationColumns.values()) {
      const belowKey = keyOf(x, minY - 1, z);
      if (!plannedByKey.has(belowKey) && observedGap(observedByKey.get(belowKey))) {
        foundationPits.push(
          findSubBoundsCavity(x, minY - 1, z, siteMinY, plannedByKey, observedByKey) ?? { x, y: minY - 1, z },
        );
      }
      for (let y = minY + 1; y < maxY; y += 1) {
        const key = keyOf(x, y, z);
        const planned = plannedByKey.get(key);
        if (planned ? NON_SUPPORTING_BLOCKS.has(planned.expect) : observedGap(observedByKey.get(key))) {
          foundationPits.push({ x, y, z });
        }
      }
    }
    reportFootingPits("foundation or floor", foundationPits);

    const interiorPits: SpatialCellCoord[] = [];
    for (const { x, y, z, expect } of plannedByKey.values()) {
      if (expect !== "empty" || y !== groundCourseY) continue;
      const belowKey = keyOf(x, y - 1, z);
      if (!plannedSolidAt(belowKey) && observedGap(observedByKey.get(belowKey), FLUID_BLOCKS)) {
        interiorPits.push({ x, y: y - 1, z });
      }
    }
    reportFootingPits("ground-floor walking", interiorPits);
  }

  const buriedSubgrade: SpatialCellCoord[] = [];
  for (const { x, y, z, expect, role } of plannedByKey.values()) {
    if (role !== "subgrade" || NON_SUPPORTING_BLOCKS.has(expect)) continue;
    const obs = observedByKey.get(keyOf(x, y, z));
    if (obs !== undefined && obs.status === "observed" && (obs.empty || obs.actual !== null)) continue;
    const aboveKey = keyOf(x, y + 1, z);
    const aboveObs = observedByKey.get(aboveKey);
    if (
      aboveObs === undefined ||
      aboveObs.status !== "observed" ||
      aboveObs.empty ||
      aboveObs.actual === null ||
      NON_SUPPORTING_BLOCKS.has(aboveObs.actual)
    ) continue;
    const abovePlanned = plannedByKey.get(aboveKey);
    if (abovePlanned !== undefined && NON_SUPPORTING_BLOCKS.has(abovePlanned.expect)) continue;
    buriedSubgrade.push({ x, y, z });
  }
  if (buriedSubgrade.length > 0) {
    const first = buriedSubgrade[0];
    const samples = buriedSubgrade.slice(0, 3).map(({ x, y, z }) => `(${x},${y},${z})`).join(", ");
    issues.push({
      code: "buried_unobserved_subgrade",
      severity: "error",
      cell: first,
      message: `${buriedSubgrade.length} unobserved "role": "subgrade" cell(s) lie underground beneath already-observed solid terrain, starting at ${samples}. Only declare "role": "subgrade" for observed cavities/pits or observed terrain footing; omit unobserved underground subgrade layers unless the cell directly above is planned "empty".`,
    });
  }

  // Check face-connected placement support at the time of each phase.
  const placedSolids = new Set<string>();
  const cleared = new Set<string>();
  const phases = input.phases?.length ? input.phases : [{ phaseId: undefined, cells: input.cells, suggestedVantage: undefined }];
  for (const { phaseId, cells, suggestedVantage } of phases) {
    const phaseSolids = new Map<string, SpatialCellCoord>();
    for (const { x, y, z } of cells) {
      const key = keyOf(x, y, z);
      const cell = plannedByKey.get(key);
      if (cell === undefined) continue;
      if (NON_SUPPORTING_BLOCKS.has(cell.expect)) {
        cleared.add(key);
        placedSolids.delete(key);
      } else {
        phaseSolids.set(key, cell);
      }
    }

    const floating = new Map(phaseSolids);
    const reachable: SpatialCellCoord[] = [];
    for (const [key, cell] of phaseSolids) {
      const anchored = placedSolids.has(key) || adjacentKeys(cell).some((neighbor) => {
        if (placedSolids.has(neighbor)) return true;
        // Same-phase solids acquire support through the traversal below.
        if (phaseSolids.has(neighbor)) return false;
        if (cleared.has(neighbor)) return false;
        // Unread terrain may contain a support.
        return !observedGap(observedByKey.get(neighbor));
      });
      if (anchored) {
        floating.delete(key);
        reachable.push(cell);
      }
    }
    // Each reachable placement exposes its faces to the rest of this phase.
    for (let i = 0; i < reachable.length; i += 1) {
      for (const neighbor of adjacentKeys(reachable[i])) {
        const next = floating.get(neighbor);
        if (next !== undefined) {
          floating.delete(neighbor);
          reachable.push(next);
        }
      }
    }

    const first = floating.values().next().value;
    if (first !== undefined) {
      const { x, y, z } = first;
      const scope = phaseId === undefined ? "" : ` in phase "${phaseId}"`;
      issues.push({
        code: "unsupported_solid_cell",
        severity: "error",
        cell: { x, y, z },
        message: `${floating.size} unsupported solid cell(s)${scope}. The first is (${x},${y},${z}), with no face-connected placement support. Add bottom-up support or reorder route.phases so supporting walls and foundations precede upper layers and roofs.`,
      });
    }
    for (const key of phaseSolids.keys()) placedSolids.add(key);
    if (suggestedVantage) {
      const { x, y, z } = suggestedVantage;
      const foot = { x, y: y - 1, z };
      const belowKey = keyOf(foot.x, foot.y, foot.z);
      if (cleared.has(belowKey) || (!placedSolids.has(belowKey) && observedGap(observedByKey.get(belowKey)))) {
        reportedPitKeys.add(belowKey);
        if (foot.y < siteMinY) {
          reportSubBoundsCavity(foot);
        } else {
          issues.push({
            code: "unfilled_terrain_pit",
            severity: "error",
            cell: foot,
            message: `The suggestedVantage at (${x},${y},${z}) in phase "${phaseId}" lacks footing at (${belowKey}). Provide solid footing by that phase or choose a supported vantage.`,
          });
        }
      }
    }
  }

  if (bestCount > 0) {
    const groundFloorY = groundCourseY - 1;
    const apronPits: SpatialCellCoord[] = [];
    for (const [key, obs] of observedByKey) {
      const { x, y, z } = obs;
      if (y !== groundFloorY || reportedPitKeys.has(key)) continue;
      const distance = distanceFromFootprint(x, z);
      if (distance === 0 || distance > 2) continue;
      if (observedGap(obs, FLUID_BLOCKS) && observedGap(observedByKey.get(keyOf(x, y - 1, z)))) {
        apronPits.push({ x, y, z });
      }
    }
    if (apronPits.length) {
      const samples = apronPits.slice(0, 3).map(({ x, y, z }) => `(${x},${y},${z})`).join(", ");
      issues.push({
        code: "adjacent_perimeter_pit",
        severity: "warning",
        cell: apronPits[0],
        message: `${apronPits.length} perimeter apron column(s) have two surveyed levels without solid footing, starting at ${samples}. Record these adjacent pits in route.warnings.`,
      });
    }
  }

  const doors = lowerDoors.filter(({ x, y, z }) => !upperDoorCells.has(keyOf(x, y, z)));
  issues.push(...validateWalkableAccess(input.siteBounds, plannedByKey, observedByKey, doors, input.phases ?? []));
  issues.push(...validateBuildingEnvelope(plannedByKey, doors));
  issues.push(...validateNetherPortalFrames(input.title, plannedByKey, observedByKey));

  return issues;
}

export const MINECRAFT_BLUEPRINT_DESIGN_SPEC: BlueprintDesignDomainSpec = Object.freeze({
  domainId: "minecraft.voxel-3d",
  representation: "voxel-3d",
  designPrompt: MINECRAFT_BLUEPRINT_DESIGN_PROMPT,
  nonSupportingLabels: Object.freeze([...NON_SUPPORTING_BLOCKS]),
  fluidLabels: Object.freeze([...FLUID_BLOCKS]),
  toleratedEmptyLabels: Object.freeze([...TOLERATED_EMPTY_FIXTURE_BLOCKS]),
  // Placement precondition/geometry blockers across both the capability layer
  // (`editing.ts`) and primitive layer (`primitives.ts`); `target_occluded` is
  // excluded because non-placement actions such as `block.gather` also emit it.
  placementGeometryFailureReasons: Object.freeze([
    "support_face_not_visible",
    "support_face_mismatch",
    "body_in_target",
    "target_overlaps_body",
    "support_not_solid",
    "support_missing",
    "target_occupied",
    "target_not_replaceable",
    "invalid_substrate",
  ]),
  inPlaceTransformations: Object.freeze([
    { from: ["dirt", "grass_block", "dirt_path"], to: "farmland", placeWhenEmpty: "dirt" },
    { from: ["dirt", "grass_block", "coarse_dirt", "podzol", "mycelium", "rooted_dirt"], to: "dirt_path", placeWhenEmpty: "dirt" },
  ]),
  equivalentMaterialGroups: [
    { members: ["dirt", "grass_block", "coarse_dirt", "podzol", "mycelium", "rooted_dirt"], placeWith: "dirt" },
    { members: ["cobblestone", "stone", "andesite", "diorite", "granite", "tuff"], placeWith: "cobblestone" },
    { members: ["cobbled_deepslate", "deepslate"], placeWith: "cobbled_deepslate" },
    // Structural wood-family equivalence omits `placeWith` so blueprints retain
    // their designed wood species during planning while accepting locally harvested
    // substitute wood species during reconciliation and completion.
    { members: WOOD_FAMILIES.map((wood) => `${wood}_planks`) },
    {
      members: [
        "oak_log", "spruce_log", "birch_log", "jungle_log", "acacia_log",
        "dark_oak_log", "mangrove_log", "cherry_log", "crimson_stem", "warped_stem",
      ],
    },
    { members: WOOD_FAMILIES.map((wood) => `${wood}_door`) },
  ],
  subgradeMaterialGroup: Object.freeze({
    members: Object.freeze([
      "dirt", "grass_block", "coarse_dirt", "podzol", "mycelium", "rooted_dirt",
      "cobblestone", "stone", "andesite", "diorite", "granite", "tuff",
      "cobbled_deepslate", "deepslate",
      "netherrack", "blackstone", "basalt", "smooth_basalt",
      "sandstone", "red_sandstone", "end_stone",
    ]),
    placeWith: "dirt",
  }),
  cultivationRules: Object.freeze({
    substrateLabels: Object.freeze([...CULTIVATION_SUBSTRATES]),
    crops: Object.freeze([
      Object.freeze({ crop: "wheat", property: "age", matureValue: 7, plantWith: "wheat_seeds" }),
      Object.freeze({ crop: "carrots", property: "age", matureValue: 7, plantWith: "carrot" }),
      Object.freeze({ crop: "potatoes", property: "age", matureValue: 7, plantWith: "potato" }),
      Object.freeze({ crop: "beetroots", property: "age", matureValue: 3, plantWith: "beetroot_seeds" }),
      Object.freeze({ crop: "nether_wart", property: "age", matureValue: 3, plantWith: "nether_wart" }),
      Object.freeze({ crop: "pitcher_crop", property: "age", matureValue: 4, plantWith: "pitcher_pod" }),
      Object.freeze({ crop: "torchflower", plantWith: "torchflower_seeds" }),
      Object.freeze({ crop: "melon_stem", property: "age", matureValue: 7, plantWith: "melon_seeds" }),
      Object.freeze({ crop: "pumpkin_stem", property: "age", matureValue: 7, plantWith: "pumpkin_seeds" }),
      Object.freeze({ crop: "attached_melon_stem" }),
      Object.freeze({ crop: "attached_pumpkin_stem" }),
    ]),
  }),
  normalizeDesign: normalizeMinecraftBlueprintDesign,
  validateDesign: validateMinecraftBlueprintDesign,
  codec: MINECRAFT_BLUEPRINT_CODEC,
});
