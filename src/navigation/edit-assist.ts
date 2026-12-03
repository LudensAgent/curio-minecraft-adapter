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
import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type { MinecraftRouteBoundary } from "../spatial/navigation-types.ts";
import { AIR_BLOCKS, FLUID_BLOCKS, heldItemOf, inventoryCounts } from "../capabilities/observe.ts";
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

export interface LocalEditAssistOutcome {
  readonly applied: boolean;
  readonly editsSpent: number;
  readonly editedCells?: readonly MinecraftBlockPosition[];
  readonly actions: readonly MinecraftActionResult[];
  readonly budgetExhausted: boolean;
  readonly diagnostic: string | null;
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
  readonly allowPillarStep?: boolean;
  readonly auth: NormalizedNavigationEditAuthorization;
  readonly restoresEntryTool?: boolean;
  readonly remainingEdits: number;
  readonly signal?: AbortSignal;
}): Promise<LocalEditAssistOutcome> {
  const { body, snapshot, feet, boundary, auth, remainingEdits, signal } = input;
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
  const digTargets = clearanceFacts
    .filter(fact => !passable(fact))
    .map(fact => ({ pos: fact.position, block: fact.block }));
  if (jump) {
    digTargets.sort((a, b) => cellDistanceFromEye(feet, a.pos) - cellDistanceFromEye(feet, b.pos) || a.pos.y - b.pos.y);
  }

  // 2. Check if floor needs bridging.
  const needsBridge =
    (REPLACEABLE_BLOCKS.has(floorFact.block) && !FLUID_BLOCKS.has(floorFact.block)) ||
    (FLUID_BLOCKS.has(floorFact.block) &&
      (auth.placeItem === undefined || (stepDy === 0 && !jump) || (jump && span === 2) || safeDrop));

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
      if (FLUID_BLOCKS.has(target.block)) {
        return Object.freeze({
          applied: false,
          editsSpent: 0,
          actions: Object.freeze([]),
          budgetExhausted: false,
          diagnostic: `refused to mine fluid ${target.block} at (${target.pos.x},${target.pos.y},${target.pos.z})`,
        });
      }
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
        const neighbors = body.readBlocks(sixNeighbors(target.pos)).facts;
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
