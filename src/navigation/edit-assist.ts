/**
 * Bounded, caller-authorized local obstacle clearance and bridging assistance
 * for `move.travel_to` and `move.explore_toward`.
 *
 * Pure-voxel A* runs first so existing corridors can be reused without edits.
 * When the search stalls, an explicitly authorized dig or placement can clear
 * one local transition within the caller's edit budget.
 */

import type { MinecraftActionResult } from "../actions/types.ts";
import { REPLACEABLE_BLOCKS, vanillaBlockMineDurabilityCost } from "../actions/targets.ts";
import { MAX_BLOCK_READS } from "../perception/blocks.ts";
import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type { MinecraftRouteBoundary } from "../spatial/navigation-types.ts";
import {
  AIR_BLOCKS,
  FLUID_BLOCKS,
  heldItemOf,
  inventoryCounts,
  resolvePlainDurableToolSlots,
} from "../capabilities/observe.ts";
import { distance3d, horizontalDistance, project } from "./coordinates.ts";
import { minecraftCollisionShapeProvider } from "./rules.ts";
import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type {
  MinecraftNavigationBody,
  MinecraftNavigationEditAuthorization,
  MinecraftNavigationVec3,
  MinecraftNavigationMode,
} from "./types.ts";

export const MAX_NAVIGATION_EDIT_CAP = 128;
export const MAX_SAFE_DROP_EDIT_DEPTH = 3;
export const THIN_BARRIER_MAX_DEPTH = 4;
export const MAX_LOCAL_WATER_BRIDGE_SPAN = 8;
export const MAX_PILLAR_RECONNECT_HORIZ = 5;
export const MAX_PILLAR_RECONNECT_RISE = 4;
const MAX_EDIT_REACH_BLOCKS = 4.2;
const DROP_ENTRY_HAZARD_BLOCKS: ReadonlySet<string> = new Set([
  "fire",
  "soul_fire",
  "magma_block",
  "campfire",
  "soul_campfire",
  "cactus",
  "powder_snow",
]);
const REPLACEABLE_FLOOR_HAZARD_BLOCKS: ReadonlySet<string> = new Set([
  "magma_block",
]);

export function isReplaceableFloorHazardBlock(name: string): boolean {
  return REPLACEABLE_FLOOR_HAZARD_BLOCKS.has(name.replace(/^minecraft:/, "").toLowerCase());
}

/**
 * Blocks that navigation edit assistance must never break (unbreakables,
 * containers, workstations, beds, portals, spawners).
 */
const PROTECTED_EDIT_BLOCKS: ReadonlySet<string> = new Set([
  "bedrock",
  "barrier",
  "command_block",
  "chain_command_block",
  "repeating_command_block",
  "structure_block",
  "jigsaw",
  "reinforced_deepslate",
  "end_portal_frame",
  "end_portal",
  "end_gateway",
  "nether_portal",
  "spawner",
  "obsidian",
  "crying_obsidian",
  "respawn_anchor",
  "chest",
  "trapped_chest",
  "barrel",
  "furnace",
  "lit_furnace",
  "blast_furnace",
  "smoker",
  "hopper",
  "dropper",
  "dispenser",
  "ender_chest",
  "crafting_table",
  "enchanting_table",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "brewing_stand",
  "beacon",
  "shulker_box",
  "glass",
  "tinted_glass",
  "glass_pane",
  "torch",
  "wall_torch",
  "soul_torch",
  "soul_wall_torch",
  "redstone_torch",
  "redstone_wall_torch",
  "lantern",
  "soul_lantern",
  "farmland",
  "bookshelf",
  "chiseled_bookshelf",
  "jukebox",
  "lectern",
  "bell",
  "campfire",
  "soul_campfire",
  "composter",
  "cartography_table",
  "fletching_table",
  "grindstone",
  "loom",
  "smithing_table",
  "stonecutter",
  "cauldron",
  "water_cauldron",
  "lava_cauldron",
  "powder_snow_cauldron",
  "iron_bars",
  "chain",
  "ladder",
]);

const PROTECTED_EDIT_BLOCK_SUFFIXES: readonly string[] = [
  "_shulker_box",
  "_bed",
  "_planks",
  "_door",
  "_trapdoor",
  "_fence",
  "_fence_gate",
  "_glass",
  "_glass_pane",
  "_stairs",
  "_slab",
  "_wall",
  "_carpet",
  "_sign",
  "_banner",
];

export function isProtectedEditBlock(name: string): boolean {
  const bare = name.replace(/^minecraft:/, "").toLowerCase();
  return (
    PROTECTED_EDIT_BLOCKS.has(bare) ||
    PROTECTED_EDIT_BLOCK_SUFFIXES.some((suffix) => bare.endsWith(suffix))
  );
}

const PICKAXE_REQUIRED_BLOCKS = new Set([
  "stone",
  "cobblestone",
  "mossy_cobblestone",
  "granite",
  "diorite",
  "andesite",
  "deepslate",
  "cobbled_deepslate",
  "tuff",
  "calcite",
  "dripstone_block",
  "blackstone",
  "basalt",
  "smooth_basalt",
  "netherrack",
  "end_stone",
  "terracotta",
  "bricks",
  "sandstone",
  "red_sandstone",
  "prismarine",
  "purpur_block",
  "quartz_block",
  "amethyst_block",
  "ice",
  "packed_ice",
  "blue_ice",
  "iron_block",
  "gold_block",
  "copper_block",
  "diamond_block",
  "emerald_block",
  "coal_block",
  "redstone_block",
  "lapis_block",
  "raw_iron_block",
  "raw_copper_block",
  "raw_gold_block",
  "nether_bricks",
  "red_nether_bricks",
  "magma_block",
]);

const PICKAXE_REQUIRED_SUFFIXES = [
  "_ore",
  "_stone",
  "_bricks",
  "_sandstone",
  "_deepslate",
  "_terracotta",
  "_concrete",
  "_glazed_terracotta",
  "_blackstone",
  "_granite",
  "_diorite",
  "_andesite",
  "_prismarine",
  "_quartz_block",
];

function requiresPickaxeToHarvest(blockName: string): boolean {
  const bare = blockName.toLowerCase().replace(/^minecraft:/, "");
  return PICKAXE_REQUIRED_BLOCKS.has(bare) ||
    PICKAXE_REQUIRED_SUFFIXES.some((suffix) => bare.endsWith(suffix));
}

export interface NormalizedNavigationEditAuthorization {
  readonly dig: boolean;
  readonly place: boolean;
  readonly placeItem?: string;
  readonly maxEdits: number;
  readonly bridgeItems: readonly string[];
  readonly tool?: { readonly item: string; readonly inventorySlot?: number };
  readonly avoidHazards: boolean;
}

/**
 * Validates `editAuthorization` fail-closed.
 * Returns `null` when editing is disabled, a normalized policy when enabled,
 * or a string error message when malformed.
 */
export function normalizeNavigationEditAuthorization(
  raw: MinecraftNavigationEditAuthorization | undefined
): NormalizedNavigationEditAuthorization | null | string {
  if (raw === undefined) return null;
  if (typeof raw !== "object" || raw === null) {
    return "editAuthorization must be an object";
  }
  if (raw.dig !== undefined && typeof raw.dig !== "boolean") {
    return "editAuthorization.dig must be a boolean";
  }
  if (raw.place !== undefined && typeof raw.place !== "boolean") {
    return "editAuthorization.place must be a boolean";
  }
  const dig = raw.dig === true;
  const place = raw.place === true;
  if (!dig && !place) {
    return null;
  }
  if (
    typeof raw.maxEdits !== "number" ||
    !Number.isSafeInteger(raw.maxEdits) ||
    raw.maxEdits < 1 ||
    raw.maxEdits > MAX_NAVIGATION_EDIT_CAP
  ) {
    return `editAuthorization.maxEdits must be an integer between 1 and ${MAX_NAVIGATION_EDIT_CAP} when dig or place is true`;
  }
  let bridgeItems: readonly string[] = [];
  if (raw.placeItem !== undefined &&
      (typeof raw.placeItem !== "string" || raw.placeItem.trim().length === 0)) {
    return "editAuthorization.placeItem must be a non-empty item name";
  }
  const placeItem = place ? raw.placeItem?.trim() : undefined;
  if (place) {
    const items = raw.bridgeItems === undefined && placeItem !== undefined ? [placeItem] : raw.bridgeItems;
    if (
      !Array.isArray(items) ||
      items.length === 0 ||
      items.length > 8
    ) {
      return "editAuthorization.place requires a placeItem or a non-empty bridgeItems array of 1-8 item names";
    }
    const cleaned: string[] = [];
    for (const item of items) {
      if (typeof item !== "string" || item.trim().length === 0) {
        return "editAuthorization.bridgeItems entries must be non-empty strings";
      }
      cleaned.push(item.trim());
    }
    if (placeItem !== undefined && !cleaned.includes(placeItem)) {
      return "editAuthorization.placeItem is outside the supplied bridgeItems allowlist";
    }
    bridgeItems = Object.freeze(placeItem === undefined ? cleaned : [placeItem]);
  } else if (raw.bridgeItems !== undefined) {
    if (!Array.isArray(raw.bridgeItems)) {
      return "editAuthorization.bridgeItems must be an array when provided";
    }
  }
  let tool: { readonly item: string; readonly inventorySlot?: number } | undefined;
  if (raw.tool !== undefined) {
    if (
      typeof raw.tool !== "object" ||
      raw.tool === null ||
      Array.isArray(raw.tool) ||
      typeof raw.tool.item !== "string" ||
      raw.tool.item.trim().length === 0
    ) {
      return 'editAuthorization.tool must be an object like { item: "stone_pickaxe", inventorySlot?: 36 }';
    }
    if (
      raw.tool.inventorySlot !== undefined &&
      (!Number.isSafeInteger(raw.tool.inventorySlot) ||
        raw.tool.inventorySlot < 0 ||
        raw.tool.inventorySlot > 45)
    ) {
      return "editAuthorization.tool.inventorySlot must be an integer between 0 and 45";
    }
    tool = Object.freeze({
      item: raw.tool.item.trim(),
      ...(raw.tool.inventorySlot === undefined
        ? {}
        : { inventorySlot: raw.tool.inventorySlot }),
    });
  }
  if (raw.avoidHazards !== undefined && typeof raw.avoidHazards !== "boolean") {
    return "editAuthorization.avoidHazards must be a boolean";
  }
  return Object.freeze({
    dig,
    place,
    maxEdits: raw.maxEdits,
    bridgeItems,
    ...(placeItem === undefined ? {} : { placeItem }),
    ...(tool === undefined ? {} : { tool }),
    avoidHazards: raw.avoidHazards ?? true,
  });
}

function cellDistanceFromEye(
  feet: MinecraftNavigationVec3,
  cell: MinecraftBlockPosition
): number {
  const eyeX = feet.x;
  const eyeY = feet.y + 1.62;
  const eyeZ = feet.z;
  return Math.hypot(
    cell.x + 0.5 - eyeX,
    cell.y + 0.5 - eyeY,
    cell.z + 0.5 - eyeZ
  );
}

function sixNeighbors(cell: MinecraftBlockPosition): readonly MinecraftBlockPosition[] {
  return [
    { x: cell.x + 1, y: cell.y, z: cell.z },
    { x: cell.x - 1, y: cell.y, z: cell.z },
    { x: cell.x, y: cell.y + 1, z: cell.z },
    { x: cell.x, y: cell.y - 1, z: cell.z },
    { x: cell.x, y: cell.y, z: cell.z + 1 },
    { x: cell.x, y: cell.y, z: cell.z - 1 },
  ];
}

/** Source tag carried through candidate ranking; only `search` gates reported drops. */
export type LocalEditCandidateSource = "search" | "adjacent" | "target";

/** One possible local edit step, independent of its score. */
export interface LocalEditCandidateDescriptor {
  readonly boundary: MinecraftRouteBoundary;
  readonly mode: MinecraftNavigationMode;
  readonly longJump: boolean;
  readonly key: string;
  readonly source: LocalEditCandidateSource;
}

/** A cell whose observed state determines the cost of one candidate landing. */
export interface LocalEditProbeCell {
  readonly position: MinecraftBlockPosition;
  readonly role: "clearance" | "floor";
}

interface TravelLocalEditGate {
  readonly kind: "travel";
  readonly feet: MinecraftNavigationVec3;
  readonly fromCenter: MinecraftNavigationVec3;
  readonly target: MinecraftNavigationVec3;
}

interface ExploreLocalEditGate {
  readonly kind: "explore";
  readonly feet: MinecraftNavigationVec3;
  readonly fromCenter: MinecraftNavigationVec3;
  readonly origin: MinecraftNavigationVec3;
  readonly bearing: { readonly x: number; readonly z: number };
  readonly maxLateral: number;
  readonly maxDescent: number | null;
  readonly maxAscent: number | null;
}

/** Caller intent fields needed to gate and score a local edit candidate. */
export type LocalEditGate = TravelLocalEditGate | ExploreLocalEditGate;

export interface RankLocalEditCandidatesInput {
  readonly gate: LocalEditGate;
  readonly candidates: readonly LocalEditCandidateDescriptor[];
  /**
   * Observed block names keyed by `localEditCellKey`. A missing entry or a
   * `null` value means the cell was not observed.
   */
  readonly observed: ReadonlyMap<string, string | null>;
  /** Sign (+1/-1) of the previous successful edit step's vertical delta. */
  readonly previousStepDy?: number;
}

/** One observed cell costs 1 edit; an unobserved cell costs 2 so clear routes win. */
const OBSERVED_EDIT_CELL_COST = 1;
const UNOBSERVED_EDIT_CELL_COST = 2;
/** Fluids cannot be dug, so a fluid clearance cell is worse than unobserved. */
const FLUID_EDIT_CELL_COST = 4;

/** Vertical progress toward a far target must dominate a negligible horizontal gain. */
const VERTICAL_DEVIATION_WEIGHT = 2;
const HORIZONTAL_IMPROVEMENT = 0.25;
const VERTICAL_IMPROVEMENT_HORIZONTAL_SLACK = 0.5;

/** Deterministic tie-break order for equal scores. */
const MODE_ORDER: Readonly<Record<MinecraftNavigationMode, number>> = Object.freeze({
  walk: 0,
  drop: 1,
  step: 2,
  jump: 3,
  ladder: 4,
});

/** Stable key for a block cell, shared by ranking inputs and callers. */
export function localEditCellKey(position: MinecraftBlockPosition): string {
  return `${position.x},${position.y},${position.z}`;
}

/**
 * Cells whose observation determines the edit cost of a `from` -> `to` step.
 * Mirrors the clearance cells `attemptAuthorizedLocalEdit` may dig: the
 * drop-entry sweep, the step-up takeoff head, the jump arc, and landing
 * feet/head, plus the bridging floor.
 */
export function localEditProbeCells(
  from: MinecraftNavigationVec3,
  to: MinecraftNavigationVec3,
  mode?: MinecraftNavigationMode
): readonly LocalEditProbeCell[] {
  const fx = Math.floor(from.x);
  const fy = Math.floor(from.y);
  const fz = Math.floor(from.z);
  const tx = Math.floor(to.x);
  const ty = Math.floor(to.y);
  const tz = Math.floor(to.z);
  const cells: LocalEditProbeCell[] = [];
  if (ty < fy) {
    // A drop sweeps from the takeoff head down through the landing feet.
    for (let y = fy + 1; y >= ty; y -= 1) {
      cells.push({ position: { x: tx, y, z: tz }, role: "clearance" });
    }
  } else {
    if (ty === fy + 1) {
      // A step-up also clears the takeoff headroom before the landing head.
      cells.push({ position: { x: fx, y: fy + 2, z: fz }, role: "clearance" });
    }
    cells.push({ position: { x: tx, y: ty, z: tz }, role: "clearance" });
    cells.push({ position: { x: tx, y: ty + 1, z: tz }, role: "clearance" });
  }
  if (mode === "jump") {
    // Takeoff and landing headroom above the body, then the two-block arc.
    cells.push(
      { position: { x: fx, y: fy + 2, z: fz }, role: "clearance" },
      { position: { x: fx, y: fy + 3, z: fz }, role: "clearance" },
      { position: { x: tx, y: ty + 2, z: tz }, role: "clearance" },
      { position: { x: tx, y: ty + 3, z: tz }, role: "clearance" }
    );
    if (Math.abs(tx - fx) + Math.abs(tz - fz) === 2) {
      for (let dy = 1; dy <= 3; dy += 1) {
        cells.push({
          position: {
            x: Math.floor((fx + tx) / 2),
            y: fy + dy,
            z: Math.floor((fz + tz) / 2),
          },
          role: "clearance",
        });
      }
    }
  }
  cells.push({ position: { x: tx, y: ty - 1, z: tz }, role: "floor" });
  const unique = new Map<string, LocalEditProbeCell>();
  for (const cell of cells) {
    const key = localEditCellKey(cell.position);
    if (!unique.has(key)) unique.set(key, cell);
  }
  return [...unique.values()];
}

/**
 * Estimated edits needed to make the candidate landing passable. Observed
 * clear cells cost nothing, observed blockers cost one edit, unobserved cells
 * cost two, and a fluid clearance cell costs four because it cannot be dug.
 * A fluid floor can be bridged, so it only costs one.
 *
 * Exported as an internal seam for ranking tests, not as a package contract.
 */
export function localEditEditCost(
  cells: readonly LocalEditProbeCell[],
  observed: ReadonlyMap<string, string | null>
): number {
  let cost = 0;
  for (const cell of cells) {
    const block = observed.get(localEditCellKey(cell.position));
    if (block === undefined || block === null) {
      cost += UNOBSERVED_EDIT_CELL_COST;
    } else if (cell.role === "floor") {
      if (REPLACEABLE_BLOCKS.has(block) || FLUID_BLOCKS.has(block)) {
        cost += OBSERVED_EDIT_CELL_COST;
      } else if (isReplaceableFloorHazardBlock(block)) {
        cost += OBSERVED_EDIT_CELL_COST * 2;
      }
    } else if (FLUID_BLOCKS.has(block)) {
      cost += FLUID_EDIT_CELL_COST;
    } else if (!AIR_BLOCKS.has(block)) {
      cost += OBSERVED_EDIT_CELL_COST;
    }
  }
  return cost;
}

function landingCenter(boundary: MinecraftRouteBoundary): MinecraftNavigationVec3 {
  return Object.freeze({
    x: Math.floor(boundary.to.x) + 0.5,
    y: Math.floor(boundary.to.y),
    z: Math.floor(boundary.to.z) + 0.5,
  });
}

function passesTravelGate(
  gate: TravelLocalEditGate,
  boundary: MinecraftRouteBoundary,
  source: LocalEditCandidateSource
): boolean {
  const fy = Math.floor(gate.feet.y);
  const tx = Math.floor(boundary.to.x);
  const ty = Math.floor(boundary.to.y);
  const tz = Math.floor(boundary.to.z);
  // Preserve the existing rule: never descend while the caller's target is above.
  if (gate.target.y > fy + 0.25 && ty < fy) return false;
  const toCenter = landingCenter(boundary);
  const currentHoriz = horizontalDistance(gate.fromCenter, gate.target);
  const nextHoriz = horizontalDistance(toCenter, gate.target);
  const currentDist = distance3d(gate.fromCenter, gate.target);
  const nextDist = distance3d(toCenter, gate.target);
  const stepDy = ty - fy;
  // Compatibility with the pre-refactor `source === "target"` bypass: only the
  // synthetic fallback toward the caller's target cell may skip the numeric
  // improvement check. Reported and adjacent candidates must still pass.
  const landsInTargetCell =
    source === "target" &&
    tx === Math.floor(gate.target.x) &&
    tz === Math.floor(gate.target.z);
  // Base `improvesHorizWithoutDrop` also required a walkable-or-upward landing
  // and a shorter 3D distance, so a downward detour is never accepted here.
  const improvesHoriz =
    ty >= fy &&
    nextHoriz <= currentHoriz - HORIZONTAL_IMPROVEMENT &&
    nextDist < currentDist;
  const improvesVertical =
    Math.abs(ty - gate.target.y) < Math.abs(fy - gate.target.y) &&
    nextHoriz <= currentHoriz + VERTICAL_IMPROVEMENT_HORIZONTAL_SLACK;
  const climbingStep = stepDy === 1 && gate.target.y > fy + 0.75;
  const switchback = climbingStep && nextHoriz <= Math.max(3, currentHoriz + 1.5);
  return landsInTargetCell || improvesHoriz || improvesVertical || switchback;
}

function passesExploreGate(
  gate: ExploreLocalEditGate,
  boundary: MinecraftRouteBoundary
): boolean {
  const ty = Math.floor(boundary.to.y);
  const toCenter = landingCenter(boundary);
  const currentProj = project(gate.origin, gate.bearing, gate.fromCenter);
  const nextProj = project(gate.origin, gate.bearing, toCenter);
  if (nextProj.along <= currentProj.along + 0.1) return false;
  if (nextProj.lateral > gate.maxLateral + 0.5) return false;
  if (gate.maxDescent !== null && gate.origin.y - ty > gate.maxDescent) return false;
  if (gate.maxAscent !== null && ty - gate.origin.y > gate.maxAscent) return false;
  return true;
}

function localEditScore(
  gate: LocalEditGate,
  boundary: MinecraftRouteBoundary,
  editCost: number
): number {
  const ty = Math.floor(boundary.to.y);
  const toCenter = landingCenter(boundary);
  if (gate.kind === "travel") {
    const nextHoriz = horizontalDistance(toCenter, gate.target);
    return (
      nextHoriz +
      VERTICAL_DEVIATION_WEIGHT * Math.abs(ty - gate.target.y) +
      editCost
    );
  }
  const nextProj = project(gate.origin, gate.bearing, toCenter);
  const stepDy = ty - Math.floor(gate.feet.y);
  return -nextProj.along + nextProj.lateral * 0.5 + Math.abs(stepDy) * 0.25 + editCost;
}

interface RankedCandidate {
  readonly candidate: LocalEditCandidateDescriptor;
  readonly score: number;
}

/** Locale-independent code-unit comparison for deterministic ordering. */
function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareRankedCandidates(left: RankedCandidate, right: RankedCandidate): number {
  return (
    Number(left.candidate.longJump) - Number(right.candidate.longJump) ||
    left.score - right.score ||
    MODE_ORDER[left.candidate.mode] - MODE_ORDER[right.candidate.mode] ||
    Math.floor(left.candidate.boundary.to.x) - Math.floor(right.candidate.boundary.to.x) ||
    Math.floor(left.candidate.boundary.to.z) - Math.floor(right.candidate.boundary.to.z) ||
    compareCodeUnits(left.candidate.key, right.candidate.key)
  );
}

/** Keeps `discouraged` entries only when every entry is discouraged. */
function preferUndiscouraged(
  pool: readonly RankedCandidate[],
  discouraged: (entry: RankedCandidate) => boolean
): readonly RankedCandidate[] {
  const kept = pool.filter((entry) => !discouraged(entry));
  return kept.length === 0 ? pool : kept;
}

/**
 * Gates and ranks local edit candidates without performing I/O.
 *
 * The score rewards horizontal progress and penalizes vertical deviation from
 * a travel target plus the edits the landing needs. Candidates that climb while
 * the target is below, or that reverse the previous edit step's vertical sign,
 * are dropped when another candidate survives. This is the pure core shared by
 * the coordinator and the navigation tests.
 */
export function rankLocalEditCandidates(
  input: RankLocalEditCandidatesInput
): readonly LocalEditCandidateDescriptor[] {
  const { gate, observed } = input;
  const ranked: RankedCandidate[] = [];
  for (const candidate of input.candidates) {
    const allowed =
      gate.kind === "travel"
        ? passesTravelGate(gate, candidate.boundary, candidate.source)
        : passesExploreGate(gate, candidate.boundary);
    if (!allowed) continue;
    const cost = localEditEditCost(
      localEditProbeCells(gate.feet, candidate.boundary.to, candidate.mode),
      observed
    );
    ranked.push({ candidate, score: localEditScore(gate, candidate.boundary, cost) });
  }

  let pool: readonly RankedCandidate[] = ranked;
  const fy = Math.floor(gate.feet.y);
  if (gate.kind === "travel" && gate.target.y <= fy - 0.75) {
    // The target is below: climbing is only acceptable when nothing else exists.
    pool = preferUndiscouraged(
      pool,
      (entry) =>
        entry.candidate.mode === "step" &&
        Math.floor(entry.candidate.boundary.to.y) > fy
    );
  }
  const previous = input.previousStepDy ?? 0;
  if (previous !== 0) {
    // Reject an immediate vertical reversal unless it is the last candidate.
    pool = preferUndiscouraged(pool, (entry) => {
      const stepDy = Math.floor(entry.candidate.boundary.to.y) - fy;
      return stepDy !== 0 && Math.sign(stepDy) === -Math.sign(previous);
    });
  }

  return [...pool].sort(compareRankedCandidates).map((entry) => entry.candidate);
}

export type ThinBarrierProbeResult =
  | {
      readonly kind: "thin_barrier";
      readonly reason:
        | "no_reader"
        | "no_dig_needed"
        | "single_headroom_clear"
        | "target_within_thin_barrier"
        | "no_horizontal_step"
        | "unobserved_beyond_face"
        | "open_cavity_ahead";
      readonly observedSolidDepth: number;
    }
  | {
      readonly kind: "solid_terrain_ahead";
      readonly observedSolidDepth: number;
      readonly direction: { readonly x: number; readonly y: number; readonly z: number };
    };

export interface ProbeThinBarrierAheadInput {
  readonly readBlocks: MinecraftNavigationBody["readBlocks"];
  readonly feet: MinecraftNavigationVec3;
  readonly to: MinecraftNavigationVec3;
  readonly target: MinecraftNavigationVec3;
  readonly digCount: number;
  readonly landingFeetSolid: boolean;
  readonly maxDepth?: number;
}

function isPassableCavityBlock(block: string): boolean {
  return AIR_BLOCKS.has(block) || (REPLACEABLE_BLOCKS.has(block) && !FLUID_BLOCKS.has(block));
}

/**
 * Probes up to `maxDepth` blocks ahead of a blocked local-edit step `(feet -> to)`
 * to distinguish a thin obstacle (<= `maxDepth` blocks with an open 2-high cavity
 * behind it) from continuous solid terrain that belongs to `block.excavate`.
 *
 * Fail-open on unobserved cells or missing readers so LOS-occluded thin walls
 * are not rejected prematurely; the coordinator's consecutive solid-dig counter
 * provides the bounded backstop when cells behind the face are unobserved.
 */
export function probeThinBarrierAhead(
  input: ProbeThinBarrierAheadInput
): ThinBarrierProbeResult {
  const maxDepth = Math.max(1, Math.floor(input.maxDepth ?? THIN_BARRIER_MAX_DEPTH));
  if (typeof input.readBlocks !== "function") {
    return Object.freeze({ kind: "thin_barrier", reason: "no_reader", observedSolidDepth: 0 });
  }
  if (input.digCount <= 0) {
    return Object.freeze({ kind: "thin_barrier", reason: "no_dig_needed", observedSolidDepth: 0 });
  }
  if (input.digCount === 1 && !input.landingFeetSolid) {
    return Object.freeze({
      kind: "thin_barrier",
      reason: "single_headroom_clear",
      observedSolidDepth: 0,
    });
  }
  if (distance3d(input.feet, input.target) <= maxDepth + 0.5) {
    return Object.freeze({
      kind: "thin_barrier",
      reason: "target_within_thin_barrier",
      observedSolidDepth: 0,
    });
  }
  const fx = Math.floor(input.feet.x);
  const fy = Math.floor(input.feet.y);
  const fz = Math.floor(input.feet.z);
  const tx = Math.floor(input.to.x);
  const ty = Math.floor(input.to.y);
  const tz = Math.floor(input.to.z);
  const ux = Math.sign(tx - fx);
  const uy = Math.sign(ty - fy);
  const uz = Math.sign(tz - fz);
  if (ux === 0 && uz === 0) {
    return Object.freeze({
      kind: "thin_barrier",
      reason: "no_horizontal_step",
      observedSolidDepth: 0,
    });
  }

  const cellMap = new Map<string, MinecraftBlockPosition>();
  for (let d = 1; d <= maxDepth; d += 1) {
    const cx = tx + ux * d;
    const cy = ty + uy * d;
    const cz = tz + uz * d;
    for (let oy = -1; oy <= 2; oy += 1) {
      const pos = { x: cx, y: cy + oy, z: cz };
      const key = localEditCellKey(pos);
      if (!cellMap.has(key)) cellMap.set(key, pos);
    }
  }
  const cells = [...cellMap.values()];
  const facts = new Map<string, string | null>();
  for (let offset = 0; offset < cells.length; offset += MAX_BLOCK_READS) {
    const batch = input.readBlocks(cells.slice(offset, offset + MAX_BLOCK_READS)).facts;
    for (const fact of batch) {
      facts.set(
        localEditCellKey(fact.position),
        fact.status === "observed" ? fact.block : null
      );
    }
  }

  for (let d = 1; d <= maxDepth; d += 1) {
    const cx = tx + ux * d;
    const cy = ty + uy * d;
    const cz = tz + uz * d;
    for (let ey = -1; ey <= 1; ey += 1) {
      const feetBlock = facts.get(localEditCellKey({ x: cx, y: cy + ey, z: cz }));
      const headBlock = facts.get(localEditCellKey({ x: cx, y: cy + ey + 1, z: cz }));
      if (
        feetBlock === undefined ||
        feetBlock === null ||
        headBlock === undefined ||
        headBlock === null
      ) {
        return Object.freeze({
          kind: "thin_barrier",
          reason: "unobserved_beyond_face",
          observedSolidDepth: d - 1,
        });
      }
      if (isPassableCavityBlock(feetBlock) && isPassableCavityBlock(headBlock)) {
        return Object.freeze({
          kind: "thin_barrier",
          reason: "open_cavity_ahead",
          observedSolidDepth: d - 1,
        });
      }
    }
  }

  return Object.freeze({
    kind: "solid_terrain_ahead",
    observedSolidDepth: maxDepth,
    direction: Object.freeze({ x: ux, y: uy, z: uz }),
  });
}

export interface LocalEditAssistOutcome {
  readonly applied: boolean;
  readonly editsSpent: number;
  readonly editedCells?: readonly MinecraftBlockPosition[];
  readonly actions: readonly MinecraftActionResult[];
  readonly budgetExhausted: boolean;
  readonly diagnostic: string | null;
}

type BlockReadFact = ReturnType<NonNullable<MinecraftNavigationBody["readBlocks"]>>["facts"][number];

function bareBlockName(name: string): string {
  return name.replace(/^minecraft:/, "").toLowerCase();
}

function isSafeWalkableFooting(fact: BlockReadFact | undefined): boolean {
  if (fact?.status !== "observed" || fact.block === null) return false;
  if (
    AIR_BLOCKS.has(fact.block) ||
    FLUID_BLOCKS.has(fact.block) ||
    REPLACEABLE_BLOCKS.has(fact.block) ||
    DROP_ENTRY_HAZARD_BLOCKS.has(bareBlockName(fact.block))
  ) {
    return false;
  }
  const props = Object.fromEntries(
    Object.entries(fact.properties ?? {}).map(([key, value]) => [key, String(value)])
  );
  const shape = minecraftCollisionShapeProvider.resolve(
    { name: fact.block, properties: props },
    fact.position,
    { cell: (x, y, z) => ({ pos: { x, y, z }, kind: "unobserved" }) }
  );
  return (
    shape.kind === "shape" &&
    shape.shape.supportFaces.some((face) => face.top >= 0.5 && face.top <= 1.0) &&
    shape.shape.boxes.every((box) => box.maxY <= 1.0)
  );
}

/**
 * Detects when a horizontal bridge at `toFloor = (tx, ty - 1, tz)` would fill
 * a walkable 1-block-lower step (such as a descending staircase tread) instead
 * of bridging a genuine multi-block drop, fluid, or hazard.
 */
export interface WalkableStepDownLanding {
  readonly landingY: number;
  readonly footingY: number;
  readonly dropDepth: number;
  readonly ceilingAheadSolid: boolean;
}

/**
 * Column-level safe-landing invariant for dry air cells at `(tx, ty - 1, tz)`.
 *
 * Scans downward along `(tx, tz)` up to `MAX_SAFE_DROP_EDIT_DEPTH` blocks below
 * `feet.y` for an existing safe walkable footing (`landingY = footingY + 1`).
 * Works uniformly for both `stepDy === 0` and `stepDy === -1` and across all
 * safe drop depths (`1..MAX_SAFE_DROP_EDIT_DEPTH`), returning the natural
 * landing whenever bridging at `ty - 1` would be unnecessary or would seal a
 * descending passage:
 * - Always refuses bridging when a solid ceiling sits immediately ahead at
 *   `(tx + ux, ty + 1, tz + uz)` (bridging would walk into the ceiling and plug
 *   the passage below).
 * - Refuses bridging when `descendingTarget` is true (unless `dropDepth >= 2`
 *   and the caller explicitly disabled drop steps via `allowStepDown: false`).
 * - Refuses bridging on a reversible 1-block descent (`dropDepth === 1`) when
 *   `allowStepDown !== false`, unless `ascendingTarget` is crossing onto a
 *   climbable `+1` far ledge (`risingStepAhead`).
 * - Allows bridging across an open-sky 2..3-block drop when the target is not
 *   descending and no ceiling sits ahead, or whenever fluids/hazards occupy the
 *   drop column.
 */
export function findWalkableStepDownLanding(input: {
  readonly readBlocks: NonNullable<MinecraftNavigationBody["readBlocks"]>;
  readonly feet: MinecraftNavigationVec3;
  readonly to: MinecraftNavigationVec3;
  readonly toFloorBlock: string;
  readonly ascendingTarget?: boolean;
  readonly descendingTarget?: boolean;
  readonly allowStepDown?: boolean;
}): WalkableStepDownLanding | null {
  const fx = Math.floor(input.feet.x);
  const fy = Math.floor(input.feet.y);
  const fz = Math.floor(input.feet.z);
  const tx = Math.floor(input.to.x);
  const ty = Math.floor(input.to.y);
  const tz = Math.floor(input.to.z);
  const stepDx = Math.abs(tx - fx);
  const stepDz = Math.abs(tz - fz);
  const span = stepDx + stepDz;
  const stepDy = ty - fy;
  if ((stepDy !== 0 && stepDy !== -1) || span === 0 || stepDx > 1 || stepDz > 1) {
    return null;
  }
  if (
    FLUID_BLOCKS.has(input.toFloorBlock) ||
    DROP_ENTRY_HAZARD_BLOCKS.has(bareBlockName(input.toFloorBlock))
  ) {
    return null;
  }
  const axial = span === 1;
  const ux = tx - fx;
  const uz = tz - fz;
  const minFootingY = fy - MAX_SAFE_DROP_EDIT_DEPTH - 1;
  const columnCells: MinecraftBlockPosition[] = [];
  for (let y = ty - 2; y >= minFootingY; y -= 1) {
    columnCells.push({ x: tx, y, z: tz });
  }
  if (columnCells.length === 0) return null;

  const probeCells: MinecraftBlockPosition[] = [...columnCells];
  if (axial) {
    probeCells.push(
      { x: tx + ux, y: ty, z: tz + uz },
      { x: tx + ux, y: ty + 1, z: tz + uz },
      { x: tx + ux, y: ty + 2, z: tz + uz },
    );
  }
  const facts = input.readBlocks(probeCells).facts;
  let footingFact: BlockReadFact | undefined;
  let footingY: number | undefined;
  for (let i = 0; i < columnCells.length; i += 1) {
    const fact = facts[i];
    if (fact === undefined || fact.status !== "observed" || fact.block === null) {
      return null;
    }
    if (
      FLUID_BLOCKS.has(fact.block) ||
      DROP_ENTRY_HAZARD_BLOCKS.has(bareBlockName(fact.block))
    ) {
      return null;
    }
    if (!AIR_BLOCKS.has(fact.block) && !REPLACEABLE_BLOCKS.has(fact.block)) {
      footingFact = fact;
      footingY = columnCells[i]!.y;
      break;
    }
  }
  if (footingFact === undefined || footingY === undefined || !isSafeWalkableFooting(footingFact)) {
    return null;
  }
  const landingY = footingY + 1;
  const dropDepth = fy - landingY;
  if (dropDepth < 1 || dropDepth > MAX_SAFE_DROP_EDIT_DEPTH) {
    return null;
  }

  const aheadFeet = axial ? facts[columnCells.length] : undefined;
  const aheadHead = axial ? facts[columnCells.length + 1] : undefined;
  const aheadHeadroom = axial ? facts[columnCells.length + 2] : undefined;

  const isObservedSolid = (fact: BlockReadFact | undefined): boolean =>
    fact?.status === "observed" &&
    fact.block !== null &&
    !AIR_BLOCKS.has(fact.block) &&
    !FLUID_BLOCKS.has(fact.block) &&
    !REPLACEABLE_BLOCKS.has(fact.block);
  const isObservedAir = (fact: BlockReadFact | undefined): boolean =>
    fact?.status === "observed" &&
    fact.block !== null &&
    AIR_BLOCKS.has(fact.block);

  const ceilingAheadSolid = axial && isObservedSolid(aheadHead);
  if (ceilingAheadSolid) {
    return { landingY, footingY, dropDepth, ceilingAheadSolid };
  }
  if (input.descendingTarget === true && (dropDepth === 1 || input.allowStepDown !== false)) {
    return { landingY, footingY, dropDepth, ceilingAheadSolid };
  }
  if (dropDepth === 1) {
    const risingStepAhead =
      input.ascendingTarget === true &&
      axial &&
      isObservedSolid(aheadFeet) &&
      isObservedAir(aheadHead) &&
      isObservedAir(aheadHeadroom);
    if (input.allowStepDown !== false && !risingStepAhead) {
      return { landingY, footingY, dropDepth, ceilingAheadSolid };
    }
  }
  return null;
}

/**
 * Reports whether bridging dry air at `(tx, ty - 1, tz)` would cover a safe
 * natural step-down / descending passage landing in column `(tx, tz)`.
 */
export function isWalkableStepDownBridgeCell(input: {
  readonly readBlocks: NonNullable<MinecraftNavigationBody["readBlocks"]>;
  readonly feet: MinecraftNavigationVec3;
  readonly to: MinecraftNavigationVec3;
  readonly toFloorBlock: string;
  readonly ascendingTarget?: boolean;
  readonly descendingTarget?: boolean;
  readonly allowStepDown?: boolean;
}): boolean {
  return findWalkableStepDownLanding(input) !== null;
}

export interface LocalPillarReconnectPlan {
  readonly pillarColumn: MinecraftBlockPosition;
  readonly ledge: MinecraftBlockPosition;
  readonly rise: number;
  readonly pillarsNeeded: number;
  readonly walkPath: readonly MinecraftBlockPosition[];
}

/**
 * Searches the locally reachable flat floor (`<= maxRadius` blocks at `fy`) for
 * an observed vertical air opening adjacent to a walkable upper passage
 * (`2 <= rise <= maxRise`) that continues onward or opens overhead, such as an
 * undercut ascending staircase.
 */
export function findLocalPillarReconnect(input: {
  readonly readBlocks: NonNullable<MinecraftNavigationBody["readBlocks"]>;
  readonly feet: MinecraftNavigationVec3;
  readonly target: MinecraftNavigationVec3;
  readonly maxRadius?: number;
  readonly maxRise?: number;
}): LocalPillarReconnectPlan | null {
  const maxRadius = Math.max(0, Math.min(8, Math.floor(input.maxRadius ?? MAX_PILLAR_RECONNECT_HORIZ)));
  const maxRise = Math.max(2, Math.min(5, Math.floor(input.maxRise ?? MAX_PILLAR_RECONNECT_RISE)));
  const fx = Math.floor(input.feet.x);
  const fy = Math.floor(input.feet.y);
  const fz = Math.floor(input.feet.z);

  const factCache = new Map<string, BlockReadFact | null>();
  const ensureRead = (positions: readonly MinecraftBlockPosition[]): void => {
    const missing: MinecraftBlockPosition[] = [];
    for (const pos of positions) {
      const key = localEditCellKey(pos);
      if (!factCache.has(key)) {
        factCache.set(key, null);
        missing.push(pos);
      }
    }
    for (let offset = 0; offset < missing.length; offset += MAX_BLOCK_READS) {
      for (const fact of input.readBlocks(missing.slice(offset, offset + MAX_BLOCK_READS)).facts) {
        factCache.set(localEditCellKey(fact.position), fact);
      }
    }
  };
  const isAir = (x: number, y: number, z: number): boolean => {
    const fact = factCache.get(localEditCellKey({ x, y, z }));
    return fact != null && fact.status === "observed" && fact.block !== null && AIR_BLOCKS.has(fact.block);
  };
  const isFooting = (x: number, y: number, z: number): boolean =>
    isSafeWalkableFooting(factCache.get(localEditCellKey({ x, y, z })) ?? undefined);

  // Pre-read the bounded horizontal walk disk at fy-1..fy+1 in minimal batches.
  const diskCells: MinecraftBlockPosition[] = [];
  for (let dx = -maxRadius; dx <= maxRadius; dx += 1) {
    for (let dz = -maxRadius; dz <= maxRadius; dz += 1) {
      if (Math.abs(dx) + Math.abs(dz) > maxRadius) continue;
      for (let oy = -1; oy <= 1; oy += 1) {
        diskCells.push({ x: fx + dx, y: fy + oy, z: fz + dz });
      }
    }
  }
  ensureRead(diskCells);

  const cardinals = [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const;

  const startKey = `${fx},${fz}`;
  const parent = new Map<string, { readonly x: number; readonly z: number; readonly prev: string | null; readonly dist: number }>([
    [startKey, { x: fx, z: fz, prev: null, dist: 0 }],
  ]);
  const queue: Array<{ readonly x: number; readonly z: number; readonly key: string; readonly dist: number }> = [
    { x: fx, z: fz, key: startKey, dist: 0 },
  ];
  const reachable: Array<{ readonly x: number; readonly z: number; readonly key: string; readonly dist: number }> = [];

  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    reachable.push(cur);
    if (cur.dist >= maxRadius) continue;
    for (const [dx, dz] of cardinals) {
      const nx = cur.x + dx;
      const nz = cur.z + dz;
      if (Math.abs(nx - fx) + Math.abs(nz - fz) > maxRadius) continue;
      const nKey = `${nx},${nz}`;
      if (parent.has(nKey)) continue;
      if (!isFooting(nx, fy - 1, nz) || !isAir(nx, fy, nz) || !isAir(nx, fy + 1, nz)) continue;
      parent.set(nKey, { x: nx, z: nz, prev: cur.key, dist: cur.dist + 1 });
      queue.push({ x: nx, z: nz, key: nKey, dist: cur.dist + 1 });
    }
  }

  // Read vertical shafts and adjacent ledge neighborhoods for reachable cells.
  const upperCells: MinecraftBlockPosition[] = [];
  for (const node of reachable) {
    for (let oy = 2; oy <= maxRise + 1; oy += 1) {
      upperCells.push({ x: node.x, y: fy + oy, z: node.z });
    }
    for (const [dx, dz] of cardinals) {
      const lx = node.x + dx;
      const lz = node.z + dz;
      for (let oy = 1; oy <= maxRise + 2; oy += 1) {
        upperCells.push({ x: lx, y: fy + oy, z: lz });
      }
      for (const [cx, cz] of cardinals) {
        const nx = lx + cx;
        const nz = lz + cz;
        if (nx === node.x && nz === node.z) continue;
        for (let oy = 1; oy <= maxRise + 2; oy += 1) {
          upperCells.push({ x: nx, y: fy + oy, z: nz });
        }
      }
    }
  }
  ensureRead(upperCells);

  let best: {
    readonly plan: LocalPillarReconnectPlan;
    readonly targetDist: number;
  } | null = null;

  for (const node of reachable) {
    for (let rise = 2; rise <= maxRise; rise += 1) {
      let shaftClear = true;
      for (let y = fy; y <= fy + rise + 1; y += 1) {
        if (!isAir(node.x, y, node.z)) {
          shaftClear = false;
          break;
        }
      }
      if (!shaftClear) break;
      const ledgeY = fy + rise;
      for (const [dx, dz] of cardinals) {
        const lx = node.x + dx;
        const lz = node.z + dz;
        if (!isFooting(lx, ledgeY - 1, lz) || !isAir(lx, ledgeY, lz) || !isAir(lx, ledgeY + 1, lz)) {
          continue;
        }
        const openOverhead = isAir(lx, ledgeY + 2, lz);
        const hasContinuation =
          openOverhead ||
          cardinals.some(([cx, cz]) => {
            const nx = lx + cx;
            const nz = lz + cz;
            if (nx === node.x && nz === node.z) return false;
            const levelExit = isFooting(nx, ledgeY - 1, nz) && isAir(nx, ledgeY, nz) && isAir(nx, ledgeY + 1, nz);
            const climbExit = isFooting(nx, ledgeY, nz) && isAir(nx, ledgeY + 1, nz) && isAir(nx, ledgeY + 2, nz);
            return levelExit || climbExit;
          });
        if (!hasContinuation) continue;

        const walkPath: MinecraftBlockPosition[] = [];
        let cursor = parent.get(node.key);
        while (cursor !== undefined && cursor.prev !== null) {
          walkPath.push(Object.freeze({ x: cursor.x, y: fy, z: cursor.z }));
          cursor = parent.get(cursor.prev);
        }
        walkPath.reverse();
        const plan: LocalPillarReconnectPlan = Object.freeze({
          pillarColumn: Object.freeze({ x: node.x, y: fy, z: node.z }),
          ledge: Object.freeze({ x: lx, y: ledgeY, z: lz }),
          rise,
          pillarsNeeded: rise - 1,
          walkPath: Object.freeze(walkPath),
        });
        const targetDist = distance3d(
          { x: lx + 0.5, y: ledgeY, z: lz + 0.5 },
          input.target
        );
        const better =
          best === null ||
          plan.pillarsNeeded < best.plan.pillarsNeeded ||
          (plan.pillarsNeeded === best.plan.pillarsNeeded &&
            (plan.walkPath.length < best.plan.walkPath.length ||
              (plan.walkPath.length === best.plan.walkPath.length &&
                (targetDist < best.targetDist - 1e-6 ||
                  (Math.abs(targetDist - best.targetDist) <= 1e-6 &&
                    (lx < best.plan.ledge.x || (lx === best.plan.ledge.x && lz < best.plan.ledge.z)))))));
        if (better) {
          best = { plan, targetDist };
        }
      }
    }
  }
  return best?.plan ?? null;
}

/**
 * Attempts one bounded local dig-through or bridge step at `boundary` to
 * unblock pure-voxel A*. Never changes the destination, never chooses a tool
 * outside caller authorization, and enforces hazard & budget checks before
 * every block modification.
 */
export async function attemptAuthorizedLocalEdit(input: {
  readonly body: MinecraftNavigationBody;
  readonly snapshot: MinecraftObservationSnapshot;
  readonly feet: MinecraftNavigationVec3;
  readonly boundary: MinecraftRouteBoundary;
  readonly mode?: MinecraftNavigationMode;
  readonly ascendingTarget?: boolean;
  readonly descendingTarget?: boolean;
  readonly allowStepDown?: boolean;
  readonly allowPillarStep?: boolean;
  readonly auth: NormalizedNavigationEditAuthorization;
  readonly restoresEntryTool?: boolean;
  readonly remainingEdits: number;
  /** Remaining distance along the caller's delegated move, used to bound open-air wide-gap early stops. */
  readonly remainingDelegatedDistance?: number;
  /**
   * Foothold support cells left behind by recent downward edits. Each one is
   * the block the body stood on before descending; digging it would destroy
   * the return route.
   */
  readonly protectedFootholds?: readonly MinecraftBlockPosition[];
  readonly signal?: AbortSignal;
}): Promise<LocalEditAssistOutcome> {
  const { body, snapshot, feet, boundary, auth, remainingEdits, remainingDelegatedDistance, protectedFootholds, signal } = input;
  if (signal?.aborted === true) {
    return Object.freeze({
      applied: false,
      editsSpent: 0,
      actions: Object.freeze([]),
      budgetExhausted: false,
      diagnostic: "cancelled before local edit",
    });
  }
  if (remainingEdits <= 0) {
    return Object.freeze({
      applied: false,
      editsSpent: 0,
      actions: Object.freeze([]),
      budgetExhausted: true,
      diagnostic: `navigation edit budget exhausted (${auth.maxEdits}/${auth.maxEdits})`,
    });
  }
  if (typeof body.readBlocks !== "function") {
    return Object.freeze({
      applied: false,
      editsSpent: 0,
      actions: Object.freeze([]),
      budgetExhausted: false,
      diagnostic: "local edit unavailable: body.readBlocks is not exposed",
    });
  }

  const fx = Math.floor(feet.x);
  const fy = Math.floor(feet.y);
  const fz = Math.floor(feet.z);
  const tx = Math.floor(boundary.to.x);
  const ty = Math.floor(boundary.to.y);
  const tz = Math.floor(boundary.to.z);

  const stepDx = Math.abs(tx - fx);
  const stepDz = Math.abs(tz - fz);
  const stepDy = ty - fy;
  const span = stepDx + stepDz;
  // A same-column downward step can only reach the lower cell by clearing the
  // block the body currently stands on. The generic shape gate would reject the
  // span-0 boundary anyway; this guard exists so the refusal carries the
  // specific `self_support_protection` reason. Observed air falls through.
  if (tx === fx && tz === fz && stepDy < 0) {
    const support = body.readBlocks([{ x: fx, y: fy - 1, z: fz }]).facts[0];
    if (
      support?.status === "observed" &&
      support.block !== null &&
      !AIR_BLOCKS.has(support.block)
    ) {
      return Object.freeze({
        applied: false,
        editsSpent: 0,
        actions: Object.freeze([]),
        budgetExhausted: false,
        diagnostic: `self_support_protection: refused to dig current support at (${fx},${fy - 1},${fz})`,
      });
    }
  }
  const horizontalJump = stepDy === 0 && (stepDx === 0 || stepDz === 0) && span >= 1 && span <= 2;
  const jump = input.mode === "jump" || (input.mode === undefined && horizontalJump && span === 2);
  const safeDrop = span > 0 && stepDx <= 1 && stepDz <= 1 && stepDy < -1 && stepDy >= -MAX_SAFE_DROP_EDIT_DEPTH;
  const adjacent = span > 0 && stepDx <= 1 && stepDz <= 1 && Math.abs(stepDy) <= 1;
  if (jump ? !horizontalJump : !(adjacent || safeDrop)) {
    return Object.freeze({
      applied: false,
      editsSpent: 0,
      actions: Object.freeze([]),
      budgetExhausted: false,
      diagnostic: `blocked boundary (${tx},${ty},${tz}) is not a 1-block local step or supported jump from (${fx},${fy},${fz})`,
    });
  }

  const toFloor: MinecraftBlockPosition = { x: tx, y: ty - 1, z: tz };
  const clearance: MinecraftBlockPosition[] =
    stepDy < 0
      ? Array.from({ length: fy + 1 - ty + 1 }, (_, index) => ({ x: tx, y: fy + 1 - index, z: tz }))
      : [
          ...(stepDy === 1 ? [{ x: fx, y: fy + 2, z: fz }] : []),
          { x: tx, y: ty, z: tz },
          { x: tx, y: ty + 1, z: tz },
        ];
  if (jump) {
    clearance.push(
      { x: fx, y: fy + 2, z: fz }, { x: fx, y: fy + 3, z: fz },
      { x: tx, y: ty + 2, z: tz }, { x: tx, y: ty + 3, z: tz },
    );
    if (span === 2) {
      clearance.push(...[1, 2, 3].map(dy => ({ x: (fx + tx) / 2, y: fy + dy, z: (fz + tz) / 2 })));
    }
  } else if (
    boundary.to.y > boundary.from.y + 1e-4 &&
    boundary.to.y - boundary.from.y <= 0.6 + 1e-4 &&
    boundary.evidenceCells?.some((cell) => cell.x === tx && cell.y === ty + 2 && cell.z === tz) &&
    !clearance.some((cell) => cell.x === tx && cell.y === ty + 2 && cell.z === tz)
  ) {
    clearance.push({ x: tx, y: ty + 2, z: tz });
  }
  const inspected = body.readBlocks([toFloor, ...clearance]).facts;
  const observed = inspected.flatMap(fact =>
    fact.status === "observed" && fact.block !== null ? [{ ...fact, block: fact.block }] : []
  );
  const [floorFact, ...clearanceFacts] = observed;
  if (!floorFact || observed.length !== clearance.length + 1) {
    return Object.freeze({
      applied: false,
      editsSpent: 0,
      actions: Object.freeze([]),
      budgetExhausted: false,
      diagnostic: "local edit skipped: adjacent boundary cells are not fully observed",
    });
  }

  // 1. Identify blocking dig targets in the landing, elevation sweep, and jump arc.
  const passable = (fact: (typeof clearanceFacts)[number]): boolean => {
    const name = fact.block;
    if (AIR_BLOCKS.has(name)) return true;
    if (auth.placeItem === undefined || FLUID_BLOCKS.has(name)) return false;
    const properties = Object.fromEntries(
      Object.entries(fact.properties ?? {}).map(([key, value]) => [key, String(value)])
    );
    const shape = minecraftCollisionShapeProvider.resolve(
      { name, properties },
      fact.position,
      { cell: (x, y, z) => ({ pos: { x, y, z }, kind: "unobserved" }) }
    );
    return shape.kind === "shape" && shape.shape.boxes.every(box =>
      box.maxX <= 0.2 || box.minX >= 0.8 || box.maxZ <= 0.2 || box.minZ >= 0.8
    );
  };
  // Adjacent steps clear takeoff/drop-entry headroom before landing head. On a
  // jump, nearer blockers are cleared first so they do not occlude farther leaves.
  // Fluids are never dig targets. Bridging / sealing is decided below; this
  // guarantees edit_assist can never try to mine water or lava.
  const digTargets = clearanceFacts
    .filter(fact => !passable(fact) && !FLUID_BLOCKS.has(fact.block))
    .map(fact => ({ pos: fact.position, block: fact.block }));
  if (jump) {
    digTargets.sort((a, b) => cellDistanceFromEye(feet, a.pos) - cellDistanceFromEye(feet, b.pos) || a.pos.y - b.pos.y);
  }

  // Geometric safety invariants. They run after the observed-cell check and
  // before any mutation so the existing diagnostic order is preserved. The
  // current support cell is guarded before the shape check because a
  // same-column downward boundary is the only geometry that sweeps it.
  if (stepDy < 0 && protectedFootholds !== undefined && protectedFootholds.length > 0) {
    const protectedKeys = new Set(protectedFootholds.map(localEditCellKey));
    const hit = digTargets.filter(({ pos }) => protectedKeys.has(localEditCellKey(pos)));
    if (hit.length > 0) {
      return Object.freeze({
        applied: false,
        editsSpent: 0,
        actions: Object.freeze([]),
        budgetExhausted: false,
        diagnostic: `descent_tread_protection: refused to dig protected foothold(s) ${hit
          .map(({ pos }) => `(${pos.x},${pos.y},${pos.z})`)
          .join(", ")}`,
      });
    }
  }
  if (
    !jump &&
    span === 1 &&
    stepDy === -1 &&
    digTargets.some(
      ({ pos, block }) =>
        pos.x === tx &&
        pos.y === fy &&
        pos.z === tz &&
        !REPLACEABLE_BLOCKS.has(block) &&
        !isProtectedEditBlock(block)
    ) &&
    digTargets.some(
      ({ pos, block }) =>
        pos.x === tx && pos.y === ty && pos.z === tz && !isProtectedEditBlock(block)
    )
  ) {
    const upperStepCell = observed.find(
      (fact) => fact.position.x === tx && fact.position.y === fy + 1 && fact.position.z === tz
    );
    if (upperStepCell !== undefined && AIR_BLOCKS.has(upperStepCell.block)) {
      const ux = tx - fx;
      const uz = tz - fz;
      const otherCardinals = ([
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ] as const).filter(([cx, cz]) => cx !== ux || cz !== uz);
      const probePositions: MinecraftBlockPosition[] = [
        { x: fx, y: fy + 2, z: fz },
        { x: tx, y: fy + 2, z: tz },
        { x: tx + ux, y: fy + 1, z: tz + uz },
        { x: tx + ux, y: fy + 2, z: tz + uz },
        { x: tx + ux, y: fy + 3, z: tz + uz },
        ...otherCardinals.flatMap(([cx, cz]) => [
          { x: fx + cx, y: fy - 1, z: fz + cz },
          { x: fx + cx, y: fy, z: fz + cz },
          { x: fx + cx, y: fy + 1, z: fz + cz },
          { x: fx + cx, y: fy + 2, z: fz + cz },
        ]),
      ];
      const probeMap = new Map<string, string | null>();
      for (const fact of body.readBlocks(probePositions).facts) {
        probeMap.set(
          localEditCellKey(fact.position),
          fact.status === "observed" ? fact.block : null
        );
      }
      const isObservedAir = (x: number, y: number, z: number): boolean => {
        const block = probeMap.get(localEditCellKey({ x, y, z }));
        return block !== undefined && block !== null && AIR_BLOCKS.has(block);
      };
      const isObservedSolid = (x: number, y: number, z: number): boolean => {
        const block = probeMap.get(localEditCellKey({ x, y, z }));
        return (
          block !== undefined &&
          block !== null &&
          !AIR_BLOCKS.has(block) &&
          !FLUID_BLOCKS.has(block) &&
          !REPLACEABLE_BLOCKS.has(block)
        );
      };
      // `(tx, fy, tz)` is an intact climbable +1 tread when takeoff headroom
      // and both landing cells above it are observed air.
      const isClimbableTread =
        isObservedAir(fx, fy + 2, fz) && isObservedAir(tx, fy + 2, tz);
      if (isClimbableTread) {
        const continuingAscendingStair =
          isObservedSolid(tx + ux, fy + 1, tz + uz) &&
          isObservedAir(tx + ux, fy + 2, tz + uz) &&
          isObservedAir(tx + ux, fy + 3, tz + uz);
        const hasOtherWalkableExit = otherCardinals.some(([cx, cz]) => {
          const nx = fx + cx;
          const nz = fz + cz;
          const levelExit =
            isObservedSolid(nx, fy - 1, nz) &&
            isObservedAir(nx, fy, nz) &&
            isObservedAir(nx, fy + 1, nz);
          const stepUpExit =
            isObservedSolid(nx, fy, nz) &&
            isObservedAir(nx, fy + 1, nz) &&
            isObservedAir(nx, fy + 2, nz);
          return levelExit || stepUpExit;
        });
        if (continuingAscendingStair || !hasOtherWalkableExit) {
          return Object.freeze({
            applied: false,
            editsSpent: 0,
            actions: Object.freeze([]),
            budgetExhausted: false,
            diagnostic: `descent_tread_protection: refused to undercut climbable stair/exit tread at (${tx},${fy},${tz})`,
          });
        }
      }
    }
  }
  if (stepDy <= -2) {
    const landingFeet = observed.find(
      (fact) => fact.position.x === tx && fact.position.y === ty && fact.position.z === tz
    );
    const landingHead = observed.find(
      (fact) => fact.position.x === tx && fact.position.y === ty + 1 && fact.position.z === tz
    );
    // Only observed solid terrain blocks an unrecoverable drop. Observed air
    // is a safe landing, and observed fluid falls through to the existing
    // fluid/bridge checks (a safe entry into water is not solid terrain).
    // Protected blocks also fall through so their own refusal message wins.
    const isObservedSolidTerrain = (fact: (typeof observed)[number] | undefined): boolean =>
      fact !== undefined &&
      fact.block !== null &&
      !AIR_BLOCKS.has(fact.block) &&
      !FLUID_BLOCKS.has(fact.block) &&
      !REPLACEABLE_BLOCKS.has(fact.block) &&
      !isProtectedEditBlock(fact.block);
    if (isObservedSolidTerrain(landingFeet) || isObservedSolidTerrain(landingHead)) {
      return Object.freeze({
        applied: false,
        editsSpent: 0,
        actions: Object.freeze([]),
        budgetExhausted: false,
        diagnostic: `unrecoverable_drop_in_solid_terrain: landing column (${tx},${ty},${tz})..(${tx},${ty + 1},${tz}) intersects observed solid terrain`,
      });
    }
  }

  // 2. Check if floor needs bridging or authorized single-cell hazard replacement.
  const isHazardFloorReplace =
    !jump &&
    span === 1 &&
    stepDy === 0 &&
    isReplaceableFloorHazardBlock(floorFact.block);
  if (isHazardFloorReplace) {
    const noEdit = { applied: false, editsSpent: 0, actions: Object.freeze([]), budgetExhausted: false };
    if (!auth.dig || !auth.place) {
      return Object.freeze({
        ...noEdit,
        diagnostic: `hazardous floor ${floorFact.block} at (${toFloor.x},${toFloor.y},${toFloor.z}) requires both dig and place authorization to replace`,
      });
    }
    // Clear blocking clearance cells first so line-of-sight down to `toFloor` is unobstructed,
    // then mine `toFloor` and immediately place the authorized bridge item in step 3.
    digTargets.push({ pos: toFloor, block: floorFact.block });
  }
  const rawNeedsBridge =
    isHazardFloorReplace ||
    (REPLACEABLE_BLOCKS.has(floorFact.block) && !FLUID_BLOCKS.has(floorFact.block)) ||
    (FLUID_BLOCKS.has(floorFact.block) &&
      (auth.placeItem === undefined || (stepDy === 0 && !jump) || (jump && span === 2) || safeDrop));

  // Column-level safe-landing invariant: before bridging dry air at `(tx, ty-1, tz)`,
  // check whether column `(tx, tz)` already has a safe natural walkable floor within
  // `MAX_SAFE_DROP_EDIT_DEPTH`. When it does, decouple clearance from bridging:
  // - If blocking headroom/body cells exist and step-down is permitted, skip bridging
  //   and execute only `digTargets` so the planner steps/drops onto the natural floor.
  // - Otherwise refuse the unnecessary bridge without mutating terrain.
  const stepDownLanding =
    rawNeedsBridge && !isHazardFloorReplace && !jump && (stepDy === 0 || stepDy === -1)
      ? findWalkableStepDownLanding({
          readBlocks: body.readBlocks.bind(body),
          feet,
          to: boundary.to,
          toFloorBlock: floorFact.block,
          ascendingTarget: input.ascendingTarget,
          descendingTarget: input.descendingTarget,
          allowStepDown: input.allowStepDown,
        })
      : null;
  if (stepDownLanding !== null && (digTargets.length === 0 || input.allowStepDown === false)) {
    return Object.freeze({
      applied: false,
      editsSpent: 0,
      actions: Object.freeze([]),
      budgetExhausted: false,
      diagnostic: `stair_step_bridge_protection: refused to bridge walkable ${stepDownLanding.dropDepth}-block descent at (${toFloor.x},${toFloor.y},${toFloor.z}) above solid footing (${toFloor.x},${stepDownLanding.footingY},${toFloor.z})`,
    });
  }
  const needsBridge = rawNeedsBridge && stepDownLanding === null;

  // Check that the landing can be supported before clearing its headroom.
  let placeBridge: (() => Promise<MinecraftActionResult>) | undefined;
  if (needsBridge) {
    const noEdit = { applied: false, editsSpent: 0, actions: Object.freeze([]), budgetExhausted: false };
    if (jump && span === 2) {
      return Object.freeze({ ...noEdit, diagnostic: "two-block jump landing is missing floor support" });
    }
    if (safeDrop) {
      return Object.freeze({ ...noEdit, diagnostic: "multi-block drop landing is missing floor support" });
    }
    if (!auth.place || typeof body.actions.placeCell !== "function") {
      const reason = auth.place ? "placeCell is unavailable" : "place is not authorized";
      return Object.freeze({
        ...noEdit, diagnostic: `missing floor support at (${tx},${ty - 1},${tz}) and ${reason}`,
      });
    }
    if (digTargets.length + 1 > remainingEdits) {
      return Object.freeze({
        ...noEdit, budgetExhausted: true,
        diagnostic: `bridging floor after ${digTargets.length} dig(s) exceeds remaining edit budget (${remainingEdits})`,
      });
    }
    if (cellDistanceFromEye(feet, toFloor) > MAX_EDIT_REACH_BLOCKS) {
      return Object.freeze({
        ...noEdit, diagnostic: `bridge cell (${toFloor.x},${toFloor.y},${toFloor.z}) is outside edit reach`,
      });
    }
    // Stop on solid footing before a wide fluid or dry gap exhausts the block
    // budget mid-gap, or before local edit-assist bridges across wide open water
    // (> MAX_LOCAL_WATER_BRIDGE_SPAN). Fluid crossings check immediately from
    // the bank; dry open-air bridges check once >= 3 edits have already been
    // spent and the remaining delegated distance still exceeds remainingEdits.
    const gapStepX = Math.sign(tx - fx);
    const gapStepZ = Math.sign(tz - fz);
    const isFluidLanding = FLUID_BLOCKS.has(floorFact.block);
    const isWaterLanding = bareBlockName(floorFact.block) === "water";
    const dryWideGapEligible =
      !isFluidLanding &&
      !isHazardFloorReplace &&
      auth.maxEdits - remainingEdits >= 3 &&
      (remainingDelegatedDistance === undefined || remainingDelegatedDistance > remainingEdits);
    if (
      (isFluidLanding || dryWideGapEligible) &&
      (gapStepX !== 0 || gapStepZ !== 0)
    ) {
      const waterWindowProbe = isWaterLanding ? Math.max(MAX_LOCAL_WATER_BRIDGE_SPAN + 4, 12) : 0;
      const probeCount = Math.min(
        MAX_NAVIGATION_EDIT_CAP,
        isWaterLanding
          ? Math.max(remainingEdits, waterWindowProbe)
          : remainingEdits
      );
      if (probeCount > 0) {
        const aheadCells = Array.from({ length: probeCount }, (_, index) => ({
          x: tx + gapStepX * (index + 1),
          y: ty - 1,
          z: tz + gapStepZ * (index + 1),
        }));
        const isGap = (block: string): boolean =>
          FLUID_BLOCKS.has(block) ||
          AIR_BLOCKS.has(block) ||
          REPLACEABLE_BLOCKS.has(block);
        let gapAhead = 0;
        let waterAhead = 0;
        let waterInWindow = 0;
        let checkedCount = 0;
        let waterChainOpen = isWaterLanding;
        let gapChainOpen = true;
        let stoppedAtUnobserved = false;
        for (
          let offset = 0;
          offset < aheadCells.length && (gapChainOpen || checkedCount < waterWindowProbe);
          offset += MAX_BLOCK_READS
        ) {
          for (const fact of body.readBlocks(aheadCells.slice(offset, offset + MAX_BLOCK_READS)).facts) {
            const index = checkedCount;
            checkedCount += 1;
            if (fact.status !== "observed" || fact.block === null) {
              if (gapChainOpen) {
                stoppedAtUnobserved = true;
                gapChainOpen = false;
              }
              if (index >= waterWindowProbe) break;
              continue;
            }
            const isWaterCell = bareBlockName(fact.block) === "water";
            if (isWaterLanding && index < waterWindowProbe && isWaterCell) {
              waterInWindow += 1;
            }
            if (gapChainOpen) {
              if (!isGap(fact.block)) {
                gapChainOpen = false;
              } else {
                gapAhead += 1;
                if (waterChainOpen) {
                  if (isWaterCell) {
                    waterAhead += 1;
                  } else {
                    waterChainOpen = false;
                  }
                }
              }
            }
          }
        }
        if (gapAhead >= remainingEdits) {
          const surfaceLabel = isWaterLanding
            ? "water/unsupported"
            : isFluidLanding
              ? `${bareBlockName(floorFact.block)}/unsupported`
              : "unsupported/fluid";
          return Object.freeze({
            ...noEdit,
            budgetExhausted: true,
            diagnostic: `water_or_gap_exceeds_edit_budget: observed ${gapAhead + 1} ${surfaceLabel} cell(s) ahead along (${gapStepX},0,${gapStepZ}) from (${toFloor.x},${toFloor.y},${toFloor.z}) but only ${remainingEdits} edit(s) remain`,
          });
        }
        const waterSpan = 1 + waterAhead;
        if (isWaterLanding && waterSpan > MAX_LOCAL_WATER_BRIDGE_SPAN) {
          const plus = stoppedAtUnobserved || waterAhead >= probeCount ? "+" : "";
          return Object.freeze({
            ...noEdit,
            diagnostic: `open_water_ahead: observed ${waterSpan}${plus} continuous water cell(s) along (${gapStepX},0,${gapStepZ}) from (${toFloor.x},${toFloor.y},${toFloor.z}) (edit_assist local water bridging is bounded to <=${MAX_LOCAL_WATER_BRIDGE_SPAN} cells; swimming or vehicle.place/mount/drive can cross open water)`,
          });
        }
        const totalWindowWater = 1 + waterInWindow;
        if (isWaterLanding && totalWindowWater > MAX_LOCAL_WATER_BRIDGE_SPAN) {
          return Object.freeze({
            ...noEdit,
            diagnostic: `open_water_ahead: observed ${totalWindowWater}/${waterWindowProbe + 1} water cell(s) ahead along (${gapStepX},0,${gapStepZ}) from (${toFloor.x},${toFloor.y},${toFloor.z}) (edit_assist local water bridging is bounded to <=${MAX_LOCAL_WATER_BRIDGE_SPAN} cells; swimming or vehicle.place/mount/drive can cross open water)`,
          });
        }
      }
    }
    const inv = inventoryCounts(snapshot);
    const item = auth.bridgeItems.find((name) => (inv?.get(name) ?? 0) > 0);
    if (item === undefined) {
      return Object.freeze({
        ...noEdit, diagnostic: `no authorized bridgeItems (${auth.bridgeItems.join(", ")}) available in inventory`,
      });
    }
    if (stepDx !== 0 && stepDz !== 0) {
      const hasSupport = body.readBlocks(sixNeighbors(toFloor)).facts.some(neighbor =>
        neighbor.status === "observed" && neighbor.block !== null &&
        !AIR_BLOCKS.has(neighbor.block) && !FLUID_BLOCKS.has(neighbor.block) &&
        !REPLACEABLE_BLOCKS.has(neighbor.block)
      );
      if (!hasSupport) {
        return Object.freeze({
          ...noEdit,
          diagnostic: `bridge cell (${toFloor.x},${toFloor.y},${toFloor.z}) has no adjacent solid support face`,
        });
      }
    }
    placeBridge = body.actions.placeCell.bind(body.actions, {
      position: toFloor,
      item,
      sneak: true,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  const actions: MinecraftActionResult[] = [];
  const editedCells: MinecraftBlockPosition[] = [];
  const isAborted = (): boolean => signal?.aborted === true;

  // When ascending toward a higher target and the blocked cardinal step is directly
  // beneath an already-open walkable stair tread at (tx, fy+2, tz), digging out the
  // tread at (tx, fy+1, tz) causes a cascading peel-off of the entire staircase.
  // Prefer 1 pillarStep under feet when place is authorized; otherwise report the
  // 2-block stair step cleanly instead of destroying the tread.
  if (
    input.ascendingTarget === true &&
    !jump &&
    span === 1 &&
    (stepDy === 0 || stepDy === 1) &&
    digTargets.some(({ pos }) => pos.x === tx && pos.y === fy + 1 && pos.z === tz)
  ) {
    const stairProbe = body.readBlocks([
      { x: fx, y: fy + 2, z: fz },
      { x: tx, y: fy + 1, z: tz },
      { x: tx, y: fy + 2, z: tz },
      { x: tx, y: fy + 3, z: tz },
    ]).facts;
    const [headClear, treadSupport, treadFeet, treadHead] = stairProbe;
    const treadAboveIsOpen =
      headClear?.status === "observed" && headClear.block !== null && AIR_BLOCKS.has(headClear.block) &&
      treadSupport?.status === "observed" && treadSupport.block !== null &&
        !AIR_BLOCKS.has(treadSupport.block) && !FLUID_BLOCKS.has(treadSupport.block) &&
        !REPLACEABLE_BLOCKS.has(treadSupport.block) &&
      treadFeet?.status === "observed" && treadFeet.block !== null && AIR_BLOCKS.has(treadFeet.block) &&
      treadHead?.status === "observed" && treadHead.block !== null && AIR_BLOCKS.has(treadHead.block);
    if (treadAboveIsOpen) {
      const noEdit = { applied: false, editsSpent: 0, actions: Object.freeze([]), budgetExhausted: false };
      const canPillar = input.allowPillarStep ?? auth.place;
      if (!canPillar || typeof body.actions.pillarStep !== "function") {
        return Object.freeze({
          ...noEdit,
          diagnostic: `2-block vertical step to open stair tread at (${tx},${fy + 2},${tz}); place 1 block under feet with block.pillar or pass editAuthorization: { place: true, placeItem: "<block>" } instead of digging out (${tx},${fy + 1},${tz})`,
        });
      }
      const inv = inventoryCounts(snapshot);
      const item = auth.bridgeItems.find((name) => (inv?.get(name) ?? 0) > 0);
      if (item === undefined) {
        return Object.freeze({
          ...noEdit,
          diagnostic: `2-block vertical step to open stair tread at (${tx},${fy + 2},${tz}), but no authorized bridgeItems (${auth.bridgeItems.join(", ")}) available for pillarStep`,
        });
      }
      const receipt = await body.actions.pillarStep({
        item,
        ...(signal === undefined ? {} : { signal }),
      });
      actions.push(receipt);
      const placed = receipt.status === "completed";
      if (placed) {
        editedCells.push({ x: fx, y: fy, z: fz });
      }
      return Object.freeze({
        applied: placed,
        editsSpent: placed ? 1 : 0,
        actions: Object.freeze(actions),
        ...(editedCells.length === 0 ? {} : { editedCells: Object.freeze(editedCells) }),
        budgetExhausted: false,
        diagnostic: placed
          ? null
          : `authorized pillarStep failed at (${fx},${fy},${fz}): ${receipt.summary || receipt.stopReason || receipt.status}`,
      });
    }
  }

  // If digging is needed, verify authorization, budget, reach, and hazards.
  if (digTargets.length > 0) {
    if (!auth.dig || typeof body.actions.mineCell !== "function") {
      return Object.freeze({
        applied: false,
        editsSpent: 0,
        actions: Object.freeze([]),
        budgetExhausted: false,
        diagnostic: "solid obstacle blocks step and dig is not authorized",
      });
    }
    if (digTargets.length > remainingEdits) {
      return Object.freeze({
        applied: false,
        editsSpent: 0,
        actions: Object.freeze([]),
        budgetExhausted: true,
        diagnostic: `clearing ${digTargets.length} block(s) exceeds remaining edit budget (${remainingEdits})`,
      });
    }
    const heldName = auth.tool === undefined ? heldItemOf(snapshot).item?.name : undefined;
    const heldBare = heldName?.toLowerCase().replace(/^minecraft:/, "") ?? "";
    for (const target of digTargets) {
      if (isProtectedEditBlock(target.block)) {
        return Object.freeze({
          applied: false,
          editsSpent: 0,
          actions: Object.freeze([]),
          budgetExhausted: false,
          diagnostic: `refused to mine protected block ${target.block} at (${target.pos.x},${target.pos.y},${target.pos.z})`,
        });
      }
      if (
        stepDy < 0 &&
        DROP_ENTRY_HAZARD_BLOCKS.has(target.block.replace(/^minecraft:/, "").toLowerCase())
      ) {
        return Object.freeze({
          applied: false,
          editsSpent: 0,
          actions: Object.freeze([]),
          budgetExhausted: false,
          diagnostic: `refused to mine hazardous block ${target.block} at (${target.pos.x},${target.pos.y},${target.pos.z})`,
        });
      }
      if (cellDistanceFromEye(feet, target.pos) > MAX_EDIT_REACH_BLOCKS) {
        return Object.freeze({
          applied: false,
          editsSpent: 0,
          actions: Object.freeze([]),
          budgetExhausted: false,
          diagnostic: `block (${target.pos.x},${target.pos.y},${target.pos.z}) is outside edit reach`,
        });
      }
      if (auth.avoidHazards) {
        const isFloorReplacementTarget =
          isHazardFloorReplace &&
          target.pos.x === toFloor.x &&
          target.pos.y === toFloor.y &&
          target.pos.z === toFloor.z;
        // For a flat-step floor replacement (e.g. magma_block along a lava shoreline),
        // horizontal/lower fluid neighbors at y <= toFloor.y cannot flow upward to
        // player feet at y = toFloor.y + 1, and placeBridge immediately plugs toFloor.
        // Still refuse if fluid sits directly above toFloor.
        const hazardProbe = isFloorReplacementTarget
          ? [{ x: target.pos.x, y: target.pos.y + 1, z: target.pos.z }]
          : sixNeighbors(target.pos);
        const neighbors = body.readBlocks(hazardProbe).facts;
        const fluidNeighbor = neighbors.find(
          (n) => n.status === "observed" && n.block !== null && FLUID_BLOCKS.has(n.block)
        );
        if (fluidNeighbor !== undefined) {
          return Object.freeze({
            applied: false,
            editsSpent: 0,
            actions: Object.freeze([]),
            budgetExhausted: false,
            diagnostic: `refused to mine (${target.pos.x},${target.pos.y},${target.pos.z}): adjacent ${fluidNeighbor.block} hazard`,
          });
        }
      }
    }

    if (auth.tool === undefined && !heldBare.endsWith("_pickaxe")) {
      const target = digTargets.find(({ block }) => requiresPickaxeToHarvest(block));
      if (target !== undefined) {
        return Object.freeze({
          applied: false,
          editsSpent: 0,
          actions: Object.freeze([]),
          budgetExhausted: false,
          diagnostic: `refused to mine ${target.block} at (${target.pos.x},${target.pos.y},${target.pos.z}) ${heldName === undefined ? "bare-handed" : `with ${heldName}`} — pass editAuthorization.tool: { item: "<pickaxe>" } or { item: "empty" } (no drop)`,
        });
      }
    }
    if (auth.tool === undefined && (heldBare.endsWith("_sword") || heldBare === "trident")) {
      const target = digTargets.find(({ block }) => {
        const bareBlock = block.replace(/^minecraft:/, "").toLowerCase();
        return bareBlock !== "cobweb" && bareBlock !== "bamboo" &&
          vanillaBlockMineDurabilityCost(heldBare, bareBlock) >= 2;
      });
      if (target !== undefined) {
        return Object.freeze({
          applied: false,
          editsSpent: 0,
          actions: Object.freeze([]),
          budgetExhausted: false,
          diagnostic: `refused to mine ${target.block} at (${target.pos.x},${target.pos.y},${target.pos.z}) with ${heldName} (costs 2 durability/block) — pass editAuthorization.tool: { item: "empty" } or { item: "<tool>" }`,
        });
      }
    }
    for (const target of digTargets) {
      if (isAborted()) {
        return Object.freeze({
          applied: editedCells.length > 0,
          editsSpent: editedCells.length,
          editedCells: Object.freeze(editedCells),
          actions: Object.freeze(actions),
          budgetExhausted: false,
          diagnostic: "cancelled during authorized dig",
        });
      }
      let tool = auth.tool;
      if (input.restoresEntryTool && editedCells.length > 0) {
        // The first mine can move the restored tool out of its source slot.
        if (heldItemOf(body.captureSnapshot()).item?.name !== tool?.item) break;
        tool = undefined;
      } else if (
        tool !== undefined &&
        tool.item !== "empty" &&
        tool.inventorySlot === undefined
      ) {
        const plainSnap = editedCells.length === 0 ? snapshot : body.captureSnapshot();
        const plainCandidates = resolvePlainDurableToolSlots(plainSnap, tool.item);
        if (plainCandidates !== null && plainCandidates.length > 0) {
          tool = { item: tool.item, inventorySlot: plainCandidates[0]!.slot };
        }
      }
      const receipt = await body.actions.mineCell({
        position: target.pos,
        expectedBlock: target.block,
        ...(tool === undefined ? {} : { tool }),
        ...(signal === undefined ? {} : { signal }),
      });
      actions.push(receipt);
      if (receipt.status === "completed") {
        editedCells.push(target.pos);
      } else {
        return Object.freeze({
          applied: editedCells.length > 0,
          editsSpent: editedCells.length,
          editedCells: Object.freeze(editedCells),
          actions: Object.freeze(actions),
          budgetExhausted: false,
          diagnostic: `authorized mineCell failed at (${target.pos.x},${target.pos.y},${target.pos.z}): ${receipt.summary || receipt.stopReason || receipt.status}`,
        });
      }
    }
    if (!needsBridge) {
      return Object.freeze({
        applied: editedCells.length > 0,
        editsSpent: editedCells.length,
        editedCells: Object.freeze(editedCells),
        actions: Object.freeze(actions),
        budgetExhausted: false,
        diagnostic: null,
      });
    }
  }

  // 3. Try authorized bridging if floor is missing (standalone or right after wall clearance).
  if (placeBridge !== undefined) {
    if (isAborted()) {
      return Object.freeze({
        applied: editedCells.length > 0,
        editsSpent: editedCells.length,
        editedCells: Object.freeze(editedCells),
        actions: Object.freeze(actions),
        budgetExhausted: false,
        diagnostic: "cancelled before authorized bridge",
      });
    }
    // B05 resolves a visible, in-reach adjacent face before any placement write.
    const receipt = await placeBridge();
    actions.push(receipt);
    const completed = receipt.status === "completed";
    if (completed) editedCells.push(toFloor);
    return Object.freeze({
      applied: editedCells.length > 0,
      editsSpent: editedCells.length,
      editedCells: Object.freeze(editedCells),
      actions: Object.freeze(actions),
      budgetExhausted: false,
      diagnostic: completed
        ? null
        : `authorized placeCell failed at (${toFloor.x},${toFloor.y},${toFloor.z}): ${receipt.summary || receipt.stopReason || receipt.status}`,
    });
  }

  return Object.freeze({
    applied: false,
    editsSpent: 0,
    actions: Object.freeze([]),
    budgetExhausted: false,
    diagnostic: "no local dig or bridge edit applicable at blocked boundary",
  });
}
