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
  readonly inPlaceTransformations?: readonly BlueprintInPlaceTransformation[];
  readonly equivalentMaterialGroups?: readonly BlueprintEquivalentMaterialGroup[];
  readonly subgradeMaterialGroup?: BlueprintEquivalentMaterialGroup;
  readonly cultivationRules?: BlueprintCultivationRules;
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
  let lowestPlannedFootY = Infinity;
  for (const [key, block] of plannedByKey) {
    occupancy.set(key, block);
    if (inside(block) && supportsWalking(block) && !CULTIVATION_SUBSTRATES.has(block.expect)) {
      lowestPlannedFootY = Math.min(lowestPlannedFootY, block.y);
    }
  }
  const blockAt = (x: number, y: number, z: number) => occupancy.get(keyOf(x, y, z));
  const obsidianAt = (x: number, y: number, z: number) => blockAt(x, y, z)?.expect === "obsidian";

  // Enumerate only stances with known footing. Unread body cells cannot prove a blocker.
  const stances = new Map<string, SpatialCellCoord>();
  const portalBases = new Map<string, SpatialCellCoord>();
  const addPortalBase = (x: number, y: number, z: number) => {
    portalBases.set(keyOf(x, y, z), { x, y, z });
  };
  for (const [footKey, bottom] of occupancy) {
    const { x, y: footY, z } = bottom;
    const y = footY + 1;
    const stance = { x, y, z };
    if ((inside(stance) || (inside(stance, 1) && observedFooting.has(footKey))) && supportsWalking(bottom) &&
        isWalkPassable(blockAt(x, y, z)) && isWalkPassable(blockAt(x, y + 1, z))) {
      stances.set(keyOf(x, y, z), stance);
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

export const MINECRAFT_BLUEPRINT_DESIGN_PROMPT = [
  "Minecraft Java 1.20.1 Voxel Architecture & Terrain Rules (factual mechanics only):",
  "1. Block vocabulary: use exact lowercase Minecraft block ids (e.g., dirt, grass_block, farmland, water, lava, wheat, cobblestone, oak_planks, oak_log, oak_fence, oak_door, torch, glass, obsidian) or \"empty\" for required-empty air/clearance cells.",
  "2. Farm & Irrigation mechanics:",
  "   - To hydrate `farmland`, provide `water` within Chebyshev horizontal distance <= 4 (max(|dx|,|dz|) <= 4) at the same y level or y+1. Unhydrated farmland (moisture=0) without crops reverts on random ticks to `dirt`.",
  "   - A single central `water` source cell at (cx, y, cz) irrigates up to a 9x9 farmland area around it; larger farms or buildings (up to 16x16x16 / 16,384 cells) are fully supported via compact box `regions[]` + point `cells[]` overrides and optional block `properties` (e.g. `facing`, `half`, `axis`, `waterlogged`).",
  "   - Include solid containment around any placed `water` (and a solid block below `water` and `farmland` so water never spills out or floats over a pit).",
  "   - On flat ground, excavate recessed `water` basin cells at ground y. Preserve or build a solid floor at y-1 and solid containment on all four horizontal sides before pouring. Existing solid `dirt` and `grass_block` can contain the water.",
  "   - An actor at `feet.y` of 65.0 on full-block ground stands on the surface block at `y = Math.floor(feet.y) - 1` (64). When a request gives a standing y, use the observed solid surface layer for recessed `water` and tilled `farmland` (y = 64, below the air layer at y = 65).",
  "   - Use a hoe to convert `dirt` or `grass_block` to `farmland` in place. For these conversions, never clear farmland targets to \"empty\" first.",
  "   - Every `farmland` cell MUST have \"empty\" or a crop (`wheat`, `carrots`, `potatoes`, `beetroots`, `melon_stem`, `pumpkin_stem`) directly above it at y+1; a solid block directly above farmland turns it back to dirt.",
  "   - Water/lava placement uses `item.use` with `water_bucket` / `lava_bucket` (after scooping a source block with an empty `bucket`). If `water_bucket` is not in availableMaterials and no natural water is observed at the chosen y level, list `water_bucket` (or `bucket` + water source) in `route.prerequisites` OR place the plot at observed natural water shoreline y.",
  "3. Terrain leveling and architectural components",
  "   - Inspect the footprint heightmap for depressions and check any reported perimeter apron drops. Canopy (`*_leaves`, logs), `grass`/`tall_grass` and `fern`/`large_fern` can obstruct placement sightlines. In `p1_clear_level`, clear obstructions (`expect: \"empty\"`) and backfill pits, holes and foundation gaps down to observed solid ground with blocks such as `dirt` or `cobblestone`. Never bridge a hollow wall ring, floor, `farmland` or `water` cell over an observed cavity or non-supporting vegetation.",
  "   - Equivalent natural materials satisfy the same target within each group. On empty targets, `grass_block`, `coarse_dirt`, `podzol`, `mycelium` and `rooted_dirt` use `placeWith: \"dirt\"`. `stone`, `andesite`, `diorite`, `granite` and `tuff` use `placeWith: \"cobblestone\"`. `deepslate` uses `placeWith: \"cobbled_deepslate\"`. `farmland` and `dirt_path` remain distinct functional blocks.",
  "   - Use `\"role\": \"subgrade\"` on pit-backfill and rough footing in `regions[]` or `cells[]` to allow interchangeable solid fill with `dirt` as the default placement. Keep architectural walls, portal frames and farm blocks at their specified materials and roles.",
  "   - Keep continuous solid footing beneath interior ground-floor walking space (`expect: \"empty\"`), each `*_door` sill and both entry and exit thresholds (along `facing` and its opposite), and each phase's `suggestedVantage` when used.",
  "   - Grade bumps and fill pits within `siteBounds` around doorways and walkways. Where the observed perimeter apron drops just outside `siteBounds`, avoid an unguarded doorway or vantage leading into the pit and record the adjacent pit coordinates in `route.warnings`.",
  "   - Declare 1-2 blocks of \"empty\" clearance over ground, floors or crops where headroom or sunlight is needed so reconciliation identifies obstructions.",
  "   - For buildings, match components to `intent` and `availableMaterials`. A continuous foundation or floor can use `cobblestone`, `stone_bricks` or `*_planks`. For `*_log` and `*_wood` posts or beams, `properties.axis` is \"x\", \"y\" or \"z\". Infill walls can leave window openings or use `glass`, `glass_pane` or `*_fence`.",
  "   - A 1x2 \"empty\" opening provides a doorway. A `*_door` has `facing`, `half` (\"lower\"/\"upper\"), `hinge` (\"left\"/\"right\") and `open` (true/false). Its lower half at y occupies y+1. Reserve y+1 as \"empty\" or declare the matching door with `properties: { half: \"upper\" }`. A lintel fits at y+2.",
  "   - Stepped, pitched or overhanging roofs can use `*_stairs` with `properties` for `facing`, `half` (\"bottom\"/\"top\") and `shape` (e.g. \"straight\"), or `*_slab` with `properties.type` (\"bottom\"/\"top\"/\"double\").",
  "   - `*_trapdoor`, `*_fence_gate`, `wall_torch` and `ladder` use horizontal `facing` (north/south/east/west). Other lighting options include `torch` and `lantern`.",
  "   - The standing player hitbox is 0.6 blocks wide by 1.8 high. Reserving >= 3 blocks of \"empty\" headroom over walking space prevents ceiling suffocation and camera clipping. Allow separate space for fixtures such as `crafting_table`, `furnace` or `chest`. A `*_bed` spans 2 horizontal blocks.",
  "   - Access Infrastructure & Existing-Frame Inclusion: When building or repairing stairs, ramps, walkways, bridges or portal and doorway landings, include kept existing frame, portal and step blocks inside `siteBounds`. Initial reconciliation marks already-present blocks `matched` and keeps them in the blueprint for explosion patrol.",
  "   - Connect stairs and ramps to the lower perimeter ground inside `siteBounds` with <= 1 block of rise or drop per cardinal step (|Δy| <= 1), >= 2 blocks of body clearance, and a clear y+2 cell above the lower stance on a full-block jump.",
  "     Backfill approach-side pits where the lowest tread would end >= 2 blocks above the ground, even with a higher ledge behind the frame.",
  "   - Above each planned stair or ramp tread at block y, reserve `expect: \"empty\"` at y+1 and y+2, plus y+3 above the lower full block on a Δy=+1 step-up. `blueprint__plan` flags pillar and rubble obstructions in these cells as `misplaced` for clearing.",
  "4. Resumable construction and placement access (`route.phases`)",
  "   - Assign every cell in `cells[]` to a phase. Order the chosen building components bottom-up from clearing, leveling and foundation through lower walls, upper walls, roof and interior fixtures. Each solid needs a face-connected path to existing terrain or earlier construction.",
  "   - For planned farm irrigation, excavate and contain the basin before pouring `water` in the water phase. Set `dependsOn` for the later tilling phase to include the water phase, and set `dependsOn` for the later planting phase to include the tilling phase. Never combine planned `water` with the `farmland` it irrigates, or planned `farmland` with its crops, in the same phase.",
  "   - Roof overhangs and lintels placed early can hide lower wall supports (`support_face_not_visible`). From a fixed vantage, near floor cells can hide far supports. Place the far floor cells first when they share a sightline.",
  "   - Set `suggestedVantage` to a reachable adjacent standing position outside the phase cells. On a surface with its top at feet.y, `eye.y = feet.y + 1.62`. Allow ~3.5-4.2 blocks of working placement reach from the eye to a visible face (survival limit ~4.5 blocks).",
  "   - Clicking a full block's `up` face requires `eye.y > support.y + 1`. With feet at y, the highest cell placeable this way is y+1. At y+2 or higher, click a visible side face of an already-placed neighbor or step up.",
  "   - Give layers >= 2 blocks above surrounding ground a dedicated upper phase. Choose an elevated, reachable `suggestedVantage` or describe temporary step-up/pillar access in `phase.note`.",
  "   - If upper walls or roofs >= 2 blocks above ground require temporary pillars (e.g. `dirt` or `cobblestone` scaffolding alongside exterior walls or inside the room), include a final cleanup phase whose `dependsOn` lists the applicable upper wall and roof phases.",
  "     Reserve `expect: \"empty\"` for the air cells in a 1-block exterior perimeter collar within `siteBounds` from ground + 1 through roof height, and for interior clearance. Keep planned overhangs and fixtures at their specified blocks. `blueprint__plan` flags observed leftover pillar blocks in the reserved cells as `misplaced` for dismantling before completion.",
  "     During cleanup, `blueprint__plan` preserves placed interior fixtures and furnishings such as chests, beds, furnaces, workstations, lighting, carpets, and signs in `expect: \"empty\"` clearance cells.",
].join("\n");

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
      issues.push({
        code: "crop_missing_farmland",
        severity: "error",
        message: `crop "${cell.expect}" at (${cell.x},${cell.y},${cell.z}) requires farmland directly below at (${cell.x},${cell.y - 1},${cell.z}).`,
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
      issues.push({
        code: "farm_phase_order",
        severity: "error",
        cell: { x, y, z },
        message: `Farmland at (${x},${y},${z}) needs water when tilling starts. Place its irrigation water in an earlier phase and list that water phase in the tilling phase's dependsOn.`,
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
      issues.push({
        code: "farm_phase_order",
        severity: "error",
        cell: { x, y, z },
        message: `Plant "${expect}" at (${x},${y},${z}) in a later phase and use dependsOn to require the farmland tilling phase below it.`,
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
    const inBounds = unreported.filter(({ y }) => y >= siteMinY);
    const [first] = inBounds;
    if (first) {
      issues.push({
        code: "unfilled_terrain_pit",
        severity: "error",
        cell: first,
        message: `${inBounds.length} ${use} cell(s) need solid footing. Backfill each gap, including (${first.x},${first.y},${first.z}), down to observed solid ground in p1_clear_level.`,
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
  const distanceFromFootprint = (x: number, z: number) => Math.max(0, minX - x, x - maxX, minZ - z, z - maxZ);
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
        foundationPits.push({ x, y: minY - 1, z });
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

  return issues;
}

export const MINECRAFT_BLUEPRINT_DESIGN_SPEC: BlueprintDesignDomainSpec = Object.freeze({
  domainId: "minecraft.voxel-3d",
  representation: "voxel-3d",
  designPrompt: MINECRAFT_BLUEPRINT_DESIGN_PROMPT,
  nonSupportingLabels: Object.freeze([...NON_SUPPORTING_BLOCKS]),
  fluidLabels: Object.freeze([...FLUID_BLOCKS]),
  toleratedEmptyLabels: Object.freeze([...TOLERATED_EMPTY_FIXTURE_BLOCKS]),
  inPlaceTransformations: Object.freeze([
    { from: ["dirt", "grass_block", "dirt_path"], to: "farmland", placeWhenEmpty: "dirt" },
    { from: ["dirt", "grass_block", "coarse_dirt", "podzol", "mycelium", "rooted_dirt"], to: "dirt_path", placeWhenEmpty: "dirt" },
  ]),
  equivalentMaterialGroups: [
    { members: ["dirt", "grass_block", "coarse_dirt", "podzol", "mycelium", "rooted_dirt"], placeWith: "dirt" },
    { members: ["cobblestone", "stone", "andesite", "diorite", "granite", "tuff"], placeWith: "cobblestone" },
    { members: ["cobbled_deepslate", "deepslate"], placeWith: "cobbled_deepslate" },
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
  validateDesign: validateMinecraftBlueprintDesign,
  codec: MINECRAFT_BLUEPRINT_CODEC,
});
