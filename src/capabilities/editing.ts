/**
 * B10 explicit-authorized editing primitives.
 *
 * Every dig/place requires `authorization.edit === true`, an exact cell, an
 * observed before-state and a bounded action/material budget. The adapter does
 * not extend a tunnel, choose a tool or material, clear fire/liquid/monsters,
 * or continue after an unconfirmed effect.
 */

import { isDeepStrictEqual } from "node:util";
import { createHostileApproachWatch, validateStopOnHostileDistance } from "../perception/hostile-watch.ts";
import {
  checkPlaceFaceVisibility,
  defaultPlacedBlockForItem,
  FARMLAND_CROP_ITEMS,
  isFaceInvariantPlaceItem,
  isInteractivePlaceSupport,
  isNonCollidingPlaceItem,
  PLACE_SUPPORT_FACE_ORDER,
} from "../actions/primitives.ts";
import type {
  MinecraftActionResult,
  MinecraftBlockFace,
  MinecraftMoveDirection,
} from "../actions/types.ts";
import {
  bodyOverlapsCell,
  cellKey,
  evaluateCellSealability,
  FACE_VECTORS,
  finiteNumber,
  formatFluidSealHint,
  formatLowerTierPickaxes,
  formatOverTierPickaxeWearFact,
  heldMatchesToolClass,
  heldMatchesToolRequirement,
  highTierPickaxeOverkillForBlock,
  isRecord,
  matchingInventoryTools,
  REPLACEABLE_BLOCKS,
  resolveOptionalSupportAndFace,
  shearsHarvestNote,
  toolRequirementFor,
  vanillaBlockMineDurabilityCost,
  type HighTierPickaxeName,
  type LowTierPickaxeName,
  type ObservedPickaxeCandidate,
} from "../actions/targets.ts";
import { sameCell } from "../navigation/coordinates.ts";
import { isProtectedEditBlock } from "../navigation/edit-assist.ts";
import { minecraftCollisionShapeProvider } from "../navigation/rules.ts";
import type { MinecraftBlockPosition, MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import {
  formatCropAgeBreakdown,
  isBlockVisuallyObserved,
  isCaveVineBlock,
  isOpaqueOcclusionBlock,
  MAX_BLOCK_READS,
  readCaveVineBerriesState,
  type MinecraftBlockReadFact,
} from "../perception/blocks.ts";
import type {
  MinecraftBuildBatchRepositionPolicy,
  MinecraftBuildBatchRequest,
  MinecraftBuildBatchResult,
  MinecraftBuildBatchStep,
  MinecraftBuildBatchStepOutcome,
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftExcavateDirectionProfile,
  MinecraftExcavateLocalClassification,
  MinecraftExcavateLocalProfile,
  MinecraftExcavateRequest,
  MinecraftExcavateResult,
  MinecraftExcavationDirection,
  MinecraftGatherRequest,
  MinecraftGatherResult,
  MinecraftPillarRequest,
  MinecraftPillarResult,
  MinecraftPlaceBlockRequest,
  MinecraftPlaceBlockResult,
  MinecraftPlaceTorchRequest,
  MinecraftPlaceTorchResult,
  MinecraftToolRequirementRequest,
  MinecraftToolRequirementResult,
} from "./types.ts";
import { readDropFacts } from "./facts.ts";
import { pickup } from "./interaction.ts";
import {
  actionIsUnknown,
  actionRef,
  assertBlockPosition,
  boundedInteger,
  capabilityResultBase,
  mapActionReceiptStatus,
  capabilityScopeCurrent,
  createCapabilityContext,
  dispatchBlocker,
  distance,
  finiteVec3,
  nonEmptyString,
} from "./common.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import {
  AIR_BLOCKS,
  BODY_PASSABLE,
  FLUID_BLOCKS,
  LAVA_BLOCKS,
  booleanValue,
  feetOf,
  formatLowerDurabilityPlainToolsFact,
  heldItemOf,
  inventoryCounts,
  inventorySlotOf,
  jsonValue,
  isPassableBlock,
  isSupportBlock,
  observationOf,
  onGroundOf,
  resolvePlainDurableToolSlots,
  stringValue,
  usableInventoryCapacityFor,
} from "./observe.ts";

const DIRECTIONS: Readonly<Record<string, { readonly x: number; readonly z: number }>> =
  Object.freeze({
    N: { x: 0, z: -1 },
    NE: { x: Math.SQRT1_2, z: -Math.SQRT1_2 },
    E: { x: 1, z: 0 },
    SE: { x: Math.SQRT1_2, z: Math.SQRT1_2 },
    S: { x: 0, z: 1 },
    SW: { x: -Math.SQRT1_2, z: Math.SQRT1_2 },
    W: { x: -1, z: 0 },
    NW: { x: -Math.SQRT1_2, z: -Math.SQRT1_2 },
  });

const OPPOSITE_DIRECTION: Readonly<Record<string, MinecraftMoveDirection>> = Object.freeze({
  N: "S",
  S: "N",
  E: "W",
  W: "E",
  NE: "SW",
  SW: "NE",
  NW: "SE",
  SE: "NW",
});

const GRAVITY_BLOCKS: ReadonlySet<string> = new Set([
  "sand",
  "red_sand",
  "gravel",
  "anvil",
  "chipped_anvil",
  "damaged_anvil",
  "concrete_powder",
  "suspicious_sand",
  "suspicious_gravel",
]);

const LIQUID_BLOCKS: ReadonlySet<string> = new Set(["water", "lava", "bubble_column"]);
const REPLACEABLE_HAZARD_FLOOR_BLOCKS: ReadonlySet<string> = new Set(["magma_block"]);

function compassLabelOf(dx: number, dz: number): string {
  const ns = dz < 0 ? "N" : dz > 0 ? "S" : "";
  const ew = dx > 0 ? "E" : dx < 0 ? "W" : "";
  return `${ns}${ew}` || "?";
}

function stripBlockNamespace(name: string): string {
  return name.replace(/^minecraft:/, "");
}

/**
 * Bounded, read-only four-direction sample around the final stance. It runs
 * one batched `readBlocks` call (five cells per direction) and reports only
 * observed geometry; a direction with unreadable cells is `unloaded`, never
 * guessed. It does not pick a direction, mine, place or move.
 */
function buildExcavateLocalProfile(
  readBlocks: (cells: readonly MinecraftBlockPosition[]) => {
    readonly facts: readonly MinecraftBlockReadFact[];
  },
  feet: { readonly x: number; readonly y: number; readonly z: number },
  direction: MinecraftExcavationDirection
): MinecraftExcavateLocalProfile | undefined {
  const unit = DIRECTIONS[direction];
  if (unit === undefined) return undefined;
  const sx = unit.x > 0.1 ? 1 : unit.x < -0.1 ? -1 : 0;
  const sz = unit.z > 0.1 ? 1 : unit.z < -0.1 ? -1 : 0;
  if (sx === 0 && sz === 0) return undefined;
  const origin = {
    x: Math.floor(feet.x),
    y: Math.floor(feet.y),
    z: Math.floor(feet.z),
  };
  type Probe = {
    readonly body: MinecraftBlockPosition;
    readonly head: MinecraftBlockPosition;
    readonly upperHead: MinecraftBlockPosition;
    readonly floor: MinecraftBlockPosition;
    readonly nextFlatBody: MinecraftBlockPosition;
    readonly nextBody: MinecraftBlockPosition;
    readonly nextHead: MinecraftBlockPosition;
    readonly lowerFloor: MinecraftBlockPosition;
    readonly nextDownHead: MinecraftBlockPosition;
    readonly nextDownUpper: MinecraftBlockPosition;
    readonly nextDownFeet: MinecraftBlockPosition;
    readonly nextDownFloor: MinecraftBlockPosition;
  };
  const probeFor = (dx: number, dz: number): Probe => ({
    body: { x: origin.x + dx, y: origin.y, z: origin.z + dz },
    head: { x: origin.x + dx, y: origin.y + 1, z: origin.z + dz },
    upperHead: { x: origin.x + dx, y: origin.y + 2, z: origin.z + dz },
    floor: { x: origin.x + dx, y: origin.y - 1, z: origin.z + dz },
    nextFlatBody: { x: origin.x + dx * 2, y: origin.y, z: origin.z + dz * 2 },
    nextBody: { x: origin.x + dx * 2, y: origin.y + 1, z: origin.z + dz * 2 },
    nextHead: { x: origin.x + dx * 2, y: origin.y + 2, z: origin.z + dz * 2 },
    lowerFloor: { x: origin.x + dx, y: origin.y - 2, z: origin.z + dz },
    nextDownHead: { x: origin.x + dx * 2, y: origin.y, z: origin.z + dz * 2 },
    nextDownUpper: { x: origin.x + dx * 2, y: origin.y - 1, z: origin.z + dz * 2 },
    nextDownFeet: { x: origin.x + dx * 2, y: origin.y - 2, z: origin.z + dz * 2 },
    nextDownFloor: { x: origin.x + dx * 2, y: origin.y - 3, z: origin.z + dz * 2 },
  });
  const probes: ReadonlyArray<{
    readonly key: "ahead" | "behind" | "left" | "right";
    readonly label: string;
    readonly probe: Probe;
  }> = [
    { key: "ahead", label: direction, probe: probeFor(sx, sz) },
    { key: "behind", label: OPPOSITE_DIRECTION[direction]!, probe: probeFor(-sx, -sz) },
    { key: "left", label: compassLabelOf(sz, -sx), probe: probeFor(sz, -sx) },
    { key: "right", label: compassLabelOf(-sz, sx), probe: probeFor(-sz, sx) },
  ];
  const baseCells = new Map<string, MinecraftBlockPosition>();
  for (const { probe } of probes) {
    for (const cell of [probe.body, probe.head, probe.floor, probe.nextBody, probe.nextHead]) {
      baseCells.set(`${cell.x},${cell.y},${cell.z}`, cell);
    }
  }
  const factsByKey = new Map<string, MinecraftBlockReadFact>(
    readBlocks([...baseCells.values()]).facts.map(fact => [
      `${fact.position.x},${fact.position.y},${fact.position.z}`,
      fact,
    ])
  );
  // Second bounded read (<=20 cells, always <=MAX_BLOCK_READS=32): probe either
  // descending-stair contour cells (when body/head/floor are open air) or
  // suspended elevated-walkway cells (when body is solid over open air with
  // passable headroom above). A direction satisfies at most one branch.
  const secondaryCells = new Map<string, MinecraftBlockPosition>();
  for (const { probe } of probes) {
    const body = factsByKey.get(`${probe.body.x},${probe.body.y},${probe.body.z}`);
    const head = factsByKey.get(`${probe.head.x},${probe.head.y},${probe.head.z}`);
    const floor = factsByKey.get(`${probe.floor.x},${probe.floor.y},${probe.floor.z}`);
    const floorIsAir =
      floor !== undefined && floor.status === "observed" && floor.block !== null &&
      AIR_BLOCKS.has(stripBlockNamespace(floor.block));
    if (
      body !== undefined && body.status === "observed" && body.block !== null && isPassableBlock(body) &&
      head !== undefined && head.status === "observed" && head.block !== null && isPassableBlock(head) &&
      floorIsAir
    ) {
      for (const cell of [
        probe.lowerFloor,
        probe.nextDownHead,
        probe.nextDownUpper,
        probe.nextDownFeet,
        probe.nextDownFloor,
      ]) {
        const cellKey = `${cell.x},${cell.y},${cell.z}`;
        if (!factsByKey.has(cellKey)) {
          secondaryCells.set(cellKey, cell);
        }
      }
    } else if (
      body !== undefined && body.status === "observed" && body.block !== null &&
      !isPassableBlock(body) && isSupportBlock(body) &&
      head !== undefined && head.status === "observed" && isPassableBlock(head) &&
      floorIsAir
    ) {
      for (const cell of [probe.upperHead, probe.nextFlatBody]) {
        const cellKey = `${cell.x},${cell.y},${cell.z}`;
        if (!factsByKey.has(cellKey)) {
          secondaryCells.set(cellKey, cell);
        }
      }
    }
  }
  if (secondaryCells.size > 0) {
    for (const fact of readBlocks([...secondaryCells.values()]).facts) {
      factsByKey.set(`${fact.position.x},${fact.position.y},${fact.position.z}`, fact);
    }
  }
  const classify = (probe: Probe): MinecraftExcavateLocalClassification => {
    const body = factsByKey.get(`${probe.body.x},${probe.body.y},${probe.body.z}`);
    if (body === undefined || body.status !== "observed" || body.block === null) return "unloaded";
    const bodyName = stripBlockNamespace(body.block);
    if (FLUID_BLOCKS.has(bodyName)) return "liquid";
    if (GRAVITY_BLOCKS.has(bodyName)) return "gravity_block";
    const head = factsByKey.get(`${probe.head.x},${probe.head.y},${probe.head.z}`);
    if (!isPassableBlock(body)) {
      const nextBody = factsByKey.get(`${probe.nextBody.x},${probe.nextBody.y},${probe.nextBody.z}`);
      const nextHead = factsByKey.get(`${probe.nextHead.x},${probe.nextHead.y},${probe.nextHead.z}`);
      const stairContour =
        head !== undefined && head.status === "observed" && isPassableBlock(head) &&
        nextBody !== undefined && nextBody.status === "observed" && isSupportBlock(nextBody) &&
        nextHead !== undefined && nextHead.status === "observed" && isPassableBlock(nextHead);
      if (stairContour) return "ascending_stair";
      const floor = factsByKey.get(`${probe.floor.x},${probe.floor.y},${probe.floor.z}`);
      const upperHead = factsByKey.get(`${probe.upperHead.x},${probe.upperHead.y},${probe.upperHead.z}`);
      const nextFlatBody = factsByKey.get(`${probe.nextFlatBody.x},${probe.nextFlatBody.y},${probe.nextFlatBody.z}`);
      const elevatedWalkwayContour =
        isSupportBlock(body) &&
        floor !== undefined && floor.status === "observed" && floor.block !== null &&
        AIR_BLOCKS.has(stripBlockNamespace(floor.block)) &&
        head !== undefined && head.status === "observed" && isPassableBlock(head) &&
        upperHead !== undefined && upperHead.status === "observed" && isPassableBlock(upperHead) &&
        nextFlatBody !== undefined && nextFlatBody.status === "observed" && isSupportBlock(nextFlatBody) &&
        nextBody !== undefined && nextBody.status === "observed" && isPassableBlock(nextBody) &&
        nextHead !== undefined && nextHead.status === "observed" && isPassableBlock(nextHead);
      return elevatedWalkwayContour ? "elevated_walkway" : "solid";
    }
    if (head === undefined || head.status !== "observed" || head.block === null) return "unloaded";
    if (!isPassableBlock(head)) return "solid";
    const floor = factsByKey.get(`${probe.floor.x},${probe.floor.y},${probe.floor.z}`);
    if (floor === undefined || floor.status !== "observed" || floor.block === null) return "unloaded";
    const floorName = stripBlockNamespace(floor.block);
    if (FLUID_BLOCKS.has(floorName)) return "liquid";
    if (isSupportBlock(floor)) return "open_air";
    if (AIR_BLOCKS.has(floorName)) {
      const lowerFloor = factsByKey.get(`${probe.lowerFloor.x},${probe.lowerFloor.y},${probe.lowerFloor.z}`);
      const nextDownHead = factsByKey.get(`${probe.nextDownHead.x},${probe.nextDownHead.y},${probe.nextDownHead.z}`);
      const nextDownUpper = factsByKey.get(`${probe.nextDownUpper.x},${probe.nextDownUpper.y},${probe.nextDownUpper.z}`);
      const nextDownFeet = factsByKey.get(`${probe.nextDownFeet.x},${probe.nextDownFeet.y},${probe.nextDownFeet.z}`);
      const nextDownFloor = factsByKey.get(`${probe.nextDownFloor.x},${probe.nextDownFloor.y},${probe.nextDownFloor.z}`);
      const descendingContour =
        lowerFloor !== undefined && lowerFloor.status === "observed" && isSupportBlock(lowerFloor) &&
        nextDownHead !== undefined && nextDownHead.status === "observed" && isPassableBlock(nextDownHead) &&
        nextDownUpper !== undefined && nextDownUpper.status === "observed" && isPassableBlock(nextDownUpper) &&
        nextDownFeet !== undefined && nextDownFeet.status === "observed" && nextDownFeet.block !== null &&
        AIR_BLOCKS.has(stripBlockNamespace(nextDownFeet.block)) &&
        nextDownFloor !== undefined && nextDownFloor.status === "observed" && isSupportBlock(nextDownFloor);
      if (descendingContour) return "descending_stair";
    }
    return "drop_or_cavern";
  };
  const entry = (probe: Probe, label: string): MinecraftExcavateDirectionProfile =>
    Object.freeze({ direction: label, classification: classify(probe) });
  return Object.freeze({
    origin: Object.freeze(origin),
    ahead: entry(probes[0]!.probe, probes[0]!.label),
    behind: entry(probes[1]!.probe, probes[1]!.label),
    left: entry(probes[2]!.probe, probes[2]!.label),
    right: entry(probes[3]!.probe, probes[3]!.label),
  });
}

function formatLocalProfile(profile: MinecraftExcavateLocalProfile): string {
  const part = (entry: MinecraftExcavateDirectionProfile): string =>
    `${entry.direction}(${entry.classification})`;
  return `ahead=${part(profile.ahead)}, behind=${part(profile.behind)}, left=${part(profile.left)}, right=${part(profile.right)}`;
}

function formatCardinalLocalProfile(profile: MinecraftExcavateLocalProfile): string {
  const byDir = new Map(
    [profile.ahead, profile.behind, profile.left, profile.right].map(
      (entry) => [entry.direction, entry.classification] as const
    )
  );
  return (["N", "E", "S", "W"] as const)
    .map((dir) => `${dir}(${byDir.get(dir) ?? "unloaded"})`)
    .join(", ");
}

/** Blocks that yield no drop and take >7s/block without a pickaxe. */
const PICKAXE_REQUIRED_BLOCKS: ReadonlySet<string> = new Set([
  "stone",
  "cobblestone",
  "mossy_cobblestone",
  "deepslate",
  "cobbled_deepslate",
  "andesite",
  "diorite",
  "granite",
  "tuff",
  "calcite",
  "dripstone_block",
  "sandstone",
  "red_sandstone",
  "terracotta",
  "bricks",
  "stone_bricks",
  "netherrack",
  "basalt",
  "blackstone",
  "obsidian",
  "crying_obsidian",
  "furnace",
  "blast_furnace",
  "smoker",
  "iron_block",
  "gold_block",
  "diamond_block",
  "coal_block",
  "raw_iron_block",
  "raw_gold_block",
  "raw_copper_block",
  "amethyst_block",
  "budding_amethyst",
  "prismarine",
  "end_stone",
  "quartz_block",
]);

const NON_PLACEABLE_TOOL_SUFFIXES = [
  "_pickaxe",
  "_axe",
  "_shovel",
  "_hoe",
  "_sword",
] as const;

const NON_PLACEABLE_TOOLS: ReadonlySet<string> = new Set([
  "bow",
  "crossbow",
  "shield",
  "shears",
  "flint_and_steel",
  "fishing_rod",
  "trident",
]);

function isNonPlaceableToolItem(item: string): boolean {
  const lower = item.toLowerCase();
  const bare = lower.startsWith("minecraft:") ? lower.slice("minecraft:".length) : lower;
  return (
    NON_PLACEABLE_TOOLS.has(bare) ||
    NON_PLACEABLE_TOOL_SUFFIXES.some((suffix) => bare.endsWith(suffix))
  );
}

function requiresPickaxeToHarvest(blockName: string | null): boolean {
  if (blockName === null) return false;
  return PICKAXE_REQUIRED_BLOCKS.has(blockName) || blockName.endsWith("_ore");
}

const FACES: ReadonlySet<string> = new Set([
  "up",
  "down",
  "north",
  "south",
  "east",
  "west",
]);

const EYE_HEIGHT = 1.62;
const EDIT_REACH = 3.5;
/** Surface reach aligned with `mineCell`'s 4.5m survival reach (leaving 0.3m margin). */
const GATHER_SURFACE_REACH = 4.2;

function distanceToBlockSurface(
  eye: MinecraftCapabilityVec3,
  cell: MinecraftBlockPosition
): number {
  return Math.hypot(
    Math.max(cell.x - eye.x, 0, eye.x - (cell.x + 1)),
    Math.max(cell.y - eye.y, 0, eye.y - (cell.y + 1)),
    Math.max(cell.z - eye.z, 0, eye.z - (cell.z + 1))
  );
}
const MIN_TUNNEL_OPEN_CAVERN_DROP = 3;
const MAX_TUNNEL_OPEN_CAVERN_BRIDGE_STEPS = 2;
const BRIDGING_NAVIGATION_HINT =
  'use move.explore_toward or move.travel_to with editAuthorization: { place: true, bridgeItems: ["<block>"], maxEdits }';

function stepDirectionFor(dx: number, dz: number): MinecraftMoveDirection {
  const ax = Math.abs(dx);
  const az = Math.abs(dz);
  if (ax > 0.35 && az > 0.35) {
    if (dx > 0) return dz > 0 ? "SE" : "NE";
    return dz > 0 ? "SW" : "NW";
  }
  if (ax >= az) return dx >= 0 ? "E" : "W";
  return dz >= 0 ? "S" : "N";
}

function authorizationChecked(authorization: unknown): boolean {
  return (
    typeof authorization === "object" &&
    authorization !== null &&
    (authorization as { edit?: unknown }).edit === true
  );
}


function consumedOf(receipt: MinecraftActionResult, item: string): number | null {
  const change = receipt.resourceChanges.find((entry) => entry.item === item);
  if (change === undefined || change.delta === null) return null;
  return change.delta < 0 ? -change.delta : 0;
}

const ORTHOGONAL_OFFSETS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];

function isNotableExposedBlock(name: string): boolean {
  return (
    name.endsWith("_ore") ||
    name.endsWith("_log") ||
    name.endsWith("_stem") ||
    name === "ancient_debris" ||
    name === "obsidian" ||
    name === "spawner" ||
    name === "chest" ||
    name === "barrel" ||
    name === "crafting_table" ||
    name === "furnace" ||
    name === "blast_furnace" ||
    name === "smoker" ||
    name === "lava" ||
    name === "water" ||
    name === "nether_portal"
  );
}

function relativeDirectionLabel(
  from: { readonly x: number; readonly y: number; readonly z: number },
  to: MinecraftBlockPosition
): string {
  const dx = to.x + 0.5 - from.x;
  const dz = to.z + 0.5 - from.z;
  const dy = Math.round(to.y - from.y);
  const horiz = Math.hypot(dx, dz);
  let compass = "";
  if (horiz >= 0.5) {
    const ns = dz <= -horiz * 0.38 ? "N" : dz >= horiz * 0.38 ? "S" : "";
    const ew = dx >= horiz * 0.38 ? "E" : dx <= -horiz * 0.38 ? "W" : "";
    compass = `${ns}${ew}`;
  }
  const elev = dy === 0 ? "" : dy > 0 ? `+${dy}y` : `${dy}y`;
  return [compass, elev].filter((part) => part.length > 0).join(" ");
}

function formatExposedBlock(
  entry: { readonly block: string; readonly position: MinecraftBlockPosition },
  from: { readonly x: number; readonly y: number; readonly z: number } | null
): string {
  const pos = entry.position;
  if (from === null) return `${entry.block}@(${pos.x},${pos.y},${pos.z})`;
  const dist = Math.hypot(pos.x + 0.5 - from.x, pos.y - from.y, pos.z + 0.5 - from.z);
  const rel = relativeDirectionLabel(from, pos);
  return `${entry.block}@(${pos.x},${pos.y},${pos.z}) ${dist.toFixed(0)}m${rel.length > 0 ? ` ${rel}` : ""}`;
}

const MAX_EXCAVATION_TOOL_WEAR_LAG = 4;

function matchesToolWearLag(
  record: Record<string, unknown>,
  previousTool: Record<string, unknown>
): "exact" | "wear_lag" | "none" {
  if (
    record.maxDurability !== previousTool.maxDurability ||
    record.enchanted !== previousTool.enchanted ||
    record.customName !== previousTool.customName
  ) {
    return "none";
  }
  if (record.durabilityUsed === previousTool.durabilityUsed) {
    return "exact";
  }
  const prevUsed = finiteNumber(previousTool.durabilityUsed);
  const recUsed = finiteNumber(record.durabilityUsed);
  if (
    prevUsed === null ||
    recUsed === null ||
    recUsed <= prevUsed ||
    recUsed > prevUsed + MAX_EXCAVATION_TOOL_WEAR_LAG
  ) {
    return "none";
  }
  const maxDur = finiteNumber(record.maxDurability);
  if (maxDur !== null && maxDur > 0 && recUsed >= maxDur) {
    return "none";
  }
  return "wear_lag";
}

function resolveExcavationSlot(
  snapshot: MinecraftObservationSnapshot,
  itemName: string,
  previousTool?: Record<string, unknown>
): number | undefined {
  const exactSlots: number[] = [];
  const wearLagSlots: number[] = [];
  for (const observation of snapshot.observations) {
    const match = /^inventory\.slot\.(\d+)$/.exec(observation.key);
    if (match === null) continue;
    if (
      observation.status !== "observed" ||
      observation.value?.type !== "json" ||
      observation.value.schemaId !== "minecraft.inventory_slot.v1"
    ) {
      continue;
    }
    const slot = Number(match[1]);
    if (slot < 9 || slot > 44) continue;
    const raw = observation.value.value;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const record = raw as Record<string, unknown>;
    if (
      record.name !== itemName ||
      typeof record.count !== "number" ||
      record.count <= 0
    ) {
      continue;
    }
    if (previousTool !== undefined) {
      const wearMatch = matchesToolWearLag(record, previousTool);
      if (wearMatch === "none") continue;
      if (wearMatch === "wear_lag") {
        wearLagSlots.push(slot);
        continue;
      }
    } else if (
      record.durabilityUsed !== undefined ||
      record.maxDurability !== undefined ||
      record.enchanted !== undefined ||
      record.customName !== undefined
    ) {
      return undefined;
    }
    exactSlots.push(slot);
  }
  if (exactSlots.length > 0) {
    if (
      previousTool !== undefined &&
      typeof previousTool.slot === "number" &&
      exactSlots.includes(previousTool.slot)
    ) {
      return previousTool.slot;
    }
    exactSlots.sort((a, b) => a - b);
    return (
      exactSlots.find((slot) => slot >= 36 && slot <= 44) ?? exactSlots[0]
    );
  }
  if (wearLagSlots.length === 0) return undefined;
  // Post-mine server container_set_slot durability updates can land a tick after
  // block_change. Follow the delegated tool only when its slot matches or the
  // wear-lagged candidate is unambiguous; fail closed on multiple candidates.
  if (
    previousTool !== undefined &&
    typeof previousTool.slot === "number" &&
    wearLagSlots.includes(previousTool.slot)
  ) {
    return previousTool.slot;
  }
  return wearLagSlots.length === 1 ? wearLagSlots[0] : undefined;
}

function readSnapshotPickaxeCandidates(
  snapshot: MinecraftObservationSnapshot
): ObservedPickaxeCandidate[] {
  const candidates: ObservedPickaxeCandidate[] = [];
  for (let slot = 9; slot <= 44; slot += 1) {
    const raw = jsonValue(snapshot, `inventory.slot.${slot}`, "minecraft.inventory_slot.v1");
    if (!isRecord(raw) || typeof raw.name !== "string") continue;
    const used = finiteNumber(raw.durabilityUsed);
    const max = finiteNumber(raw.maxDurability);
    candidates.push({
      name: raw.name,
      slot,
      durabilityRemaining: used !== null && max !== null && max > 0 ? Math.max(0, max - used) : null,
      maxDurability: max,
    });
  }
  return candidates;
}

function readSnapshotToolDurability(
  snapshot: MinecraftObservationSnapshot,
  toolName: string
): { readonly remainingDurability: number | null; readonly maxDurability: number | null } {
  const heldRaw = jsonValue(snapshot, "self.held_item", "minecraft.inventory_slot.v1");
  if (isRecord(heldRaw) && heldRaw.name === toolName) {
    const used = finiteNumber(heldRaw.durabilityUsed);
    const max = finiteNumber(heldRaw.maxDurability);
    if (used !== null && max !== null && max > 0) {
      return { remainingDurability: Math.max(0, max - used), maxDurability: max };
    }
  }
  return { remainingDurability: null, maxDurability: null };
}

export async function excavate(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftExcavateRequest
): Promise<MinecraftExcavateResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];
  const cells: MinecraftBlockPosition[] = [];
  const spatialCells: MinecraftBlockPosition[] = [];
  const exposedByKey = new Map<
    string,
    { readonly block: string; readonly position: MinecraftBlockPosition }
  >();
  const stopOnExact = new Set<string>();
  const stopOnPatterns: string[] = [];
  if (request.stopOnBlocks !== undefined) {
    if (!Array.isArray(request.stopOnBlocks) || request.stopOnBlocks.length > 16) {
      throw new TypeError("stopOnBlocks must be an array of at most 16 block names");
    }
    for (const rawName of request.stopOnBlocks) {
      if (typeof rawName !== "string") {
        throw new TypeError("stopOnBlocks entries must be non-empty strings");
      }
      const pattern = rawName.trim();
      if (pattern.length === 0) {
        throw new TypeError("stopOnBlocks entries must be non-empty strings");
      }
      if (pattern.includes("*")) {
        stopOnPatterns.push(pattern);
      } else {
        stopOnExact.add(pattern);
      }
    }
  }
  const matchesWildcardPattern = (value: string, pattern: string): boolean => {
    let vi = 0;
    let pi = 0;
    let starPi = -1;
    let starVi = 0;
    while (vi < value.length) {
      if (pi < pattern.length && pattern[pi] === value[vi]) {
        pi += 1;
        vi += 1;
      } else if (pi < pattern.length && pattern[pi] === "*") {
        starPi = pi;
        starVi = vi;
        pi += 1;
      } else if (starPi !== -1) {
        pi = starPi + 1;
        starVi += 1;
        vi = starVi;
      } else {
        return false;
      }
    }
    while (pi < pattern.length && pattern[pi] === "*") pi += 1;
    return pi === pattern.length;
  };
  const matchesStopBlock = (block: string): boolean =>
    stopOnExact.has(block) || stopOnPatterns.some((pattern) => matchesWildcardPattern(block, pattern));

  let stepsCleared = 0;
  let activeTool = request.tool;
  const unpinnedToolItem =
    request.tool !== undefined &&
    request.tool.item !== "empty" &&
    request.tool.inventorySlot === undefined
      ? request.tool.item
      : null;
  let lastUnpinnedToolCount: number | null = null;
  const toolRolloverNotes: string[] = [];
  let displacedTool: (Record<string, unknown> & { name: string }) | undefined;
  let mainInventoryToolMoved = false;
  let undercutStairTread: {
    readonly position: MinecraftBlockPosition;
    readonly kind: "stair" | "walkway";
  } | null = null;
  let sealedStairPassage: {
    readonly position: MinecraftBlockPosition;
    readonly kind: "descending_stair" | "horizontal_passage";
  } | null = null;
  const isObservedAirCell = (fact: MinecraftBlockReadFact | undefined): boolean =>
    fact?.status === "observed" && fact.block !== null && AIR_BLOCKS.has(stripBlockNamespace(fact.block));
  const isExistingHorizontalPassageAhead = (
    supportPos: MinecraftBlockPosition,
    sx: number,
    sz: number
  ): boolean => {
    if (sx === 0 && sz === 0) return false;
    const [floorBelow, headAbove, nextFloor, nextFeet, nextHead] = deps.body.readBlocks([
      { x: supportPos.x, y: supportPos.y - 1, z: supportPos.z },
      { x: supportPos.x, y: supportPos.y + 1, z: supportPos.z },
      { x: supportPos.x + sx, y: supportPos.y - 1, z: supportPos.z + sz },
      { x: supportPos.x + sx, y: supportPos.y, z: supportPos.z + sz },
      { x: supportPos.x + sx, y: supportPos.y + 1, z: supportPos.z + sz },
    ]).facts;
    return (
      floorBelow !== undefined && floorBelow.status === "observed" && isSupportBlock(floorBelow) &&
      isObservedAirCell(headAbove) &&
      nextFloor !== undefined && nextFloor.status === "observed" && isSupportBlock(nextFloor) &&
      isObservedAirCell(nextFeet) &&
      isObservedAirCell(nextHead)
    );
  };
  const visitedExcavateCells = new Set<string>();
  let overTierWearCount = 0;
  let overTierBlocksCount = 0;
  let overTierToolName: string | null = null;
  let overTierHeldTier: HighTierPickaxeName | null = null;
  let overTierMinTier: LowTierPickaxeName | null = null;

  async function flushSpatial(): Promise<void> {
    if (spatialCells.length === 0 || deps.spatial === undefined) return;
    const drained = spatialCells.splice(0, spatialCells.length);
    const seen = new Set<string>();
    const unique: MinecraftBlockPosition[] = [];
    for (const cell of drained) {
      const key = `${cell.x},${cell.y},${cell.z}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(cell);
    }
    // `captureSnapshot({ sampleCells })` caps each batch at 16 cells; chunk
    // updates so multi-step tunnels and staircases are never silently dropped.
    for (let offset = 0; offset < unique.length; offset += 16) {
      const chunk = unique.slice(offset, offset + 16);
      try {
        const sampled = deps.body.captureSnapshot({ sampleCells: chunk });
        await deps.spatial.ingestSnapshot(sampled);
      } catch {
        // Best-effort spatial update; excavation evidence stays in the receipt.
      }
    }
  }

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      startCell: MinecraftBlockPosition | null;
      planned: number;
      lastBlock: string | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftExcavateResult {
    const exposedList = [...exposedByKey.values()];
    let fullSummary = summary;
    if (
      undercutStairTread !== null &&
      cells.some(
        (c) =>
          c.x === undercutStairTread!.position.x &&
          c.y === undercutStairTread!.position.y &&
          c.z === undercutStairTread!.position.z
      )
    ) {
      const pos = undercutStairTread.position;
      fullSummary =
        undercutStairTread.kind === "stair"
          ? `${fullSummary}; undercut_notice: mined stair tread support at ` +
            `(${pos.x},${pos.y},${pos.z}) beneath an open ascending passage`
          : `${fullSummary}; undercut_notice: mined elevated walkway support at ` +
            `(${pos.x},${pos.y},${pos.z}) beneath an open level passage`;
    }
    if (sealedStairPassage !== null) {
      const pos = sealedStairPassage.position;
      fullSummary =
        sealedStairPassage.kind === "descending_stair"
          ? `${fullSummary}; sealed_passage_notice: placed floor support at ` +
            `(${pos.x},${pos.y},${pos.z}) ` +
            `above an open descending staircase, reducing lower headroom to 1 block`
          : `${fullSummary}; sealed_passage_notice: placed floor support at ` +
            `(${pos.x},${pos.y},${pos.z}) ` +
            `inside an existing open horizontal passage, sealing lower passage access`;
    }
    if (exposedList.length > 0 && !summary.includes("exposed=[")) {
      const refFeet = after === null ? null : feetOf(after);
      const sorted =
        refFeet === null
          ? exposedList
          : [...exposedList].sort((left, right) => {
              const dl =
                (left.position.x + 0.5 - refFeet.x) ** 2 +
                (left.position.y - refFeet.y) ** 2 +
                (left.position.z + 0.5 - refFeet.z) ** 2;
              const dr =
                (right.position.x + 0.5 - refFeet.x) ** 2 +
                (right.position.y - refFeet.y) ** 2 +
                (right.position.z + 0.5 - refFeet.z) ** 2;
              return dl - dr;
            });
      const shown = sorted
        .slice(0, 6)
        .map((entry) => formatExposedBlock(entry, refFeet))
        .join(", ");
      fullSummary = `${fullSummary}; exposed=[${shown}]`;
    }
    // Objective four-direction geometry, read once after excavation finishes
    // or stops so the caller observes adjacent passages and ascending/descending stairs.
    const localProfile =
      status === "completed" ||
      status === "blocked" ||
      status === "partial" ||
      (status === "rejected" &&
        stopReason !== "edit_authorization_required" &&
        stopReason !== "invalid_input")
        ? (() => {
            const profileFeet = after === null ? null : feetOf(after);
            return profileFeet === null
              ? undefined
              : buildExcavateLocalProfile(
                  (cells) => deps.body.readBlocks(cells),
                  profileFeet,
                  request.direction ?? "N"
                );
          })()
        : undefined;
    if (localProfile !== undefined) {
      fullSummary = `${fullSummary}; localProfile: ${formatLocalProfile(localProfile)}`;
      if (typeof deps.spatial?.queryNearestCorridor === "function") {
        const { origin, ahead, left, right } = localProfile;
        const headingUnit =
          request.direction === undefined ? undefined : DIRECTIONS[request.direction];
        const backX = headingUnit ? origin.x - (headingUnit.x > 0.1 ? 1 : headingUnit.x < -0.1 ? -1 : 0) : origin.x;
        const backZ = headingUnit ? origin.z - (headingUnit.z > 0.1 ? 1 : headingUnit.z < -0.1 ? -1 : 0) : origin.z;
        let bestNearby: { readonly dir: string; readonly point: MinecraftBlockPosition; readonly dist: number } | null = null;
        for (const side of [ahead, left, right]) {
          if (side.classification !== "solid" && side.classification !== "gravity_block") continue;
          const sideUnit = DIRECTIONS[side.direction as MinecraftExcavationDirection];
          if (sideUnit === undefined) continue;
          const sx = sideUnit.x > 0.1 ? 1 : sideUnit.x < -0.1 ? -1 : 0;
          const sz = sideUnit.z > 0.1 ? 1 : sideUnit.z < -0.1 ? -1 : 0;
          if (sx === 0 && sz === 0) continue;
          const hit = deps.spatial.queryNearestCorridor({
            dim: context.scope.dimension,
            target: { x: origin.x + sx * 2, y: origin.y, z: origin.z + sz * 2 },
            maxRadius: 1.99,
          });
          if (hit === null) continue;
          const p = hit.nearestPoint;
          if (p.x === origin.x && p.y === origin.y && p.z === origin.z) continue;
          if (visitedExcavateCells.has(`${p.x},${p.y},${p.z}`)) continue;
          if (p.x === backX && p.z === backZ && Math.abs(p.y - origin.y) <= 1) continue;
          const dist = Math.hypot(p.x - origin.x, p.y - origin.y, p.z - origin.z);
          if (dist <= 3 && (bestNearby === null || dist < bestNearby.dist)) {
            bestNearby = { dir: side.direction, point: p, dist };
          }
        }
        if (bestNearby !== null) {
          fullSummary = `${fullSummary}; nearbyKnownCorridor=${bestNearby.dir}:(${bestNearby.point.x},${bestNearby.point.y},${bestNearby.point.z})`;
        }
      }
      if (
        request.mode === "stairs_up" &&
        (status === "completed" || status === "partial" || status === "blocked") &&
        after !== null
      ) {
        const endFeet = feetOf(after);
        if (endFeet !== null) {
          const fx = Math.floor(endFeet.x);
          const fy = Math.floor(endFeet.y + 0.15);
          const fz = Math.floor(endFeet.z);
          const overheadFacts = deps.body.readBlocks(
            Array.from({ length: 7 }, (_, i) => ({ x: fx, y: fy + 2 + i, z: fz }))
          ).facts;
          let ceilingIdx = -1;
          for (let i = 0; i < 4; i += 1) {
            const fact = overheadFacts[i];
            if (fact !== undefined && fact.status === "observed" && isSupportBlock(fact)) {
              ceilingIdx = i;
              break;
            }
          }
          if (ceilingIdx !== -1) {
            const ceilingFact = overheadFacts[ceilingIdx]!;
            let solidLayers = 0;
            for (let i = ceilingIdx; i < overheadFacts.length && solidLayers < 4; i += 1) {
              const layer = overheadFacts[i];
              if (layer === undefined || layer.status !== "observed" || !isSupportBlock(layer)) break;
              solidLayers += 1;
            }
            const thickness = solidLayers >= 4 ? "overhead_solid>=4" : `overhead_solid=${solidLayers}`;
            fullSummary = `${fullSummary}; ${thickness} above (${fx},${fy},${fz}) (ceiling=${ceilingFact.block ?? "solid"}@y=${ceilingFact.position.y})`;
          }
          const statusText = stringValue(after, "self.status_summary");
          const skyMatch = statusText === null ? null : /\bsky=(\d+)\b/.exec(statusText);
          if (skyMatch !== null) {
            const skyLevel = Number(skyMatch[1]);
            if (skyLevel === 0) {
              fullSummary = `${fullSummary}; sky=0 (enclosed/no sky access)`;
            } else if (skyLevel === 15 && ceilingIdx === -1) {
              fullSummary = `${fullSummary}; sky=15 (open sky overhead)`;
            }
          }
        }
      }
    }
    if (
      overTierWearCount > 0 &&
      overTierToolName !== null &&
      overTierHeldTier !== null &&
      overTierMinTier !== null &&
      after !== null
    ) {
      const overTierNote = formatOverTierPickaxeWearFact({
        toolName: overTierToolName,
        heldTier: overTierHeldTier,
        minimumTier: overTierMinTier,
        wearCount: overTierWearCount,
        blockScope: `${overTierBlocksCount} block(s)`,
        ...readSnapshotToolDurability(after, overTierToolName),
        lowerTierPickaxes: formatLowerTierPickaxes(
          readSnapshotPickaxeCandidates(after),
          overTierHeldTier,
          overTierMinTier
        ),
      });
      if (overTierNote !== null) {
        diagnostics.push(overTierNote);
        fullSummary = `${fullSummary}; ${overTierNote}`;
      }
    }
    if (toolRolloverNotes.length > 0) {
      for (const note of toolRolloverNotes) {
        diagnostics.push(note);
      }
      fullSummary = `${fullSummary}; ${toolRolloverNotes.join("; ")}`;
    }
    if (
      request.tool?.inventorySlot !== undefined &&
      request.tool.item !== "empty" &&
      after !== null &&
      cells.length > 0
    ) {
      const heldRaw = jsonValue(after, "self.held_item", "minecraft.inventory_slot.v1");
      const effectivePinnedSlot =
        isRecord(heldRaw) &&
        heldRaw.name === request.tool.item &&
        typeof heldRaw.slot === "number"
          ? heldRaw.slot
          : request.tool.inventorySlot;
      const lowerPlainNote = formatLowerDurabilityPlainToolsFact(
        after,
        request.tool.item,
        effectivePinnedSlot
      );
      if (lowerPlainNote !== null) {
        diagnostics.push(lowerPlainNote);
        fullSummary = `${fullSummary}; note: ${lowerPlainNote}`;
      }
    }
    const resultBase = capabilityResultBase(context, {
      status,
      stopReason,
      summary: fullSummary,
      beforeCaptureId: before?.captureId ?? null,
      afterCaptureId: after?.captureId ?? null,
      actions,
      diagnostics,
    });
    return Object.freeze({
      ...resultBase,
      direction: request.direction ?? null,
      mode: request.mode,
      startCell: fields.startCell,
      cells: Object.freeze([...cells]),
      planned: fields.planned,
      stepsCompleted: stepsCleared,
      residual: Math.max(0, fields.planned - stepsCleared),
      lastBlock: fields.lastBlock,
      ...(exposedList.length === 0
        ? {}
        : { exposedBlocks: Object.freeze(exposedList) }),
      ...(localProfile === undefined ? {} : { localProfile }),
    });
  }

  try {
    if (
      request.mode !== "tunnel" &&
      request.mode !== "stairs_down" &&
      request.mode !== "stairs" &&
      request.mode !== "stairs_up" &&
      request.mode !== "shaft_down"
    ) {
      throw new TypeError("mode must be tunnel, stairs_down, stairs_up, stairs, or shaft_down");
    }
    const isStairsDown =
      request.mode === "stairs" || request.mode === "stairs_down";
    const isShaftDown = request.mode === "shaft_down";
    if (isShaftDown && request.direction !== undefined && DIRECTIONS[request.direction] === undefined) {
      throw new TypeError("direction must be a compass direction");
    }
    const unit = isShaftDown
      ? { x: 0, z: 0 }
      : request.direction === undefined
        ? undefined
        : DIRECTIONS[request.direction];
    if (unit === undefined) {
      throw new TypeError("direction must be a compass direction");
    }
    if (!isShaftDown && request.mode !== "tunnel" && unit.x !== 0 && unit.z !== 0) {
      throw new TypeError("stairs_down and stairs_up require cardinal directions N, E, S, W");
    }
    const length = boundedInteger(request.length, "length", 1, 32, 1);
    if (!authorizationChecked(request.authorization)) {
      return finish("rejected", "edit_authorization_required", "excavate requires authorization.edit === true", {
        startCell: null, planned: length, lastBlock: null,
      }, null);
    }
    const perStepCells = isShaftDown
      ? 1
      : isStairsDown || request.mode === "stairs_up"
        ? 3
        : 2;
    const fullClearBudget = length * perStepCells + (request.mode === "stairs_up" ? 1 : 0);
    const maxActions = boundedInteger(
      request.authorization.maxActions,
      "authorization.maxActions",
      1,
      256,
      fullClearBudget
    );
    const stopOnHostileDistance = validateStopOnHostileDistance(request.stopOnHostileDistance);
    before = deps.body.captureSnapshot();
    const hostileWatch = createHostileApproachWatch(stopOnHostileDistance, before);
    const start = feetOf(before);
    if (start === null) {
      return finish("blocked", "position_unreadable", "excavate needs a measured start position", {
        startCell: null, planned: length, lastBlock: null,
      }, before);
    }
    const rawCellX = Math.floor(start.x);
    const startY = Math.floor(start.y + 0.15);
    const rawCellZ = Math.floor(start.z);
    const startXs =
      start.x - 0.3 < rawCellX
        ? [rawCellX, rawCellX - 1]
        : start.x + 0.3 > rawCellX + 1
          ? [rawCellX, rawCellX + 1]
          : [rawCellX];
    const startZs =
      start.z - 0.3 < rawCellZ
        ? [rawCellZ, rawCellZ - 1]
        : start.z + 0.3 > rawCellZ + 1
          ? [rawCellZ, rawCellZ + 1]
          : [rawCellZ];
    let startCell: MinecraftBlockPosition = {
      x: rawCellX,
      y: startY,
      z: rawCellZ,
    };
    if (startXs.length > 1 || startZs.length > 1) {
      const straddled: Array<{ readonly x: number; readonly z: number }> = [];
      for (const sx of startXs) {
        for (const sz of startZs) {
          if (sx === rawCellX && sz === rawCellZ) continue;
          straddled.push({ x: sx, z: sz });
        }
      }
      straddled.sort(
        (a, b) =>
          Math.hypot(start.x - (a.x + 0.5), start.z - (a.z + 0.5)) -
          Math.hypot(start.x - (b.x + 0.5), start.z - (b.z + 0.5))
      );
      const probeCells: MinecraftBlockPosition[] = [
        { x: rawCellX, y: startY - 1, z: rawCellZ },
      ];
      for (const cand of straddled) {
        probeCells.push(
          { x: cand.x, y: startY - 1, z: cand.z },
          { x: cand.x, y: startY, z: cand.z },
          { x: cand.x, y: startY + 1, z: cand.z }
        );
      }
      const probeFacts = deps.body.readBlocks(probeCells).facts;
      const rawSupport = probeFacts[0];
      if (rawSupport?.status === "observed" && !isSupportBlock(rawSupport)) {
        for (let i = 0; i < straddled.length; i += 1) {
          const cand = straddled[i]!;
          const supFact = probeFacts[1 + i * 3];
          const feetFact = probeFacts[2 + i * 3];
          const headFact = probeFacts[3 + i * 3];
          if (
            supFact !== undefined &&
            feetFact !== undefined &&
            headFact !== undefined &&
            isSupportBlock(supFact) &&
            isPassableBlock(feetFact) &&
            isPassableBlock(headFact)
          ) {
            startCell = { x: cand.x, y: startY, z: cand.z };
            break;
          }
        }
      }
    }
    let lastBlock: string | null = null;
    let stepSnapshot: MinecraftObservationSnapshot | null = before;
    let floorBlocksPlaced = 0;
    let consecutiveOpenCavernBridgeSteps = 0;
    let stepsAdvanced = 0;
    let activeFloorBlock =
      request.floorBlock === undefined ? undefined : { ...request.floorBlock };
    let floorBlockExhausted = false;

    const startCenterX = startCell.x + 0.5;
    const startCenterZ = startCell.z + 0.5;
    const shiftedX = startCell.x !== rawCellX;
    const shiftedZ = startCell.z !== rawCellZ;
    const perpendicularOffset = isShaftDown
      ? Math.max(Math.abs(startCenterX - start.x), Math.abs(startCenterZ - start.z))
      : unit.x === 0
        ? Math.abs(startCenterX - start.x)
        : Math.abs(startCenterZ - start.z);
    if (
      (perpendicularOffset > 0.15 || shiftedX || shiftedZ) &&
      booleanValue(before, "self.on_ground") !== false &&
      typeof deps.body.actions.walkWaypoints === "function"
    ) {
      const [supportFact, feetFact, headFact] = deps.body.readBlocks([
        { ...startCell, y: startY - 1 },
        startCell,
        { ...startCell, y: startY + 1 },
      ]).facts;
      if (
        supportFact !== undefined && isSupportBlock(supportFact) &&
        feetFact !== undefined && isPassableBlock(feetFact) &&
        headFact !== undefined && isPassableBlock(headFact)
      ) {
        const blockedBeforeAlign = dispatchBlocker(context, request.signal, undefined, false);
        if (blockedBeforeAlign !== null) {
          return finish(
            blockedBeforeAlign.status,
            blockedBeforeAlign.stopReason,
            "excavate stopped before centering the starting stance",
            { startCell, planned: length, lastBlock },
            blockedBeforeAlign.status === "cancelled" ? before : null
          );
        }
        const alignReceipt = await deps.body.actions.walkWaypoints({
          waypoints: [{
            x: isShaftDown || unit.x === 0 || shiftedX ? startCenterX : start.x,
            y: start.y,
            z: isShaftDown || unit.z === 0 || shiftedZ ? startCenterZ : start.z,
          }],
          maxDurationMs: 1_500,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(alignReceipt));
        const mappedAlign = mapActionReceiptStatus(alignReceipt);
        if (mappedAlign.status === "cancelled" || mappedAlign.status === "unknown") {
          return finish(
            mappedAlign.status,
            mappedAlign.stopReason,
            `excavate stopped while centering the starting stance: ${alignReceipt.summary}`,
            { startCell, planned: length, lastBlock },
            mappedAlign.status === "cancelled" ? deps.body.captureSnapshot() : null
          );
        }
        stepSnapshot = deps.body.captureSnapshot({ includeNotableBlocks: false });
      }
    }
    const preDigMovementActions = actions.length;
    const excavateClock = deps.now ?? Date.now;
    const excavateCorridorOpId = `excavate:${excavateClock()}:${startCell.x},${startCell.y},${startCell.z}`;
    const recordExcavateStance = (
      position: MinecraftBlockPosition,
      bidirectional: boolean
    ): void => {
      visitedExcavateCells.add(`${position.x},${position.y},${position.z}`);
      if (typeof deps.spatial?.recordCorridorTransition !== "function") return;
      try {
        deps.spatial.recordCorridorTransition({
          dim: context.scope.dimension,
          position,
          observedAt: excavateClock(),
          operationId: excavateCorridorOpId,
          bidirectional,
          maxGapMs: 30_000,
        });
      } catch {
        // Derived corridor index failures must never interrupt excavation.
      }
    };
    recordExcavateStance(startCell, false);

    const checkHarvestTierStop = async (
      entries: ReadonlyArray<{
        readonly position: MinecraftBlockPosition;
        readonly fact: MinecraftBlockReadFact;
      }>,
      snap: MinecraftObservationSnapshot
    ): Promise<MinecraftExcavateResult | null> => {
      if (entries.length === 0) return null;
      let effectiveToolName: string | null | undefined;
      if (activeTool !== undefined) {
        effectiveToolName = activeTool.item === "empty" ? null : activeTool.item;
      } else if (displacedTool !== undefined) {
        effectiveToolName = displacedTool.name;
      } else {
        const held = heldItemOf(snap);
        if (held.known) effectiveToolName = held.item?.name ?? null;
      }
      if (effectiveToolName === undefined) return null;
      for (const entry of entries) {
        const blockName = entry.fact.block;
        if (blockName === null) continue;
        const req = toolRequirementFor(blockName);
        const hardNoPickaxe =
          (req === null || req.toolClass === "none") &&
          requiresPickaxeToHarvest(blockName) &&
          (effectiveToolName === null ||
            !effectiveToolName.endsWith("_pickaxe"));
        const tierMismatch =
          req !== null &&
          req.toolClass === "pickaxe" &&
          (effectiveToolName === null ||
            !heldMatchesToolRequirement(effectiveToolName, req));
        if (hardNoPickaxe || tierMismatch) {
          await flushSpatial();
          const handLabel =
            effectiveToolName === null ? "empty hand" : effectiveToolName;
          const needLabel =
            req !== null && req.toolClass === "pickaxe" && req.minimumTier !== "none"
              ? `${req.minimumTier} pickaxe or higher`
              : "a pickaxe";
          return finish(
            cells.length > 0 ? "partial" : "blocked",
            "tool_required_for_harvest",
            `excavate stopped before breaking ${blockName} at (${entry.position.x},${entry.position.y},${entry.position.z}) with ${handLabel}: ${blockName} requires ${needLabel} for item drops (breaking without one still breaks the block slowly with no drop) — pass tool: { item } (omit inventorySlot unless pinning a specific slot) or equip the required pickaxe for drops, or call block.mine directly if you intentionally want to break ${blockName} without drops`,
            { startCell, planned: length, lastBlock: blockName },
            snap
          );
        }
      }
      return null;
    };

    const lookupBodyCell = (
      pos: MinecraftBlockPosition
    ): "solid" | "non_solid" | "not_loaded" => {
      const fact = deps.body.readBlocks([pos]).facts[0];
      if (fact === undefined || fact.status !== "observed") return "not_loaded";
      return isSupportBlock(fact) ? "solid" : "non_solid";
    };

    if (isShaftDown) {
      const isVisiblyTransparentUnderfoot = (block: string | null): boolean =>
        block !== null &&
        (block.endsWith("_leaves") ||
          block.endsWith("glass") ||
          block.endsWith("_glass_pane") ||
          block === "ice" ||
          block === "scaffolding");

      for (let step = 1; step <= length && stepsCleared < length; step += 1) {
        if (request.signal?.aborted) {
          await flushSpatial();
          return finish("cancelled", "aborted", "excavate was cancelled", {
            startCell, planned: length, lastBlock,
          }, deps.body.captureSnapshot());
        }
        if (!capabilityScopeCurrent(context)) {
          return finish("unknown", "scope_changed", "the environment changed during excavation", {
            startCell, planned: length, lastBlock,
          }, null);
        }
        let current =
          stepSnapshot ?? deps.body.captureSnapshot({ includeNotableBlocks: false });
        stepSnapshot = null;
        if (booleanValue(current, "self.on_ground") === false) {
          const settleDeadline = Date.now() + 450;
          while (Date.now() < settleDeadline && !request.signal?.aborted) {
            await sleepAbortable(50, request.signal);
            current = deps.body.captureSnapshot({ includeNotableBlocks: false });
            if (booleanValue(current, "self.on_ground") !== false) break;
          }
          if (request.signal?.aborted) {
            await flushSpatial();
            return finish("cancelled", "aborted", "excavate was cancelled", {
              startCell, planned: length, lastBlock,
            }, deps.body.captureSnapshot());
          }
        }
        const hostileHit = hostileWatch?.check(current) ?? null;
        if (hostileHit !== null) {
          await flushSpatial();
          const stopFeet = feetOf(current);
          const posText =
            stopFeet === null
              ? ""
              : `; position=(${stopFeet.x.toFixed(1)},${stopFeet.y.toFixed(1)},${stopFeet.z.toFixed(1)})`;
          return finish(
            cells.length > 0 ? "partial" : "blocked",
            "observed_hostile",
            `excavate stopped at step ${step}/${length}: observed approaching hostile ${hostileHit.summary} (within stopOnHostileDistance=${hostileWatch!.maxDistance}m; ${cells.length} block(s) mined${posText})`,
            { startCell, planned: length, lastBlock },
            current
          );
        }
        const feet = feetOf(current);
        if (feet === null) {
          await flushSpatial();
          return finish("unknown", "position_unreadable", "the body position became unreadable", {
            startCell, planned: length, lastBlock,
          }, current);
        }
        const curCellY = Math.floor(feet.y + 0.15);
        if (startCell.y - curCellY >= length) {
          stepsCleared = length;
          break;
        }
        const blockStopStatus: MinecraftCapabilityStatus =
          cells.length > 0 ? "partial" : "blocked";
        if (booleanValue(current, "self.on_ground") === false) {
          await flushSpatial();
          return finish(
            blockStopStatus,
            "support_missing",
            `excavate shaft_down stopped at step ${step}/${length}: body is not grounded at (${feet.x.toFixed(1)},${feet.y.toFixed(1)},${feet.z.toFixed(1)})`,
            { startCell, planned: length, lastBlock },
            current
          );
        }
        const colX = Math.floor(feet.x);
        const colZ = Math.floor(feet.z);
        const targetPos: MinecraftBlockPosition = { x: colX, y: curCellY - 1, z: colZ };
        const eye: MinecraftCapabilityVec3 = { x: feet.x, y: feet.y + EYE_HEIGHT, z: feet.z };
        const targetFact = deps.body.readBlocks([targetPos]).facts[0];
        if (targetFact === undefined || targetFact.status !== "observed") {
          await flushSpatial();
          return finish(
            blockStopStatus,
            "cell_not_observed",
            `cell (${targetPos.x},${targetPos.y},${targetPos.z}) beneath feet is not currently loaded`,
            { startCell, planned: length, lastBlock },
            current
          );
        }
        lastBlock = targetFact.block;
        if (targetFact.block !== null && LIQUID_BLOCKS.has(targetFact.block)) {
          await flushSpatial();
          return finish(
            blockStopStatus,
            "liquid_in_cell",
            `cell (${targetPos.x},${targetPos.y},${targetPos.z}) beneath feet is ${targetFact.block}; shaft_down stops`,
            { startCell, planned: length, lastBlock: targetFact.block },
            current
          );
        }
        if (targetFact.block !== null && GRAVITY_BLOCKS.has(targetFact.block)) {
          await flushSpatial();
          return finish(
            blockStopStatus,
            "gravity_block",
            `cell (${targetPos.x},${targetPos.y},${targetPos.z}) beneath feet is ${targetFact.block}; no collapse risk is taken (use block.mine on individual ${targetFact.block} cells if you intentionally want to clear them)`,
            { startCell, planned: length, lastBlock: targetFact.block },
            current
          );
        }
        if (targetFact.block !== null && matchesStopBlock(targetFact.block)) {
          const key = `${targetPos.x},${targetPos.y},${targetPos.z}`;
          if (!exposedByKey.has(key) && exposedByKey.size < 16) {
            exposedByKey.set(key, Object.freeze({ block: targetFact.block, position: targetPos }));
          }
          await flushSpatial();
          const label = formatExposedBlock({ block: targetFact.block, position: targetPos }, feet);
          return finish(
            cells.length > 0 ? "partial" : "completed",
            "observed_stop_block",
            `excavate shaft_down stopped at step ${step}/${length}: standing on requested stop block ${label} (${cells.length} block(s) mined; position=(${feet.x.toFixed(1)},${feet.y.toFixed(1)},${feet.z.toFixed(1)}))`,
            { startCell, planned: length, lastBlock: targetFact.block },
            current
          );
        }
        if (targetFact.block !== null && BODY_PASSABLE.has(targetFact.block)) {
          await flushSpatial();
          return finish(
            blockStopStatus,
            "support_missing",
            `cell (${targetPos.x},${targetPos.y},${targetPos.z}) beneath feet is already passable (${targetFact.block}); shaft_down stops`,
            { startCell, planned: length, lastBlock: targetFact.block },
            current
          );
        }
        // Zero-x-ray safety check: ONLY when the block underfoot is physically
        // transparent (e.g. tree canopy *_leaves or glass) can the player see
        // open air or lava directly below it before mining.
        if (isVisiblyTransparentUnderfoot(targetFact.block)) {
          const belowProbe: MinecraftBlockPosition[] = [
            { x: colX, y: targetPos.y - 1, z: colZ },
            { x: colX, y: targetPos.y - 2, z: colZ },
            { x: colX, y: targetPos.y - 3, z: colZ },
          ];
          const belowFacts = deps.body.readBlocks(belowProbe).facts;
          let contiguousAir = 0;
          for (let i = 0; i < belowFacts.length; i += 1) {
            const bf = belowFacts[i]!;
            const bp = belowProbe[i]!;
            if (bf.status !== "observed" || bf.block === null) break;
            if (LAVA_BLOCKS.has(bf.block)) {
              await flushSpatial();
              return finish(
                blockStopStatus,
                "exposed_fluid",
                `excavate shaft_down stopped before mining transparent ${targetFact.block} at (${targetPos.x},${targetPos.y},${targetPos.z}): visible ${bf.block} directly below at (${bp.x},${bp.y},${bp.z})`,
                { startCell, planned: length, lastBlock: bf.block },
                current
              );
            }
            if (BODY_PASSABLE.has(bf.block) && !LIQUID_BLOCKS.has(bf.block)) {
              contiguousAir += 1;
            } else {
              break;
            }
          }
          if (contiguousAir >= 3) {
            await flushSpatial();
            return finish(
              blockStopStatus,
              "unsafe_drop_below",
              `excavate shaft_down stopped before mining transparent ${targetFact.block} at (${targetPos.x},${targetPos.y},${targetPos.z}): >=4-block open drop visible directly below (move sideways onto trunk/lower branch or use water/climbables)`,
              { startCell, planned: length, lastBlock: targetFact.block },
              current
            );
          }
        }
        const tierStop = await checkHarvestTierStop([{ position: targetPos, fact: targetFact }], current);
        if (tierStop !== null) return tierStop;
        if (cells.length >= maxActions) {
          await flushSpatial();
          return finish(
            "partial",
            "action_budget",
            `excavate stopped at its action budget after ${stepsCleared}/${length} shaft_down step(s) (${cells.length} block(s) mined)`,
            { startCell, planned: length, lastBlock },
            deps.body.captureSnapshot()
          );
        }
        if (
          distance(eye, {
            x: targetPos.x + 0.5,
            y: targetPos.y + 0.5,
            z: targetPos.z + 0.5,
          }) > EDIT_REACH
        ) {
          await flushSpatial();
          return finish(
            blockStopStatus,
            "out_of_reach",
            `excavate shaft_down stopped: cell (${targetPos.x},${targetPos.y},${targetPos.z}) is outside reach`,
            { startCell, planned: length, lastBlock },
            current
          );
        }
        const blockedBeforeDig = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
        if (blockedBeforeDig !== null) {
          await flushSpatial();
          return finish(blockedBeforeDig.status, blockedBeforeDig.stopReason, "excavate stopped before the dig dispatch", {
            startCell, planned: length, lastBlock,
          }, deps.body.captureSnapshot());
        }
        if (unpinnedToolItem === null && mainInventoryToolMoved && activeTool !== undefined) {
          const heldCheck = heldItemOf(deps.body.captureSnapshot());
          const expectedItem = activeTool.item === "empty" ? null : activeTool.item;
          if (heldCheck.known && (heldCheck.item?.name ?? null) !== expectedItem) {
            await flushSpatial();
            return finish(
              "partial",
              "tool_no_longer_held",
              expectedItem === null
                ? `excavate stopped at step ${step}: the main hand is no longer empty`
                : `excavate stopped at step ${step}: delegated tool ${expectedItem} is no longer in the main hand`,
              { startCell, planned: length, lastBlock },
              deps.body.captureSnapshot()
            );
          }
        }
        let digTool = activeTool;
        if (unpinnedToolItem !== null) {
          const plainCandidates = resolvePlainDurableToolSlots(current, unpinnedToolItem);
          if (plainCandidates !== null && plainCandidates.length > 0) {
            const picked = plainCandidates[0]!;
            if (
              lastUnpinnedToolCount !== null &&
              plainCandidates.length < lastUnpinnedToolCount
            ) {
              toolRolloverNotes.push(
                `rolled over depleted ${unpinnedToolItem} -> s${picked.slot} (${picked.remainingDurability}/${picked.maxDurability})`
              );
            }
            lastUnpinnedToolCount = plainCandidates.length;
            digTool = { item: unpinnedToolItem, inventorySlot: picked.slot };
          }
        }
        const receipt = await deps.body.actions.mineCell({
          position: targetPos,
          ...(targetFact.block === null ? {} : { expectedBlock: targetFact.block }),
          ...(digTool === undefined ? {} : { tool: digTool }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(receipt));
        const mapped = mapActionReceiptStatus(receipt);
        if (mapped.status !== "completed") {
          await flushSpatial();
          const detail = receipt.summary ? ` (${receipt.summary})` : "";
          return finish(mapped.status, mapped.stopReason, `excavate shaft_down stopped at step ${step}: ${mapped.stopReason}${detail}`, {
            startCell, planned: length, lastBlock,
          }, receipt.status === "unknown" ? null : deps.body.captureSnapshot());
        }
        if (targetFact.block !== null) {
          const harvest = receipt.observedEffects?.find(({ kind }) => kind === "block.harvest")?.observed;
          const harvestRec = isRecord(harvest) ? harvest : null;
          const usedTool =
            typeof harvestRec?.heldItem === "string"
              ? harvestRec.heldItem
              : digTool?.item ?? heldItemOf(current).item?.name ?? null;
          if (usedTool !== null && harvestRec?.canHarvest !== false) {
            const wear =
              finiteNumber(harvestRec?.durabilitySpent) ??
              vanillaBlockMineDurabilityCost(usedTool, targetFact.block);
            const overkill = wear > 0 ? highTierPickaxeOverkillForBlock(usedTool, targetFact.block) : null;
            if (overkill !== null) {
              overTierWearCount += wear;
              overTierBlocksCount += 1;
              overTierToolName = usedTool;
              overTierHeldTier = overkill.heldTier;
              if (overkill.minimumTier === "stone" || overTierMinTier === null) {
                overTierMinTier = overkill.minimumTier;
              }
            }
          }
        }
        if (
          unpinnedToolItem === null &&
          !mainInventoryToolMoved &&
          digTool?.inventorySlot !== undefined &&
          (digTool.inventorySlot < 36 || digTool.inventorySlot > 44) &&
          activeTool !== undefined
        ) {
          if (activeTool.inventorySlot !== undefined) {
            const handAfterMove = observedBatchHand(
              deps.body.captureSnapshot({ includeNotableBlocks: false })
            );
            activeTool =
              handAfterMove !== undefined &&
              handAfterMove !== null &&
              handAfterMove.stack.name === activeTool.item &&
              handAfterMove.hotbarSlot !== undefined
                ? { item: activeTool.item, inventorySlot: handAfterMove.hotbarSlot }
                : { item: activeTool.item };
          }
          mainInventoryToolMoved = true;
        }
        if (activeTool?.item === "empty" && activeTool.inventorySlot !== undefined) {
          activeTool = { item: "empty" };
        }
        cells.push(targetPos);
        if (deps.spatial !== undefined) {
          spatialCells.push(targetPos);
        }

        // Wait briefly for gravity to drop and settle the body into the mined cell.
        let afterMine = deps.body.captureSnapshot({ includeNotableBlocks: false });
        let landed = feetOf(afterMine);
        const settleDrop = async (timeoutMs: number): Promise<void> => {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline && !request.signal?.aborted) {
            if (
              landed !== null &&
              landed.y <= feet.y - 0.5 &&
              booleanValue(afterMine, "self.on_ground") !== false
            ) {
              break;
            }
            await sleepAbortable(50, request.signal);
            afterMine = deps.body.captureSnapshot({ includeNotableBlocks: false });
            landed = feetOf(afterMine);
          }
        };
        await settleDrop(500);
        if (request.signal?.aborted) {
          await flushSpatial();
          return finish("cancelled", "aborted", "excavate was cancelled while settling into vertical shaft", {
            startCell, planned: length, lastBlock,
          }, deps.body.captureSnapshot());
        }
        // If slightly snagged on a rim edge after mining directly below, center once.
        if (
          landed !== null &&
          landed.y > feet.y - 0.5 &&
          booleanValue(afterMine, "self.on_ground") !== false &&
          typeof deps.body.actions.walkWaypoints === "function" &&
          Math.hypot(colX + 0.5 - landed.x, colZ + 0.5 - landed.z) > 0.08
        ) {
          const blockedRecenter = dispatchBlocker(context, request.signal, undefined, true);
          if (blockedRecenter !== null) {
            await flushSpatial();
            return finish(blockedRecenter.status, blockedRecenter.stopReason, "excavate stopped before centering over vertical shaft", {
              startCell, planned: length, lastBlock,
            }, afterMine);
          }
          const recenter = await deps.body.actions.walkWaypoints({
            waypoints: [{ x: colX + 0.5, y: landed.y, z: colZ + 0.5 }],
            maxDurationMs: 1_000,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          });
          actions.push(actionRef(recenter));
          const mappedRecenter = mapActionReceiptStatus(recenter);
          if (mappedRecenter.status === "cancelled" || mappedRecenter.status === "unknown") {
            await flushSpatial();
            return finish(mappedRecenter.status, mappedRecenter.stopReason, `excavate stopped while centering over vertical shaft: ${recenter.summary}`, {
              startCell, planned: length, lastBlock,
            }, mappedRecenter.status === "cancelled" ? deps.body.captureSnapshot() : null);
          }
          afterMine = deps.body.captureSnapshot({ includeNotableBlocks: false });
          landed = feetOf(afterMine);
          await settleDrop(350);
        }
        if (landed === null) {
          await flushSpatial();
          return finish("unknown", "position_unreadable", "the body position became unreadable after vertical dig", {
            startCell, planned: length, lastBlock,
          }, afterMine);
        }
        const newCellY = Math.floor(landed.y + 0.15);
        const droppedLayers = curCellY - newCellY;
        const newFloorPos: MinecraftBlockPosition = { x: colX, y: newCellY - 1, z: colZ };
        const adjPositions: MinecraftBlockPosition[] = [
          { x: targetPos.x - 1, y: targetPos.y, z: targetPos.z },
          { x: targetPos.x + 1, y: targetPos.y, z: targetPos.z },
          { x: targetPos.x, y: targetPos.y, z: targetPos.z - 1 },
          { x: targetPos.x, y: targetPos.y, z: targetPos.z + 1 },
          newFloorPos,
        ];
        if (deps.spatial !== undefined) {
          spatialCells.push(...adjPositions, { x: colX, y: newCellY, z: colZ });
        }
        const adjFacts = deps.body.readBlocks(adjPositions).facts;
        let exposedFluid: { readonly fluid: string; readonly fluidPosition: MinecraftBlockPosition } | null = null;
        let matchedStopBlock: { readonly block: string; readonly position: MinecraftBlockPosition } | null = null;
        for (let i = 0; i < adjFacts.length; i += 1) {
          const fact = adjFacts[i]!;
          const pos = adjPositions[i]!;
          if (fact.status !== "observed" || fact.block === null) continue;
          const key = `${pos.x},${pos.y},${pos.z}`;
          if (
            LIQUID_BLOCKS.has(fact.block) &&
            (exposedFluid === null || (fact.block === "lava" && exposedFluid.fluid !== "lava"))
          ) {
            exposedFluid = { fluid: fact.block, fluidPosition: pos };
          }
          const isStopMatch = matchesStopBlock(fact.block);
          if (isStopMatch || isNotableExposedBlock(fact.block)) {
            if (!exposedByKey.has(key) && exposedByKey.size < 16) {
              exposedByKey.set(key, Object.freeze({ block: fact.block, position: pos }));
            }
            if (isStopMatch && matchedStopBlock === null) {
              matchedStopBlock = { block: fact.block, position: pos };
            }
          }
        }
        if (droppedLayers > 0 && booleanValue(afterMine, "self.on_ground") !== false) {
          stepsCleared = Math.min(length, Math.max(stepsCleared + 1, startCell.y - newCellY));
          stepsAdvanced += 1;
          recordExcavateStance({ x: Math.floor(landed.x), y: newCellY, z: Math.floor(landed.z) }, false);
        }
        if (exposedFluid !== null) {
          await flushSpatial();
          const stopSnap = deps.body.captureSnapshot();
          const stopFeet = feetOf(stopSnap);
          const posText =
            stopFeet === null
              ? ""
              : `; position=(${stopFeet.x.toFixed(1)},${stopFeet.y.toFixed(1)},${stopFeet.z.toFixed(1)})`;
          const fp = exposedFluid.fluidPosition;
          const sealHint = formatFluidSealHint(
            targetPos,
            fp,
            exposedFluid.fluid,
            stopFeet,
            stopFeet === null ? null : { x: stopFeet.x, y: stopFeet.y + EYE_HEIGHT, z: stopFeet.z },
            lookupBodyCell
          );
          return finish(
            "partial",
            "exposed_fluid",
            `excavate shaft_down stopped at step ${stepsCleared}/${length}: mining (${targetPos.x},${targetPos.y},${targetPos.z}) exposed ${exposedFluid.fluid} at (${fp.x},${fp.y},${fp.z}) (${cells.length} block(s) mined${posText}; ${sealHint})`,
            { startCell, planned: length, lastBlock: exposedFluid.fluid },
            stopSnap
          );
        }
        if (droppedLayers <= 0 || booleanValue(afterMine, "self.on_ground") === false) {
          await flushSpatial();
          return finish(
            "partial",
            "advance_off_target",
            `excavate shaft_down mined (${targetPos.x},${targetPos.y},${targetPos.z}) but body did not settle downward (observed (${landed.x.toFixed(1)},${landed.y.toFixed(1)},${landed.z.toFixed(1)}), onGround=${String(booleanValue(afterMine, "self.on_ground"))})`,
            { startCell, planned: length, lastBlock },
            afterMine
          );
        }
        if (droppedLayers > 3) {
          await flushSpatial();
          return finish(
            "partial",
            "unsafe_drop_below",
            `excavate shaft_down stopped after unexpected ${droppedLayers}-block drop into (${Math.floor(landed.x)},${newCellY},${Math.floor(landed.z)}) (${cells.length} block(s) mined)`,
            { startCell, planned: length, lastBlock },
            afterMine
          );
        }
        if (spatialCells.length >= 32) {
          await flushSpatial();
        }
        if (matchedStopBlock !== null) {
          await flushSpatial();
          const stopSnap = deps.body.captureSnapshot();
          const stopFeet = feetOf(stopSnap);
          const label = formatExposedBlock(matchedStopBlock, stopFeet);
          const posText =
            stopFeet === null
              ? ""
              : `; position=(${stopFeet.x.toFixed(1)},${stopFeet.y.toFixed(1)},${stopFeet.z.toFixed(1)})`;
          return finish(
            stepsCleared < length ? "partial" : "completed",
            "observed_stop_block",
            `excavate shaft_down stopped at step ${stepsCleared}/${length}: observed requested stop block ${label} (${cells.length} block(s) mined${posText})`,
            { startCell, planned: length, lastBlock: matchedStopBlock.block },
            stopSnap
          );
        }
        stepSnapshot = afterMine;
      }

      await flushSpatial();
      const last = deps.body.captureSnapshot();
      const endFeet = feetOf(last);
      const endLabel =
        endFeet === null
          ? ""
          : `; position=(${endFeet.x.toFixed(1)},${endFeet.y.toFixed(1)},${endFeet.z.toFixed(1)})`;
      const endCellY = endFeet === null ? startCell.y - stepsCleared : Math.floor(endFeet.y + 0.15);
      const done = stepsCleared >= length;
      return finish(
        done ? "completed" : "partial",
        done ? null : "action_budget",
        done
          ? `excavate completed ${stepsCleared}/${length} shaft_down step(s), descending vertically (y ${startCell.y} -> ${endCellY}) (${cells.length} block(s) mined${endLabel})`
          : `excavate stopped at its action budget after ${stepsCleared}/${length} shaft_down step(s) (y ${startCell.y} -> ${endCellY}) (${cells.length} block(s) mined${endLabel})`,
        { startCell, planned: length, lastBlock },
        last
      );
    }

    for (let step = 1; step <= length; step += 1) {
      if (request.signal?.aborted) {
        await flushSpatial();
        return finish("cancelled", "aborted", "excavate was cancelled", {
          startCell, planned: length, lastBlock,
        }, deps.body.captureSnapshot());
      }
      if (!capabilityScopeCurrent(context)) {
        return finish("unknown", "scope_changed", "the environment changed during excavation", {
          startCell, planned: length, lastBlock,
        }, null);
      }
      const yDelta =
        isStairsDown
          ? -step
          : request.mode === "stairs_up"
            ? step
            : 0;
      const cell: MinecraftBlockPosition = {
        x: Math.floor(startCell.x + unit.x * step),
        y: startCell.y + yDelta,
        z: Math.floor(startCell.z + unit.z * step),
      };
      // Both stair profiles need three clear landing cells. The first ascent
      // also needs jump headroom above the initial stance.
      const prevCell: MinecraftBlockPosition = {
        x: Math.floor(startCell.x + unit.x * (step - 1)),
        y:
          startCell.y +
          (isStairsDown
            ? -(step - 1)
            : request.mode === "stairs_up"
              ? step - 1
              : 0),
        z: Math.floor(startCell.z + unit.z * (step - 1)),
      };
      const columnCells: readonly MinecraftBlockPosition[] =
        request.mode === "stairs_up"
          ? [
              ...(step === 1 ? [{ ...prevCell, y: prevCell.y + 2 }] : []),
              { ...cell, y: cell.y + 1 }, cell, { ...cell, y: cell.y + 2 },
            ]
          : (isStairsDown ? [2, 1, 0] : [1, 0]).map((dy) => ({ ...cell, y: cell.y + dy }));
      const ceiling = { ...cell, y: cell.y + perStepCells };
      const support: MinecraftBlockPosition = {
        x: cell.x,
        y: cell.y - 1,
        z: cell.z,
      };
      const current =
        stepSnapshot ?? deps.body.captureSnapshot({ includeNotableBlocks: false });
      stepSnapshot = null;
      const hostileHit = hostileWatch?.check(current) ?? null;
      if (hostileHit !== null) {
        await flushSpatial();
        const stopFeet = feetOf(current);
        const posText =
          stopFeet === null
            ? ""
            : `; position=(${stopFeet.x.toFixed(1)},${stopFeet.y.toFixed(1)},${stopFeet.z.toFixed(1)})`;
        return finish(
          cells.length + floorBlocksPlaced > 0 ? "partial" : "blocked",
          "observed_hostile",
          `excavate stopped at step ${step}/${length}: observed approaching hostile ${hostileHit.summary} (within stopOnHostileDistance=${hostileWatch!.maxDistance}m; ${cells.length} block(s) mined${posText})`,
          { startCell, planned: length, lastBlock },
          current
        );
      }
      const feet = feetOf(current);
      if (feet === null) {
        await flushSpatial();
        return finish("unknown", "position_unreadable", "the body position became unreadable", {
          startCell, planned: length, lastBlock,
        }, current);
      }
      const eye: MinecraftCapabilityVec3 = { x: feet.x, y: feet.y + EYE_HEIGHT, z: feet.z };
      const facts = deps.body.readBlocks([...columnCells, ceiling, support]).facts;
      const columnFacts = facts.slice(0, columnCells.length);
      const ceilingFact = facts[columnCells.length]!;
      let supportFact = facts[columnCells.length + 1]!;
      const blockStopStatus: MinecraftCapabilityStatus =
        cells.length + floorBlocksPlaced > 0 ? "partial" : "blocked";

      if (columnFacts.some((fact) => fact.status !== "observed")) {
        diagnostics.push(
          `cell evidence: column=${columnFacts.map((fact) => fact.status).join(",")}`
        );
        await flushSpatial();
        return finish(blockStopStatus, "cell_not_observed", "the next cell or its headroom is not currently loaded", {
          startCell, planned: length, lastBlock,
        }, current);
      }
      const footFact = columnFacts[request.mode === "stairs_up" ? columnFacts.length - 2 : columnFacts.length - 1]!;
      lastBlock = footFact.block;
      // When excavating stairs_down, columnCells[2] (cell.y) and support (cell.y - 1)
      // lie beneath columnCells[1] (cell.y + 1) and behind the player's standing floor.
      // When columnCells[1] is opaque solid rock, do not X-ray buried cells before digging;
      // re-read and check them right after mining columnCells[1] physically uncovers them.
      const lowerCellConcealed = isStairsDown && !isPassableBlock(columnFacts[1]!);
      const preDigColumnCount = lowerCellConcealed
        ? columnCells.length - 1
        : columnCells.length;

      for (let i = 0; i < preDigColumnCount; i += 1) {
        const fact = columnFacts[i]!;
        const pos = columnCells[i]!;
        if (fact.block !== null && LIQUID_BLOCKS.has(fact.block)) {
          await flushSpatial();
          const sealCheck = evaluateCellSealability(pos, feet, eye, lookupBodyCell);
          const canPlug =
            (fact.block === "water" || fact.block === "lava") &&
            (sealCheck.placeable || sealCheck.reason === "unknown");
          const swimOpt =
            fact.block === "water" ? " or traverse water with move.swim" : "";
          const actionHint = canPlug
            ? `plug (${pos.x},${pos.y},${pos.z}) with block.place${swimOpt}, or change excavation direction`
            : `${fact.block === "water" ? "traverse water with move.swim or " : ""}change excavation direction`;
          return finish(
            blockStopStatus,
            "liquid_in_cell",
            `cell (${pos.x},${pos.y},${pos.z}) is ${fact.block}; excavation stops (${actionHint})`,
            {
              startCell,
              planned: length,
              lastBlock: fact.block,
            },
            current
          );
        }
        if (fact.block !== null && GRAVITY_BLOCKS.has(fact.block)) {
          await flushSpatial();
          return finish(
            blockStopStatus,
            "gravity_block",
            `cell (${pos.x},${pos.y},${pos.z}) is ${fact.block}; no collapse risk is taken (use block.mine on individual ${fact.block} cells if you intentionally want to clear them)`,
            {
              startCell,
              planned: length,
              lastBlock: fact.block,
            },
            current
          );
        }
      }
      if (ceilingFact.status !== "observed") {
        await flushSpatial();
        return finish(
          blockStopStatus,
          "headroom_not_observed",
          "the ceiling above the excavation is not currently loaded",
          { startCell, planned: length, lastBlock },
          current
        );
      }
      if (
        ceilingFact.block !== null &&
        (LIQUID_BLOCKS.has(ceilingFact.block) || GRAVITY_BLOCKS.has(ceilingFact.block))
      ) {
        await flushSpatial();
        return finish(
          blockStopStatus,
          "headroom_blocked",
          `ceiling cell (${ceiling.x},${ceiling.y},${ceiling.z}) is ${ceilingFact.block}; no collapse or fluid risk is taken`,
          { startCell, planned: length, lastBlock: ceilingFact.block },
          current
        );
      }
      if (request.mode === "stairs_up" && !isPassableBlock(columnFacts[columnFacts.length - 1]!)) {
        const top = columnCells[columnCells.length - 1]!;
        const sides = deps.body.readBlocks([
          { ...top, x: top.x - 1 }, { ...top, x: top.x + 1 },
          { ...top, z: top.z - 1 }, { ...top, z: top.z + 1 },
        ]).facts;
        if (sides.some((fact) => fact.status !== "observed" || (fact.block !== null && LIQUID_BLOCKS.has(fact.block)))) {
          await flushSpatial();
          return finish(blockStopStatus, "headroom_blocked",
            `the sides of stair headroom (${top.x},${top.y},${top.z}) are unreadable or contain fluid`,
            { startCell, planned: length, lastBlock }, current);
        }
      }
      let needsFloorPlacement = false;
      const hazardFloorState: { fact: MinecraftBlockReadFact | null } = { fact: null };
      let isOpenCavernStep = false;
      const evaluateStepSupport = async (
        supFact: MinecraftBlockReadFact,
        targetFact: MinecraftBlockReadFact,
        stopStatus: MinecraftCapabilityStatus,
        snap: MinecraftObservationSnapshot | null
      ): Promise<MinecraftExcavateResult | null> => {
        if (supFact.status !== "observed") {
          await flushSpatial();
          return finish(stopStatus, "support_not_observed", "the cell below the target is not currently loaded", {
            startCell, planned: length, lastBlock,
          }, snap);
        }
        if (
          supFact.block !== null &&
          REPLACEABLE_HAZARD_FLOOR_BLOCKS.has(stripBlockNamespace(supFact.block)) &&
          !matchesStopBlock(supFact.block)
        ) {
          if (activeFloorBlock === undefined) {
            await flushSpatial();
            return finish(
              stopStatus,
              "support_hazard",
              `the ${request.mode} target (${cell.x},${cell.y},${cell.z}) has hazardous floor ${supFact.block} at (${support.x},${support.y},${support.z}) (pass floorBlock: { item } to authorize replacing ${supFact.block} floor or change excavation direction)`,
              { startCell, planned: length, lastBlock: supFact.block },
              snap
            );
          }
          if (floorBlockExhausted) {
            await flushSpatial();
            return finish(
              cells.length + floorBlocksPlaced > 0 ? "partial" : stopStatus,
              "inventory_slot_empty",
              `excavate stopped at step ${step}: pinned ${activeFloorBlock.item} floor stack was exhausted before replacing ${supFact.block} floor`,
              { startCell, planned: length, lastBlock: supFact.block },
              snap
            );
          }
          if (cells.length + floorBlocksPlaced + 2 > maxActions) {
            await flushSpatial();
            return finish(
              "partial",
              "action_budget",
              `excavate stopped at its action budget before replacing ${supFact.block} floor support`,
              { startCell, planned: length, lastBlock: supFact.block },
              snap
            );
          }
          if (
            distance(eye, {
              x: support.x + 0.5,
              y: support.y + 0.5,
              z: support.z + 0.5,
            }) > EDIT_REACH
          ) {
            await flushSpatial();
            return finish(
              stopStatus,
              "out_of_reach",
              `hazardous floor cell (${support.x},${support.y},${support.z}) is outside reach`,
              { startCell, planned: length, lastBlock: supFact.block },
              snap
            );
          }
          // Exclude support.y + 1 (`cell`), which is cleared before floor placement.
          const hasAdjacentSolidFace = deps.body
            .readBlocks([
              { x: support.x + 1, y: support.y, z: support.z },
              { x: support.x - 1, y: support.y, z: support.z },
              { x: support.x, y: support.y - 1, z: support.z },
              { x: support.x, y: support.y, z: support.z + 1 },
              { x: support.x, y: support.y, z: support.z - 1 },
            ])
            .facts.some((neighbor) => isSupportBlock(neighbor));
          if (!hasAdjacentSolidFace) {
            await flushSpatial();
            return finish(
              stopStatus,
              "support_hazard",
              `hazardous floor ${supFact.block} at (${support.x},${support.y},${support.z}) has no observed adjacent solid face to attach replacement ${activeFloorBlock.item}`,
              { startCell, planned: length, lastBlock: supFact.block },
              snap
            );
          }
          const checkSnap = snap ?? deps.body.captureSnapshot({ includeNotableBlocks: false });
          const floorInv = inventoryCounts(checkSnap);
          if (floorInv !== null && (floorInv.get(activeFloorBlock.item) ?? 0) <= 0) {
            await flushSpatial();
            return finish(
              cells.length + floorBlocksPlaced > 0 ? "partial" : stopStatus,
              "inventory_slot_empty",
              `excavate stopped at step ${step}: no ${activeFloorBlock.item} available to replace ${supFact.block} floor at (${support.x},${support.y},${support.z})`,
              { startCell, planned: length, lastBlock: supFact.block },
              checkSnap
            );
          }
          const floorTierStop = await checkHarvestTierStop(
            [{ position: support, fact: supFact }],
            checkSnap
          );
          if (floorTierStop !== null) return floorTierStop;
          const blockedBeforeFloorReplace = dispatchBlocker(
            context,
            request.signal,
            undefined,
            actions.length > 0
          );
          if (blockedBeforeFloorReplace !== null) {
            await flushSpatial();
            return finish(
              blockedBeforeFloorReplace.status,
              blockedBeforeFloorReplace.stopReason,
              "excavate stopped before replacing hazardous floor support",
              { startCell, planned: length, lastBlock: supFact.block },
              snap
            );
          }
          hazardFloorState.fact = supFact;
          needsFloorPlacement = true;
          return null;
        }
        if (!isSupportBlock(supFact)) {
          const replaceableFloor =
            supFact.block !== null &&
            !LAVA_BLOCKS.has(supFact.block) &&
            BODY_PASSABLE.has(supFact.block);
          const canPlaceFloor = activeFloorBlock !== undefined && replaceableFloor;
          const openTunnelColumn = request.mode === "tunnel" &&
            isPassableBlock(ceilingFact) && columnFacts.every(isPassableBlock);
          let suspendedWalkwayStep = false;
          if (
            request.mode === "tunnel" &&
            !openTunnelColumn &&
            AIR_BLOCKS.has(supFact.block ?? "") &&
            isSupportBlock(targetFact) &&
            columnFacts.length >= 2 &&
            isPassableBlock(columnFacts[0]!) &&
            isPassableBlock(ceilingFact)
          ) {
            const nextX = Math.floor(startCell.x + unit.x * (step + 1));
            const nextZ = Math.floor(startCell.z + unit.z * (step + 1));
            const [nextFoot, nextHead, nextCeiling] = deps.body.readBlocks([
              { x: nextX, y: cell.y, z: nextZ },
              { x: nextX, y: cell.y + 1, z: nextZ },
              { x: nextX, y: cell.y + 2, z: nextZ },
            ]).facts;
            suspendedWalkwayStep =
              nextFoot !== undefined && nextFoot.status === "observed" && isSupportBlock(nextFoot) &&
              nextHead !== undefined && nextHead.status === "observed" && isPassableBlock(nextHead) &&
              nextCeiling !== undefined && nextCeiling.status === "observed" && isPassableBlock(nextCeiling);
          }
          let dropNote = "";
          if (
            AIR_BLOCKS.has(supFact.block ?? "") &&
            (openTunnelColumn || suspendedWalkwayStep || (!canPlaceFloor && AIR_BLOCKS.has(targetFact.block ?? "")))
          ) {
            const probe = Array.from({ length: 16 }, (_, index) => ({
              ...support, y: support.y - index - 1,
            }));
            // Only the contiguous air prefix and its first boundary are evidence.
            const boundary = deps.body.readBlocks(probe).facts.find(
              (fact) => fact.status !== "observed" || !AIR_BLOCKS.has(fact.block ?? "")
            );
            const openOrWalkway = openTunnelColumn || suspendedWalkwayStep;
            if (boundary === undefined) {
              dropNote = "; open space below: drop>16 (deep cavity)";
              isOpenCavernStep = openOrWalkway;
            } else {
              const drop = support.y - boundary.position.y;
              if (boundary.status === "observed" && boundary.block !== null) {
                dropNote = `; open space below: drop=${drop} to ${boundary.block} at (${support.x},${boundary.position.y},${support.z})`;
                isOpenCavernStep = openOrWalkway && drop >= MIN_TUNNEL_OPEN_CAVERN_DROP;
              } else if (openOrWalkway && drop - 1 >= MIN_TUNNEL_OPEN_CAVERN_DROP) {
                dropNote = `; open space below: drop>=${drop} (floor unobserved)`;
                isOpenCavernStep = true;
              }
            }
          }
          if (!canPlaceFloor) {
            await flushSpatial();
            const sx = unit.x > 0.1 ? 1 : unit.x < -0.1 ? -1 : 0;
            const sz = unit.z > 0.1 ? 1 : unit.z < -0.1 ? -1 : 0;
            const horizontalPassageAhead =
              request.mode === "stairs_up" &&
              AIR_BLOCKS.has(supFact.block ?? "") &&
              request.floorBlock === undefined &&
              replaceableFloor &&
              isExistingHorizontalPassageAhead(support, sx, sz);
            const hint = suspendedWalkwayStep && isOpenCavernStep
              ? ` (existing elevated walkway/bridge surface at (${cell.x},${cell.y},${cell.z}) with open headroom at y=${cell.y + 1}..${cell.y + 2} over open space; tunnel mode does not dismantle suspended walkways)`
              : isOpenCavernStep
                ? ` (tunnel exited into open space, where floorBlock patches up to ${MAX_TUNNEL_OPEN_CAVERN_BRIDGE_STEPS} consecutive open-air steps)`
                : horizontalPassageAhead
                  ? ` (ahead is an existing open horizontal passage at y=${support.y}; placing floor support at (${support.x},${support.y},${support.z}) would seal that passage)`
                  : request.floorBlock === undefined && replaceableFloor
                    ? ` (place a solid block at (${support.x},${support.y},${support.z}) with block.place or pass floorBlock: { item } to authorize placing floor support)`
                    : "";
            return finish(
              stopStatus,
              "support_missing",
              `the ${request.mode} target (${cell.x},${cell.y},${cell.z}) has no observed solid support at (${support.x},${support.y},${support.z}) (observed: ${supFact.block ?? "unknown"})${hint}${dropNote}`,
              {
                startCell, planned: length, lastBlock,
              },
              snap
            );
          }
          if (suspendedWalkwayStep && isOpenCavernStep) {
            await flushSpatial();
            return finish(
              stopStatus,
              "open_cavern_ahead",
              `excavate stopped at step ${step}/${length}: existing elevated walkway/bridge surface ahead at (${cell.x},${cell.y},${cell.z}) with open headroom at y=${cell.y + 1}..${cell.y + 2} over open space (${cells.length} block(s) mined, ${floorBlocksPlaced} floor block(s) placed; position=(${feet.x.toFixed(1)},${feet.y.toFixed(1)},${feet.z.toFixed(1)}))${dropNote}` +
                ` (tunnel mode does not dismantle/rebuild suspended walkways over open space; use block.mine/block.place explicitly to edit the bridge or move.* to traverse on top)`,
              { startCell, planned: length, lastBlock },
              snap
            );
          }
          if (isOpenCavernStep && consecutiveOpenCavernBridgeSteps >= MAX_TUNNEL_OPEN_CAVERN_BRIDGE_STEPS) {
            await flushSpatial();
            return finish(
              "partial",
              "open_cavern_ahead",
              `excavate stopped at step ${step}/${length}: open cavern ahead at (${cell.x},${cell.y},${cell.z}) (${cells.length} block(s) mined, ${floorBlocksPlaced} floor block(s) placed; position=(${feet.x.toFixed(1)},${feet.y.toFixed(1)},${feet.z.toFixed(1)}))${dropNote}` +
                ` (tunnel mode patches at most ${MAX_TUNNEL_OPEN_CAVERN_BRIDGE_STEPS} consecutive open-air floor steps; ${BRIDGING_NAVIGATION_HINT} to bridge across open space)`,
              { startCell, planned: length, lastBlock },
              snap
            );
          }
          if (cells.length + floorBlocksPlaced >= maxActions) {
            await flushSpatial();
            return finish(
              "partial",
              "action_budget",
              "excavate stopped at its action budget before placing floor support",
              { startCell, planned: length, lastBlock },
              snap
            );
          }
          if (
            distance(eye, {
              x: support.x + 0.5,
              y: support.y + 0.5,
              z: support.z + 0.5,
            }) > EDIT_REACH
          ) {
            await flushSpatial();
            return finish(
              stopStatus,
              "out_of_reach",
              `floor support cell (${support.x},${support.y},${support.z}) is outside reach`,
              { startCell, planned: length, lastBlock },
              snap
            );
          }
          const blockedBeforeFloor = dispatchBlocker(
            context,
            request.signal,
            undefined,
            actions.length > 0
          );
          if (blockedBeforeFloor !== null) {
            await flushSpatial();
            return finish(
              blockedBeforeFloor.status,
              blockedBeforeFloor.stopReason,
              "excavate stopped before clearing a step that needs floor support",
              { startCell, planned: length, lastBlock },
              snap
            );
          }
          needsFloorPlacement = true;
        }
        return null;
      };

      if (!lowerCellConcealed) {
        const supportStop = await evaluateStepSupport(supportFact, footFact, blockStopStatus, current);
        if (supportStop !== null) return supportStop;
      }

      if (stopOnExact.size > 0 || stopOnPatterns.length > 0) {
        for (let i = 0; i < preDigColumnCount; i += 1) {
          const fact = columnFacts[i]!;
          const pos = columnCells[i]!;
          if (fact.block !== null && matchesStopBlock(fact.block)) {
            const key = `${pos.x},${pos.y},${pos.z}`;
            if (!exposedByKey.has(key) && exposedByKey.size < 16) {
              exposedByKey.set(key, Object.freeze({ block: fact.block, position: pos }));
            }
            await flushSpatial();
            const label = formatExposedBlock({ block: fact.block, position: pos }, feet);
            return finish(
              cells.length > 0 ? "partial" : "completed",
              "observed_stop_block",
              `excavate stopped at step ${step}/${length}: observed requested stop block ${label} (${cells.length} block(s) mined; position=(${feet.x.toFixed(1)},${feet.y.toFixed(1)},${feet.z.toFixed(1)}))`,
              { startCell, planned: length, lastBlock: fact.block },
              current
            );
          }
        }
      }

      const toMine: Array<{
        readonly position: MinecraftBlockPosition;
        readonly fact: MinecraftBlockReadFact;
      }> = [];
      for (let i = 0; i < preDigColumnCount; i += 1) {
        const fact = columnFacts[i]!;
        if (fact.block === null || !BODY_PASSABLE.has(fact.block)) {
          toMine.push({ position: columnCells[i]!, fact });
        }
      }
      if (
        undercutStairTread === null &&
        (request.mode === "tunnel" || isStairsDown)
      ) {
        const treadY = isStairsDown ? cell.y + 1 : cell.y;
        const miningTread = toMine.some(
          ({ position, fact }) =>
            position.x === cell.x &&
            position.y === treadY &&
            position.z === cell.z &&
            isSupportBlock(fact)
        );
        if (miningTread) {
          const nextX = Math.floor(startCell.x + unit.x * (step + 1));
          const nextZ = Math.floor(startCell.z + unit.z * (step + 1));
          const [up1, up2, nextFlatTread, nextTread, nextAir1, nextAir2] = deps.body.readBlocks([
            { x: cell.x, y: treadY + 1, z: cell.z },
            { x: cell.x, y: treadY + 2, z: cell.z },
            { x: nextX, y: treadY, z: nextZ },
            { x: nextX, y: treadY + 1, z: nextZ },
            { x: nextX, y: treadY + 2, z: nextZ },
            { x: nextX, y: treadY + 3, z: nextZ },
          ]).facts;
          const isObservedAir = (fact: MinecraftBlockReadFact | undefined): boolean =>
            fact?.status === "observed" && fact.block !== null && AIR_BLOCKS.has(fact.block);
          if (isObservedAir(up1) && isObservedAir(up2)) {
            if (
              nextTread !== undefined &&
              nextTread.status === "observed" &&
              isSupportBlock(nextTread) &&
              isObservedAir(nextAir1) &&
              isObservedAir(nextAir2)
            ) {
              undercutStairTread = Object.freeze({
                position: Object.freeze({ x: cell.x, y: treadY, z: cell.z }),
                kind: "stair",
              });
            } else if (
              request.mode === "tunnel" &&
              nextFlatTread !== undefined &&
              nextFlatTread.status === "observed" &&
              isSupportBlock(nextFlatTread) &&
              isObservedAir(nextTread) &&
              isObservedAir(nextAir1)
            ) {
              undercutStairTread = Object.freeze({
                position: Object.freeze({ x: cell.x, y: treadY, z: cell.z }),
                kind: "walkway",
              });
            }
          }
        }
      }

      // Guard against bare-handed or under-tiered excavation of rock/ore blocks
      // that yield no drops (e.g. iron_ore with wooden_pickaxe, diamond_ore with
      // stone_pickaxe). Never auto-equip; report the factual harvest tier rule
      // so the Agent chooses an appropriate tool.
      const preDigTierStop = await checkHarvestTierStop(toMine, current);
      if (preDigTierStop !== null) return preDigTierStop;

      const minedThisStep: MinecraftBlockPosition[] = [];
      let revealedLowerCell = !lowerCellConcealed;
      for (let mineIdx = 0; mineIdx < toMine.length; mineIdx += 1) {
        const target = toMine[mineIdx]!;
        if (request.signal?.aborted) {
          await flushSpatial();
          return finish("cancelled", "aborted", "excavate was cancelled", {
            startCell, planned: length, lastBlock,
          }, deps.body.captureSnapshot());
        }
        if (cells.length + floorBlocksPlaced >= maxActions) {
          await flushSpatial();
          return finish(
            "partial",
            "action_budget",
            `excavate stopped at its action budget after ${stepsCleared}/${length} ${request.mode} step(s) (${cells.length} block(s) mined; each ${request.mode} step uses up to ${perStepCells} block actions${request.mode === "stairs_up" ? " plus initial jump clearance" : ""} — omit maxActions or pass >= ${fullClearBudget} to cover all ${length} steps)`,
            { startCell, planned: length, lastBlock },
            deps.body.captureSnapshot()
          );
        }
        if (
          distance(eye, {
            x: target.position.x + 0.5,
            y: target.position.y + 0.5,
            z: target.position.z + 0.5,
          }) > EDIT_REACH
        ) {
          await flushSpatial();
          return finish(
            "partial",
            "out_of_reach",
            `excavated ${cells.length} block(s) across ${stepsCleared}/${length} step(s); next cell (${target.position.x},${target.position.y},${target.position.z}) is outside reach — advance forward to continue`,
            { startCell, planned: length, lastBlock },
            deps.body.captureSnapshot()
          );
        }
        const blockedBeforeDig = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
        if (blockedBeforeDig !== null) {
          await flushSpatial();
          return finish(blockedBeforeDig.status, blockedBeforeDig.stopReason, "excavate stopped before the dig dispatch", {
            startCell, planned: length, lastBlock,
          }, deps.body.captureSnapshot());
        }
        if (unpinnedToolItem === null && mainInventoryToolMoved && activeTool !== undefined) {
          const heldCheck = heldItemOf(deps.body.captureSnapshot());
          const expectedItem = activeTool.item === "empty" ? null : activeTool.item;
          if (heldCheck.known && (heldCheck.item?.name ?? null) !== expectedItem) {
            await flushSpatial();
            return finish(
              "partial",
              "tool_no_longer_held",
              expectedItem === null
                ? `excavate stopped at step ${step}: the main hand is no longer empty`
                : `excavate stopped at step ${step}: delegated tool ${expectedItem} is no longer in the main hand`,
              { startCell, planned: length, lastBlock },
              deps.body.captureSnapshot()
            );
          }
        }
        let digTool = activeTool;
        if (unpinnedToolItem !== null) {
          const toolSnap =
            mineIdx === 0 && displacedTool === undefined
              ? current
              : deps.body.captureSnapshot({ includeNotableBlocks: false });
          const plainCandidates = resolvePlainDurableToolSlots(toolSnap, unpinnedToolItem);
          if (plainCandidates !== null && plainCandidates.length > 0) {
            const picked = plainCandidates[0]!;
            if (
              lastUnpinnedToolCount !== null &&
              plainCandidates.length < lastUnpinnedToolCount
            ) {
              toolRolloverNotes.push(
                `rolled over depleted ${unpinnedToolItem} -> s${picked.slot} (${picked.remainingDurability}/${picked.maxDurability})`
              );
            }
            lastUnpinnedToolCount = plainCandidates.length;
            digTool = { item: unpinnedToolItem, inventorySlot: picked.slot };
          }
        } else if (displacedTool !== undefined) {
          const slot = resolveExcavationSlot(current, displacedTool.name, displacedTool);
          if (slot === undefined && activeTool === undefined) {
            await flushSpatial();
            return finish("partial", "tool_no_longer_held", "the previously held digging tool could not be located after placing the floor",
              { startCell, planned: length, lastBlock }, current);
          }
          if (slot !== undefined) {
            digTool = { item: displacedTool.name, inventorySlot: slot };
            if (activeTool?.inventorySlot !== undefined) {
              activeTool = { item: displacedTool.name, inventorySlot: slot };
            }
          }
        }
        lastBlock = target.fact.block;
        let displacedFloorCandidate:
          | {
              readonly fromSlot: number;
              readonly toSlot: number;
              readonly stack: Record<string, unknown>;
            }
          | undefined;
        if (
          digTool?.inventorySlot !== undefined &&
          (digTool.inventorySlot < 36 || digTool.inventorySlot > 44) &&
          activeFloorBlock?.inventorySlot !== undefined &&
          activeFloorBlock.inventorySlot >= 36 &&
          activeFloorBlock.inventorySlot <= 44 &&
          digTool.item !== activeFloorBlock.item
        ) {
          const preMineSnap =
            mineIdx === 0
              ? current
              : deps.body.captureSnapshot({ includeNotableBlocks: false });
          const preMineHand = observedBatchHand(preMineSnap);
          if (
            preMineHand !== undefined &&
            preMineHand !== null &&
            preMineHand.hotbarSlot === activeFloorBlock.inventorySlot &&
            preMineHand.stack.name === activeFloorBlock.item
          ) {
            displacedFloorCandidate = {
              fromSlot: activeFloorBlock.inventorySlot,
              toSlot: digTool.inventorySlot,
              stack: preMineHand.stack,
            };
          }
        }
        const receipt = await deps.body.actions.mineCell({
          position: target.position,
          ...(target.fact.block === null ? {} : { expectedBlock: target.fact.block }),
          ...(digTool === undefined ? {} : { tool: digTool }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(receipt));
        const mapped = mapActionReceiptStatus(receipt);
        if (mapped.status !== "completed") {
          await flushSpatial();
          const detail = receipt.summary ? ` (${receipt.summary})` : "";
          return finish(mapped.status, mapped.stopReason, `excavate stopped at step ${step}: ${mapped.stopReason}${detail}`, {
            startCell, planned: length, lastBlock,
          }, receipt.status === "unknown" ? null : deps.body.captureSnapshot());
        }
        if (target.fact.block !== null) {
          const harvest = receipt.observedEffects?.find(({ kind }) => kind === "block.harvest")?.observed;
          const harvestRec = isRecord(harvest) ? harvest : null;
          const usedTool =
            typeof harvestRec?.heldItem === "string"
              ? harvestRec.heldItem
              : digTool?.item ?? heldItemOf(current).item?.name ?? null;
          if (usedTool !== null && harvestRec?.canHarvest !== false) {
            const wear =
              finiteNumber(harvestRec?.durabilitySpent) ??
              vanillaBlockMineDurabilityCost(usedTool, target.fact.block);
            const overkill = wear > 0 ? highTierPickaxeOverkillForBlock(usedTool, target.fact.block) : null;
            if (overkill !== null) {
              overTierWearCount += wear;
              overTierBlocksCount += 1;
              overTierToolName = usedTool;
              overTierHeldTier = overkill.heldTier;
              if (overkill.minimumTier === "stone" || overTierMinTier === null) {
                overTierMinTier = overkill.minimumTier;
              }
            }
          }
        }
        let afterMineSnap: MinecraftObservationSnapshot | undefined;
        if (displacedFloorCandidate !== undefined && activeFloorBlock !== undefined && digTool !== undefined) {
          afterMineSnap = deps.body.captureSnapshot({ includeNotableBlocks: false });
          const afterFrom = jsonValue(
            afterMineSnap,
            `inventory.slot.${displacedFloorCandidate.fromSlot}`,
            "minecraft.inventory_slot.v1"
          );
          const afterTo = jsonValue(
            afterMineSnap,
            `inventory.slot.${displacedFloorCandidate.toSlot}`,
            "minecraft.inventory_slot.v1"
          );
          if (
            (afterFrom === null || (isRecord(afterFrom) && afterFrom.name === digTool.item)) &&
            isRecord(afterTo) &&
            afterTo.name === activeFloorBlock.item &&
            typeof afterTo.count === "number" &&
            afterTo.count > 0 &&
            afterTo.durabilityUsed === displacedFloorCandidate.stack.durabilityUsed &&
            afterTo.maxDurability === displacedFloorCandidate.stack.maxDurability &&
            afterTo.enchanted === displacedFloorCandidate.stack.enchanted &&
            afterTo.customName === displacedFloorCandidate.stack.customName
          ) {
            activeFloorBlock = {
              item: activeFloorBlock.item,
              inventorySlot: displacedFloorCandidate.toSlot,
            };
          }
        }
        if (
          unpinnedToolItem === null &&
          !mainInventoryToolMoved &&
          digTool?.inventorySlot !== undefined &&
          (digTool.inventorySlot < 36 || digTool.inventorySlot > 44) &&
          activeTool !== undefined
        ) {
          // Moving the delegated main-inventory tool into the hotbar equips it
          // in hand; follow it to its new hotbar slot when observed so floor
          // swaps and multi-copy inventories keep the delegated tool pinned.
          if (activeTool.inventorySlot !== undefined) {
            const handAfterMove = observedBatchHand(
              afterMineSnap ?? deps.body.captureSnapshot({ includeNotableBlocks: false })
            );
            activeTool =
              handAfterMove !== undefined &&
              handAfterMove !== null &&
              handAfterMove.stack.name === activeTool.item &&
              handAfterMove.hotbarSlot !== undefined
                ? { item: activeTool.item, inventorySlot: handAfterMove.hotbarSlot }
                : { item: activeTool.item };
          }
          mainInventoryToolMoved = true;
        }
        if (activeTool?.item === "empty" && activeTool.inventorySlot !== undefined) {
          activeTool = { item: "empty" };
        }
        displacedTool = undefined;
        cells.push(target.position);
        minedThisStep.push(target.position);
        // Queue each confirmed edit before a later dig, support check, or advance can stop the step.
        if (deps.spatial !== undefined) {
          spatialCells.push(target.position);
        }
        if (
          !revealedLowerCell &&
          target.position.x === columnCells[1]!.x &&
          target.position.y === columnCells[1]!.y &&
          target.position.z === columnCells[1]!.z
        ) {
          revealedLowerCell = true;
          const lowerPos = columnCells[2]!;
          const revealedFacts = deps.body.readBlocks([lowerPos, support]).facts;
          const lowerFact = revealedFacts[0]!;
          supportFact = revealedFacts[1]!;
          if (lowerFact.status !== "observed") {
            await flushSpatial();
            return finish("partial", "cell_not_observed", "the newly uncovered stair landing cell is not loaded", {
              startCell, planned: length, lastBlock,
            }, deps.body.captureSnapshot());
          }
          lastBlock = lowerFact.block;
          if (lowerFact.block !== null && LIQUID_BLOCKS.has(lowerFact.block)) {
            if (deps.spatial !== undefined) {
              spatialCells.push(lowerPos);
            }
            await flushSpatial();
            const stopSnap = deps.body.captureSnapshot();
            const stopFeet = feetOf(stopSnap);
            const posText =
              stopFeet === null
                ? ""
                : `; position=(${stopFeet.x.toFixed(1)},${stopFeet.y.toFixed(1)},${stopFeet.z.toFixed(1)})`;
            const bp = target.position;
            const sealHint = formatFluidSealHint(
              bp,
              lowerPos,
              lowerFact.block,
              stopFeet,
              stopFeet === null ? null : { x: stopFeet.x, y: stopFeet.y + EYE_HEIGHT, z: stopFeet.z },
              lookupBodyCell
            );
            return finish(
              "partial",
              "exposed_fluid",
              `excavate stopped at step ${step}/${length}: mining (${bp.x},${bp.y},${bp.z}) exposed ${lowerFact.block} at (${lowerPos.x},${lowerPos.y},${lowerPos.z}) (${cells.length} block(s) mined${posText}; ${sealHint})`,
              { startCell, planned: length, lastBlock: lowerFact.block },
              stopSnap
            );
          }
          if (lowerFact.block !== null && GRAVITY_BLOCKS.has(lowerFact.block)) {
            await flushSpatial();
            return finish(
              "partial",
              "gravity_block",
              `cell (${lowerPos.x},${lowerPos.y},${lowerPos.z}) is ${lowerFact.block}; no collapse risk is taken (use block.mine on individual ${lowerFact.block} cells if you intentionally want to clear them)`,
              { startCell, planned: length, lastBlock: lowerFact.block },
              deps.body.captureSnapshot()
            );
          }
          if (lowerFact.block !== null && matchesStopBlock(lowerFact.block)) {
            const key = `${lowerPos.x},${lowerPos.y},${lowerPos.z}`;
            if (!exposedByKey.has(key) && exposedByKey.size < 16) {
              exposedByKey.set(key, Object.freeze({ block: lowerFact.block, position: lowerPos }));
            }
            await flushSpatial();
            const stopSnap = deps.body.captureSnapshot();
            const stopFeet = feetOf(stopSnap) ?? feet;
            const label = formatExposedBlock({ block: lowerFact.block, position: lowerPos }, stopFeet);
            return finish(
              "partial",
              "observed_stop_block",
              `excavate stopped at step ${step}/${length}: observed requested stop block ${label} (${cells.length} block(s) mined; position=(${stopFeet.x.toFixed(1)},${stopFeet.y.toFixed(1)},${stopFeet.z.toFixed(1)}))`,
              { startCell, planned: length, lastBlock: lowerFact.block },
              stopSnap
            );
          }
          const postRevealSnap = deps.body.captureSnapshot({ includeNotableBlocks: false });
          const supportStop = await evaluateStepSupport(supportFact, lowerFact, "partial", postRevealSnap);
          if (supportStop !== null) return supportStop;
          if (lowerFact.block === null || !BODY_PASSABLE.has(lowerFact.block)) {
            const lowerEntry = { position: lowerPos, fact: lowerFact };
            const lowerTierStop = await checkHarvestTierStop([lowerEntry], postRevealSnap);
            if (lowerTierStop !== null) return lowerTierStop;
            toMine.push(lowerEntry);
          }
        }
      }
      // Clear occluding blocks while standing on the current support, then
      // replace any authorized hazard floor (e.g. magma_block) and place/verify
      // the delegated floor before advancing.
      const replaceHazardFloor = hazardFloorState.fact;
      if (replaceHazardFloor !== null && activeFloorBlock !== undefined) {
        if (request.signal?.aborted) {
          await flushSpatial();
          return finish("cancelled", "aborted", "excavate was cancelled before replacing hazardous floor", {
            startCell, planned: length, lastBlock,
          }, deps.body.captureSnapshot());
        }
        if (cells.length + floorBlocksPlaced + 2 > maxActions) {
          await flushSpatial();
          return finish(
            "partial",
            "action_budget",
            `excavate stopped at its action budget before replacing ${replaceHazardFloor.block ?? "hazardous"} floor support`,
            { startCell, planned: length, lastBlock },
            deps.body.captureSnapshot()
          );
        }
        const beforeHazardDig = deps.body.captureSnapshot({ includeNotableBlocks: false });
        const hazardFloorInv = inventoryCounts(beforeHazardDig);
        if (
          floorBlockExhausted ||
          (hazardFloorInv !== null && (hazardFloorInv.get(activeFloorBlock.item) ?? 0) <= 0)
        ) {
          await flushSpatial();
          return finish(
            cells.length + floorBlocksPlaced > 0 ? "partial" : "blocked",
            "inventory_slot_empty",
            `excavate stopped at step ${step}: no ${activeFloorBlock.item} left to replace ${replaceHazardFloor.block ?? "hazardous"} floor at (${support.x},${support.y},${support.z})`,
            { startCell, planned: length, lastBlock },
            beforeHazardDig
          );
        }
        const blockedBeforeHazardDig = dispatchBlocker(
          context,
          request.signal,
          undefined,
          actions.length > 0
        );
        if (blockedBeforeHazardDig !== null) {
          await flushSpatial();
          return finish(
            blockedBeforeHazardDig.status,
            blockedBeforeHazardDig.stopReason,
            "excavate stopped before mining hazardous floor support",
            { startCell, planned: length, lastBlock },
            blockedBeforeHazardDig.status === "unknown" ? null : beforeHazardDig
          );
        }
        let hazardDigTool = activeTool;
        if (unpinnedToolItem !== null) {
          const plainCandidates = resolvePlainDurableToolSlots(beforeHazardDig, unpinnedToolItem);
          if (plainCandidates !== null && plainCandidates.length > 0) {
            const picked = plainCandidates[0]!;
            if (
              lastUnpinnedToolCount !== null &&
              plainCandidates.length < lastUnpinnedToolCount
            ) {
              toolRolloverNotes.push(
                `rolled over depleted ${unpinnedToolItem} -> s${picked.slot} (${picked.remainingDurability}/${picked.maxDurability})`
              );
            }
            lastUnpinnedToolCount = plainCandidates.length;
            hazardDigTool = { item: unpinnedToolItem, inventorySlot: picked.slot };
          }
        } else if (displacedTool !== undefined) {
          const slot = resolveExcavationSlot(beforeHazardDig, displacedTool.name, displacedTool);
          if (slot === undefined && activeTool === undefined) {
            await flushSpatial();
            return finish(
              "partial",
              "tool_no_longer_held",
              "the previously held digging tool could not be located before replacing the hazardous floor",
              { startCell, planned: length, lastBlock },
              beforeHazardDig
            );
          }
          if (slot !== undefined) {
            hazardDigTool = { item: displacedTool.name, inventorySlot: slot };
            if (activeTool?.inventorySlot !== undefined) {
              activeTool = { item: displacedTool.name, inventorySlot: slot };
            }
          }
        }
        lastBlock = replaceHazardFloor.block;
        const hazardMineReceipt = await deps.body.actions.mineCell({
          position: support,
          ...(replaceHazardFloor.block === null ? {} : { expectedBlock: replaceHazardFloor.block }),
          ...(hazardDigTool === undefined ? {} : { tool: hazardDigTool }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(hazardMineReceipt));
        const mappedHazardMine = mapActionReceiptStatus(hazardMineReceipt);
        if (mappedHazardMine.status !== "completed") {
          await flushSpatial();
          const detail = hazardMineReceipt.summary ? ` (${hazardMineReceipt.summary})` : "";
          return finish(
            cells.length + floorBlocksPlaced > 0 ? "partial" : mappedHazardMine.status,
            mappedHazardMine.stopReason,
            `excavate stopped at step ${step}: could not mine ${replaceHazardFloor.block ?? "hazardous"} floor at (${support.x},${support.y},${support.z}): ${mappedHazardMine.stopReason}${detail}`,
            { startCell, planned: length, lastBlock },
            hazardMineReceipt.status === "unknown" ? null : deps.body.captureSnapshot()
          );
        }
        displacedTool = undefined;
        cells.push(support);
        minedThisStep.push(support);
        if (deps.spatial !== undefined) {
          spatialCells.push(support);
        }
      }
      if (needsFloorPlacement && activeFloorBlock !== undefined) {
        const blockedBeforeFloor = dispatchBlocker(
          context,
          request.signal,
          undefined,
          actions.length > 0
        );
        if (blockedBeforeFloor !== null) {
          await flushSpatial();
          return finish(
            blockedBeforeFloor.status,
            blockedBeforeFloor.stopReason,
            "excavate stopped before placing floor support",
            { startCell, planned: length, lastBlock },
            blockedBeforeFloor.status === "unknown" ? null : deps.body.captureSnapshot()
          );
        }
        if (cells.length + floorBlocksPlaced >= maxActions) {
          await flushSpatial();
          return finish(
            "partial",
            "action_budget",
            "excavate stopped at its action budget before placing floor support",
            { startCell, planned: length, lastBlock },
            deps.body.captureSnapshot()
          );
        }
        if (floorBlockExhausted) {
          await flushSpatial();
          return finish(
            cells.length + floorBlocksPlaced > 0 ? "partial" : "blocked",
            "inventory_slot_empty",
            `excavate stopped at step ${step}: pinned ${activeFloorBlock.item} floor stack was exhausted`,
            { startCell, planned: length, lastBlock },
            deps.body.captureSnapshot()
          );
        }
        const beforeFloor = deps.body.captureSnapshot({ includeNotableBlocks: false });
        const held = jsonValue(beforeFloor, "self.held_item", "minecraft.inventory_slot.v1");
        if (isRecord(held) && typeof held.name === "string" &&
            (activeTool?.item === held.name || (activeTool === undefined && /_(pickaxe|axe|shovel|hoe)$|^shears$/.test(held.name)))) {
          displacedTool = { ...held, name: held.name };
        }
        const resolvedFloorSlot = activeFloorBlock.inventorySlot ?? resolveExcavationSlot(beforeFloor, activeFloorBlock.item);
        const displacedToolSwap =
          displacedTool !== undefined &&
          typeof displacedTool.slot === "number" &&
          displacedTool.slot >= 36 &&
          displacedTool.slot <= 44 &&
          resolvedFloorSlot !== undefined &&
          (resolvedFloorSlot < 36 || resolvedFloorSlot > 44) &&
          displacedTool.name !== activeFloorBlock.item
            ? { fromSlot: displacedTool.slot, toSlot: resolvedFloorSlot, stack: displacedTool }
            : undefined;
        let wouldSealPassageKind: "descending_stair" | "horizontal_passage" | null = null;
        if (request.mode === "stairs_up" && sealedStairPassage === null) {
          const sx = unit.x > 0.1 ? 1 : unit.x < -0.1 ? -1 : 0;
          const sz = unit.z > 0.1 ? 1 : unit.z < -0.1 ? -1 : 0;
          if (sx !== 0 || sz !== 0) {
            const [below1, below2, next1, next2, nextFloor] = deps.body.readBlocks([
              { x: support.x, y: support.y - 1, z: support.z },
              { x: support.x, y: support.y - 2, z: support.z },
              { x: support.x + sx, y: support.y - 1, z: support.z + sz },
              { x: support.x + sx, y: support.y - 2, z: support.z + sz },
              { x: support.x + sx, y: support.y - 3, z: support.z + sz },
            ]).facts;
            const sealsDescending =
              isObservedAirCell(below1) &&
              below2 !== undefined && below2.status === "observed" && isSupportBlock(below2) &&
              isObservedAirCell(next1) &&
              isObservedAirCell(next2) &&
              nextFloor !== undefined && nextFloor.status === "observed" && isSupportBlock(nextFloor);
            if (sealsDescending) {
              wouldSealPassageKind = "descending_stair";
            } else if (isExistingHorizontalPassageAhead(support, sx, sz)) {
              wouldSealPassageKind = "horizontal_passage";
            }
          }
        }
        const floorRequest = {
          position: support,
          item: activeFloorBlock.item,
          expectedPlacedBlock: activeFloorBlock.item,
          sneak: true,
          ...(resolvedFloorSlot === undefined
            ? {}
            : { inventorySlot: resolvedFloorSlot }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        };
        let floorReceipt = await deps.body.actions.placeCell(floorRequest);
        actions.push(actionRef(floorReceipt));
        // A single backoff can clear body overlap. It cannot expose the far face of a ledge.
        const retreatDir =
          request.direction === undefined ? undefined : OPPOSITE_DIRECTION[request.direction];
        if (
          floorReceipt.status === "rejected" &&
          floorReceipt.sdkOutcome === "not_invoked" &&
          floorReceipt.stopReason === "body_in_target" &&
          !request.signal?.aborted &&
          retreatDir !== undefined &&
          deps.body.actions.moveStep !== undefined &&
          actions.length - preDigMovementActions + 2 <= maxActions
        ) {
          const beforeBackoff = dispatchBlocker(context, request.signal, undefined, true);
          if (beforeBackoff !== null) {
            await flushSpatial();
            return finish(beforeBackoff.status, beforeBackoff.stopReason, "excavate stopped before stepping back from the floor",
              { startCell, planned: length, lastBlock }, null);
          }
          const stepBack = await deps.body.actions.moveStep({
            direction: retreatDir,
            distance: 0.45,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          });
          actions.push(actionRef(stepBack));
          if (stepBack.status === "completed" && !request.signal?.aborted) {
            const beforeRetry = dispatchBlocker(context, request.signal, undefined, true);
            if (beforeRetry !== null) {
              await flushSpatial();
              return finish(beforeRetry.status, beforeRetry.stopReason, "excavate stopped before retrying the floor placement",
                { startCell, planned: length, lastBlock }, null);
            }
            floorReceipt = await deps.body.actions.placeCell(floorRequest);
            actions.push(actionRef(floorReceipt));
          } else if (stepBack.status === "cancelled" || request.signal?.aborted) {
            await flushSpatial();
            return finish(
              "cancelled",
              stepBack.stopReason ?? "aborted",
              `excavate was cancelled while stepping back from floor support (${support.x},${support.y},${support.z})`,
              { startCell, planned: length, lastBlock },
              deps.body.captureSnapshot()
            );
          }
        }
        const mappedFloor = mapActionReceiptStatus(floorReceipt);
        if (mappedFloor.status !== "completed") {
          await flushSpatial();
          const detail = floorReceipt.summary ? ` (${floorReceipt.summary})` : "";
          const clearanceNote = minedThisStep.length > 0
            ? "The step's blocking cells were cleared first"
            : "The step was already clear";
          const visibilityNote =
            mappedFloor.stopReason === "support_face_not_visible"
              ? ` ${clearanceNote}, but (${support.x},${support.y},${support.z}) still has no physically visible clickable support face from the current stance.`
              : "";
          return finish(
            cells.length + floorBlocksPlaced > 0 ? "partial" : mappedFloor.status,
            mappedFloor.stopReason ?? "support_missing",
            `excavate stopped at step ${step}: could not place ${activeFloorBlock.item} floor support at (${support.x},${support.y},${support.z}): ${mappedFloor.stopReason ?? "place_failed"}${detail}${visibilityNote}`,
            { startCell, planned: length, lastBlock },
            floorReceipt.status === "unknown" ? null : deps.body.captureSnapshot()
          );
        }
        floorBlocksPlaced += 1;
        if (wouldSealPassageKind !== null && sealedStairPassage === null) {
          sealedStairPassage = Object.freeze({
            position: Object.freeze({ ...support }),
            kind: wouldSealPassageKind,
          });
        }
        let afterFloorSnap: MinecraftObservationSnapshot | undefined;
        if (
          activeFloorBlock.inventorySlot !== undefined &&
          (activeFloorBlock.inventorySlot < 36 ||
            activeFloorBlock.inventorySlot > 44)
        ) {
          afterFloorSnap = deps.body.captureSnapshot({ includeNotableBlocks: false });
          const afterHand = observedBatchHand(afterFloorSnap);
          if (afterHand === null) {
            // The pinned floor stack just ran out; stop before touching any spare stack.
            floorBlockExhausted = true;
          } else if (
            afterHand !== undefined &&
            afterHand.stack.name === activeFloorBlock.item
          ) {
            if (typeof afterHand.stack.count === "number" && afterHand.stack.count <= 0) {
              floorBlockExhausted = true;
            } else if (afterHand.hotbarSlot !== undefined) {
              // Follow the pinned stack to the hotbar slot it swapped into so
              // subsequent mine/place swaps track it without touching spare stacks.
              activeFloorBlock = {
                item: activeFloorBlock.item,
                inventorySlot: afterHand.hotbarSlot,
              };
            } else {
              floorBlockExhausted = true;
            }
          } else {
            // Never unpin a caller-specified floorBlock slot. If the hand observation
            // did not reflect the moved stack, follow it only to a uniquely newly
            // populated hotbar slot or keep the original slot if still occupied;
            // otherwise fail closed so pre-existing spare stacks are never consumed.
            const sourceBefore = jsonValue(
              beforeFloor,
              `inventory.slot.${activeFloorBlock.inventorySlot}`,
              "minecraft.inventory_slot.v1"
            );
            const relocatedHotbarSlots: number[] = [];
            for (let hotbarSlot = 36; hotbarSlot <= 44; hotbarSlot += 1) {
              const prevSlot = jsonValue(
                beforeFloor,
                `inventory.slot.${hotbarSlot}`,
                "minecraft.inventory_slot.v1"
              );
              const nextSlot = jsonValue(
                afterFloorSnap,
                `inventory.slot.${hotbarSlot}`,
                "minecraft.inventory_slot.v1"
              );
              const hadItemBefore =
                isRecord(prevSlot) &&
                prevSlot.name === activeFloorBlock.item &&
                typeof prevSlot.count === "number" &&
                prevSlot.count > 0;
              const hasRelocatedAfter =
                isRecord(nextSlot) &&
                nextSlot.name === activeFloorBlock.item &&
                typeof nextSlot.count === "number" &&
                nextSlot.count > 0 &&
                (!isRecord(sourceBefore) ||
                  (nextSlot.durabilityUsed === sourceBefore.durabilityUsed &&
                    nextSlot.maxDurability === sourceBefore.maxDurability &&
                    nextSlot.enchanted === sourceBefore.enchanted &&
                    nextSlot.customName === sourceBefore.customName));
              if (!hadItemBefore && hasRelocatedAfter) {
                relocatedHotbarSlots.push(hotbarSlot);
              }
            }
            if (relocatedHotbarSlots.length === 1) {
              activeFloorBlock = {
                item: activeFloorBlock.item,
                inventorySlot: relocatedHotbarSlots[0]!,
              };
            } else {
              const sourceAfter = jsonValue(
                afterFloorSnap,
                `inventory.slot.${activeFloorBlock.inventorySlot}`,
                "minecraft.inventory_slot.v1"
              );
              const stillInSource =
                isRecord(sourceAfter) &&
                sourceAfter.name === activeFloorBlock.item &&
                typeof sourceAfter.count === "number" &&
                sourceAfter.count > 0;
              if (!stillInSource) {
                floorBlockExhausted = true;
              }
            }
          }
        }
        if (displacedToolSwap !== undefined) {
          const snapAfterFloor =
            afterFloorSnap ?? deps.body.captureSnapshot({ includeNotableBlocks: false });
          const afterToTool = jsonValue(
            snapAfterFloor,
            `inventory.slot.${displacedToolSwap.toSlot}`,
            "minecraft.inventory_slot.v1"
          );
          if (
            isRecord(afterToTool) &&
            afterToTool.name === displacedToolSwap.stack.name &&
            typeof afterToTool.count === "number" &&
            afterToTool.count > 0 &&
            matchesToolWearLag(afterToTool, displacedToolSwap.stack) !== "none"
          ) {
            displacedTool = {
              ...afterToTool,
              name: displacedToolSwap.stack.name,
              slot: displacedToolSwap.toSlot,
            };
            if (
              activeTool !== undefined &&
              activeTool.item === displacedToolSwap.stack.name &&
              activeTool.inventorySlot !== undefined
            ) {
              activeTool = {
                item: activeTool.item,
                inventorySlot: displacedToolSwap.toSlot,
              };
            }
          }
        }
        // Placing a floor block temporarily changes the held item; allow the
        // next mineCell to re-equip activeTool cleanly from the hotbar.
        mainInventoryToolMoved = false;
        const refreshedSupport = deps.body.readBlocks([support]).facts[0];
        if (refreshedSupport !== undefined) {
          supportFact = refreshedSupport;
        }
        if (deps.spatial !== undefined) {
          spatialCells.push(support);
        }
        if (!isSupportBlock(supportFact)) {
          await flushSpatial();
          return finish(
            "partial",
            "support_missing",
            `excavate stopped at step ${step}: floor support at (${support.x},${support.y},${support.z}) was not observed solid after placement (observed: ${supportFact.block ?? "unknown"})`,
            { startCell, planned: length, lastBlock },
            deps.body.captureSnapshot()
          );
        }
      }

      // Sample both ends of the transition, including the prior cell's
      // headroom and crown for a return step or drop.
      if (deps.spatial !== undefined) {
        spatialCells.push(
          ...columnCells,
          ceiling,
          support,
          prevCell,
          { ...prevCell, y: prevCell.y - 1 },
          { ...prevCell, y: prevCell.y + 1 },
          { ...prevCell, y: prevCell.y + 2 }
        );
      }

      // Inspect immediately face-adjacent blocks around the freshly cleared
      // air column (100% physically exposed on the tunnel/stair walls, floor,
      // and ceiling — never x-raying beyond adjacent faces).
      let matchedStopBlock: {
        readonly block: string;
        readonly position: MinecraftBlockPosition;
      } | null = null;
      let exposedFluid: {
        readonly fluid: string;
        readonly fluidPosition: MinecraftBlockPosition;
        readonly breachPosition: MinecraftBlockPosition;
      } | null = null;
      {
        const columnKeys = new Set(columnCells.map((p) => `${p.x},${p.y},${p.z}`));
        const minedKeys = new Set(minedThisStep.map((p) => `${p.x},${p.y},${p.z}`));
        const adjSeen = new Set<string>();
        const adjPositions: MinecraftBlockPosition[] = [];
        const breachByAdjKey = new Map<string, MinecraftBlockPosition>();
        for (const col of columnCells) {
          const colWasMined = minedKeys.has(`${col.x},${col.y},${col.z}`);
          for (const [ox, oy, oz] of ORTHOGONAL_OFFSETS) {
            const ax = col.x + ox;
            const ay = col.y + oy;
            const az = col.z + oz;
            const key = `${ax},${ay},${az}`;
            if (columnKeys.has(key)) continue;
            if (colWasMined && !breachByAdjKey.has(key)) {
              breachByAdjKey.set(key, col);
            }
            if (adjSeen.has(key)) continue;
            adjSeen.add(key);
            if (adjPositions.length < 24) {
              adjPositions.push({ x: ax, y: ay, z: az });
            }
          }
        }
        if (adjPositions.length > 0) {
          const adjFacts = deps.body.readBlocks(adjPositions).facts;
          for (let i = 0; i < adjFacts.length; i += 1) {
            const fact = adjFacts[i]!;
            const pos = adjPositions[i]!;
            if (fact.status !== "observed" || fact.block === null) continue;
            const key = `${pos.x},${pos.y},${pos.z}`;
            const breachCell = breachByAdjKey.get(key);
            if (
              breachCell !== undefined &&
              LIQUID_BLOCKS.has(fact.block) &&
              (exposedFluid === null ||
                (fact.block === "lava" && exposedFluid.fluid !== "lava"))
            ) {
              exposedFluid = {
                fluid: fact.block,
                fluidPosition: pos,
                breachPosition: breachCell,
              };
            }
            const isStopMatch = matchesStopBlock(fact.block);
            if (isStopMatch || isNotableExposedBlock(fact.block)) {
              if (!exposedByKey.has(key) && exposedByKey.size < 16) {
                exposedByKey.set(key, Object.freeze({ block: fact.block, position: pos }));
              }
              if (isStopMatch && matchedStopBlock === null) {
                matchedStopBlock = { block: fact.block, position: pos };
              }
            }
          }
        }
      }

      if (exposedFluid !== null) {
        await flushSpatial();
        const stopSnap = deps.body.captureSnapshot();
        const stopFeet = feetOf(stopSnap);
        const posText =
          stopFeet === null
            ? ""
            : `; position=(${stopFeet.x.toFixed(1)},${stopFeet.y.toFixed(1)},${stopFeet.z.toFixed(1)})`;
        const bp = exposedFluid.breachPosition;
        const fp = exposedFluid.fluidPosition;
        const sealHint = formatFluidSealHint(
          bp,
          fp,
          exposedFluid.fluid,
          stopFeet,
          stopFeet === null ? null : { x: stopFeet.x, y: stopFeet.y + EYE_HEIGHT, z: stopFeet.z },
          lookupBodyCell
        );
        return finish(
          "partial",
          "exposed_fluid",
          `excavate stopped at step ${step}/${length}: mining (${bp.x},${bp.y},${bp.z}) exposed adjacent ${exposedFluid.fluid} at (${fp.x},${fp.y},${fp.z}) (${cells.length} block(s) mined${posText}; ${sealHint})`,
          { startCell, planned: length, lastBlock: exposedFluid.fluid },
          stopSnap
        );
      }

      // Step forward into each cleared walkable cell so excavation stays
      // close-range and natural (walking down stairs/tunnels step-by-step)
      // instead of digging distant blocks from a standstill.
      const canAdvance =
        isSupportBlock(supportFact) &&
        (typeof deps.body.actions.walkWaypoints === "function" ||
          typeof deps.body.actions.moveStep === "function");
      if (canAdvance) {
        let afterDig =
          toMine.length === 0 && !needsFloorPlacement
            ? current
            : deps.body.captureSnapshot({ includeNotableBlocks: false });
        // After stepping down a stair, the body can remain briefly airborne
        // for 1-3 ticks; settle briefly so walkWaypoints does not spuriously
        // reject with `not_grounded`.
        if (booleanValue(afterDig, "self.on_ground") === false) {
          const settleDeadline = Date.now() + 350;
          while (Date.now() < settleDeadline && !request.signal?.aborted) {
            await sleepAbortable(50, request.signal);
            afterDig = deps.body.captureSnapshot({ includeNotableBlocks: false });
            if (booleanValue(afterDig, "self.on_ground") !== false) break;
          }
        }
        const liveFeet = feetOf(afterDig);
        if (liveFeet !== null) {
          const targetX = cell.x + 0.5;
          const targetZ = cell.z + 0.5;
          const dx = targetX - liveFeet.x;
          const dz = targetZ - liveFeet.z;
          const horiz = Math.hypot(dx, dz);
          if (horiz >= 0.35 || Math.abs(cell.y - liveFeet.y) > 0.35) {
            const blockedBeforeMove = dispatchBlocker(
              context,
              request.signal,
              undefined,
              actions.length > 0
            );
            if (blockedBeforeMove !== null) {
              await flushSpatial();
              return finish(
                blockedBeforeMove.status,
                blockedBeforeMove.stopReason,
                "excavate stopped before advancing into the cleared cell",
                { startCell, planned: length, lastBlock },
                afterDig
              );
            }
            const sameHeight = Math.abs(cell.y - liveFeet.y) <= 0.15;
            const singleStepDown =
              cell.y <= liveFeet.y + 0.15 && liveFeet.y - cell.y <= 1.15;
            const singleStepUp =
              cell.y > liveFeet.y + 0.15 && cell.y - liveFeet.y <= 1.15;
            let moveReceipt: MinecraftActionResult | null = null;
            if (
              (singleStepDown || singleStepUp) &&
              typeof deps.body.actions.walkWaypoints === "function" &&
              horiz >= 0.05 &&
              horiz <= 2.0
            ) {
              // Continuous waypoint steering aims straight into the center of
              // the cleared cell; when off-center perpendicular to a cardinal
              // 1-wide shaft AND standing on solid footing, center first so
              // shoulders do not snag on corners. Skip sideways centering when
              // perched on an overhang edge so we step directly onto solid floor.
              const stepWaypoints: Array<{ x: number; y: number; z: number }> = [];
              const liveFootSupport = deps.body.readBlocks([
                {
                  x: Math.floor(liveFeet.x),
                  y: Math.floor(liveFeet.y + 0.15) - 1,
                  z: Math.floor(liveFeet.z),
                },
              ]).facts[0];
              const liveFootSolid =
                liveFootSupport !== undefined && isSupportBlock(liveFootSupport);
              if (liveFootSolid && unit.x === 0 && Math.abs(targetX - liveFeet.x) > 0.15) {
                stepWaypoints.push({ x: targetX, y: liveFeet.y, z: liveFeet.z });
              } else if (liveFootSolid && unit.z === 0 && Math.abs(targetZ - liveFeet.z) > 0.15) {
                stepWaypoints.push({ x: liveFeet.x, y: liveFeet.y, z: targetZ });
              }
              stepWaypoints.push({
                x: targetX,
                y: sameHeight ? liveFeet.y : cell.y,
                z: targetZ,
              });
              moveReceipt = await deps.body.actions.walkWaypoints({
                waypoints: stepWaypoints,
                ...(sameHeight
                  ? {}
                  : singleStepUp
                    ? { allowStepUp: true }
                    : { allowStepDown: true }),
                maxDurationMs: 2_500,
                ...(request.signal === undefined ? {} : { signal: request.signal }),
              });
              actions.push(actionRef(moveReceipt));
            } else if (
              typeof deps.body.actions.moveStep === "function" &&
              horiz >= 0.25
            ) {
              moveReceipt = await deps.body.actions.moveStep({
                direction: stepDirectionFor(dx, dz),
                ...(singleStepUp ? { allowStepUp: true } : {}),
                distance: Math.min(2.0, Math.max(0.25, horiz)),
                maxDurationMs: 2_500,
                ...(request.signal === undefined ? {} : { signal: request.signal }),
              });
              actions.push(actionRef(moveReceipt));
            }
            if (moveReceipt !== null) {
              const mappedMove = mapActionReceiptStatus(moveReceipt);
              if (mappedMove.status === "cancelled") {
                await flushSpatial();
                return finish("cancelled", mappedMove.stopReason ?? "aborted", "excavate was cancelled while advancing", {
                  startCell, planned: length, lastBlock,
                }, deps.body.captureSnapshot());
              }
              if (mappedMove.status !== "completed") {
                await flushSpatial();
                return finish(
                  mappedMove.status === "unknown" ? "unknown" : "partial",
                  mappedMove.stopReason ?? "advance_blocked",
                  `excavated ${cells.length} block(s); entered ${stepsCleared}/${length} step(s); advance into (${cell.x},${cell.y},${cell.z}) stopped: ${moveReceipt.summary}`,
                  { startCell, planned: length, lastBlock },
                  mappedMove.status === "unknown" ? null : deps.body.captureSnapshot()
                );
              }
            }
          }
        }
        stepSnapshot = deps.body.captureSnapshot({ includeNotableBlocks: false });
        let landed = feetOf(stepSnapshot);
        // Step-down or flat advance momentum can coast slightly past the far
        // cell boundary while still grounded at cell.y. Re-center once into
        // the cleared cell instead of aborting or compounding edge drift.
        if (
          landed !== null &&
          (Math.floor(landed.x) !== cell.x || Math.floor(landed.z) !== cell.z) &&
          Math.abs(landed.y - cell.y) <= 0.35 &&
          booleanValue(stepSnapshot, "self.on_ground") !== false &&
          typeof deps.body.actions.walkWaypoints === "function"
        ) {
          const recenterTargetX = cell.x + 0.5;
          const recenterTargetZ = cell.z + 0.5;
          const recenterDist = Math.hypot(
            recenterTargetX - landed.x,
            recenterTargetZ - landed.z,
          );
          if (recenterDist <= 0.9) {
            const blockedBeforeRecenter = dispatchBlocker(
              context,
              request.signal,
              undefined,
              actions.length > 0,
            );
            if (blockedBeforeRecenter !== null) {
              await flushSpatial();
              return finish(
                blockedBeforeRecenter.status,
                blockedBeforeRecenter.stopReason,
                "excavate stopped before re-centering into the cleared cell",
                { startCell, planned: length, lastBlock },
                stepSnapshot,
              );
            }
            const recenterReceipt = await deps.body.actions.walkWaypoints({
              waypoints: [{ x: recenterTargetX, y: landed.y, z: recenterTargetZ }],
              maxDurationMs: 1_500,
              ...(request.signal === undefined ? {} : { signal: request.signal }),
            });
            actions.push(actionRef(recenterReceipt));
            const mappedRecenter = mapActionReceiptStatus(recenterReceipt);
            if (mappedRecenter.status === "cancelled") {
              await flushSpatial();
              return finish(
                "cancelled",
                mappedRecenter.stopReason ?? "aborted",
                "excavate was cancelled while re-centering",
                { startCell, planned: length, lastBlock },
                deps.body.captureSnapshot(),
              );
            }
            if (mappedRecenter.status === "unknown") {
              await flushSpatial();
              return finish(
                "unknown",
                mappedRecenter.stopReason ?? "advance_unknown",
                `excavated ${cells.length} block(s); entered ${stepsCleared}/${length} step(s); re-center into (${cell.x},${cell.y},${cell.z}) unconfirmed: ${recenterReceipt.summary}`,
                { startCell, planned: length, lastBlock },
                null,
              );
            }
            stepSnapshot = deps.body.captureSnapshot({ includeNotableBlocks: false });
            landed = feetOf(stepSnapshot);
          }
        }
        if (landed === null || Math.floor(landed.x) !== cell.x || Math.floor(landed.z) !== cell.z ||
            Math.abs(landed.y - cell.y) > 0.35 || booleanValue(stepSnapshot, "self.on_ground") === false) {
          await flushSpatial();
          const position = landed === null ? "unknown" : `(${landed.x},${landed.y},${landed.z})`;
          return finish(landed === null ? "unknown" : "partial",
            landed === null ? "position_unreadable" : "advance_off_target",
            `excavate entered ${stepsCleared}/${length} step(s); expected (${cell.x},${cell.y},${cell.z}), observed ${position}`,
            { startCell, planned: length, lastBlock }, stepSnapshot);
        }
        stepsAdvanced += 1;
        recordExcavateStance(cell, true);
      }
      // A rounded diagonal step can revisit its own floor patch without crossing a new cell.
      if (!sameCell(cell, prevCell)) {
        consecutiveOpenCavernBridgeSteps = isOpenCavernStep ? consecutiveOpenCavernBridgeSteps + 1 : 0;
      }
      stepsCleared += 1;
      // Flush sampled staircase/tunnel voxels periodically so freshly cleared
      // cells are ingested while still close to the bot, not only after long runs.
      if (spatialCells.length >= 32) {
        await flushSpatial();
      }

      if (matchedStopBlock !== null) {
        await flushSpatial();
        const stopSnap = deps.body.captureSnapshot();
        const stopFeet = feetOf(stopSnap);
        const label = formatExposedBlock(matchedStopBlock, stopFeet);
        const posText =
          stopFeet === null
            ? ""
            : `; position=(${stopFeet.x.toFixed(1)},${stopFeet.y.toFixed(1)},${stopFeet.z.toFixed(1)})`;
        return finish(
          step < length ? "partial" : "completed",
          "observed_stop_block",
          `excavate stopped at step ${stepsCleared}/${length}: observed requested stop block ${label} (${cells.length} block(s) mined${posText})`,
          { startCell, planned: length, lastBlock: matchedStopBlock.block },
          stopSnap
        );
      }
    }

    await flushSpatial();
    const last = deps.body.captureSnapshot();
    const endFeet = feetOf(last);
    const endLabel =
      endFeet === null
        ? ""
        : `; position=(${endFeet.x.toFixed(1)},${endFeet.y.toFixed(1)},${endFeet.z.toFixed(1)})`;
    const endCellY =
      startCell.y +
      (isStairsDown
        ? -stepsCleared
        : request.mode === "stairs_up"
          ? stepsCleared
          : 0);
    const elevationProfile = isStairsDown
      ? `, descending (-1 Y/step, y ${startCell.y} -> ${endCellY})`
      : request.mode === "stairs_up"
        ? `, ascending (+1 Y/step, y ${startCell.y} -> ${endCellY})`
        : "";
    if (cells.length === 0 && floorBlocksPlaced === 0) {
      if (stepsAdvanced > 0) {
        return finish(
          "completed",
          null,
          `excavate traversed ${stepsCleared}/${length} already-passable ${request.mode} step(s) ${request.direction}${elevationProfile} (0 block(s) mined${endLabel})`,
          { startCell, planned: length, lastBlock },
          last
        );
      }
      return finish(
        "blocked",
        "cell_already_passable",
        `all ${length} requested excavation step(s) are already passable`,
        { startCell, planned: length, lastBlock },
        last
      );
    }
    const done = stepsCleared >= length;
    const floorNote =
      floorBlocksPlaced > 0 ? `, ${floorBlocksPlaced} floor block(s) placed` : "";
    return finish(
      done ? "completed" : "partial",
      done ? null : "action_budget",
      done
        ? `excavate completed ${stepsCleared}/${length} ${request.mode} step(s) ${request.direction}${elevationProfile} (${cells.length} block(s) mined${floorNote}${endLabel})`
        : `excavate stopped at its action budget after ${stepsCleared}/${length} ${request.mode} step(s)${elevationProfile} (${cells.length} block(s) mined${floorNote}${endLabel})`,
      { startCell, planned: length, lastBlock },
      last
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { startCell: null, planned: 1, lastBlock: null },
      before
    );
  }
}

function placementSupportShape(fact: MinecraftBlockReadFact) {
  if (!isSupportBlock(fact) || fact.block === null || FLUID_BLOCKS.has(fact.block)) return null;
  const properties = Object.fromEntries(
    Object.entries(fact.properties ?? {}).map(([key, value]) => [key, String(value)])
  );
  return minecraftCollisionShapeProvider.resolve(
    { name: fact.block, properties },
    fact.position,
    { cell: (x, y, z) => ({ pos: { x, y, z }, kind: "unobserved" }) }
  );
}

const TORCH_UNSUPPORTED_BLOCKS: ReadonlySet<string> = new Set([
  "dirt_path",
  "farmland",
  "ice",
  "chest",
  "trapped_chest",
  "ender_chest",
  "enchanting_table",
  "daylight_detector",
  "brewing_stand",
  "cake",
  "lily_pad",
  "scaffolding",
  "cactus",
  "honey_block",
  "amethyst_cluster",
  "pointed_dripstone",
]);

const TORCH_UNSUPPORTED_SUFFIXES: readonly string[] = [
  "_leaves",
  "_bed",
  "_carpet",
  "_pressure_plate",
  "_button",
  "_door",
  "_fence_gate",
  "_sign",
  "_banner",
  "_head",
  "_skull",
  "_pane",
];

function isTorchSupport(
  fact: MinecraftBlockReadFact,
  face: "up" | "down" | "north" | "south" | "east" | "west"
): boolean {
  if (face === "down" || !isPlacementSupport(fact)) return false;
  const block = fact.block;
  if (block === null) return false;
  if (
    TORCH_UNSUPPORTED_BLOCKS.has(block) ||
    TORCH_UNSUPPORTED_SUFFIXES.some((suffix) => block.endsWith(suffix))
  ) {
    return false;
  }
  // Vanilla MC 1.20.1 fences and walls support a floor torch on top (`up`),
  // but their narrow side faces cannot support a `wall_torch`.
  if (face !== "up" && (block.endsWith("_fence") || block.endsWith("_wall"))) {
    return false;
  }
  return true;
}

function isPlacementSupport(fact: MinecraftBlockReadFact): boolean {
  const shape = placementSupportShape(fact);
  return shape !== null && (shape.kind !== "shape" || shape.shape.boxes.length > 0);
}

function adjacentPlacementSupports(position: MinecraftBlockPosition): MinecraftBlockPosition[] {
  return Object.values(FACE_VECTORS).map(({ x, y, z }) => ({
    x: position.x - x,
    y: position.y - y,
    z: position.z - z,
  }));
}

function cropAlignmentNote(farmland: MinecraftBlockPosition, above: MinecraftBlockPosition): string {
  return `aligned crop placement from farmland (${cellKey(farmland)}) to air cell above (${cellKey(above)})`;
}

function placementClearanceCenter(
  body: MinecraftCapabilityDependencies["body"],
  snapshot: MinecraftObservationSnapshot,
  target: MinecraftBlockPosition,
  item: string
): MinecraftCapabilityVec3 | null {
  if (isNonCollidingPlaceItem(item) || booleanValue(snapshot, "self.on_ground") !== true) return null;
  const feet = feetOf(snapshot);
  if (feet === null || !bodyOverlapsCell(feet, target)) return null;
  const feetCell = {
    x: Math.floor(feet.x),
    y: Math.floor(feet.y + 0.15),
    z: Math.floor(feet.z),
  };
  if (feetCell.x === target.x && feetCell.z === target.z) return null;
  const center = { x: feetCell.x + 0.5, y: feet.y, z: feetCell.z + 0.5 };
  const offset = Math.hypot(center.x - feet.x, center.z - feet.z);
  if (offset < 0.01 || offset > 0.45 || bodyOverlapsCell(center, target)) return null;
  const [floor, atFeet, atHead] = body.readBlocks([
    { ...feetCell, y: feetCell.y - 1 },
    feetCell,
    { ...feetCell, y: feetCell.y + 1 },
  ]).facts;
  if (!isPassableBlock(atHead) || FLUID_BLOCKS.has(atHead.block ?? "")) return null;

  const feetPassable = isPassableBlock(atFeet) && !FLUID_BLOCKS.has(atFeet.block ?? "");
  const footing = feetPassable ? floor : atFeet;
  const shape = placementSupportShape(footing);
  if (shape?.kind !== "shape") return null;
  const height = feet.y - footing.position.y;
  // The center must rest on the observed surface at the current feet elevation.
  const supported = shape.shape.supportFaces.some(({ top, minX, minZ, maxX, maxZ }) =>
    Math.abs(top - height) <= 0.05 && minX <= 0.5 && minZ <= 0.5 && maxX >= 0.5 && maxZ >= 0.5
  );
  const feetClear = feetPassable || shape.shape.boxes.every(({ maxY }) => maxY <= height + 0.05);
  return supported && feetClear ? center : null;
}

export async function placeBlock(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftPlaceBlockRequest & { readonly sneak?: boolean }
): Promise<MinecraftPlaceBlockResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      beforeBlock: string | null;
      placedBlock: string | null;
      consumed: number | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftPlaceBlockResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      position: request.position,
      beforeBlock: fields.beforeBlock,
      placedBlock: fields.placedBlock,
      item: request.item,
      consumed: fields.consumed,
    });
  }

  try {
    assertBlockPosition(request.position, "position");
    assertBlockPosition(request.support, "support");
    const item = nonEmptyString(request.item, "item");
    const expectedPlacedBlock = defaultPlacedBlockForItem(item);
    if (!FACES.has(request.face)) {
      throw new TypeError("face must be up, down, north, south, east or west");
    }
    if (!authorizationChecked(request.authorization)) {
      return finish("rejected", "edit_authorization_required", "placeBlock requires authorization.edit === true", {
        beforeBlock: null, placedBlock: null, consumed: null,
      }, null);
    }
    if (request.authorization.maxActions !== undefined) {
      // One exact placement consumes one action; an explicit zero budget is invalid.
      boundedInteger(request.authorization.maxActions, "authorization.maxActions", 1, 128, 1);
    }
    before = deps.body.captureSnapshot();
    let { position, support } = request;
    const { face } = request;
    const [targetFact, originalSupportFact] = deps.body.readBlocks([position, support]).facts;
    let supportFact = originalSupportFact;
    const bareItem = item.replace(/^minecraft:/, "");
    let placementTargetFact = targetFact;
    if (
      FARMLAND_CROP_ITEMS.has(bareItem) &&
      targetFact.status === "observed" && targetFact.block === "farmland" &&
      face === "up" && (sameCell(position, support) || sameCell({ ...position, y: position.y - 1 }, support))
    ) {
      const above = { ...position, y: position.y + 1 };
      const [aboveFact] = deps.body.readBlocks([above]).facts;
      if (aboveFact.status === "observed" && AIR_BLOCKS.has(aboveFact.block ?? "")) {
        diagnostics.push(cropAlignmentNote(position, above));
        support = position;
        supportFact = targetFact;
        position = above;
        placementTargetFact = aboveFact;
      }
    }
    if (targetFact.status !== "observed" || supportFact.status !== "observed") {
      return finish("blocked", "cell_not_observed", "the target or support cell is not currently loaded", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    if (placementTargetFact.block !== null && !BODY_PASSABLE.has(placementTargetFact.block)) {
      return finish("blocked", "target_occupied", `the target cell is ${targetFact.block}`, {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    if (placementTargetFact.block !== null && LIQUID_BLOCKS.has(placementTargetFact.block)) {
      return finish("blocked", "target_liquid", "placing into liquid is not an authorized implicit bucket operation", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    if (!isPlacementSupport(supportFact)) {
      return finish("blocked", "support_missing", "the reference cell is not an observed solid support", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    const feet = feetOf(before);
    if (
      feet !== null && !isNonCollidingPlaceItem(bareItem) &&
      Math.floor(feet.x) === position.x && Math.floor(feet.z) === position.z &&
      bodyOverlapsCell(feet, position)
    ) {
      return finish("blocked", "target_overlaps_body", "the target cell overlaps the body; no self-placement is performed", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    const inventory = inventoryCounts(before);
    if (inventory === null) {
      return finish("blocked", "inventory_unreadable", "the inventory cannot confirm the material budget", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    if ((inventory.get(item) ?? 0) < 1) {
      return finish("blocked", "missing_item", `no ${item} is in the inventory; no crafting or retrieval is attempted`, {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }

    const blockedBeforePlace = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
    if (blockedBeforePlace !== null) {
      return finish(blockedBeforePlace.status, blockedBeforePlace.stopReason, "placeBlock stopped before the placement dispatch", {
        beforeBlock: targetFact.block, placedBlock: null, consumed: null,
      }, before);
    }
    if ((request.authorization.maxActions ?? 2) >= 2 && typeof deps.body.actions.walkWaypoints === "function") {
      const center = placementClearanceCenter(deps.body, before, position, bareItem);
      if (center !== null) {
        const alignReceipt = await deps.body.actions.walkWaypoints({
          waypoints: [center],
          maxDurationMs: 1_500,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(alignReceipt));
        const alignment = mapActionReceiptStatus(alignReceipt);
        const blockedAfterAlign = dispatchBlocker(context, request.signal, undefined, true);
        const stopped = alignment.status === "cancelled" || alignment.status === "unknown" ? alignment : blockedAfterAlign;
        if (stopped !== null) {
          return finish(stopped.status, stopped.stopReason, `placeBlock stopped during in-cell clearance: ${alignReceipt.summary}`, {
            beforeBlock: targetFact.block, placedBlock: null, consumed: null,
          }, stopped.status === "unknown" ? null : deps.body.captureSnapshot());
        }
      }
    }
    const sneak = request.sneak ?? (isInteractivePlaceSupport(supportFact.block) ? true : undefined);
    const receipt = await deps.body.actions.placeCell({
      position,
      item,
      support,
      face,
      expectedPlacedBlock,
      ...(sneak === undefined ? {} : { sneak }),
      ...(request.inventorySlot === undefined ? {} : { inventorySlot: request.inventorySlot }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(receipt));
    const after = receipt.status === "unknown" ? null : deps.body.captureSnapshot();
    const readback =
      after === null
        ? null
        : deps.body.readBlocks([position]).facts[0];
    const placed =
      readback !== null &&
      readback.status === "observed" &&
      readback.block === expectedPlacedBlock;
    const consumed = consumedOf(receipt, item);
    if (receipt.status === "cancelled") {
      return finish("cancelled", receipt.stopReason ?? "aborted", "placeBlock was cancelled", {
        beforeBlock: targetFact.block, placedBlock: readback?.block ?? null, consumed,
      }, after);
    }
    if (actionIsUnknown(receipt)) {
      return finish("unknown", receipt.stopReason ?? "placement_unknown", "the placement effect is unknown", {
        beforeBlock: targetFact.block, placedBlock: placed ? readback.block : null, consumed,
      }, after);
    }
    if (!placed) {
      return finish(
        receipt.status === "rejected" ? "rejected" : "partial",
        receipt.stopReason ?? "placement_not_read_back",
        "the requested block was not read back at the exact target",
        { beforeBlock: targetFact.block, placedBlock: readback?.block ?? null, consumed },
        after
      );
    }
    if (deps.spatial !== undefined) {
      try {
        const sampled = deps.body.captureSnapshot({
          sampleCells: [position, support],
        });
        await deps.spatial.ingestSnapshot(sampled);
      } catch {
        // Best-effort spatial update.
      }
    }
    return finish("completed", null, "placeBlock read back the requested block at the exact target", {
      beforeBlock: targetFact.block, placedBlock: readback.block, consumed,
    }, after);
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { beforeBlock: null, placedBlock: null, consumed: null },
      before
    );
  }
}

export async function placeTorch(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftPlaceTorchRequest & { readonly sneak?: boolean }
): Promise<MinecraftPlaceTorchResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      alreadySatisfied: boolean;
      placed: boolean;
      consumed: number | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftPlaceTorchResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
      }),
      position: request.position,
      alreadySatisfied: fields.alreadySatisfied,
      placed: fields.placed,
      consumed: fields.consumed,
    });
  }

  try {
    assertBlockPosition(request.position, "position");
    const rawSupport = request.support;
    const rawFace = request.face;
    if (rawSupport !== undefined) {
      assertBlockPosition(rawSupport, "support");
    }
    if (rawFace !== undefined && !FACES.has(rawFace)) {
      throw new TypeError("face must be up, down, north, south, east or west");
    }
    const resolvedPair = resolveOptionalSupportAndFace(
      request.position,
      rawSupport,
      rawFace as MinecraftBlockFace | undefined
    );
    if (!resolvedPair.ok) {
      throw new TypeError(`support ${resolvedPair.reason}`);
    }
    const support = resolvedPair.hasPair ? resolvedPair.support : undefined;
    const face = resolvedPair.hasPair ? resolvedPair.face : undefined;
    const hasSupport = resolvedPair.hasPair;
    const hasFace = resolvedPair.hasPair;
    if (!authorizationChecked(request.authorization)) {
      return finish("rejected", "edit_authorization_required", "placeTorch requires authorization.edit === true", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, null);
    }
    if (request.authorization.maxActions !== undefined) {
      boundedInteger(request.authorization.maxActions, "authorization.maxActions", 1, 128, 1);
    }
    before = deps.body.captureSnapshot();
    const torchCandidates: readonly {
      readonly support: MinecraftBlockPosition;
      readonly face: "up" | "north" | "south" | "east" | "west";
    }[] = [
      { support: { x: request.position.x, y: request.position.y - 1, z: request.position.z }, face: "up" },
      { support: { x: request.position.x, y: request.position.y, z: request.position.z + 1 }, face: "north" },
      { support: { x: request.position.x, y: request.position.y, z: request.position.z - 1 }, face: "south" },
      { support: { x: request.position.x - 1, y: request.position.y, z: request.position.z }, face: "east" },
      { support: { x: request.position.x + 1, y: request.position.y, z: request.position.z }, face: "west" },
    ];
    const targetFact = hasSupport
      ? deps.body.readBlocks([request.position, support!]).facts[0]
      : deps.body.readBlocks([request.position]).facts[0];
    if (targetFact.status !== "observed") {
      return finish("blocked", "cell_not_observed", "the torch cell or support is not currently loaded", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    if (targetFact.block === "torch" || targetFact.block === "wall_torch" || targetFact.block === "soul_torch") {
      return finish("completed", "already_satisfied", "a torch is already present at the requested cell", {
        alreadySatisfied: true, placed: false, consumed: 0,
      }, before);
    }
    if (targetFact.block === null || !BODY_PASSABLE.has(targetFact.block) || LIQUID_BLOCKS.has(targetFact.block)) {
      return finish("blocked", "target_occupied", `the torch cell is ${targetFact.block ?? "unknown"}`, {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    const torchSupportHint = (): string => {
      const neighborFacts = deps.body.readBlocks(torchCandidates.map((c) => c.support)).facts;
      const valid = torchCandidates
        .filter((c, idx) => {
          const fact = neighborFacts[idx];
          return fact !== undefined && isTorchSupport(fact, c.face);
        })
        .slice(0, 3)
        .map((c) => `support=(${c.support.x},${c.support.y},${c.support.z}) face=${c.face}`);
      return valid.length > 0 ? ` (valid solid supports: ${valid.join("; ")})` : "";
    };

    const attempts: Array<{
      readonly support: MinecraftBlockPosition;
      readonly face: "up" | "down" | "north" | "south" | "east" | "west";
      readonly supportName: string | null;
    }> = [];
    if (hasSupport && hasFace) {
      const supportFact = deps.body.readBlocks([support!]).facts[0];
      if (supportFact.status !== "observed") {
        return finish("blocked", "cell_not_observed", "the torch cell or support is not currently loaded", {
          alreadySatisfied: false, placed: false, consumed: null,
        }, before);
      }
      if (face === "down") {
        return finish(
          "blocked",
          "support_missing",
          `torches cannot attach to a ceiling (face "down"); use floor face "up" or a wall face${torchSupportHint()}`,
          { alreadySatisfied: false, placed: false, consumed: null },
          before
        );
      }
      if (!isPlacementSupport(supportFact)) {
        return finish(
          "blocked",
          "support_missing",
          `the torch reference cell (${support!.x},${support!.y},${support!.z}) is ${supportFact.block ?? "not solid"}, not an observed solid support${torchSupportHint()}`,
          { alreadySatisfied: false, placed: false, consumed: null },
          before
        );
      }
      if (!isTorchSupport(supportFact, face!)) {
        return finish(
          "blocked",
          "support_missing",
          `the torch support cell (${support!.x},${support!.y},${support!.z}) is ${supportFact.block}, which cannot support a ${face === "up" ? "floor" : "wall"} torch in Minecraft${torchSupportHint()}`,
          { alreadySatisfied: false, placed: false, consumed: null },
          before
        );
      }
      attempts.push({ support: support!, face: face!, supportName: supportFact.block });
    } else {
      const neighborFacts = deps.body.readBlocks(torchCandidates.map((c) => c.support)).facts;
      for (let idx = 0; idx < torchCandidates.length; idx += 1) {
        const candidate = torchCandidates[idx]!;
        const fact = neighborFacts[idx];
        if (fact !== undefined && isTorchSupport(fact, candidate.face)) {
          attempts.push({ ...candidate, supportName: fact.block });
        }
      }
      if (attempts.length === 0) {
        const belowFact = neighborFacts[0];
        const belowNote =
          belowFact?.status === "observed"
            ? ` (below (${request.position.x},${request.position.y - 1},${request.position.z}) is ${belowFact.block ?? "unknown"})`
            : "";
        return finish(
          "blocked",
          "support_missing",
          `no observed solid floor or wall support adjacent to (${request.position.x},${request.position.y},${request.position.z})${belowNote}`,
          { alreadySatisfied: false, placed: false, consumed: null },
          before
        );
      }
    }
    const inventory = inventoryCounts(before);
    if (inventory === null) {
      return finish("blocked", "inventory_unreadable", "the inventory cannot confirm a torch", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    if ((inventory.get("torch") ?? 0) < 1) {
      return finish("blocked", "missing_item", "no torch is in the inventory; no crafting is attempted", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    const blockedBeforeTorch = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
    if (blockedBeforeTorch !== null) {
      return finish(blockedBeforeTorch.status, blockedBeforeTorch.stopReason, "placeTorch stopped before the placement dispatch", {
        alreadySatisfied: false, placed: false, consumed: null,
      }, before);
    }
    const placeAttempt = (attempt: (typeof attempts)[number]) => {
      const sneak = request.sneak ?? (isInteractivePlaceSupport(attempt.supportName) ? true : undefined);
      return deps.body.actions.placeCell({
        position: request.position,
        item: "torch",
        support: attempt.support,
        face: attempt.face,
        expectedPlacedBlock: attempt.face === "up" ? "torch" : "wall_torch",
        ...(sneak === undefined ? {} : { sneak }),
        ...(request.inventorySlot === undefined ? {} : { inventorySlot: request.inventorySlot }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
    };
    let usedSupport = attempts[0]!.support;
    let receipt = await placeAttempt(attempts[0]!);
    actions.push(actionRef(receipt));
    for (const attempt of attempts.slice(1)) {
      if (
        receipt.status !== "rejected" ||
        receipt.sdkOutcome !== "not_invoked" ||
        receipt.stopReason !== "support_face_not_visible"
      ) {
        break;
      }
      usedSupport = attempt.support;
      receipt = await placeAttempt(attempt);
      actions.push(actionRef(receipt));
    }
    const after =
      receipt.status === "unknown" && receipt.stopReason !== "unexpected_block"
        ? null
        : deps.body.captureSnapshot();
    const readback = after === null ? null : deps.body.readBlocks([request.position]).facts[0];
    const placed =
      readback !== null &&
      readback.status === "observed" &&
      (readback.block === "torch" || readback.block === "wall_torch");
    const consumed = consumedOf(receipt, "torch");
    if (receipt.status === "cancelled") {
      return finish("cancelled", receipt.stopReason ?? "aborted", "placeTorch was cancelled", {
        alreadySatisfied: false, placed: false, consumed,
      }, after);
    }
    if (actionIsUnknown(receipt) && !placed) {
      const receiptDetail =
        typeof receipt.summary === "string" && receipt.summary.trim().length > 0
          ? ` (${receipt.summary.trim()})`
          : "";
      return finish("unknown", receipt.stopReason ?? "placement_unknown", `the torch placement effect is unknown${receiptDetail}`, {
        alreadySatisfied: false, placed, consumed,
      }, after);
    }
    if (!placed) {
      const detail =
        typeof receipt.summary === "string" && receipt.summary.trim().length > 0
          ? `${receipt.summary.trim()} (no torch was read back at the exact cell)`
          : "no torch was read back at the exact cell";
      return finish(
        receipt.status === "rejected" ? "rejected" : "partial",
        receipt.stopReason ?? "torch_not_read_back",
        detail,
        {
          alreadySatisfied: false,
          placed: false,
          consumed,
        },
        after
      );
    }
    if (deps.spatial !== undefined) {
      try {
        const sampled = deps.body.captureSnapshot({
          sampleCells: [request.position, usedSupport],
        });
        await deps.spatial.ingestSnapshot(sampled);
      } catch {
        // Best-effort spatial update.
      }
    }
    return finish("completed", null, "placeTorch read back a torch at the exact cell", {
      alreadySatisfied: false, placed: true, consumed,
    }, after);
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { alreadySatisfied: false, placed: false, consumed: null },
      before
    );
  }
}

/* --------------------------------------------------------- tool requirement */

export function toolRequirement(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftToolRequirementRequest
): MinecraftToolRequirementResult {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  try {
    assertBlockPosition(request.position, "position");
    before = deps.body.captureSnapshot();
    const fact: MinecraftBlockReadFact = deps.body.readBlocks([request.position]).facts[0];
    const held = heldItemOf(before);
    const required =
      fact.status === "observed" && fact.block !== null && !AIR_BLOCKS.has(fact.block)
        ? toolRequirementFor(fact.block)
        : null;
    const satisfied =
      required === null
        ? null
        : !held.known
          ? null
          : held.item === null
            ? required.toolClass === "none"
            : heldMatchesToolRequirement(held.item.name, required);
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: fact.status === "observed" ? "completed" : "blocked",
        stopReason: fact.status === "observed" ? null : `block_${fact.status}`,
        summary:
          fact.status === "observed"
            ? `tool requirement facts for ${fact.block ?? "unknown"}`
            : `the target cell is ${fact.status}; no requirement is reported`,
        beforeCaptureId: before.captureId,
        afterCaptureId: before.captureId,
        actions: [],
        ...(fact.diagnostic === undefined ? {} : { diagnostics: [fact.diagnostic] }),
      }),
      position: request.position,
      block: fact.block,
      required,
      heldItem: held.item?.name ?? null,
      heldItemKnown: held.known,
      satisfied,
    });
  } catch (error) {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status: "rejected",
        stopReason: "invalid_input",
        summary: error instanceof Error ? error.message : String(error),
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: before?.captureId ?? null,
        actions: [],
      }),
      position: request.position,
      block: null,
      required: null,
      heldItem: null,
      heldItemKnown: false,
      satisfied: null,
    });
  }
}

function needsPillarCentering(
  body: MinecraftCapabilityDependencies["body"],
  feet: MinecraftCapabilityVec3,
  cell: MinecraftBlockPosition
): boolean {
  // Match pillarStep's padded hitbox, including flush ceiling edges.
  const overlappedCells = (coordinate: number) =>
    [...new Set([Math.floor(coordinate - 0.305), Math.floor(coordinate + 0.305)])];
  const zs = overlappedCells(feet.z);
  const corners = overlappedCells(feet.x).flatMap((x) =>
    zs.filter((z) => x !== cell.x || z !== cell.z).map((z) => ({ x, y: cell.y + 2, z }))
  );
  if (corners.length === 0) return false;

  const [floor, target, head, headroom, ...adjacent] = body.readBlocks([
    { ...cell, y: cell.y - 1 },
    cell,
    { ...cell, y: cell.y + 1 },
    { ...cell, y: cell.y + 2 },
    ...corners,
  ]).facts;
  const isSolid = (fact: MinecraftBlockReadFact) => {
    if (fact.block === null || !isSupportBlock(fact) || FLUID_BLOCKS.has(fact.block)) return false;
    const properties = Object.fromEntries(
      Object.entries(fact.properties ?? {}).map(([key, value]) => [key, String(value)])
    );
    const shape = minecraftCollisionShapeProvider.resolve(
      { name: fact.block, properties },
      fact.position,
      { cell: (x, y, z) => ({ pos: { x, y, z }, kind: "unobserved" }) }
    );
    return shape.kind === "shape" && shape.shape.boxes.length > 0;
  };
  return (
    target.status === "observed" && target.block !== null &&
    REPLACEABLE_BLOCKS.has(target.block) && !FLUID_BLOCKS.has(target.block) &&
    [head, headroom].every((fact) => fact.status === "observed" && AIR_BLOCKS.has(fact.block ?? "")) &&
    isSolid(floor) && adjacent.some(isSolid)
  );
}

export async function pillar(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftPillarRequest
): Promise<MinecraftPillarResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];
  const placedCells: MinecraftBlockPosition[] = [];
  let totalConsumed: number | null = 0;

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      item: string;
      requestedSteps: number;
      endPosition: MinecraftCapabilityVec3 | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftPillarResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      item: fields.item,
      requestedSteps: fields.requestedSteps,
      stepsCompleted: placedCells.length,
      placedCells: Object.freeze([...placedCells]),
      endPosition: fields.endPosition,
      consumed: totalConsumed,
    });
  }

  try {
    const item = nonEmptyString(request.item, "item");
    const steps = boundedInteger(request.steps, "steps", 1, 4, 1);
    if (isNonPlaceableToolItem(item)) {
      return finish(
        "rejected",
        "non_placeable_item",
        `${item} is a tool/equipment item, not a placeable solid block; block.pillar places solid blocks under your feet to elevate you (it does not mine upward — pass a solid block such as cobblestone/dirt, or use block.mine/block.excavate to dig upward)`,
        { item, requestedSteps: steps, endPosition: null },
        null
      );
    }
    if (!authorizationChecked(request.authorization)) {
      return finish(
        "rejected",
        "edit_authorization_required",
        "pillar requires authorization.edit === true",
        { item, requestedSteps: steps, endPosition: null },
        null
      );
    }
    const maxActions = boundedInteger(
      request.authorization.maxActions,
      "authorization.maxActions",
      1,
      16,
      steps * 2
    );
    if (typeof deps.body.actions.pillarStep !== "function") {
      return finish(
        "unavailable",
        "pillar_unsupported",
        "the action port does not expose pillarStep",
        { item, requestedSteps: steps, endPosition: null },
        null
      );
    }
    before = deps.body.captureSnapshot();
    const startFeet = feetOf(before);
    if (startFeet === null) {
      return finish(
        "blocked",
        "position_unreadable",
        "pillar needs a measured start position",
        { item, requestedSteps: steps, endPosition: null },
        before
      );
    }
    const inv = inventoryCounts(before);
    if (inv === null) {
      return finish(
        "blocked",
        "inventory_unreadable",
        "the inventory cannot confirm the material budget",
        { item, requestedSteps: steps, endPosition: startFeet },
        before
      );
    }
    if ((inv.get(item) ?? 0) < 1) {
      return finish(
        "blocked",
        "missing_item",
        `no ${item} is in the inventory; no crafting or substitution is attempted`,
        { item, requestedSteps: steps, endPosition: startFeet },
        before
      );
    }

    let lastSnap: MinecraftObservationSnapshot = before;
    for (let step = 1; step <= steps; step += 1) {
      if (actions.length >= maxActions) {
        return finish(
          placedCells.length > 0 ? "partial" : "blocked",
          "action_budget",
          `pillar stopped at action budget after ${placedCells.length}/${steps} step(s)`,
          { item, requestedSteps: steps, endPosition: feetOf(lastSnap) },
          lastSnap
        );
      }
      const blocked = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
      if (blocked !== null) {
        return finish(
          blocked.status,
          blocked.stopReason,
          `pillar stopped before step ${step}`,
          { item, requestedSteps: steps, endPosition: feetOf(lastSnap) },
          lastSnap
        );
      }
      const stepFeet = feetOf(lastSnap);
      const centerCell: MinecraftBlockPosition | null =
        stepFeet === null
          ? null
          : {
              x: Math.floor(stepFeet.x),
              y: Math.floor(stepFeet.y + 0.15),
              z: Math.floor(stepFeet.z),
            };
      if (
        stepFeet !== null && centerCell !== null && booleanValue(lastSnap, "self.on_ground") === true &&
        actions.length + 1 < maxActions && deps.body.actions.walkWaypoints !== undefined &&
        needsPillarCentering(deps.body, stepFeet, centerCell)
      ) {
        const move = await deps.body.actions.walkWaypoints({
          waypoints: [{ x: centerCell.x + 0.5, y: centerCell.y, z: centerCell.z + 0.5 }],
          maxDurationMs: 1_000,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(move));
        const blocker = dispatchBlocker(context, request.signal, undefined, true);
        if (blocker !== null || move.status === "cancelled") {
          const status = blocker?.status ?? "cancelled";
          const after = blocker?.stopReason === "scope_changed" ? null : deps.body.captureSnapshot();
          return finish(
            status === "cancelled" && placedCells.length > 0 ? "partial" : status,
            blocker?.stopReason ?? move.stopReason ?? "aborted",
            `pillar stopped while centering before step ${step}`,
            { item, requestedSteps: steps, endPosition: after === null ? null : feetOf(after) },
            after
          );
        }
        lastSnap = deps.body.captureSnapshot();
        const measured = feetOf(lastSnap);
        if (measured === null || !sameCell(measured, centerCell)) {
          return finish(
            placedCells.length > 0 ? "partial" : "blocked",
            measured === null ? "position_unreadable" : "standing_cell_changed",
            `pillar could not confirm the original standing cell after centering before step ${step}`,
            { item, requestedSteps: steps, endPosition: measured },
            lastSnap
          );
        }
      }
      const receipt = await deps.body.actions.pillarStep({
        item,
        ...(request.inventorySlot === undefined ? {} : { inventorySlot: request.inventorySlot }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      actions.push(actionRef(receipt));
      const stepConsumed = consumedOf(receipt, item);
      if (stepConsumed === null) totalConsumed = null;
      else if (totalConsumed !== null) totalConsumed += stepConsumed;

      lastSnap = receipt.status === "unknown" ? lastSnap : deps.body.captureSnapshot();
      const endPos = feetOf(lastSnap);
      if (receipt.status === "cancelled") {
        return finish(
          placedCells.length > 0 ? "partial" : "cancelled",
          receipt.stopReason ?? "aborted",
          `pillar was cancelled after ${placedCells.length}/${steps} step(s)`,
          { item, requestedSteps: steps, endPosition: endPos },
          lastSnap
        );
      }
      if (receipt.status !== "completed") {
        const failStatus: MinecraftCapabilityStatus =
          placedCells.length > 0
            ? "partial"
            : mapActionReceiptStatus(receipt).status;
        const waterPillarNote =
          booleanValue(lastSnap, "self.in_water") === true &&
          (booleanValue(lastSnap, "self.on_ground") === false ||
            receipt.stopReason === "not_grounded" ||
            receipt.stopReason === "support_not_solid")
            ? '; note: player is floating in water — block.pillar requires solid footing; use move.swim (mode: "surface" | "dry_shore") to surface'
            : "";
        let headroomContextNote = "";
        if (receipt.stopReason === "headroom_blocked" && endPos !== null) {
          const fx = Math.floor(endPos.x);
          const fy = Math.floor(endPos.y);
          const fz = Math.floor(endPos.z);
          const overheadFacts = deps.body.readBlocks([
            { x: fx, y: fy + 2, z: fz },
            { x: fx, y: fy + 3, z: fz },
            { x: fx, y: fy + 4, z: fz },
            { x: fx, y: fy + 5, z: fz },
          ]).facts;
          let solidOverhead = 0;
          for (const fact of overheadFacts) {
            if (fact.status === "observed" && fact.block !== null && !isPassableBlock(fact) && !FLUID_BLOCKS.has(stripBlockNamespace(fact.block))) {
              solidOverhead += 1;
            } else {
              break;
            }
          }
          const overheadPart =
            solidOverhead >= 4
              ? `; overhead_solid>=4 blocks above (${fx},${fy},${fz})`
              : solidOverhead >= 2
                ? `; overhead_solid=${solidOverhead} block(s) above (${fx},${fy},${fz})`
                : "";
          const pillarProfile = buildExcavateLocalProfile(
            (cells) => deps.body.readBlocks(cells),
            endPos,
            "N"
          );
          const profilePart =
            pillarProfile === undefined
              ? ""
              : `; localProfile: ${formatCardinalLocalProfile(pillarProfile)}`;
          headroomContextNote = `${overheadPart}${profilePart}`;
        }
        return finish(
          failStatus,
          receipt.stopReason ?? "pillar_failed",
          `${receipt.summary || `pillar failed on step ${step}/${steps}`}${waterPillarNote}${headroomContextNote}`,
          { item, requestedSteps: steps, endPosition: endPos },
          lastSnap
        );
      }
      const placed = receipt.observedEffects.find((effect) => effect.kind === "block.identity" && isRecord(effect.observed) && effect.observed.position !== undefined)?.observed;
      const stepCell = (isRecord(placed) ? finiteVec3(placed.position) : null) ?? centerCell;
      if (stepCell !== null) {
        placedCells.push(stepCell);
        if (deps.spatial !== undefined) {
          try {
            const sampled = deps.body.captureSnapshot({ sampleCells: [stepCell] });
            await deps.spatial.ingestSnapshot(sampled);
          } catch {
            // Best-effort spatial update.
          }
        }
      }
    }

    const endPos = feetOf(lastSnap);
    return finish(
      "completed",
      null,
      `pillar completed ${placedCells.length}/${steps} step(s) with ${item}${endPos === null ? "" : `; position=(${endPos.x.toFixed(1)},${endPos.y.toFixed(1)},${endPos.z.toFixed(1)})`}`,
      { item, requestedSteps: steps, endPosition: endPos },
      lastSnap
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { item: typeof request.item === "string" ? request.item : "", requestedSteps: 1, endPosition: null },
      before
    );
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function diffPositiveInventory(
  before: ReadonlyMap<string, number> | null,
  after: ReadonlyMap<string, number> | null
): Readonly<Record<string, number>> {
  if (before === null || after === null) return Object.freeze({});
  const gained: Record<string, number> = {};
  for (const [item, count] of after.entries()) {
    const delta = count - (before.get(item) ?? 0);
    if (delta > 0) gained[item] = delta;
  }
  return Object.freeze(gained);
}

const GATHER_HARVESTABLE_CROPS: ReadonlySet<string> = new Set([
  "wheat",
  "carrots",
  "potatoes",
  "beetroots",
  "nether_wart",
  "sweet_berry_bush",
  "cocoa",
  "pitcher_crop",
  "torchflower",
  "sugar_cane",
  "bamboo",
  "cactus",
  "melon",
  "pumpkin",
  "kelp",
  "kelp_plant",
  "cave_vines",
  "cave_vines_plant",
]);

function naturalRockGatherHint(bareBlock: string): string {
  if (bareBlock === "cobblestone") {
    return '; note: natural rock is "stone" (mining stone drops cobblestone)';
  }
  if (bareBlock === "cobbled_deepslate") {
    return '; note: natural rock is "deepslate" (mining deepslate drops cobbled_deepslate)';
  }
  return "";
}

const COMMON_MINED_BLOCK_DROPS: Readonly<Record<string, string>> = Object.freeze({
  stone: "cobblestone",
  deepslate: "cobbled_deepslate",
  coal_ore: "coal",
  deepslate_coal_ore: "coal",
  iron_ore: "raw_iron",
  deepslate_iron_ore: "raw_iron",
  copper_ore: "raw_copper",
  deepslate_copper_ore: "raw_copper",
  gold_ore: "raw_gold",
  deepslate_gold_ore: "raw_gold",
  lapis_ore: "lapis_lazuli",
  deepslate_lapis_ore: "lapis_lazuli",
  redstone_ore: "redstone",
  deepslate_redstone_ore: "redstone",
  diamond_ore: "diamond",
  deepslate_diamond_ore: "diamond",
  emerald_ore: "emerald",
  deepslate_emerald_ore: "emerald",
  nether_quartz_ore: "quartz",
  nether_gold_ore: "gold_nugget",
  cave_vines: "glow_berries",
  cave_vines_plant: "glow_berries",
});

function expectedGatherDropItem(block: string): string {
  const bare = block.replace(/^minecraft:/, "");
  return COMMON_MINED_BLOCK_DROPS[bare] ?? bare;
}

const MATURE_CROP_AGE = new Map([
  ["wheat", 7],
  ["carrots", 7],
  ["potatoes", 7],
  ["beetroots", 3],
  ["nether_wart", 3],
  ["sweet_berry_bush", 3],
  ["cocoa", 2],
  ["pitcher_crop", 4],
]);

/** Objective MC Java 1.20.1 drop facts when breaking an age-staged crop before maturity. */
const IMMATURE_CROP_DROP_FACT: ReadonlyMap<string, string> = new Map([
  ["wheat", "immature wheat (age < 7) drops only wheat_seeds and 0 wheat when broken"],
  ["beetroots", "immature beetroots (age < 3) drop only beetroot_seeds and 0 beetroot when broken"],
  ["carrots", "immature carrots (age < 7) drop only 1 carrot (no harvest yield gain) when broken"],
  ["potatoes", "immature potatoes (age < 7) drop only 1 potato (no harvest yield gain) when broken"],
  ["nether_wart", "immature nether_wart (age < 3) drops only 1 nether_wart (no harvest yield gain) when broken"],
  ["cocoa", "immature cocoa (age < 2) drops only 1 cocoa_beans (no harvest yield gain) when broken"],
  ["pitcher_crop", "immature pitcher_crop (age < 4) drops only pitcher_pod and 0 pitcher_plant when broken"],
  ["sweet_berry_bush", "immature sweet_berry_bush (age < 3) drops 0 sweet_berries at age 0-1 and 1-2 at age 2 when broken"],
]);

function cropAge(fact: MinecraftBlockReadFact): number {
  const age = fact.properties?.age;
  return typeof age === "number" || (typeof age === "string" && age.trim() !== "")
    ? Number(age)
    : NaN;
}

export async function gather(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftGatherRequest
): Promise<MinecraftGatherResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  let requestedCount = 1;
  let beforeInv: ReadonlyMap<string, number> | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];
  const minedCells: MinecraftBlockPosition[] = [];
  let minedImmatureCount = 0;
  let gatherCropMaxAge: number | undefined;
  let gatherBareBlock = "";
  const vacatedSupportCells: MinecraftBlockPosition[] = [];
  const vacatedSupportKeys = new Set<string>();
  const heldItemsUsed = new Set<string>();
  const unmatchedToolsUsed = new Set<string>();
  let required: ReturnType<typeof toolRequirementFor> = null;
  let unmatchedDigDurationMs = 0;
  let unmatchedCount = 0;
  let totalNonMatchingWear = 0;
  let overTierWearCount = 0;
  let overTierBlocksCount = 0;
  let overTierToolName: string | null = null;
  let overTierHeldTier: HighTierPickaxeName | null = null;
  let overTierMinTier: LowTierPickaxeName | null = null;
  let failedDropPickups = 0;
  let lastPickupStopReason: string | null = null;
  const gatherToolRolloverNotes: string[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: { block: string; requestedCount: number },
    after: MinecraftObservationSnapshot | null
  ): MinecraftGatherResult {
    const afterInv = after === null ? null : inventoryCounts(after);
    const collectedItems = diffPositiveInventory(beforeInv, afterInv);
    if (minedCells.length > 0) {
      const heldLabel = [...heldItemsUsed].join(", ");
      const collectedLabel = Object.entries(collectedItems).map(([name, delta]) => `${name} +${delta}`).join(", ");
      const detail = summary === "" ? "" : `; ${summary}`;
      summary = `gather mined ${minedCells.length}/${fields.requestedCount} ${fields.block} with ${heldLabel} (collected: ${collectedLabel || "none"})${detail}`;
      const shearsNote = heldItemsUsed.has("shears") ? shearsHarvestNote(fields.block) : null;
      if (shearsNote !== null) {
        diagnostics.push(shearsNote);
        summary += `; ${shearsNote}`;
      }
      if (minedImmatureCount > 0 && gatherCropMaxAge !== undefined) {
        const dropFact = IMMATURE_CROP_DROP_FACT.get(gatherBareBlock);
        const immatureMinedNote =
          `${minedImmatureCount} of ${minedCells.length} mined ${fields.block} ${minedImmatureCount === 1 ? "was" : "were"} immature (age < ${gatherCropMaxAge})` +
          (dropFact === undefined ? "" : `; ${dropFact}`);
        diagnostics.push(immatureMinedNote);
        summary += `; ${immatureMinedNote}`;
      }
      if (unmatchedCount > 0 && stopReason !== "tool_requirement_unmet") {
        const candidates = after === null || required === null ? [] : Array.from({ length: 36 }, (_, index) => 9 + index)
          .flatMap((slot) => {
            const { item } = inventorySlotOf(after, slot);
            return item === null ? [] : [{ name: item.name, slot }];
          });
        const observedInventoryTools = required === null ? [] : matchingInventoryTools(candidates, required);
        const toolClass = required?.toolClass;
        if (totalNonMatchingWear > 0 || toolClass === "axe" || observedInventoryTools.length > 0) {
          const unmatchedLabels = [...unmatchedToolsUsed].join(", ");
          const speedNote = totalNonMatchingWear > 0
            ? `non-matching ${unmatchedLabels} mined at bare-hand speed and cost ${totalNonMatchingWear} durability across ${unmatchedCount} ${unmatchedCount === 1 ? "block" : "blocks"} without speed benefit (pass tool: { item: "empty" } to avoid tool wear)`
            : `mined with ${unmatchedLabels} at bare-hand speed`;
          const timingNote = unmatchedDigDurationMs >= 100
            ? `; avg ${(unmatchedDigDurationMs / unmatchedCount / 1_000).toFixed(1)}s/block`
            : "";
          let toolEfficiencyNote = `${speedNote}${timingNote}`;
          if (toolClass !== undefined) {
            const inventoryNote = observedInventoryTools.length > 0
              ? `${toolClass} in inventory: ${observedInventoryTools.map(({ name, slot }) => `${name} slot ${slot}`).join(", ")} — omitting tool keeps self.held_item; pass tool: { item, inventorySlot } or call item.equip`
              : `no ${toolClass} observed in inventory`;
            toolEfficiencyNote += `; effective tool class: ${toolClass}; ${inventoryNote}`;
          }
          diagnostics.push(toolEfficiencyNote);
          summary += `; ${toolEfficiencyNote}`;
        }
      }
      if (
        overTierWearCount > 0 &&
        overTierToolName !== null &&
        overTierHeldTier !== null &&
        overTierMinTier !== null &&
        stopReason !== "tool_requirement_unmet" &&
        after !== null
      ) {
        const overTierNote = formatOverTierPickaxeWearFact({
          toolName: overTierToolName,
          heldTier: overTierHeldTier,
          minimumTier: overTierMinTier,
          wearCount: overTierWearCount,
          blockScope: `${overTierBlocksCount} ${fields.block} block(s)`,
          ...readSnapshotToolDurability(after, overTierToolName),
          lowerTierPickaxes: formatLowerTierPickaxes(
            readSnapshotPickaxeCandidates(after),
            overTierHeldTier,
            overTierMinTier
          ),
        });
        if (overTierNote !== null) {
          diagnostics.push(overTierNote);
          summary += `; ${overTierNote}`;
        }
      }
      if (gatherToolRolloverNotes.length > 0) {
        for (const note of gatherToolRolloverNotes) {
          diagnostics.push(note);
        }
        summary += `; ${gatherToolRolloverNotes.join("; ")}`;
      }
      if (
        request.tool?.inventorySlot !== undefined &&
        request.tool.item !== "empty" &&
        after !== null
      ) {
        const heldRaw = jsonValue(after, "self.held_item", "minecraft.inventory_slot.v1");
        const effectivePinnedSlot =
          isRecord(heldRaw) &&
          heldRaw.name === request.tool.item &&
          typeof heldRaw.slot === "number"
            ? heldRaw.slot
            : request.tool.inventorySlot;
        const lowerPlainNote = formatLowerDurabilityPlainToolsFact(
          after,
          request.tool.item,
          effectivePinnedSlot
        );
        if (lowerPlainNote !== null) {
          diagnostics.push(lowerPlainNote);
          summary += `; note: ${lowerPlainNote}`;
        }
      }
    }
    if (
      minedCells.length > 0 && failedDropPickups > 0 &&
      beforeInv !== null && afterInv !== null && Object.keys(collectedItems).length === 0
    ) {
      diagnostics.push(`${failedDropPickups} observed drop(s) could not be reached for pickup (${lastPickupStopReason})`);
      summary += `; ${failedDropPickups} nearby drop(s) not collected (${lastPickupStopReason})`;
    }
    if (vacatedSupportCells.length > 0) {
      summary += `; vacated support: ${vacatedSupportCells.slice(0, 6)
        .map(({ x, y, z }) => `(${x},${y},${z})`).join(", ")}`;
      if (vacatedSupportCells.length > 6) {
        summary += ` (+${vacatedSupportCells.length - 6} more)`;
      }
    }
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      block: fields.block,
      requestedCount: fields.requestedCount,
      minedCount: minedCells.length,
      minedCells: Object.freeze([...minedCells]),
      vacatedSupportCells: Object.freeze(vacatedSupportCells),
      collectedItems,
    });
  }

  try {
    const block = nonEmptyString(request.block, "block");
    const bareBlock = block.replace(/^minecraft:/, "").toLowerCase();
    const count = boundedInteger(request.count, "count", 1, 16, 1);
    requestedCount = count;
    required = toolRequirementFor(block);
    const toolClass = required?.toolClass;
    const reportClassMismatch = toolClass === "axe" || toolClass === "shovel" || toolClass === "hoe";
    const maxRadius = boundedInteger(request.maxRadius, "maxRadius", 1, 16, 10);
    gatherBareBlock = bareBlock;
    gatherCropMaxAge = MATURE_CROP_AGE.get(bareBlock);
    const maxAge = request.matureOnly === true ? gatherCropMaxAge : undefined;
    const requireBerries = request.matureOnly === true && isCaveVineBlock(bareBlock);
    // A fully grown torchflower is a different block without an age property.
    const skipTorchflowerCrop = request.matureOnly === true && bareBlock === "torchflower_crop";
    const collectDrops = request.collectDrops !== false;
    if (!authorizationChecked(request.authorization)) {
      return finish(
        "rejected",
        "edit_authorization_required",
        "gather requires authorization.edit === true",
        { block, requestedCount: count },
        null
      );
    }
    if (isProtectedEditBlock(bareBlock)) {
      return finish(
        "blocked",
        "protected_block",
        `block.gather will not bulk-mine protected structure/utility block ${block}; use block.mine at an explicit coordinate if you intentionally want to remove a specific block`,
        { block, requestedCount: count },
        null
      );
    }
    const maxActions = boundedInteger(
      request.authorization.maxActions,
      "authorization.maxActions",
      1,
      64,
      Math.min(64, count * 4)
    );

    const stopOnHostileDistance = validateStopOnHostileDistance(request.stopOnHostileDistance);
    before = deps.body.captureSnapshot();
    const hostileWatch = createHostileApproachWatch(stopOnHostileDistance, before);
    beforeInv = inventoryCounts(before);
    const startFeet = feetOf(before);
    if (startFeet === null) {
      return finish(
        "blocked",
        "position_unreadable",
        "gather needs a measured start position",
        { block, requestedCount: count },
        before
      );
    }

    const findCandidates = (center: MinecraftBlockPosition): readonly MinecraftBlockPosition[] => {
      if (typeof deps.body.findObservedBlocks === "function") {
        return deps.body.findObservedBlocks({
          block,
          center,
          maxRadius,
          maxResults: 48,
        });
      }
      // Fallback for unit-test mocks without findObservedBlocks: scan small local cube via readBlocks.
      const scanR = Math.min(maxRadius, 3);
      const positions: MinecraftBlockPosition[] = [];
      for (let dy = -1; dy <= 2; dy += 1) {
        for (let dx = -scanR; dx <= scanR; dx += 1) {
          for (let dz = -scanR; dz <= scanR; dz += 1) {
            positions.push({ x: center.x + dx, y: center.y + dy, z: center.z + dz });
          }
        }
      }
      const matches: { pos: MinecraftBlockPosition; distSq: number }[] = [];
      for (let i = 0; i < positions.length; i += 32) {
        const batch = positions.slice(i, i + 32);
        const read = deps.body.readBlocks(batch).facts;
        for (let j = 0; j < read.length; j += 1) {
          const fact = read[j]!;
          if (fact.status === "observed" && fact.block === block) {
            const p = batch[j]!;
            const dx = p.x - center.x;
            const dy = p.y - center.y;
            const dz = p.z - center.z;
            matches.push({ pos: p, distSq: dx * dx + dy * dy + dz * dz });
          }
        }
      }
      matches.sort((a, b) => a.distSq - b.distSq);
      return matches.map((m) => m.pos);
    };

    const skipped = new Set<string>();
    const skippedAgentPlaced = new Set<string>();
    const protectAgentPlaced = !GATHER_HARVESTABLE_CROPS.has(bareBlock);
    const cellKeyOf = (c: MinecraftBlockPosition): string => `${c.x},${c.y},${c.z}`;
    let lastSnap = before;
    let activeTool = request.tool;
    const unpinnedGatherToolItem =
      request.tool !== undefined &&
      request.tool.item !== "empty" &&
      request.tool.inventorySlot === undefined
        ? request.tool.item
        : null;
    let lastUnpinnedGatherToolCount: number | null = null;
    let lastBlockerReason: string | null = null;
    let lastBlockerMessage: string | null = null;
    let candidateFailures = 0;
    const maxCandidateFailures = 8;
    let travelSeq = 0;
    let pickupSeq = 0;

    while (minedCells.length < count) {
      if (actions.length >= maxActions) {
        return finish(
          minedCells.length > 0 ? "partial" : "blocked",
          "action_budget",
          "gather stopped at action budget",
          { block, requestedCount: count },
          lastSnap
        );
      }
      if (request.signal?.aborted) {
        return finish(
          minedCells.length > 0 ? "partial" : "cancelled",
          "aborted",
          "gather was cancelled",
          { block, requestedCount: count },
          deps.body.captureSnapshot()
        );
      }
      if (!capabilityScopeCurrent(context)) {
        return finish(
          "unknown",
          "scope_changed",
          "the environment changed during gather",
          { block, requestedCount: count },
          null
        );
      }
      const hostileHit = hostileWatch?.check(lastSnap) ?? null;
      if (hostileHit !== null) {
        return finish(
          minedCells.length > 0 ? "partial" : "blocked",
          "observed_hostile",
          `observed approaching hostile ${hostileHit.summary} (within stopOnHostileDistance=${hostileWatch!.maxDistance}m)`,
          { block, requestedCount: count },
          lastSnap
        );
      }

      const feet = feetOf(lastSnap);
      if (feet === null) {
        return finish(
          minedCells.length > 0 ? "partial" : "unknown",
          "position_unreadable",
          "the body position became unreadable during gather",
          { block, requestedCount: count },
          lastSnap
        );
      }
      const center: MinecraftBlockPosition = {
        x: Math.floor(feet.x),
        y: Math.floor(feet.y + 0.15),
        z: Math.floor(feet.z),
      };
      const eye: MinecraftCapabilityVec3 = { x: feet.x, y: feet.y + EYE_HEIGHT, z: feet.z };
      const observedCandidates = skipTorchflowerCrop ? [] : findCandidates(center)
        .filter((pos) => {
          const key = cellKeyOf(pos);
          if (skipped.has(key)) return false;
          if (
            protectAgentPlaced &&
            deps.spatial?.isCellAgentPlaced?.(context.scope.dimension, pos, bareBlock) === true
          ) {
            skippedAgentPlaced.add(key);
            return false;
          }
          return true;
        });
      const matureCandidates: MinecraftBlockPosition[] = [];
      let immatureCount = 0;
      const immatureAgeCounts = new Map<number, number>();
      if (maxAge !== undefined || requireBerries) {
        for (let i = 0; i < observedCandidates.length; i += MAX_BLOCK_READS) {
          const { facts } = deps.body.readBlocks(observedCandidates.slice(i, i + MAX_BLOCK_READS));
          for (const fact of facts) {
            if (fact.status !== "observed" || fact.block !== block) continue;
            if (requireBerries) {
              const berries = readCaveVineBerriesState(fact.properties);
              if (berries === true) matureCandidates.push(fact.position);
              else if (berries === false) immatureCount += 1;
            } else if (maxAge !== undefined) {
              const age = cropAge(fact);
              if (age === maxAge) matureCandidates.push(fact.position);
              else if (age < maxAge) {
                immatureCount += 1;
                if (Number.isInteger(age) && age >= 0) {
                  immatureAgeCounts.set(age, (immatureAgeCounts.get(age) ?? 0) + 1);
                }
              }
            }
          }
        }
      }
      const candidates = (maxAge === undefined && !requireBerries ? observedCandidates : matureCandidates)
        .sort((left, right) => {
          const leftCenter = { x: left.x + 0.5, y: left.y + 0.5, z: left.z + 0.5 };
          const rightCenter = { x: right.x + 0.5, y: right.y + 0.5, z: right.z + 0.5 };
          const leftDist = distance(eye, leftCenter);
          const rightDist = distance(eye, rightCenter);
          const leftInReach = distanceToBlockSurface(eye, left) <= GATHER_SURFACE_REACH ? 0 : 1;
          const rightInReach = distanceToBlockSurface(eye, right) <= GATHER_SURFACE_REACH ? 0 : 1;
          if (leftInReach !== rightInReach) return leftInReach - rightInReach;
          // Prefer trunk-base / eye-height targets (dy in 0..2) over high canopy
          // or deep pit blocks that tend to be occluded once walked beneath.
          const leftDy = left.y - center.y;
          const rightDy = right.y - center.y;
          const leftPenalty =
            leftDy >= 0 && leftDy <= 2 ? 0 : Math.abs(leftDy - 1) * 4;
          const rightPenalty =
            rightDy >= 0 && rightDy <= 2 ? 0 : Math.abs(rightDy - 1) * 4;
          return leftDist + leftPenalty - (rightDist + rightPenalty);
        });
      if (candidates.length === 0) {
        const status: MinecraftCapabilityStatus =
          minedCells.length > 0 ? "partial" : "blocked";
        if (skippedAgentPlaced.size > 0 && lastBlockerMessage === null) {
          const rockHint = naturalRockGatherHint(bareBlock);
          return finish(
            status,
            "self_built_blocks_skipped",
            `skipped ${skippedAgentPlaced.size} self-placed ${block} block(s) within ${maxRadius} blocks (block.gather does not bulk-dismantle player-built structures; use block.mine at an explicit coordinate to remove a specific block${rockHint})`,
            { block, requestedCount: count },
            lastSnap
          );
        }
        let spatialHint = "";
        if (
          minedCells.length === 0 &&
          lastBlockerMessage === null &&
          deps.spatial?.createScope !== undefined &&
          deps.spatial?.searchAnchors !== undefined
        ) {
          try {
            const scope = deps.spatial.createScope(context.scope.dimension);
            const remembered = await deps.spatial.searchAnchors(
              {
                scope,
                query: block,
                center: [feet.x, feet.y, feet.z],
                limit: 24,
              },
              {
                scope: {
                  type: "agent",
                  agentId: context.scope.ownerId ?? "minecraft-adapter",
                },
                spatialScope: scope,
                ...(request.signal === undefined ? {} : { signal: request.signal }),
              }
            );
            const nearby = remembered.anchors
              .filter(
                (anchor) =>
                  anchor.label === block &&
                  anchor.coordinates.length >= 3 &&
                  distance(eye, {
                    x: anchor.coordinates[0]!,
                    y: anchor.coordinates[1]!,
                    z: anchor.coordinates[2]!,
                  }) <= maxRadius
              )
              .slice(0, 2)
              .map(({ coordinates, approximateRadius }) => {
                const [x, y, z] = coordinates;
                const coordinate = `(${Math.floor(x!)},${Math.floor(y!)},${Math.floor(z!)})`;
                return approximateRadius !== undefined && approximateRadius > 0
                  ? `~near${coordinate}±${approximateRadius}m`
                  : coordinate;
              });
            if (nearby.length > 0) {
              spatialHint = `; previously observed in spatial memory (not currently in direct line of sight): ${nearby.join(", ")}`;
            }
          } catch {
            // Best-effort diagnostic hint only.
          }
        }
        const immatureAgeNote =
          maxAge !== undefined && immatureAgeCounts.size > 0
            ? `, ages: ${formatCropAgeBreakdown(immatureAgeCounts, maxAge)}`
            : "";
        const immatureDropFact = IMMATURE_CROP_DROP_FACT.get(bareBlock);
        const immatureGrowthFact =
          maxAge !== undefined && immatureCount > 0
            ? "; natural random-tick growth averages several minutes per age stage and only advances while the chunk stays within 128 blocks of the player in the same dimension"
            : "";
        const immatureDropSuffix =
          (immatureDropFact === undefined ? "" : `; ${immatureDropFact}`) + immatureGrowthFact;
        if (minedCells.length === 0 && lastBlockerMessage === null && immatureCount > 0) {
          const immatureOnlySummary = requireBerries
            ? `no ${block} with berries within ${maxRadius} blocks (${immatureCount} ${block} block(s) without berries observed within radius were skipped by matureOnly=true)`
            : `no mature ${block} within ${maxRadius} blocks (${immatureCount} immature ${block} block(s) observed within radius${immatureAgeNote}, skipped by matureOnly=true${immatureDropSuffix})`;
          return finish(status, "no_observed_target", immatureOnlySummary, { block, requestedCount: count }, lastSnap);
        }
        const versionNameHint =
          minedCells.length === 0 &&
          lastBlockerMessage === null &&
          block === "short_grass"
            ? '; note: in Minecraft Java 1.20.1 this block is named "grass", not "short_grass"'
            : "";
        const blocker = minedCells.length > 0
          ? `no more reachable ${block} in direct line of sight within ${maxRadius} blocks`
          : lastBlockerMessage ??
              `no ${block} currently in direct line of sight within ${maxRadius} blocks (block.gather only targets currently visible blocks; move closer, clear occlusion, or use block.mine at an exact coordinate${versionNameHint})${spatialHint}`;
        const maturityHint = immatureCount > 0
          ? requireBerries
            ? `; ${immatureCount} ${block} block(s) without berries observed within radius were skipped by matureOnly=true`
            : `; ${immatureCount} immature ${block} block(s) observed within radius${immatureAgeNote} were skipped by matureOnly=true${immatureDropSuffix}`
          : skipTorchflowerCrop ? "; matureOnly=true skips torchflower_crop, which matures into torchflower" : "";
        return finish(status, lastBlockerReason ?? "no_observed_target",
          blocker + maturityHint, { block, requestedCount: count }, lastSnap);
      }

      const target = candidates[0]!;
      const targetCenter: MinecraftCapabilityVec3 = {
        x: target.x + 0.5,
        y: target.y + 0.5,
        z: target.z + 0.5,
      };

      // Move within mining surface reach when the observed block is farther than GATHER_SURFACE_REACH.
      if (distanceToBlockSurface(eye, target) > GATHER_SURFACE_REACH) {
        if (deps.navigation === undefined) {
          skipped.add(cellKeyOf(target));
          lastBlockerReason = "out_of_reach";
          lastBlockerMessage = `${block} at (${cellKeyOf(target)}) is beyond reach and navigation is unavailable`;
          candidateFailures += 1;
          if (candidateFailures >= maxCandidateFailures) break;
          continue;
        }
        travelSeq += 1;
        const travel = await deps.navigation.travelTo({
          delegationId: `gather-${context.startedAt}-${travelSeq}`,
          target: { kind: "reach-block", position: target, expectedBlock: block },
          arrival: { kind: "reach-block", radius: 4.0 },
          budget: {
            maxDistance: maxRadius + 8,
            maxWallTimeMs: 12_000,
            maxReplans: 3,
          },
          ...(stopOnHostileDistance === undefined ? {} : { stopOnHostileDistance }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        lastSnap = deps.body.captureSnapshot();
        if (travel.stopReason === "observed_hostile") {
          return finish(
            minedCells.length > 0 ? "partial" : "blocked",
            "observed_hostile",
            travel.summary,
            { block, requestedCount: count },
            lastSnap
          );
        }
        if (travel.status === "CANCELLED") {
          return finish(
            minedCells.length > 0 ? "partial" : "cancelled",
            "aborted",
            `gather was cancelled while approaching ${block}`,
            { block, requestedCount: count },
            lastSnap
          );
        }
        const afterTravelFeet = feetOf(lastSnap);
        const afterTravelEye =
          afterTravelFeet === null
            ? null
            : { x: afterTravelFeet.x, y: afterTravelFeet.y + EYE_HEIGHT, z: afterTravelFeet.z };
        if (
          travel.status !== "ARRIVED" &&
          (afterTravelEye === null || distanceToBlockSurface(afterTravelEye, target) > GATHER_SURFACE_REACH)
        ) {
          skipped.add(cellKeyOf(target));
          lastBlockerReason = travel.stopReason || "unreachable";
          lastBlockerMessage = `could not reach ${block} at (${cellKeyOf(target)}): ${travel.summary}`;
          diagnostics.push(lastBlockerMessage);
          candidateFailures += 1;
          if (candidateFailures >= maxCandidateFailures) break;
          continue;
        }
      }

      // Recheck identity and any requested maturity constraint after approaching.
      const preFact = deps.body.readBlocks([target]).facts[0];
      if (preFact?.status !== "observed" || preFact.block !== block ||
          (maxAge !== undefined && cropAge(preFact) !== maxAge)) {
        skipped.add(cellKeyOf(target));
        continue;
      }

      const mineStartedAt = context.now();
      let gatherDigTool = activeTool;
      if (unpinnedGatherToolItem !== null) {
        const plainCandidates = resolvePlainDurableToolSlots(lastSnap, unpinnedGatherToolItem);
        if (plainCandidates !== null && plainCandidates.length > 0) {
          const picked = plainCandidates[0]!;
          if (
            lastUnpinnedGatherToolCount !== null &&
            plainCandidates.length < lastUnpinnedGatherToolCount
          ) {
            gatherToolRolloverNotes.push(
              `rolled over depleted ${unpinnedGatherToolItem} -> s${picked.slot} (${picked.remainingDurability}/${picked.maxDurability})`
            );
          }
          lastUnpinnedGatherToolCount = plainCandidates.length;
          gatherDigTool = { item: unpinnedGatherToolItem, inventorySlot: picked.slot };
        }
      }
      let preMineCropAge = NaN;
      if (gatherCropMaxAge !== undefined && request.matureOnly !== true) {
        const [preMineFact] = deps.body.readBlocks([target]).facts;
        if (preMineFact?.status === "observed") preMineCropAge = cropAge(preMineFact);
      }
      const mineReceipt = await deps.body.actions.mineCell({
        position: target,
        expectedBlock: block,
        ...(gatherDigTool === undefined ? {} : { tool: gatherDigTool }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      const mineElapsedMs = Math.max(0, context.now() - mineStartedAt);
      actions.push(actionRef(mineReceipt));
      lastSnap =
        mineReceipt.status === "unknown" ? lastSnap : deps.body.captureSnapshot();

      if (mineReceipt.status === "cancelled") {
        return finish(
          minedCells.length > 0 ? "partial" : "cancelled",
          mineReceipt.stopReason ?? "aborted",
          "gather was cancelled",
          { block, requestedCount: count },
          lastSnap
        );
      }
      if (mineReceipt.status !== "completed") {
        // Fatal tool/harvest errors should stop immediately instead of retrying other blocks.
        const stopReason = mineReceipt.stopReason ?? "mine_failed";
        if (
          stopReason === "missing_tool" ||
          stopReason === "tool_slot_mismatch" ||
          stopReason === "pickaxe_required" ||
          stopReason === "unbreakable"
        ) {
          return finish(
            minedCells.length > 0 ? "partial" : mapActionReceiptStatus(mineReceipt).status,
            stopReason,
            mineReceipt.summary || `gather stopped: ${stopReason}`,
            { block, requestedCount: count },
            lastSnap
          );
        }
        skipped.add(cellKeyOf(target));
        lastBlockerReason = stopReason;
        lastBlockerMessage = mineReceipt.summary || `failed to mine ${block} at (${cellKeyOf(target)})`;
        diagnostics.push(lastBlockerMessage);
        candidateFailures += 1;
        if (candidateFailures >= maxCandidateFailures) break;
        continue;
      }

      // The slot selects the first empty hand or a tool moved from main inventory.
      // Keep the explicit item across subsequent digs in the batch.
      if (activeTool?.inventorySlot !== undefined && (activeTool.item === "empty" || activeTool.inventorySlot < 36)) {
        activeTool = { item: activeTool.item };
      }

      minedCells.push(target);
      if (gatherCropMaxAge !== undefined && preMineCropAge < gatherCropMaxAge) {
        minedImmatureCount += 1;
      }
      skipped.add(cellKeyOf(target));
      if (capabilityScopeCurrent(context)) {
        const support = { x: target.x, y: target.y - 1, z: target.z };
        const [vacated, below] = deps.body.readBlocks([target, support]).facts;
        if (
          vacated?.status === "observed" &&
          (AIR_BLOCKS.has(vacated.block ?? "") || vacated.block === "empty") &&
          below?.status === "observed" &&
          (below.block === "farmland" || below.block === "soul_sand")
        ) {
          const supportKey = cellKeyOf(support);
          if (!vacatedSupportKeys.has(supportKey)) {
            vacatedSupportKeys.add(supportKey);
            vacatedSupportCells.push(support);
          }
        }
      }
      if (deps.spatial !== undefined) {
        try {
          const sampled = deps.body.captureSnapshot({ sampleCells: [target] });
          await deps.spatial.ingestSnapshot(sampled);
        } catch {
          // Best-effort spatial update.
        }
      }

      const harvest = mineReceipt.observedEffects?.find(({ kind }) => kind === "block.harvest")?.observed;
      const harvestEvidence = isRecord(harvest) ? harvest : null;
      const observedHeld = harvestEvidence?.heldItem;
      const held = observedHeld === undefined ? heldItemOf(lastSnap) : null;
      const heldName = typeof observedHeld === "string" ? observedHeld
        : held?.known ? held.item?.name ?? "empty" : null;
      const heldLabel = heldName === "empty" ? "empty hand" : heldName ?? "unknown held item";
      heldItemsUsed.add(heldLabel);
      if (heldName !== null) {
        const wear = finiteNumber(harvestEvidence?.durabilitySpent) ??
          finiteNumber(harvestEvidence?.nonMatchingToolWear) ?? vanillaBlockMineDurabilityCost(heldName, block);
        if ((reportClassMismatch && !heldMatchesToolClass(heldName, toolClass)) ||
            (required === null && block !== "cobweb" && block !== "bamboo" &&
              (heldName.endsWith("_sword") || heldName === "trident") && wear > 0)) {
          unmatchedCount += 1;
          unmatchedDigDurationMs += finiteNumber(harvestEvidence?.digDurationMs) ?? mineElapsedMs;
          totalNonMatchingWear += wear;
          unmatchedToolsUsed.add(heldLabel);
        } else if (harvestEvidence?.canHarvest !== false && wear > 0) {
          const overkill = highTierPickaxeOverkillForBlock(heldName, block);
          if (overkill !== null) {
            overTierWearCount += wear;
            overTierBlocksCount += 1;
            overTierToolName = heldName;
            overTierHeldTier = overkill.heldTier;
            if (overkill.minimumTier === "stone" || overTierMinTier === null) {
              overTierMinTier = overkill.minimumTier;
            }
          }
        }
      }

      // Stop on factual harvest-tier mismatch without choosing a replacement tool.
      const unsuitableTool = harvestEvidence?.canHarvest === false
        ? heldLabel
        : /\(broke with ([^;,)]+); no item drop/i.exec(mineReceipt.summary ?? "")?.[1]?.trim() ?? null;
      if (unsuitableTool !== null) {
        const note = `broke ${block} at (${cellKeyOf(target)}) with ${unsuitableTool}; no item drop — requires proper pickaxe/tool tier to harvest`;
        diagnostics.push(note);
        lastSnap = deps.body.captureSnapshot();
        return finish(
          "partial",
          "tool_requirement_unmet",
          `stopped after ${note}`,
          { block, requestedCount: count },
          lastSnap
        );
      }

      // Bounded drop collection for drops spawned near this mined block.
      if (collectDrops && !request.signal?.aborted) {
        await sleepAbortable(250, request.signal);
        if (!request.signal?.aborted) {
          const drops = readDropFacts(deps, { maxDistance: 5 });
          const nearbyDrops = drops.drops.filter(
            (drop) =>
              drop.position !== null &&
              distance(drop.position, targetCenter) <= 4.5
          );
          for (const drop of nearbyDrops.slice(0, 2)) {
            if (request.signal?.aborted || actions.length >= maxActions) break;
            const entityId = Number(drop.entityId);
            if (!Number.isInteger(entityId) || entityId < 0) continue;
            pickupSeq += 1;
            const picked = await pickup(deps, {
              entityId,
              delegationId: `gather-pickup-${context.startedAt}-${pickupSeq}`,
              budget: { maxDistance: 6, maxWallTimeMs: 3_500 },
              confirmMs: 1_500,
              ...(request.signal === undefined ? {} : { signal: request.signal }),
            });
            if (picked.status !== "completed") {
              failedDropPickups += 1;
              lastPickupStopReason = picked.stopReason ?? picked.status;
            }
            for (const act of picked.actions) actions.push(act);
            lastSnap = deps.body.captureSnapshot();
            if (picked.stopReason === "inventory_full") {
              lastBlockerReason = lastBlockerReason ?? "inventory_full";
              lastBlockerMessage = lastBlockerMessage ?? picked.summary;
              break;
            }
          }
        }
      }
    }

    lastSnap = deps.body.captureSnapshot();
    const afterInv = inventoryCounts(lastSnap);
    const gained = diffPositiveInventory(beforeInv, afterInv);
    const done = minedCells.length >= count;
    let inventoryFullNote = "";
    if (minedCells.length > 0 && Object.keys(gained).length === 0) {
      if (lastBlockerReason === "inventory_full" && lastBlockerMessage !== null) {
        inventoryFullNote = lastBlockerMessage;
      } else {
        const cap = usableInventoryCapacityFor(lastSnap, expectedGatherDropItem(block));
        if (cap !== null && cap.emptyUsable === 0 && !cap.hasPartialStack) {
          inventoryFullNote =
            "note: player inventory (slots 9..44) has 0 empty slots — existing partial stacks up to 64/16 still absorb matching drops, while a new item type needs 1 empty slot";
        }
      }
    }
    return finish(
      done ? "completed" : minedCells.length > 0 ? "partial" : "blocked",
      done ? null : lastBlockerReason ?? "no_observed_target",
      done ? inventoryFullNote : lastBlockerMessage ?? (minedCells.length > 0 ? inventoryFullNote : `gather found no reachable ${block}`),
      { block, requestedCount: count },
      lastSnap
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { block: typeof request.block === "string" ? request.block : "", requestedCount },
      before
    );
  }
}

const MAX_BUILD_BATCH_STEPS = 48;
const MAX_BUILD_BATCH_REPOSITION_MOVES = 8;
const MAX_BUILD_BATCH_REPOSITION_VANTAGES = 8;
const MAX_BUILD_BATCH_REPOSITION_DISTANCE = 16;
const DEFAULT_BUILD_BATCH_REPOSITION_DISTANCE = 12;
const DEFAULT_BUILD_BATCH_MAX_DURATION_MS = 20_000;
const DEFAULT_BUILD_BATCH_ASSISTED_MAX_DURATION_MS = 60_000;
const MAX_BUILD_BATCH_MAX_DURATION_MS = 120_000;
const BUILD_BATCH_ASSIST_REACH = 4.15;
const BUILD_BATCH_POST_MOVE_REACH = 4.35;
const UNSAFE_VANTAGE_FOOTING_BLOCKS: ReadonlySet<string> = new Set([
  "lava",
  "flowing_lava",
  "water",
  "flowing_water",
  "magma_block",
  "campfire",
  "soul_campfire",
  "cactus",
  "sweet_berry_bush",
  "fire",
  "soul_fire",
  "wither_rose",
  "powder_snow",
]);
const REPOSITION_ELIGIBLE_STOP_REASONS: ReadonlySet<string> = new Set([
  "out_of_reach",
  "body_in_target",
  "target_overlaps_body",
  "support_face_not_visible",
  "target_occluded",
]);
const CONTINUABLE_GEOMETRY_STOP_REASONS = new Set([
  "out_of_reach",
  "support_face_not_visible",
  "support_not_solid",
  "body_in_target",
  "target_occluded",
  "target_not_replaceable",
]);

function isSafeVantageFooting(fact: MinecraftBlockReadFact | undefined): boolean {
  if (fact === undefined || fact.status !== "observed" || fact.block === null) return false;
  const bare = fact.block.replace(/^minecraft:/, "");
  if (UNSAFE_VANTAGE_FOOTING_BLOCKS.has(bare)) return false;
  return isSupportBlock(fact);
}

function isSafeVantageBodyCell(fact: MinecraftBlockReadFact | undefined): boolean {
  if (fact === undefined || fact.status !== "observed" || fact.block === null) return false;
  const bare = fact.block.replace(/^minecraft:/, "");
  if (UNSAFE_VANTAGE_FOOTING_BLOCKS.has(bare) || FLUID_BLOCKS.has(bare)) return false;
  return isPassableBlock(fact);
}

/**
 * Selects the best observed safe, walkable standing cell within `maxMoveDistance`
 * that can reach `targetPos` without colliding with it (for colliding placements)
 * or standing directly atop it (for mines). Caller-supplied vantages are preferred
 * first, then local walkable stances maximizing coverage of upcoming batch steps.
 */
function chooseBuildBatchVantage(input: {
  readonly body: MinecraftCapabilityDependencies["body"];
  readonly feet: MinecraftCapabilityVec3;
  readonly targetPos: MinecraftBlockPosition;
  readonly stepKind: MinecraftBuildBatchStep["kind"];
  readonly avoidOverlap: boolean;
  readonly upcomingPositions: readonly MinecraftBlockPosition[];
  readonly callerVantages: readonly MinecraftBlockPosition[];
  readonly maxMoveDistance: number;
  readonly triedVantageKeys: ReadonlySet<string>;
}): MinecraftBlockPosition | null {
  const {
    body,
    feet,
    targetPos,
    stepKind,
    avoidOverlap,
    upcomingPositions,
    callerVantages,
    maxMoveDistance,
    triedVantageKeys,
  } = input;
  const actorCellKey = cellKey({
    x: Math.floor(feet.x),
    y: Math.floor(feet.y),
    z: Math.floor(feet.z),
  });
  const callerVantageKeys = new Set(callerVantages.map(cellKey));
  const candidateByKey = new Map<string, MinecraftBlockPosition>();
  const addCandidate = (pos: MinecraftBlockPosition) => {
    const key = cellKey(pos);
    if (key === actorCellKey || triedVantageKeys.has(key) || candidateByKey.has(key)) return;
    const distFromActor = Math.hypot(pos.x + 0.5 - feet.x, pos.y - feet.y, pos.z + 0.5 - feet.z);
    if (distFromActor > maxMoveDistance) return;
    if (avoidOverlap && bodyOverlapsCell({ x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 }, targetPos)) {
      return;
    }
    // Never stand directly on top of a block about to be mined.
    if (
      stepKind === "mine" &&
      pos.x === targetPos.x &&
      pos.y === targetPos.y + 1 &&
      pos.z === targetPos.z
    ) {
      return;
    }
    const candEye = { x: pos.x + 0.5, y: pos.y + EYE_HEIGHT, z: pos.z + 0.5 };
    if (distanceToBlockSurface(candEye, targetPos) > BUILD_BATCH_ASSIST_REACH) return;
    candidateByKey.set(key, pos);
  };

  for (const vantage of callerVantages) {
    addCandidate(vantage);
  }
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -3; dx <= 3; dx += 1) {
      for (let dz = -3; dz <= 3; dz += 1) {
        if (dx * dx + dz * dz > 13) continue;
        addCandidate({ x: targetPos.x + dx, y: targetPos.y + dy, z: targetPos.z + dz });
      }
    }
  }
  if (candidateByKey.size === 0) return null;

  const probeCells = new Map<string, MinecraftBlockPosition>();
  for (const pos of candidateByKey.values()) {
    for (const dy of [-1, 0, 1]) {
      const cell = { x: pos.x, y: pos.y + dy, z: pos.z };
      probeCells.set(cellKey(cell), cell);
    }
  }
  const factByKey = new Map<string, MinecraftBlockReadFact>();
  const allProbes = [...probeCells.values()];
  for (let offset = 0; offset < allProbes.length; offset += MAX_BLOCK_READS) {
    for (const fact of body.readBlocks(allProbes.slice(offset, offset + MAX_BLOCK_READS)).facts) {
      factByKey.set(cellKey(fact.position), fact);
    }
  }

  const actorY = Math.floor(feet.y);
  let best: {
    readonly pos: MinecraftBlockPosition;
    readonly isCallerVantage: number;
    readonly upcomingCovered: number;
    readonly sameLevel: number;
    readonly distFromActor: number;
  } | null = null;

  for (const [key, pos] of candidateByKey) {
    const footing = factByKey.get(cellKey({ x: pos.x, y: pos.y - 1, z: pos.z }));
    const bodyLow = factByKey.get(key);
    const bodyHigh = factByKey.get(cellKey({ x: pos.x, y: pos.y + 1, z: pos.z }));
    if (!isSafeVantageFooting(footing) || !isSafeVantageBodyCell(bodyLow) || !isSafeVantageBodyCell(bodyHigh)) {
      continue;
    }
    const candEye = { x: pos.x + 0.5, y: pos.y + EYE_HEIGHT, z: pos.z + 0.5 };
    const candFeet = { x: pos.x + 0.5, y: pos.y, z: pos.z + 0.5 };
    let upcomingCovered = 0;
    for (const nextPos of upcomingPositions) {
      if (
        distanceToBlockSurface(candEye, nextPos) <= BUILD_BATCH_ASSIST_REACH &&
        !bodyOverlapsCell(candFeet, nextPos)
      ) {
        upcomingCovered += 1;
      }
    }
    const entry = {
      pos,
      isCallerVantage: callerVantageKeys.has(key) ? 1 : 0,
      upcomingCovered,
      sameLevel: pos.y === actorY ? 1 : 0,
      distFromActor: Math.hypot(pos.x + 0.5 - feet.x, pos.y - feet.y, pos.z + 0.5 - feet.z),
    };
    const isBetter =
      best === null
        ? true
        : entry.isCallerVantage !== best.isCallerVantage
          ? entry.isCallerVantage > best.isCallerVantage
          : entry.upcomingCovered !== best.upcomingCovered
            ? entry.upcomingCovered > best.upcomingCovered
            : entry.sameLevel !== best.sameLevel
              ? entry.sameLevel > best.sameLevel
              : Math.abs(entry.distFromActor - best.distFromActor) > 1e-6
                ? entry.distFromActor < best.distFromActor
                : entry.pos.x !== best.pos.x
                  ? entry.pos.x < best.pos.x
                  : entry.pos.y !== best.pos.y
                    ? entry.pos.y < best.pos.y
                    : entry.pos.z < best.pos.z;
    if (isBetter) {
      best = entry;
    }
  }
  return best?.pos ?? null;
}

function observedBatchHand(snapshot: MinecraftObservationSnapshot) {
  const hand = observationOf(snapshot, "self.held_item");
  if (
    hand?.status !== "observed" || hand.value?.type !== "json" ||
    hand.value.schemaId !== "minecraft.inventory_slot.v1"
  ) return undefined;
  const item = hand.value.value;
  if (item === null) return null;
  if (!isRecord(item) || typeof item.name !== "string" || typeof item.count !== "number") return undefined;
  const { slot, ...stack } = item;
  const hotbarSlot = typeof slot === "number" && Number.isInteger(slot) && slot >= 36 && slot <= 44
    ? slot : undefined;
  return { stack, hotbarSlot };
}

/** Read either target form using the coordinate reader for the caller's boundary. */
export function readBuildBatchStepPositions(
  step: Readonly<Record<string, unknown>>,
  field: string,
  readPosition: (value: unknown, field: string) => MinecraftBlockPosition,
  fail: (field: string, message: string) => never
): readonly MinecraftBlockPosition[] {
  const { position, positions } = step;
  if ((position === undefined) === (positions === undefined)) {
    fail(field, "must specify exactly one of position or positions");
  }
  if (positions === undefined) return [readPosition(position, `${field}.position`)];
  if (!Array.isArray(positions) || positions.length < 1 || positions.length > MAX_BUILD_BATCH_STEPS) {
    fail(`${field}.positions`, `must be an array of 1 to ${MAX_BUILD_BATCH_STEPS} block positions`);
  }
  if (step.kind === "place" && positions.length > 1 && step.support !== undefined) {
    fail(`${field}.support`, "is specific to a single-cell place step");
  }
  return Array.from(positions, (value, index) => readPosition(value, `${field}.positions[${index}]`));
}

export async function applyBuildBatch(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftBuildBatchRequest
): Promise<MinecraftBuildBatchResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  const diagnostics: string[] = [];
  const stepOutcomes: MinecraftBuildBatchStepOutcome[] = [];
  const noHarvestHeldItems = new Set<string>();
  let noHarvestCount = 0;
  const slowMineHeldItems = new Set<string>();
  const slowMineEffectiveClasses = new Set<string>();
  const observedEffectiveTools: Array<{ readonly name: string; readonly slot: number | null }> = [];
  let slowMineCount = 0;
  let requestedSteps = 0;
  let currentIndex = 0;
  let movesUsed = 0;
  let repositionAuthorized = false;

  const finish = (
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    completedCount: number,
    failedIndex: number | null,
    after: MinecraftObservationSnapshot | null
  ): MinecraftBuildBatchResult => {
    const effectiveClause = slowMineEffectiveClasses.size === 0
      ? ""
      : `, effective tool class: ${[...slowMineEffectiveClasses].join(", ")}`;
    const observedToolClause = observedEffectiveTools.length === 0
      ? ""
      : `; effective tool(s) observed in inventory: ${observedEffectiveTools
          .map((entry) => (entry.slot === null ? entry.name : `${entry.name} slot ${entry.slot}`))
          .join(", ")}`;
    // Purely factual: report a slow/non-matching mine without choosing or
    // equipping a replacement tool.
    const toolHintClause = slowMineEffectiveClasses.size === 0
      ? '; pass tool: { item: "empty" } to avoid tool wear or tool: { item, inventorySlot? } on mine steps'
      : "; pass tool: { item, inventorySlot? } on mine steps";
    const slowMineNote = slowMineCount === 0
      ? ""
      : ` (non-matching tool mine: ${slowMineCount} mine step(s) mined with held ${[...slowMineHeldItems].join(", ")} at bare-hand speed${effectiveClause}${observedToolClause}${toolHintClause})`;
    const noHarvestNote = noHarvestCount === 0
      ? ""
      : ` (no-drop harvest: ${noHarvestCount} mine step(s) could not harvest with held ${[...noHarvestHeldItems].join(", ")}; pass tool: { item } on mine steps)`;
    const moveNote = movesUsed === 0 ? "" : `; ${movesUsed} reposition move(s)`;
    return {
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary: `${summary}${moveNote}${slowMineNote}${noHarvestNote}`,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      requestedSteps,
      completedCount,
      failedIndex,
      ...(repositionAuthorized || movesUsed > 0 ? { movesUsed } : {}),
      stepOutcomes: stepOutcomes.sort((a, b) => a.index - b.index),
    };
  };

  try {
    if (!Array.isArray(request.steps) || request.steps.length < 1 || request.steps.length > MAX_BUILD_BATCH_STEPS) {
      return finish(
        "rejected",
        "invalid_input",
        `steps must be an array of 1 to ${MAX_BUILD_BATCH_STEPS} caller-selected edit steps`,
        0,
        null,
        null
      );
    }
    requestedSteps = request.steps.length;
    const stopOnHostileDistance = validateStopOnHostileDistance(request.stopOnHostileDistance);

    const readPos = (value: unknown, name: string): MinecraftBlockPosition => {
      assertBlockPosition(value, name);
      const rec = value as MinecraftBlockPosition;
      return { x: rec.x, y: rec.y, z: rec.z };
    };

    let reposition: {
      readonly maxMoves: number;
      readonly vantages: readonly MinecraftBlockPosition[];
      readonly maxMoveDistance: number;
    } | undefined;
    if (request.reposition !== undefined) {
      if (!isRecord(request.reposition)) {
        throw new Error("reposition must be an object");
      }
      const rawReposition = request.reposition as Readonly<Record<string, unknown>>;
      if (rawReposition.maxMoves === undefined) {
        throw new Error(`reposition.maxMoves must be an integer in [1, ${MAX_BUILD_BATCH_REPOSITION_MOVES}]`);
      }
      const maxMoves = boundedInteger(
        rawReposition.maxMoves,
        "reposition.maxMoves",
        1,
        MAX_BUILD_BATCH_REPOSITION_MOVES,
        1
      );
      const maxMoveDistance = boundedInteger(
        rawReposition.maxMoveDistance,
        "reposition.maxMoveDistance",
        1,
        MAX_BUILD_BATCH_REPOSITION_DISTANCE,
        DEFAULT_BUILD_BATCH_REPOSITION_DISTANCE
      );
      let vantages: readonly MinecraftBlockPosition[] = [];
      if (rawReposition.vantages !== undefined) {
        if (
          !Array.isArray(rawReposition.vantages) ||
          rawReposition.vantages.length < 1 ||
          rawReposition.vantages.length > MAX_BUILD_BATCH_REPOSITION_VANTAGES
        ) {
          throw new Error(
            `reposition.vantages must be an array of 1 to ${MAX_BUILD_BATCH_REPOSITION_VANTAGES} block positions`
          );
        }
        vantages = Array.from(rawReposition.vantages, (entry, index) =>
          readPos(entry, `reposition.vantages[${index}]`)
        );
      }
      reposition = { maxMoves, vantages, maxMoveDistance };
      repositionAuthorized = true;
    }
    const maxDurationMs = boundedInteger(
      request.maxDurationMs,
      "maxDurationMs",
      500,
      MAX_BUILD_BATCH_MAX_DURATION_MS,
      reposition === undefined
        ? DEFAULT_BUILD_BATCH_MAX_DURATION_MS
        : DEFAULT_BUILD_BATCH_ASSISTED_MAX_DURATION_MS
    );

    // Validate all steps before dispatching any side effect.
    const expandedSteps = Array.from(request.steps, (raw: unknown, i) => {
      const field = `steps[${i}]`;
      if (!isRecord(raw)) throw new Error(`${field} must be an object`);
      const positions = readBuildBatchStepPositions(raw, field, readPos, (field, message) => {
        throw new Error(`${field} ${message}`);
      });
      return positions.map((position) => ({ raw, i, position }));
    }).flat();
    if (expandedSteps.length > MAX_BUILD_BATCH_STEPS) {
      throw new Error(`steps must expand to at most ${MAX_BUILD_BATCH_STEPS} caller-selected edits`);
    }
    requestedSteps = expandedSteps.length;

    const validatedSteps: MinecraftBuildBatchStep[] = [];
    for (const { raw, i, position } of expandedSteps) {
      const kind = raw.kind;
      if ((kind === "place" || kind === "use_item") && raw.tool !== undefined) {
        throw new Error(
          `steps[${i}] (kind="${kind}") does not accept tool; pass top-level item and optional inventorySlot instead`
        );
      }
      if (kind === "place") {
        const item = nonEmptyString(raw.item, `steps[${i}].item`);
        const inventorySlot =
          raw.inventorySlot === undefined
            ? undefined
            : boundedInteger(raw.inventorySlot, `steps[${i}].inventorySlot`, 0, 45, 0);
        const rawSupport =
          raw.support === undefined
            ? undefined
            : readPos(raw.support, `steps[${i}].support`);
        const rawFace =
          raw.face === undefined
            ? undefined
            : typeof raw.face === "string" && FACES.has(raw.face)
              ? (raw.face as MinecraftBlockFace)
              : (() => {
                  throw new Error(`steps[${i}].face must be a valid block face`);
                })();
        const resolvedPair = resolveOptionalSupportAndFace(position, rawSupport, rawFace);
        if (!resolvedPair.ok) {
          throw new Error(`steps[${i}].support ${resolvedPair.reason}`);
        }
        const support = resolvedPair.hasPair ? resolvedPair.support : undefined;
        const face = resolvedPair.hasPair ? resolvedPair.face : undefined;
        const expectedPlacedBlock =
          raw.expectedPlacedBlock === undefined
            ? undefined
            : nonEmptyString(raw.expectedPlacedBlock, `steps[${i}].expectedPlacedBlock`);
        const sneak =
          raw.sneak === undefined
            ? undefined
            : typeof raw.sneak === "boolean"
              ? raw.sneak
              : (() => {
                  throw new Error(`steps[${i}].sneak must be a boolean`);
                })();
        validatedSteps.push({
          kind: "place",
          position,
          item,
          ...(inventorySlot === undefined ? {} : { inventorySlot }),
          ...(support === undefined ? {} : { support }),
          ...(face === undefined ? {} : { face }),
          ...(expectedPlacedBlock === undefined ? {} : { expectedPlacedBlock }),
          ...(sneak === undefined ? {} : { sneak }),
        });
      } else if (kind === "mine") {
        if (raw.item !== undefined || raw.inventorySlot !== undefined) {
          throw new Error(
            `steps[${i}] (kind="mine") does not accept top-level item/inventorySlot; pass tool: { item, inventorySlot? } instead`
          );
        }
        const expectedBlock =
          raw.expectedBlock === undefined
            ? undefined
            : nonEmptyString(raw.expectedBlock, `steps[${i}].expectedBlock`);
        let tool: { readonly item: string; readonly inventorySlot?: number } | undefined;
        if (raw.tool !== undefined) {
          if (typeof raw.tool !== "object" || raw.tool === null) {
            throw new Error(`steps[${i}].tool must be an object`);
          }
          const rawTool = raw.tool as Record<string, unknown>;
          const toolItem = nonEmptyString(rawTool.item, `steps[${i}].tool.item`);
          const toolSlot =
            rawTool.inventorySlot === undefined
              ? undefined
              : boundedInteger(rawTool.inventorySlot, `steps[${i}].tool.inventorySlot`, 0, 45, 0);
          tool = {
            item: toolItem,
            ...(toolSlot === undefined ? {} : { inventorySlot: toolSlot }),
          };
        }
        validatedSteps.push({
          kind: "mine",
          position,
          ...(expectedBlock === undefined ? {} : { expectedBlock }),
          ...(tool === undefined ? {} : { tool }),
        });
      } else if (kind === "use_item") {
        const item = nonEmptyString(raw.item, `steps[${i}].item`);
        const inventorySlot =
          raw.inventorySlot === undefined
            ? undefined
            : boundedInteger(raw.inventorySlot, `steps[${i}].inventorySlot`, 0, 45, 0);
        const expectedBlock =
          raw.expectedBlock === undefined
            ? undefined
            : nonEmptyString(raw.expectedBlock, `steps[${i}].expectedBlock`);
        const face =
          raw.face === undefined
            ? undefined
            : typeof raw.face === "string" && FACES.has(raw.face)
              ? (raw.face as "up" | "down" | "north" | "south" | "east" | "west")
              : (() => {
                  throw new Error(`steps[${i}].face must be a valid block face`);
                })();
        validatedSteps.push({
          kind: "use_item",
          position,
          item,
          ...(inventorySlot === undefined ? {} : { inventorySlot }),
          ...(expectedBlock === undefined ? {} : { expectedBlock }),
          ...(face === undefined ? {} : { face }),
        });
      } else {
        throw new Error(`steps[${i}].kind must be place, mine, or use_item`);
      }
    }

    before = deps.body.captureSnapshot();
    const hostileWatch = createHostileApproachWatch(stopOnHostileDistance, before);
    let lastSnap: MinecraftObservationSnapshot = before;
    let completedCount = 0;
    const pinnedSlotOf = (step: (typeof validatedSteps)[number]): { item: string; slot: number } | undefined =>
      step.kind === "mine"
        ? step.tool?.inventorySlot !== undefined && step.tool.item !== "empty"
          ? { item: step.tool.item, slot: step.tool.inventorySlot }
          : undefined
        : step.inventorySlot !== undefined
          ? { item: step.item, slot: step.inventorySlot }
          : undefined;
    const relocatedSlots = new Map<string, number>();
    const pinnedToolKeys = new Set<string>();
    for (const step of validatedSteps) {
      const pinned = pinnedSlotOf(step);
      if (pinned === undefined) continue;
      const key = `${pinned.item}:${pinned.slot}`;
      if (step.kind === "mine") pinnedToolKeys.add(key);
      if (pinned.slot < 36 || pinned.slot > 44) continue;
      if (relocatedSlots.has(key)) continue;
      const occupant = inventorySlotOf(before, pinned.slot);
      if (!occupant.known || occupant.item?.name === pinned.item) {
        relocatedSlots.set(key, pinned.slot);
      }
    }
    const unavailableSlots = new Map<string, "inventory_slot_empty" | "inventory_slot_mismatch">();
    const lastPinnedIndex = validatedSteps.reduce(
      (last, step, index) => pinnedSlotOf(step) !== undefined ? index : last,
      -1
    );
    const touchedCells = new Map<string, MinecraftBlockPosition>();
    const placedInBatch = new Set<string>();
    const blockedPositions = new Set<string>();
    let firstFailure: {
      index: number;
      stopReason: string;
      overallStatus: MinecraftCapabilityStatus;
      detail: string;
    } | null = null;
    const recordTouched = (pos: MinecraftBlockPosition): void => {
      touchedCells.set(cellKey(pos), pos);
    };
    const captureAndFlushSpatial = async (): Promise<MinecraftObservationSnapshot> => {
      if (touchedCells.size === 0) return deps.body.captureSnapshot();
      const cells = [...touchedCells.values()];
      const pose = deps.body.captureSnapshot({ includeNotableBlocks: false });
      const feet = feetOf(pose);
      const eye = finiteVec3(jsonValue(pose, "self.eye_position", "minecraft.vec3.v1")) ??
        (feet === null ? null : { ...feet, y: feet.y + EYE_HEIGHT });
      const verifiedCells: MinecraftBlockPosition[] = [];
      const occludedCells: MinecraftBlockPosition[] = [];
      if (eye === null) {
        occludedCells.push(...cells);
      } else {
        const cache = new Map<string, MinecraftBlockReadFact | undefined>();
        for (let offset = 0; offset < cells.length; offset += MAX_BLOCK_READS) {
          for (const fact of deps.body.readBlocks(cells.slice(offset, offset + MAX_BLOCK_READS)).facts) {
            cache.set(cellKey(fact.position), fact);
          }
        }
        const readFact = (x: number, y: number, z: number) => {
          const key = cellKey({ x, y, z });
          if (!cache.has(key)) cache.set(key, deps.body.readBlocks([{ x, y, z }]).facts[0]);
          const fact = cache.get(key);
          return fact?.status === "observed" ? fact : undefined;
        };
        const readName = (x: number, y: number, z: number) => readFact(x, y, z)?.block ?? null;
        const readProperties = (x: number, y: number, z: number) => readFact(x, y, z)?.properties ?? null;
        const eyeCell = { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) };
        const eyeFact = readFact(eyeCell.x, eyeCell.y, eyeCell.z);
        const eyeName = eyeFact?.block ?? null;
        const eyeOpaque = eyeName !== null && isOpaqueOcclusionBlock(eyeName, () => eyeFact?.properties ?? null);

        for (const pos of cells) {
          const fact = cache.get(cellKey(pos));
          const visible = fact?.status === "observed" && fact.block !== null &&
            eyeName !== null && (!eyeOpaque || sameCell(pos, eyeCell)) &&
            isBlockVisuallyObserved(readName, eye, pos, readProperties);
          (visible ? verifiedCells : occludedCells).push(pos);
        }
      }
      const snapshots = [];
      // Finish sampling from the verified pose before awaiting spatial writes.
      for (const [option, samples, limit] of [
        ["verifiedViewCells", verifiedCells, 128],
        ["sampleCells", occludedCells, 16],
      ] as const) {
        for (let offset = 0; offset < samples.length; offset += limit) {
          snapshots.push(deps.body.captureSnapshot({ [option]: samples.slice(offset, offset + limit) }));
        }
      }
      if (deps.spatial !== undefined) {
        for (const snap of snapshots) {
          try {
            await deps.spatial.ingestSnapshot(snap);
          } catch {
            // Best-effort batched spatial update.
          }
        }
      }
      return snapshots.at(-1) ?? pose;
    };

    const indexedSteps = validatedSteps.map((step, index) => ({ step, index }));
    const deadline = context.startedAt + maxDurationMs;

    function* orderedSteps() {
      for (let start = 0; start < indexedSteps.length;) {
        const entry = indexedSteps[start++]!;
        if (entry.step.kind !== "place" || entry.step.inventorySlot !== undefined) {
          yield entry;
          continue;
        }
        const run = [{ index: entry.index, step: entry.step }];
        while (start < indexedSteps.length) {
          const next = indexedSteps[start]!;
          if (next.step.kind !== "place" || next.step.inventorySlot !== undefined) break;
          run.push({ index: next.index, step: next.step });
          start += 1;
        }
        if (run.length < 2 || new Set(run.map(({ step }) => cellKey(step.position))).size !== run.length) {
          yield* run;
          continue;
        }

        // The preceding run or barrier may have moved the body.
        if (entry.index > 0) lastSnap = deps.body.captureSnapshot({ includeNotableBlocks: false });
        const feet = feetOf(lastSnap);
        const eye = finiteVec3(jsonValue(lastSnap, "self.eye_position", "minecraft.vec3.v1")) ??
          (feet === null ? null : { ...feet, y: feet.y + EYE_HEIGHT });
        if (eye === null) {
          yield* run;
          continue;
        }

        const cells = new Map<string, MinecraftBlockPosition>();
        const candidates = run.map(({ index, step }) => {
          const key = cellKey(step.position);
          cells.set(key, step.position);
          const { x, y, z } = step.position;
          const neighbors = PLACE_SUPPORT_FACE_ORDER.map((face) => {
            const offset = FACE_VECTORS[face];
            const support = { x: x - offset.x, y: y - offset.y, z: z - offset.z };
            const key = cellKey(support);
            cells.set(key, support);
            return { support, face, key, alternate: step.support !== undefined };
          });
          let attachments = neighbors;
          if (step.support !== undefined && step.face !== undefined) {
            const supportKey = cellKey(step.support);
            cells.set(supportKey, step.support);
            const alternates = isFaceInvariantPlaceItem(step.item)
              ? neighbors.filter(({ face }) => face !== step.face)
              : [];
            attachments = [{ support: step.support, face: step.face, key: supportKey, alternate: false }, ...alternates];
          }
          return {
            index,
            step,
            key,
            attachments,
            block: step.expectedPlacedBlock ?? defaultPlacedBlockForItem(step.item),
            collides: !isNonCollidingPlaceItem(step.item.replace(/^minecraft:/, "")),
            distanceSquared: (x + 0.5 - eye.x) ** 2 + (y + 0.5 - eye.y) ** 2 + (z + 0.5 - eye.z) ** 2,
          };
        });
        const initialSolid = new Map<string, string>();
        const positions = [...cells.values()];
        for (let offset = 0; offset < positions.length; offset += MAX_BLOCK_READS) {
          for (const fact of deps.body.readBlocks(positions.slice(offset, offset + MAX_BLOCK_READS)).facts) {
            if (fact.block !== null && isPlacementSupport(fact)) initialSolid.set(cellKey(fact.position), fact.block);
          }
        }

        type Candidate = (typeof candidates)[number];
        const scheduledSolid = new Map<string, Candidate>();
        const solidNameAt = (cell: MinecraftBlockPosition) => {
          const key = cellKey(cell);
          return initialSolid.get(key) ?? scheduledSolid.get(key)?.block ?? null;
        };
        const hasVisibleSupport = (
          candidate: Candidate,
          attachments: Candidate["attachments"],
          occluderNameAt: typeof solidNameAt
        ) => attachments.some(({ support, face }) =>
          checkPlaceFaceVisibility(occluderNameAt, eye, support, face, candidate.step.position).visible
        );
        const scheduled: typeof run = [];
        while (candidates.length > 0) {
          const ready = candidates.flatMap((candidate) => {
            const attachments = candidate.attachments.filter(({ support, alternate }) => {
              const name = solidNameAt(support);
              return name !== null && (!alternate || candidate.step.sneak === true || !isInteractivePlaceSupport(name));
            });
            return attachments.length > 0 ? [{ candidate, attachments }] : [];
          });
          if (ready.length === 0) {
            scheduled.push(...candidates);
            break;
          }
          const visible = ready.flatMap(({ candidate, attachments }) => {
            // A placement moved ahead of this step only supplies support when caller-order supports are absent.
            const baseline = attachments.filter(({ key }) =>
              initialSolid.has(key) || (scheduledSolid.get(key)?.index ?? Infinity) < candidate.index
            );
            const supports = baseline.length > 0 ? baseline : attachments;
            return hasVisibleSupport(candidate, supports, solidNameAt) ? [{ candidate, supports }] : [];
          });
          let next = ready.find(({ candidate }) => {
            if (!candidate.collides) return true;
            const withCandidate = (cell: MinecraftBlockPosition) =>
              sameCell(cell, candidate.step.position) ? candidate.block : solidNameAt(cell);
            return visible.every(({ candidate: other, supports }) =>
              other === candidate || hasVisibleSupport(other, supports, withCandidate)
            );
          })?.candidate;
          if (next === undefined) {
            const clickable = ready.filter(({ candidate, attachments }) => hasVisibleSupport(candidate, attachments, solidNameAt));
            next = (clickable.length > 0 ? clickable : ready).reduce((farthest, entry) =>
              entry.candidate.distanceSquared > farthest.candidate.distanceSquared ? entry : farthest
            ).candidate;
          }
          candidates.splice(candidates.indexOf(next), 1);
          scheduled.push(next);
          if (next.collides) scheduledSolid.set(next.key, next);
        }
        yield* scheduled;
      }
    }

    const attemptRepositionForStep = async (
      step: MinecraftBuildBatchStep,
      stepIndex: number,
      stepLabel: string,
      targetPos: MinecraftBlockPosition,
      avoidOverlap: boolean,
      triedVantageKeys: Set<string>,
      upcomingPositions: readonly MinecraftBlockPosition[]
    ): Promise<
      | { readonly kind: "moved" }
      | { readonly kind: "terminal"; readonly result: MinecraftBuildBatchResult }
    > => {
      if (reposition === undefined) {
        return {
          kind: "terminal",
          result: finish(
            completedCount > 0 ? "partial" : "blocked",
            "out_of_reach",
            `build.apply_batch completed ${completedCount}/${requestedSteps} steps; ${stepLabel} is outside reach`,
            completedCount,
            stepIndex,
            await captureAndFlushSpatial()
          ),
        };
      }
      const stopTerminal = async (
        status: MinecraftCapabilityStatus,
        stopReason: string,
        summary: string
      ): Promise<{ readonly kind: "terminal"; readonly result: MinecraftBuildBatchResult }> => {
        const snap = await captureAndFlushSpatial();
        const obs = deps.body.readBlocks([step.position]).facts[0];
        stepOutcomes.push({
          index: stepIndex,
          kind: step.kind,
          position: step.position,
          status: status === "cancelled" || stopReason === "aborted" ? "cancelled" : "blocked",
          alreadySatisfied: false,
          stopReason,
          observedBlock: obs?.status === "observed" ? obs.block : null,
        });
        diagnostics.push(`${stepLabel} reposition stopped: ${stopReason}`);
        return {
          kind: "terminal",
          result: finish(status, stopReason, summary, completedCount, stepIndex, snap),
        };
      };
      if (deps.navigation === undefined) {
        return stopTerminal(
          completedCount > 0 ? "partial" : "blocked",
          "navigation_unavailable",
          `build.apply_batch completed ${completedCount}/${requestedSteps} steps; ${stepLabel} requires repositioning but navigation is unavailable`
        );
      }
      if (movesUsed >= reposition.maxMoves) {
        return stopTerminal(
          completedCount > 0 ? "partial" : "blocked",
          "move_budget_exhausted",
          `build.apply_batch completed ${completedCount}/${requestedSteps} steps; ${stepLabel} requires repositioning beyond reposition.maxMoves (${reposition.maxMoves})`
        );
      }
      lastSnap = deps.body.captureSnapshot();
      const hostileBeforeMove = hostileWatch?.check(lastSnap) ?? null;
      if (hostileBeforeMove !== null) {
        return stopTerminal(
          completedCount > 0 ? "partial" : "blocked",
          "observed_hostile",
          `build.apply_batch stopped before reposition for ${stepLabel}: observed approaching hostile ${hostileBeforeMove.summary} (within stopOnHostileDistance=${hostileWatch!.maxDistance}m; ${completedCount}/${requestedSteps} steps completed)`
        );
      }
      const currentFeet = feetOf(lastSnap);
      if (currentFeet === null) {
        return stopTerminal(
          completedCount > 0 ? "partial" : "blocked",
          "position_unknown",
          `build.apply_batch completed ${completedCount}/${requestedSteps} steps; cannot reposition for ${stepLabel} without observed position`
        );
      }
      const vantage = chooseBuildBatchVantage({
        body: deps.body,
        feet: currentFeet,
        targetPos,
        stepKind: step.kind,
        avoidOverlap,
        upcomingPositions,
        callerVantages: reposition.vantages,
        maxMoveDistance: reposition.maxMoveDistance,
        triedVantageKeys,
      });
      if (vantage === null) {
        return stopTerminal(
          completedCount > 0 ? "partial" : "blocked",
          "unreachable_vantage",
          `build.apply_batch completed ${completedCount}/${requestedSteps} steps; no safe walkable vantage found within ${reposition.maxMoveDistance}m for ${stepLabel}`
        );
      }
      triedVantageKeys.add(cellKey(vantage));
      const remainingMs = Math.floor(deadline - context.now());
      if (remainingMs < 500) {
        return stopTerminal(
          completedCount > 0 ? "partial" : "blocked",
          "timeout",
          `build.apply_batch reached maxDurationMs (${maxDurationMs}ms) before repositioning for ${stepLabel}`
        );
      }
      // Strictly non-editing walk: editAuthorization is intentionally omitted.
      const travel = await deps.navigation.travelTo({
        delegationId: `build-batch-${context.startedAt}-${movesUsed + 1}`,
        target: { kind: "cell", position: vantage },
        arrival: { kind: "near", radius: 0.75, metric: "3d" },
        budget: {
          maxDistance: reposition.maxMoveDistance + 4,
          maxWallTimeMs: Math.min(8_000, remainingMs),
          maxReplans: 2,
        },
        ...(stopOnHostileDistance === undefined ? {} : { stopOnHostileDistance }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      movesUsed += 1;
      for (const travelAction of travel.actions) {
        actions.push(actionRef(travelAction));
      }
      diagnostics.push(
        `${stepLabel} reposition #${movesUsed} -> (${vantage.x},${vantage.y},${vantage.z}): ${travel.status}${travel.stopReason ? ` (${travel.stopReason})` : ""}`
      );
      lastSnap = deps.body.captureSnapshot();
      if (travel.stopReason === "observed_hostile") {
        return stopTerminal(
          completedCount > 0 ? "partial" : "blocked",
          "observed_hostile",
          `build.apply_batch stopped during reposition for ${stepLabel}: ${travel.summary}`
        );
      }
      if (travel.status === "CANCELLED" || request.signal?.aborted) {
        return stopTerminal(
          completedCount > 0 ? "partial" : "cancelled",
          "aborted",
          `build.apply_batch cancelled during reposition for ${stepLabel} after ${completedCount}/${requestedSteps} steps`
        );
      }
      const hostileAfterMove = hostileWatch?.check(lastSnap) ?? null;
      if (hostileAfterMove !== null) {
        return stopTerminal(
          completedCount > 0 ? "partial" : "blocked",
          "observed_hostile",
          `build.apply_batch stopped after reposition for ${stepLabel}: observed approaching hostile ${hostileAfterMove.summary} (within stopOnHostileDistance=${hostileWatch!.maxDistance}m; ${completedCount}/${requestedSteps} steps completed)`
        );
      }
      const afterFeet = feetOf(lastSnap);
      const afterEye =
        finiteVec3(jsonValue(lastSnap, "self.eye_position", "minecraft.vec3.v1")) ??
        (afterFeet === null ? null : { x: afterFeet.x, y: afterFeet.y + EYE_HEIGHT, z: afterFeet.z });
      const reachedTarget =
        afterEye !== null &&
        distanceToBlockSurface(afterEye, targetPos) <= BUILD_BATCH_POST_MOVE_REACH &&
        (!avoidOverlap || afterFeet === null || !bodyOverlapsCell(afterFeet, targetPos));
      if (travel.status !== "ARRIVED" && !reachedTarget) {
        const moveStopReason = travel.stopReason || "unreachable_vantage";
        return stopTerminal(
          completedCount > 0 ? "partial" : "blocked",
          moveStopReason,
          `build.apply_batch completed ${completedCount}/${requestedSteps} steps; reposition for ${stepLabel} stopped: ${travel.summary}`
        );
      }
      return { kind: "moved" };
    };

    const stepStream = reposition !== undefined ? indexedSteps : orderedSteps();
    let stepLoopCount = 0;
    for (const { step, index: i } of stepStream) {
      const isFirstStep = stepLoopCount === 0;
      stepLoopCount += 1;
      currentIndex = i;
      if (request.signal?.aborted) {
        lastSnap = await captureAndFlushSpatial();
        return finish(
          completedCount > 0 ? "partial" : "cancelled",
          "aborted",
          `build.apply_batch cancelled after ${completedCount}/${requestedSteps} steps`,
          completedCount,
          i,
          lastSnap
        );
      }
      const elapsedMs = context.now() - context.startedAt;
      if (elapsedMs >= maxDurationMs) {
        lastSnap = await captureAndFlushSpatial();
        return finish(
          completedCount > 0 ? "partial" : "blocked",
          "timeout",
          `build.apply_batch reached maxDurationMs (${maxDurationMs}ms) after ${completedCount}/${requestedSteps} steps`,
          completedCount,
          i,
          lastSnap
        );
      }

      const stepPosKey = cellKey(step.position);
      const stepLabel = `step[${i}] (${step.kind}@${stepPosKey})`;
      if (hostileWatch !== null) {
        const hostileSnap = isFirstStep && movesUsed === 0
          ? before
          : deps.body.captureSnapshot({ includeNotableBlocks: false });
        lastSnap = hostileSnap;
        const hostileHit = hostileWatch.check(hostileSnap);
        if (hostileHit !== null) {
          lastSnap = await captureAndFlushSpatial();
          return finish(
            completedCount > 0 ? "partial" : "blocked",
            "observed_hostile",
            `build.apply_batch stopped at ${stepLabel}: observed approaching hostile ${hostileHit.summary} (within stopOnHostileDistance=${hostileWatch.maxDistance}m; ${completedCount}/${requestedSteps} steps completed)`,
            completedCount,
            i,
            lastSnap
          );
        }
      }
      if (blockedPositions.has(stepPosKey)) {
        const stopReason = "prior_step_at_position_failed";
        stepOutcomes.push({
          index: i,
          kind: step.kind,
          position: step.position,
          status: "rejected",
          alreadySatisfied: false,
          stopReason,
          observedBlock: null,
        });
        diagnostics.push(`${stepLabel} skipped: ${stopReason}`);
        continue;
      }

      const preFact = deps.body.readBlocks([step.position]).facts[0];
      const bareItem = step.kind === "mine" ? "" : step.item.replace(/^minecraft:/, "");
      const isFarmlandCrop = FARMLAND_CROP_ITEMS.has(bareItem);
      const canAlignCrop = step.kind === "use_item" || (step.kind === "place" &&
        (step.face === undefined || step.face === "up") &&
        (step.support === undefined || sameCell(step.support, step.position) ||
          sameCell(step.support, { ...step.position, y: step.position.y - 1 })));
      const aboveFarmland = canAlignCrop && isFarmlandCrop && preFact.status === "observed" && preFact.block === "farmland"
        ? { ...step.position, y: step.position.y + 1 }
        : undefined;
      let satisfactionFact = preFact;
      let expected: string | undefined;
      if (step.kind === "place") {
        expected = step.expectedPlacedBlock ?? defaultPlacedBlockForItem(step.item);
        if (aboveFarmland !== undefined) satisfactionFact = deps.body.readBlocks([aboveFarmland]).facts[0];
      } else if (step.kind === "use_item" && step.expectedBlock === undefined) {
        if (isFarmlandCrop) {
          expected = defaultPlacedBlockForItem(step.item);
          if (aboveFarmland !== undefined) satisfactionFact = deps.body.readBlocks([aboveFarmland]).facts[0];
        } else if (bareItem.endsWith("_hoe")) {
          expected = "farmland";
        }
      }
      if (
        satisfactionFact?.status === "observed" &&
        satisfactionFact.block !== null &&
        (step.kind === "mine" ? AIR_BLOCKS.has(satisfactionFact.block) : satisfactionFact.block === expected)
      ) {
        stepOutcomes.push({
          index: i,
          kind: step.kind,
          position: step.position,
          status: "completed",
          alreadySatisfied: true,
          stopReason: null,
          observedBlock: satisfactionFact.block,
        });
        recordTouched(step.position);
        if (aboveFarmland !== undefined) recordTouched(aboveFarmland);
        completedCount += 1;
        continue;
      }

      let slotKey: string | undefined;
      let effectiveSlot: number | undefined;
      const stepPin = pinnedSlotOf(step);
      if (stepPin !== undefined) {
        slotKey = `${stepPin.item}:${stepPin.slot}`;
        effectiveSlot = relocatedSlots.get(slotKey) ?? stepPin.slot;
        let stopReason: string | undefined = unavailableSlots.get(slotKey);
        if (stopReason === undefined && effectiveSlot >= 9 && effectiveSlot <= 35) {
          const held = observedBatchHand(lastSnap);
          if (held?.hotbarSlot !== undefined && held.stack.name === stepPin.item) {
            const source = jsonValue(lastSnap, `inventory.slot.${effectiveSlot}`, "minecraft.inventory_slot.v1");
            // The primitive can reuse an indistinguishable held stack for a main-inventory pin.
            if (isDeepStrictEqual(held.stack, source)) stopReason = "ambiguous_stack_identity";
          }
        }
        if (stopReason !== undefined) {
          const detail = stopReason === "ambiguous_stack_identity"
            ? "is indistinguishable from the stack already held"
            : stopReason === "inventory_slot_empty" ? "was consumed" : "was displaced";
          const message = `step[${i}] (${step.kind}): the ${stepPin.item} stack pinned to slot ${stepPin.slot} ${detail}`;
          stepOutcomes.push({
            index: i,
            kind: step.kind,
            position: step.position,
            status: "blocked",
            alreadySatisfied: false,
            stopReason,
            observedBlock: preFact?.status === "observed" ? preFact.block : null,
          });
          diagnostics.push(message);
          return finish(
            completedCount > 0 ? "partial" : "blocked",
            stopReason,
            `build.apply_batch completed ${completedCount}/${requestedSteps} steps; stopped at ${message}`,
            completedCount,
            i,
            await captureAndFlushSpatial()
          );
        }
      }
      const avoidOverlap = step.kind === "place" && !isNonCollidingPlaceItem(bareItem);
      const upcomingPositions = reposition === undefined
        ? []
        : indexedSteps.slice(i + 1, i + 17).map((entry) => entry.step.position);
      const triedVantageKeys = new Set<string>();
      let repositionedThisStep = false;

      for (let attempt = 0; attempt < 2; attempt += 1) {
      let receipt: MinecraftActionResult;
      let actionPosition =
        step.kind === "place" &&
        aboveFarmland !== undefined &&
        satisfactionFact.status === "observed" &&
        AIR_BLOCKS.has(satisfactionFact.block ?? "")
          ? aboveFarmland
          : step.position;
      if (reposition !== undefined && !repositionedThisStep && attempt === 0) {
        const poseSnap = isFirstStep && movesUsed === 0
          ? lastSnap
          : deps.body.captureSnapshot({ includeNotableBlocks: false });
        lastSnap = poseSnap;
        const curFeet = feetOf(poseSnap);
        const curEye =
          finiteVec3(jsonValue(poseSnap, "self.eye_position", "minecraft.vec3.v1")) ??
          (curFeet === null ? null : { x: curFeet.x, y: curFeet.y + EYE_HEIGHT, z: curFeet.z });
        const needsProactiveMove =
          curEye !== null &&
          (distanceToBlockSurface(curEye, actionPosition) > BUILD_BATCH_ASSIST_REACH ||
            (avoidOverlap && curFeet !== null && bodyOverlapsCell(curFeet, actionPosition)));
        if (needsProactiveMove) {
          const moved = await attemptRepositionForStep(
            step,
            i,
            stepLabel,
            actionPosition,
            avoidOverlap,
            triedVantageKeys,
            upcomingPositions
          );
          if (moved.kind === "terminal") return moved.result;
          repositionedThisStep = true;
        }
      }
      if (step.kind === "place") {
        let { support, face } = step;
        if (
          aboveFarmland !== undefined &&
          satisfactionFact.status === "observed" && AIR_BLOCKS.has(satisfactionFact.block ?? "")
        ) {
          diagnostics.push(cropAlignmentNote(step.position, aboveFarmland));
          actionPosition = aboveFarmland;
          support = step.position;
          face = "up";
        }
        const supportFacts = deps.body.readBlocks(
          support === undefined ? adjacentPlacementSupports(actionPosition) : [support]
        ).facts.filter(isPlacementSupport);
        const canAlign = !isNonCollidingPlaceItem(bareItem) &&
          preFact.status === "observed" && preFact.block !== null && REPLACEABLE_BLOCKS.has(preFact.block) &&
          supportFacts.length > 0;
        const blockedBeforePlace = dispatchBlocker(context, request.signal, deadline);
        if (blockedBeforePlace !== null) {
          return finish(
            blockedBeforePlace.status === "unknown" ? "unknown" : completedCount > 0 ? "partial" : blockedBeforePlace.status,
            blockedBeforePlace.stopReason,
            `build.apply_batch stopped before placement at ${stepLabel}`,
            completedCount, i, blockedBeforePlace.status === "unknown" ? null : await captureAndFlushSpatial()
          );
        }
        let interruptedAlignment: MinecraftActionResult | undefined;
        if (canAlign && typeof deps.body.actions.walkWaypoints === "function") {
          lastSnap = deps.body.captureSnapshot({ includeNotableBlocks: false });
          const center = placementClearanceCenter(deps.body, lastSnap, actionPosition, bareItem);
          const remainingMs = Math.floor(deadline - context.now());
          if (center !== null && remainingMs >= 100) {
            const alignReceipt = await deps.body.actions.walkWaypoints({
              waypoints: [center],
              maxDurationMs: Math.min(1_500, remainingMs),
              ...(request.signal === undefined ? {} : { signal: request.signal }),
            });
            if (alignReceipt.status === "cancelled" || actionIsUnknown(alignReceipt)) {
              interruptedAlignment = alignReceipt;
            } else {
              actions.push(actionRef(alignReceipt));
              const blockedAfterAlign = dispatchBlocker(context, request.signal, deadline, true);
              if (blockedAfterAlign !== null) {
                return finish(
                  blockedAfterAlign.status === "unknown" ? "unknown" : completedCount > 0 ? "partial" : blockedAfterAlign.status,
                  blockedAfterAlign.stopReason,
                  `build.apply_batch stopped before placement at ${stepLabel} after in-cell clearance`,
                  completedCount, i, blockedAfterAlign.status === "unknown" ? null : await captureAndFlushSpatial()
                );
              }
              lastSnap = deps.body.captureSnapshot({ includeNotableBlocks: false });
            }
          }
        }
        let sneak = step.sneak;
        if (sneak === undefined) {
          const feet = feetOf(lastSnap);
          const needsStandingLedgeSneak = feet !== null &&
            onGroundOf(lastSnap) === true &&
            actionPosition.y === Math.floor(feet.y) - 1 &&
            supportFacts.some(({ position }) => {
              const dx = actionPosition.x - position.x;
              const dz = actionPosition.z - position.z;
              if (position.y !== actionPosition.y || Math.abs(dx) + Math.abs(dz) !== 1) return false;
              const x = feet.x - (position.x + 0.5);
              const z = feet.z - (position.z + 0.5);
              return Math.abs(x) <= 0.8 + 1e-6 &&
                Math.abs(z) <= 0.8 + 1e-6 &&
                Math.abs(x * dz - z * dx) <= 0.35 + 1e-6;
            }) &&
            !supportFacts.some(({ position }) => {
              if (position.y === actionPosition.y - 1) return true;
              const dx = actionPosition.x - position.x;
              const dy = actionPosition.y - position.y;
              const dz = actionPosition.z - position.z;
              return (feet.x - (position.x + 0.5 + 0.5 * dx)) * dx +
                (feet.y + EYE_HEIGHT - (position.y + 0.5 + 0.5 * dy)) * dy +
                (feet.z - (position.z + 0.5 + 0.5 * dz)) * dz > 0;
            });
          sneak = needsStandingLedgeSneak || supportFacts.some((fact) => isInteractivePlaceSupport(fact.block)) || undefined;
        }
        receipt = interruptedAlignment ?? await deps.body.actions.placeCell({
          position: actionPosition,
          item: step.item,
          ...(effectiveSlot === undefined ? {} : { inventorySlot: effectiveSlot }),
          ...(support === undefined ? {} : { support }),
          ...(face === undefined ? {} : { face }),
          ...(step.expectedPlacedBlock !== undefined || expected !== step.item
            ? { expectedPlacedBlock: expected }
            : {}),
          ...(sneak === undefined ? {} : { sneak }),
          ...(isFaceInvariantPlaceItem(step.item) ? { allowAlternateSupportFace: true } : {}),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
      } else if (step.kind === "mine") {
        const effectiveTool =
          step.tool === undefined
            ? undefined
            : effectiveSlot === undefined
              ? step.tool
              : { ...step.tool, inventorySlot: effectiveSlot };
        receipt = await deps.body.actions.mineCell({
          position: step.position,
          ...(step.expectedBlock === undefined ? {} : { expectedBlock: step.expectedBlock }),
          ...(effectiveTool === undefined ? {} : { tool: effectiveTool }),
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
      } else {
        receipt = await deps.body.actions.useItem({
          item: step.item,
          ...(effectiveSlot === undefined ? {} : { inventorySlot: effectiveSlot }),
          target: {
            kind: "block",
            position: step.position,
            ...(step.expectedBlock === undefined ? {} : { expectedBlock: step.expectedBlock }),
          },
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
      }

      actions.push(actionRef(receipt));
      // `executeUseItem` only marks `effectsKnown: true` when inventory itself
      // changes, so a confirmed no-effect return has `effectsKnown: false`
      // alongside `sdkOutcome: "returned"` and `observedOutcome: "not_observed"`.
      // Genuine readback/transport failures carry `readback_unknown` or
      // `observedOutcome: "unknown"` / `sdkOutcome !== "returned"` and stay unknown.
      const settledNoEffect =
        receipt.status === "unknown" &&
        receipt.stopReason === "effect_unconfirmed" &&
        receipt.sdkOutcome === "returned" &&
        receipt.observedOutcome === "not_observed" &&
        (receipt.effectsKnown === true || step.kind === "use_item");
      const unknownOutcome = !settledNoEffect && actionIsUnknown(receipt);
      const readPositions =
        !unknownOutcome && settledNoEffect && step.kind === "use_item"
          ? [
              step.position,
              {
                x: step.position.x,
                y: step.position.y + 1,
                z: step.position.z,
              },
            ]
          : [actionPosition];
      const postFacts = unknownOutcome
        ? undefined
        : deps.body.readBlocks(readPositions).facts;
      const postFact = postFacts?.[0];
      const aboveFact = postFacts?.[1];
      const observedBlock =
        postFact?.status === "observed" ? postFact.block : null;
      const aboveBlock =
        aboveFact?.status === "observed" ? aboveFact.block : null;

      if (receipt.status === "completed") {
        if (step.kind === "mine") {
          for (const { kind, observed } of receipt.observedEffects ?? []) {
            if (kind !== "block.harvest" || !isRecord(observed)) continue;
            const { x, y, z } = step.position;
            const heldItem = typeof observed.heldItem === "string" && observed.heldItem.length > 0
              ? observed.heldItem
              : "unknown item";
            if (observed.canHarvest === false) {
              noHarvestCount += 1;
              noHarvestHeldItems.add(heldItem);
              diagnostics.push(`step[${i}] (mine@${x},${y},${z}) removed block without harvest drops (held=${heldItem})`);
              break;
            }
            // A harvested block mined with a slow / non-matching held tool.
            // Report it factually; never auto-equip or pick a replacement.
            if (observed.toolClassMatched === false) {
              slowMineCount += 1;
              slowMineHeldItems.add(heldItem);
              const effectiveClass = typeof observed.effectiveToolClass === "string" && observed.effectiveToolClass.length > 0
                ? observed.effectiveToolClass
                : null;
              if (effectiveClass !== null) slowMineEffectiveClasses.add(effectiveClass);
              if (Array.isArray(observed.observedEffectiveTools)) {
                for (const tool of observed.observedEffectiveTools) {
                  if (observedEffectiveTools.length >= 2) break;
                  if (!isRecord(tool) || typeof tool.name !== "string" || tool.name.length === 0) continue;
                  const slot = finiteNumber(tool.slot);
                  if (observedEffectiveTools.some((entry) => entry.name === tool.name && entry.slot === slot)) continue;
                  observedEffectiveTools.push({ name: tool.name, slot });
                }
              }
              const classClause = effectiveClass === null
                ? ""
                : ` (effective tool class: ${effectiveClass})`;
              diagnostics.push(
                `step[${i}] (mine@${x},${y},${z}) mined with non-matching held ${heldItem}${classClause}`
              );
              break;
            }
          }
        }
        stepOutcomes.push({
          index: i,
          kind: step.kind,
          position: step.position,
          status: "completed",
          alreadySatisfied: false,
          stopReason: null,
          observedBlock,
        });
        completedCount += 1;
        recordTouched(actionPosition);
        if (step.kind === "place") placedInBatch.add(cellKey(actionPosition));
        else if (step.kind === "mine") placedInBatch.delete(stepPosKey);
        if (step.kind === "use_item") {
          recordTouched({ ...step.position, y: step.position.y + 1 });
          if (isFarmlandCrop) recordTouched({ ...step.position, y: step.position.y - 1 });
        }
        if (i < lastPinnedIndex) {
          const prevSnap = lastSnap;
          lastSnap = deps.body.captureSnapshot({ includeNotableBlocks: false });
          const held = observedBatchHand(lastSnap);
          const sourceSlot = effectiveSlot;
          const stepItemName = step.kind === "mine" ? step.tool?.item : step.item;
          // Track pinned hotbar/main stacks across swaps. An unambiguous 1-to-1
          // swap caused by equipping a different-name mining tool (or returning
          // from one) relocates the displaced stack; all other displacements fail closed.
          for (const [key, trackedSlot] of relocatedSlots) {
            if (key === slotKey) continue;
            const occupant = inventorySlotOf(lastSnap, trackedSlot);
            const itemName = key.slice(0, key.lastIndexOf(":"));
            const claimed = trackedSlot === held?.hotbarSlot && sourceSlot !== undefined && sourceSlot !== trackedSlot;
            if (claimed || (occupant.known && occupant.item?.name !== itemName)) {
              let swapTarget: number | undefined;
              const isDifferentNameToolSwap =
                (step.kind === "mine" || pinnedToolKeys.has(key)) &&
                stepItemName !== undefined &&
                stepItemName !== "empty" &&
                stepItemName !== itemName &&
                trackedSlot === held?.hotbarSlot &&
                held.stack.name === stepItemName;
              if (isDifferentNameToolSwap) {
                const prevTracked = inventorySlotOf(prevSnap, trackedSlot);
                const candidateSlots =
                  sourceSlot !== undefined && sourceSlot >= 9 && sourceSlot <= 35
                    ? [sourceSlot]
                    : Array.from({ length: 27 }, (_, offset) => 9 + offset);
                const matches = candidateSlots.filter((candidate) => {
                  const beforeCand = inventorySlotOf(prevSnap, candidate);
                  const afterCand = inventorySlotOf(lastSnap, candidate);
                  return (
                    beforeCand.known &&
                    beforeCand.item?.name === stepItemName &&
                    afterCand.known &&
                    afterCand.item?.name === itemName &&
                    (prevTracked.item?.count === undefined || afterCand.item.count === prevTracked.item.count)
                  );
                });
                if (matches.length === 1) swapTarget = matches[0];
              }
              if (swapTarget !== undefined) {
                relocatedSlots.set(key, swapTarget);
              } else {
                relocatedSlots.delete(key);
                unavailableSlots.set(key, "inventory_slot_mismatch");
              }
            }
          }
          if (stepPin !== undefined && slotKey !== undefined && held !== undefined) {
            const empty = held === null || held.stack.count === 0;
            if (empty || held.stack.name !== stepPin.item) {
              relocatedSlots.delete(slotKey);
              unavailableSlots.set(slotKey, empty ? "inventory_slot_empty" : "inventory_slot_mismatch");
            } else if (held.hotbarSlot !== undefined && held.hotbarSlot !== effectiveSlot) {
              relocatedSlots.set(slotKey, held.hotbarSlot);
            }
          }
        }
        break;
      }

      const stopReason = receipt.stopReason ?? receipt.status;
      if (
        reposition !== undefined &&
        !repositionedThisStep &&
        attempt === 0 &&
        receipt.sdkOutcome === "not_invoked" &&
        !unknownOutcome &&
        receipt.status !== "cancelled" &&
        REPOSITION_ELIGIBLE_STOP_REASONS.has(stopReason)
      ) {
        const moved = await attemptRepositionForStep(
          step,
          i,
          stepLabel,
          actionPosition,
          avoidOverlap,
          triedVantageKeys,
          upcomingPositions
        );
        if (moved.kind === "terminal") return moved.result;
        repositionedThisStep = true;
        continue;
      }
      const mappedOutcomeStatus: MinecraftBuildBatchStepOutcome["status"] =
        receipt.status === "cancelled"
          ? "cancelled"
          : receipt.status === "rejected"
            ? "rejected"
            : unknownOutcome
              ? "unknown"
              : "failed";
      stepOutcomes.push({
        index: i,
        kind: step.kind,
        position: step.position,
        status: mappedOutcomeStatus,
        alreadySatisfied: false,
        stopReason,
        observedBlock,
      });
      const noEffectObservation =
        settledNoEffect && step.kind === "use_item" && observedBlock !== null
          ? ` (observed at ${step.position.x},${step.position.y},${step.position.z}: ${observedBlock}${aboveBlock !== null ? `, above: ${aboveBlock}` : ""})`
          : "";
      let selfOcclusionNote = "";
      if (
        step.kind === "place" &&
        stopReason === "support_face_not_visible" &&
        placedInBatch.size > 0
      ) {
        const occluderRe = /blocked (?:from view )?by [^\s()[\]]+ at \((-?\d+),(-?\d+),(-?\d+)\)/g;
        for (const match of (receipt.summary ?? "").matchAll(occluderRe)) {
          const coord = `${match[1]},${match[2]},${match[3]}`;
          if (placedInBatch.has(coord)) {
            selfOcclusionNote = `self-occluded by (${coord}) placed earlier in this batch (order placements farthest-to-nearest)`;
            break;
          }
        }
      }
      const feet = step.kind === "place" &&
        (receipt.stopReason === "out_of_reach" || receipt.stopReason === "support_face_not_visible")
        ? feetOf(lastSnap)
        : null;
      const bridgingNote = feet !== null && actionPosition.y <= Math.floor(feet.y) - 1
        ? ` (note: build.apply_batch places only within current reach without walking forward along new floor blocks; ${BRIDGING_NAVIGATION_HINT} to walk and bridge continuously)`
        : "";
      const receiptDetail = `${receipt.summary || stopReason}${noEffectObservation}${bridgingNote}`;
      const stepDetail = selfOcclusionNote ? `${selfOcclusionNote}; ${receiptDetail}` : receiptDetail;
      const failureDetail = `${stepLabel}: ${stepDetail}`;
      diagnostics.push(`${stepLabel} stopped: ${stepDetail}`);
      const overallStatus: MinecraftCapabilityStatus = unknownOutcome
        ? "unknown"
        : completedCount > 0
          ? "partial"
          : settledNoEffect
            ? "blocked"
            : mapActionReceiptStatus(receipt).status;
      if (
        receipt.sdkOutcome === "not_invoked" &&
        !unknownOutcome &&
        receipt.status !== "cancelled" &&
        CONTINUABLE_GEOMETRY_STOP_REASONS.has(stopReason) &&
        (step.kind === "place" || step.expectedBlock === undefined)
      ) {
        firstFailure ??= { index: i, stopReason, overallStatus, detail: failureDetail };
        blockedPositions.add(stepPosKey);
        break;
      }
      lastSnap = unknownOutcome ? lastSnap : await captureAndFlushSpatial();
      return finish(
        overallStatus,
        stopReason,
        `build.apply_batch completed ${completedCount}/${requestedSteps} steps; stopped at ${failureDetail}`,
        completedCount,
        i,
        unknownOutcome ? null : lastSnap
      );
      }
    }

    lastSnap = await captureAndFlushSpatial();
    if (firstFailure !== null) {
      return finish(
        completedCount > 0 ? "partial" : firstFailure.overallStatus,
        firstFailure.stopReason,
        completedCount > 0
          ? `build.apply_batch completed ${completedCount}/${requestedSteps} steps; first failure at ${firstFailure.detail}`
          : `build.apply_batch completed 0/${requestedSteps} steps; stopped at ${firstFailure.detail}`,
        completedCount,
        firstFailure.index,
        lastSnap
      );
    }
    return finish(
      "completed",
      null,
      `build.apply_batch completed all ${completedCount}/${requestedSteps} steps`,
      completedCount,
      null,
      lastSnap
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      stepOutcomes.filter((s) => s.status === "completed").length,
      currentIndex,
      dispatched ? null : before
    );
  }
}
