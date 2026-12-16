/**
 * B05 single-operation primitives.
 *
 * Each primitive validates its own bounded inputs, performs exactly one
 * caller-specified operation, and returns structured observations. It never
 * chooses a target, tool, item or route.
 */

import { createRequire } from "node:module";
import { Vec3 } from "vec3";

import {
  FLUID_BLOCKS as OBSERVE_FLUID_BLOCKS,
  LAVA_BLOCKS,
  WATER_BLOCKS,
} from "../capabilities/observe.ts";
import { CLIMBABLE_BLOCK_NAMES } from "../navigation/rules.ts";
import {
  isSupportedMerchantEntityName,
  observeEntityInteractionOffers,
  summarizeMerchantOffers,
  type MinecraftObservedMerchantOffer,
} from "../inventory/merchant.ts";
import {
  captureWindow,
  CONTAINER_WINDOW_TYPES,
  containerOpenBlocker,
  DOUBLE_CHEST_SLOT_COUNT,
  findDoubleChestPartnerPosition,
  formatContainerBlockedMessage,
  requireEmptyCursor,
  windowTypeOf,
  type MinecraftWindowContext,
} from "../inventory/window.ts";
import { summarizeContainerSlots, type MinecraftContainerFactSink } from "../inventory/operations.ts";
import {
  formatBlockLabelWithState,
  readEndPortalFrameEyeState,
} from "../perception/blocks.ts";
import {
  createSnapshotBlockCache,
  formatPitchTilt,
  formatYawFacing,
  isEntityBaby,
  isFluidVisuallyObserved,
  readEntityHandItemName,
  readFluidLevel,
  type MinecraftBlockPosition,
} from "../perception/snapshot.ts";
import type {
  MinecraftActionBotItem,
  MinecraftActionBotView,
  MinecraftActionVec3,
} from "./bot.ts";
import {
  MinecraftActionInterruption,
  MinecraftActionRejection,
  type MinecraftActionAbortCause,
  type MinecraftActionExecution,
  type MinecraftActionOutcome,
  type MinecraftControlLease,
} from "./execution.ts";
import { observeEntityInteractionLeash } from "./leash.ts";
import {
  AIR_BLOCKS,
  blockIsDiggable,
  blockNameOf,
  blockPropertiesOf,
  blockReadback,
  blockStateIdOf,
  bodyOverlapsCell,
  cellKey,
  countDelta,
  countSignature,
  describeError,
  distance,
  entityNameOf,
  FACE_VECTORS,
  finiteNumber,
  findEntity,
  findInventoryItem,
  findItemAtSlot,
  formatFluidSealHint,
  formatLowerTierPickaxes,
  formatOverTierPickaxeWearFact,
  handReadback,
  heldMatchesToolClass,
  highTierPickaxeOverkillForBlock,
  horizontalDistance,
  inventoryItems,
  inventorySignature,
  isIntegerCell,
  isPassableHitBlock,
  isRecord,
  itemCountOf,
  landingStateOf,
  itemIdentityOf,
  itemSlotOf,
  normalizeYaw,
  observeInventoryToolsForRequirement,
  readBlock,
  readEquipmentSlot,
  REPLACEABLE_BLOCKS,
  resolveOptionalSupportAndFace,
  sameItemIdentity,
  selfEyePosition,
  selfHorizontalSpeed,
  selfPosition,
  selfRotation,
  shearsHarvestNote,
  toolRequirementFor,
  vanillaBlockMineDurabilityCost,
  vec3Of,
} from "./targets.ts";
import type {
  MinecraftBlockFace,
  MinecraftClimbSegmentActionRequest,
  MinecraftControlKey,
  MinecraftEquipActionRequest,
  MinecraftHitEntityActionRequest,
  MinecraftInteractActionRequest,
  MinecraftJumpToActionRequest,
  MinecraftLookActionRequest,
  MinecraftMoveDirection,
  MinecraftMoveStepActionRequest,
  MinecraftMineCellActionRequest,
  MinecraftPillarStepActionRequest,
  MinecraftPlaceCellActionRequest,
  MinecraftPressKeysActionRequest,
  MinecraftUseItemActionRequest,
  MinecraftUseItemHoldActionRequest,
  MinecraftWalkContinuationRequest,
  MinecraftWalkWaypoint,
} from "./types.ts";

const CONTROL_KEYS: readonly MinecraftControlKey[] = Object.freeze([
  "forward",
  "back",
  "left",
  "right",
  "jump",
  "sprint",
  "sneak",
]);

/** Blocks that mean the mined cell no longer holds the requested block. */
const REMOVED_BY_DIG: ReadonlySet<string> = new Set([
  ...AIR_BLOCKS,
  "water",
  "lava",
]);

const HAZARD_BLOCKS: ReadonlySet<string> = new Set([
  "lava",
  "fire",
  "soul_fire",
  "magma_block",
  "campfire",
  "soul_campfire",
  "cactus",
  "powder_snow",
]);

const DIRECTION_VECTORS: Readonly<Record<MinecraftMoveDirection, { x: number; z: number }>> =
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

const PLACE_SUPPORT_OPTIONS =
  "omit both support and face to auto-attach to any visible adjacent solid face, or omit face and supply an adjacent support alone to derive the face";

const INTERACTIVE_PLACE_SUPPORTS = new Set([
  "chest", "trapped_chest", "ender_chest", "barrel", "shulker_box",
  "furnace", "blast_furnace", "smoker", "crafting_table",
  "anvil", "chipped_anvil", "damaged_anvil", "enchanting_table", "brewing_stand",
  "hopper", "dropper", "dispenser", "loom", "cartography_table", "grindstone",
  "smithing_table", "stonecutter", "beacon", "lectern", "composter", "jukebox",
  "note_block", "bell", "lever", "repeater", "comparator",
]);

const INTERACTIVE_PLACE_SUPPORT_SUFFIXES = [
  "_shulker_box", "_door", "_trapdoor", "_fence_gate", "_button", "_bed", "_sign",
];

const CROP_PLANTING_ITEMS = new Set([
  "carrot", "potato", "pitcher_pod", "nether_wart", "sugar_cane",
  "sweet_berries", "glow_berries", "cocoa_beans",
]);

export const FARMLAND_CROP_ITEMS: ReadonlySet<string> = new Set([
  "wheat_seeds", "beetroot_seeds", "melon_seeds", "pumpkin_seeds",
  "torchflower_seeds", "pitcher_pod", "carrot", "potato",
]);

// Vanilla Minecraft crop blocks where an empty-hand right-click has no effect
// (harvested by breaking/mining). Excludes right-click harvestable plants like
// sweet_berry_bush and cave_vines, and still allows item uses such as bone_meal
// or shears when request.item !== null.
const BREAK_TO_HARVEST_CROP_BLOCKS: ReadonlySet<string> = new Set([
  "wheat", "carrots", "potatoes", "beetroots", "nether_wart",
  "melon", "pumpkin", "sugar_cane", "bamboo", "cocoa",
  "torchflower_crop", "pitcher_crop",
]);

const HAND_AGNOSTIC_INTERACT_BLOCKS: ReadonlySet<string> = new Set([
  "lever", "repeater", "comparator", "bell", "note_block",
]);

const HAND_AGNOSTIC_INTERACT_SUFFIXES = [
  "_door", "_trapdoor", "_fence_gate", "_button", "_bed",
] as const;

const REDSTONE_ONLY_DOOR_BLOCKS: ReadonlySet<string> = new Set([
  "iron_door", "iron_trapdoor",
]);

function isHandAgnosticInteractBlock(name: string): boolean {
  if (REDSTONE_ONLY_DOOR_BLOCKS.has(name)) return false;
  if (HAND_AGNOSTIC_INTERACT_BLOCKS.has(name)) return true;
  return HAND_AGNOSTIC_INTERACT_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

const DEFAULT_PLACED_BLOCK_BY_ITEM: Readonly<Record<string, string>> = Object.freeze({
  wheat_seeds: "wheat",
  beetroot_seeds: "beetroots",
  melon_seeds: "melon_stem",
  pumpkin_seeds: "pumpkin_stem",
  torchflower_seeds: "torchflower_crop",
  pitcher_pod: "pitcher_crop",
  carrot: "carrots",
  potato: "potatoes",
  sweet_berries: "sweet_berry_bush",
  cocoa_beans: "cocoa",
  nether_wart: "nether_wart",
  redstone: "redstone_wire",
  string: "tripwire",
});

export function defaultPlacedBlockForItem(item: string): string {
  const name = item.replace(/^minecraft:/, "");
  return Object.hasOwn(DEFAULT_PLACED_BLOCK_BY_ITEM, name) ? DEFAULT_PLACED_BLOCK_BY_ITEM[name] : item;
}

const MINE_REACH = 4.5;
const INTERACT_REACH = 4.5;
export const MELEE_REACH = 3.2;
export const AABB_MELEE_REACH = 3.0;
export const MELEE_PLAYER_EYE_HEIGHT = 1.62;

/**
 * Entities that cannot be melee-attacked in Minecraft Java 1.20.1.
 *
 * Vanilla `ServerGamePacketListenerImpl.handleInteract` immediately disconnects
 * the client (`multiplayer.disconnect.invalid_entity_attacked`) when attacking
 * `ItemEntity`, `ExperienceOrb`, `AbstractArrow` (`arrow`, `spectral_arrow`,
 * `trident`), or self; the remaining entries are non-attackable server entities.
 * Attackable non-mob entities (`boat`, `minecart`, `end_crystal`, `armor_stand`,
 * `fireball`, `wither_skull`, `shulker_bullet`, `painting`, `item_frame`,
 * `leash_knot`, etc.) are intentionally excluded.
 */
const NON_ATTACKABLE_ENTITY_NAMES: ReadonlySet<string> = new Set([
  "item",
  "item_stack",
  "experience_orb",
  "arrow",
  "spectral_arrow",
  "trident",
  "fishing_bobber",
  "area_effect_cloud",
  "falling_block",
  "marker",
  "block_display",
  "item_display",
  "text_display",
  "lightning_bolt",
  "evoker_fangs",
]);

export function isNonAttackableEntity(entity: {
  readonly name?: string | null;
  readonly type?: string | null;
}): boolean {
  if (entity.type === "orb") return true;
  if (typeof entity.name !== "string" || entity.name.length === 0) return false;
  const bare = entity.name.startsWith("minecraft:")
    ? entity.name.slice("minecraft:".length)
    : entity.name;
  return NON_ATTACKABLE_ENTITY_NAMES.has(bare);
}

export interface MeleeHitCandidate {
  readonly aim: Point3D;
  readonly reach: number;
  readonly limit: number;
}

/**
 * Single source of truth for eye-to-entity melee aim candidates shared between
 * `executeHitEntity` and `entity.engage`'s `evaluateMeleeReach`.
 *
 * Includes the exact closest point on the horizontal square AABB first so
 * diagonal approaches match Minecraft's `AABB.distanceToSqr(eye)` without a
 * dead zone between `entity.engage` reach checks and `hitEntity` execution,
 * followed by radial/side points that preserve LOS around pillar/fence corners.
 */
export function buildMeleeHitCandidates(
  eye: Point3D,
  position: Point3D,
  height: number,
  width: number | null
): readonly MeleeHitCandidate[] {
  const halfWidth = width !== null && width > 0.1 ? Math.min(width * 0.45, 1.5) : 0;
  const primaryY = Math.min(position.y + height, Math.max(position.y, eye.y));
  const sampleHeights = [primaryY, position.y + height * 0.85, position.y + height * 0.25]
    .filter((y, i, heights) => !heights.slice(0, i).some((prior) => Math.abs(prior - y) <= 1e-3));
  const candidates: MeleeHitCandidate[] = sampleHeights.map((y) => {
    const aim = { x: position.x, y, z: position.z };
    return { aim, reach: distance(eye, aim), limit: MELEE_REACH };
  });
  if (halfWidth > 0) {
    const cx = Math.max(position.x - halfWidth, Math.min(eye.x, position.x + halfWidth));
    const cz = Math.max(position.z - halfWidth, Math.min(eye.z, position.z + halfWidth));
    const dx = position.x - eye.x;
    const dz = position.z - eye.z;
    const horiz = Math.hypot(dx, dz);
    const alongX = horiz > 1e-4 ? (dx / horiz) * halfWidth : 0;
    const alongZ = horiz > 1e-4 ? (dz / horiz) * halfWidth : 0;
    const perpX = horiz > 1e-4 ? (-dz / horiz) * halfWidth : halfWidth;
    const perpZ = horiz > 1e-4 ? (dx / horiz) * halfWidth : 0;
    const radialOffsets: readonly (readonly [number, number])[] = horiz > 1e-4
      ? [[-alongX, -alongZ], [alongX, alongZ], [perpX, perpZ], [-perpX, -perpZ]]
      : [[perpX, perpZ], [-perpX, -perpZ]];
    const edgePoints: Array<readonly [number, number]> = [[cx, cz]];
    for (const [ox, oz] of radialOffsets) {
      const px = position.x + ox;
      const pz = position.z + oz;
      if (!edgePoints.some(([ex, ez]) => Math.abs(ex - px) <= 1e-3 && Math.abs(ez - pz) <= 1e-3)) {
        edgePoints.push([px, pz]);
      }
    }
    for (const y of sampleHeights) {
      for (const [px, pz] of edgePoints) {
        const aim = { x: px, y, z: pz };
        candidates.push({ aim, reach: distance(eye, aim), limit: AABB_MELEE_REACH });
      }
    }
  }
  return candidates;
}

const NON_COLLIDING_PLACE_ITEMS: ReadonlySet<string> = new Set([
  "torch",
  "lever",
  "rail",
  "powered_rail",
  "detector_rail",
  "activator_rail",
  "redstone",
  "string",
  "tripwire_hook",
  "ladder",
  "vine",
  "glow_lichen",
  "wheat_seeds",
  "beetroot_seeds",
  "melon_seeds",
  "pumpkin_seeds",
  "torchflower_seeds",
  "pitcher_pod",
  "carrot",
  "potato",
  "nether_wart",
  "sugar_cane",
  "brown_mushroom",
  "red_mushroom",
  "crimson_fungus",
  "warped_fungus",
  "cobweb",
  "sculk_vein",
]);

export function isNonCollidingPlaceItem(item: string): boolean {
  return (
    NON_COLLIDING_PLACE_ITEMS.has(item) ||
    item.endsWith("_button") ||
    item.endsWith("_pressure_plate") ||
    item.endsWith("_sign") ||
    item.endsWith("_banner") ||
    item.endsWith("_sapling") ||
    item.endsWith("_carpet") ||
    item.endsWith("_torch")
  );
}
/** Allowed sideways drift while executing one bounded step. */
const MOVE_LATERAL_TOLERANCE = 0.6;
/** Slightly wider lateral tolerance when stepping up or down across 3D terrain. */
const ELEVATION_LATERAL_TOLERANCE = 0.85;
/** Allowed forward overshoot beyond the requested distance. */
const MOVE_OVERSHOOT_TOLERANCE = 0.75;
/** Bounded waypoint-following window for the `walk_waypoints` action. */
const MAX_WALK_WAYPOINTS = 16;
const MIN_WAYPOINT_STEP = 0.01;
const MAX_WAYPOINT_STEP = 2;
const WAYPOINT_REACH_TOLERANCE = 0.15;
const INTERMEDIATE_WAYPOINT_REACH_TOLERANCE = 0.2;
const TIGHT_WAYPOINT_REACH_TOLERANCE = 0.05;
const WAYPOINT_TURN_DOT_LIMIT = 0.85;
/** Maximum lateral velocity (blocks/tick) before launching a 1-block step-up jump. */
const STEP_UP_MAX_LATERAL_SPEED = 0.015;
/** Maximum perpendicular offset (blocks) from the step-up segment before jumping. */
const STEP_UP_MAX_LATERAL_OFFSET = 0.18;
const WAYPOINT_POLL_MS = 25;
/** A re-aiming follower gets slightly longer than move_step before "blocked". */
const WAYPOINT_STALL_MS = 1_200;
/** Bounded wait at a window end for a pending verified continuation. */
const CONTINUATION_WAIT_MS = 500;
/** Request the next window only when this few waypoints remain unread. */
const ROLLING_PREPARE_WAYPOINTS = 8;
/** Four game ticks of travel is the braking margin at the measured speed. */
const BRAKING_TICKS = 4;
/** Upper bound on the braking margin, in blocks. */
const MAX_BRAKING_BLOCKS = 1.5;
/** Conservative margin when the body speed is unreadable. */
const UNREADABLE_SPEED_BRAKING_BLOCKS = 0.75;
export function reject(stopReason: string, message: string): never {
  throw new MinecraftActionRejection(stopReason, message);
}

export function assertTimeoutBound(
  value: number | undefined,
  max: number,
  name: string
): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    reject(
      "invalid_input",
      `${name} must be an integer between 1 and ${max}, got ${String(value)}`
    );
  }
}

function requireFinite(value: unknown, name: string): number {
  const number = finiteNumber(value);
  if (number === null) reject("invalid_input", `${name} must be a finite number`);
  return number;
}

function requirePosition(value: unknown, name: string): MinecraftBlockPosition {
  if (!isIntegerCell(value)) {
    reject("invalid_input", `${name} must contain integer x, y and z coordinates`);
  }
  return { x: value.x, y: value.y, z: value.z };
}

function raceWithSignal<T>(
  start: () => Promise<T>,
  signal: AbortSignal,
  onInvoked?: () => void
): Promise<T> {
  return new Promise<T>((resolve, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(new MinecraftActionInterruption("aborted", "the action was interrupted"));
      return;
    }
    let promise: Promise<T>;
    try {
      onInvoked?.();
      promise = start();
    } catch (error) {
      rejectPromise(error);
      return;
    }
    if (signal.aborted) {
      rejectPromise(new MinecraftActionInterruption("aborted", "the action was interrupted"));
      return;
    }
    const onAbort = (): void => {
      rejectPromise(new MinecraftActionInterruption("aborted", "the action was interrupted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(error);
      }
    );
  });
}

// Covers floating-point jitter and recessed full-surface blocks such as
// farmland/dirt_path/honey_block (0.9375) and soul_sand/mud/chest (0.875)
// while keeping bottom slabs (0.5), beds (0.5625), carpets, and snow inside
// their own cell.
const FEET_CELL_SURFACE_TOLERANCE = 0.15;

function feetPositionOf(position: { x: number; y: number; z: number }): MinecraftBlockPosition {
  return {
    x: Math.floor(position.x),
    y: Math.floor(position.y + FEET_CELL_SURFACE_TOLERANCE),
    z: Math.floor(position.z),
  };
}

function blockNameAt(bot: MinecraftActionBotView, position: MinecraftBlockPosition): string | null {
  const read = readBlock(bot, position);
  return read.status === "observed" ? blockNameOf(read.block) : null;
}

export function readbackEffect(
  execution: MinecraftActionExecution,
  kind: string,
  target: string,
  observed: unknown
) {
  return Object.freeze({
    kind,
    target,
    observed,
    source: "readback" as const,
    observedAt: execution.now(),
  });
}

function interruptionCause(execution: MinecraftActionExecution): MinecraftActionAbortCause {
  return execution.abortCause() ?? "aborted";
}

function afterEffectNote(
  interrupted: string | null,
  sdkError: unknown
): readonly string[] | undefined {
  if (interrupted === null && sdkError === null) return undefined;
  return Object.freeze([
    interrupted !== null
      ? `the target effect was observed before the interruption (${interrupted})`
      : "the target effect was observed before the SDK error",
  ]);
}

function ensureNotAborted(execution: MinecraftActionExecution): void {
  if (execution.signal.aborted) {
    throw new MinecraftActionInterruption(
      execution.abortCause() ?? "aborted",
      "the action was interrupted"
    );
  }
}

// ------------------------------------------------------------- chat_send

export const MAX_CHAT_SEND_CHARS = 256;
const CHAT_SEND_COOLDOWN_MS = 2_500;
const CHAT_SEND_DUPLICATE_WINDOW_MS = 15_000;

export function validateChatSendMessage(message: unknown) {
  if (typeof message !== "string" || /[\u0000-\u001f\u007f\u0085\u00a7\u2028\u2029]/.test(message)) {
    return {
      stopReason: "invalid_input",
      summary: "chat_send rejected: message must be text without control, newline or formatting characters",
    } as const;
  }

  const trimmed = message.trim();
  const codePoints = Array.from(trimmed).length;
  if (codePoints === 0 || codePoints > MAX_CHAT_SEND_CHARS) {
    return {
      stopReason: "invalid_input",
      summary: "chat_send rejected: trimmed message must contain 1 to 256 Unicode code points",
    } as const;
  }

  if (trimmed.startsWith("/") || trimmed.startsWith("\uff0f")) {
    return {
      stopReason: "command_forbidden",
      summary: "chat_send rejected: slash commands are forbidden; only plain public chat text is allowed",
    } as const;
  }
  return { trimmed, codePoints } as const;
}

export async function executeChatSend(
  execution: MinecraftActionExecution,
  message: unknown,
  state: { lastSent: { message: string; at: number } | null }
): Promise<MinecraftActionOutcome> {
  const { bot } = execution;
  if (typeof bot.chat !== "function") {
    reject("unsupported", "chat_send rejected: the transport does not support public chat");
  }

  const validated = validateChatSendMessage(message);
  if (validated.stopReason !== undefined) reject(validated.stopReason, validated.summary);
  const { trimmed, codePoints } = validated;

  const now = execution.now();
  const lastSent = state.lastSent;
  if (lastSent !== null) {
    const elapsed = now - lastSent.at;
    if (trimmed === lastSent.message && elapsed < CHAT_SEND_DUPLICATE_WINDOW_MS) {
      reject("duplicate_message", `identical chat message was sent recently; retry after ${CHAT_SEND_DUPLICATE_WINDOW_MS - elapsed} ms`);
    }
    if (elapsed < CHAT_SEND_COOLDOWN_MS) {
      reject("rate_limited", `chat_send rejected: outbound cooldown; retry after ${CHAT_SEND_COOLDOWN_MS - elapsed} ms`);
    }
  }

  ensureNotAborted(execution);
  execution.checkContext();
  execution.markStarted();
  try {
    execution.runSdk(() => bot.chat?.(trimmed));
  } catch (error) {
    return {
      status: "failed",
      sdkOutcome: "threw",
      observedOutcome: "unknown",
      stopReason: "sdk_error",
      expectedEffects: [],
      observedEffects: [],
      effectsKnown: false,
      attribution: "unknown",
      evidenceRefs: [],
      summary: `chat_send failed: ${describeError(error)}`,
    };
  }

  state.lastSent = { message: trimmed, at: now };
  return {
    status: "completed",
    sdkOutcome: "returned",
    observedOutcome: "not_observed",
    stopReason: null,
    expectedEffects: [],
    observedEffects: [],
    effectsKnown: false,
    attribution: "not_observed",
    evidenceRefs: [`sdk:${execution.actionId}:chat_send`],
    sentMessage: trimmed,
    summary: `chat message dispatched (${codePoints} chars); peer reception or agreement is not confirmed by dispatch`,
  };
}

// ------------------------------------------------------------------ look

function formatLookPose(yaw: number, pitch: number): string {
  return `yaw ${yaw.toFixed(3)} (facing ${formatYawFacing(yaw)}), pitch ${pitch.toFixed(3)} (${formatPitchTilt(pitch)})`;
}

export async function executeLook(
  execution: MinecraftActionExecution,
  request: MinecraftLookActionRequest
): Promise<MinecraftActionOutcome> {
  const hasYaw = request.yaw !== undefined;
  const hasDirection = request.direction !== undefined;
  const hasTarget = request.target !== undefined;
  const selectorCount = Number(hasYaw) + Number(hasDirection) + Number(hasTarget);
  if (selectorCount !== 1) {
    reject("invalid_input", "provide exactly one of yaw, direction, or target");
  }

  let validatedYaw: number | null = null;
  let validatedDirection: MinecraftMoveDirection | null = null;
  let validatedTarget: { readonly x: number; readonly y: number; readonly z: number } | null = null;
  let pitch = 0;

  if (hasTarget) {
    if (request.pitch !== undefined) {
      reject("invalid_input", "target determines both yaw and pitch; do not combine target with pitch");
    }
    if (!isRecord(request.target)) {
      reject("invalid_input", "target must be an object with finite x, y, z");
    }
    validatedTarget = {
      x: requireFinite(request.target.x, "target.x"),
      y: requireFinite(request.target.y, "target.y"),
      z: requireFinite(request.target.z, "target.z"),
    };
  } else {
    pitch = request.pitch === undefined ? 0 : requireFinite(request.pitch, "pitch");
    if (pitch < -Math.PI / 2 || pitch > Math.PI / 2) {
      reject("invalid_input", "pitch must be within [-PI/2, PI/2]");
    }
    if (hasYaw) {
      validatedYaw = requireFinite(request.yaw, "yaw");
    } else {
      if (typeof request.direction !== "string" || !Object.hasOwn(DIRECTION_VECTORS, request.direction)) {
        reject("invalid_input", `direction must be one of ${Object.keys(DIRECTION_VECTORS).join(", ")}`);
      }
      validatedDirection = request.direction as MinecraftMoveDirection;
    }
  }

  const { bot } = execution;
  if (typeof bot.look !== "function") {
    reject("unsupported", "the transport does not support look");
  }

  let rawYaw: number;
  if (validatedTarget !== null) {
    const pos = selfPosition(bot);
    const eye = selfEyePosition(bot) ?? (pos === null ? null : { x: pos.x, y: pos.y + 1.62, z: pos.z });
    if (eye === null) {
      reject("invalid_input", "the body position is not readable for target look");
    }
    const dx = validatedTarget.x - eye.x;
    const dy = validatedTarget.y - eye.y;
    const dz = validatedTarget.z - eye.z;
    const horiz = Math.hypot(dx, dz);
    if (horiz < 1e-6 && Math.abs(dy) < 1e-6) {
      reject("invalid_input", "target coincides with current eye position");
    }
    if (horiz < 1e-6) {
      rawYaw = selfRotation(bot)?.yaw ?? 0;
      pitch = dy > 0 ? Math.PI / 2 : -Math.PI / 2;
    } else {
      rawYaw = Math.atan2(-dx, -dz);
      pitch = Math.atan2(dy, horiz);
    }
  } else if (validatedDirection !== null) {
    const vec = DIRECTION_VECTORS[validatedDirection];
    rawYaw = Math.atan2(-vec.x, -vec.z);
  } else {
    rawYaw = validatedYaw!;
  }

  const targetYaw = normalizeYaw(rawYaw);
  const expectedEffects = Object.freeze([
    Object.freeze({ kind: "self.pose", target: "self", expected: { yaw: targetYaw, pitch } }),
  ]);

  execution.markStarted();
  execution.checkContext();
  let lookInvoked = false;
  try {
    await raceWithSignal(
      () => execution.runSdk(() => Promise.resolve(bot.look?.(targetYaw, pitch, true))),
      execution.signal,
      () => {
        lookInvoked = true;
      }
    );
    if (typeof bot.waitForTicks === "function") {
      await raceWithSignal(
        () => execution.runSdk(() => Promise.resolve(bot.waitForTicks?.(1))),
        execution.signal
      );
    } else {
      await execution.sleep(60);
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      const cause = interruptionCause(execution);
      const rotation = selfRotation(bot);
      if (rotation === null) {
        return Object.freeze({
          status: "unknown",
          sdkOutcome: lookInvoked ? "unknown" : "not_invoked",
          observedOutcome: "unknown",
          stopReason: cause,
          expectedEffects,
          observedEffects: Object.freeze([]),
          effectsKnown: false,
          attribution: "unknown",
          evidenceRefs: Object.freeze([`readback:${execution.actionId}:look_aborted`]),
          diagnostics: Object.freeze([`look was interrupted (${cause}) before the pose could be read`]),
          summary: `look was interrupted (${cause}); the final pose is unconfirmed`,
        });
      }
      const yawError = Math.abs(angularDelta(normalizeYaw(rotation.yaw), targetYaw));
      const pitchError = Math.abs(rotation.pitch - pitch);
      const confirmed = yawError <= 0.01 && pitchError <= 0.01;
      return Object.freeze({
        status: confirmed ? "completed" : "unknown",
        sdkOutcome: lookInvoked ? "unknown" : "not_invoked",
        observedOutcome: confirmed ? "confirmed" : "not_observed",
        stopReason: confirmed ? null : cause,
        expectedEffects,
        observedEffects: Object.freeze([
          readbackEffect(execution, "self.pose", "self", {
            yaw: rotation.yaw,
            pitch: rotation.pitch,
          }),
        ]),
        effectsKnown: true,
        attribution: confirmed ? "exact_target_effect" : "observed_but_unattributed",
        evidenceRefs: Object.freeze([`readback:${execution.actionId}:look_aborted`]),
        diagnostics: Object.freeze([
          `look was interrupted (${cause}) after the pose was applied`,
        ]),
        summary: confirmed
          ? `look completed at ${formatLookPose(rotation.yaw, rotation.pitch)} despite the interrupted request`
          : `look was interrupted (${cause}); the observed pose differs from the request`,
      });
    }
    throw error;
  }

  const rotation = selfRotation(bot);
  if (rotation === null) {
    return Object.freeze({
      status: "unknown",
      sdkOutcome: "returned",
      observedOutcome: "unknown",
      stopReason: "pose_unreadable",
      expectedEffects,
      observedEffects: Object.freeze([]),
      effectsKnown: false,
      attribution: "unknown",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:pose_unreadable`]),
      summary: "look returned but the observed pose is unknown",
    });
  }
  const yawError = Math.abs(angularDelta(normalizeYaw(rotation.yaw), targetYaw));
  const pitchError = Math.abs(rotation.pitch - pitch);
  const confirmed = yawError <= 0.01 && pitchError <= 0.01;
  const observedEffects = Object.freeze([
    readbackEffect(execution, "self.pose", "self", { yaw: rotation.yaw, pitch: rotation.pitch }),
  ]);
  let lookingNote = "";
  if (confirmed && typeof bot.blockAtCursor === "function") {
    try {
      const hit = bot.blockAtCursor(5);
      if (hit === null) {
        lookingNote = "; looking_at=none";
      } else if (isRecord(hit) && typeof hit.name === "string" && hit.name.length > 0 && isRecord(hit.position)) {
        const hx = finiteNumber(hit.position.x);
        const hy = finiteNumber(hit.position.y);
        const hz = finiteNumber(hit.position.z);
        if (hx !== null && hy !== null && hz !== null) {
          lookingNote = `; looking_at=${hit.name}@(${Math.floor(hx)},${Math.floor(hy)},${Math.floor(hz)})`;
        }
      }
    } catch {
      // Crosshair lookup is best-effort factual context; never fail a confirmed look.
    }
  }
  return Object.freeze({
    status: confirmed ? "completed" : "unknown",
    sdkOutcome: "returned",
    observedOutcome: confirmed ? "confirmed" : "not_observed",
    stopReason: confirmed ? null : "pose_mismatch",
    expectedEffects,
    observedEffects,
    effectsKnown: true,
    attribution: confirmed ? "exact_target_effect" : "observed_but_unattributed",
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:pose`]),
    summary: confirmed
      ? `look completed at ${formatLookPose(rotation.yaw, rotation.pitch)}${lookingNote}`
      : `look returned but the observed pose differs (${formatLookPose(rotation.yaw, rotation.pitch)})`,
  });
}

function angularDelta(a: number, b: number): number {
  const twoPi = Math.PI * 2;
  let delta = (a - b) % twoPi;
  if (delta > Math.PI) delta -= twoPi;
  if (delta < -Math.PI) delta += twoPi;
  return delta;
}

// ------------------------------------------------------------------ press_keys

export async function executePressKeys(
  execution: MinecraftActionExecution,
  request: MinecraftPressKeysActionRequest
): Promise<MinecraftActionOutcome> {
  const rawKeys = request.keys;
  if (!isRecord(rawKeys)) reject("invalid_input", "keys must be an object of allowlisted booleans");
  const pressed: MinecraftControlKey[] = [];
  for (const [key, value] of Object.entries(rawKeys)) {
    if (!CONTROL_KEYS.includes(key as MinecraftControlKey)) {
      reject("invalid_input", `keys contains an unsupported control: ${key}`);
    }
    if (typeof value !== "boolean") {
      reject("invalid_input", `keys.${key} must be a boolean`);
    }
    if (value) pressed.push(key as MinecraftControlKey);
  }
  if (pressed.length === 0) reject("invalid_input", "keys must select at least one control");
  const durationMs = request.durationMs;
  if (!Number.isInteger(durationMs) || durationMs < 50 || durationMs > 10_000) {
    reject("invalid_input", "durationMs must be an integer between 50 and 10000");
  }
  assertTimeoutBound(request.timeoutMs, 15_000, "timeoutMs");

  const before = selfPosition(execution.bot);
  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "self.controls",
      target: "self",
      expected: { keys: pressed, heldForMs: durationMs, released: true },
    }),
    Object.freeze({ kind: "self.position", target: "self", expected: "observed displacement" }),
  ]);

  execution.markStarted();
  execution.checkContext();
  ensureNotAborted(execution);
  const lease = execution.acquireControls(pressed);
  let interrupted: string | null = null;
  try {
    await execution.sleep(durationMs);
    execution.checkContext();
  } catch (error) {
    if (!(error instanceof MinecraftActionInterruption)) throw error;
    interrupted = interruptionCause(execution);
  } finally {
    lease.release();
  }

  const after = selfPosition(execution.bot);
  const rotationAfter = selfRotation(execution.bot);
  const landing = landingStateOf(execution.bot, after);
  const release = lease.release();
  const moved =
    before !== null && after !== null ? horizontalDistance(before, after) : null;
  const observedEffects = Object.freeze([
    ...(before !== null && after !== null
      ? [
          readbackEffect(execution, "self.position", "self", {
            before,
            after,
            horizontal: moved,
            onGround: landing.onGround,
            supportStatus: landing.supportStatus,
          }),
          Object.freeze({
            kind: "self.landing",
            target: "self",
            observed: Object.freeze({
              feet: after,
              onGround: landing.onGround,
              supportStatus: landing.supportStatus,
            }),
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
    Object.freeze({
      kind: "self.controls",
      target: "self",
      observed: release,
      source: "control_state" as const,
      observedAt: execution.now(),
    }),
  ]);
  const effectsKnown = before !== null && after !== null && rotationAfter !== null;
  const releaseConfirmed = release.releaseConfirmed;
  const status = interrupted
    ? "cancelled"
    : !releaseConfirmed
      ? "unknown"
      : !effectsKnown
        ? "unknown"
        : "completed";
  const stopReason = interrupted ?? (releaseConfirmed ? null : "control_release_unconfirmed");
  const summary = interrupted
    ? `press_keys ${pressed.join("+")} was interrupted (${interrupted}); released=${String(release.released)}; displacement=${moved === null ? "unknown" : moved.toFixed(2)}`
    : `press_keys ${pressed.join("+")} held ${durationMs}ms; released=${String(release.releaseConfirmed)}; displacement=${moved === null ? "unknown" : moved.toFixed(2)}`;
  return Object.freeze({
    status,
    sdkOutcome: "returned",
    observedOutcome: effectsKnown ? "confirmed" : "unknown",
    stopReason,
    expectedEffects,
    observedEffects,
    effectsKnown,
    attribution: effectsKnown ? "exact_target_effect" : "unknown",
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:pose`, `readback:${execution.actionId}:controls`]),
    controlState: release,
    summary,
  });
}

// ------------------------------------------------------------------ move_step

interface Point3D {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * Allows brief knockback or step-down airborne settling (up to 350ms) when
 * vertical velocity is active, then re-reads the landed position so movement
 * starts from grounded coordinates instead of rejecting mid-arc.
 */
async function settleGroundedStart(
  execution: MinecraftActionExecution,
  initialStart: Point3D
): Promise<{
  readonly onGround: boolean;
  readonly start: Point3D;
}> {
  const { bot } = execution;
  if (isRecord(bot.entity) && bot.entity.onGround === true) {
    return { onGround: true, start: initialStart };
  }
  const vy =
    isRecord(bot.entity) &&
    isRecord(bot.entity.velocity) &&
    typeof bot.entity.velocity.y === "number"
      ? bot.entity.velocity.y
      : 0;
  const feetCell = readBlock(bot, {
    x: Math.floor(initialStart.x),
    y: Math.floor(initialStart.y),
    z: Math.floor(initialStart.z),
  });
  const inLiquid = feetCell.status === "observed" && isFluidBlock(feetCell.block);
  if (inLiquid || Math.abs(vy) <= 0.01) {
    return { onGround: false, start: initialStart };
  }
  const onGround = await waitForGround(execution, 350);
  const landed = selfPosition(bot) ?? initialStart;
  return { onGround, start: landed };
}

/** Execute one delegated jump from a grounded stance to an absolute feet position. */
export async function executeJumpTo(
  execution: MinecraftActionExecution,
  request: MinecraftJumpToActionRequest
): Promise<MinecraftActionOutcome> {
  const target = vec3Of(request.target);
  const { kind } = request;
  if (target === null) reject("invalid_input", "target must contain finite x, y and z coordinates");
  if (kind !== "jump" && kind !== "step" && kind !== "drop") {
    reject("invalid_input", 'kind must be "jump", "step", or "drop"');
  }
  assertTimeoutBound(request.timeoutMs, 15_000, "timeoutMs");

  const { bot } = execution;
  if (typeof bot.look !== "function") reject("unsupported", "the transport does not support bounded movement");
  if (bot.vehicle != null) reject("riding", "jump_to does not control a vehicle");
  const initialStart = selfPosition(bot);
  if (initialStart === null) reject("position_unreadable", "the body position is not readable");
  const { onGround } = await settleGroundedStart(execution, initialStart);
  if (!onGround) reject("not_grounded", "jump_to requires a grounded body");
  const start = selfPosition(bot);
  if (start === null) reject("position_unreadable", "the grounded body position is not readable");

  const totalHoriz = horizontalDistance(start, target);
  if (totalHoriz === 0 || !Number.isFinite(totalHoriz)) {
    reject("invalid_input", "target must have a finite horizontal offset from the body");
  }
  const ux = (target.x - start.x) / totalHoriz;
  const uz = (target.z - start.z) / totalHoriz;
  const sx = Math.floor(start.x);
  const sz = Math.floor(start.z);
  const tx = Math.floor(target.x);
  const tz = Math.floor(target.z);
  const inTargetCell = (position: Point3D) => Math.floor(position.x) === tx && Math.floor(position.z) === tz;
  const look = (yaw: number) => raceWithSignal(
    () => execution.runSdk(() => Promise.resolve(bot.look?.(yaw, 0, true))),
    execution.signal
  );

  execution.checkContext();
  ensureNotAborted(execution);
  let lease = execution.acquireControls([]);
  let stopReason: string | null = null;
  let interrupted = false;
  let jumped = false;
  let hasLeftGround = false;
  let forwardHeld = false;
  let backHeld = false;
  let brakeUntil: number | null = null;
  let lastProgress = 0;
  let lastProgressAt = execution.now();
  let yaw = Math.atan2(-ux, -uz);

  const releaseForward = () => {
    if (!forwardHeld) return;
    execution.runSdk(() => bot.setControlState?.("forward", false));
    forwardHeld = false;
  };

  try {
    execution.markStarted();
    await look(yaw);
    execution.checkContext();
    ensureNotAborted(execution);
    execution.runSdk(() => {
      bot.setControlState?.("jump", false);
      bot.setControlState?.("sneak", false);
      bot.setControlState?.("back", false);
    });
    lease = execution.acquireControls(["forward"], lease);
    forwardHeld = true;
    lastProgressAt = execution.now();

    while (execution.now() < execution.deadline) {
      execution.checkContext();
      ensureNotAborted(execution);
      const current = selfPosition(bot);
      if (current === null) {
        stopReason = "position_unreadable";
        break;
      }
      if (current.y < Math.min(start.y, target.y) - 1.5) {
        // The lease releases every held key immediately on leaving the loop.
        stopReason = "deviation";
        break;
      }
      const entity = isRecord(bot.entity) ? bot.entity : null;
      const grounded = entity?.onGround === true;
      const distanceToTarget = horizontalDistance(current, target);
      const speed = selfHorizontalSpeed(bot);

      if (brakeUntil !== null) {
        if (!grounded) {
          stopReason = "deviation";
          break;
        }
        if ((speed !== null && speed < 0.03) || execution.now() >= brakeUntil) break;
      } else if (hasLeftGround && grounded) {
        releaseForward();
        if (backHeld) {
          execution.runSdk(() => bot.setControlState?.("back", false));
          backHeld = false;
        }
        if (kind === "drop" && (!inTargetCell(current) || Math.abs(current.y - target.y) > 0.15)) {
          stopReason = "deviation";
          break;
        }
        if (!inTargetCell(current) && !(current.y >= target.y - 0.15 && distanceToTarget <= 0.75)) {
          stopReason = "deviation";
          break;
        }
        lease = execution.acquireControls(["sneak"], lease);
        brakeUntil = execution.now() + 200;
      } else {
        // Before takeoff, a zero-Y physics tick can clear onGround without a fall.
        if (
          !hasLeftGround &&
          (kind === "drop"
            ? (!grounded && (current.y < start.y - 0.05 || inTargetCell(current))) ||
              (inTargetCell(current) && current.y < start.y - 0.15)
            : (jumped || current.y < start.y - 0.12) && (!grounded || current.y > start.y + 0.12))
        ) {
          hasLeftGround = true;
          execution.runSdk(() => bot.setControlState?.("jump", false));
        }
        if (hasLeftGround) {
          const remaining = (target.x - current.x) * ux + (target.z - current.z) * uz;
          // Release sooner at higher speeds so coasting stays in the landing cell.
          if (kind === "drop") {
            if (inTargetCell(current) || remaining <= Math.max(0.35, BRAKING_TICKS * (speed ?? 0))) {
              releaseForward();
            }
            const shouldBrake = remaining < -0.05 || (remaining < 0.05 && (speed === null || speed > 0.02));
            if (shouldBrake && !backHeld) {
              lease = execution.acquireControls(["back"], lease);
              backHeld = true;
            } else if (!shouldBrake && backHeld) {
              execution.runSdk(() => bot.setControlState?.("back", false));
              backHeld = false;
            }
          } else {
            const brakeLead = Math.max(0.25, Math.min(0.5, BRAKING_TICKS * (speed ?? 0)));
            if (inTargetCell(current) && remaining <= brakeLead) releaseForward();
          }
        } else if (kind === "drop") {
          if (speed !== null && speed > 0.10) {
            releaseForward();
          } else if (!forwardHeld && (speed === null || speed <= 0.08)) {
            lease = execution.acquireControls(["forward"], lease);
            forwardHeld = true;
          }
        } else if (!jumped && grounded) {
          const atTakeoff = kind === "jump"
            ? Math.floor(current.x) !== sx || Math.floor(current.z) !== sz ||
              cellExitDistance(current, sx, sz, ux, uz) <= (totalHoriz <= 1.25 ? 0.45 : 0.30)
            : Math.hypot(
                Math.max(tx - current.x, 0, current.x - (tx + 1)),
                Math.max(tz - current.z, 0, current.z - (tz + 1))
              ) <= Math.max(0.55, 0.30 + 4.5 * (speed ?? 0));
          if (atTakeoff || entity?.isCollidedHorizontally === true) {
            lease = execution.acquireControls(["jump"], lease);
            jumped = true;
          }
        }
        if (forwardHeld && distanceToTarget > 0.20) {
          const desiredYaw = Math.atan2(current.x - target.x, current.z - target.z);
          if (Math.abs(normalizeYaw(desiredYaw - yaw)) > 0.02) {
            await look(desiredYaw);
            yaw = desiredYaw;
          }
        }
        const progress = (current.x - start.x) * ux + (current.z - start.z) * uz;
        if (progress > lastProgress + 0.02) {
          lastProgress = progress;
          lastProgressAt = execution.now();
        } else if (grounded && execution.now() - lastProgressAt >= WAYPOINT_STALL_MS) {
          stopReason = "blocked";
          break;
        }
      }
      const remainingMs = execution.deadline - execution.now();
      if (remainingMs > 0) await execution.sleep(Math.min(WAYPOINT_POLL_MS, remainingMs));
    }
    if (execution.now() >= execution.deadline && stopReason === null) stopReason = "timeout";
  } catch (error) {
    if (!(error instanceof MinecraftActionInterruption)) throw error;
    interrupted = true;
    stopReason = interruptionCause(execution);
  } finally {
    lease.release();
  }

  if (!interrupted && stopReason !== "deviation" && hasLeftGround && brakeUntil === null) {
    const settleMs = Math.min(150, execution.deadline - execution.now());
    if (settleMs > 0) {
      try {
        await waitForGround(execution, settleMs);
        execution.checkContext();
        ensureNotAborted(execution);
      } catch (error) {
        if (!(error instanceof MinecraftActionInterruption)) throw error;
        interrupted = true;
        stopReason = interruptionCause(execution);
      }
    }
  }

  const release = lease.release();
  const end = selfPosition(bot);
  const entity = isRecord(bot.entity) ? bot.entity : null;
  const endedOnGround = typeof entity?.onGround === "boolean" ? entity.onGround : null;
  const support = observeEndSupport(bot, end, endedOnGround);
  const travelled = end === null ? null : horizontalDistance(start, end);
  const effectsKnown = end !== null && endedOnGround !== null && support.supportObserved && release.releaseConfirmed;
  if (stopReason === null) {
    if (!effectsKnown) stopReason = end === null ? "position_unreadable" : "landing_unconfirmed";
    else if (!hasLeftGround || endedOnGround !== true || !support.supportKnown) stopReason = "landing_unconfirmed";
    else if (!inTargetCell(end) || Math.abs(end.y - target.y) > 0.15) stopReason = "deviation";
  }
  const status = !effectsKnown
    ? "unknown"
    : interrupted
      ? "cancelled"
      : stopReason === null
        ? "completed"
        : (travelled ?? 0) > 0.05 || Math.abs(end.y - start.y) > 0.05
          ? "partial"
          : "failed";
  return Object.freeze({
    status,
    sdkOutcome: "returned",
    observedOutcome: status === "completed" ? "confirmed" : effectsKnown ? "not_observed" : "unknown",
    stopReason,
    effectsKnown,
    attribution: status === "completed" ? "exact_target_effect" : effectsKnown ? "observed_but_unattributed" : "unknown",
    expectedEffects: Object.freeze([
      { kind: "self.position", target: "self", expected: target },
      { kind: "self.on_ground", target: "self", expected: true },
    ]),
    observedEffects: Object.freeze([
      ...(end === null ? [] : [readbackEffect(execution, "self.position", "self", {
        start, end, travelled, onGround: endedOnGround, supportStatus: support.block?.status ?? null,
      })]),
      { kind: "self.controls", target: "self", observed: release, source: "control_state" as const, observedAt: execution.now() },
    ]),
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:pose`, `readback:${execution.actionId}:controls`]),
    controlState: release,
    summary: `jump_to ${status}${stopReason === null ? "" : ` (${stopReason})`}`,
  });
}

const CLIMBABLE_BLOCKS: ReadonlySet<string> = CLIMBABLE_BLOCK_NAMES;
const CLIMB_STALL_MS = 1_200;

function observedClimbableBlockAt(bot: MinecraftActionBotView, pos: Point3D): string | null {
  const fx = Math.floor(pos.x);
  const fy = Math.floor(pos.y);
  const fz = Math.floor(pos.z);
  const feet = readBlock(bot, { x: fx, y: fy, z: fz });
  if (feet.status === "observed") {
    const name = blockNameOf(feet.block);
    if (name !== null && CLIMBABLE_BLOCKS.has(name)) return name;
  }
  const below = readBlock(bot, { x: fx, y: fy - 1, z: fz });
  if (below.status === "observed") {
    const name = blockNameOf(below.block);
    if (name !== null && CLIMBABLE_BLOCKS.has(name)) return name;
  }
  return null;
}

function isObservedNonClimbableCell(
  bot: MinecraftActionBotView,
  x: number,
  y: number,
  z: number
): boolean {
  const read = readBlock(bot, { x, y, z });
  if (read.status !== "observed") return false;
  const name = blockNameOf(read.block);
  return name !== null && !CLIMBABLE_BLOCKS.has(name);
}

/**
 * Execute one bounded climb segment along observed `ladder`, `vine`, or
 * `scaffolding` cells. Never chooses a destination, clears obstacles, or
 * selects a recovery target.
 */
export async function executeClimbSegment(
  execution: MinecraftActionExecution,
  request: MinecraftClimbSegmentActionRequest
): Promise<MinecraftActionOutcome> {
  const target = vec3Of(request.target);
  if (target === null) {
    reject("invalid_input", "target must contain finite x, y and z coordinates");
  }
  if (request.waypoints !== undefined) {
    if (
      !Array.isArray(request.waypoints) ||
      request.waypoints.length === 0 ||
      request.waypoints.length > 16 ||
      request.waypoints.some((point) => vec3Of(point) === null)
    ) {
      reject("invalid_input", "waypoints must be a non-empty list of up to 16 finite positions");
    }
  }
  assertTimeoutBound(request.timeoutMs, 15_000, "timeoutMs");

  const { bot } = execution;
  if (typeof bot.look !== "function") {
    reject("unsupported", "the transport does not support bounded movement");
  }
  if (bot.vehicle != null) {
    reject("riding", "climb_segment does not control a vehicle");
  }
  const start = selfPosition(bot);
  if (start === null) {
    reject("position_unreadable", "the body position is not readable");
  }
  const startEntity = isRecord(bot.entity) ? bot.entity : null;
  const startGrounded = startEntity?.onGround === true;
  const startClimbable = observedClimbableBlockAt(bot, start);
  const targetClimbable = observedClimbableBlockAt(bot, target);
  if (!startGrounded && startClimbable === null) {
    reject("not_climbable", "climb_segment requires a grounded stance or an observed climbable block");
  }

  const totalHoriz = horizontalDistance(start, target);
  const totalVert = target.y - start.y;
  if (totalHoriz <= 0.05 && Math.abs(totalVert) <= 0.05) {
    reject("invalid_input", "target must differ from the starting position");
  }

  // Verify climbable evidence before dispatching movement for pure vertical climbs.
  if (totalHoriz <= 0.45 && Math.abs(totalVert) > 0.15) {
    const stepDir = totalVert > 0 ? 1 : -1;
    const sx = Math.floor(start.x);
    const sy = Math.floor(start.y);
    const sz = Math.floor(start.z);
    if (
      startClimbable === null &&
      targetClimbable === null &&
      isObservedNonClimbableCell(bot, sx, sy, sz) &&
      isObservedNonClimbableCell(bot, sx, sy + stepDir, sz)
    ) {
      reject(
        "climbable_missing",
        `no observed ladder, vine, or scaffolding along vertical climb from (${sx},${sy},${sz})`
      );
    }
  }

  const tx = Math.floor(target.x);
  const tz = Math.floor(target.z);
  const belowTargetRead = readBlock(bot, { x: tx, y: Math.floor(target.y) - 1, z: tz });
  const belowTargetName =
    belowTargetRead.status === "observed" ? blockNameOf(belowTargetRead.block) : null;
  const targetHasSolidFloor =
    belowTargetRead.status === "observed" &&
    isSolid(belowTargetRead.block) &&
    (belowTargetName === null || !CLIMBABLE_BLOCKS.has(belowTargetName));
  const requireGroundedFinish = totalVert < -0.15 && targetHasSolidFloor;
  const look = (yaw: number) =>
    raceWithSignal(
      () => execution.runSdk(() => Promise.resolve(bot.look?.(yaw, 0, true))),
      execution.signal
    );

  execution.checkContext();
  ensureNotAborted(execution);
  let lease = execution.acquireControls([]);
  let stopReason: string | null = null;
  let interrupted = false;
  let forwardHeld = false;
  let jumpHeld = false;
  let sneakHeld = false;
  let yaw =
    totalHoriz > 0.05
      ? Math.atan2(start.x - target.x, start.z - target.z)
      : (selfRotation(bot)?.yaw ?? 0);
  let bestRemaining = distance(start, target);
  let lastProgressAt = execution.now();

  const syncControl = (key: "forward" | "jump" | "sneak", want: boolean) => {
    const held = key === "forward" ? forwardHeld : key === "jump" ? jumpHeld : sneakHeld;
    if (want === held) return;
    if (want) {
      lease = execution.acquireControls([key], lease);
    } else {
      execution.runSdk(() => bot.setControlState?.(key, false));
    }
    if (key === "forward") forwardHeld = want;
    else if (key === "jump") jumpHeld = want;
    else sneakHeld = want;
  };

  try {
    execution.markStarted();
    if (totalHoriz > 0.05) {
      await look(yaw);
    }
    execution.checkContext();
    ensureNotAborted(execution);
    execution.runSdk(() => {
      bot.setControlState?.("forward", false);
      bot.setControlState?.("back", false);
      bot.setControlState?.("left", false);
      bot.setControlState?.("right", false);
      bot.setControlState?.("jump", false);
      bot.setControlState?.("sneak", false);
      bot.setControlState?.("sprint", false);
    });
    lastProgressAt = execution.now();

    while (execution.now() < execution.deadline) {
      execution.checkContext();
      ensureNotAborted(execution);
      const current = selfPosition(bot);
      if (current === null) {
        stopReason = "position_unreadable";
        break;
      }
      const entity = isRecord(bot.entity) ? bot.entity : null;
      const grounded = entity?.onGround === true;
      const climbableHere = observedClimbableBlockAt(bot, current);
      const horizDist = horizontalDistance(current, target);
      const vertDist = Math.abs(current.y - target.y);
      const inTargetColumn = Math.floor(current.x) === tx && Math.floor(current.z) === tz;

      if ((horizDist <= 0.45 || inTargetColumn) && vertDist <= 0.35) {
        if (requireGroundedFinish ? grounded : grounded || climbableHere !== null) {
          break;
        }
      }

      if (
        horizDist > Math.max(1.35, totalHoriz + 0.85) ||
        current.y < Math.min(start.y, target.y) - 1.5 ||
        current.y > Math.max(start.y, target.y) + 1.5
      ) {
        stopReason = "deviation";
        break;
      }

      const ascending = target.y - current.y > 0.15;
      const descending =
        current.y - target.y > 0.15 ||
        (requireGroundedFinish && !grounded && current.y > target.y + 0.01);

      // Detect missing climbable blocks mid-column so we stop cleanly instead of falling blindly.
      if ((ascending || descending) && horizDist <= 0.65 && vertDist > 0.35) {
        const cx = Math.floor(current.x);
        const cy = Math.floor(current.y);
        const cz = Math.floor(current.z);
        const stepDir = ascending ? 1 : -1;
        if (
          climbableHere === null &&
          isObservedNonClimbableCell(bot, cx, cy, cz) &&
          isObservedNonClimbableCell(bot, cx, cy + stepDir, cz)
        ) {
          stopReason = "climbable_missing";
          break;
        }
      }

      if (horizDist > 0.12) {
        const desiredYaw = Math.atan2(current.x - target.x, current.z - target.z);
        if (Math.abs(normalizeYaw(desiredYaw - yaw)) > 0.04) {
          await look(desiredYaw);
          yaw = desiredYaw;
        }
      }

      if (ascending) {
        syncControl("sneak", false);
        syncControl("jump", true);
        syncControl("forward", horizDist > 0.18);
      } else if (descending) {
        syncControl("jump", false);
        // On ladder/vine, holding sneak clings in place; on scaffolding, sneak descends through it.
        const descendThroughScaffolding = climbableHere === "scaffolding";
        syncControl("sneak", descendThroughScaffolding);
        syncControl("forward", horizDist > 0.18);
      } else {
        // Horizontal entry onto a climbable column or exit onto an adjacent ledge.
        syncControl("sneak", false);
        syncControl("jump", target.y > current.y + 0.05 && climbableHere !== null);
        syncControl("forward", horizDist > 0.15);
      }

      const remaining3d = distance(current, target);
      if (remaining3d < bestRemaining - 0.03) {
        bestRemaining = remaining3d;
        lastProgressAt = execution.now();
      } else if (execution.now() - lastProgressAt >= CLIMB_STALL_MS) {
        stopReason = "blocked";
        break;
      }

      const remainingMs = execution.deadline - execution.now();
      if (remainingMs > 0) await execution.sleep(Math.min(WAYPOINT_POLL_MS, remainingMs));
    }
    if (execution.now() >= execution.deadline && stopReason === null) {
      stopReason = "timeout";
    }
  } catch (error) {
    if (!(error instanceof MinecraftActionInterruption)) throw error;
    interrupted = true;
    stopReason = interruptionCause(execution);
  } finally {
    lease.release();
  }

  const release = lease.release();
  const end = selfPosition(bot);
  const entity = isRecord(bot.entity) ? bot.entity : null;
  const endedOnGround = typeof entity?.onGround === "boolean" ? entity.onGround : null;
  const endedClimbable = end === null ? null : observedClimbableBlockAt(bot, end);
  const travelled3d = end === null ? null : distance(start, end);
  const effectsKnown = end !== null && release.releaseConfirmed;
  if (stopReason === null) {
    if (!effectsKnown) {
      stopReason = end === null ? "position_unreadable" : "controls_unreleased";
    } else {
      const endHoriz = horizontalDistance(end, target);
      const endVert = Math.abs(end.y - target.y);
      const endInTargetColumn = Math.floor(end.x) === tx && Math.floor(end.z) === tz;
      if ((endHoriz > 0.5 && !endInTargetColumn) || endVert > 0.4) {
        stopReason = "deviation";
      } else if (endedOnGround !== true && endedClimbable === null) {
        stopReason = "landing_unconfirmed";
      }
    }
  }

  const status = !effectsKnown
    ? "unknown"
    : interrupted
      ? "cancelled"
      : stopReason === null
        ? "completed"
        : (travelled3d ?? 0) > 0.05
          ? "partial"
          : "failed";
  return Object.freeze({
    status,
    sdkOutcome: "returned",
    observedOutcome:
      status === "completed" ? "confirmed" : effectsKnown ? "not_observed" : "unknown",
    stopReason,
    effectsKnown,
    attribution:
      status === "completed"
        ? "exact_target_effect"
        : effectsKnown
          ? "observed_but_unattributed"
          : "unknown",
    expectedEffects: Object.freeze([
      { kind: "self.position", target: "self", expected: target },
    ]),
    observedEffects: Object.freeze([
      ...(end === null
        ? []
        : [
            readbackEffect(execution, "self.position", "self", {
              start,
              end,
              travelled: travelled3d,
              onGround: endedOnGround,
              climbable: endedClimbable,
            }),
          ]),
      {
        kind: "self.controls",
        target: "self",
        observed: release,
        source: "control_state" as const,
        observedAt: execution.now(),
      },
    ]),
    evidenceRefs: Object.freeze([
      `readback:${execution.actionId}:pose`,
      `readback:${execution.actionId}:controls`,
    ]),
    controlState: release,
    summary: `climb_segment ${status}${stopReason === null ? "" : ` (${stopReason})`}`,
  });
}

export async function executeMoveStep(
  execution: MinecraftActionExecution,
  request: MinecraftMoveStepActionRequest
): Promise<MinecraftActionOutcome> {
  const direction = request.direction;
  if (!(typeof direction === "string" && direction in DIRECTION_VECTORS)) {
    reject("invalid_input", `direction must be one of ${Object.keys(DIRECTION_VECTORS).join(", ")}`);
  }
  const requestedDistance = requireFinite(request.distance, "distance");
  if (requestedDistance < 0.25 || requestedDistance > 8) {
    reject("invalid_input", "distance must be between 0.25 and 8 blocks");
  }
  const maxDurationMs = request.maxDurationMs ?? 3000;
  if (!Number.isInteger(maxDurationMs) || maxDurationMs < 100 || maxDurationMs > 5000) {
    reject("invalid_input", "maxDurationMs must be an integer between 100 and 5000");
  }
  assertTimeoutBound(request.timeoutMs, 8000, "timeoutMs");
  const { bot } = execution;
  if (typeof bot.look !== "function") {
    reject("unsupported", "the transport does not support bounded movement");
  }
  const initialStart = selfPosition(bot);
  if (initialStart === null) reject("invalid_input", "the body position is not readable");
  const { onGround, start } = await settleGroundedStart(execution, initialStart);
  if (!onGround) {
    reject(
      "not_grounded",
      `move_step requires a grounded body${waterStopHint(bot, start)}`
    );
  }
  if (bot.vehicle !== null && bot.vehicle !== undefined) {
    reject("riding", "move_step does not control a vehicle");
  }

  const vector = DIRECTION_VECTORS[direction];
  const yaw = Math.atan2(-vector.x, -vector.z);
  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "self.position",
      target: "self",
      expected: { direction, distance: requestedDistance },
    }),
    Object.freeze({ kind: "self.on_ground", target: "self", expected: true }),
  ]);
  const evidenceRefs = [`readback:${execution.actionId}:start`, `readback:${execution.actionId}:end`];

  execution.markStarted();
  execution.checkContext();
  await raceWithSignal(
    () => execution.runSdk(() => Promise.resolve(bot.look?.(yaw, 0, true))),
    execution.signal
  );
  ensureNotAborted(execution);
  let lease = execution.acquireControls([]);
  let stopReason: string | null = null;
  let stopFacts: MinecraftMoveStopFacts | null = null;
  let stopObstruction: MovementObstruction | null = null;
  let stopHazardDetail: string | null = null;
  let stoppedAtGap = false;
  let cornerBlockerHint = "";
  let forwardHeld = false;
  let jumpHeld = false;
  let jumpLandingY: number | undefined;
  let jumpAirborne = false;
  let jumpSettleMargin = JUMP_APEX_SETTLE_MARGIN;
  let flushRecoveryAttempted = false;
  let previousY = start.y;
  let interrupted: string | null = null;
  let lastProgressAt = execution.now();
  let lastProgress = 0;
  const controlDeadline = execution.now() + maxDurationMs;
  const allowStepUp = request.allowStepUp === true;
  const lateralAxis = vector.x === 0 ? "x" : "z";
  const cardinal = vector.x === 0 || vector.z === 0;
  const alignedCells = new Set<string>();
  let lastGroundedPosition = start;
  let alignment: { from: number; to: number; key: "left" | "right" } | null = null;

  function hold(key: MinecraftControlKey, held: boolean): void {
    if (held && !lease.keys.includes(key)) {
      lease = execution.acquireControls([key], lease);
    } else {
      execution.runSdk(() => bot.setControlState?.(key, held));
    }
  }

  try {
    for (let firstProbe = true; execution.now() < controlDeadline && execution.now() < execution.deadline; firstProbe = false) {
      if (!firstProbe) await execution.sleep(50);
      execution.checkContext();
      const current = selfPosition(bot);
      if (current === null) {
        stopReason = "position_unreadable";
        break;
      }
      const progress = signedProgress(start, current, vector);
      if (lateralOffset(start, current, vector) > MOVE_LATERAL_TOLERANCE) {
        stopReason = "lateral_deviation";
        break;
      }
      if (progress >= requestedDistance - 0.15) break;
      const remainingStep = requestedDistance - progress;
      const lookahead = Math.min(0.7, remainingStep);
      const aheadPoint = { x: current.x + vector.x * lookahead, y: current.y, z: current.z + vector.z * lookahead };
      const feet = movementCell(current);
      const ahead = movementCell(aheadPoint);
      const grounded = isRecord(bot.entity) && bot.entity.onGround === true;
      if (grounded) lastGroundedPosition = current;
      const departingFloor = !grounded && current.y < lastGroundedPosition.y ? lastGroundedPosition : undefined;
      let terrain = probeStep(bot, current, vector.x, vector.z, lookahead, remainingStep, true, allowStepUp, departingFloor);
      if (!grounded && jumpLandingY !== undefined &&
        current.y > jumpLandingY && current.y <= jumpLandingY + jumpSettleMargin &&
        terrain.obstruction === null && (terrain.problem === null || terrain.problem === "edge")) {
        terrain = stepTerrain(bot, { ...current, y: jumpLandingY }, { ...aheadPoint, y: jumpLandingY }, false, false, undefined, true);
      }
      const collided = isRecord(bot.entity) && bot.entity.isCollidedHorizontally === true;
      let step = terrain.problem === null && terrain.jumpFace !== null ? terrain : null;
      if (allowStepUp && grounded && step === null && terrain.problem === null) {
        const jumpLead = Math.max(0.7, 0.35 + 4.5 * (selfHorizontalSpeed(bot) ?? 0.215));
        const lead = Math.min(remainingStep, jumpLead);
        if (lead > lookahead) {
          const probe = { x: current.x + vector.x * lead, y: current.y, z: current.z + vector.z * lead };
          const predicted = stepTerrain(bot, current, probe, false, true);
          if (predicted.problem === null && predicted.jumpFace !== null &&
            (predicted.jumpFace.distance <= jumpLead || collided)) step = predicted;
        }
      }
      if (jumpLandingY !== undefined) {
        if (grounded && (jumpAirborne || step === null || current.y >= jumpLandingY - MOVEMENT_EPSILON)) {
          jumpLandingY = undefined;
        }
        jumpAirborne = !grounded;
      }
      let problem = terrain.problem;
      let overhangHazardDetail: string | null = null;
      if (grounded && ahead.x === feet.x && ahead.z === feet.z) {
        if (problem === "edge") {
          const overhang = groundedOverhangExit(bot, current, feet, vector.x, vector.z, remainingStep, true, allowStepUp);
          problem = overhang.problem;
          overhangHazardDetail = overhang.hazardDetail;
        } else if (isCurrentHazardSurface(terrain, feet)) {
          const exit = hazardSurfaceExit(
            bot, current, feet, vector.x, vector.z, remainingStep, true, allowStepUp, hazardDetailOf(terrain)
          );
          problem = exit.problem;
          overhangHazardDetail = exit.hazardDetail;
        }
      }
      if (progress - lastProgress >= 0.02) {
        lastProgressAt = execution.now();
        lastProgress = progress;
      }
      const idleMs = execution.now() - lastProgressAt;
      const steppingUp = step !== null || jumpLandingY !== undefined;
      const ascending = !grounded && current.y > previousY;
      previousY = current.y;
      const stalled = idleMs >= (steppingUp ? 550 : 250) && !(steppingUp && ascending);

      if (problem === null && alignment === null && step?.jumpFace && !step.gapJump &&
        step.jumpFace.distance <= 0.36 && grounded && !flushRecoveryAttempted && idleMs >= 300) {
        const rear = {
          x: current.x - vector.x * 0.35, y: current.y, z: current.z - vector.z * 0.35,
        };
        if (stepTerrain(bot, current, rear, false, false).problem === null) {
          flushRecoveryAttempted = true;
          if (forwardHeld) hold("forward", false);
          if (jumpHeld) hold("jump", false);
          forwardHeld = false;
          jumpHeld = false;
          jumpLandingY = undefined;
          const backDeadline = Math.min(execution.now() + 125, controlDeadline, execution.deadline);
          let backed = current;
          try {
            hold("back", true);
            while (execution.now() < backDeadline) {
              await execution.sleep(Math.min(25, backDeadline - execution.now()));
              execution.checkContext();
              const position = selfPosition(bot);
              if (position === null) {
                stopReason = "position_unreadable";
                break;
              }
              backed = position;
              if (signedProgress(position, current, vector) >= 0.18 ||
                stepTerrain(bot, position, rear, false, false).problem !== null) break;
            }
          } finally {
            hold("back", false);
          }
          if (stopReason !== null) break;
          lastProgressAt = execution.now();
          lastProgress = signedProgress(start, backed, vector);
          continue;
        }
      }

      if (alignment !== null && problem !== "terrain_unknown" && problem !== "hazard") {
        const lateral = current[lateralAxis];
        const remaining = alignment.to - lateral;
        const signedRemaining = Math.sign(alignment.to - alignment.from) * remaining;
        const reachedLane =
          terrain.problem === null &&
          (Math.abs(remaining) <= 0.06 || (signedRemaining < 0 && Math.abs(remaining) <= 0.14));
        const sameAllowedCell =
          Math.floor(lateral) === Math.floor(alignment.from) ||
          Math.floor(lateral) === Math.floor(alignment.to);
        if (!sameAllowedCell ||
          Math.abs(lateral - alignment.from) > MAX_ALIGNMENT_SHIFT + MOVEMENT_EPSILON ||
          signedRemaining < -0.14) {
          problem = "blocked";
        } else if (reachedLane) {
          hold(alignment.key, false);
          hold("sneak", false);
          alignment = null;
          lastProgressAt = execution.now();
        } else {
          const lateralObstruction = movementObstruction(bot, current, { ...current, [lateralAxis]: alignment.to });
          if (!stalled && grounded && lateralObstruction === null &&
            findHitboxSupport(bot, current.x, current.y, current.z)) continue;
          if (lateralObstruction?.problem === "hazard") {
            stopHazardDetail = `hazard ${lateralObstruction.name} at (${cellKey(lateralObstruction.cell)})`;
          } else if (lateralObstruction?.problem === "blocked") {
            cornerBlockerHint = `; corner_blocker=(${cellKey(lateralObstruction.cell)}):${lateralObstruction.name} (body hitbox +-0.30 clips the lane)`;
          }
          problem = lateralObstruction?.problem ?? "blocked";
        }
      }

      if (problem === "blocked" && terrain.obstruction !== null) {
        const blocker = terrain.obstruction;
        const origin = current[lateralAxis];
        const straddledOpenOpening = cardinal &&
          [Math.floor(origin - PLAYER_HALF_WIDTH), Math.floor(origin + PLAYER_HALF_WIDTH)]
            .some((c) => isOpenGateOrDoorAt(bot, { ...ahead, [lateralAxis]: c }));
        const hasCornerBlocker = blocker.cell[lateralAxis] !== ahead[lateralAxis] || blocker.name.endsWith("_door");
        const lateralBlocker = hasCornerBlocker || straddledOpenOpening;
        if (hasCornerBlocker) {
          cornerBlockerHint = `; corner_blocker=(${cellKey(blocker.cell)}):${blocker.name} (body hitbox +-0.30 clips the lane)`;
        }
        const feetKey = cellKey(feet);
        if (alignment === null && !alignedCells.has(feetKey) && !stalled && grounded && cardinal && lateralBlocker) {
          const lane = centeringLane(bot, current, aheadPoint, lateralAxis, true, allowStepUp, straddledOpenOpening);
          if (lane !== null) {
            const right = lateralAxis === "x" ? -vector.z : vector.x;
            const key = (lane - origin) * right > 0 ? "right" : "left";
            if (forwardHeld) hold("forward", false);
            if (jumpHeld) hold("jump", false);
            forwardHeld = false;
            jumpHeld = false;
            alignedCells.add(feetKey);
            alignment = { from: origin, to: lane, key };
            hold("sneak", true);
            hold(key, true);
            lastProgressAt = execution.now();
            lastProgress = progress;
            continue;
          }
        }
      }
      if (problem !== null || stalled) {
        stopFacts = moveStopFacts(bot, current, feet, ahead);
        stopObstruction = terrain.obstruction;
        if (problem === "hazard" && stopHazardDetail === null) {
          stopHazardDetail = overhangHazardDetail ?? hazardDetailOf(terrain);
        }
        stoppedAtGap = terrain.gapJump && !allowStepUp;
        stopReason = problem ?? "blocked";
        break;
      }

      if (!forwardHeld) hold("forward", true);
      forwardHeld = true;
      const jumping = grounded ? step : null;
      const shouldJump = jumping !== null;
      if (shouldJump !== jumpHeld) hold("jump", shouldJump);
      jumpHeld = shouldJump;
      if (jumping !== null && jumpLandingY === undefined) {
        jumpLandingY = current.y + jumping.rise;
        jumpSettleMargin = jumping.gapJump ? VANILLA_JUMP_RISE - jumping.rise + MOVEMENT_EPSILON : JUMP_APEX_SETTLE_MARGIN;
      }
    }
    if (stopReason === null) {
      const current = selfPosition(bot);
      const progress = current === null ? 0 : signedProgress(start, current, vector);
      const lateral =
        current === null ? 0 : lateralOffset(start, current, vector);
      if (lateral > MOVE_LATERAL_TOLERANCE) stopReason = "lateral_deviation";
      else if (progress < requestedDistance - 0.15) stopReason = "time_limit";
      else if (progress > requestedDistance + MOVE_OVERSHOOT_TOLERANCE) {
        stopReason = "overshoot";
      }
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = interruptionCause(execution);
      stopReason = interrupted;
    } else {
      throw error;
    }
  } finally {
    lease.release();
  }

  const release = lease.release();
  let landed = false;
  if (interrupted === null) {
    try {
      landed = await waitForGround(execution, 800);
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted = interruptionCause(execution);
      stopReason = interrupted;
    }
  }
  // The landing wait may still move the body. Sample the final position,
  // support and grounded state only after it completes.
  const end = selfPosition(bot);
  const progress = end === null ? null : signedProgress(start, end, vector);
  const lateral = end === null ? null : lateralOffset(start, end, vector);
  const travelled = end === null ? null : horizontalDistance(start, end);
  const endedOnGround = isRecord(bot.entity) && typeof bot.entity.onGround === "boolean"
    ? bot.entity.onGround
    : null;
  const endSupportRead = observeEndSupport(bot, end, endedOnGround);
  const endSupportPosition = endSupportRead.position;
  const endSupport = endSupportRead.block;
  const supportKnown = endSupportRead.supportKnown;
  const effectsKnown =
    end !== null &&
    progress !== null &&
    lateral !== null &&
    endedOnGround !== null &&
    endSupportRead.supportObserved;
  const withinLateral =
    lateral !== null && lateral <= MOVE_LATERAL_TOLERANCE;
  const reached =
    progress !== null &&
    progress >= requestedDistance - 0.15 &&
    progress <= requestedDistance + MOVE_OVERSHOOT_TOLERANCE &&
    withinLateral;
  if (lateral !== null && !withinLateral && !reached) {
    // A final position far off the requested heading is the most specific
    // failure fact, even when the forward projection also timed out.
    stopReason = "lateral_deviation";
  }
  if (
    stopReason === null &&
    progress !== null &&
    progress > requestedDistance + MOVE_OVERSHOOT_TOLERANCE
  ) {
    stopReason = "overshoot";
  }
  if (
    stopReason === null &&
    reached &&
    (endedOnGround !== true || !supportKnown)
  ) {
    stopReason = "landing_unconfirmed";
  }
  const status = interrupted
    ? progress !== null && progress > 0.05
      ? "partial"
      : "cancelled"
    : !effectsKnown || !release.releaseConfirmed
      ? "unknown"
      : stopReason === null && reached && endedOnGround === true && supportKnown
        ? "completed"
        : progress !== null && progress > 0.05
          ? "partial"
          : "failed";
  const observedEffects = Object.freeze([
    ...(end !== null && travelled !== null && progress !== null
      ? [
          readbackEffect(execution, "self.position", "self", {
            start,
            end,
            travelled,
            progress,
            lateral,
            requestedDistance,
            onGround: endedOnGround,
            supportStatus: endSupport?.status ?? null,
          }),
        ]
      : []),
    ...(stopFacts === null
      ? []
      : [readbackEffect(execution, "move.stop_facts", "self", stopFacts)]),
    ...(endSupportPosition !== null && endSupport !== null && endSupport.status === "observed"
      ? [
          Object.freeze({
            kind: "world.support_block",
            target: cellKey(endSupportPosition),
            observed: blockNameOf(endSupport.block),
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
    Object.freeze({
      kind: "self.controls",
      target: "self",
      observed: release,
      source: "control_state" as const,
      observedAt: execution.now(),
    }),
  ]);
  const stopFactsHint =
    stopFacts === null
      ? ""
      : (() => {
          const aboveHead = blockNameAt(bot, {
            x: stopFacts.ahead.x,
            y: stopFacts.ahead.y + 1,
            z: stopFacts.ahead.z,
          });
          const pieces = [
            `ahead(${cellKey(stopFacts.ahead)})=${stopFacts.headBlock ?? stopFacts.headStatus}`,
            ...(aboveHead === null ? [] : [`ahead_head(${stopFacts.ahead.x},${stopFacts.ahead.y + 1},${stopFacts.ahead.z})=${aboveHead}`]),
            `support(${cellKey(stopFacts.support)})=${stopFacts.supportBlock ?? stopFacts.supportStatus}`,
            ...(stopFacts.drop === undefined ? [] : [`drop=${stopFacts.drop}`]),
            ...(stopReason === "hazard" && stopHazardDetail !== null ? [stopHazardDetail] : []),
          ];
          const edgeHint =
            stopReason === "edge"
              ? " (move.step stops at >1-block drops or hazards; move.travel_to or move.descend supports multi-block drops)"
              : "";
          const blockedHint = (() => {
            if (stopReason !== "blocked") return "";
            if (stoppedAtGap) return " (the lower support ends before the step face; a jump requires allowStepUp)";
            if (stopFacts.headBlock?.endsWith("_door")) return " (the door panel obstructs the requested direction)";
            const stanceY = (end ?? start).y;
            const barrier = stopObstruction ??
              [stopFacts.ahead, { ...stopFacts.ahead, y: stopFacts.ahead.y - 1 }].flatMap((cell) => {
                const read = readBlock(bot, cell);
                if (read.status !== "observed") return [];
                const name = blockNameOf(read.block);
                if (name === null) return [];
                return movementShapes(read.block, name).map(([, minY, , , maxY]) =>
                  ({ name, bottom: cell.y + minY, top: cell.y + maxY }));
              }).find(({ bottom, top }) => bottom <= stanceY + AUTO_STEP_HEIGHT && top > stanceY + MAX_STEP_HEIGHT);
            if (barrier !== undefined && barrier.bottom <= stanceY + AUTO_STEP_HEIGHT &&
              barrier.top > stanceY + MAX_STEP_HEIGHT) {
              return barrier.name.endsWith("_fence_gate")
                ? ` (closed ${barrier.name} is 1.5 blocks tall and cannot be jumped over; interact to open or route around)`
                : ` (${barrier.name} is ${(barrier.top - stanceY).toFixed(1)} blocks tall and cannot be jumped over from current height — route around, step from higher ground, or mine)`;
            }
            const portalLintelHint = (
              ceilingCell: MinecraftBlockPosition,
              ceilingName: string | null
            ): string | null => {
              const portalCell = { x: ceilingCell.x, y: ceilingCell.y - 1, z: ceilingCell.z };
              const portalName = blockNameAt(bot, portalCell);
              if (portalName === null || !MOVEMENT_PORTALS.has(portalName)) return null;
              let floorY = portalCell.y;
              for (let depth = 1; depth <= 3; depth += 1) {
                if (blockNameAt(bot, { x: portalCell.x, y: portalCell.y - depth, z: portalCell.z }) === portalName) {
                  floorY = portalCell.y - depth;
                } else {
                  break;
                }
              }
              const frameLabel = ceilingName ?? "block";
              return floorY < portalCell.y
                ? ` (${portalName} top frame ${frameLabel} at (${cellKey(ceilingCell)}) blocks head; portal interior extends down to y=${floorY} — enter at y=${floorY} instead of mining the frame)`
                : ` (${portalName} top frame ${frameLabel} at (${cellKey(ceilingCell)}) blocks head — do not mine the portal frame)`;
            };
            const isActivePortalPillar = (cell: MinecraftBlockPosition): boolean => {
              const name = blockNameAt(bot, cell);
              if (name !== "obsidian" && name !== "crying_obsidian") return false;
              return (
                blockNameAt(bot, { x: cell.x + 1, y: cell.y, z: cell.z }) === "nether_portal" ||
                blockNameAt(bot, { x: cell.x - 1, y: cell.y, z: cell.z }) === "nether_portal" ||
                blockNameAt(bot, { x: cell.x, y: cell.y, z: cell.z + 1 }) === "nether_portal" ||
                blockNameAt(bot, { x: cell.x, y: cell.y, z: cell.z - 1 }) === "nether_portal"
              );
            };
            if (
              stopObstruction !== null &&
              stopObstruction.problem === "blocked" &&
              stopObstruction.bottom >= stanceY + PLAYER_HEIGHT - MOVEMENT_EPSILON
            ) {
              const lintel = portalLintelHint(stopObstruction.cell, stopObstruction.name);
              if (lintel !== null) return lintel;
              return ` (ceiling blocked at (${cellKey(stopObstruction.cell)})=${stopObstruction.name} during step-up — mine clearance or choose another direction)`;
            }
            const aheadRead = readBlock(bot, stopFacts.ahead);
            const aheadSolid =
              aheadRead.status === "observed" && isSolid(aheadRead.block);
            const aheadHeadCell = {
              x: stopFacts.ahead.x,
              y: stopFacts.ahead.y + 1,
              z: stopFacts.ahead.z,
            };
            const aboveHeadRead = readBlock(bot, aheadHeadCell);
            const headSolid =
              aboveHeadRead.status === "observed" && isSolid(aboveHeadRead.block);
            if (aheadSolid && !headSolid && aboveHead !== null && AIR_BLOCKS.has(aboveHead)) {
              const stepUpCell = {
                x: stopFacts.ahead.x,
                y: stopFacts.ahead.y + 2,
                z: stopFacts.ahead.z,
              };
              const stepUpClear = blockNameAt(bot, stepUpCell);
              if (stepUpClear !== null && AIR_BLOCKS.has(stepUpClear)) {
                return request.allowStepUp === true
                  ? " (one-block ascent did not clear the obstacle)"
                  : " (1-block step-up; allowStepUp defaults to false)";
              }
              const lintel = portalLintelHint(stepUpCell, stepUpClear);
              if (lintel !== null) return lintel;
              return ` (1-block step-up with ceiling blocked at (${cellKey(stepUpCell)})=${stepUpClear ?? "unknown"} — mine clearance or choose another direction)`;
            }
            if (aheadSolid && headSolid) {
              if (isActivePortalPillar(stopFacts.ahead) || isActivePortalPillar(aheadHeadCell)) {
                return " (nether_portal frame pillar at ahead/ahead_head — approach the open face instead of mining the frame)";
              }
              return " (solid wall at ahead and ahead_head — mine both cells or use move.travel_to around it)";
            }
            if (aheadRead.status === "observed" && !aheadSolid && headSolid) {
              const lintel = portalLintelHint(aheadHeadCell, aboveHead);
              if (lintel !== null) return lintel;
              return " (low ceiling at ahead_head — mine ahead_head to pass)";
            }
            if (
              cornerBlockerHint === "" &&
              stopObstruction !== null &&
              stopObstruction.problem === "blocked"
            ) {
              const obCell = stopObstruction.cell;
              if (obCell.y === stopFacts.ahead.y) {
                const obHeadCell = { x: obCell.x, y: obCell.y + 1, z: obCell.z };
                const obHeadRead = readBlock(bot, obHeadCell);
                const obHeadName = obHeadRead.status === "observed" ? blockNameOf(obHeadRead.block) : null;
                const obHeadSolid = obHeadRead.status === "observed" && isSolid(obHeadRead.block);
                if (obHeadSolid) {
                  if (isActivePortalPillar(obCell) || isActivePortalPillar(obHeadCell)) {
                    return ` (obstructed by nether_portal frame pillar at (${cellKey(obCell)})=${stopObstruction.name} — approach the open face instead of mining the frame)`;
                  }
                  return ` (obstructed by solid wall at (${cellKey(obCell)})=${stopObstruction.name} and (${cellKey(obHeadCell)})=${obHeadName ?? "unknown"} — mine both cells or use move.travel_to around it)`;
                }
                if (obHeadName !== null && AIR_BLOCKS.has(obHeadName)) {
                  const obStepUpCell = { x: obCell.x, y: obCell.y + 2, z: obCell.z };
                  const obStepUpClear = blockNameAt(bot, obStepUpCell);
                  if (obStepUpClear !== null && AIR_BLOCKS.has(obStepUpClear)) {
                    return request.allowStepUp === true
                      ? ` (obstructed by ${stopObstruction.name} at (${cellKey(obCell)}); one-block ascent did not clear the obstacle)`
                      : ` (obstructed by ${stopObstruction.name} at (${cellKey(obCell)}); 1-block step-up; allowStepUp defaults to false)`;
                  }
                  const lintel = portalLintelHint(obStepUpCell, obStepUpClear);
                  if (lintel !== null) return lintel;
                  return ` (obstructed by ${stopObstruction.name} at (${cellKey(obCell)}) with ceiling blocked at (${cellKey(obStepUpCell)})=${obStepUpClear ?? "unknown"} — mine clearance or choose another direction)`;
                }
              }
              return ` (obstructed by ${stopObstruction.name} at (${cellKey(obCell)}))`;
            }
            return "";
          })();
          return `; ${pieces.join(", ")}${edgeHint}${blockedHint}${cornerBlockerHint}`;
        })();
  const receiptKnown = effectsKnown && release.releaseConfirmed;
  const targetAchieved =
    receiptKnown &&
    stopReason === null &&
    reached &&
    endedOnGround === true &&
    supportKnown;
  return Object.freeze({
    status,
    sdkOutcome: "returned",
    observedOutcome: receiptKnown ? (targetAchieved ? "confirmed" : "not_observed") : "unknown",
    stopReason: stopReason ?? (release.releaseConfirmed ? null : "control_release_unconfirmed"),
    expectedEffects,
    observedEffects,
    effectsKnown: receiptKnown,
    attribution: targetAchieved
      ? "exact_target_effect"
      : receiptKnown
        ? "observed_but_unattributed"
        : "unknown",
    evidenceRefs: Object.freeze(evidenceRefs),
    controlState: release,
    ...(landed ? {} : { diagnostics: Object.freeze(["landing was not observed within 500ms"]) }),
    summary: `move_step ${direction} requested ${requestedDistance.toFixed(2)}; observed ${travelled === null ? "unknown" : travelled.toFixed(2)}; lateral=${lateral === null ? "unknown" : lateral.toFixed(2)}${stopReason ? `; stop=${stopReason}${stopFactsHint}${waterStopHint(bot, end)}` : ""}`,
  });
}

const MOVEMENT_EPSILON = 1e-6;
const PLAYER_HALF_WIDTH = 0.3;
const MIN_ADJACENT_LEDGE_OVERLAP = 0.195;
const PLAYER_HEIGHT = 1.8;
const AUTO_STEP_HEIGHT = 0.6 + MOVEMENT_EPSILON;
/**
 * Maximum flat-walk downward step onto recessed non-full surfaces (farmland 0.9375,
 * chest/soul_sand 0.875, end_portal_frame 0.8125, enchanting_table 0.75) without
 * requiring `allowStepDown`. Strictly below 0.5 so slab drops still require `allowStepDown`.
 */
const RECESSED_FLAT_DROP_TOLERANCE = 0.25 + MOVEMENT_EPSILON;
const MAX_STEP_HEIGHT = 1.15;
const MAX_FENCE_DISMOUNT_HEIGHT = 1.5 + FEET_CELL_SURFACE_TOLERANCE;
/**
 * Vanilla 1.20.1 jump apex adds +1.252m above takeoff (+0.252m above a +1m full
 * block, up to +0.377m above a recessed soul_sand/farmland landing). Stay
 * strictly below 0.5m (slab height) so jump-apex settling never masks real drops.
 */
const JUMP_APEX_SETTLE_MARGIN = 0.4;
const VANILLA_JUMP_RISE = 1.252;
const MOVEMENT_FLUIDS = OBSERVE_FLUID_BLOCKS;
const MOVEMENT_PORTALS = new Set(["nether_portal", "end_portal", "end_gateway"]);
const PARTIAL_MOVEMENT_BLOCK = /^(farmland|dirt_path|chest|trapped_chest|ender_chest|soul_sand|end_portal_frame|enchanting_table|honey_block|mud|daylight_detector|stonecutter|lectern|campfire|soul_campfire|lantern|soul_lantern|brewing_stand|anvil|chipped_anvil|damaged_anvil|grindstone|composter|cauldron|hopper|chain|iron_bars|glass_pane|ladder|wall_torch|soul_wall_torch|redstone_wall_torch|torch|soul_torch|redstone_torch|lily_pad|moss_carpet|snow|.+_(carpet|slab|stairs|door|trapdoor|fence_gate|bed|fence|wall|glass_pane))$/;

type MovementShape = readonly [number, number, number, number, number, number];
type MovementBlockFactory = {
  fromProperties(name: string, properties: Record<string, unknown>, biome: number): { shapes: unknown };
};
const CUBE_SHAPE: readonly MovementShape[] = [[0, 0, 0, 1, 1, 1]];
const require = createRequire(import.meta.url);
let movementBlockFactory: MovementBlockFactory | undefined;

function isWaterlogged(block: unknown): boolean {
  const waterlogged = blockPropertiesOf(block)?.waterlogged;
  return waterlogged === true || waterlogged === "true";
}

function isFluidBlock(block: unknown): boolean {
  const name = blockNameOf(block);
  return (name !== null && MOVEMENT_FLUIDS.has(name)) || isWaterlogged(block);
}

function isWaterBlock(block: unknown): boolean {
  const name = blockNameOf(block);
  return (name !== null && (WATER_BLOCKS.has(name) || name === "flowing_water")) || isWaterlogged(block);
}

function isWaterAt(bot: MinecraftActionBotView, cell: MinecraftBlockPosition): boolean {
  const read = readBlock(bot, cell);
  return read.status === "observed" && isWaterBlock(read.block);
}

function movementShapes(block: unknown, name: string): readonly MovementShape[] {
  if (!isRecord(block) || AIR_BLOCKS.has(name) || MOVEMENT_FLUIDS.has(name) || MOVEMENT_PORTALS.has(name)) return [];

  let shapes = block.shapes;
  if (!Array.isArray(shapes)) {
    const properties = blockPropertiesOf(block);
    if (properties !== null || PARTIAL_MOVEMENT_BLOCK.test(name)) {
      try {
        const blocks = movementBlockFactory ??= require("prismarine-block")("1.20.1") as MovementBlockFactory;
        shapes = blocks.fromProperties(name, {
          ...(name.endsWith("_slab") ? { type: "bottom" } : {}),
          ...(name.endsWith("_stairs") ? { half: "bottom", shape: "straight" } : {}),
          ...(name.endsWith("_fence") ? { east: "false", north: "false", south: "false", west: "false", waterlogged: "false" } : {}),
          ...(name.endsWith("_wall") ? { up: "true", east: "none", north: "none", south: "none", west: "none", waterlogged: "false" } : {}),
          ...(name.endsWith("_door") || name.endsWith("_trapdoor") || name.endsWith("_fence_gate") ? { open: false } : {}),
          ...(name === "end_portal_frame" ? { eye: "false", facing: "north" } : {}),
          ...(name === "wall_torch" || name === "soul_wall_torch" || name === "redstone_wall_torch" || name === "ladder" ? { facing: "north" } : {}),
          ...(name === "snow" ? { layers: 1 } : {}),
          ...properties,
        }, 0).shapes;
      } catch {
        // A minimal transport can still describe a full-block collision.
      }
    }
  }
  return Array.isArray(shapes)
    ? shapes.filter((shape): shape is MovementShape =>
      Array.isArray(shape) && shape.length === 6 && shape.every(Number.isFinite))
    : block.boundingBox === "block" ? CUBE_SHAPE : [];
}

function movementCell(position: Point3D): MinecraftBlockPosition {
  return { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
}

function findMovementSurface(
  bot: MinecraftActionBotView,
  point: Point3D,
  minY: number,
  maxY: number,
  centerColumn = false,
  half = PLAYER_HALF_WIDTH
) {
  const { x, z } = point;
  const column = movementCell(point);
  const minCellX = centerColumn ? column.x : Math.floor(x - half);
  const maxCellX = centerColumn ? column.x : Math.floor(x + half);
  const minCellZ = centerColumn ? column.z : Math.floor(z - half);
  const maxCellZ = centerColumn ? column.z : Math.floor(z + half);
  let surface: { position: MinecraftBlockPosition; y: number; name: string } | null = null;
  for (let bx = minCellX; bx <= maxCellX; bx += 1) {
    for (let bz = minCellZ; bz <= maxCellZ; bz += 1) {
      for (let by = Math.floor(maxY); by >= Math.floor(minY) - 2; by -= 1) {
        const position = { x: bx, y: by, z: bz };
        const read = readBlock(bot, position);
        if (read.status !== "observed") continue;
        const name = blockNameOf(read.block);
        if (name === null || name.endsWith("_door")) continue;
        for (const [minX, , minZ, maxX, top, maxZ] of movementShapes(read.block, name)) {
          const y = by + top;
          if (y >= minY - MOVEMENT_EPSILON && y <= maxY + MOVEMENT_EPSILON &&
            (surface === null || y > surface.y) &&
            x + half > bx + minX + MOVEMENT_EPSILON && x - half < bx + maxX - MOVEMENT_EPSILON &&
            z + half > bz + minZ + MOVEMENT_EPSILON && z - half < bz + maxZ - MOVEMENT_EPSILON) {
            surface = { position, y, name };
          }
        }
      }
    }
  }
  return surface;
}

/** Time interval where one axis of the swept body overlaps a box. */
function overlapTimes(from: number, to: number, min: number, max: number): readonly [number, number] {
  const delta = to - from;
  const lower = min - PLAYER_HALF_WIDTH + MOVEMENT_EPSILON;
  const upper = max + PLAYER_HALF_WIDTH - MOVEMENT_EPSILON;
  if (Math.abs(delta) < MOVEMENT_EPSILON) return from > lower && from < upper ? [0, 1] : [1, 0];
  const a = (lower - from) / delta;
  const b = (upper - from) / delta;
  return [Math.min(a, b), Math.max(a, b)];
}

type MovementObstruction = {
  readonly cell: MinecraftBlockPosition;
  readonly name: string;
  readonly problem: "blocked" | "hazard";
  readonly entry: number;
  readonly distance: number;
  readonly bottom: number;
  readonly top: number;
};

type WaypointDeparture = { readonly start: Point3D; readonly target: Point3D };

function clearsStartingWall(
  { start, target }: WaypointDeparture,
  current: Point3D,
  cell: Point3D,
  [minX, minY, minZ, maxX, maxY, maxZ]: MovementShape
): boolean {
  if (cell.y + maxY <= start.y + MOVEMENT_EPSILON || cell.y + minY >= start.y + PLAYER_HEIGHT - MOVEMENT_EPSILON) {
    return false;
  }
  const west = cell.x + minX;
  const east = cell.x + maxX;
  const north = cell.z + minZ;
  const south = cell.z + maxZ;
  const clearance = (p: Point3D) => Math.max(west - p.x, p.x - east, north - p.z, p.z - south);
  const startGap = clearance(start);
  const gap = clearance(current);
  if (startGap < 0 || startGap >= PLAYER_HALF_WIDTH - MOVEMENT_EPSILON ||
    gap < startGap - MOVEMENT_EPSILON || clearance(target) < PLAYER_HALF_WIDTH - MOVEMENT_EPSILON) return false;

  // On a straight segment, leaving or sliding along a nearest face keeps
  // penetration from increasing, even when the body exits at a corner.
  return (gap === west - current.x && target.x <= current.x) ||
    (gap === current.x - east && target.x >= current.x) ||
    (gap === north - current.z && target.z <= current.z) ||
    (gap === current.z - south && target.z >= current.z);
}

function movementObstruction(
  bot: MinecraftActionBotView,
  from: Point3D,
  to = from,
  departingFloorY?: number,
  departure?: WaypointDeparture
): MovementObstruction | null {
  const bottom = from.y;
  const top = bottom + PLAYER_HEIGHT;
  const target = movementCell(to);
  let first: MovementObstruction | null = null;
  for (let x = Math.floor(Math.min(from.x, to.x) - PLAYER_HALF_WIDTH); x <= Math.floor(Math.max(from.x, to.x) + PLAYER_HALF_WIDTH); x += 1) {
    for (let z = Math.floor(Math.min(from.z, to.z) - PLAYER_HALF_WIDTH); z <= Math.floor(Math.max(from.z, to.z) + PLAYER_HALF_WIDTH); z += 1) {
      // Fences and walls can extend above the cell where the SDK reports them.
      for (let y = Math.floor(bottom) - 1; y < top; y += 1) {
        const cell = { x, y, z };
        const read = readBlock(bot, cell);
        if (read.status !== "observed") continue;
        const name = blockNameOf(read.block);
        if (name === null) continue;
        const hazard = HAZARD_BLOCKS.has(name);
        for (const shape of hazard ? CUBE_SHAPE : movementShapes(read.block, name)) {
          const [minX, minY, minZ, maxX, maxY, maxZ] = shape;
          if (y + maxY <= bottom + MOVEMENT_EPSILON || y + minY >= top - MOVEMENT_EPSILON) continue;
          if (!hazard && departingFloorY !== undefined && y + maxY <= departingFloorY + MOVEMENT_EPSILON &&
            (x !== target.x || z !== target.z)) continue;
          const [xEnter, xExit] = overlapTimes(from.x, to.x, x + minX, x + maxX);
          const [zEnter, zExit] = overlapTimes(from.z, to.z, z + minZ, z + maxZ);
          const entry = Math.max(0, xEnter, zEnter);
          if (entry >= Math.min(1, xExit, zExit)) continue;
          if (!hazard && departure && entry === 0 && clearsStartingWall(departure, from, cell, shape)) continue;
          if (hazard && (from.x !== to.x || from.z !== to.z)) {
            const fromArea =
              Math.max(0, Math.min(from.x + PLAYER_HALF_WIDTH, x + maxX) - Math.max(from.x - PLAYER_HALF_WIDTH, x + minX)) *
              Math.max(0, Math.min(from.z + PLAYER_HALF_WIDTH, z + maxZ) - Math.max(from.z - PLAYER_HALF_WIDTH, z + minZ));
            if (fromArea > MOVEMENT_EPSILON) {
              const toArea =
                Math.max(0, Math.min(to.x + PLAYER_HALF_WIDTH, x + maxX) - Math.max(to.x - PLAYER_HALF_WIDTH, x + minX)) *
                Math.max(0, Math.min(to.z + PLAYER_HALF_WIDTH, z + maxZ) - Math.max(to.z - PLAYER_HALF_WIDTH, z + minZ));
              const centerX = x + (minX + maxX) / 2;
              const centerZ = z + (minZ + maxZ) / 2;
              const fromDistSq = (from.x - centerX) ** 2 + (from.z - centerZ) ** 2;
              const toDistSq = (to.x - centerX) ** 2 + (to.z - centerZ) ** 2;
              if (
                toArea <= fromArea + MOVEMENT_EPSILON &&
                (toArea < fromArea - MOVEMENT_EPSILON || toDistSq > fromDistSq + MOVEMENT_EPSILON)
              ) {
                continue;
              }
            }
          }
          const distance = Math.hypot(
            Math.max(x + minX - from.x, 0, from.x - x - maxX),
            Math.max(z + minZ - from.z, 0, from.z - z - maxZ)
          );
          const obstruction = Object.freeze({
            cell, name, problem: hazard ? "hazard" : "blocked", entry, distance, bottom: y + minY, top: y + maxY,
          } as const);
          if (first === null ||
            (first.problem !== "hazard" && (hazard || entry < first.entry))) first = obstruction;
        }
      }
    }
  }
  return first;
}

function maxStepDown(bot: MinecraftActionBotView, stance: Point3D, allowStepDown: boolean): number {
  if (!allowStepDown) {
    const grounded = isRecord(bot.entity) && bot.entity.onGround === true;
    return grounded ? RECESSED_FLAT_DROP_TOLERANCE : FEET_CELL_SURFACE_TOLERANCE;
  }
  const { x, y, z } = stance;
  const by = Math.floor(y) - 1;
  for (let bx = Math.floor(x - PLAYER_HALF_WIDTH); bx <= Math.floor(x + PLAYER_HALF_WIDTH); bx += 1) {
    for (let bz = Math.floor(z - PLAYER_HALF_WIDTH); bz <= Math.floor(z + PLAYER_HALF_WIDTH); bz += 1) {
      const read = readBlock(bot, { x: bx, y: by, z: bz });
      if (read.status !== "observed") continue;
      const name = blockNameOf(read.block);
      if (name === null || HAZARD_BLOCKS.has(name)) continue;
      if (movementShapes(read.block, name).some(([minX, , minZ, maxX, top, maxZ]) =>
        top > 1 && Math.abs(by + top - y) <= 0.06 &&
        x + PLAYER_HALF_WIDTH > bx + minX + MOVEMENT_EPSILON &&
        x - PLAYER_HALF_WIDTH < bx + maxX - MOVEMENT_EPSILON &&
        z + PLAYER_HALF_WIDTH > bz + minZ + MOVEMENT_EPSILON &&
        z - PLAYER_HALF_WIDTH < bz + maxZ - MOVEMENT_EPSILON
      )) return MAX_FENCE_DISMOUNT_HEIGHT;
    }
  }
  return MAX_STEP_HEIGHT;
}

/**
 * Mirrors prismarine-physics's auto-step lift: before moving horizontally onto
 * a small rise (<= 0.6m), the body lifts vertically by up to 0.6m (clamped by
 * any solid ceiling directly above the departure footprint). A target-column
 * ceiling intersecting that lifted box blocks auto-stepping even when the final
 * landed stance would clear it (e.g. soul_sand 32.875 -> netherrack 33.00 with
 * open departure headroom and a solid block at y=35).
 */
function autoStepCeilingObstruction(
  bot: MinecraftActionBotView,
  current: Point3D,
  ahead: Point3D,
  surfaceY: number
): MovementObstruction | null {
  const stepLift = 0.6;
  const headTop = current.y + PLAYER_HEIGHT;
  let departureCeilingY = Infinity;
  for (
    let x = Math.floor(current.x - PLAYER_HALF_WIDTH + MOVEMENT_EPSILON);
    x <= Math.floor(current.x + PLAYER_HALF_WIDTH - MOVEMENT_EPSILON);
    x += 1
  ) {
    for (
      let z = Math.floor(current.z - PLAYER_HALF_WIDTH + MOVEMENT_EPSILON);
      z <= Math.floor(current.z + PLAYER_HALF_WIDTH - MOVEMENT_EPSILON);
      z += 1
    ) {
      for (let y = Math.floor(headTop); y <= Math.floor(headTop + stepLift); y += 1) {
        const read = readBlock(bot, { x, y, z });
        if (read.status !== "observed") continue;
        const name = blockNameOf(read.block);
        if (name === null) continue;
        for (const [minX, minY, minZ, maxX, , maxZ] of movementShapes(read.block, name)) {
          if (
            current.x + PLAYER_HALF_WIDTH <= x + minX + MOVEMENT_EPSILON ||
            current.x - PLAYER_HALF_WIDTH >= x + maxX - MOVEMENT_EPSILON ||
            current.z + PLAYER_HALF_WIDTH <= z + minZ + MOVEMENT_EPSILON ||
            current.z - PLAYER_HALF_WIDTH >= z + maxZ - MOVEMENT_EPSILON
          ) {
            continue;
          }
          const bottom = y + minY;
          if (bottom >= headTop - MOVEMENT_EPSILON && bottom < departureCeilingY) {
            departureCeilingY = bottom;
          }
        }
      }
    }
  }
  const liftedY = Math.min(current.y + stepLift, departureCeilingY - PLAYER_HEIGHT);
  if (liftedY <= surfaceY + MOVEMENT_EPSILON) return null;
  const ceilingHit = movementObstruction(bot, { ...current, y: liftedY }, { ...ahead, y: liftedY });
  return ceilingHit !== null &&
    ceilingHit.problem === "blocked" &&
    ceilingHit.bottom >= surfaceY + PLAYER_HEIGHT - MOVEMENT_EPSILON
    ? ceilingHit
    : null;
}

function stepTerrain(
  bot: MinecraftActionBotView,
  current: Point3D,
  ahead: Point3D,
  allowStepDown: boolean,
  allowStepUp: boolean,
  departingFloor?: Point3D,
  settlingJump = false,
  departure?: WaypointDeparture
) {
  // A jump's lower takeoff cannot authorize a drop below the planned landing.
  const stance = settlingJump && departingFloor && departingFloor.y < current.y ? current : departingFloor ?? current;
  const grounded = isRecord(bot.entity) && bot.entity.onGround === true;
  const dropLimit = allowStepDown && !grounded && departingFloor === undefined
    ? MAX_STEP_HEIGHT
    : maxStepDown(bot, stance, allowStepDown);
  const obstruction = movementObstruction(bot, current, ahead, departingFloor?.y, departure);
  const columnSurface = (settlingJump ? findMovementSurface(bot, ahead, current.y, current.y) : null) ??
    findMovementSurface(bot, ahead, Math.min(current.y - MAX_STEP_HEIGHT, stance.y - dropLimit), current.y + MAX_STEP_HEIGHT, true);
  // The leading edge can reach a tread before the body center crosses into its column.
  const leadingSurface = obstruction?.problem === "blocked" && (columnSurface?.y ?? current.y) <= current.y
    ? findMovementSurface(bot, ahead, current.y + 2 * MOVEMENT_EPSILON, current.y + MAX_STEP_HEIGHT)
    : null;
  const surface = leadingSurface ?? columnSurface;
  const hazardSurface = surface !== null && HAZARD_BLOCKS.has(surface.name) ? surface : null;
  const rise = surface === null ? 0 : surface.y - current.y;
  let gapJump = false;
  const result = (problem: string | null, blocker = obstruction, stepRise = rise, jumpFace: MovementObstruction | null = null) =>
    Object.freeze({ problem, obstruction: blocker, hazardSurface, rise: stepRise, jumpFace, gapJump });
  if (obstruction?.problem === "hazard") return result("hazard");
  if (hazardSurface !== null) return result("hazard");
  if (surface !== null && rise > MOVEMENT_EPSILON) {
    if (obstruction !== null && rise > AUTO_STEP_HEIGHT) {
      // A stair's lower tread can be reached before the higher surface at the end of the probe.
      const treadRise = obstruction.top - current.y;
      if (treadRise > MOVEMENT_EPSILON && treadRise <= AUTO_STEP_HEIGHT) {
        const inset = Math.min(1, obstruction.entry + 0.001 / horizontalDistance(current, ahead));
        const contact = {
          x: current.x + (ahead.x - current.x) * inset,
          y: obstruction.top,
          z: current.z + (ahead.z - current.z) * inset,
        };
        const raisedCurrent = { ...current, y: contact.y };
        if (
          movementObstruction(bot, raisedCurrent, contact) === null &&
          (!grounded || autoStepCeilingObstruction(bot, current, contact, contact.y) === null)
        ) {
          return result(null, null, treadRise);
        }
      }
    }
    if (grounded && rise <= AUTO_STEP_HEIGHT && obstruction !== null) {
      // Check for support immediately before the leading edge touches the step.
      const beforeContact = Math.max(0, obstruction.entry - 0.001 / horizontalDistance(current, ahead));
      const contact = {
        x: current.x + (ahead.x - current.x) * beforeContact,
        y: current.y,
        z: current.z + (ahead.z - current.z) * beforeContact,
      };
      gapJump = findMovementSurface(bot, contact, current.y - FEET_CELL_SURFACE_TOLERANCE, current.y) === null;
    }
    if (rise > AUTO_STEP_HEIGHT || gapJump || !grounded) {
      if (!allowStepUp) return result("blocked");
      const feet = movementCell(current);
      const landing = movementCell({ ...ahead, y: surface.y });
      const clearance = [
        { ...feet, y: feet.y + 2 },
        landing,
        { ...landing, y: landing.y + 1 },
      ];
      if (leadingSurface !== null) {
        // The probe can meet the step before reaching its column.
        const leadingLanding = { ...leadingSurface.position, y: landing.y };
        clearance.push(leadingLanding, { ...leadingLanding, y: landing.y + 1 });
      }
      if (clearance.some((cell) => readBlock(bot, cell).status !== "observed")) {
        return result("terrain_unknown", null);
      }
    }
    let raisedObstruction = movementObstruction(bot, { ...current, y: surface.y }, { ...ahead, y: surface.y });
    let autoStepTarget = ahead;
    let deferredTakeoffPoint: Point3D | null = null;
    if (
      raisedObstruction !== null &&
      raisedObstruction.problem === "blocked" &&
      raisedObstruction.entry === 0 &&
      raisedObstruction.bottom >= current.y + PLAYER_HEIGHT - MOVEMENT_EPSILON &&
      obstruction !== null &&
      obstruction.problem === "blocked" &&
      obstruction.entry > MOVEMENT_EPSILON &&
      obstruction.entry < 1 &&
      !gapJump
    ) {
      // On a 3-high staircase, a body standing near the back edge of a tread
      // can overlap the lower step's ceiling behind it while still having flat
      // clearance to advance to the riser before stepping up. Verify continuous
      // flat footing to the riser contact point and clearance from there onward.
      const takeoff = {
        x: current.x + (ahead.x - current.x) * obstruction.entry,
        y: current.y,
        z: current.z + (ahead.z - current.z) * obstruction.entry,
      };
      const midpoint = {
        x: (current.x + takeoff.x) / 2,
        y: current.y,
        z: (current.z + takeoff.z) / 2,
      };
      const midSupport = findMovementSurface(bot, midpoint, current.y - FEET_CELL_SURFACE_TOLERANCE, current.y);
      const takeoffSupport = findMovementSurface(bot, takeoff, current.y - FEET_CELL_SURFACE_TOLERANCE, current.y);
      if (
        midSupport !== null &&
        !HAZARD_BLOCKS.has(midSupport.name) &&
        takeoffSupport !== null &&
        !HAZARD_BLOCKS.has(takeoffSupport.name) &&
        movementObstruction(bot, { ...takeoff, y: surface.y }, { ...ahead, y: surface.y }) === null
      ) {
        raisedObstruction = null;
        deferredTakeoffPoint = takeoff;
      }
    }
    if (
      raisedObstruction?.problem === "blocked" &&
      (grounded || allowStepUp) &&
      !gapJump &&
      rise <= AUTO_STEP_HEIGHT &&
      obstruction !== null &&
      raisedObstruction.entry > obstruction.entry + MOVEMENT_EPSILON &&
      raisedObstruction.top - surface.y <= AUTO_STEP_HEIGHT
    ) {
      // On consecutive 0.5m stair treads, the 0.7m lookahead sweeps past the
      // immediate tread into the next riser; verify clearance onto the immediate tread.
      const inset = Math.min(1, obstruction.entry + 0.001 / horizontalDistance(current, ahead));
      const treadContact = {
        x: current.x + (ahead.x - current.x) * inset,
        y: surface.y,
        z: current.z + (ahead.z - current.z) * inset,
      };
      if (movementObstruction(bot, { ...current, y: surface.y }, treadContact) === null) {
        raisedObstruction = null;
        autoStepTarget = treadContact;
      }
    }
    const autoStepCeiling =
      raisedObstruction === null && grounded && !gapJump && rise <= AUTO_STEP_HEIGHT
        ? autoStepCeilingObstruction(bot, deferredTakeoffPoint ?? current, autoStepTarget, surface.y)
        : null;
    const apexY = current.y + VANILLA_JUMP_RISE;
    const jumpObstruction = raisedObstruction ?? autoStepCeiling ?? (gapJump
      ? movementObstruction(bot, { ...current, y: apexY }, { ...ahead, y: apexY })
      : null);
    return result(
      jumpObstruction?.problem ?? null,
      jumpObstruction,
      rise,
      deferredTakeoffPoint === null && (gapJump || rise > AUTO_STEP_HEIGHT) ? obstruction : null
    );
  }
  if (obstruction !== null) {
    // An obstructed lower landing keeps its edge refusal unless its current
    // feet cell is itself a wall. No control is sent into either obstacle.
    const center = movementCell(ahead);
    const feet = readBlock(bot, center);
    const footName = feet.status === "observed" ? blockNameOf(feet.block) : null;
    if (rise < -AUTO_STEP_HEIGHT && footName !== null &&
      feet.status === "observed" && movementShapes(feet.block, footName).length === 0) return result("edge");
    return result(obstruction.problem);
  }
  const center = movementCell(ahead);
  const below = readBlock(bot, { ...center, y: Math.floor(current.y - MOVEMENT_EPSILON) });
  if (below.status !== "observed" && surface?.position.y !== center.y) return result("terrain_unknown");
  if (surface === null) return result("edge");
  if (surface.y < stance.y - dropLimit) return result("edge");
  if (rise >= -MOVEMENT_EPSILON) return result(null);

  const landing = { ...ahead, y: surface.y };
  const landingCell = movementCell(landing);
  const extendedDismount = stance.y - surface.y > MAX_STEP_HEIGHT;
  const topCell = extendedDismount ? Math.ceil(landing.y + PLAYER_HEIGHT) - 1 : landingCell.y;
  for (let y = landingCell.y; y <= topCell; y += 1) {
    const read = readBlock(bot, { ...landingCell, y });
    if (read.status !== "observed") return result("terrain_unknown");
    const name = blockNameOf(read.block);
    if (name === null || isFluidBlock(read.block)) return result("edge");
  }
  const landingObstruction = movementObstruction(bot, landing, landing, extendedDismount ? undefined : stance.y);
  return result(landingObstruction === null ? null : "edge");
}

function probeStep(
  bot: MinecraftActionBotView,
  current: Point3D,
  ux: number,
  uz: number,
  lookahead: number,
  remaining: number,
  allowStepDown: boolean,
  allowStepUp: boolean,
  departingFloor?: Point3D,
  departure?: WaypointDeparture
) {
  const ahead = { x: current.x + ux * lookahead, y: current.y, z: current.z + uz * lookahead };
  const terrain = stepTerrain(bot, current, ahead, allowStepDown, allowStepUp, departingFloor, false, departure);
  const grounded = isRecord(bot.entity) && bot.entity.onGround === true;
  const lead = Math.min(remaining, lookahead + 0.35);
  const stance = departingFloor ?? current;
  if ((!grounded && departingFloor === undefined) || lead <= lookahead || terrain.obstruction !== null ||
    (terrain.problem !== null && terrain.problem !== "edge") || terrain.jumpFace !== null ||
    maxStepDown(bot, stance, true) !== MAX_FENCE_DISMOUNT_HEIGHT) return terrain;

  // A narrow support can end before the next face or before there is room
  // for the whole body to land on the lower floor.
  const far = { x: current.x + ux * lead, y: current.y, z: current.z + uz * lead };
  const further = stepTerrain(bot, current, far, allowStepDown, allowStepUp, departingFloor, false, departure);
  if (grounded && further.gapJump) return further;
  if (allowStepDown && terrain.problem === "edge" && further.problem === null && further.rise < -MOVEMENT_EPSILON) {
    const { x, z } = movementCell(stance);
    const probeCell = movementCell(ahead);
    const landingCell = movementCell(far);
    if ((probeCell.x === landingCell.x && probeCell.z === landingCell.z) ||
      (probeCell.x === x && probeCell.z === z)) return further;
  }
  return terrain;
}

const MAX_ALIGNMENT_SHIFT = 0.54;

function isOpenGateOrDoorAt(bot: MinecraftActionBotView, cell: MinecraftBlockPosition): boolean {
  const read = readBlock(bot, cell);
  if (read.status !== "observed") return false;
  const name = blockNameOf(read.block);
  if (name === null || !(name.endsWith("_fence_gate") || name.endsWith("_door"))) return false;
  const openProp = blockPropertiesOf(read.block)?.open;
  if (openProp === true || openProp === "true") return true;
  if (openProp === false || openProp === "false") return false;
  return name.endsWith("_fence_gate") && isRecord(read.block) && Array.isArray(read.block.shapes) && read.block.shapes.length === 0;
}

function centeringLane(
  bot: MinecraftActionBotView,
  current: Point3D,
  ahead: Point3D,
  axis: "x" | "z",
  allowStepDown: boolean,
  allowStepUp: boolean,
  includeStraddledCells = false,
  targetCell?: number
): number | null {
  const origin = current[axis];
  const crossCell = targetCell !== undefined && targetCell !== Math.floor(origin);
  const minCell = crossCell
    ? targetCell
    : includeStraddledCells
      ? Math.floor(origin - PLAYER_HALF_WIDTH)
      : Math.floor(origin);
  const maxCell = crossCell
    ? targetCell
    : includeStraddledCells
      ? Math.floor(origin + PLAYER_HALF_WIDTH)
      : Math.floor(origin);
  const maxShift = crossCell
    ? ELEVATION_LATERAL_TOLERANCE
    : includeStraddledCells
      ? MAX_ALIGNMENT_SHIFT
      : 0.48;
  const isSafeLane = (lateral: number) => {
    const aligned = { ...current, [axis]: lateral };
    return Math.abs(lateral - origin) <= maxShift &&
      !movementObstruction(bot, current, aligned) &&
      [0, 0.25, 0.5, 0.75, 1].every((fraction) => {
        const probe = { ...current, [axis]: origin + fraction * (lateral - origin) };
        const surface = findMovementSurface(bot, probe, current.y, current.y);
        return surface !== null && !HAZARD_BLOCKS.has(surface.name);
      }) &&
      stepTerrain(bot, aligned, { ...ahead, [axis]: lateral }, allowStepDown, allowStepUp).problem === null;
  };

  // A thin panel or adjacent fence post can shift the clear lane away from origin.
  // Sample within the permitted body column(s) and take the midpoint of the widest clear interval.
  let lane: number | null = null;
  let first: number | null = null;
  let bestWidth = -1;
  for (let cell = minCell; cell <= maxCell; cell += 1) {
    first = null;
    for (let sample = 0; sample <= 26; sample += 1) {
      const lateral = cell + 0.305 + sample * 0.015;
      if (!isSafeLane(lateral)) {
        first = null;
        continue;
      }
      first ??= lateral;
      if (lateral - first > bestWidth) {
        bestWidth = lateral - first;
        lane = (first + lateral) / 2;
      }
    }
  }
  return lane !== null && isSafeLane(lane) ? lane : null;
}

// ------------------------------------------------------------- walk_waypoints

function isWalkWaypointValue(value: unknown): value is MinecraftWalkWaypoint {
  return (
    isRecord(value) &&
    typeof value.x === "number" &&
    Number.isFinite(value.x) &&
    typeof value.y === "number" &&
    Number.isFinite(value.y) &&
    typeof value.z === "number" &&
    Number.isFinite(value.z)
  );
}

function remainingPathDistance(
  current: { readonly x: number; readonly y: number; readonly z: number },
  waypoints: readonly MinecraftWalkWaypoint[],
  fromIndex: number
): number {
  let total = 0;
  let from = current;
  for (let index = fromIndex; index < waypoints.length; index += 1) {
    const target = waypoints[index]!;
    total += horizontalDistance(from, target);
    from = target;
  }
  return total;
}

export interface MinecraftMoveStopFacts {
  readonly feet: { readonly x: number; readonly y: number; readonly z: number };
  readonly ahead: { readonly x: number; readonly y: number; readonly z: number };
  readonly support: MinecraftBlockPosition;
  readonly supportStatus: string;
  readonly supportBlock?: string;
  readonly headStatus: string;
  readonly headBlock?: string;
  /** Bounded verified drop below the feet; omitted when it is unknown. */
  readonly drop?: number;
}

/**
 * Bounded geometry for a stop decision: last confirmed feet, the next body
 * cell, its support and head cell, and a verified drop depth. It never scans.
 */
function moveStopFacts(
  bot: MinecraftActionBotView,
  current: Point3D,
  feet: MinecraftBlockPosition,
  ahead: MinecraftBlockPosition,
): MinecraftMoveStopFacts {
  const head = readBlock(bot, ahead);
  const support = { ...ahead, y: Math.floor(current.y - MOVEMENT_EPSILON) };
  const aheadSupport = readBlock(bot, support);
  let drop: number | null = null;
  for (let offset = 0; offset < 4; offset += 1) {
    const y = support.y - offset;
    const read = offset === 0 ? aheadSupport : readBlock(bot, { ...support, y });
    if (read.status !== "observed") break;
    const name = blockNameOf(read.block);
    if (name === null) break;
    const tops = movementShapes(read.block, name).map((shape) => y + shape[4]);
    if (tops.length > 0) {
      drop = Math.max(0, current.y - Math.max(...tops));
      break;
    }
  }
  const supportBlock =
    aheadSupport.status === "observed"
      ? blockNameOf(aheadSupport.block)
      : null;
  const headBlock =
    head.status === "observed" ? blockNameOf(head.block) : null;
  return Object.freeze({
    feet: { x: feet.x, y: feet.y, z: feet.z },
    ahead: { x: ahead.x, y: ahead.y, z: ahead.z },
    support,
    supportStatus: aheadSupport.status,
    ...(supportBlock === null ? {} : { supportBlock }),
    headStatus: head.status,
    ...(headBlock === null ? {} : { headBlock }),
    ...(drop === null ? {} : { drop }),
  });
}

/**
 * Clamps horizontal walk safety lookahead to `[0.05, 0.7]` without probing
 * past the remaining distance to the current waypoint, so short segments do
 * not look past a turn or drop edge.
 */
function clampWalkLookahead(remaining: number): number {
  return Math.min(0.7, Math.max(0.05, remaining));
}

/**
 * Finds an observed solid block below a corner of the 0.6-wide player hitbox,
 * with a small tolerance for positions on a cell boundary.
 */
function findHitboxSupport(
  bot: MinecraftActionBotView,
  x: number,
  feetY: number,
  z: number,
  half = PLAYER_HALF_WIDTH + 0.005
): MinecraftBlockPosition | null {
  return findMovementSurface(bot, { x, y: feetY, z }, feetY, feetY, false, half)?.position ?? null;
}

const RECESSED_SURFACE_SUPPORT_TOLERANCE = 0.13;

/**
 * Samples end-of-movement footing support and terrain observability.
 * Distinguishes "no solid surface under hitbox while the footing column is
 * observed" (e.g. airborne or a vanilla Y-first ledge-departure tick where
 * `onGround` stays true for one tick after X/Z slides off a step) from
 * genuinely unloaded terrain so observed ledge ticks never report unknown.
 */
function observeEndSupport(
  bot: MinecraftActionBotView,
  end: Point3D | null,
  endedOnGround: boolean | null
) {
  if (end === null) {
    return {
      position: null as MinecraftBlockPosition | null,
      block: null as ReturnType<typeof readBlock> | null,
      supportKnown: false,
      supportObserved: false,
    };
  }
  const position =
    findHitboxSupport(bot, end.x, end.y, end.z) ??
    (endedOnGround === true
      ? (findMovementSurface(
          bot,
          end,
          end.y - RECESSED_SURFACE_SUPPORT_TOLERANCE,
          end.y,
          false,
          PLAYER_HALF_WIDTH + 0.005
        )?.position ?? null)
      : null);
  const block = position === null ? null : readBlock(bot, position);
  const supportKnown = block !== null && block.status === "observed";
  const feetCell = movementCell(end);
  const supportObserved =
    supportKnown ||
    (endedOnGround !== null &&
      readBlock(bot, { ...feetCell, y: Math.floor(end.y) - 1 }).status === "observed" &&
      (end.y <= Math.floor(end.y) + MOVEMENT_EPSILON ||
        readBlock(bot, feetCell).status === "observed"));
  return { position, block, supportKnown, supportObserved };
}

/**
 * Distance along unit horizontal heading `(ux, uz)` to exit integer cell `(cx, cz)`.
 */
function cellExitDistance(
  position: { readonly x: number; readonly z: number },
  cx: number,
  cz: number,
  ux: number,
  uz: number
): number {
  const tx =
    ux > 1e-6
      ? (cx + 1 - position.x) / ux
      : ux < -1e-6
        ? (cx - position.x) / ux
        : Infinity;
  const tz =
    uz > 1e-6
      ? (cz + 1 - position.z) / uz
      : uz < -1e-6
        ? (cz - position.z) / uz
        : Infinity;
  return Math.min(tx, tz);
}

function isCurrentHazardSurface(
  terrain: ReturnType<typeof stepTerrain>,
  feet: MinecraftBlockPosition
): boolean {
  return (
    terrain.problem === "hazard" &&
    terrain.obstruction === null &&
    terrain.hazardSurface !== null &&
    terrain.hazardSurface.position.x === feet.x &&
    terrain.hazardSurface.position.z === feet.z
  );
}

/**
 * When the grounded body is already standing on a hazard surface block
 * (such as magma_block or campfire) and the short lookahead stays inside
 * the current cell, probes the cell exit so stepping off the hazard onto
 * safe ground succeeds while staying on or entering another hazard still stops.
 */
function hazardSurfaceExit(
  bot: MinecraftActionBotView,
  position: Point3D,
  feet: MinecraftBlockPosition,
  ux: number,
  uz: number,
  remainingDistance: number,
  allowStepDown: boolean,
  allowStepUp: boolean,
  currentHazardDetail: string | null
): { readonly problem: string | null; readonly hazardDetail: string | null } {
  const tExit = cellExitDistance(position, feet.x, feet.z, ux, uz);
  if (!(tExit >= 0 && tExit <= 1.0 && tExit < remainingDistance)) {
    return { problem: "hazard", hazardDetail: currentHazardDetail };
  }
  const exit = {
    x: position.x + ux * (tExit + 0.05),
    y: position.y,
    z: position.z + uz * (tExit + 0.05),
  };
  if (readBlock(bot, movementCell(exit)).status !== "observed") {
    return { problem: "terrain_unknown", hazardDetail: null };
  }
  const exitTerrain = stepTerrain(bot, position, exit, allowStepDown, allowStepUp);
  return {
    problem: exitTerrain.problem,
    hazardDetail: exitTerrain.problem === "hazard" ? hazardDetailOf(exitTerrain) : null,
  };
}

/**
 * Evaluates whether a grounded body whose center sits inside an unsupported
 * `feet` cell (supported by an adjacent ledge via its 0.6-wide hitbox) can
 * safely step across the `feet` cell boundary along `(ux, uz)`.
 *
 * Requires `tExit <= 1.0`, `tExit < remainingDistance`, solid hitbox support
 * at both trisection points (`tExit / 3` and `2 * tExit / 3`, spacing <= 0.333
 * < 0.6 hitbox width), and a verified safe `exitCell` across the boundary.
 * Returns `{ problem: null, hazardDetail: null }` when safe, or the factual
 * stop reason and optional hazard detail otherwise.
 */
function groundedOverhangExit(
  bot: MinecraftActionBotView,
  position: { readonly x: number; readonly y: number; readonly z: number },
  feet: { readonly x: number; readonly y: number; readonly z: number },
  ux: number,
  uz: number,
  remainingDistance: number,
  allowStepDown: boolean,
  allowStepUp: boolean,
  departure?: WaypointDeparture
): { readonly problem: string | null; readonly hazardDetail: string | null } {
  const tExit = cellExitDistance(position, feet.x, feet.z, ux, uz);
  // Short move staying inside the current `feet` cell while remaining solidly
  // supported by an adjacent ledge via the 0.6-wide player hitbox. Require
  // support 0.35m past the destination (> 0.30m hitbox overhang) so a short
  // step toward a cliff edge cannot overshoot into a fall.
  if (remainingDistance > 0 && remainingDistance <= tExit && remainingDistance <= 1.0) {
    if (
      findHitboxSupport(
        bot,
        position.x + ux * (remainingDistance / 3),
        position.y,
        position.z + uz * (remainingDistance / 3)
      ) &&
      findHitboxSupport(
        bot,
        position.x + ux * ((2 * remainingDistance) / 3),
        position.y,
        position.z + uz * ((2 * remainingDistance) / 3)
      ) &&
      findHitboxSupport(
        bot,
        position.x + ux * remainingDistance,
        position.y,
        position.z + uz * remainingDistance
      ) &&
      findHitboxSupport(
        bot,
        position.x + ux * (remainingDistance + 0.35),
        position.y,
        position.z + uz * (remainingDistance + 0.35)
      )
    ) {
      return { problem: null, hazardDetail: null };
    }
    return { problem: "edge", hazardDetail: null };
  }
  const dismounting = maxStepDown(bot, position, allowStepDown) === MAX_FENCE_DISMOUNT_HEIGHT;
  if (!(tExit >= 0 && tExit <= 1.0 && tExit < remainingDistance)) return { problem: "edge", hazardDetail: null };
  const supportedToExit =
    findHitboxSupport(
      bot,
      position.x + ux * (tExit / 3),
      position.y,
      position.z + uz * (tExit / 3)
    ) !== null &&
    findHitboxSupport(
      bot,
      position.x + ux * ((2 * tExit) / 3),
      position.y,
      position.z + uz * ((2 * tExit) / 3)
    ) !== null;
  if (!supportedToExit && !dismounting) return { problem: "edge", hazardDetail: null };
  const exit = {
    x: position.x + ux * (tExit + 0.05),
    y: position.y,
    z: position.z + uz * (tExit + 0.05),
  };
  if (readBlock(bot, movementCell(exit)).status !== "observed") return { problem: "terrain_unknown", hazardDetail: null };
  const terrain = stepTerrain(bot, position, exit, allowStepDown, allowStepUp, undefined, false, departure);
  if (!supportedToExit && terrain.problem === null && terrain.rise >= -FEET_CELL_SURFACE_TOLERANCE) {
    return { problem: "edge", hazardDetail: null };
  }
  return {
    problem: terrain.problem,
    hazardDetail: terrain.problem === "hazard" ? hazardDetailOf(terrain) : null,
  };
}

/**
 * Reads the feet, the next body cell and its support in the current heading.
 * Unreadable or unloaded cells are unknown, never air; a non-solid support is
 * an edge. This is the bounded fall-prevention read shared by the preflight
 * and each following poll.
 */
function walkSafetyProblem(
  bot: MinecraftActionBotView,
  position: { x: number; y: number; z: number },
  ux: number,
  uz: number,
  maxLookahead = 0.7,
  allowStepDown = false,
  allowStepUp = false,
  remainingDistance = maxLookahead,
  departingFloor?: Point3D,
  jumpSettleY?: number,
  departure?: WaypointDeparture
): string | null {
  const feet = movementCell(position);
  const lookahead = Math.min(0.7, remainingDistance, maxLookahead);
  const probe = { x: position.x + ux * lookahead, y: position.y, z: position.z + uz * lookahead };
  const ahead = movementCell(probe);
  const feetRead = readBlock(bot, feet);
  if (feetRead.status !== "observed") return "terrain_unknown";
  if (readBlock(bot, ahead).status !== "observed") return "terrain_unknown";

  const canSettleFromJump = allowStepUp && isRecord(bot.entity) && bot.entity.onGround === false &&
    ahead.x === feet.x && ahead.z === feet.z;
  const terrain = probeStep(bot, position, ux, uz, lookahead, remainingDistance,
    allowStepDown || canSettleFromJump, allowStepUp, departingFloor, departure);
  const ceilingGraze = jumpSettleY !== undefined && (terrain.problem === "blocked" || terrain.problem === "edge") &&
    terrain.obstruction?.problem === "blocked" &&
    terrain.obstruction.bottom >= jumpSettleY + PLAYER_HEIGHT - MOVEMENT_EPSILON;
  if (
    isCurrentHazardSurface(terrain, feet) &&
    ahead.x === feet.x &&
    ahead.z === feet.z &&
    isRecord(bot.entity) &&
    bot.entity.onGround === true
  ) {
    return hazardSurfaceExit(
      bot, position, feet, ux, uz, remainingDistance, allowStepDown || canSettleFromJump, allowStepUp, null
    ).problem;
  }
  if (!ceilingGraze && (terrain.problem !== "edge" || terrain.obstruction !== null)) return terrain.problem;
  if (jumpSettleY !== undefined) {
    // The settled body can clear a ceiling that overlaps only at the apex.
    // Probe from the planned floor to verify landing clearance and support.
    const settledTerrain = stepTerrain(
      bot,
      { ...position, y: jumpSettleY },
      { ...probe, y: jumpSettleY },
      allowStepDown || canSettleFromJump,
      allowStepUp,
      departingFloor,
      true
    );
    if (ceilingGraze || settledTerrain.problem !== "edge") return settledTerrain.problem;
  }
  if (
    maxLookahead > 0 &&
    ahead.x === feet.x &&
    ahead.z === feet.z &&
    isRecord(bot.entity) &&
    bot.entity.onGround === true
  ) {
    const exitProblem = groundedOverhangExit(
      bot, position, feet, ux, uz, remainingDistance, allowStepDown, allowStepUp, departure
    ).problem;
    if (exitProblem !== "edge") return exitProblem;
    const destination = {
      x: position.x + ux * remainingDistance,
      y: position.y,
      z: position.z + uz * remainingDistance,
    };
    const destinationProblem = stepTerrain(bot, position, destination, allowStepDown, allowStepUp, undefined, false, departure).problem;
    if (destinationProblem !== null && destinationProblem !== "edge") {
      return destinationProblem === "terrain_unknown" ? destinationProblem : "edge";
    }
    if (destinationProblem === null) {
      const destinationCell = movementCell(destination);
      // A corridor turn or ledge step-down can cross an unsupported center
      // column while one corner stays on a continuous strip of floor (or final
      // 1-block step-down landing) all the way to the target.
      for (const dx of [-0.299, 0.299]) {
        for (const dz of [-0.299, 0.299]) {
          const corner = { x: position.x + dx, z: position.z + dz };
          let along = 0;
          while (along < remainingDistance) {
            const x = Math.floor(corner.x + ux * along);
            const z = Math.floor(corner.z + uz * along);
            const exit = cellExitDistance(corner, x, z, ux, uz);
            const end = Math.min(exit, remainingDistance);
            const supported = [along, Math.max(along, end - MOVEMENT_EPSILON)].every((distance) => {
              const point = { x: corner.x + ux * distance, y: position.y, z: corner.z + uz * distance };
              return findMovementSurface(bot, point, position.y, position.y, true, 0.001) !== null;
            });
            if (!supported && !(allowStepDown && x === destinationCell.x && z === destinationCell.z)) break;
            if (exit >= remainingDistance) return null;
            along = exit + MOVEMENT_EPSILON;
          }
        }
      }
    }
  }
  // Walking parallel along a solid ledge edge: the body's center coordinate
  // can sit just across the cell seam in an air column while the 0.6-wide
  // player hitbox stays continuously supported on the adjacent solid strip
  // (matching the planner's AABB support check). When step-down is authorized,
  // accept bounded adjacent drops (e.g. descending stairs/slabs) that are clear
  // of fluids, hazards, and lower-landing obstructions. Clamp the far probe to
  // the remaining waypoint distance + hitbox overhang so short 1-block steps do
  // not probe into air past the destination cell.
  if (isRecord(bot.entity) && (bot.entity.onGround === true || departingFloor !== undefined)) {
    const stance = departingFloor ?? position;
    const minSupportY =
      allowStepDown && maxStepDown(bot, stance, true) !== MAX_FENCE_DISMOUNT_HEIGHT
        ? stance.y - MAX_STEP_HEIGHT
        : position.y - maxStepDown(bot, stance, false);
    const checkFar = Math.min(lookahead + 0.35, remainingDistance + 0.305);
    const axisAligned = Math.abs(ux) <= MOVEMENT_EPSILON || Math.abs(uz) <= MOVEMENT_EPSILON;
    const stanceOwnColumnSupported =
      findMovementSurface(bot, stance, minSupportY, stance.y, true, PLAYER_HALF_WIDTH + 0.005) !== null;
    const supportedAt = (dist: number): boolean => {
      const point = { x: position.x + ux * dist, y: position.y, z: position.z + uz * dist };
      const surface = findMovementSurface(
        bot, point, minSupportY, position.y, false, PLAYER_HALF_WIDTH + 0.005
      );
      if (surface === null || HAZARD_BLOCKS.has(surface.name) || MOVEMENT_FLUIDS.has(surface.name)) {
        return false;
      }
      const clampedDist = Math.min(dist, remainingDistance);
      const clampedPoint = {
        x: position.x + ux * clampedDist,
        y: position.y,
        z: position.z + uz * clampedDist,
      };
      if (
        (stanceOwnColumnSupported || !axisAligned || maxLookahead === 0) &&
        findMovementSurface(bot, clampedPoint, minSupportY, position.y, true, PLAYER_HALF_WIDTH + 0.005) === null &&
        findMovementSurface(bot, clampedPoint, minSupportY, position.y, false, PLAYER_HALF_WIDTH - MIN_ADJACENT_LEDGE_OVERLAP) === null
      ) {
        return false;
      }
      const landing = { ...point, y: surface.y };
      const cellRead = readBlock(bot, movementCell(landing));
      if (cellRead.status !== "observed") return false;
      const cellName = blockNameOf(cellRead.block);
      if (cellName === null || isFluidBlock(cellRead.block) || HAZARD_BLOCKS.has(cellName)) {
        return false;
      }
      return movementObstruction(bot, landing, landing, stance.y, departure) === null;
    };
    if (supportedAt(lookahead / 2) && supportedAt(lookahead) && supportedAt(checkFar)) {
      return null;
    }
  }
  return "edge";
}

/**
 * One bounded walk through absolute feet waypoints. Forward stays
 * held across waypoints; the body re-aims at the next one every poll. The
 * cursor advances only from measured cross-section crossings, and the caller
 * receives the count it actually reached.
 */
export async function executeWalkWaypoints(
  execution: MinecraftActionExecution,
  request: MinecraftWalkContinuationRequest
): Promise<MinecraftActionOutcome> {
  const rawWaypoints = request.waypoints;
  if (
    !Array.isArray(rawWaypoints) ||
    rawWaypoints.length === 0 ||
    rawWaypoints.length > MAX_WALK_WAYPOINTS
  ) {
    reject(
      "invalid_input",
      `waypoints must contain 1-${MAX_WALK_WAYPOINTS} positions`
    );
  }
  const waypoints: MinecraftWalkWaypoint[] = [];
  for (const value of rawWaypoints) {
    if (!isWalkWaypointValue(value)) {
      reject("invalid_input", "every waypoint must contain finite x, y and z");
    }
    waypoints.push({ x: value.x, y: value.y, z: value.z });
  }
  const maxDurationMs = request.maxDurationMs ?? 5000;
  if (
    !Number.isInteger(maxDurationMs) ||
    maxDurationMs < 100 ||
    maxDurationMs > 5000
  ) {
    reject("invalid_input", "maxDurationMs must be an integer between 100 and 5000");
  }
  assertTimeoutBound(request.timeoutMs, 15_000, "timeoutMs");
  if (
    request.nextWindow !== undefined &&
    typeof request.nextWindow !== "function"
  ) {
    reject("invalid_input", "nextWindow must be a function");
  }
  const { bot } = execution;
  if (typeof bot.look !== "function") {
    reject("unsupported", "the transport does not support bounded movement");
  }
  const initialStart = selfPosition(bot);
  if (initialStart === null) reject("invalid_input", "the body position is not readable");
  const { onGround, start } = await settleGroundedStart(execution, initialStart);
  if (!onGround) {
    reject(
      "not_grounded",
      `walk_waypoints requires a grounded body${waterStopHint(bot, start)}`
    );
  }
  if (bot.vehicle !== null && bot.vehicle !== undefined) {
    reject("riding", "walk_waypoints does not control a vehicle");
  }
  const allowStepDown = request.allowStepDown === true;
  const allowStepUp = request.allowStepUp === true;
  const canChangeHeight = (from: Point3D, y: number) =>
    y - from.y <= (allowStepUp ? MAX_STEP_HEIGHT : AUTO_STEP_HEIGHT) &&
    from.y - y <= maxStepDown(bot, from, allowStepDown);
  const validSegment = (from: Point3D, to: Point3D) => {
    const distance = horizontalDistance(from, to);
    return distance >= MIN_WAYPOINT_STEP && distance <= MAX_WAYPOINT_STEP;
  };
  function hasOpenDoorOrGateColumn(point: Point3D): boolean {
    const cellX = Math.floor(point.x);
    const cellY = Math.floor(point.y);
    const cellZ = Math.floor(point.z);
    return (
      isOpenGateOrDoorAt(bot, { x: cellX, y: cellY, z: cellZ }) ||
      isOpenGateOrDoorAt(bot, { x: cellX, y: cellY + 1, z: cellZ })
    );
  }
  function normalizeWaypoint(waypoint: MinecraftWalkWaypoint, previous: Point3D, previousRawY: number): MinecraftWalkWaypoint {
    const integerY = Math.abs(waypoint.y - Math.round(waypoint.y)) < MOVEMENT_EPSILON;
    const range = integerY ? 0.5625 : 0;
    const surfaceAt = (point: Point3D, centerColumn: boolean, minY = point.y - range) => {
      const support = findMovementSurface(bot, point, minY, point.y + range, centerColumn);
      if (support === null || HAZARD_BLOCKS.has(support.name) || !canChangeHeight(previous, support.y)) return null;
      const standing = { ...point, y: support.y };
      return movementObstruction(bot, standing) === null ? standing : null;
    };
    const intX = Math.abs(waypoint.x - Math.round(waypoint.x)) < MOVEMENT_EPSILON;
    const intZ = Math.abs(waypoint.z - Math.round(waypoint.z)) < MOVEMENT_EPSILON;
    const standing = surfaceAt(waypoint, false);
    if (intX || intZ) {
      const baseY = standing?.y ?? waypoint.y;
      let shiftedX = standing?.x ?? waypoint.x;
      let shiftedZ = standing?.z ?? waypoint.z;
      if (intX) {
        const baseX = Math.round(waypoint.x);
        const posSide = surfaceAt({ x: baseX + 0.5, y: baseY, z: shiftedZ }, true) !== null;
        const negSide = surfaceAt({ x: baseX - 0.5, y: baseY, z: shiftedZ }, true) !== null;
        if (posSide !== negSide) shiftedX = posSide ? baseX + 0.5 : baseX - 0.5;
      }
      if (intZ) {
        const baseZ = Math.round(waypoint.z);
        const posSide = surfaceAt({ x: shiftedX, y: baseY, z: baseZ + 0.5 }, true) !== null;
        const negSide = surfaceAt({ x: shiftedX, y: baseY, z: baseZ - 0.5 }, true) !== null;
        if (posSide !== negSide) shiftedZ = posSide ? baseZ + 0.5 : baseZ - 0.5;
      }
      if (shiftedX !== (standing?.x ?? waypoint.x) || shiftedZ !== (standing?.z ?? waypoint.z)) {
        const centered = surfaceAt({ x: shiftedX, y: baseY, z: shiftedZ }, true);
        if (centered !== null && validSegment(previous, centered)) return centered;
      }
    }
    // Center waypoints inside an open doorway or fence gate onto the widest
    // unobstructed lane so both grounded approach and mid-air step-up stay clear
    // of the open door leaf and flanking jambs.
    const doorBase = standing ?? waypoint;
    if (hasOpenDoorOrGateColumn(doorBase)) {
      const axis = Math.abs(doorBase.x - previous.x) < Math.abs(doorBase.z - previous.z) ? "x" : "z";
      const laneCell = Math.floor(doorBase[axis]);
      let bestLane: number | null = null;
      let runFirst: number | null = null;
      let bestWidth = -1;
      for (let sample = 0; sample <= 26; sample += 1) {
        const lateral = laneCell + 0.305 + sample * 0.015;
        if (surfaceAt({ ...doorBase, [axis]: lateral }, false) === null) {
          runFirst = null;
          continue;
        }
        runFirst ??= lateral;
        if (lateral - runFirst > bestWidth) {
          bestWidth = lateral - runFirst;
          bestLane = (runFirst + lateral) / 2;
        }
      }
      if (bestLane !== null) {
        const centered = surfaceAt({ ...doorBase, [axis]: bestLane }, false);
        if (centered !== null && validSegment(previous, centered)) return centered;
      }
    }
    if (standing !== null) return standing;
    if (intX && intZ) {
      const center = surfaceAt({ x: Math.round(waypoint.x) + 0.5, y: waypoint.y, z: Math.round(waypoint.z) + 0.5 }, true);
      if (center !== null && validSegment(previous, center)) return center;
    }
    // A caller can repeat the rounded feet Y of a chest or farmland across its edge.
    // Resolve the authorized drop against the actual departure height and landing column.
    if (allowStepDown && integerY && waypoint.y > previous.y + MOVEMENT_EPSILON) {
      const roundedDeparture = waypoint.y - previous.y <= FEET_CELL_SURFACE_TOLERANCE;
      if (roundedDeparture || waypoint.y === previousRawY) {
        // Repeated waypoints on the verified lower floor do not authorize another drop.
        return surfaceAt(waypoint, true, roundedDeparture ? previous.y - 1 : previous.y) ?? waypoint;
      }
    }
    return waypoint;
  }

  let previous: Point3D = start;
  let previousRaw: Point3D = start;
  for (const [index, raw] of waypoints.entries()) {
    const waypoint = horizontalDistance(previousRaw, raw) <= MAX_WAYPOINT_STEP
      ? normalizeWaypoint(raw, previous, previousRaw.y)
      : null;
    if (waypoint === null || !validSegment(previous, waypoint)) {
      reject("invalid_input", `a waypoint must be ${MIN_WAYPOINT_STEP}-${MAX_WAYPOINT_STEP} blocks from the previous one`);
    }
    if (!canChangeHeight(previous, waypoint.y)) {
      reject("invalid_input", "waypoint elevation exceeds the enabled step height");
    }
    // If an open doorway waypoint was centered onto its clear lane, align the
    // immediate approach waypoint in the same column so a turn enters dead center.
    if (index > 0 && hasOpenDoorOrGateColumn(waypoint) && !hasOpenDoorOrGateColumn(previous)) {
      const axis = Math.abs(waypoint.x - previous.x) < Math.abs(waypoint.z - previous.z) ? "x" : "z";
      if (
        Math.floor(previous[axis]) === Math.floor(waypoint[axis]) &&
        Math.abs(previous[axis] - waypoint[axis]) > MOVEMENT_EPSILON
      ) {
        const beforePrevious = index === 1 ? start : waypoints[index - 2]!;
        const candidate: Point3D = { ...previous, [axis]: waypoint[axis] };
        const support = findMovementSurface(bot, candidate, previous.y - MOVEMENT_EPSILON, previous.y + MOVEMENT_EPSILON, false);
        if (
          support !== null &&
          !HAZARD_BLOCKS.has(support.name) &&
          Math.abs(support.y - previous.y) <= MOVEMENT_EPSILON &&
          movementObstruction(bot, candidate) === null &&
          movementObstruction(bot, previous, candidate) === null &&
          validSegment(beforePrevious, candidate) &&
          validSegment(candidate, waypoint)
        ) {
          waypoints[index - 1] = candidate;
        }
      }
    }
    waypoints[index] = waypoint;
    previous = waypoint;
    previousRaw = raw;
  }
  function walkHeading(
    position: Point3D,
    target: Point3D,
    origin: Point3D,
    lookahead: number,
    stepDown: boolean,
    stepUp: boolean,
    departingFloor?: Point3D,
    jumpSettleY?: number
  ) {
    const remaining = horizontalDistance(position, target);
    const ux = remaining === 0 ? 0 : (target.x - position.x) / remaining;
    const uz = remaining === 0 ? 0 : (target.z - position.z) / remaining;
    const departure = { start, target };
    const problem = walkSafetyProblem(bot, position, ux, uz, lookahead, stepDown, stepUp, remaining, departingFloor, jumpSettleY, departure);
    const direct = { problem, ux, uz };
    const isGrounded = isRecord(bot.entity) && bot.entity.onGround === true;
    const airborneStepUp = !isGrounded && stepUp && departingFloor !== undefined;
    if (problem !== "blocked" || (!isGrounded && !airborneStepUp)) return direct;

    const axis = Math.abs(target.x - origin.x) < Math.abs(target.z - origin.z) ? "x" : "z";
    const cell = Math.floor(position[axis]);
    const targetCell = Math.floor(target[axis]);
    const maxOriginShift = Math.floor(origin[axis]) === targetCell ? MAX_ALIGNMENT_SHIFT : WAYPOINT_REACH_TOLERANCE;
    if (Math.abs(target[axis] - origin[axis]) > maxOriginShift) return direct;
    if (airborneStepUp ? cell !== targetCell : Math.abs(cell - targetCell) > 1) return direct;
    const distance = Math.min(0.7, remaining, lookahead);
    const ahead = { x: position.x + ux * distance, y: position.y, z: position.z + uz * distance };
    const blocker = stepTerrain(bot, position, ahead, stepDown, stepUp, departingFloor, false, departure).obstruction;
    if (blocker === null || (blocker.cell[axis] === targetCell && !blocker.name.endsWith("_door"))) return direct;
    const laneOrigin = airborneStepUp ? { ...position, y: departingFloor.y } : position;
    const laneAhead = airborneStepUp ? { ...ahead, y: departingFloor.y } : ahead;
    const lane = centeringLane(bot, laneOrigin, laneAhead, axis, stepDown, stepUp, false, targetCell);
    if (lane === null) return direct;

    // Prefer a diagonal approach. When grounded and it would touch the panel or
    // a flanking jamb after lateral drift, clear it laterally before resuming forward.
    const destinations = airborneStepUp ? [ahead] : [ahead, position];
    for (const destination of destinations) {
      const steered = { ...destination, [axis]: lane };
      const length = horizontalDistance(position, steered);
      if (length <= MOVEMENT_EPSILON) continue;
      const steeredUx = (steered.x - position.x) / length;
      const steeredUz = (steered.z - position.z) / length;
      if (
        walkSafetyProblem(
          bot,
          position,
          steeredUx,
          steeredUz,
          length,
          stepDown,
          stepUp,
          length,
          departingFloor,
          jumpSettleY,
          departure
        ) === null
      ) {
        return { problem: null, ux: steeredUx, uz: steeredUz };
      }
    }
    return direct;
  }

  const firstWaypoint = waypoints[0]!;
  const firstLength = Math.hypot(
    firstWaypoint.x - start.x,
    firstWaypoint.z - start.z
  );
  const firstIsStepDown = allowStepDown && firstWaypoint.y < start.y - FEET_CELL_SURFACE_TOLERANCE;
  const nextIsStepDown =
    allowStepDown &&
    waypoints.length > 1 &&
    waypoints[1]!.y < firstWaypoint.y - FEET_CELL_SURFACE_TOLERANCE;
  const firstIsStepUp = allowStepUp && firstWaypoint.y > start.y + AUTO_STEP_HEIGHT;
  const ux = (firstWaypoint.x - start.x) / firstLength;
  const uz = (firstWaypoint.z - start.z) / firstLength;
  const preflightLookahead = firstIsStepDown || firstIsStepUp
    ? Math.min(0.45, Math.max(0.15, firstLength))
    : Math.max(0.15, clampWalkLookahead(firstLength));
  const preflight = walkHeading(
    start, firstWaypoint, start, preflightLookahead, firstIsStepDown || nextIsStepDown,
    allowStepUp && firstWaypoint.y > start.y + MOVEMENT_EPSILON
  );
  function edgeStopNote(
    position: { readonly x: number; readonly y: number; readonly z: number },
    dirX: number,
    dirZ: number,
    lookahead: number,
    includePos = false
  ): string {
    const feet = movementCell(position);
    const ahead = {
      x: Math.floor(position.x + dirX * lookahead),
      y: feet.y,
      z: Math.floor(position.z + dirZ * lookahead),
    };
    const supportY = Math.floor(position.y - MOVEMENT_EPSILON);
    const supportRead = readBlock(bot, { ...ahead, y: supportY });
    const supportName = supportRead.status === "observed" ? blockNameOf(supportRead.block) : null;
    const feetSupport = readBlock(bot, { ...feet, y: supportY });
    const ledge = feetSupport.status === "observed" && !isSolid(feetSupport.block)
      ? findHitboxSupport(bot, position.x, position.y, position.z)
      : null;
    const posPart = includePos
      ? `pos=(${position.x.toFixed(2)},${position.y.toFixed(2)},${position.z.toFixed(2)}) `
      : "";
    const perchedPart = ledge ? `; perched on solid (${cellKey(ledge)})` : "";
    return ` (${posPart}ahead (${cellKey(ahead)}) support=${supportName ?? supportRead.status}${perchedPart})`;
  }

  const preflightProblem = preflight.problem;
  if (preflightProblem !== null) {
    const inWater =
      (isRecord(bot.entity) && bot.entity.isInWater === true) ||
      isWaterAt(bot, movementCell(start));
    const waterNote = inWater
      ? '; body is in water (needs dry footing — move.swim, boat: item.use + vehicle.mount + vehicle.drive, or bridging)'
      : "";
    const edgeNote = preflightProblem === "edge"
      ? edgeStopNote(start, ux, uz, preflightLookahead)
      : "";
    let blockedNote = "";
    if (preflightProblem === "blocked") {
      const lookahead = Math.min(0.7, firstLength, preflightLookahead);
      const probed = probeStep(
        bot,
        start,
        preflight.ux,
        preflight.uz,
        lookahead,
        firstLength,
        firstIsStepDown || nextIsStepDown,
        allowStepUp && firstWaypoint.y > start.y + MOVEMENT_EPSILON,
        undefined,
        { start, target: firstWaypoint }
      );
      const posStr = `pos=(${start.x.toFixed(2)},${start.y.toFixed(2)},${start.z.toFixed(2)})`;
      blockedNote = probed.obstruction !== null
        ? ` (${posStr} obstructed by ${probed.obstruction.name} at (${cellKey(probed.obstruction.cell)}))`
        : ` (${posStr} target=(${firstWaypoint.x.toFixed(2)},${firstWaypoint.y.toFixed(2)},${firstWaypoint.z.toFixed(2)}))`;
    }
    const hazardNote = preflightProblem === "hazard"
      ? hazardStopNote(
          bot,
          start,
          preflight.ux,
          preflight.uz,
          preflightLookahead,
          firstLength,
          firstIsStepDown || nextIsStepDown,
          allowStepUp && firstWaypoint.y > start.y + MOVEMENT_EPSILON,
          firstWaypoint
        )
      : "";
    reject(
      preflightProblem,
      `the first waypoint is not safely reachable: ${preflightProblem}${waterNote}${edgeNote}${blockedNote}${hazardNote}`
    );
  }

  const requestedWaypoints = Object.freeze(
    waypoints.map((waypoint) => ({ ...waypoint }))
  );
  const evidenceRefs = [
    `readback:${execution.actionId}:start`,
    `readback:${execution.actionId}:end`,
  ];
  execution.markStarted();
  execution.checkContext();
  const initialYaw = Math.atan2(-preflight.ux, -preflight.uz);
  const startYaw =
    isRecord(bot.entity) &&
    typeof bot.entity.yaw === "number" &&
    Number.isFinite(bot.entity.yaw)
      ? bot.entity.yaw
      : null;
  if (
    startYaw !== null &&
    Math.abs(normalizeYaw(initialYaw - startYaw)) <= 0.25
  ) {
    // Already closely aligned (~14 deg): turn smoothly in parallel while
    // forward motion begins immediately; larger turns settle first so 1-wide
    // tunnels and staircases never snag on side walls.
    void Promise.resolve(
      execution.runSdk(() => Promise.resolve(bot.look?.(initialYaw, 0, true)))
    ).catch(() => undefined);
  } else {
    await raceWithSignal(
      () =>
        execution.runSdk(() =>
          Promise.resolve(bot.look?.(initialYaw, 0, true))
        ),
      execution.signal
    );
  }
  let lastLookYaw = initialYaw;
  ensureNotAborted(execution);
  let lease = execution.acquireControls(["forward"]);
  let forwardHeld = true;
  let sneakHeld = false;
  let jumpHeld = false;
  let backHeld = false;
  let flushRecoveryAttempted = false;
  let gapJumpApexY: number | undefined;
  let reached = 0;
  let targetIndex = 0;
  let segmentStart: { x: number; y: number; z: number } = { ...start };
  const reachedAt: { x: number; y: number; z: number }[] = [];
  let stopReason: string | null = null;
  let edgeStopDetail = "";
  let hazardStopDetail = "";
  let blockedStopObstruction = "";
  const blockedObstructionNote = (
    position: Point3D,
    dirX: number,
    dirZ: number,
    lookahead: number,
    remainingDistance: number,
    stepDown: boolean,
    stepUp: boolean,
    departingFloor?: Point3D
  ): string => {
    const probed = probeStep(
      bot,
      position,
      dirX,
      dirZ,
      Math.min(0.7, remainingDistance, lookahead),
      remainingDistance,
      stepDown,
      stepUp,
      departingFloor,
      { start, target: waypoints[targetIndex]! }
    );
    return probed.obstruction !== null
      ? ` obstructed by ${probed.obstruction.name} at (${cellKey(probed.obstruction.cell)})`
      : "";
  };
  let interrupted: string | null = null;
  let lastProgressAt = execution.now();
  let lastProgress = 0;
  let lastWaterClimbY = start.y;
  let lastSpeed: number | null = null;
  const controlDeadline = execution.now() + maxDurationMs;

  // Rolling state machine: idle -> requesting -> ready (consumed at the top of
  // the loop) | invalid | exhausted. `closed` is terminal once the control
  // loop ends, so a late provider result cannot change the receipt.
  const nextWindow = request.nextWindow;
  let rollingPending = false;
  let rollingSettled = false;
  let rollingExhausted = nextWindow === undefined;
  let rollingInvalid = false;
  let rollingClosed = false;
  let rollingExtension: readonly MinecraftWalkWaypoint[] | null = null;

  function normalizeExtension(
    value: unknown
  ): readonly MinecraftWalkWaypoint[] | null {
    if (
      !Array.isArray(value) ||
      value.length === 0 ||
      value.length > MAX_WALK_WAYPOINTS
    ) {
      return null;
    }
    const normalized: MinecraftWalkWaypoint[] = [];
    let previous = waypoints[waypoints.length - 1]!;
    let priorRequest = { ...previous, y: previousRaw.y };
    for (const entry of value) {
      if (!isWalkWaypointValue(entry)) return null;
      if (horizontalDistance(priorRequest, entry) > MAX_WAYPOINT_STEP) return null;
      const waypoint = normalizeWaypoint(entry, previous, priorRequest.y);
      if (!validSegment(previous, waypoint) || !canChangeHeight(previous, waypoint.y)) return null;
      normalized.push(waypoint);
      previous = waypoint;
      priorRequest = entry;
    }
    previousRaw = priorRequest;
    return Object.freeze(normalized);
  }

  /**
   * Reading through a call keeps TypeScript from narrowing the variable to
   * its synchronous assignment; the async provider updates it later.
   */
  function readRollingExtension(): readonly MinecraftWalkWaypoint[] | null {
    return rollingExtension;
  }

  function holdForward(held: boolean): void {
    if (forwardHeld === held) return;
    forwardHeld = held;
    execution.runSdk(() => {
      bot.setControlState?.("forward", held);
    });
  }

  function holdJump(held: boolean): void {
    if (jumpHeld === held) return;
    if (held && !lease.keys.includes("jump")) {
      lease = execution.acquireControls(["jump"], lease);
    } else {
      execution.runSdk(() => bot.setControlState?.("jump", held));
    }
    jumpHeld = held;
  }

  function holdSneak(held: boolean): void {
    if (sneakHeld === held) return;
    if (held && !lease.keys.includes("sneak")) {
      lease = execution.acquireControls(["sneak"], lease);
    } else {
      execution.runSdk(() => bot.setControlState?.("sneak", held));
    }
    sneakHeld = held;
  }

  function hasExposedRim(
    target: MinecraftWalkWaypoint,
    ux: number,
    uz: number,
    nextIsStepDown: boolean,
    nextTarget?: MinecraftWalkWaypoint
  ): boolean {
    const exposedAt = (x: number, z: number, dirX: number, dirZ: number) => {
      const problem = walkSafetyProblem(bot, { x, y: target.y, z }, dirX, dirZ, 0, nextIsStepDown);
      return problem === "edge" || problem === "hazard";
    };
    const overshoot = 0.75;
    const firstExit = cellExitDistance(target, Math.floor(target.x), Math.floor(target.z), ux, uz);
    // The braking path can cross one X and one Z boundary. Sample each entered
    // column at the waypoint's feet height, including the first one on a diagonal.
    const probes = firstExit < overshoot ? [Math.min(firstExit + MOVEMENT_EPSILON, overshoot), overshoot] : [overshoot];
    if (probes.some((distance) => exposedAt(target.x + ux * distance, target.z + uz * distance, ux, uz))) {
      return true;
    }
    if (nextTarget === undefined) return false;
    const outLength = horizontalDistance(target, nextTarget);
    if (outLength <= MOVEMENT_EPSILON) return false;
    const outUx = (nextTarget.x - target.x) / outLength;
    const outUz = (nextTarget.z - target.z) / outLength;
    if (ux * outUx + uz * outUz >= WAYPOINT_TURN_DOT_LIMIT) return false;

    // Incoming momentum carries the body outside the new heading through a turn.
    const driftX = ux - outUx;
    const driftZ = uz - outUz;
    const driftLength = Math.hypot(driftX, driftZ);
    if (driftLength > MOVEMENT_EPSILON) {
      const driftUx = driftX / driftLength;
      const driftUz = driftZ / driftLength;
      if (exposedAt(target.x + driftUx * 0.55, target.z + driftUz * 0.55, driftUx, driftUz)) return true;
    }

    return [0, 0.5, overshoot].some((along) => [-0.35, 0.35].some((lateral) =>
      exposedAt(
        target.x + outUx * along - outUz * lateral,
        target.z + outUz * along + outUx * lateral,
        outUx,
        outUz
      )
    ));
  }

  /**
   * Stops input and waits a bounded time for the pending window. The caller
   * re-presses only for a real continuation.
   */
  async function awaitContinuation(): Promise<"ready" | "none"> {
    if (rollingExhausted && !rollingPending) return "none";
    if (!rollingPending) requestWindow();
    if (rollingSettled) return "ready";
    holdForward(false);
    const waitUntil = Math.min(
      execution.now() + CONTINUATION_WAIT_MS,
      execution.deadline,
      controlDeadline
    );
    while (!rollingSettled && execution.now() < waitUntil) {
      await execution.sleep(
        Math.min(
          WAYPOINT_POLL_MS,
          Math.max(1, waitUntil - execution.now())
        )
      );
      execution.checkContext();
    }
    return rollingSettled ? "ready" : "none";
  }

  function requestWindow(): void {
    if (nextWindow === undefined || rollingPending || rollingExhausted) return;
    rollingPending = true;
    rollingSettled = false;
    rollingExtension = null;
    void Promise.resolve()
      .then(() => nextWindow())
      .then(
        (value) => {
          if (rollingClosed) return;
          rollingExtension = normalizeExtension(value);
          rollingInvalid = value !== null && rollingExtension === null;
          rollingSettled = true;
        },
        () => {
          if (rollingClosed) return;
          rollingExtension = null;
          rollingSettled = true;
        }
      );
  }

  if (nextWindow !== undefined) requestWindow();

  try {
    for (
      let firstPoll = true;
      execution.now() < controlDeadline && execution.now() < execution.deadline;
      firstPoll = false
    ) {
      execution.checkContext();
      // A short first waypoint can be reached on the very next physics tick.
      if (!firstPoll) await execution.sleep(WAYPOINT_POLL_MS);
      const current = selfPosition(bot);
      if (current === null) {
        stopReason = "position_unreadable";
        break;
      }
      lastSpeed = selfHorizontalSpeed(bot);
      const grounded = isRecord(bot.entity) && bot.entity.onGround === true;
      if (rollingSettled) {
        rollingSettled = false;
        rollingPending = false;
        const extension = readRollingExtension();
        rollingExtension = null;
        if (extension === null) {
          rollingExhausted = true;
        } else {
          waypoints.push(...extension);
        }
      }
      if (
        !rollingExhausted &&
        !rollingPending &&
        waypoints.length - targetIndex <= ROLLING_PREPARE_WAYPOINTS
      ) {
        requestWindow();
      }
      let advanced = false;
      while (targetIndex < waypoints.length) {
        const target = waypoints[targetIndex]!;
        const dx = target.x - segmentStart.x;
        const dz = target.z - segmentStart.z;
        // Validation guarantees a non-zero step for every waypoint.
        const length = Math.hypot(dx, dz);
        const ux = dx / length;
        const uz = dz / length;
        const px = current.x - segmentStart.x;
        const pz = current.z - segmentStart.z;
        const along = px * ux + pz * uz;
        const lateral = Math.abs(px * uz - pz * ux);
        const lateralLimit =
          allowStepUp || allowStepDown
            ? ELEVATION_LATERAL_TOLERANCE
            : MOVE_LATERAL_TOLERANCE;
        if (lateral > lateralLimit) {
          stopReason = "lateral_deviation";
          break;
        }
        const distanceToTarget = Math.hypot(current.x - target.x, current.z - target.z);
        const crossedSection = along >= length / 2;
        const isFinalWaypoint = targetIndex === waypoints.length - 1;
        const heightSatisfied =
          target.y > segmentStart.y + 0.35
            ? current.y >= target.y - 0.15
            : target.y < segmentStart.y - 0.35
              ? current.y <= target.y + (isFinalWaypoint ? 0.15 : 0.35)
              : true;
        let reachedSection = isFinalWaypoint
          ? along >= length - WAYPOINT_REACH_TOLERANCE
          : distanceToTarget <= TIGHT_WAYPOINT_REACH_TOLERANCE + MOVEMENT_EPSILON;
        const withinEarlyTurnDistance = length >= 2 * INTERMEDIATE_WAYPOINT_REACH_TOLERANCE &&
          along >= length - INTERMEDIATE_WAYPOINT_REACH_TOLERANCE;
        // A short segment can cross its waypoint between polls. Verify the
        // next heading before accepting that crossing or turning early.
        if (!reachedSection && !isFinalWaypoint && crossedSection && heightSatisfied &&
          (along >= length || withinEarlyTurnDistance) && distanceToTarget <= lateralLimit) {
          const next = waypoints[targetIndex + 1]!;
          const nextDistance = horizontalDistance(current, next);
          const nextIsStepDown = allowStepDown && next.y < target.y - FEET_CELL_SURFACE_TOLERANCE;
          const nextLength = horizontalDistance(target, next);
          const turnsIntoStepUp =
            allowStepUp &&
            next.y > target.y + AUTO_STEP_HEIGHT &&
            nextLength > MOVEMENT_EPSILON &&
            ux * (next.x - target.x) + uz * (next.z - target.z) <
              WAYPOINT_TURN_DOT_LIMIT * nextLength;
          if (nextDistance > MOVEMENT_EPSILON &&
            (along >= length || (!turnsIntoStepUp && !hasExposedRim(target, ux, uz, nextIsStepDown, next)))) {
            const nextFloorY = next.y < target.y ? target.y : next.y;
            const nextJumpSettleY =
              (allowStepUp || allowStepDown) &&
              !grounded &&
              current.y > nextFloorY + MOVEMENT_EPSILON &&
              current.y <= nextFloorY + JUMP_APEX_SETTLE_MARGIN
                ? nextFloorY
                : undefined;
            reachedSection = walkSafetyProblem(
              bot, current, (next.x - current.x) / nextDistance, (next.z - current.z) / nextDistance, 0.7,
              allowStepDown && next.y < (nextJumpSettleY ?? current.y) - FEET_CELL_SURFACE_TOLERANCE,
              allowStepUp && next.y > current.y + AUTO_STEP_HEIGHT,
              nextDistance,
              undefined,
              nextJumpSettleY,
              { start, target: next }
            ) === null;
          }
        }
        if (crossedSection && heightSatisfied && reachedSection && distanceToTarget <= lateralLimit) {
          reached += 1;
          reachedAt.push({ x: current.x, y: current.y, z: current.z });
          targetIndex += 1;
          segmentStart = target;
          advanced = true;
          continue;
        }
        break;
      }
      if (advanced) {
        flushRecoveryAttempted = false;
        gapJumpApexY = undefined;
        lastProgressAt = execution.now();
        lastProgress = 0;
        lastWaterClimbY = current.y;
      }
      if (stopReason !== null) break;
      if (rollingPending && targetIndex < waypoints.length) {
        // Use measured speed to stop before the verified end when the next
        // window is not ready. The remaining distance follows the waypoints,
        // not the straight line, so turns do not brake early. An unreadable
        // speed takes a conservative fixed margin.
        const brakingDistance =
          lastSpeed === null
            ? UNREADABLE_SPEED_BRAKING_BLOCKS
            : Math.min(MAX_BRAKING_BLOCKS, lastSpeed * BRAKING_TICKS);
        const remainingToEnd = remainingPathDistance(
          current,
          waypoints,
          targetIndex
        );
        if (
          brakingDistance > 0 &&
          remainingToEnd > WAYPOINT_REACH_TOLERANCE &&
          remainingToEnd <= brakingDistance
        ) {
          holdJump(false);
          const outcome = await awaitContinuation();
          if (outcome === "ready") {
            if (targetIndex < waypoints.length || readRollingExtension() !== null) {
              holdForward(true);
            }
            continue;
          }
          stopReason = "next_window_not_ready";
          break;
        }
      }
      if (targetIndex >= waypoints.length) {
        // The current verified list is drained. Append a settled next
        // window, or wait a bounded time for one.
        if (rollingInvalid) {
          stopReason = "next_window_invalid";
          break;
        }
        if (rollingExhausted && !rollingPending) {
          // The provider can confirm the final waypoint on the tick that reaches it.
          // Only clamp with sneak for >1-block drops or hazards; 1-block curbs are safe.
          if (grounded && !jumpHeld && !sneakHeld) {
            holdSneak(hasExposedRim(segmentStart, -Math.sin(lastLookYaw), -Math.cos(lastLookYaw), true));
          }
          break;
        }
        holdJump(false);
        const outcome = await awaitContinuation();
        if (outcome === "ready") {
          // Re-press only for a real continuation. A null or invalid result
          // leaves input stopped; the top of the loop ends the action.
          if (readRollingExtension() !== null) holdForward(true);
          continue;
        }
        stopReason = "next_window_not_ready";
        break;
      }
      const target = waypoints[targetIndex]!;
      const segDx = target.x - segmentStart.x;
      const segDz = target.z - segmentStart.z;
      const segLength = Math.hypot(segDx, segDz);
      const segUx = segLength === 0 ? 0 : segDx / segLength;
      const segUz = segLength === 0 ? 0 : segDz / segLength;
      const remaining = horizontalDistance(current, target);
      const onStepDownSegment = allowStepDown && segmentStart.y > target.y + FEET_CELL_SURFACE_TOLERANCE;
      const steppingDown = onStepDownSegment && current.y > target.y + FEET_CELL_SURFACE_TOLERANCE;
      const nextTarget =
        targetIndex + 1 < waypoints.length ? waypoints[targetIndex + 1] : undefined;
      const approachingStepDown =
        allowStepDown &&
        nextTarget !== undefined &&
        nextTarget.y < target.y - FEET_CELL_SURFACE_TOLERANCE;
      const approachingStepUp =
        allowStepUp &&
        nextTarget !== undefined &&
        nextTarget.y > target.y + AUTO_STEP_HEIGHT;
      const inWaterNow =
        (isRecord(bot.entity) && bot.entity.isInWater === true) ||
        isWaterAt(bot, movementCell(current));
      const safetyAllowStepUp = allowStepUp && target.y > segmentStart.y + MOVEMENT_EPSILON;
      const onStepUpSegment =
        safetyAllowStepUp &&
        (target.y > segmentStart.y + AUTO_STEP_HEIGHT || target.y > current.y + AUTO_STEP_HEIGHT);
      // In shallow water there is no 0.6-block dry auto-step: keep swimming upward
      // until feet clear the shore ledge instead of releasing jump when leaving the riverbed.
      const waterStepUp =
        onStepUpSegment && inWaterNow && current.y < target.y - MOVEMENT_EPSILON;
      const steppingUp =
        onStepUpSegment && (target.y > current.y + AUTO_STEP_HEIGHT || waterStepUp);
      const segAlong =
        (current.x - segmentStart.x) * segUx +
        (current.z - segmentStart.z) * segUz;
      const reachTolNow =
        targetIndex < waypoints.length - 1
          ? INTERMEDIATE_WAYPOINT_REACH_TOLERANCE
          : WAYPOINT_REACH_TOLERANCE;
      const settlingStepDown =
        steppingDown &&
        segAlong >= segLength / 2 &&
        segAlong >= segLength - reachTolNow &&
        remaining <=
          (allowStepUp || allowStepDown
            ? ELEVATION_LATERAL_TOLERANCE
            : MOVE_LATERAL_TOLERANCE);
      if (settlingStepDown) {
        // Horizontally over the lower step while still airborne: stop pushing
        // forward and hold yaw so gravity settles straight onto the step
        // instead of overshooting into the far wall and reversing 180 deg.
        holdForward(false);
        holdSneak(false);
        if (jumpHeld) holdJump(false);
        continue;
      }
      const stepLookahead =
        steppingDown || onStepUpSegment
          ? Math.min(0.45, Math.max(0.15, remaining))
          : clampWalkLookahead(remaining);
      const plannedFloorY = onStepDownSegment ? segmentStart.y : target.y;
      // Intermediate step-down waypoints can advance while still settling
      // through current.y <= target.y + 0.35; allow settling onto the planned
      // floor within JUMP_APEX_SETTLE_MARGIN for both step-up and step-down.
      const jumpSettleY =
        (allowStepUp || allowStepDown) &&
        !grounded &&
        current.y > plannedFloorY + MOVEMENT_EPSILON &&
        current.y <= (gapJumpApexY ?? plannedFloorY + JUMP_APEX_SETTLE_MARGIN)
          ? plannedFloorY
          : undefined;
      // Keep checking the authorized descent or stair climb from its departure floor until landing.
      const stepDownDeparture = onStepDownSegment && !grounded && current.y < segmentStart.y;
      const stepUpDeparture =
        safetyAllowStepUp &&
        !grounded &&
        current.y > segmentStart.y + MOVEMENT_EPSILON &&
        current.y <= target.y + JUMP_APEX_SETTLE_MARGIN;
      const departingFloor = stepDownDeparture || stepUpDeparture ? segmentStart : undefined;
      const safetyAllowStepDown = steppingDown || approachingStepDown || stepDownDeparture;
      const { problem: safety, ux, uz } = walkHeading(
        current,
        target,
        segmentStart,
        stepLookahead,
        safetyAllowStepDown,
        safetyAllowStepUp,
        departingFloor,
        jumpSettleY
      );
      if (safety !== null) {
        stopReason = safety;
        if (safety === "edge") {
          edgeStopDetail = edgeStopNote(current, ux, uz, stepLookahead, true);
        } else if (safety === "hazard") {
          hazardStopDetail = hazardStopNote(
            bot,
            current,
            ux,
            uz,
            stepLookahead,
            remaining,
            safetyAllowStepDown,
            safetyAllowStepUp,
            target,
            departingFloor,
            jumpSettleY
          );
        } else if (safety === "blocked") {
          blockedStopObstruction = blockedObstructionNote(
            current,
            ux,
            uz,
            stepLookahead,
            remaining,
            safetyAllowStepDown,
            safetyAllowStepUp,
            departingFloor
          );
        }
        if (safety === "edge" || safety === "hazard") {
          holdForward(false);
          holdJump(false);
          holdSneak(grounded);
        }
        break;
      }
      const stopsOrTurns = nextTarget === undefined
        ? rollingExhausted
        : ux * (nextTarget.x - target.x) + uz * (nextTarget.z - target.z) <
          WAYPOINT_TURN_DOT_LIMIT * horizontalDistance(target, nextTarget);
      if (grounded) gapJumpApexY = undefined;
      const gapJump = grounded && safetyAllowStepUp && target.y > current.y + MOVEMENT_EPSILON && !steppingUp &&
        probeStep(bot, current, ux, uz, Math.min(0.7, stepLookahead, remaining), remaining, false, true).gapJump;
      // Hold sneak near exposed (>1-block drop or hazard) stops/turns or before a
      // sharp turn into a 1-block step-up so lateral momentum damps before jumping.
      holdSneak(grounded && !jumpHeld && !steppingUp && !gapJump && !steppingDown &&
        remaining <= 0.6 && stopsOrTurns &&
        (approachingStepUp || hasExposedRim(target, ux, uz, true, nextTarget)));
      const progress = signedProgress(segmentStart, current, { x: segUx, z: segUz });
      const desiredYaw = Math.atan2(-ux, -uz);
      if (Math.abs(normalizeYaw(desiredYaw - lastLookYaw)) > 0.08) {
        lastLookYaw = desiredYaw;
        // Instant steering avoids Mineflayer's multi-tick smooth-look loop
        // fighting the 25ms waypoint loop or stalling physics ticks.
        void Promise.resolve(
          execution.runSdk(() => Promise.resolve(bot.look?.(desiredYaw, 0, true)))
        ).catch(() => undefined);
      }
      if (!forwardHeld) holdForward(true);
      // Predictive step-up jump lead: jump ~4-5 ticks before reaching the
      // target block column (or on horizontal collision) while keeping forward
      // held so the body arcs cleanly onto 1-block steps without stalling.
      if (steppingUp) {
        const collidedHorizontally =
          isRecord(bot.entity) && bot.entity.isCollidedHorizontally === true;
        const tx = Math.floor(target.x);
        const tz = Math.floor(target.z);
        const dxBox = Math.max(tx - current.x, 0, current.x - (tx + 1));
        const dzBox = Math.max(tz - current.z, 0, current.z - (tz + 1));
        const aabbDist = Math.hypot(dxBox, dzBox);
        if (
          !inWaterNow &&
          grounded &&
          !flushRecoveryAttempted &&
          aabbDist <= 0.36 &&
          execution.now() - lastProgressAt >= 400 &&
          progress - lastProgress < 0.02 &&
          walkSafetyProblem(bot, current, -ux, -uz, 0.35, false, false, 0.35) === null
        ) {
          flushRecoveryAttempted = true;
          holdJump(false);
          holdForward(false);
          const backDeadline = Math.min(execution.now() + 125, controlDeadline, execution.deadline);
          let backedPosition = current;
          try {
            backHeld = true;
            execution.runSdk(() => bot.setControlState?.("back", true));
            while (execution.now() < backDeadline) {
              await execution.sleep(Math.min(WAYPOINT_POLL_MS, backDeadline - execution.now()));
              execution.checkContext();
              const position = selfPosition(bot);
              if (position === null) {
                stopReason = "position_unreadable";
                break;
              }
              backedPosition = position;
              const backedDistance = (current.x - position.x) * ux + (current.z - position.z) * uz;
              if (
                backedDistance >= 0.18 ||
                walkSafetyProblem(bot, position, -ux, -uz, 0.35, false, false, 0.35) !== null
              ) break;
            }
          } finally {
            bot.setControlState?.("back", false);
            backHeld = false;
          }
          if (stopReason !== null) break;
          execution.checkContext();
          if (execution.now() < controlDeadline) holdForward(true);
          lastProgressAt = execution.now();
          lastProgress = signedProgress(segmentStart, backedPosition, { x: segUx, z: segUz });
          continue;
        }
        const jumpLead = Math.max(0.65, 0.35 + 4.5 * (lastSpeed ?? 0.215));
        // Defer jumping while the body's trailing edge still sits under a rear
        // stair ceiling so forward motion clears it before lifting off.
        const jumpHeadroomClear =
          waterStepUp ||
          movementObstruction(bot, { ...current, y: target.y }, { ...current, y: target.y }) === null;
        // Do not launch a step-up jump while carrying sideways momentum or still
        // steering laterally into the doorway lane: mid-air drag (0.91) carries
        // residual lateral velocity straight into flanking walls or door jambs.
        const velocity = isRecord(bot.entity) ? vec3Of(bot.entity.velocity) : null;
        const perpendicularSpeed =
          velocity === null ? 0 : Math.abs(velocity.x * uz - velocity.z * ux);
        const headingAligned = ux * segUx + uz * segUz >= WAYPOINT_TURN_DOT_LIMIT;
        const stepUpLateralOffset = Math.abs(
          (current.x - target.x) * segUz - (current.z - target.z) * segUx
        );
        const stepUpAligned =
          waterStepUp ||
          (headingAligned &&
            perpendicularSpeed <= STEP_UP_MAX_LATERAL_SPEED &&
            stepUpLateralOffset <= STEP_UP_MAX_LATERAL_OFFSET);
        holdJump(
          (grounded || waterStepUp) &&
            jumpHeadroomClear &&
            stepUpAligned &&
            (aabbDist <= jumpLead || collidedHorizontally)
        );
      } else if (gapJump) {
        gapJumpApexY = current.y + VANILLA_JUMP_RISE + MOVEMENT_EPSILON;
        holdJump(true);
      } else if (jumpHeld) {
        holdJump(false);
      }
      if (waterStepUp && current.y > lastWaterClimbY + 0.05) {
        lastWaterClimbY = current.y;
        lastProgressAt = execution.now();
      }
      if (execution.now() - lastProgressAt >= WAYPOINT_STALL_MS) {
        if (progress - lastProgress < 0.02) {
          stopReason = "blocked";
          blockedStopObstruction = blockedObstructionNote(
            current,
            ux,
            uz,
            stepLookahead,
            remaining,
            safetyAllowStepDown,
            safetyAllowStepUp,
            departingFloor
          );
          break;
        }
        lastProgress = progress;
        lastProgressAt = execution.now();
      }
    }
    if (sneakHeld) {
      holdForward(false);
      // Keep the grounded ledge clamp through residual motion, at most four physics ticks.
      const settleUntil = Math.min(execution.now() + 200, controlDeadline, execution.deadline);
      while (execution.now() < settleUntil && (selfHorizontalSpeed(bot) ?? Infinity) > 0.03) {
        await execution.sleep(Math.min(WAYPOINT_POLL_MS, settleUntil - execution.now()));
        execution.checkContext();
      }
    }
    if (stopReason === null) {
      if (targetIndex < waypoints.length) {
        // The control window ended before the supplied route was drained.
        stopReason = "time_limit";
      } else if (rollingInvalid) {
        stopReason = "next_window_invalid";
      } else if (!rollingExhausted) {
        // The route was drained but an extension was still pending.
        stopReason = "time_limit";
      }
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = interruptionCause(execution);
      stopReason = interrupted;
    } else {
      throw error;
    }
  } finally {
    // A provider that settles after the control loop must not change the
    // receipt or append a window the body never walked.
    rollingClosed = true;
    if (backHeld) {
      try {
        bot.setControlState?.("back", false);
      } catch {
        // Retry the back release without interrupting forward lease cleanup.
      }
    }
    lease.release();
  }

  const release = lease.release();
  let landed = false;
  if (interrupted === null) {
    try {
      landed = await waitForGround(execution, 800);
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted = interruptionCause(execution);
      stopReason = interrupted;
    }
  }
  const end = selfPosition(bot);
  const travelled = end === null ? null : horizontalDistance(start, end);
  const entity = isRecord(bot.entity) ? bot.entity : null;
  const endedOnGround = typeof entity?.onGround === "boolean" ? entity.onGround : null;
  const endSupportRead = observeEndSupport(bot, end, endedOnGround);
  const supportKnown = endSupportRead.supportKnown;
  const supportObserved = endSupportRead.supportObserved;
  const effectsKnown =
    end !== null && endedOnGround !== null && supportObserved;
  const allReached = targetIndex >= waypoints.length;
  if (
    stopReason === null &&
    allReached &&
    (!landed || endedOnGround !== true || !supportKnown)
  ) {
    stopReason = "landing_unconfirmed";
  }
  const status = interrupted
    ? travelled !== null && travelled > 0.05
      ? "partial"
      : "cancelled"
    : !effectsKnown
      ? "unknown"
      : stopReason === null && allReached && endedOnGround === true && supportKnown
        ? "completed"
        : (travelled ?? 0) > 0.05 || reached > 0
          ? "partial"
          : "failed";
  const observedEffects = Object.freeze([
    ...(end !== null && travelled !== null
      ? [
          readbackEffect(execution, "self.position", "self", {
            start,
            end,
            travelled,
            reached,
            total: waypoints.length,
            onGround: endedOnGround,
            supportStatus: supportKnown ? "observed" : "unknown",
            speed: selfHorizontalSpeed(bot),
          }),
        ]
      : []),
    Object.freeze({
      kind: "self.waypoints",
      target: "self",
      observed: Object.freeze(reachedAt.map((point) => ({ ...point }))),
      source: "readback" as const,
      observedAt: execution.now(),
    }),
    Object.freeze({
      kind: "self.controls",
      target: "self",
      observed: release,
      source: "control_state" as const,
      observedAt: execution.now(),
    }),
  ]);
  const receiptKnown = effectsKnown && release.releaseConfirmed;
  const targetAchieved =
    receiptKnown &&
    allReached &&
    endedOnGround === true &&
    supportKnown &&
    stopReason === null;
  const blockedDetail =
    stopReason === "blocked" && targetIndex < waypoints.length
      ? (() => {
          const t = waypoints[targetIndex]!;
          const endStr =
            end === null
              ? "unknown"
              : `(${end.x.toFixed(2)},${end.y.toFixed(2)},${end.z.toFixed(2)})`;
          const collided =
            isRecord(bot.entity) && bot.entity.isCollidedHorizontally === true;
          let stepDetail = "";
          if (allowStepUp && t.y > segmentStart.y + AUTO_STEP_HEIGHT) {
            const feet = end === null ? null : movementCell(end);
            const headroom = feet === null ? null : readBlock(bot, { ...feet, y: feet.y + 2 });
            // A jump rises above one block, so the top of the body can clip the next ceiling cell.
            const ceiling = feet === null || headroom?.status !== "observed" ? null
              : isSolid(headroom.block) ? blockNameOf(headroom.block)
              : blockNameAt(bot, { ...feet, y: feet.y + 3 });
            const ahead = blockNameAt(bot, { x: Math.floor(t.x), y: Math.floor(t.y) - 1, z: Math.floor(t.z) });
            stepDetail = `${ceiling === null ? "" : ` ceil=${ceiling}`}${ahead === null ? "" : ` ahead=${ahead}`} recovery=${flushRecoveryAttempted ? "attempted" : "skipped"}`;
          }
          return ` [start=(${start.x.toFixed(2)},${start.y.toFixed(2)},${start.z.toFixed(2)}) end=${endStr} target=(${t.x.toFixed(2)},${t.y.toFixed(2)},${t.z.toFixed(2)}) ground=${String(endedOnGround)} collided=${String(collided)}${blockedStopObstruction}${stepDetail}]`;
        })()
      : "";
  return Object.freeze({
    status,
    sdkOutcome: "returned",
    observedOutcome: receiptKnown
      ? targetAchieved
        ? "confirmed"
        : "not_observed"
      : "unknown",
    stopReason: stopReason ?? (release.releaseConfirmed ? null : "control_release_unconfirmed"),
    expectedEffects: Object.freeze([
      Object.freeze({ kind: "self.position", target: "self", expected: { waypoints: requestedWaypoints } }),
      Object.freeze({ kind: "self.controls", target: "self", expected: { keys: lease.keys, released: true } }),
    ]),
    observedEffects,
    effectsKnown: receiptKnown,
    attribution: targetAchieved
      ? "exact_target_effect"
      : receiptKnown
        ? "observed_but_unattributed"
        : "unknown",
    evidenceRefs: Object.freeze(evidenceRefs),
    controlState: release,
    waypointProgress: Object.freeze({
      reached,
      total: waypoints.length,
    }),
    summary: `walk_waypoints ${reached}/${waypoints.length} reached; travelled=${travelled === null ? "unknown" : travelled.toFixed(2)}${stopReason ? `; stop=${stopReason}${blockedDetail}${edgeStopDetail}${hazardStopDetail}${waterStopHint(bot, end)}` : ""}`,
  });
}

function hazardDetailOf(
  terrain: ReturnType<typeof stepTerrain>
): string | null {
  if (terrain.obstruction?.problem === "hazard") {
    return `hazard ${terrain.obstruction.name} at (${cellKey(terrain.obstruction.cell)})`;
  }
  if (terrain.hazardSurface !== null) {
    return `hazard ${terrain.hazardSurface.name} at (${cellKey(terrain.hazardSurface.position)})`;
  }
  return null;
}

function hazardStopNote(
  bot: MinecraftActionBotView,
  position: Point3D,
  ux: number,
  uz: number,
  lookahead: number,
  remainingDistance: number,
  allowStepDown: boolean,
  allowStepUp: boolean,
  fallbackTarget: Point3D,
  departingFloor?: Point3D,
  jumpSettleY?: number
): string {
  const posStr = `pos=(${position.x.toFixed(2)},${position.y.toFixed(2)},${position.z.toFixed(2)})`;
  const feet = movementCell(position);
  const clampedLookahead = Math.min(0.7, remainingDistance, lookahead);
  const probe = { x: position.x + ux * clampedLookahead, y: position.y, z: position.z + uz * clampedLookahead };
  const ahead = movementCell(probe);
  const canSettleFromJump =
    allowStepUp &&
    isRecord(bot.entity) &&
    bot.entity.onGround === false &&
    ahead.x === feet.x &&
    ahead.z === feet.z;
  const effectiveStepDown = allowStepDown || canSettleFromJump;
  const probed = probeStep(
    bot,
    position,
    ux,
    uz,
    clampedLookahead,
    remainingDistance,
    effectiveStepDown,
    allowStepUp,
    departingFloor
  );
  const grounded = isRecord(bot.entity) && bot.entity.onGround === true;
  if (isCurrentHazardSurface(probed, feet) && grounded && ahead.x === feet.x && ahead.z === feet.z) {
    const exitDetail = hazardSurfaceExit(
      bot, position, feet, ux, uz, remainingDistance, effectiveStepDown, allowStepUp, hazardDetailOf(probed)
    ).hazardDetail;
    if (exitDetail !== null) {
      return ` (${posStr} ${exitDetail})`;
    }
  }
  const probedDetail = hazardDetailOf(probed);
  if (probedDetail !== null) {
    return ` (${posStr} ${probedDetail})`;
  }
  if (probed.problem === "edge" && grounded && ahead.x === feet.x && ahead.z === feet.z) {
    const overhangDetail = groundedOverhangExit(
      bot, position, feet, ux, uz, remainingDistance, effectiveStepDown, allowStepUp
    ).hazardDetail;
    if (overhangDetail !== null) {
      return ` (${posStr} ${overhangDetail})`;
    }
  }
  if (jumpSettleY !== undefined) {
    const settled = stepTerrain(
      bot,
      { ...position, y: jumpSettleY },
      { ...probe, y: jumpSettleY },
      effectiveStepDown,
      allowStepUp,
      departingFloor,
      true
    );
    const settledDetail = hazardDetailOf(settled);
    if (settledDetail !== null) {
      return ` (${posStr} ${settledDetail})`;
    }
  }
  const feetName = blockNameAt(bot, feet);
  if (feetName !== null && HAZARD_BLOCKS.has(feetName)) {
    return ` (${posStr} standing in hazard ${feetName} at (${cellKey(feet)}))`;
  }
  // Defensive fallback if walkSafetyProblem reports hazard through an auxiliary probe without a matching cell.
  return ` (${posStr} target=(${fallbackTarget.x.toFixed(2)},${fallbackTarget.y.toFixed(2)},${fallbackTarget.z.toFixed(2)}))`;
}

function waterStopHint(
  bot: MinecraftActionBotView,
  position: { readonly x: number; readonly y: number; readonly z: number } | null
): string {
  const inWaterEntity = isRecord(bot.entity) && bot.entity.isInWater === true;
  return inWaterEntity || (position !== null && isWaterAt(bot, feetPositionOf(position)))
    ? "; body is in water (needs dry footing — move.swim, boat: item.use + vehicle.mount + vehicle.drive, or bridging)"
    : "";
}

function isSolid(block: unknown): boolean {
  if (!isRecord(block)) return false;
  const name = blockNameOf(block);
  if (name !== null && (AIR_BLOCKS.has(name) || FLUID_BLOCKS.has(name))) return false;
  return Array.isArray(block.shapes) ? block.shapes.length > 0 : block.boundingBox === "block";
}

/**
 * Progress along the requested heading. Sideways or backward displacement
 * does not count as movement toward the requested step.
 */
function signedProgress(
  start: { x: number; z: number },
  end: { x: number; z: number },
  direction: { x: number; z: number }
): number {
  return (end.x - start.x) * direction.x + (end.z - start.z) * direction.z;
}

/**
 * Perpendicular distance from the requested heading. A large sideways drift
 * is not a completed step even when the forward projection reaches the
 * requested distance.
 */
function lateralOffset(
  start: { x: number; z: number },
  end: { x: number; z: number },
  direction: { x: number; z: number }
): number {
  return Math.abs(
    (end.x - start.x) * -direction.z + (end.z - start.z) * direction.x
  );
}

async function waitForGround(
  execution: MinecraftActionExecution,
  timeoutMs: number
): Promise<boolean> {
  return waitForCondition(
    execution,
    () => isRecord(execution.bot.entity) && execution.bot.entity.onGround === true,
    timeoutMs
  );
}

// ------------------------------------------------------------------ remaining primitives

function heldItemName(bot: MinecraftActionBotView): string | null {
  const read = handReadback(bot);
  return read.known && read.item !== null && typeof read.item.name === "string"
    ? read.item.name
    : null;
}

function heldItemObject(bot: MinecraftActionBotView): MinecraftActionBotItem | null {
  const read = handReadback(bot);
  return read.known ? read.item : null;
}

const HOTBAR_START = 36;
const HOTBAR_END = 45;

function isHotbarSlot(slot: number): boolean {
  return slot >= HOTBAR_START && slot < HOTBAR_END;
}

export function validateInventorySlot(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0 || value > 45) {
    reject("invalid_input", "inventorySlot must be an integer between 0 and 45");
  }
  return value;
}

/**
 * Picks a deterministic stack when `inventorySlot` is omitted.
 *
 * Multiple stacks are accepted only when every matching stack shares the exact
 * same `itemIdentity` (name, type, metadata, NBT hash, durability — e.g. two
 * plain cobblestone or dirt stacks). Stacks with differing durability,
 * enchantments, custom names, or NBT still require an explicit `inventorySlot`.
 */
function selectUnambiguousStack(
  matching: readonly MinecraftActionBotItem[]
): MinecraftActionBotItem | null {
  if (matching.length === 0) return null;
  if (matching.length === 1) return matching[0]!;
  const first = matching[0]!;
  if (itemIdentityOf(first) === null) return null;
  if (!matching.every((item) => sameItemIdentity(item, first))) return null;
  const withSlots = matching
    .map((item) => ({ item, slot: itemSlotOf(item) }))
    .filter((entry): entry is { readonly item: MinecraftActionBotItem; readonly slot: number } =>
      entry.slot !== null
    )
    .sort((a, b) => {
      const aHotbar = isHotbarSlot(a.slot) ? 0 : 1;
      const bHotbar = isHotbarSlot(b.slot) ? 0 : 1;
      return aHotbar - bHotbar || a.slot - b.slot;
    });
  return withSlots[0]?.item ?? null;
}

function resolveInventoryItem(
  bot: MinecraftActionBotView,
  itemName: string,
  inventorySlot?: number
): MinecraftActionBotItem {
  const items = inventoryItems(bot);
  if (items === null) reject("inventory_unreadable", "the inventory cannot be read");
  if (inventorySlot === undefined) {
    const matching = items.filter((item) => item.name === itemName);
    if (matching.length === 0) {
      reject("missing_item", `the inventory does not contain ${itemName}`);
    }
    const selected = selectUnambiguousStack(matching);
    if (selected === null) {
      reject(
        "inventory_slot_required",
        `multiple distinct ${itemName} stacks exist; specify inventorySlot`
      );
    }
    return selected;
  }
  const found = findInventoryItem(bot, itemName, inventorySlot);
  if ("reason" in found) reject(found.reason, `cannot use ${itemName}: ${found.reason}`);
  return found.item;
}

function handEffect(execution: MinecraftActionExecution) {
  const held = heldItemObject(execution.bot);
  return Object.freeze({
    kind: "equipment.hand",
    target: "hand",
    observed: held === null ? null : itemIdentityOf(held),
    source: "readback" as const,
    observedAt: execution.now(),
  });
}

function blockCenter(position: MinecraftBlockPosition) {
  return { x: position.x + 0.5, y: position.y + 0.5, z: position.z + 0.5 };
}

interface RayOccluder {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly name: string;
}

function solidBlockNameAt(bot: MinecraftActionBotView, cell: MinecraftBlockPosition): string | null {
  const read = readBlock(bot, cell);
  return read.status === "observed" && isSolid(read.block) ? blockNameOf(read.block) ?? "solid_block" : null;
}

function findRayOccluder(
  solidNameAt: (cell: MinecraftBlockPosition) => string | null,
  origin: { readonly x: number; readonly y: number; readonly z: number },
  targetPoint: { readonly x: number; readonly y: number; readonly z: number },
  targetCell: MinecraftBlockPosition
): RayOccluder | null {
  const dx = targetPoint.x - origin.x;
  const dy = targetPoint.y - origin.y;
  const dz = targetPoint.z - origin.z;
  if (Math.hypot(dx, dy, dz) < 1e-6) return null;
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
    stepX > 0
      ? (vx + 1 - origin.x) / dx
      : stepX < 0
        ? (origin.x - vx) / -dx
        : Infinity;
  let tMaxY =
    stepY > 0
      ? (vy + 1 - origin.y) / dy
      : stepY < 0
        ? (origin.y - vy) / -dy
        : Infinity;
  let tMaxZ =
    stepZ > 0
      ? (vz + 1 - origin.z) / dz
      : stepZ < 0
        ? (origin.z - vz) / -dz
        : Infinity;

  for (let step = 0; step < 32; step += 1) {
    if (vx === targetCell.x && vy === targetCell.y && vz === targetCell.z) {
      return null;
    }
    if (vx !== startX || vy !== startY || vz !== startZ) {
      const cell = { x: vx, y: vy, z: vz };
      const name = solidNameAt(cell);
      if (name !== null) return { ...cell, name };
    }
    const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
    if (nextT > 1) return null;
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
  return null;
}

function findMineTargetOccluder(
  bot: MinecraftActionBotView,
  eye: { readonly x: number; readonly y: number; readonly z: number },
  position: MinecraftBlockPosition
): RayOccluder | null {
  const candidates: Array<{ readonly x: number; readonly y: number; readonly z: number }> = [
    { x: position.x + 0.5, y: position.y + 0.5, z: position.z + 0.5 },
  ];
  for (const [faceName, vec] of Object.entries(FACE_VECTORS) as Array<
    [MinecraftBlockFace, { readonly x: number; readonly y: number; readonly z: number }]
  >) {
    const faceCenterX = position.x + 0.5 + 0.5 * vec.x;
    const faceCenterY = position.y + 0.5 + 0.5 * vec.y;
    const faceCenterZ = position.z + 0.5 + 0.5 * vec.z;
    const signedDistance =
      (eye.x - faceCenterX) * vec.x +
      (eye.y - faceCenterY) * vec.y +
      (eye.z - faceCenterZ) * vec.z;
    // Always include the face center; also include the 4 inset face corners on
    // faces oriented toward the eye so a grazing leaf/corner does not falsely
    // reject an otherwise clickable block face.
    const uvSamples =
      signedDistance > 1e-4 ? FACE_SAMPLE_UV : ([FACE_SAMPLE_UV[0]!] as const);
    for (const [u, w] of uvSamples) {
      candidates.push(
        faceName === "east" || faceName === "west"
          ? { x: position.x + (vec.x > 0 ? 0.98 : 0.02), y: position.y + u, z: position.z + w }
          : faceName === "up" || faceName === "down"
            ? { x: position.x + u, y: position.y + (vec.y > 0 ? 0.98 : 0.02), z: position.z + w }
            : { x: position.x + u, y: position.y + w, z: position.z + (vec.z > 0 ? 0.98 : 0.02) }
      );
    }
  }
  let firstOccluder: RayOccluder | null = null;
  const solidNameAt = (cell: MinecraftBlockPosition) => solidBlockNameAt(bot, cell);
  for (const point of candidates) {
    const hit = findRayOccluder(solidNameAt, eye, point, position);
    if (hit === null) return null;
    if (firstOccluder === null) firstOccluder = hit;
  }
  return firstOccluder;
}

type PlaceFaceVisibility =
  | { readonly visible: true }
  | { readonly visible: false; readonly reason: "face_away" }
  | { readonly visible: false; readonly reason: "occluded"; readonly occluder: RayOccluder };

const FACE_SAMPLE_UV: readonly (readonly [number, number])[] = Object.freeze([
  [0.5, 0.5],
  [0.15, 0.15],
  [0.15, 0.85],
  [0.85, 0.15],
  [0.85, 0.85],
]);

/**
 * Checks whether a real Minecraft player can physically see and right-click
 * `face` of `support` from `eye`:
 *   1. The eye must lie strictly on the front (+normal) side of the face plane
 *      (preventing ghost-placing on the hidden underside or far side of a block).
 *   2. At least one unobstructed line-of-sight ray must reach the face inside
 *      the adjacent replaceable `target` cell without passing through a solid
 *      occluder.
 */
export function checkPlaceFaceVisibility(
  solidNameAt: (cell: MinecraftBlockPosition) => string | null,
  eye: { readonly x: number; readonly y: number; readonly z: number },
  support: MinecraftBlockPosition,
  face: MinecraftBlockFace,
  target: MinecraftBlockPosition
): PlaceFaceVisibility {
  const vec = FACE_VECTORS[face];
  const faceCenterX = support.x + 0.5 + 0.5 * vec.x;
  const faceCenterY = support.y + 0.5 + 0.5 * vec.y;
  const faceCenterZ = support.z + 0.5 + 0.5 * vec.z;
  const signedDistance =
    (eye.x - faceCenterX) * vec.x +
    (eye.y - faceCenterY) * vec.y +
    (eye.z - faceCenterZ) * vec.z;
  if (signedDistance <= 1e-4) {
    return { visible: false, reason: "face_away" };
  }
  const eps = 0.01;
  let firstOccluder: RayOccluder | null = null;
  for (const [u, w] of FACE_SAMPLE_UV) {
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
    const hit = findRayOccluder(solidNameAt, eye, point, target);
    if (hit === null) {
      return { visible: true };
    }
    if (firstOccluder === null) {
      firstOccluder = hit;
    }
  }
  return firstOccluder === null
    ? { visible: true }
    : { visible: false, reason: "occluded", occluder: firstOccluder };
}

type DropProximity = (drop: MinecraftActionVec3, anchor: MinecraftActionVec3) => boolean;

export function readNearbyDropEntities(
  bot: MinecraftActionBotView,
  center: MinecraftActionVec3,
  within: DropProximity = (drop, anchor) => distance(drop, anchor) <= 3
) {
  const entities = isRecord(bot.entities) ? Object.values(bot.entities) : [];
  return entities.flatMap((entity) => {
    if (!isRecord(entity) || typeof entity.id !== "number" || !Number.isInteger(entity.id)) return [];
    const position = vec3Of(entity.position);
    if (position === null || !within(position, center)) return [];

    let stack: { name: string; count: number } | null = null;
    if (typeof entity.getDroppedItem === "function") {
      try {
        const dropped: unknown = entity.getDroppedItem();
        if (isRecord(dropped) && typeof dropped.name === "string" && dropped.name.length > 0) {
          const count = finiteNumber(dropped.count);
          if (count !== null && count > 0) stack = { name: dropped.name, count };
        }
      } catch {
        // The entity can arrive before its item metadata in Mineflayer.
      }
    }
    return stack !== null || entity.name === "item" || entity.type === "item"
      ? [{ entityId: entity.id, position, stack }]
      : [];
  });
}

export async function executeMineCell(
  execution: MinecraftActionExecution,
  request: MinecraftMineCellActionRequest
): Promise<MinecraftActionOutcome> {
  const position = requirePosition(request.position, "position");
  if (
    request.expectedBlock !== undefined &&
    (typeof request.expectedBlock !== "string" || request.expectedBlock.length === 0)
  ) {
    reject("invalid_input", "expectedBlock must be a non-empty block name");
  }
  if (
    request.expectedStateId !== undefined &&
    (!Number.isInteger(request.expectedStateId) || request.expectedStateId < 0)
  ) {
    reject("invalid_input", "expectedStateId must be a non-negative integer");
  }
  if (request.tool !== undefined) {
    if (typeof request.tool.item !== "string" || request.tool.item.length === 0) {
      reject("invalid_input", "tool.item must be a non-empty item name");
    }
    validateInventorySlot(request.tool.inventorySlot);
  }
  assertTimeoutBound(request.timeoutMs, 30_000, "timeoutMs");
  const { bot } = execution;
  if (typeof bot.dig !== "function") {
    reject("unsupported", "the transport does not support digging");
  }

  const before = readBlock(bot, position);
  if (before.status === "not_loaded") reject("target_not_loaded", `block (${cellKey(position)}) is not loaded`);
  if (before.status === "unknown") reject("target_unreadable", before.diagnostic);
  const beforeName = blockNameOf(before.block);
  if (beforeName === null) reject("target_unreadable", "the target block name is unknown");
  if (AIR_BLOCKS.has(beforeName) || beforeName === "water" || beforeName === "lava") {
    reject("target_not_mineable", `block (${cellKey(position)}) is ${beforeName}`);
  }
  if (request.expectedBlock !== undefined && beforeName !== request.expectedBlock) {
    reject(
      "target_mismatch",
      `block (${cellKey(position)}) is ${beforeName}, expected ${request.expectedBlock}`
    );
  }
  if (request.expectedStateId !== undefined && blockStateIdOf(before.block) !== request.expectedStateId) {
    reject(
      "target_mismatch",
      `block (${cellKey(position)}) state ${String(blockStateIdOf(before.block))} does not match ${request.expectedStateId}`
    );
  }
  if (!blockIsDiggable(before.block)) {
    reject("unbreakable", `block (${cellKey(position)}) is not diggable`);
  }
  if (beforeName === "obsidian" || beforeName === "crying_obsidian") {
    const effectiveTool =
      request.tool?.item ??
      (isRecord(bot.heldItem) && typeof bot.heldItem.name === "string"
        ? bot.heldItem.name
        : null);
    const remainingTimeoutMs = Math.max(1, execution.deadline - execution.now());
    if (
      effectiveTool !== "diamond_pickaxe" &&
      effectiveTool !== "netherite_pickaxe" &&
      remainingTimeoutMs < 50_000
    ) {
      reject(
        "dig_exceeds_timeout",
        `breaking ${beforeName} at (${cellKey(position)}) with ${effectiveTool ?? "empty hand"} takes >=50000ms, exceeding the ${remainingTimeoutMs}ms mine_cell timeout bound (diamond_pickaxe or netherite_pickaxe breaks it in <10s and harvests the block)`
      );
    }
  }
  const eye = selfEyePosition(bot);
  if (eye !== null && Math.hypot(
    Math.max(position.x - eye.x, 0, eye.x - position.x - 1),
    Math.max(position.y - eye.y, 0, eye.y - position.y - 1),
    Math.max(position.z - eye.z, 0, eye.z - position.z - 1)
  ) > MINE_REACH) {
    reject("out_of_reach", `block (${cellKey(position)}) is beyond ${MINE_REACH} blocks`);
  }
  if (typeof bot.canDigBlock === "function") {
    let reachable: boolean;
    try {
      reachable = bot.canDigBlock(before.block);
    } catch (error) {
      reject("reach_unverified", `cannot verify dig reach: ${String(error)}`);
    }
    if (!reachable) {
      // Mineflayer 4.x uses a 5.1-block center test from feet + 1.65.
      // That sphere excludes some corners within the verified 4.5-block reach.
      const feet = selfPosition(bot);
      if (eye === null || feet === null ||
          distance({ ...feet, y: feet.y + 1.65 }, blockCenter(position)) <= 5.1) {
        reject("out_of_reach", `block (${cellKey(position)}) is out of reach`);
      }
    }
  }
  const occluder = eye === null ? null : findMineTargetOccluder(bot, eye, position);
  if (occluder !== null) {
    reject(
      "target_occluded",
      `block (${cellKey(position)}) is occluded by ${occluder.name} at (${occluder.x},${occluder.y},${occluder.z}) in the line of sight`
    );
  }

  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "block.identity",
      target: cellKey(position),
      expected: { not: beforeName },
    }),
  ]);
  const observedBefore = Object.freeze({
    kind: "block.identity",
    target: cellKey(position),
    observed: blockReadback(before.block),
    source: "readback" as const,
    observedAt: execution.now(),
  });
  const beforeFeet = selfPosition(bot);
  const beforeEntity = isRecord(bot.entity) ? bot.entity : null;
  const beforeOnGround = beforeEntity?.onGround === true;
  const miningUnderfootSupport =
    beforeFeet !== null &&
    beforeOnGround &&
    position.x === Math.floor(beforeFeet.x) &&
    position.z === Math.floor(beforeFeet.z) &&
    position.y === Math.floor(beforeFeet.y) - 1;

  execution.markStarted();
  execution.checkContext();
  let interrupted: string | null = null;
  let sdkError: unknown = null;
  let toolEquipInvoked = false;
  let digInvoked = false;

  if (request.tool !== undefined) {
    const prepared = await prepareHeldItem(
      execution,
      request.tool.item === "empty" ? null : request.tool.item,
      request.tool.inventorySlot,
      "tool_equip_unconfirmed"
    );
    if (prepared.kind === "outcome") {
      return Object.freeze({
        ...prepared.outcome,
        expectedEffects: Object.freeze([
          ...expectedEffects,
          ...prepared.outcome.expectedEffects,
        ]),
        observedEffects: Object.freeze([
          observedBefore,
          ...prepared.outcome.observedEffects,
        ]),
      });
    }
    toolEquipInvoked = prepared.preparedWrite;
  }

  const confirmedTarget = readBlock(bot, position);
  if (
    confirmedTarget.status !== "observed" ||
    blockNameOf(confirmedTarget.block) !== beforeName
  ) {
    const readbackKnown = confirmedTarget.status === "observed";
    return Object.freeze({
      status: "failed",
      sdkOutcome: toolEquipInvoked ? "returned" : "not_invoked",
      observedOutcome: readbackKnown ? "not_observed" : "unknown",
      stopReason: readbackKnown ? "stale_target" : "target_unreadable",
      expectedEffects,
      observedEffects: Object.freeze([
        observedBefore,
        ...(readbackKnown
          ? [
              Object.freeze({
                kind: "block.identity",
                target: cellKey(position),
                observed: blockReadback(confirmedTarget.block),
                source: "readback" as const,
                observedAt: execution.now(),
              }),
            ]
          : []),
      ]),
      effectsKnown: readbackKnown,
      attribution: readbackKnown ? "not_observed" : "unknown",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:target_before_dig`]),
      summary: `mine_cell did not dig: the target changed after the precheck`,
    });
  }

  const center = blockCenter(position);
  const preDigItemEntityIds: ReadonlySet<number> = new Set(
    readNearbyDropEntities(bot, center).map(({ entityId }) => entityId)
  );
  const heldUsed = handReadback(bot);
  const heldObservedAt = execution.now();
  const heldUsedName = heldUsed.known ? heldUsed.item?.name ?? "empty" : null;
  const preItem = heldUsed.known ? heldUsed.item : null;
  const preUsed = finiteNumber(preItem?.durabilityUsed);
  const preMax = finiteNumber(preItem?.maxDurability);
  const preSlot = itemSlotOf(preItem);
  let digStartedAt = 0;
  let digFinishedAt: number | null = null;
  try {
    execution.checkContext();
    // `bot.dig(block, true)` handles smooth head aim to the target face;
    // avoid issuing a competing `bot.look` call immediately beforehand.
    await raceWithSignal(
      () => execution.runSdk(async () => {
        digStartedAt = execution.now();
        digInvoked = true;
        try {
          await bot.dig?.(confirmedTarget.block, true);
        } finally {
          digFinishedAt = execution.now();
        }
      }),
      execution.signal
    );
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = interruptionCause(execution);
      try {
        // Cancellation cleanup is bound to the original action and may only
        // write the dig-stop packet.
        execution.runCleanup(["block_dig"], () => bot.stopDigging?.());
      } catch {
        // Best-effort cancellation; the receipt records the uncertain state.
      }
    } else {
      sdkError = error;
    }
  }

  let after = readBlock(bot, position);
  if (interrupted === null && sdkError === null) {
    try {
      const immediatelyRemoved =
        after.status === "observed" &&
        blockNameOf(after.block) !== beforeName;
      await waitForCondition(
        execution,
        () => {
          after = readBlock(bot, position);
          return (
            after.status === "observed" &&
            blockNameOf(after.block) !== beforeName
          );
        },
        700
      );
      // Mineflayer's `finishDigging()` optimistically sets the client block to
      // air synchronously when sending `block_dig(status=2)`. On a live server
      // connection, allow one server tick (~60ms) so any server block_change
      // correction arrives and the cell is genuinely broken before returning.
      if (
        immediatelyRemoved &&
        isRecord((bot as { readonly _client?: unknown })._client)
      ) {
        await execution.sleep(60);
        after = readBlock(bot, position);
      }
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
    }
  }

  const afterName = after.status === "observed" ? blockNameOf(after.block) : null;
  const changed = after.status === "observed" && afterName !== null && afterName !== beforeName;
  // The requested postcondition of digging the exact cell is that the cell no
  // longer holds the original block. A non-air replacement (for example stone
  // placed by another actor) is a world change we preserve, but it is not
  // evidence that this dig achieved its target.
  const removed = afterName !== null && REMOVED_BY_DIG.has(afterName);

  // When mining the single support block directly beneath a grounded body,
  // allow a short, strictly bounded settle window so a 1-block drop lands
  // before follow-up actions (such as overhead placement) read the body pose.
  const UNDERFOOT_LANDING_SETTLE_MAX_MS = 400;
  const UNDERFOOT_LANDING_NO_FALL_MS = 120;
  if (
    removed &&
    interrupted === null &&
    sdkError === null &&
    miningUnderfootSupport &&
    beforeFeet !== null
  ) {
    const settleStart = execution.now();
    const settleLimit = Math.min(
      UNDERFOOT_LANDING_SETTLE_MAX_MS,
      Math.max(0, execution.deadline - settleStart)
    );
    const settleUntil = settleStart + settleLimit;
    try {
      while (execution.now() < settleUntil) {
        execution.checkContext();
        ensureNotAborted(execution);
        const currentFeet = selfPosition(bot);
        if (currentFeet === null) break;
        const currentOnGround = isRecord(bot.entity) && bot.entity.onGround === true;
        if (currentOnGround && currentFeet.y <= beforeFeet.y - 0.5) break;
        if (
          execution.now() - settleStart >= UNDERFOOT_LANDING_NO_FALL_MS &&
          currentOnGround &&
          Math.abs(currentFeet.y - beforeFeet.y) < 0.05
        ) {
          break;
        }
        const remaining = settleUntil - execution.now();
        if (remaining <= 0) break;
        await execution.sleep(Math.min(25, remaining));
      }
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
    }
  }
  const postSettleFeet = miningUnderfootSupport && removed ? selfPosition(bot) : null;
  const postSettleEntity = isRecord(bot.entity) ? bot.entity : null;
  const postSettleOnGround =
    typeof postSettleEntity?.onGround === "boolean" ? postSettleEntity.onGround : null;
  const settleEffect =
    miningUnderfootSupport && removed && postSettleFeet !== null
      ? readbackEffect(
          execution,
          "self.position",
          "self",
          Object.freeze({
            position: Object.freeze({
              x: Math.round(postSettleFeet.x * 100) / 100,
              y: Math.round(postSettleFeet.y * 100) / 100,
              z: Math.round(postSettleFeet.z * 100) / 100,
            }),
            onGround: postSettleOnGround,
            settled: postSettleOnGround === true,
          })
        )
      : null;
  const airborneNote =
    miningUnderfootSupport && removed && postSettleFeet !== null && postSettleOnGround === false
      ? ` (underfoot support removed; body still airborne at y=${postSettleFeet.y.toFixed(2)}, onGround=false)`
      : "";

  const observedAfter =
    after.status === "observed"
      ? Object.freeze({
          kind: "block.identity",
          target: cellKey(position),
          observed: blockReadback(after.block),
          source: "readback" as const,
          observedAt: execution.now(),
        })
      : null;
  const observedEffects = Object.freeze([
    observedBefore,
    ...(observedAfter ? [observedAfter] : []),
  ]);
  const readbackKnown = after.status === "observed";
  const sdkOutcome = digInvoked
    ? sdkError !== null
      ? "threw"
      : interrupted === null
        ? "returned"
        : "unknown"
    : "not_invoked";

  if (!readbackKnown) {
    return Object.freeze({
      status: "unknown",
      sdkOutcome,
      observedOutcome: "unknown",
      stopReason: interrupted ?? (after.status === "not_loaded" ? "target_not_loaded" : "target_unreadable"),
      expectedEffects,
      observedEffects,
      effectsKnown: false,
      attribution: "unknown",
      evidenceRefs: Object.freeze([
        `readback:${execution.actionId}:target_before`,
        `readback:${execution.actionId}:target_after`,
      ]),
      summary: `mine_cell could not read back (${cellKey(position)}) after digging${interrupted ? `; ${interrupted}` : ""}`,
    });
  }

  const status = removed
    ? "completed"
    : changed
      ? "unknown"
      : interrupted !== null
        ? "cancelled"
        : sdkError !== null
          ? "failed"
          : "unknown";
  const stopReason = removed
    ? null
    : changed
      ? "target_postcondition_unmet"
      : interrupted ?? (sdkError === null ? "target_unchanged" : "sdk_error");
  let measuredDurabilitySpent: number | null = null;
  let effectiveWear = 0;
  if (removed && digInvoked && heldUsedName !== null && heldUsedName !== "empty") {
    const ruleWear = vanillaBlockMineDurabilityCost(heldUsedName, beforeName);
    if (preItem !== null && preUsed !== null) {
      const postHand = handReadback(bot);
      let postItem: MinecraftActionBotItem | null | undefined;
      if (postHand.known &&
          (preSlot === null || (postHand.item !== null && itemSlotOf(postHand.item) === preSlot))) {
        postItem = postHand.item;
      } else if (preSlot !== null) {
        postItem = findItemAtSlot(bot, preSlot) ?? undefined;
        const slots = isRecord(bot.inventory) ? bot.inventory.slots : undefined;
        if (postItem === undefined && (Array.isArray(slots)
          ? slots[preSlot] === null
          : postHand.known && postHand.item === null)) {
          postItem = null;
        }
      }
      const postUsed = postItem?.name === heldUsedName ? finiteNumber(postItem.durabilityUsed) : null;
      if (postUsed !== null && postUsed > preUsed) {
        measuredDurabilitySpent = postUsed - preUsed;
      } else if (postItem === null && ruleWear > 0 && preMax !== null &&
          preMax - preUsed > 0 && preMax - preUsed <= ruleWear) {
        measuredDurabilitySpent = preMax - preUsed;
      }
    }
    effectiveWear = measuredDurabilitySpent ?? ruleWear;
  }

  const toolLabel = heldUsedName === "empty" ? "empty hand" : heldUsedName;
  let frontHeadNote = "";
  let trailingNoDropNote = "";
  let canHarvest: boolean | undefined;
  const observedHarvestTools: Array<{ readonly name: string; readonly slot: number | null }> = [];
  if (removed && heldUsed.known && isRecord(before.block) && typeof before.block.canHarvest === "function") {
    const heldItem = heldUsed.item;
    const heldType = heldItem !== null ? finiteNumber(heldItem.type) : null;
    try {
      // Real prismarine-block `Block.prototype.canHarvest(type)` returns
      // `true`, `null` (empty hand), or `undefined` (type not in
      // `harvestTools`) — never strict boolean `false`. Normalize to a
      // boolean so falsy non-`false` returns are reported as not harvestable.
      const canHarvestFn = before.block.canHarvest as (
        this: unknown,
        t: number | null
      ) => unknown;
      canHarvest = Boolean(canHarvestFn.call(before.block, heldType));
      if (canHarvest === false) {
        frontHeadNote = ` (broke with ${toolLabel}; no item drop${effectiveWear > 0 ? `, -${effectiveWear} dur` : ""})`;
        const items = inventoryItems(bot);
        if (items !== null) {
          const seenKeys = new Set<string>();
          const sorted = [...items].sort((left, right) => {
            const ls = finiteNumber(left.slot);
            const rs = finiteNumber(right.slot);
            const lHotbar = ls !== null && ls >= 36 && ls <= 44 ? 0 : 1;
            const rHotbar = rs !== null && rs >= 36 && rs <= 44 ? 0 : 1;
            if (lHotbar !== rHotbar) return lHotbar - rHotbar;
            return (ls ?? 999) - (rs ?? 999);
          });
          for (const candidate of sorted) {
            const candidateType = finiteNumber(candidate.type);
            if (candidateType === null || typeof candidate.name !== "string" || candidate.name.length === 0) {
              continue;
            }
            let usable = false;
            try {
              usable = Boolean(canHarvestFn.call(before.block, candidateType));
            } catch {
              usable = false;
            }
            if (!usable) continue;
            const slot = finiteNumber(candidate.slot);
            const key = `${candidate.name}:${slot ?? "?"}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            observedHarvestTools.push({ name: candidate.name, slot });
            if (observedHarvestTools.length >= 3) break;
          }
        }
        const toolHint =
          observedHarvestTools.length > 0
            ? `; harvest-capable tool(s) observed in inventory: ${observedHarvestTools
                .map((entry) =>
                  entry.slot === null ? entry.name : `${entry.name} slot ${entry.slot}`
                )
                .join(", ")} — pass tool: { item, inventorySlot } to block.mine or call item.equip first`
            : "";
        trailingNoDropNote = ` — requires proper pickaxe/tool tier to harvest${toolHint}`;
      }
    } catch {
      // Ignore if transport block does not implement canHarvest cleanly.
    }
  }

  const digDurationMs = digFinishedAt === null ? null : Math.max(0, digFinishedAt - digStartedAt);
  let toolMismatchNote = "";
  let toolMismatchEvidence = {};
  if (removed && digInvoked && canHarvest !== false && heldUsedName !== null) {
    const required = toolRequirementFor(beforeName);
    const wearClause = effectiveWear > 0
      ? `, ${measuredDurabilitySpent !== null ? "spent" : "costs"} ${effectiveWear} durability without speed benefit`
      : "";
    if (required !== null &&
        (required.toolClass === "axe" || required.toolClass === "shovel" ||
         required.toolClass === "hoe" || required.toolClass === "pickaxe") &&
        !heldMatchesToolClass(heldUsedName, required.toolClass)) {
      const observedTools = observeInventoryToolsForRequirement(bot, required);
      const toolClass = required.toolClass;
      if (effectiveWear > 0 || (required.minimumTier === "none" && (toolClass === "axe" || observedTools.length > 0))) {
        const inventoryClause = observedTools.length > 0
          ? `${toolClass} in inventory: ${observedTools.map(({ name, slot }) => slot === null ? name : `${name} slot ${slot}`).join(", ")} — pass tool: { item, inventorySlot } or call item.equip`
          : `no ${toolClass} observed in inventory${effectiveWear > 0 ? ' — pass tool: { item: "empty" } to avoid tool wear' : ""}`;
        toolMismatchNote = ` (mined with ${effectiveWear > 0 ? `non-matching ${toolLabel}` : toolLabel} at bare-hand speed${wearClause}; effective tool class: ${toolClass}; ${inventoryClause})`;
        toolMismatchEvidence = {
          effectiveToolClass: toolClass,
          toolClassMatched: false,
          ...(observedTools.length > 0
            ? { observedEffectiveTools: Object.freeze(observedTools.map((entry) => Object.freeze(entry))) }
            : {}),
        };
      }
    } else if (required === null && beforeName !== "cobweb" && beforeName !== "bamboo" &&
        (heldUsedName.endsWith("_sword") || heldUsedName === "trident") && effectiveWear > 0) {
      toolMismatchNote = ` (mined with non-matching ${toolLabel} at bare-hand speed${wearClause} — pass tool: { item: "empty" } to avoid tool wear)`;
      toolMismatchEvidence = { toolClassMatched: false };
    }
    if (toolMismatchNote !== "" && effectiveWear > 0) {
      frontHeadNote = ` (non-matching ${toolLabel}, -${effectiveWear} dur)`;
    } else if (heldUsedName !== "empty") {
      frontHeadNote = ` with ${heldUsedName}`;
    }
  }
  let overTierNote = "";
  if (
    removed &&
    digInvoked &&
    canHarvest !== false &&
    heldUsedName !== null &&
    effectiveWear > 0 &&
    toolMismatchNote === ""
  ) {
    const overkill = highTierPickaxeOverkillForBlock(heldUsedName, beforeName);
    if (overkill !== null) {
      const postRead = handReadback(bot);
      const postHeld = postRead.known ? postRead.item : null;
      const postUsed = postHeld?.name === heldUsedName ? finiteNumber(postHeld.durabilityUsed) : null;
      const postMax = postHeld?.name === heldUsedName ? finiteNumber(postHeld.maxDurability) : null;
      const remainingDurability =
        postUsed !== null && postMax !== null && postMax > 0
          ? Math.max(0, postMax - postUsed)
          : null;
      const candidates = (inventoryItems(bot) ?? []).flatMap((item) => {
        if (typeof item.name !== "string") return [];
        const used = finiteNumber(item.durabilityUsed);
        const max = finiteNumber(item.maxDurability);
        return [{
          name: item.name,
          slot: itemSlotOf(item),
          durabilityRemaining: used !== null && max !== null && max > 0 ? Math.max(0, max - used) : null,
          maxDurability: max,
        }];
      });
      const fact = formatOverTierPickaxeWearFact({
        toolName: heldUsedName,
        heldTier: overkill.heldTier,
        minimumTier: overkill.minimumTier,
        wearCount: effectiveWear,
        blockScope: beforeName,
        remainingDurability,
        maxDurability: postMax,
        lowerTierPickaxes: formatLowerTierPickaxes(candidates, overkill.heldTier, overkill.minimumTier),
      });
      if (fact !== null) {
        overTierNote = ` (${fact})`;
      }
    }
  }

  const harvestEffect = removed && digInvoked ? Object.freeze({
    kind: "block.harvest",
    target: cellKey(position),
    observed: Object.freeze({
      heldItem: heldUsedName,
      ...(canHarvest === undefined ? {} : { canHarvest }),
      ...(observedHarvestTools.length === 0
        ? {}
        : { observedHarvestTools: Object.freeze(observedHarvestTools.map((entry) => Object.freeze(entry))) }),
      ...toolMismatchEvidence,
      ...(canHarvest === false || toolMismatchNote !== "" ? {
        ...(effectiveWear > 0 ? { nonMatchingToolWear: effectiveWear } : {}),
        ...(measuredDurabilitySpent !== null ? { durabilitySpent: measuredDurabilitySpent } : {}),
      } : {}),
      ...(toolMismatchNote !== "" && digDurationMs !== null ? { digDurationMs } : {}),
    }),
    source: "readback" as const,
    observedAt: heldObservedAt,
  }) : null;
  let dropEffect: MinecraftActionOutcome["observedEffects"][number] | null = null;
  let dropNote = "";
  const feetPos = removed && canHarvest !== false ? selfPosition(bot) : null;
  if (feetPos !== null) {
    const nearby = readNearbyDropEntities(bot, center).map((drop) => ({
      ...drop,
      distance: distance(feetPos, drop.position),
    }));
    const spawned = nearby.filter(({ entityId }) => !preDigItemEntityIds.has(entityId));
    const candidates = spawned.length > 0 ? spawned : nearby.filter((drop) =>
      distance(drop.position, center) <= 1.75 && drop.distance >= 1.5
    );
    const round2 = (value: number) => Math.round(value * 100) / 100;
    const drops = candidates.sort((left, right) => left.distance - right.distance)
      .slice(0, 3)
      .map(({ entityId, stack, position, distance }) => Object.freeze({
        entityId,
        item: stack?.name ?? null,
        count: stack?.count ?? null,
        position: Object.freeze({ x: round2(position.x), y: round2(position.y), z: round2(position.z) }),
        distance: round2(distance),
      }));
    const nearest = drops[0];
    if (nearest !== undefined) {
      dropEffect = readbackEffect(execution, "block.nearby_drops", cellKey(position),
        Object.freeze({ drops: Object.freeze(drops) }));
      const label = nearest.item === null ? "item" : `${nearest.item} x${nearest.count}`;
      const { x, y, z } = nearest.position;
      dropNote = ` (nearby drop observed: ${label} entityId=${nearest.entityId} at (${x},${y},${z}), ${nearest.distance}m away; block.mine does not move to collect drops)`;
    } else {
      const mineDistance = distance(feetPos, center);
      if (mineDistance >= 2.25 && beforeName !== "fire" && beforeName !== "soul_fire" && beforeName !== "bubble_column") {
        dropNote = ` (mined from ${Math.round(mineDistance * 10) / 10}m away; no new item drops observed near the block; block.mine only removes the block and does not move to collect drops)`;
      }
    }
  }
  let exposedFluidNote = "";
  if (removed) {
    const exposedFluids: Array<{ readonly fluid: string; readonly pos: MinecraftBlockPosition }> = [];
    for (const vec of Object.values(FACE_VECTORS)) {
      const neighborPos = {
        x: position.x + vec.x,
        y: position.y + vec.y,
        z: position.z + vec.z,
      };
      const neighborRead = readBlock(bot, neighborPos);
      if (neighborRead.status !== "observed") continue;
      const neighborName = blockNameOf(neighborRead.block);
      if (
        neighborName === "water" ||
        neighborName === "lava" ||
        neighborName === "bubble_column"
      ) {
        exposedFluids.push({ fluid: neighborName, pos: neighborPos });
      }
    }
    if (exposedFluids.length > 0) {
      exposedFluids.sort((left, right) => {
        if (left.fluid === "lava" && right.fluid !== "lava") return -1;
        if (right.fluid === "lava" && left.fluid !== "lava") return 1;
        return 0;
      });
      const shown = exposedFluids
        .slice(0, 2)
        .map((entry) => `${entry.fluid} at (${cellKey(entry.pos)})`)
        .join(", ");
      const primary = exposedFluids[0]!;
      const sealHint = formatFluidSealHint(
        position,
        primary.pos,
        primary.fluid,
        selfPosition(bot),
        selfEyePosition(bot),
        (pos) => {
          const read = readBlock(bot, pos);
          if (read.status !== "observed") return "not_loaded";
          return isSolid(read.block) ? "solid" : "non_solid";
        }
      );
      exposedFluidNote = ` (exposed adjacent ${shown} — ${sealHint})`;
    }
  }
  const finalObservedEffects = Object.freeze([
    ...observedEffects,
    ...(harvestEffect === null ? [] : [harvestEffect]),
    ...(dropEffect === null ? [] : [dropEffect]),
    ...(settleEffect === null ? [] : [settleEffect]),
  ]);
  const shearsNote = removed && digInvoked && canHarvest !== false && heldUsedName === "shears"
    ? shearsHarvestNote(beforeName)
    : null;
  const attemptedWithNote = !removed && !changed && digInvoked && heldUsedName !== null
    ? ` (attempted with ${heldUsedName === "empty" ? "empty hand" : heldUsedName})`
    : "";
  return Object.freeze({
    status,
    sdkOutcome,
    observedOutcome: removed ? "confirmed" : "not_observed",
    stopReason,
    expectedEffects,
    observedEffects: finalObservedEffects,
    effectsKnown: true,
    attribution: removed
      ? "exact_target_effect"
      : changed
        ? "observed_but_unattributed"
        : "not_observed",
    diagnostics: removed || changed ? afterEffectNote(interrupted, sdkError) : undefined,
    evidenceRefs: Object.freeze([
      `readback:${execution.actionId}:target_before`,
      `readback:${execution.actionId}:target_after`,
    ]),
    summary: removed
      ? `mine_cell removed ${beforeName}${frontHeadNote} at ${cellKey(position)} (now ${afterName ?? "unknown"})${trailingNoDropNote}${exposedFluidNote}${dropNote}${toolMismatchNote}${overTierNote}${airborneNote}${shearsNote === null ? "" : ` (mined with shears: ${shearsNote})`}`
      : changed
        ? `mine_cell changed ${cellKey(position)} from ${beforeName} to ${afterName ?? "unknown"}, which is not the requested removal`
        : `mine_cell did not change ${cellKey(position)} (still ${afterName ?? "unknown"})${stopReason ? `; stop=${stopReason}` : ""}${attemptedWithNote}`,
  });
}

export function isInteractivePlaceSupport(name: string | null): boolean {
  return name !== null && (
    INTERACTIVE_PLACE_SUPPORTS.has(name) ||
    INTERACTIVE_PLACE_SUPPORT_SUFFIXES.some((suffix) => name.endsWith(suffix))
  );
}

const FACE_INVARIANT_PLACE_ITEMS = new Set([
  "dirt", "coarse_dirt", "rooted_dirt", "grass_block", "mud", "clay", "gravel", "sand", "red_sand",
  "cobblestone", "mossy_cobblestone", "stone", "smooth_stone", "granite", "polished_granite",
  "diorite", "polished_diorite", "andesite", "polished_andesite", "cobbled_deepslate", "polished_deepslate",
  "deepslate_bricks", "deepslate_tiles", "tuff", "calcite", "bricks", "mud_bricks", "stone_bricks",
  "mossy_stone_bricks", "cracked_stone_bricks", "chiseled_stone_bricks", "sandstone", "smooth_sandstone",
  "red_sandstone", "smooth_red_sandstone", "prismarine", "prismarine_bricks", "dark_prismarine",
  "netherrack", "nether_bricks", "red_nether_bricks", "blackstone", "polished_blackstone",
  "polished_blackstone_bricks", "end_stone", "end_stone_bricks", "obsidian", "crying_obsidian",
  "glowstone", "sea_lantern", "shroomlight", "glass", "tinted_glass", "iron_bars", "bookshelf",
  "crafting_table", "glass_pane",
]);
const FACE_INVARIANT_PLACE_SUFFIXES = [
  "_planks", "_wool", "_concrete", "_concrete_powder", "_stained_glass", "_stained_glass_pane", "_fence",
];
const FULL_COPPER_BLOCK = /^(?:waxed_)?(?:copper_block|cut_copper|(?:exposed|weathered|oxidized)_(?:cut_)?copper)$/;
export const PLACE_SUPPORT_FACE_ORDER = ["up", "north", "south", "east", "west", "down"] as const;

export function isFaceInvariantPlaceItem(item: string): boolean {
  const name = item.replace(/^minecraft:/, "");
  return !name.includes(":") && (
    FACE_INVARIANT_PLACE_ITEMS.has(name) ||
    FACE_INVARIANT_PLACE_SUFFIXES.some((suffix) => name.endsWith(suffix)) ||
    (name.endsWith("_terracotta") && !name.endsWith("_glazed_terracotta")) ||
    FULL_COPPER_BLOCK.test(name)
  );
}

function matchesExpectedPlacedBlock(
  expected: string,
  actual: string | null,
  face: MinecraftBlockFace
): boolean {
  if (actual === null) return false;
  if (actual === expected) return true;
  if (face === "up" || face === "down") return false;
  if (expected === "torch") return actual === "wall_torch";
  if (expected === "soul_torch") return actual === "soul_wall_torch";
  if (expected === "redstone_torch") return actual === "redstone_wall_torch";
  if (expected.endsWith("_sign") && !expected.endsWith("_wall_sign") && !expected.endsWith("_hanging_sign")) {
    return actual === `${expected.slice(0, -5)}_wall_sign`;
  }
  if (expected.endsWith("_banner") && !expected.endsWith("_wall_banner")) {
    return actual === `${expected.slice(0, -7)}_wall_banner`;
  }
  if (expected.endsWith("_head") && !expected.endsWith("_wall_head")) {
    return actual === `${expected.slice(0, -5)}_wall_head`;
  }
  if (expected.endsWith("_skull") && !expected.endsWith("_wall_skull")) {
    return actual === `${expected.slice(0, -6)}_wall_skull`;
  }
  if (expected.endsWith("_fan") && !expected.endsWith("_wall_fan")) {
    return actual === `${expected.slice(0, -4)}_wall_fan`;
  }
  return false;
}

export async function executePlaceCell(
  execution: MinecraftActionExecution,
  request: MinecraftPlaceCellActionRequest
): Promise<MinecraftActionOutcome> {
  const position = requirePosition(request.position, "position");
  if (typeof request.item !== "string" || request.item.length === 0) {
    reject("invalid_input", "item must be a non-empty item name");
  }
  const pourFluid = FLUID_POUR_BUCKETS[request.item];
  if (pourFluid !== undefined) {
    reject(
      "not_placeable",
      `${request.item} places ${pourFluid} via item.use (not block.place); call item.use({ item: "${request.item}", target: { kind: "block", position: { x: ${position.x}, y: ${position.y}, z: ${position.z} } } }) from an unobstructed sightline`
    );
  }
  validateInventorySlot(request.inventorySlot);
  if (
    request.expectedPlacedBlock !== undefined &&
    (typeof request.expectedPlacedBlock !== "string" || request.expectedPlacedBlock.length === 0)
  ) {
    reject("invalid_input", "expectedPlacedBlock must be a non-empty block name");
  }
  if (request.sneak !== undefined && typeof request.sneak !== "boolean") {
    reject("invalid_input", "sneak must be a boolean when provided");
  }
  assertTimeoutBound(request.timeoutMs, 10_000, "timeoutMs");
  const { bot } = execution;
  const eye = selfEyePosition(bot);
  const solidNameAt = (cell: MinecraftBlockPosition) => solidBlockNameAt(bot, cell);
  const selfFeet = typeof bot.look === "function" &&
    typeof bot.setControlState === "function" && isRecord(bot.entity) && bot.entity.onGround === true
    ? selfPosition(bot) : null;
  const standingLedgeFloor = selfFeet !== null && position.y === Math.floor(selfFeet.y) - 1 &&
    Math.abs(position.x - Math.floor(selfFeet.x)) + Math.abs(position.z - Math.floor(selfFeet.z)) === 1
    ? { x: Math.floor(selfFeet.x), y: position.y, z: Math.floor(selfFeet.z) } : null;
  const ledgeFloor = request.sneak === true ? standingLedgeFloor : null;
  const ledgeClearance = 0.04;
  const ledgeVisibility = (
    point: Point3D,
    supportCell: MinecraftBlockPosition,
    faceName: MinecraftBlockFace
  ): PlaceFaceVisibility => {
    // A projected eye can be inside a wall. The normal raycast skips its origin cell.
    const origin = { x: Math.floor(point.x), y: Math.floor(point.y), z: Math.floor(point.z) };
    const name = solidNameAt(origin);
    if (name !== null) {
      return { visible: false, reason: "occluded", occluder: { ...origin, name } };
    }
    return checkPlaceFaceVisibility(solidNameAt, point, supportCell, faceName, position);
  };
  const canSneakLedgeBridge = (
    eyePoint: Point3D,
    supportCell: MinecraftBlockPosition,
    faceName: MinecraftBlockFace
  ): boolean => {
    if (
      request.sneak === true ||
      standingLedgeFloor === null ||
      cellKey(supportCell) !== cellKey(standingLedgeFloor)
    ) {
      return false;
    }
    const vec = FACE_VECTORS[faceName];
    if (vec.y !== 0) return false;
    const lipEye = {
      x: vec.x === 0 ? eyePoint.x : supportCell.x + 0.5 + (0.5 + ledgeClearance) * vec.x,
      y: eyePoint.y,
      z: vec.z === 0 ? eyePoint.z : supportCell.z + 0.5 + (0.5 + ledgeClearance) * vec.z,
    };
    return ledgeVisibility(lipEye, supportCell, faceName).visible;
  };
  const LEDGE_BRIDGE_HINT = "; pass sneak=true to ledge-bridge over your standing block edge";
  const describeFaceAwayGeometry = (
    eyePoint: Point3D,
    supportCell: MinecraftBlockPosition,
    faceName: MinecraftBlockFace
  ): string => {
    if (faceName === "up") {
      const plane = supportCell.y + 1;
      return `top face is at y=${plane.toFixed(2)} above eye y=${eyePoint.y.toFixed(2)} (requires eye y > ${plane.toFixed(2)}, e.g. standing higher, or placing against a visible adjacent side face)`;
    }
    if (faceName === "down") {
      const plane = supportCell.y;
      return `bottom face is at y=${plane.toFixed(2)} below eye y=${eyePoint.y.toFixed(2)} (requires eye y < ${plane.toFixed(2)})`;
    }
    if (faceName === "east") {
      const plane = supportCell.x + 1;
      return `east face is at x=${plane.toFixed(2)} vs eye x=${eyePoint.x.toFixed(2)} (requires eye x > ${plane.toFixed(2)})`;
    }
    if (faceName === "west") {
      const plane = supportCell.x;
      return `west face is at x=${plane.toFixed(2)} vs eye x=${eyePoint.x.toFixed(2)} (requires eye x < ${plane.toFixed(2)})`;
    }
    if (faceName === "south") {
      const plane = supportCell.z + 1;
      return `south face is at z=${plane.toFixed(2)} vs eye z=${eyePoint.z.toFixed(2)} (requires eye z > ${plane.toFixed(2)})`;
    }
    const plane = supportCell.z;
    return `north face is at z=${plane.toFixed(2)} vs eye z=${eyePoint.z.toFixed(2)} (requires eye z < ${plane.toFixed(2)})`;
  };
  const solidSupportsHint = (alreadyReportedFace?: MinecraftBlockFace): string => {
    const visibleValid: string[] = [];
    const hiddenValid: string[] = [];
    for (const [faceName, vec] of Object.entries(FACE_VECTORS) as Array<
      [MinecraftBlockFace, { x: number; y: number; z: number }]
    >) {
      const candidate = {
        x: position.x - vec.x,
        y: position.y - vec.y,
        z: position.z - vec.z,
      };
      const read = readBlock(bot, candidate);
      if (read.status === "observed" && isSolid(read.block)) {
        const supportName = blockNameOf(read.block);
        const sneakHint = isInteractivePlaceSupport(supportName)
          ? ` (${supportName}; requires sneak=true)`
          : "";
        const entry = `support=(${cellKey(candidate)}) face="${faceName}"${sneakHint}`;
        if (eye === null) {
          visibleValid.push(entry);
        } else {
          const vis = checkPlaceFaceVisibility(solidNameAt, eye, candidate, faceName, position);
          if (vis.visible) {
            visibleValid.push(entry);
          } else if (faceName === alreadyReportedFace) {
            continue;
          } else if (vis.reason === "face_away") {
            const bridgeNote = canSneakLedgeBridge(eye, candidate, faceName)
              ? LEDGE_BRIDGE_HINT
              : "";
            hiddenValid.push(
              `${entry} [${describeFaceAwayGeometry(eye, candidate, faceName)}${bridgeNote}]`
            );
          } else {
            hiddenValid.push(
              `${entry} [blocked by ${vis.occluder.name} at (${vis.occluder.x},${vis.occluder.y},${vis.occluder.z})]`
            );
          }
        }
      }
    }
    if (visibleValid.length > 0) {
      return `; visible clickable supports for (${cellKey(position)}): ${visibleValid.slice(0, 4).join(", ")}`;
    }
    if (hiddenValid.length > 0) {
      return `; adjacent solid faces exist around (${cellKey(position)}) but none are visible from your current eye position (${hiddenValid.slice(0, 2).join("; ")})`;
    }
    if (alreadyReportedFace !== undefined) {
      return `; no other visible supports around (${cellKey(position)})`;
    }
    return `; no adjacent solid support observed around (${cellKey(position)})`;
  };
  const findAdjacentSupport = (excludedFace?: MinecraftBlockFace) => {
    let resolved: { support: MinecraftBlockPosition; face: MinecraftBlockFace } | null = null;
    let foundHiddenSolid = false;
    for (const candidateFace of PLACE_SUPPORT_FACE_ORDER) {
      if (candidateFace === excludedFace) continue;
      const vec = FACE_VECTORS[candidateFace];
      const candidateSupport = {
        x: position.x - vec.x,
        y: position.y - vec.y,
        z: position.z - vec.z,
      };
      const read = readBlock(bot, candidateSupport);
      if (read.status !== "observed" || !isSolid(read.block)) continue;
      if (excludedFace !== undefined && request.sneak !== true && isInteractivePlaceSupport(blockNameOf(read.block))) continue;
      if (eye !== null) {
        const visibility = checkPlaceFaceVisibility(solidNameAt, eye, candidateSupport, candidateFace, position);
        if (!visibility.visible) {
          foundHiddenSolid = true;
          // Preserve ledge placement for implicit attachments. Alternatives must be clickable in place.
          if (excludedFace === undefined && visibility.reason === "face_away" && ledgeFloor !== null &&
              cellKey(candidateSupport) === cellKey(ledgeFloor)) {
            resolved = { support: candidateSupport, face: candidateFace };
          }
          continue;
        }
      }
      return { resolved: { support: candidateSupport, face: candidateFace }, foundHiddenSolid };
    }
    return { resolved, foundHiddenSolid };
  };
  let support: MinecraftBlockPosition;
  let face: MinecraftBlockFace;
  const explicitAttachment = request.support !== undefined || request.face !== undefined;
  if (explicitAttachment) {
    const rawSupport =
      request.support === undefined
        ? undefined
        : requirePosition(request.support, "support");
    if (
      request.face !== undefined &&
      !(typeof request.face === "string" && request.face in FACE_VECTORS)
    ) {
      reject("invalid_input", `face must be one of ${Object.keys(FACE_VECTORS).join(", ")}`);
    }
    const resolvedPair = resolveOptionalSupportAndFace(
      position,
      rawSupport,
      request.face
    );
    if (!resolvedPair.ok) {
      reject(
        "support_face_mismatch",
        `support (${cellKey(rawSupport!)}) is not orthogonally adjacent to (${cellKey(position)}) (${PLACE_SUPPORT_OPTIONS})${solidSupportsHint()}`
      );
    }
    if (!resolvedPair.hasPair) {
      reject("invalid_input", "unable to resolve support and face");
    }
    support = resolvedPair.support;
    face = resolvedPair.face;
  } else {
    const { resolved, foundHiddenSolid } = findAdjacentSupport();
    if (resolved === null) {
      if (foundHiddenSolid) {
        reject(
          "support_face_not_visible",
          `no visible clickable support face found for (${cellKey(position)}) from your current eye position${solidSupportsHint()}`
        );
      }
      reject(
        "support_not_solid",
        `no observed adjacent solid support found for (${cellKey(position)})${solidSupportsHint()}`
      );
    }
    support = resolved.support;
    face = resolved.face;
  }
  const requestedSupport = support;
  const requestedFace = face;
  const requestedVector = FACE_VECTORS[face];
  const destination = {
    x: support.x + requestedVector.x,
    y: support.y + requestedVector.y,
    z: support.z + requestedVector.z,
  };
  if (destination.x !== position.x || destination.y !== position.y || destination.z !== position.z) {
    reject(
      "support_face_mismatch",
      `support (${cellKey(support)}) face ${face} targets (${cellKey(destination)}), not (${cellKey(position)}) (${PLACE_SUPPORT_OPTIONS})${solidSupportsHint()}`
    );
  }
  if (typeof bot.placeBlock !== "function") {
    reject("unsupported", "the transport does not support placing blocks");
  }

  const targetBefore = readBlock(bot, position);
  if (targetBefore.status === "not_loaded") reject("target_not_loaded", `target (${cellKey(position)}) is not loaded`);
  if (targetBefore.status === "unknown") reject("target_unreadable", targetBefore.diagnostic);
  const targetBeforeName = blockNameOf(targetBefore.block);
  if (targetBeforeName === null) reject("target_unreadable", "the target block name is unknown");
  if (!REPLACEABLE_BLOCKS.has(targetBeforeName)) {
    let aboveFact = "";
    if (
      targetBeforeName === "farmland" ||
      request.item.endsWith("_seeds") ||
      CROP_PLANTING_ITEMS.has(request.item)
    ) {
      const above = { ...position, y: position.y + 1 };
      const read = readBlock(bot, above);
      const name = read.status === "observed" ? blockNameOf(read.block) : null;
      if (name !== null && REPLACEABLE_BLOCKS.has(name)) {
        aboveFact = `; cell above (${cellKey(above)}) is ${name}`;
      }
    }
    reject(
      "target_not_replaceable",
      `target (${cellKey(position)}) is occupied by non-replaceable ${targetBeforeName} (mine it first or choose an adjacent air/replaceable cell)${aboveFact}`
    );
  }
  const supportRead = readBlock(bot, support);
  const allowAlternate = explicitAttachment && request.allowAlternateSupportFace === true &&
    isFaceInvariantPlaceItem(request.item);
  const tryAlternateSupport = (): boolean => {
    if (!allowAlternate) return false;
    const { resolved } = findAdjacentSupport(face);
    if (resolved === null) return false;
    ({ support, face } = resolved);
    return true;
  };
  if (supportRead.status === "unknown") reject("support_unreadable", supportRead.diagnostic);
  if (supportRead.status === "not_loaded") {
    if (!tryAlternateSupport()) {
      reject("support_not_loaded", `support (${cellKey(support)}) is not loaded${allowAlternate ? solidSupportsHint() : ""}`);
    }
  } else if (!isSolid(supportRead.block) && !tryAlternateSupport()) {
    reject("support_not_solid", `support (${cellKey(support)}) is not a solid block${solidSupportsHint()}`);
  }
  if (eye !== null && distance(eye, blockCenter(position)) > INTERACT_REACH) {
    reject("out_of_reach", `target (${cellKey(position)}) is beyond ${INTERACT_REACH} blocks`);
  }
  const feet = selfPosition(bot);
  if (feet !== null && !isNonCollidingPlaceItem(request.item) && bodyOverlapsCell(feet, position)) {
    const feetLabel = `(${feet.x.toFixed(2)},${feet.y.toFixed(2)},${feet.z.toFixed(2)})`;
    reject(
      "body_in_target",
      `the body at ${feetLabel} overlaps target (${cellKey(position)}) (horizontal bbox ±0.30, height 1.80); step outside (${cellKey(position)}) or use block.pillar to jump-place beneath your feet`
    );
  }
  let edgeToFace = false;
  if (eye !== null && face === requestedFace) {
    let visibility = checkPlaceFaceVisibility(solidNameAt, eye, support, face, position);
    if (!visibility.visible && visibility.reason === "face_away" &&
        ledgeFloor !== null && cellKey(support) === cellKey(ledgeFloor)) {
      // The backface check precedes the raycast. Rule out a wall between the lip and the face
      // before moving, then require a fresh ray from the actual settled eye before placing.
      const faceVector = FACE_VECTORS[face];
      const lipEye = {
        x: faceVector.x === 0 ? eye.x : support.x + 0.5 + (0.5 + ledgeClearance) * faceVector.x,
        y: eye.y,
        z: faceVector.z === 0 ? eye.z : support.z + 0.5 + (0.5 + ledgeClearance) * faceVector.z,
      };
      visibility = ledgeVisibility(lipEye, support, face);
      edgeToFace = visibility.visible;
    }
    if (!visibility.visible && !tryAlternateSupport()) {
      if (visibility.reason === "face_away") {
        const bridgeNote = canSneakLedgeBridge(eye, support, face)
          ? LEDGE_BRIDGE_HINT
          : "";
        reject(
          "support_face_not_visible",
          `support (${cellKey(support)}) face ${face} faces away from your eyes: ${describeFaceAwayGeometry(eye, support, face)}${bridgeNote}${solidSupportsHint(face)}`
        );
      }
      reject(
        "support_face_not_visible",
        `support (${cellKey(support)}) face ${face} is blocked from view by ${visibility.occluder.name} at (${visibility.occluder.x},${visibility.occluder.y},${visibility.occluder.z})${solidSupportsHint(face)}`
      );
    }
  }

  const faceVector = FACE_VECTORS[face];
  const alternateSupportNote = face === requestedFace ? null :
    `selected alternate support (${cellKey(support)}) face ${face} for (${cellKey(position)}); requested support (${cellKey(requestedSupport)}) face ${requestedFace} failed precheck`;
  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "block.placed",
      target: cellKey(position),
      expected: {
        item: request.item,
        support: cellKey(support),
        face,
        block: request.expectedPlacedBlock ?? { not: targetBeforeName },
      },
    }),
  ]);
  const observedBefore = Object.freeze({
    kind: "block.identity",
    target: cellKey(position),
    observed: blockReadback(targetBefore.block),
    source: "readback" as const,
    observedAt: execution.now(),
  });

  execution.markStarted();
  execution.checkContext();
  let interrupted: string | null = null;
  let sdkError: unknown = null;
  let placeInvokedAt: number | null = null;

  const initialHand = handReadback(bot);
  const beforeHeldName = initialHand.known ? (initialHand.item?.name ?? null) : undefined;
  const prepared = await prepareHeldItem(
    execution,
    request.item,
    request.inventorySlot
  );
  if (prepared.kind === "outcome") {
    return Object.freeze({
      ...prepared.outcome,
      expectedEffects: Object.freeze([
        ...expectedEffects,
        ...prepared.outcome.expectedEffects,
      ]),
      observedEffects: Object.freeze([
        observedBefore,
        ...prepared.outcome.observedEffects,
      ]),
      diagnostics: alternateSupportNote === null
        ? prepared.outcome.diagnostics
        : [alternateSupportNote, ...(prepared.outcome.diagnostics ?? [])],
    });
  }
  const beforeItems = prepared.resourceBefore;

  let sneakLease: MinecraftControlLease | null = null;
  const { x: dx, z: dz } = faceVector;
  const approachYaw = Math.atan2(-dx, -dz);
  const overhangFromSupport = (feet: Point3D) =>
    (feet.x - (support.x + 0.5)) * dx + (feet.z - (support.z + 0.5)) * dz - 0.5;

  async function releaseSneakSafely(retreatFromUnplacedRim: boolean): Promise<void> {
    if (sneakLease === null) return;
    try {
      if (sneakLease.keys.includes("forward")) {
        execution.runSdk(() => bot.setControlState?.("forward", false));
      }
      if (interrupted !== null || execution.signal.aborted) return;
      execution.checkContext();

      if (edgeToFace && retreatFromUnplacedRim) {
        const canRetreat = (minOverhang: number) => {
          const feet = selfPosition(bot);
          return feet !== null && isRecord(bot.entity) && bot.entity.onGround === true &&
            overhangFromSupport(feet) > minOverhang &&
            walkSafetyProblem(bot, feet, -dx, -dz, 0.35, false) === null;
        };
        if (canRetreat(-0.08)) {
          // The placement SDK can turn toward the support face. Restore the
          // approach heading so pressing back moves onto the checked floor.
          await raceWithSignal(
            () => execution.runSdk(() => Promise.resolve(bot.look?.(approachYaw, 0, true))),
            execution.signal
          );
          execution.checkContext();
          ensureNotAborted(execution);
          if (canRetreat(-0.08)) {
            sneakLease = execution.acquireControls(["back"], sneakLease);
            const retreatUntil = performance.now() + 240;
            while (performance.now() < retreatUntil && canRetreat(-0.12)) {
              await execution.sleep(Math.min(20, retreatUntil - performance.now()));
              execution.checkContext();
            }
            execution.runSdk(() => bot.setControlState?.("back", false));
          }
        }
      }

      const settleUntil = performance.now() + 120;
      while (performance.now() < settleUntil && (selfHorizontalSpeed(bot) ?? 0) > 0.03) {
        await execution.sleep(Math.min(20, settleUntil - performance.now()));
        execution.checkContext();
      }
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
    } finally {
      sneakLease.release();
      sneakLease = null;
    }
  }

  let afterRead;
  let afterName: string | null = null;
  let changed = false;
  let supportName;
  try {
    if (edgeToFace) {
      const readStance = (minY: number) => {
        execution.checkContext();
        ensureNotAborted(execution);
        const feet = selfPosition(bot);
        const eye = selfEyePosition(bot);
        if (feet === null || eye === null) return { safe: false as const, ready: false, detail: "unreadable feet or eye" };
        const x = feet.x - (support.x + 0.5);
        const z = feet.z - (support.z + 0.5);
        const overhang = overhangFromSupport(feet);
        const lateral = Math.abs(x * dz - z * dx);
        const grounded = isRecord(bot.entity) && bot.entity.onGround === true;
        const visibility = ledgeVisibility(eye, support, face);
        const occluder = !visibility.visible && visibility.reason === "occluded" ? visibility.occluder : null;
        return {
          safe: grounded && feet.y >= minY && lateral <= 0.35 && overhang <= 0.28 && occluder === null,
          ready: overhang >= ledgeClearance && visibility.visible,
          overhang,
          detail: `feet=(${feet.x.toFixed(2)},${feet.y.toFixed(2)},${feet.z.toFixed(2)}), grounded=${grounded}, overhang=${overhang.toFixed(2)}, lateral=${lateral.toFixed(2)}` +
            (occluder === null ? "" : `, blocked by ${occluder.name} at (${cellKey(occluder)})`),
        };
      };
      const floorTop = support.y + 1;
      execution.checkContext();
      ensureNotAborted(execution);
      sneakLease = execution.acquireControls(["sneak"]);
      let stance;
      try {
        await raceWithSignal(
          () => execution.runSdk(() => Promise.resolve(bot.look?.(approachYaw, 0, true))),
          execution.signal
        );
        stance = readStance(floorTop - 0.1);
        if (stance.safe && !stance.ready) {
          const extraApproachMs = stance.overhang < -0.52
            ? Math.min(750, Math.ceil((-0.5 - stance.overhang) * 1500))
            : 0;
          sneakLease = execution.acquireControls(["forward"], sneakLease);
          const until = performance.now() + 900 + extraApproachMs;
          do {
            await execution.sleep(20);
            stance = readStance(floorTop - 0.1);
          } while (stance.safe && !stance.ready && performance.now() < until);
          execution.runSdk(() => bot.setControlState?.("forward", false));
        }
        if (stance.safe && stance.ready) {
          await execution.sleep(40);
          stance = readStance(floorTop - 0.05);
        }
      } catch (error) {
        ensureNotAborted(execution);
        throw error;
      }
      if (!stance.safe || !stance.ready) {
        return {
          status: "failed", stopReason: "support_face_not_visible", sdkOutcome: "returned",
          observedOutcome: "not_observed", effectsKnown: true, attribution: "not_observed",
          expectedEffects, observedEffects: [observedBefore],
          evidenceRefs: [`readback:${execution.actionId}:ledge_stance`],
          summary: `place_cell stopped before placing at (${cellKey(position)}): no safe view of the ${face} face of (${cellKey(support)}) within the ledge bound (${stance.detail})`,
        };
      }
    }

    const preparationOutcome = prepared.preparedWrite || edgeToFace ? "returned" : "not_invoked";
    const targetNow = readBlock(bot, position);
    const targetNowName = targetNow.status === "observed" ? blockNameOf(targetNow.block) : null;
    if (targetNowName !== targetBeforeName) {
      const readbackKnown = targetNow.status === "observed";
      return Object.freeze({
        status: "failed",
        sdkOutcome: preparationOutcome,
        observedOutcome: readbackKnown ? "not_observed" : "unknown",
        stopReason: readbackKnown ? "stale_target" : "target_unreadable",
        expectedEffects,
        observedEffects: Object.freeze([observedBefore]),
        effectsKnown: readbackKnown,
        attribution: readbackKnown ? "not_observed" : "unknown",
        diagnostics: alternateSupportNote === null ? undefined : [alternateSupportNote],
        evidenceRefs: Object.freeze([`readback:${execution.actionId}:target_before_place`]),
        summary: "place_cell did not place: the target changed after the precheck" +
          mainHandReplacementNote(bot, prepared.preparedWrite, beforeHeldName),
      });
    }
    const supportNow = readBlock(bot, support);
    if (supportNow.status !== "observed" || !isSolid(supportNow.block)) {
      return Object.freeze({
        status: "failed",
        sdkOutcome: preparationOutcome,
        observedOutcome: "unknown",
        stopReason: supportNow.status === "observed" ? "stale_support" : "support_unreadable",
        expectedEffects,
        observedEffects: Object.freeze([observedBefore]),
        effectsKnown: supportNow.status === "observed",
        attribution: "unknown",
        diagnostics: alternateSupportNote === null ? undefined : [alternateSupportNote],
        evidenceRefs: Object.freeze([`readback:${execution.actionId}:support_before_place`]),
        summary: "place_cell did not place: the support changed after the precheck" +
          mainHandReplacementNote(bot, prepared.preparedWrite, beforeHeldName),
      });
    }

    supportName = blockNameOf(supportNow.block);
    sneakLease ??= request.sneak === true ? execution.acquireControls(["sneak"]) : null;
    try {
      execution.checkContext();
      await raceWithSignal(
        () =>
          execution.runSdk(() => {
            placeInvokedAt = execution.now();
            return Promise.resolve(
              bot.placeBlock?.(
                supportNow.block,
                new Vec3(faceVector.x, faceVector.y, faceVector.z)
              )
            );
          }),
        execution.signal
      );
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) {
        interrupted = interruptionCause(execution);
      } else {
        sdkError = error;
      }
    }

    afterRead = readBlock(bot, position);
    if (interrupted === null && sdkError === null) {
      try {
        await waitForCondition(
          execution,
          () => {
            afterRead = readBlock(bot, position);
            const name = afterRead.status === "observed" ? blockNameOf(afterRead.block) : null;
            return name !== null && name !== targetBeforeName;
          },
          700
        );
      } catch (error) {
        if (!(error instanceof MinecraftActionInterruption)) throw error;
        interrupted ??= interruptionCause(execution);
      }
    }

    afterName = afterRead.status === "observed" ? blockNameOf(afterRead.block) : null;
    changed = afterName !== null && afterName !== targetBeforeName;
  } finally {
    await releaseSneakSafely(!changed);
  }

  const after = afterRead;
  const expectedMatch =
    !changed ||
    request.expectedPlacedBlock === undefined ||
    matchesExpectedPlacedBlock(request.expectedPlacedBlock, afterName, face);
  let afterItems = countSignature(bot);
  // A readable inventory is not yet a settled consumption fact. The server
  // may apply the item update after the target block has already changed.
  // Only an observed post-change inventory observation (or an explicitly
  // unreadable inventory) may decide consumption.
  let inventoryFresh = !changed;
  if (changed && beforeItems !== null) {
    const beforeEntries = inventorySignature(beforeItems);
    try {
      inventoryFresh = await waitForCondition(
        execution,
        () => {
          afterItems = countSignature(bot);
          return inventorySignature(afterItems) !== beforeEntries;
        },
        400
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
      inventoryFresh = false;
    }
  }
  const resourceChanges = countDelta(beforeItems, afterItems);
  const observedAfter =
    after.status === "observed"
      ? Object.freeze({
          kind: "block.identity",
          target: cellKey(position),
          observed: blockReadback(after.block),
          source: "readback" as const,
          observedAt: execution.now(),
        })
      : null;
  let observedPartner: typeof observedAfter = null;
  if (changed && after.status === "observed" && afterName?.endsWith("_bed")) {
    const { part, facing } = blockPropertiesOf(after.block) ?? {};
    if (
      (part === "foot" || part === "head") &&
      (facing === "north" || facing === "south" || facing === "east" || facing === "west")
    ) {
      const offset = FACE_VECTORS[facing];
      const direction = part === "foot" ? 1 : -1;
      const expectedPartnerPart = part === "foot" ? "head" : "foot";
      const partnerPosition = {
        x: position.x + direction * offset.x,
        y: position.y,
        z: position.z + direction * offset.z,
      };
      const partnerRead = readBlock(bot, partnerPosition);
      if (partnerRead.status === "observed" && blockNameOf(partnerRead.block) === afterName) {
        const partnerProps = blockPropertiesOf(partnerRead.block);
        if (
          partnerProps?.part === expectedPartnerPart &&
          (partnerProps.facing === undefined || partnerProps.facing === facing)
        ) {
          observedPartner = Object.freeze({
            kind: "block.identity",
            target: cellKey(partnerPosition),
            observed: blockReadback(partnerRead.block),
            source: "readback" as const,
            observedAt: execution.now(),
          });
        }
      }
    }
  }
  const observedEffects = Object.freeze([
    observedBefore,
    ...(alternateSupportNote !== null && placeInvokedAt !== null
      ? [Object.freeze({
          kind: "block.place_invocation",
          target: cellKey(position),
          observed: { support: cellKey(support), face },
          source: "sdk" as const,
          observedAt: placeInvokedAt,
        })]
      : []),
    ...(observedAfter ? [observedAfter] : []),
    ...(observedPartner ? [observedPartner] : []),
    ...(resourceChanges.length > 0
      ? [
          Object.freeze({
            kind: "inventory.delta",
            target: request.item,
            observed: resourceChanges,
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
  ]);
  const readbackKnown = after.status === "observed";
  const sdkOutcome = placeInvokedAt !== null
    ? sdkError !== null
      ? "threw"
      : interrupted === null
        ? "returned"
        : "unknown"
    : "not_invoked";

  if (!readbackKnown) {
    return Object.freeze({
      status: "unknown",
      sdkOutcome,
      observedOutcome: "unknown",
      stopReason: interrupted ?? (after.status === "not_loaded" ? "target_not_loaded" : "target_unreadable"),
      expectedEffects,
      observedEffects,
      effectsKnown: false,
      attribution: "unknown",
      diagnostics: alternateSupportNote === null ? undefined : [alternateSupportNote],
      evidenceRefs: Object.freeze([
        `readback:${execution.actionId}:target_before`,
        `readback:${execution.actionId}:target_after`,
      ]),
      resourceChanges,
      summary: `place_cell could not read back ${cellKey(position)} after placing${interrupted ? `; ${interrupted}` : ""}` +
        mainHandReplacementNote(bot, prepared.preparedWrite, beforeHeldName),
    });
  }

  const inventoryReadable = beforeItems !== null && afterItems !== null;
  const inventoryKnown = inventoryReadable && inventoryFresh;
  const status = !changed
    ? interrupted !== null
      ? "cancelled"
      : sdkError !== null
        ? "failed"
        : "unknown"
    : !expectedMatch
      ? "unknown"
      : "completed";
  const stopReason = !changed
    ? interrupted ?? (sdkError === null ? "place_unconfirmed" : "sdk_error")
    : !expectedMatch
      ? "unexpected_block"
      : null;
  const sneakNote = !changed && request.sneak !== true && isInteractivePlaceSupport(supportName)
    ? `; support (${cellKey(support)}) is interactive (${supportName}) — pass sneak: true to place against it without activating it`
    : "";
  const diagnostics = [
    ...(alternateSupportNote === null ? [] : [alternateSupportNote]),
    ...(changed ? (afterEffectNote(interrupted, sdkError) ?? []) : []),
    ...(inventoryReadable
      ? []
      : ["the inventory could not be read; item consumption is unknown"]),
    ...(inventoryReadable && changed && !inventoryFresh
      ? [
          "the inventory was readable but had not reflected the placement within the observation window; item consumption is unknown",
        ]
      : []),
  ];
  return Object.freeze({
    status,
    sdkOutcome,
    observedOutcome: changed ? "confirmed" : "not_observed",
    stopReason,
    expectedEffects,
    observedEffects,
    // Target placement and measurable consumption are separate facts: a
    // visible block change does not turn an unreadable or stale inventory into
    // zero consumption.
    effectsKnown: inventoryKnown,
    attribution: changed
      ? expectedMatch
        ? "exact_target_effect"
        : "observed_but_unattributed"
      : "not_observed",
    diagnostics: diagnostics.length > 0 ? Object.freeze(diagnostics) : undefined,
    evidenceRefs: Object.freeze([
      `readback:${execution.actionId}:target_before`,
      `readback:${execution.actionId}:target_after`,
      ...(observedPartner ? [`readback:${execution.actionId}:partner_after`] : []),
      `readback:${execution.actionId}:inventory`,
    ]),
    resourceChanges,
    summary: (changed
      ? `place_cell changed ${cellKey(position)} from ${targetBeforeName} to ${afterName ?? "unknown"}${inventoryKnown ? "" : "; consumption is unknown"}`
      : `place_cell did not change ${cellKey(position)} (still ${afterName ?? "unknown"})${stopReason ? `; stop=${stopReason}` : ""}${sneakNote}`) +
      mainHandReplacementNote(bot, prepared.preparedWrite, beforeHeldName),
  });
}

export async function executePillarStep(
  execution: MinecraftActionExecution,
  request: MinecraftPillarStepActionRequest
): Promise<MinecraftActionOutcome> {
  if (typeof request.item !== "string" || request.item.length === 0) {
    reject("invalid_input", "item must be a non-empty item name");
  }
  validateInventorySlot(request.inventorySlot);
  assertTimeoutBound(request.timeoutMs, 10_000, "timeoutMs");
  const { bot } = execution;
  if (
    (typeof bot._placeBlockWithOptions !== "function" && typeof bot.placeBlock !== "function") ||
    typeof bot.setControlState !== "function"
  ) {
    reject("unsupported", "the transport does not support jumping and placing blocks");
  }
  const start = selfPosition(bot);
  if (start === null) {
    reject("position_unreadable", "the body position cannot be read");
  }
  const onGround = isRecord(bot.entity) && typeof bot.entity.onGround === "boolean"
    ? bot.entity.onGround
    : null;
  if (onGround !== true) {
    reject("not_grounded", "pillar_step requires standing on solid ground before jumping");
  }
  const stance = feetPositionOf(start);
  const centerSupport = { ...stance, y: stance.y - 1 };
  const centerFloor = readBlock(bot, centerSupport);
  const support = centerFloor.status === "observed" && isSolid(centerFloor.block)
    ? centerSupport
    : findHitboxSupport(bot, start.x, stance.y, start.z, 0.3);
  const feet = support === null ? stance : { ...support, y: stance.y };
  const headroom = { ...stance, y: stance.y + 2 };
  const targetBefore = readBlock(bot, feet);
  if (targetBefore.status === "not_loaded") reject("target_not_loaded", `feet cell (${cellKey(feet)}) is not loaded`);
  if (targetBefore.status === "unknown") reject("target_unreadable", targetBefore.diagnostic);
  const targetBeforeName = blockNameOf(targetBefore.block);
  if (targetBeforeName === null) reject("target_unreadable", "the feet cell block name is unknown");
  if (!REPLACEABLE_BLOCKS.has(targetBeforeName)) {
    reject(
      "target_not_replaceable",
      `feet cell (${cellKey(feet)}) is occupied by non-replaceable ${targetBeforeName} (cannot place pillar block into ${targetBeforeName}; mine ${targetBeforeName} at (${cellKey(feet)}) or step onto an empty cell first)`
    );
  }
  if (support === null) {
    reject("support_not_solid", `no observed solid floor overlaps the standing footprint at (${start.x},${stance.y - 1},${start.z})`);
  }
  const headroomRead = readBlock(bot, headroom);
  if (headroomRead.status !== "observed") {
    reject("headroom_unreadable", `headroom cell (${cellKey(headroom)}) is ${headroomRead.status}`);
  }
  const headroomName = blockNameOf(headroomRead.block);
  if (headroomName === null || !AIR_BLOCKS.has(headroomName)) {
    const isFluidHeadroom = headroomName === "water" || headroomName === "lava";
    reject(
      "headroom_blocked",
      isFluidHeadroom
        ? `headroom cell (${cellKey(headroom)}) is ${headroomName} (fluid overhead — seal it with block.place or move laterally before pillaring up)`
        : `headroom cell (${cellKey(headroom)}) is blocked by ${headroomName ?? "unknown"} (block.pillar requires air at y+2)`
    );
  }
  for (const dx of [-0.305, 0.305]) {
    for (const dz of [-0.305, 0.305]) {
      const cx = Math.floor(start.x + dx);
      const cz = Math.floor(start.z + dz);
      if (cx === headroom.x && cz === headroom.z) continue;
      const cornerCell = { x: cx, y: headroom.y, z: cz };
      const cornerRead = readBlock(bot, cornerCell);
      if (cornerRead.status === "observed" && isSolid(cornerRead.block)) {
        const cornerName = blockNameOf(cornerRead.block) ?? "solid";
        reject(
          "headroom_blocked",
          `headroom corner (${cellKey(cornerCell)}) is blocked by ${cornerName} (body hitbox +-0.30 clips adjacent ceiling; center at (${(feet.x + 0.5).toFixed(1)},${feet.y},${(feet.z + 0.5).toFixed(1)}) inside cell (${cellKey(feet)}) or mine ${cellKey(cornerCell)})`
        );
      }
    }
  }

  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "block.placed",
      target: cellKey(feet),
      expected: { item: request.item, support: cellKey(support), face: "up", pillar: true },
    }),
  ]);
  const observedBefore = Object.freeze({
    kind: "block.identity",
    target: cellKey(feet),
    observed: blockReadback(targetBefore.block),
    source: "readback" as const,
    observedAt: execution.now(),
  });

  execution.markStarted();
  execution.checkContext();
  const initialHand = handReadback(bot);
  const beforeHeldName = initialHand.known ? (initialHand.item?.name ?? null) : undefined;
  const prepared = await prepareHeldItem(execution, request.item, request.inventorySlot);
  if (prepared.kind === "outcome") {
    return Object.freeze({
      ...prepared.outcome,
      expectedEffects: Object.freeze([...expectedEffects, ...prepared.outcome.expectedEffects]),
      observedEffects: Object.freeze([observedBefore, ...prepared.outcome.observedEffects]),
    });
  }
  const beforeItems = prepared.resourceBefore;

  let interrupted: string | null = null;
  let sdkError: unknown = null;
  let placeInvoked = false;
  let apexReachedAny = false;
  let maxObservedY = start.y;
  let after = readBlock(bot, feet);
  let end = selfPosition(bot);
  let release: MinecraftActionOutcome["controlState"] = null;
  const supportTopCenter = new Vec3(support.x + 0.5, support.y + 1, support.z + 0.5);
  const lowApexY = feet.y + 1.03;
  try {
    // Retry the same cell only after landing and checking for a late placement.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      execution.checkContext();
      if (attempt > 0) {
        if (!(await waitForGround(execution, 800))) break;
        const curPos = selfPosition(bot);
        const curFeet = readBlock(bot, feet);
        if (
          curFeet.status === "observed" &&
          blockNameOf(curFeet.block) !== targetBeforeName &&
          curPos !== null &&
          curPos.y >= feet.y + 0.85
        ) {
          after = curFeet;
          end = curPos;
          break;
        }
      }
      const supportNow = readBlock(bot, support);
      if (supportNow.status !== "observed" || !isSolid(supportNow.block)) {
        return Object.freeze({
          status: "failed",
          sdkOutcome: "returned",
          observedOutcome: "not_observed",
          stopReason: "stale_support",
          expectedEffects,
          observedEffects: Object.freeze([observedBefore]),
          effectsKnown: true,
          attribution: "not_observed",
          evidenceRefs: Object.freeze([`readback:${execution.actionId}:pillar_support`]),
          summary: `pillar_step support at ${cellKey(support)} became invalid before placement` +
            mainHandReplacementNote(bot, prepared.preparedWrite, beforeHeldName),
        });
      }
      await raceWithSignal(async () => {
        if (typeof bot.lookAt === "function") {
          return execution.runSdk(() => bot.lookAt?.(supportTopCenter, true));
        }
        if (typeof bot.look === "function") {
          const pos = selfPosition(bot) ?? start;
          const dx = supportTopCenter.x - pos.x;
          const dz = supportTopCenter.z - pos.z;
          const yaw = Math.atan2(-dx, -dz);
          const pitch = Math.atan2(supportTopCenter.y - (pos.y + 1.62), Math.hypot(dx, dz));
          return execution.runSdk(() => bot.look?.(yaw, pitch, true));
        }
      }, execution.signal);
      execution.checkContext();
      ensureNotAborted(execution);
      const interactiveSupport = isInteractivePlaceSupport(blockNameOf(supportNow.block));
      const lease = execution.acquireControls(interactiveSupport ? ["jump", "sneak"] : ["jump"]);
      try {
        const jumpDeadline = Math.min(execution.deadline, execution.now() + 850);
        let apexReached = false;
        let attemptMaxY = start.y;
        let clearanceSince: number | null = null;
        while (execution.now() < jumpDeadline) {
          execution.checkContext();
          const pos = selfPosition(bot);
          if (pos !== null) {
            attemptMaxY = Math.max(attemptMaxY, pos.y);
            clearanceSince = pos.y >= lowApexY ? (clearanceSince ?? execution.now()) : null;
            // Prefer full clearance on ascent. A lower jump can still place as
            // it turns or holds above the target, while the body is clear.
            if (
              pos.y >= feet.y + 1.12 ||
              (attemptMaxY >= lowApexY && pos.y >= feet.y + 1 && pos.y < attemptMaxY - 0.005) ||
              (clearanceSince !== null && execution.now() - clearanceSince >= 80)
            ) {
              apexReached = true;
              apexReachedAny = true;
              break;
            }
          }
          await execution.sleep(15);
        }
        maxObservedY = Math.max(maxObservedY, attemptMaxY);
        if (apexReached) {
          const face = new Vec3(0, 1, 0);
          const placePromise = raceWithSignal(
            async () => execution.runSdk(() => typeof bot._placeBlockWithOptions === "function"
              ? bot._placeBlockWithOptions(supportNow.block, face, { swingArm: "right", forceLook: "ignore" })
              : bot.placeBlock?.(supportNow.block, face)),
            execution.signal,
            () => { placeInvoked = true; }
          );
          // Prevent unhandled rejection if attemptTimer wins the race and placePromise rejects later.
          placePromise.catch(() => undefined);
          let attemptTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              placePromise,
              new Promise<void>((resolve) => {
                attemptTimer = setTimeout(resolve, 450);
              }),
            ]);
          } catch (error) {
            if (error instanceof MinecraftActionInterruption) {
              throw error;
            }
            sdkError = error;
          } finally {
            if (attemptTimer !== undefined) clearTimeout(attemptTimer);
          }
        }
      } finally {
        release = lease.release();
      }
      await waitForCondition(
        execution,
        () => {
          after = readBlock(bot, feet);
          return after.status === "observed" && blockNameOf(after.block) !== targetBeforeName;
        },
        450
      );
      await waitForGround(execution, 800);
      after = readBlock(bot, feet);
      end = selfPosition(bot);
      const placedNow =
        after.status === "observed" &&
        blockNameOf(after.block) !== null &&
        blockNameOf(after.block) !== targetBeforeName;
      if (placedNow && end !== null && end.y >= feet.y + 0.85) {
        sdkError = null;
        break;
      }
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = interruptionCause(execution);
    } else {
      sdkError = error;
    }
  }

  if (interrupted === null && sdkError === null && !apexReachedAny) {
    const nearbyCeilingCells: string[] = [];
    const seenCells = new Set([cellKey(headroom)]);
    for (const dx of [-0.45, 0.45]) {
      for (const dz of [-0.45, 0.45]) {
        const cell = { x: Math.floor(start.x + dx), y: headroom.y, z: Math.floor(start.z + dz) };
        const key = cellKey(cell);
        if (seenCells.has(key)) continue;
        seenCells.add(key);
        const read = readBlock(bot, cell);
        if (read.status === "observed" && isSolid(read.block)) {
          nearbyCeilingCells.push(`${key}=${blockNameOf(read.block) ?? "solid"}`);
        }
      }
    }
    const nearbyCeilingNote = nearbyCeilingCells.length > 0
      ? `; nearby solid ceiling at y=${headroom.y}: ${nearbyCeilingCells.join(", ")}`
      : "";
    return Object.freeze({
      status: "failed",
      sdkOutcome: "returned",
      observedOutcome: "not_observed",
      stopReason: "jump_clearance_not_reached",
      expectedEffects,
      observedEffects: Object.freeze([observedBefore]),
      effectsKnown: true,
      attribution: "not_observed",
      controlState: release,
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:pillar_jump`]),
      summary: `pillar_step could not reach jump apex above ${cellKey(feet)} (maxY=${maxObservedY.toFixed(2)}, need >= ${(feet.y + 1.03).toFixed(2)}${nearbyCeilingNote})` +
        mainHandReplacementNote(bot, prepared.preparedWrite, beforeHeldName),
    });
  }
  after = readBlock(bot, feet);
  end = selfPosition(bot);
  const afterName = after.status === "observed" ? blockNameOf(after.block) : null;
  const changed = after.status === "observed" && afterName !== null && afterName !== targetBeforeName;
  const ascended = end !== null && end.y >= feet.y + 0.85;
  let afterItems = countSignature(bot);
  if (changed && beforeItems !== null) {
    const beforeEntries = inventorySignature(beforeItems);
    try {
      await waitForCondition(
        execution,
        () => {
          afterItems = countSignature(bot);
          return inventorySignature(afterItems) !== beforeEntries;
        },
        300
      );
    } catch {
      // Best-effort inventory settle wait.
    }
  }
  const resourceChanges = countDelta(beforeItems, afterItems);
  const observedEffects = Object.freeze([
    observedBefore,
    ...(after.status === "observed"
      ? [
          Object.freeze({
            kind: "block.identity",
            target: cellKey(feet),
            observed: { ...blockReadback(after.block), position: feet },
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
    ...(end !== null
      ? [readbackEffect(execution, "self.position", "self", { start, end })]
      : []),
    ...(resourceChanges.length > 0
      ? [
          Object.freeze({
            kind: "inventory.delta",
            target: request.item,
            observed: resourceChanges,
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
  ]);
  const completed = changed && ascended && interrupted === null;
  const status = completed
    ? "completed"
    : interrupted !== null
      ? "cancelled"
      : changed
        ? "partial"
        : "failed";
  const stopReason = completed
    ? null
    : interrupted ?? (changed ? "pillar_not_ascended" : sdkError !== null ? "sdk_error" : "place_unconfirmed");
  return Object.freeze({
    status,
    sdkOutcome: sdkError !== null ? "threw" : placeInvoked ? "returned" : "not_invoked",
    observedOutcome: completed ? "confirmed" : "not_observed",
    stopReason,
    expectedEffects,
    observedEffects,
    effectsKnown: after.status === "observed" && end !== null,
    attribution: completed ? "exact_target_effect" : "not_observed",
    controlState: release,
    evidenceRefs: Object.freeze([
      `readback:${execution.actionId}:pillar_before`,
      `readback:${execution.actionId}:pillar_after`,
    ]),
    resourceChanges,
    summary: (completed
      ? `pillar_step placed ${afterName ?? request.item} at (${cellKey(feet)}) and ascended to y=${end!.y.toFixed(2)}`
      : `pillar_step failed at (${cellKey(feet)}) (block=${afterName ?? "unknown"}, y=${end === null ? "unknown" : end.y.toFixed(2)})${stopReason ? `; stop=${stopReason}` : ""}${sdkError !== null ? `; err=${describeError(sdkError)}` : ""}`) +
      mainHandReplacementNote(bot, prepared.preparedWrite, beforeHeldName),
  });
}

async function waitForCondition(
  execution: MinecraftActionExecution,
  check: () => boolean,
  timeoutMs: number
): Promise<boolean> {
  const until = execution.now() + timeoutMs;
  while (execution.now() < until) {
    if (check()) return true;
    await execution.sleep(25);
  }
  return check();
}

function blockSignature(block: unknown): string | null {
  const readback = blockReadback(block);
  return readback === null ? null : JSON.stringify(readback);
}

function describeBlockChange(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null
): string {
  if (before === null || after === null) return "";
  if (typeof after.name === "string" && after.name !== before.name) {
    return ` to ${after.name}`;
  }
  const beforeProps = isRecord(before.properties) ? before.properties : null;
  const afterProps = isRecord(after.properties) ? after.properties : null;
  if (beforeProps === null && afterProps === null) return "";
  const keys = Array.from(
    new Set([...Object.keys(beforeProps ?? {}), ...Object.keys(afterProps ?? {})])
  ).sort();
  const diffs: string[] = [];
  for (const key of keys) {
    const prev = beforeProps?.[key];
    const next = afterProps?.[key];
    if (prev === next) continue;
    diffs.push(
      prev === undefined
        ? `${key}=${String(next)}`
        : `${key}=${String(prev)}->${String(next)}`
    );
    if (diffs.length >= 4) break;
  }
  return diffs.length > 0 ? ` (${diffs.join(", ")})` : "";
}

interface CapturedInteractServerMessage {
  readonly channel: "action_bar" | "system";
  readonly text: string;
  readonly translate: string | null;
  readonly observedAt: number;
}

const BED_REJECTION_BY_TRANSLATE: Readonly<Record<string, string>> = {
  "block.minecraft.bed.not_safe": "bed_monsters_nearby",
  "block.minecraft.bed.obstructed": "bed_obstructed",
  "block.minecraft.bed.too_far_away": "bed_too_far_away",
  "block.minecraft.bed.no_sleep": "bed_not_sleep_time",
  "block.minecraft.bed.occupied": "bed_occupied",
  "sleep.not_possible": "bed_sleep_rejected",
};

const IGNORED_BED_ACTION_BAR_TRANSLATES: ReadonlySet<string> = new Set([
  "sleep.players_sleeping",
  "sleep.skipping_night",
]);

const IGNORED_BED_ACTION_BAR_RE =
  /^(?:\d+\/\d+\s+players sleeping|sleeping through this night|now playing:)/i;

const BED_FACING_OFFSETS: Readonly<Record<string, readonly [number, number]>> = {
  north: [0, -1],
  south: [0, 1],
  east: [1, 0],
  west: [-1, 0],
};

const NON_SUFFOCATING_BED_CEILING_RE =
  /^(?:.*_(?:glass|pane|leaves|stairs|fence|wall|gate|door|trapdoor|carpet|bed|sign|banner|button|pressure_plate|candle|rail|coral|coral_fan)|glass|ice|frosted_ice|tinted_glass|torch|wall_torch|soul_torch|soul_wall_torch|redstone_torch|redstone_wall_torch|lantern|soul_lantern|chain|iron_bars|cobweb|scaffolding|bamboo|ladder|vine|snow|chest|trapped_chest|ender_chest|enchanting_table|anvil|chipped_anvil|damaged_anvil|brewing_stand|cauldron|hopper|composter|lectern|bell|end_rod|lightning_rod)$/i;

function readServerMessageText(raw: unknown): string {
  let text: string;
  if (typeof raw === "string") {
    text = raw;
  } else if (isRecord(raw)) {
    if (typeof raw.toString === "function" && raw.toString !== Object.prototype.toString) {
      text = String(raw.toString());
    } else if (typeof raw.text === "string") {
      text = raw.text;
    } else {
      return "";
    }
  } else {
    return "";
  }
  const cleaned = text
    .replace(/\u00a7.|\u00a7/gu, "")
    .replace(/[\t\n\v\f\r]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, 200).join("").trim();
}

function readServerMessageTranslate(raw: unknown): string | null {
  if (!isRecord(raw) || typeof raw.translate !== "string") return null;
  const trimmed = raw.translate.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function classifyBedRejection(message: CapturedInteractServerMessage): string | null {
  if (message.translate !== null) {
    const mapped = BED_REJECTION_BY_TRANSLATE[message.translate];
    if (mapped !== undefined) return mapped;
  }
  const lower = message.text.toLowerCase();
  if (lower.includes("monsters nearby")) return "bed_monsters_nearby";
  if (lower.includes("bed is obstructed")) return "bed_obstructed";
  if (lower.includes("bed is too far")) return "bed_too_far_away";
  if (lower.includes("sleep only at night")) return "bed_not_sleep_time";
  if (lower.includes("bed is occupied")) return "bed_occupied";
  if (lower.includes("no amount of rest can pass this night")) return "bed_sleep_rejected";
  return null;
}

function isRespawnPointSetMessage(message: CapturedInteractServerMessage): boolean {
  return (
    message.translate === "block.minecraft.set_spawn" ||
    /^respawn point set$/i.test(message.text)
  );
}

function isIgnoredBedActionBarMessage(message: CapturedInteractServerMessage): boolean {
  if (message.translate !== null && IGNORED_BED_ACTION_BAR_TRANSLATES.has(message.translate)) {
    return true;
  }
  return IGNORED_BED_ACTION_BAR_RE.test(message.text);
}

function isBedOccupied(readback: Record<string, unknown> | null): boolean {
  const props =
    readback !== null && isRecord(readback.properties) ? readback.properties : null;
  return props?.occupied === true || props?.occupied === "true";
}

function bedSleepEnteredNote(
  blockName: string,
  beforeReadback: Record<string, unknown> | null,
  afterReadback: Record<string, unknown> | null
): string {
  if (!blockName.endsWith("_bed")) return "";
  if (isBedOccupied(beforeReadback) || !isBedOccupied(afterReadback)) return "";
  return "; sleeping skips night after ~5 real sec in bed once all overworld players are sleeping, not immediately upon interact";
}

function resolveBedCells(
  bot: MinecraftActionBotView,
  position: MinecraftBlockPosition,
  readback: Record<string, unknown> | null
): {
  readonly head: MinecraftBlockPosition;
  readonly foot: MinecraftBlockPosition | null;
  readonly headReadback: Record<string, unknown> | null;
} {
  const props = readback !== null && isRecord(readback.properties) ? readback.properties : null;
  const part = typeof props?.part === "string" ? props.part : null;
  const facing = typeof props?.facing === "string" ? props.facing : null;
  const offset = facing === null ? undefined : BED_FACING_OFFSETS[facing];
  if (offset !== undefined && part === "foot") {
    const candidateHead: MinecraftBlockPosition = {
      x: position.x + offset[0],
      y: position.y,
      z: position.z + offset[1],
    };
    const headRead = readBlock(bot, candidateHead);
    if (headRead.status === "observed" && blockNameOf(headRead.block)?.endsWith("_bed")) {
      return {
        head: candidateHead,
        foot: position,
        headReadback: blockReadback(headRead.block),
      };
    }
  } else if (offset !== undefined && part === "head") {
    const candidateFoot: MinecraftBlockPosition = {
      x: position.x - offset[0],
      y: position.y,
      z: position.z - offset[1],
    };
    const footRead = readBlock(bot, candidateFoot);
    if (footRead.status === "observed" && blockNameOf(footRead.block)?.endsWith("_bed")) {
      return { head: position, foot: candidateFoot, headReadback: readback };
    }
  }
  return { head: position, foot: null, headReadback: readback };
}

function isBedSuffocatingBlock(block: unknown): string | null {
  if (!isSolid(block)) return null;
  if (isRecord(block) && block.transparent === true) return null;
  const name = blockNameOf(block);
  if (name === null) return null;
  if (isRecord(block) && Array.isArray(block.shapes)) {
    const first = block.shapes[0];
    const isFullCube =
      block.shapes.length === 1 &&
      Array.isArray(first) &&
      first.length === 6 &&
      first[0] === 0 &&
      first[1] === 0 &&
      first[2] === 0 &&
      first[3] === 1 &&
      first[4] === 1 &&
      first[5] === 1;
    if (!isFullCube) return null;
  }
  if (name.endsWith("_slab")) {
    return blockPropertiesOf(block)?.type === "double" ? name : null;
  }
  return NON_SUFFOCATING_BED_CEILING_RE.test(name) ? null : name;
}

function withinBedHalfSleepReach(
  feet: MinecraftActionVec3,
  cell: MinecraftBlockPosition
): boolean {
  return (
    Math.abs(feet.x - (cell.x + 0.5)) <= 3 &&
    Math.abs(feet.y - cell.y) <= 2 &&
    Math.abs(feet.z - (cell.z + 0.5)) <= 3
  );
}

function bedNoChangeHint(
  bot: MinecraftActionBotView,
  blockName: string,
  position: MinecraftBlockPosition,
  afterReadback: Record<string, unknown> | null
): string {
  if (!blockName.endsWith("_bed")) return "";
  const reasons: string[] = [];
  const bed = resolveBedCells(bot, position, afterReadback);
  if (isBedOccupied(afterReadback) || isBedOccupied(bed.headReadback)) {
    reasons.push("bed is already occupied");
  }
  const headAboveRead = readBlock(bot, { x: bed.head.x, y: bed.head.y + 1, z: bed.head.z });
  const headAboveBlocker =
    headAboveRead.status === "observed" ? isBedSuffocatingBlock(headAboveRead.block) : null;
  if (bed.foot !== null) {
    const footAboveRead = readBlock(bot, { x: bed.foot.x, y: bed.foot.y + 1, z: bed.foot.z });
    const footAboveBlocker =
      footAboveRead.status === "observed" ? isBedSuffocatingBlock(footAboveRead.block) : null;
    if (headAboveBlocker !== null && footAboveBlocker !== null) {
      reasons.push(`bed is obstructed above (head: ${headAboveBlocker}, foot: ${footAboveBlocker})`);
    }
  } else if (headAboveBlocker !== null) {
    reasons.push(`bed is obstructed above (${headAboveBlocker})`);
  }
  const feet = selfPosition(bot);
  const headCenterX = bed.head.x + 0.5;
  const headCenterZ = bed.head.z + 0.5;
  if (
    feet !== null &&
    !withinBedHalfSleepReach(feet, bed.head) &&
    (bed.foot === null || !withinBedHalfSleepReach(feet, bed.foot))
  ) {
    const distHead = distance(feet, { x: headCenterX, y: bed.head.y, z: headCenterZ });
    const nearestDist =
      bed.foot === null
        ? distHead
        : Math.min(distHead, distance(feet, { x: bed.foot.x + 0.5, y: bed.foot.y, z: bed.foot.z + 0.5 }));
    reasons.push(
      `bed is ${nearestDist.toFixed(1)}m away (Minecraft requires standing within 3 blocks horizontally and 2 vertically to sleep)`
    );
  }
  if (isRecord(bot.entities)) {
    let nearestHostile: { name: string; dist: number } | null = null;
    for (const entity of Object.values(bot.entities)) {
      if (!isRecord(entity) || entity === bot.entity || entity.isValid === false) continue;
      const hostile =
        entity.type === "hostile" ||
        entity.kind === "Hostile mobs" ||
        entity.category === "Hostile mobs";
      if (!hostile) continue;
      const entityPos = vec3Of(entity.position);
      if (entityPos === null) continue;
      const rawWidth = finiteNumber(entity.width);
      const rawHeight = finiteNumber(entity.height);
      const halfWidth = rawWidth !== null && rawWidth > 0 ? rawWidth / 2 : 0.3;
      const entityHeight = rawHeight !== null && rawHeight > 0 ? rawHeight : 1.95;
      // Match vanilla 1.20.1 ServerPlayer.startSleepInBed AABB intersection centered on the bed head.
      const intersectsMonsterBox =
        entityPos.x + halfWidth > headCenterX - 8 &&
        entityPos.x - halfWidth < headCenterX + 8 &&
        entityPos.y + entityHeight > bed.head.y - 5 &&
        entityPos.y < bed.head.y + 5 &&
        entityPos.z + halfWidth > headCenterZ - 8 &&
        entityPos.z - halfWidth < headCenterZ + 8;
      if (!intersectsMonsterBox) continue;
      const dist = distance(entityPos, { x: headCenterX, y: bed.head.y, z: headCenterZ });
      if (nearestHostile === null || dist < nearestHostile.dist) {
        nearestHostile = { name: entityNameOf(entity) ?? "hostile", dist };
      }
    }
    if (nearestHostile !== null) {
      reasons.push(
        `hostile mob within 8m of bed (nearest: ${nearestHostile.name} at ${nearestHostile.dist.toFixed(1)}m; Minecraft prevents sleeping while monsters are nearby)`
      );
    }
  }
  const timeView = bot as unknown as {
    time?: { timeOfDay?: unknown };
    isRaining?: unknown;
    thunderState?: unknown;
  };
  const rawTimeOfDay = isRecord(timeView.time) ? finiteNumber(timeView.time.timeOfDay) : null;
  const thundering = (finiteNumber(timeView.thunderState) ?? 0) > 0;
  if (rawTimeOfDay !== null && !thundering) {
    const tick = ((rawTimeOfDay % 24000) + 24000) % 24000;
    const raining = timeView.isRaining === true;
    const canSleepTime = raining
      ? tick >= 12010 && tick <= 23991
      : tick >= 12542 && tick <= 23459;
    if (!canSleepTime) {
      reasons.push(
        `daytime (timeOfDay=${Math.round(tick)}; Minecraft only allows sleeping at night or during thunderstorms; daytime bed use only sets/keeps respawn point)`
      );
    }
  }
  return reasons.length > 0 ? ` (${reasons.join("; ")})` : "";
}

function handExpectedEffect(itemName: string | null) {
  return Object.freeze({
    kind: "equipment.hand",
    target: "hand",
    expected: itemName,
  });
}

/**
 * A preparation that may have written but did not settle. The hand readback
 * is preserved and the action is not reported as a zero-effect cancellation.
 */
function observedHandName(hand: ReturnType<typeof handEffect>): string | null {
  const observed = hand.observed;
  return isRecord(observed) && typeof observed.name === "string" ? observed.name : null;
}

function preparationInterrupted(
  execution: MinecraftActionExecution,
  itemName: string | null,
  invoked: boolean,
  summary: string,
  details: {
    readonly expectedEffects?: MinecraftActionOutcome["expectedEffects"];
    readonly observedBefore?: MinecraftActionOutcome["observedEffects"][number];
    readonly evidenceRefs?: readonly string[];
  } = {}
): MinecraftActionOutcome {
  const hand = handEffect(execution);
  // A preparation that was never invoked has no hand effect. An invoked
  // preparation is only known when the observed hand already matches the
  // requested state; otherwise the server may still apply it.
  const expectedName = observedHandName(hand);
  const effectsKnown = !invoked || expectedName === itemName;
  return Object.freeze({
    status: "cancelled",
    sdkOutcome: invoked ? "unknown" : "not_invoked",
    observedOutcome: effectsKnown ? "not_observed" : "unknown",
    stopReason: interruptionCause(execution),
    expectedEffects: details.expectedEffects ?? Object.freeze([handExpectedEffect(itemName)]),
    observedEffects: Object.freeze([
      ...(details.observedBefore === undefined ? [] : [details.observedBefore]),
      hand,
    ]),
    effectsKnown,
    attribution: effectsKnown ? "not_observed" : "unknown",
    evidenceRefs:
      details.evidenceRefs ?? Object.freeze([`readback:${execution.actionId}:hand`]),
    diagnostics: invoked
      ? Object.freeze(["the preparation call was interrupted; the hand may have changed"])
      : undefined,
    summary,
  });
}

/**
 * A preparation call already returned, but the requested hand state was not
 * confirmed. It must not be reported as a pure pre-dispatch rejection: the
 * call may have written `held_item_slot` or moved a stack.
 */
function preparationUnconfirmed(
  execution: MinecraftActionExecution,
  itemName: string | null,
  handKnown: boolean,
  invoked: boolean,
  summary: string,
  stopReason?: string
): MinecraftActionOutcome {
  const hand = handEffect(execution);
  return Object.freeze({
    status: handKnown ? "failed" : "unknown",
    sdkOutcome: invoked ? "returned" : "not_invoked",
    observedOutcome: handKnown ? "not_observed" : "unknown",
    stopReason:
      stopReason ??
      (itemName === null ? "empty_hand_unavailable" : "item_equip_unconfirmed"),
    expectedEffects: Object.freeze([handExpectedEffect(itemName)]),
    observedEffects: Object.freeze([hand]),
    effectsKnown: handKnown,
    attribution: handKnown ? "not_observed" : "unknown",
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:hand`]),
    diagnostics: Object.freeze([
      "the preparation call returned but the requested hand state was not confirmed",
    ]),
    summary,
  });
}

function reusableHeld(
  held: MinecraftActionBotItem | null,
  target: MinecraftActionBotItem,
  slot: number | undefined
): boolean {
  if (held === null || !sameItemIdentity(held, target)) return false;
  if (slot !== undefined && isHotbarSlot(slot)) {
    // A hotbar selection is bound by the slot itself, not by a count that a
    // malformed or lagging model may not expose.
    return itemSlotOf(held) === slot;
  }
  // A same-name stack with a different count is a different stack, even when
  // its remaining identity fields agree. Unreadable counts stay unknown
  // rather than being treated as a match or a mismatch.
  const heldCount = itemCountOf(held);
  const targetCount = itemCountOf(target);
  if (heldCount !== null && targetCount !== null && heldCount !== targetCount) {
    return false;
  }
  return true;
}

async function ensureNoOpenContainerWindow(
  execution: MinecraftActionExecution,
  operation: string,
  options?: {
    readonly allowOccupiedCursorWhenClosed?: boolean;
    readonly onCloseInvoked?: () => void;
  }
): Promise<boolean> {
  const bot = execution.bot;
  const open = bot.currentWindow;
  if (
    !(options?.allowOccupiedCursorWhenClosed === true && (open === null || open === undefined))
  ) {
    requireEmptyCursor(bot, operation);
  }
  if (open === null || open === undefined) return false;
  let invoked = false;
  const onInvoked = () => {
    invoked = true;
    options?.onCloseInvoked?.();
  };
  let closeError: unknown = null;
  if (typeof bot.closeWindow === "function") {
    try {
      await raceWithSignal(
        () => execution.runSdk(() => Promise.resolve(bot.closeWindow?.(open))),
        execution.signal,
        onInvoked
      );
      if (isRecord(open) && typeof open.emit === "function") {
        try {
          (open.emit as (event: string) => unknown)("close");
        } catch {
          // Best-effort listener cleanup.
        }
      }
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) throw error;
      closeError = error;
    }
  } else if (isRecord(open) && typeof open.close === "function") {
    try {
      await raceWithSignal(
        () => execution.runSdk(() => Promise.resolve((open.close as () => unknown)())),
        execution.signal,
        onInvoked
      );
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) throw error;
      closeError = error;
    }
  }
  if (bot.currentWindow !== null && bot.currentWindow !== undefined) {
    const detail = closeError === null ? "" : ` (${describeError(closeError)})`;
    reject(
      "window_already_open",
      `a container window is already open and could not be closed before ${operation}${detail}`
    );
  }
  return invoked;
}

function canAtomicHotbarSwap(
  bot: MinecraftActionBotView,
  sourceSlot: number
): boolean {
  if (sourceSlot < 9 || sourceSlot > 35) return false;
  if (bot.currentWindow !== null && bot.currentWindow !== undefined) return false;
  if (
    typeof bot.clickWindow !== "function" ||
    typeof bot.updateHeldItem !== "function"
  ) {
    return false;
  }
  const quickBarSlot = finiteNumber(bot.quickBarSlot);
  if (
    quickBarSlot === null ||
    !Number.isInteger(quickBarSlot) ||
    quickBarSlot < 0 ||
    quickBarSlot > 8
  ) {
    return false;
  }
  const slots = isRecord(bot.inventory) && Array.isArray(bot.inventory.slots)
    ? (bot.inventory.slots as readonly unknown[])
    : null;
  return slots !== null && slots.length >= 45;
}

/**
 * Swaps a main-inventory slot (9..35) directly into the hotbar using Minecraft
 * mode-2 number-key click. Unlike Mineflayer's `bot.equip` -> `moveSlotItem`
 * (three mode-0 clicks through `selectedItem`), mode 2 is a single atomic packet
 * that never touches the window cursor and cannot strand items on `selectedItem`.
 */
async function swapMainSlotToHandAtomically(
  bot: MinecraftActionBotView,
  sourceSlot: number
): Promise<void> {
  const quickBarSlot = finiteNumber(bot.quickBarSlot) as number;
  const slots = (bot.inventory as { readonly slots: readonly unknown[] }).slots;
  let targetHotbarIndex = quickBarSlot;
  if (typeof bot.setQuickBarSlot === "function") {
    for (let i = 0; i < 9; i += 1) {
      if (slots[36 + i] === null || slots[36 + i] === undefined) {
        targetHotbarIndex = i;
        break;
      }
    }
  }
  await Promise.resolve(bot.clickWindow?.(sourceSlot, targetHotbarIndex, 2));
  if (targetHotbarIndex !== quickBarSlot && typeof bot.setQuickBarSlot === "function") {
    bot.setQuickBarSlot(targetHotbarIndex);
  }
  bot.updateHeldItem?.();
}

function emptyHandHotbarSlot(
  items: readonly MinecraftActionBotItem[],
  pinnedSlot: number | undefined
): number | undefined {
  if (pinnedSlot !== undefined) {
    if (!isHotbarSlot(pinnedSlot)) {
      reject("invalid_input", "inventorySlot must be a hotbar slot (36–44) for an empty hand");
    }
    const occupied = items.find((item) => itemSlotOf(item) === pinnedSlot);
    if (occupied !== undefined) {
      reject("inventory_slot_not_empty", `inventorySlot ${pinnedSlot} contains ${String(occupied.name)}`);
    }
    return pinnedSlot;
  }
  for (let slot = HOTBAR_START; slot < HOTBAR_END; slot += 1) {
    if (!items.some((item) => itemSlotOf(item) === slot)) return slot;
  }
  return undefined;
}

function hasEmptyStorageSlot(items: readonly MinecraftActionBotItem[]): boolean {
  const slots = new Set(items.map(itemSlotOf).filter((slot) => slot !== null && slot >= 9 && slot < HOTBAR_END));
  return slots.size < HOTBAR_END - 9;
}

function canUnequipMainHand(
  bot: MinecraftActionBotView,
  items: readonly MinecraftActionBotItem[],
  pinnedSlot: number | undefined
): boolean {
  // Mineflayer unequip selects the first free hotbar slot when one is available.
  return typeof bot.unequip === "function" &&
    (pinnedSlot === undefined || emptyHandHotbarSlot(items, undefined) === pinnedSlot);
}

function assertEmptyMainHandPreflight(
  bot: MinecraftActionBotView,
  items: readonly MinecraftActionBotItem[],
  hotbarSlot: number | undefined,
  pinnedSlot: number | undefined,
  unavailableReason: "unsupported" | "empty_hand_unavailable",
  fullInventoryHint?: string
): void {
  if (hotbarSlot !== undefined && typeof bot.setQuickBarSlot === "function") return;
  if (!canUnequipMainHand(bot, items, pinnedSlot)) {
    reject(unavailableReason, "the transport cannot empty the main hand as requested");
  }
  // With all 36 storage slots occupied, Mineflayer's fallback tosses the held stack.
  if (hotbarSlot === undefined && !hasEmptyStorageSlot(items)) {
    const suffix = fullInventoryHint ? ` (${fullInventoryHint})` : "";
    reject(
      unavailableReason === "unsupported" ? "inventory_full" : "empty_hand_unavailable",
      `all main inventory and hotbar slots are occupied; the held item cannot be stored${suffix}`
    );
  }
}

async function emptyMainHand(
  execution: MinecraftActionExecution,
  items: readonly MinecraftActionBotItem[],
  hotbarSlot: number | undefined,
  pinnedSlot: number | undefined,
  onInvoked: () => void
): Promise<void> {
  const { bot } = execution;
  const canSwitch = hotbarSlot !== undefined && typeof bot.setQuickBarSlot === "function";
  if (canSwitch) {
    await raceWithSignal(
      () => execution.runSdk(() => Promise.resolve(bot.setQuickBarSlot?.(hotbarSlot - HOTBAR_START))),
      execution.signal,
      onInvoked
    );
    const hand = handReadback(bot);
    if (hand.known && hand.item === null && (pinnedSlot === undefined || bot.quickBarSlot === pinnedSlot - HOTBAR_START)) {
      return;
    }
  }

  if (!canUnequipMainHand(bot, items, pinnedSlot) ||
      (hotbarSlot === undefined && !hasEmptyStorageSlot(items))) return;
  await raceWithSignal(
    () => execution.runSdk(() => Promise.resolve(bot.unequip?.("hand"))),
    execution.signal,
    onInvoked
  );
}

export async function prepareHeldItem(
  execution: MinecraftActionExecution,
  itemName: string | null,
  inventorySlot: number | undefined,
  unconfirmedStopReason?: string,
  emptyHandFullHint?: (heldItemName: string | null) => string | undefined,
  missingItemHint = ""
): Promise<
  | {
      readonly kind: "ready";
      readonly resourceBefore: ReturnType<typeof countSignature>;
      /** True when preparation itself performed a game write. */
      readonly preparedWrite: boolean;
    }
  | { readonly kind: "outcome"; readonly outcome: MinecraftActionOutcome }
> {
  const bot = execution.bot;
  const slot = validateInventorySlot(inventorySlot);
  const items = inventoryItems(bot);
  if (items === null) reject("inventory_unreadable", "the inventory cannot be read");
  let preparedWrite = false;

  if (itemName === null) {
    const before = handReadback(bot);
    if (!before.known) reject("hand_unreadable", "the main hand cannot be read");
    const hotbarSlot = emptyHandHotbarSlot(items, slot);
    const needsEmptying = before.item !== null || (slot !== undefined && bot.quickBarSlot !== slot - HOTBAR_START);
    if (needsEmptying) {
      assertEmptyMainHandPreflight(
        bot,
        items,
        hotbarSlot,
        slot,
        "empty_hand_unavailable",
        emptyHandFullHint?.(before.item?.name ?? null)
      );
    }
    try {
      if (
        await ensureNoOpenContainerWindow(
          execution,
          before.item !== null ? "emptying the main hand" : "preparing the main hand"
        )
      ) {
        preparedWrite = true;
      }
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) {
        return {
          kind: "outcome",
          outcome: preparationInterrupted(
            execution,
            null,
            true,
            "the interaction was interrupted while closing an open window"
          ),
        };
      }
      throw error;
    }
    if (needsEmptying) {
      let invoked = false;
      let sdkError: unknown = null;
      try {
        await emptyMainHand(execution, items, hotbarSlot, slot, () => {
          invoked = true;
        });
      } catch (error) {
        if (error instanceof MinecraftActionInterruption) {
          return {
            kind: "outcome",
            outcome: preparationInterrupted(
              execution,
              null,
              preparedWrite || invoked,
              "the interaction was interrupted while the hand was being emptied"
            ),
          };
        }
        sdkError = error;
      }
      const after = handReadback(bot);
      if (!after.known || after.item !== null || sdkError !== null ||
          (slot !== undefined && bot.quickBarSlot !== slot - HOTBAR_START)) {
        const unconfirmed = preparationUnconfirmed(
          execution,
          null,
          after.known,
          preparedWrite || invoked,
          sdkError === null
            ? slot === undefined
              ? "the main hand could not be confirmed empty"
              : `the main hand could not be confirmed empty in slot ${slot}`
            : `the main hand could not be confirmed empty (${describeError(sdkError)})`,
          unconfirmedStopReason
        );
        return {
          kind: "outcome",
          outcome: sdkError === null ? unconfirmed : {
            ...unconfirmed,
            status: "unknown",
            sdkOutcome: "threw",
            observedOutcome: "unknown",
            stopReason: "sdk_error",
            effectsKnown: false,
            attribution: "unknown",
            diagnostics: Object.freeze([describeError(sdkError)]),
          },
        };
      }
      preparedWrite = preparedWrite || invoked;
    }
    return { kind: "ready", resourceBefore: countSignature(bot), preparedWrite };
  }

  const matchingHint = (reason: string) => {
    const matching = items.filter((item) => item.name === itemName);
    const slotMismatchOrEmpty = reason === "inventory_slot_mismatch" || reason === "inventory_slot_empty";
    if (matching.length === 0) {
      return slotMismatchOrEmpty ? ` (no matching stacks in inventory)${missingItemHint}` : "";
    }
    const matchingSlots = matching.map(itemSlotOf).filter((slot) => slot !== null);
    if (matchingSlots.length === 0) return " (matching stacks have no readable inventory slots)";
    const slotList = ` (matching stacks in slots: ${matchingSlots.join(", ")})`;
    if (!slotMismatchOrEmpty) return slotList;
    if (matching.length === 1) {
      return ` (pass inventorySlot ${matchingSlots[0]} or omit inventorySlot because only that slot matches)`;
    }
    const heldHint = heldItemName(bot) === itemName
      ? " or omit inventorySlot to use the matching stack already held in the main hand"
      : "";
    return `${slotList}. Pass one as inventorySlot${heldHint}.`;
  };

  let target: MinecraftActionBotItem | null = null;
  if (slot !== undefined) {
    const found = findInventoryItem(bot, itemName, slot);
    if ("reason" in found) {
      reject(
        found.reason,
        `cannot use ${itemName}: ${found.reason}${matchingHint(found.reason)}`
      );
    }
    target = found.item;
  } else if (!items.some((item) => item.name === itemName)) {
    reject("missing_item", `the inventory does not contain ${itemName}${missingItemHint}`);
  }

  const read = handReadback(bot);
  if (!read.known) reject("hand_unreadable", "the main hand cannot be read");
  const held = read.item;
  const alreadyHeld =
    held !== null &&
    held.name === itemName &&
    (slot === undefined || target === null || reusableHeld(held, target, slot));

  let resolvedSlot: number | null = null;
  if (!alreadyHeld) {
    if (slot === undefined) {
      const matching = items.filter((item) => item.name === itemName);
      const candidate = selectUnambiguousStack(matching);
      const candidateSlot = candidate === null ? null : itemSlotOf(candidate);
      if (candidate === null || candidateSlot === null) {
        reject(
          "inventory_slot_required",
          `switching to ${itemName} requires an explicit inventorySlot${matchingHint("inventory_slot_required")}`
        );
      }
      target = candidate;
      resolvedSlot = candidateSlot;
    } else {
      resolvedSlot = slot;
    }
  }
  // Selecting an already-on-hotbar slot (or keeping the held item) with no
  // container window open never clicks a window or touches the cursor.
  const allowOccupiedCursorWhenClosed =
    alreadyHeld || (resolvedSlot !== null && isHotbarSlot(resolvedSlot));
  try {
    if (
      await ensureNoOpenContainerWindow(execution, "preparing the held item", {
        allowOccupiedCursorWhenClosed,
      })
    ) {
      preparedWrite = true;
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      return {
        kind: "outcome",
        outcome: preparationInterrupted(
          execution,
          itemName,
          true,
          "the interaction was interrupted while closing an open window"
        ),
      };
    }
    throw error;
  }
  if (alreadyHeld) {
    return { kind: "ready", resourceBefore: countSignature(bot), preparedWrite };
  }
  const resolvedSourceSlot = resolvedSlot as number;
  const itemToEquip = target as MinecraftActionBotItem;
  const itemIdentity = itemIdentityOf(itemToEquip);
  // `sameItemIdentity` already requires exact equality of name, type, metadata,
  // nbtHash (including Damage/enchants/customName), durabilityUsed, and
  // maxDurability. Two main-inventory stacks with identical itemIdentity (and
  // no conflicting hotbar match) are bit-for-bit interchangeable copies (e.g.
  // two unused 131/131 stone_pickaxes with { Damage: 0 } NBT).
  const isFungibleStack = itemIdentity !== null;
  let allowFungibleMainInventoryCopy = false;
  let invoked = false;
  try {
    if (!isHotbarSlot(resolvedSourceSlot)) {
      // Equipping from the main inventory may move the requested stack into
      // the hotbar. Require a unique identity for non-fungible items or when
      // an identical stack already exists on the hotbar; allow identical
      // fungible main-inventory stacks so the Agent is not deadlocked.
      const sameIdentity = items.filter((item) =>
        sameItemIdentity(item, itemToEquip)
      );
      if (sameIdentity.length > 1) {
        const sameSlots = sameIdentity
          .map((item) => itemSlotOf(item))
          .filter((s): s is number => s !== null);
        const hotbarMatches = sameSlots.filter((s) => isHotbarSlot(s));
        if (!isFungibleStack) {
          const slotHint =
            hotbarMatches.length > 0
              ? ` (identical stack on hotbar at slot(s): ${hotbarMatches.join(", ")}; specify a hotbar inventorySlot directly)`
              : sameSlots.length > 0
                ? ` (identical stacks in slots: ${sameSlots.join(", ")})`
                : "";
          reject(
            "ambiguous_stack_identity",
            `slot ${resolvedSourceSlot} shares an identical stack with another inventory slot; the moved stack cannot be tracked${slotHint}`
          );
        }
        allowFungibleMainInventoryCopy = true;
      }
    }
    // For a hotbar source the locked SDK changes the selected slot and writes
    // `held_item_slot`; for a main-inventory source prefer atomic mode-2 swap
    // when available so the cursor (`selectedItem`) is never touched.
    const useAtomicSwap = canAtomicHotbarSwap(bot, resolvedSourceSlot);
    await raceWithSignal(
      () =>
        execution.runSdk(() =>
          useAtomicSwap
            ? swapMainSlotToHandAtomically(bot, resolvedSourceSlot)
            : Promise.resolve(bot.equip?.(itemToEquip, "hand"))
        ),
      execution.signal,
      () => {
        invoked = true;
      }
    );
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      return {
        kind: "outcome",
        outcome: preparationInterrupted(
          execution,
          itemName,
          preparedWrite || invoked,
          "the interaction was interrupted while the item was being equipped"
        ),
      };
    }
    throw error;
  }

  const confirmed = handReadback(bot);
  const confirmedItem = confirmed.known ? confirmed.item : null;
  const confirmedCount = itemCountOf(confirmedItem);
  const expectedCount = itemCountOf(itemToEquip);
  const countsAgree =
    confirmedCount === null ||
    expectedCount === null ||
    confirmedCount === expectedCount;
  const correct =
    confirmed.known &&
    confirmedItem !== null &&
    sameItemIdentity(confirmedItem, itemToEquip) &&
    (allowFungibleMainInventoryCopy || countsAgree) &&
    (!isHotbarSlot(resolvedSourceSlot) || itemSlotOf(confirmedItem) === resolvedSourceSlot);
  if (!correct) {
    return {
      kind: "outcome",
      outcome: preparationUnconfirmed(
        execution,
        itemName,
        confirmed.known,
        preparedWrite || invoked,
        `${itemName} was not confirmed in the main hand`,
        unconfirmedStopReason
      ),
    };
  }
  if (!isHotbarSlot(resolvedSourceSlot) && !allowFungibleMainInventoryCopy) {
    // The requested stack must have moved; a same-identity copy at the
    // original slot would make the binding ambiguous.
    const stillThere = findItemAtSlot(bot, resolvedSourceSlot);
    if (stillThere !== null && sameItemIdentity(stillThere, itemToEquip)) {
      return {
        kind: "outcome",
        outcome: preparationUnconfirmed(
          execution,
          itemName,
          true,
          preparedWrite || invoked,
          `${itemName} was confirmed in the hand but the source slot still reports it`,
          unconfirmedStopReason
        ),
      };
    }
  }
  return {
    kind: "ready",
    resourceBefore: countSignature(bot),
    preparedWrite: preparedWrite || invoked,
  };
}

function entityCenter(entity: unknown): { x: number; y: number; z: number } | null {
  const record = isRecord(entity) ? entity : null;
  if (!record) return null;
  const position = vec3Of(record.position);
  if (position === null) return null;
  const height = finiteNumber(record.height) ?? 1.8;
  return { x: position.x, y: position.y + height * 0.5, z: position.z };
}

export async function executeInteract(
  execution: MinecraftActionExecution,
  request: MinecraftInteractActionRequest,
  windowContext?: MinecraftWindowContext,
  recordFact?: MinecraftContainerFactSink
): Promise<MinecraftActionOutcome> {
  const target = request.target;
  if (!isRecord(target) || (target.kind !== "block" && target.kind !== "entity")) {
    reject("invalid_input", "target must be a block or entity target");
  }
  if (request.item !== null && (typeof request.item !== "string" || request.item.length === 0)) {
    reject("invalid_input", "item must be a non-empty item name or null");
  }
  if (
    request.item === null &&
    request.inventorySlot !== undefined
  ) {
    reject("invalid_input", "inventorySlot cannot be supplied with an empty-hand interaction");
  }
  assertTimeoutBound(request.timeoutMs, 10_000, "timeoutMs");
  const { bot } = execution;
  const expectedEffects: {
    kind: string;
    target: string;
    expected: unknown;
  }[] = [];

  if (target.kind === "block") {
    const position = requirePosition(target.position, "target.position");
    if (typeof bot.activateBlock !== "function") {
      reject("unsupported", "the transport does not support block interaction");
    }
    const read = readBlock(bot, position);
    if (read.status === "not_loaded") reject("target_not_loaded", `block (${cellKey(position)}) is not loaded`);
    if (read.status === "unknown") reject("target_unreadable", read.diagnostic);
    const name = blockNameOf(read.block);
    if (name === null) reject("target_unreadable", "the target block name is unknown");
    if (target.expectedBlock !== undefined && name !== target.expectedBlock) {
      reject(
        "target_mismatch",
        `block (${cellKey(position)}) is ${name}, expected ${target.expectedBlock}`
      );
    }
    const eye = selfEyePosition(bot);
    if (eye !== null && distance(eye, blockCenter(position)) > INTERACT_REACH) {
      reject("out_of_reach", `block (${cellKey(position)}) is beyond ${INTERACT_REACH} blocks`);
    }
    const blocker = containerOpenBlocker(bot, position, read.block);
    if (blocker !== null) {
      reject("container_blocked", formatContainerBlockedMessage(name, position, blocker));
    }
    // Delegate fluid container interactions (bucket pour/scoop or glass_bottle on
    // fluid) to executeUseItem so interact never hangs in activateBlock on fluids.
    if (
      request.item !== null &&
      (FLUID_POUR_BUCKETS[request.item] !== undefined ||
        ((request.item === "bucket" || request.item === "glass_bottle") &&
          FLUID_BLOCKS.has(name)))
    ) {
      return executeUseItem(execution, {
        item: request.item,
        ...(request.inventorySlot === undefined
          ? {}
          : { inventorySlot: request.inventorySlot }),
        target: {
          kind: "block",
          position,
          ...(target.expectedBlock === undefined
            ? {}
            : { expectedBlock: target.expectedBlock }),
        },
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
    }
    const abovePosition = { x: position.x, y: position.y + 1, z: position.z };
    const aboveBeforeRead = readBlock(bot, abovePosition);
    const aboveBeforeName =
      aboveBeforeRead.status === "observed" ? blockNameOf(aboveBeforeRead.block) : null;
    if (
      request.item !== null &&
      request.item.endsWith("_hoe") &&
      (name === "dirt" || name === "grass_block" || name === "dirt_path") &&
      aboveBeforeRead.status === "observed" &&
      (isSolidFluidSupport(aboveBeforeRead) ||
        (aboveBeforeName !== null && !AIR_BLOCKS.has(aboveBeforeName)))
    ) {
      reject(
        "blocked_above",
        `cannot till ${name} at (${cellKey(position)}): cell above (${cellKey(abovePosition)}) is occupied by ${aboveBeforeName ?? "solid"} (tilling requires air above); clear it first`
      );
    }
    if (request.item !== null && FARMLAND_CROP_ITEMS.has(request.item) && name !== "composter") {
      if (name !== "farmland") {
        reject(
          "not_plantable",
          `cannot plant ${request.item} on ${name} at (${cellKey(position)}): requires farmland (till dirt/grass_block with a hoe first, then plant on farmland with block.place at (${cellKey(abovePosition)}) support=(${cellKey(position)}) face="up")`
        );
      }
      if (
        aboveBeforeRead.status === "observed" &&
        aboveBeforeName !== null &&
        !AIR_BLOCKS.has(aboveBeforeName)
      ) {
        reject(
          "blocked_above",
          `cannot plant ${request.item} on farmland (${cellKey(position)}): cell above (${cellKey(abovePosition)}) is occupied by ${aboveBeforeName}`
        );
      }
    }
    if (request.item === null && BREAK_TO_HARVEST_CROP_BLOCKS.has(name)) {
      reject(
        "not_interactable",
        `right-clicking ${name} at (${cellKey(position)}) with an empty hand has no effect in Minecraft (break/mine crops with block.mine or block.gather to harvest them)`
      );
    }
    if (request.item !== null && isBoatItem(request.item) && FLUID_BLOCKS.has(name)) {
      reject(
        "not_interactable",
        `interact cannot place ${request.item} on ${name} at (${cellKey(position)}); use item.use with item="${request.item}" and target={ kind: "block", position: { x: ${position.x}, y: ${position.y}, z: ${position.z} } }`
      );
    }
    expectedEffects.push({
      kind: "block.identity",
      target: cellKey(position),
      expected: target.expectedBlock ?? name,
    });
    const beforeSignature = blockSignature(read.block);
    const beforeReadback = blockReadback(read.block);
    const adjacentBefore = [{
      position: abovePosition,
      direction: "above",
      signature: aboveBeforeRead.status === "observed" ? blockSignature(aboveBeforeRead.block) : null,
    }];
    if (name.endsWith("_door")) {
      const belowPosition = { ...position, y: position.y - 1 };
      const belowBeforeRead = readBlock(bot, belowPosition);
      if (belowBeforeRead.status === "observed" && blockNameOf(belowBeforeRead.block) === name) {
        adjacentBefore.push({
          position: belowPosition,
          direction: "below",
          signature: blockSignature(belowBeforeRead.block),
        });
      }
    }
    const observedBefore = Object.freeze({
      kind: "block.identity",
      target: cellKey(position),
      observed: beforeReadback,
      source: "readback" as const,
      observedAt: execution.now(),
    });

    execution.markStarted();
    execution.checkContext();
    const prepared = await prepareHeldItem(
      execution,
      request.item,
      request.inventorySlot,
      undefined,
      isHandAgnosticInteractBlock(name)
        ? (heldItemName) => {
            if (heldItemName === null) return undefined;
            if (Object.hasOwn(FLUID_POUR_BUCKETS, heldItemName) || FARMLAND_CROP_ITEMS.has(heldItemName)) {
              return `held ${heldItemName} cannot activate ${name} safely; free a slot or equip a non-fluid, non-seed item to interact with ${name}`;
            }
            return `interacting with ${name} does not require an empty hand; pass item="${heldItemName}" instead of emptyHand=true to activate it while keeping your held item`;
          }
        : undefined
    );
    if (prepared.kind === "outcome") return prepared.outcome;

    const currentBlock = readBlock(bot, position);
    if (
      currentBlock.status !== "observed" ||
      blockSignature(currentBlock.block) !== beforeSignature
    ) {
      const readbackKnown = currentBlock.status === "observed";
      return Object.freeze({
        status: "failed",
        sdkOutcome: "unknown",
        observedOutcome: readbackKnown ? "not_observed" : "unknown",
        stopReason: readbackKnown ? "stale_target" : "target_unreadable",
        expectedEffects: Object.freeze(expectedEffects),
        observedEffects: Object.freeze([observedBefore]),
        effectsKnown: readbackKnown,
        attribution: readbackKnown ? "not_observed" : "unknown",
        evidenceRefs: Object.freeze([`readback:${execution.actionId}:target_before_interact`]),
        summary: "interact did not activate: the target changed after the precheck",
      });
    }

    const botWindowView = bot as unknown as {
      currentWindow?: unknown;
      closeWindow?: (window: unknown) => unknown;
    };
    const beforeWindow = botWindowView.currentWindow ?? null;
    const isBedTarget = name.endsWith("_bed");
    const capturedServerMessages: CapturedInteractServerMessage[] = [];
    const capturedMessageIndex = new Map<string, number>();
    const serverFeedback: {
      bedRejection: { readonly stopReason: string; readonly message: CapturedInteractServerMessage } | null;
      respawnSetMessage: CapturedInteractServerMessage | null;
      unrecognizedActionBar: CapturedInteractServerMessage | null;
    } = {
      bedRejection: null,
      respawnSetMessage: null,
      unrecognizedActionBar: null,
    };

    const recordBedServerMessage = (
      channel: "action_bar" | "system",
      rawText: unknown,
      jsonMsg: unknown
    ): void => {
      const text = readServerMessageText(rawText) || readServerMessageText(jsonMsg);
      if (text.length === 0) return;
      const translate = readServerMessageTranslate(jsonMsg);
      const candidate: CapturedInteractServerMessage = {
        channel,
        text,
        translate,
        observedAt: execution.now(),
      };
      const rejectionReason = classifyBedRejection(candidate);
      const isRespawn = isRespawnPointSetMessage(candidate);
      if (channel === "system" && !isRespawn && rejectionReason === null) return;
      if (channel === "action_bar" && isIgnoredBedActionBarMessage(candidate)) return;

      const dedupeKey = `${channel}\0${text.toLowerCase()}`;
      const existingIndex = capturedMessageIndex.get(dedupeKey);
      let recorded = candidate;
      if (existingIndex !== undefined) {
        const existing = capturedServerMessages[existingIndex]!;
        if (existing.translate === null && candidate.translate !== null) {
          recorded = { ...existing, translate: candidate.translate };
          capturedServerMessages[existingIndex] = recorded;
        } else {
          return;
        }
      } else {
        capturedMessageIndex.set(dedupeKey, capturedServerMessages.length);
        capturedServerMessages.push(candidate);
      }

      const effectiveRejection = classifyBedRejection(recorded);
      if (effectiveRejection !== null && serverFeedback.bedRejection === null) {
        serverFeedback.bedRejection = { stopReason: effectiveRejection, message: recorded };
        if (
          serverFeedback.unrecognizedActionBar !== null &&
          serverFeedback.unrecognizedActionBar.text.toLowerCase() === recorded.text.toLowerCase()
        ) {
          serverFeedback.unrecognizedActionBar = null;
        }
      } else if (isRespawnPointSetMessage(recorded) && serverFeedback.respawnSetMessage === null) {
        serverFeedback.respawnSetMessage = recorded;
      } else if (
        channel === "action_bar" &&
        serverFeedback.bedRejection === null &&
        serverFeedback.unrecognizedActionBar === null
      ) {
        serverFeedback.unrecognizedActionBar = recorded;
      }
    };

    const onBedMessageStr = (rawMessage: unknown, msgPosition: unknown, jsonMsg: unknown): void => {
      if (msgPosition === "game_info") {
        recordBedServerMessage("action_bar", rawMessage, jsonMsg);
      } else if (msgPosition === "system") {
        recordBedServerMessage("system", rawMessage, jsonMsg);
      }
    };
    const onBedActionBar = (jsonMsg: unknown): void => {
      recordBedServerMessage("action_bar", jsonMsg, jsonMsg);
    };

    const attachBedListeners = isBedTarget && typeof bot.on === "function";
    if (attachBedListeners) {
      bot.on!("messagestr", onBedMessageStr);
      bot.on!("actionBar", onBedActionBar);
    }

    let interrupted: string | null = null;
    let sdkError: unknown = null;
    let activateInvoked = false;
    try {
      try {
        execution.checkContext();
        await raceWithSignal(
          () =>
            execution.runSdk(() => Promise.resolve(bot.activateBlock?.(currentBlock.block))),
          execution.signal,
          () => {
            activateInvoked = true;
          }
        );
      } catch (error) {
        if (error instanceof MinecraftActionInterruption) interrupted = interruptionCause(execution);
        else sdkError = error;
      }

      let itemConsumedAt: number | null = null;
      let bedRejectionAt: number | null = null;
      let respawnSetAt: number | null = null;
      try {
        await waitForCondition(
          execution,
          () => {
            const current = readBlock(bot, position);
            const currentWindow = botWindowView.currentWindow ?? null;
            if (currentWindow !== null && currentWindow !== beforeWindow) {
              return true;
            }
            if (
              current.status === "observed" &&
              blockSignature(current.block) !== beforeSignature
            ) {
              return true;
            }
            if (
              adjacentBefore.some(({ position: adjacent, signature }) => {
                if (signature === null) return false;
                const now = readBlock(bot, adjacent);
                return now.status === "observed" && blockSignature(now.block) !== signature;
              })
            ) {
              return true;
            }
            if (request.item !== null && prepared.resourceBefore !== null) {
              const consumed = countDelta(prepared.resourceBefore, countSignature(bot)).some(
                (change) => change.item === request.item && (change.delta ?? 0) < 0
              );
              if (consumed) {
                // Allow a short settle window for a paired block_change packet before concluding state stayed unchanged.
                itemConsumedAt ??= execution.now();
                if (execution.now() - itemConsumedAt >= 120) return true;
              }
            }
            if (serverFeedback.bedRejection !== null) {
              // Allow a short settle window for any paired Respawn point set or late block update.
              bedRejectionAt ??= execution.now();
              if (execution.now() - bedRejectionAt >= 80) return true;
            } else if (serverFeedback.respawnSetMessage !== null) {
              // Vanilla emits Respawn point set before checking time/monsters or setting occupied=true.
              respawnSetAt ??= execution.now();
              if (execution.now() - respawnSetAt >= 150) return true;
            }
            return false;
          },
          700
        );
      } catch (error) {
        if (!(error instanceof MinecraftActionInterruption)) throw error;
        interrupted ??= interruptionCause(execution);
      }
    } finally {
      if (attachBedListeners && typeof bot.removeListener === "function") {
        bot.removeListener("messagestr", onBedMessageStr);
        bot.removeListener("actionBar", onBedActionBar);
      }
    }
    const openedWindow = botWindowView.currentWindow ?? null;
    const windowOpened = openedWindow !== null && openedWindow !== beforeWindow;
    let containerSlotSummary: string | null = null;
    const windowType = windowTypeOf(openedWindow);
    if (windowOpened && windowContext !== undefined && windowType !== null &&
      (CONTAINER_WINDOW_TYPES.has(windowType) || ["minecraft:furnace", "minecraft:blast_furnace", "minecraft:smoker", "minecraft:brewing_stand"].includes(windowType))) {
      const syncBot = bot as typeof bot & { _syncWindow?: (window: unknown) => Promise<void> };
      const sync = syncBot.syncWindow ?? syncBot._syncWindow;
      let synced = true;
      if (typeof sync === "function") {
        try {
          await raceWithSignal(() => execution.runSdk(() => sync.call(bot, openedWindow)), execution.signal);
        } catch (error) {
          if (error instanceof MinecraftActionInterruption) interrupted ??= interruptionCause(execution);
          synced = false;
        }
      }
      if (synced && botWindowView.currentWindow === openedWindow && !execution.signal.aborted) {
        const snapshot = captureWindow(bot, windowContext, execution.now());
        if (snapshot.inventoryStart > 0) {
          const partnerPosition =
            snapshot.inventoryStart === DOUBLE_CHEST_SLOT_COUNT
              ? findDoubleChestPartnerPosition(bot, position, currentBlock.block, name)
              : undefined;
          recordFact?.({
            snapshot,
            target: { position, expectedBlock: name },
            blockName: name,
            ...(partnerPosition === undefined ? {} : { partnerPosition }),
            context: windowContext,
          });
          containerSlotSummary = summarizeContainerSlots(snapshot);
        }
      }
    }
    if (windowOpened && typeof botWindowView.closeWindow === "function") {
      try {
        execution.runCleanup(["close_window"], () =>
          botWindowView.closeWindow?.(openedWindow)
        );
        if (isRecord(openedWindow) && typeof openedWindow.emit === "function") {
          (openedWindow.emit as (event: string) => unknown)("close");
        }
      } catch {
        // Best-effort cleanup so subsequent craft/furnace/container calls are not blocked.
      }
    }
    const afterRead = readBlock(bot, position);
    const afterBlock = afterRead.status === "observed" ? afterRead.block : null;
    const targetBlockChanged =
      afterRead.status === "observed" && blockSignature(afterBlock) !== beforeSignature;
    const adjacentChanges = adjacentBefore.flatMap(({ position: adjacent, direction, signature }) => {
      if (signature === null) return [];
      const read = readBlock(bot, adjacent);
      if (read.status !== "observed" || blockSignature(read.block) === signature) return [];
      return [{ position: adjacent, direction, block: read.block }];
    });
    const adjacentChange = adjacentChanges[0];
    const afterItems = countSignature(bot);
    const resourceChanges = countDelta(prepared.resourceBefore, afterItems);
    const requestedDelta =
      request.item === null
        ? undefined
        : resourceChanges.find((change) => change.item === request.item);
    const itemConsumed =
      afterRead.status === "observed" &&
      requestedDelta !== undefined &&
      (requestedDelta.delta ?? 0) < 0;
    const consumedCount = itemConsumed ? Math.abs(requestedDelta.delta ?? 0) : 0;
    const changed =
      targetBlockChanged || adjacentChange !== undefined || windowOpened || itemConsumed;
    const afterReadback = afterBlock === null ? null : blockReadback(afterBlock);
    const observedEffects = Object.freeze([
      observedBefore,
      ...(afterReadback === null
        ? []
        : [
            Object.freeze({
              kind: "block.identity",
              target: cellKey(position),
              observed: afterReadback,
              source: "readback" as const,
              observedAt: execution.now(),
            }),
          ]),
      ...adjacentChanges.map(({ position: adjacent, block }) => Object.freeze({
        kind: "block.identity",
        target: cellKey(adjacent),
        observed: blockReadback(block),
        source: "readback" as const,
        observedAt: execution.now(),
      })),
      ...(resourceChanges.length > 0
        ? [
            Object.freeze({
              kind: "inventory.delta",
              target: request.item ?? "empty-hand",
              observed: resourceChanges,
              source: "readback" as const,
              observedAt: execution.now(),
            }),
          ]
        : []),
      ...capturedServerMessages.map((msg) =>
        Object.freeze({
          kind: "server.message",
          target: cellKey(position),
          observed: Object.freeze({
            channel: msg.channel,
            text: msg.text,
            ...(msg.translate === null ? {} : { translate: msg.translate }),
          }),
          source: "event" as const,
          observedAt: msg.observedAt,
        })
      ),
    ]);
    const effectsKnown = afterRead.status === "observed";
    const resolvedBedRejection =
      !changed && interrupted === null && sdkError === null ? serverFeedback.bedRejection : null;
    const resolvedRespawnOnly =
      !changed &&
      interrupted === null &&
      sdkError === null &&
      resolvedBedRejection === null
        ? serverFeedback.respawnSetMessage
        : null;
    const confirmedEffect = changed || resolvedRespawnOnly !== null;
    const status = confirmedEffect
      ? "completed"
      : interrupted !== null
        ? "cancelled"
        : sdkError !== null || resolvedBedRejection !== null
          ? "failed"
          : "unknown";
    const composterSettlingHint =
      name === "composter" &&
      afterReadback !== null &&
      isRecord(afterReadback.properties) &&
      String(afterReadback.properties.level) === "7"
        ? "; composter is at level=7 and transitions to harvestable level=8 after ~1s"
        : "";
    const endPortalFrameEyeState =
      name === "end_portal_frame" && afterReadback !== null && isRecord(afterReadback.properties)
        ? readEndPortalFrameEyeState(afterReadback.properties)
        : null;
    const heldInteractItem =
      (heldItemName(bot) ?? request.item)?.replace(/^minecraft:/, "") ?? null;
    const endPortalFrameHint =
      endPortalFrameEyeState === true
        ? "; end_portal_frame already has eye=true (filled frames cannot accept another ender_eye)"
        : endPortalFrameEyeState === false && heldInteractItem !== "ender_eye"
          ? "; end_portal_frame has eye=false (requires holding ender_eye to fill)"
          : "";
    const resolvedUnrecognizedActionBar =
      !confirmedEffect && resolvedBedRejection === null ? serverFeedback.unrecognizedActionBar : null;
    return Object.freeze({
      status,
      sdkOutcome: activateInvoked
        ? sdkError !== null
          ? "threw"
          : interrupted === null
            ? "returned"
            : "unknown"
        : "not_invoked",
      observedOutcome: confirmedEffect ? "confirmed" : effectsKnown ? "not_observed" : "unknown",
      stopReason: confirmedEffect
        ? null
        : interrupted ??
          (sdkError !== null
            ? "sdk_error"
            : resolvedBedRejection !== null
              ? resolvedBedRejection.stopReason
              : "effect_unconfirmed"),
      expectedEffects: Object.freeze(expectedEffects),
      observedEffects,
      effectsKnown,
      attribution: confirmedEffect ? "exact_target_effect" : effectsKnown ? "not_observed" : "unknown",
      diagnostics: confirmedEffect ? afterEffectNote(interrupted, sdkError) : undefined,
      evidenceRefs: Object.freeze([
        `readback:${execution.actionId}:target_before`,
        `readback:${execution.actionId}:target_after`,
        ...(capturedServerMessages.length > 0
          ? [`event:${execution.actionId}:server_message`]
          : []),
      ]),
      resourceChanges,
      summary: targetBlockChanged
        ? `interact changed ${name} at (${cellKey(position)})${describeBlockChange(beforeReadback, afterReadback)}${bedSleepEnteredNote(name, beforeReadback, afterReadback)}${isBedTarget && serverFeedback.respawnSetMessage !== null ? "; respawn point set" : ""}`
        : adjacentChange !== undefined
          ? `interact changed (${cellKey(adjacentChange.position)}) ${adjacentChange.direction} ${name} at (${cellKey(position)}) to ${formatBlockLabelWithState(blockNameOf(adjacentChange.block) ?? "unknown", blockPropertiesOf(adjacentChange.block))}`
          : windowOpened
            ? `interact opened ${name} window at (${cellKey(position)}) and closed it${containerSlotSummary === null ? "" : `; ${containerSlotSummary}`} (${name === "brewing_stand" ? "use brewing.operate directly for brewing_stand operations" : "use craft.recipe / furnace.operate / item.transfer with top-level container: { position, expectedBlock } directly for station operations"})`
            : itemConsumed
              ? `interact consumed ${consumedCount}x ${request.item} on ${name} at (${cellKey(position)}) (block state unchanged at ${formatBlockLabelWithState(name, blockPropertiesOf(afterBlock))})`
              : resolvedBedRejection !== null
                ? `interact on ${name} at (${cellKey(position)}) rejected by server: "${resolvedBedRejection.message.text}"${serverFeedback.respawnSetMessage !== null ? " (respawn point set)" : ""}`
                : resolvedRespawnOnly !== null
                  ? `interact on ${name} at (${cellKey(position)}) confirmed server message: "${resolvedRespawnOnly.text}"${bedNoChangeHint(bot, name, position, afterReadback)}`
                  : `interact returned without an observed change at (${cellKey(position)})${
                      resolvedUnrecognizedActionBar !== null
                        ? ` (server action bar: "${resolvedUnrecognizedActionBar.text}")`
                        : ""
                    }${
                      bedNoChangeHint(bot, name, position, afterReadback) ||
                      composterSettlingHint ||
                      endPortalFrameHint ||
                      (() => {
                        const blocker = afterBlock === null ? null : containerOpenBlocker(bot, position, afterBlock);
                        return blocker === null ? "" : `; ${formatContainerBlockedMessage(name, position, blocker)}`;
                      })()
                    }`,
    });
  }

  const entityId = target.entityId;
  if (!Number.isInteger(entityId) || entityId < 0) {
    reject("invalid_input", "target.entityId must be a non-negative integer");
  }
  if (typeof bot.activateEntity !== "function") {
    reject("unsupported", "the transport does not support entity interaction");
  }
  const entity = findEntity(bot, entityId);
  if (entity === null || entity.isValid === false) {
    reject("entity_gone", `entity ${entityId} is not in the loaded entity collection`);
  }
  const name = entityNameOf(entity);
  if (target.expectedName !== undefined && name !== target.expectedName) {
    reject("target_mismatch", `entity ${entityId} is ${name ?? "unknown"}, expected ${target.expectedName}`);
  }
  const eye = selfEyePosition(bot);
  const center = entityCenter(entity);
  if (center === null) {
    reject("target_unreadable", `entity ${entityId} position is unknown`);
  }
  if (eye !== null && distance(eye, center) > INTERACT_REACH) {
    reject("out_of_reach", `entity ${entityId} is beyond ${INTERACT_REACH} blocks`);
  }
  expectedEffects.push({
    kind: "entity.interaction",
    target: `entity:${entityId}`,
    expected: request.item ?? "empty-hand",
  });
  const observedBefore = Object.freeze({
    kind: "entity.present",
    target: `entity:${entityId}`,
    observed: {
      entityId,
      name,
      position: vec3Of(entity.position),
    },
    source: "readback" as const,
    observedAt: execution.now(),
  });

  execution.markStarted();
  execution.checkContext();
  const prepared = await prepareHeldItem(execution, request.item, request.inventorySlot);
  if (prepared.kind === "outcome") return prepared.outcome;

  const currentEntity = findEntity(bot, entityId);
  const currentName = currentEntity === null ? null : entityNameOf(currentEntity);
  const currentCenter = currentEntity === null ? null : entityCenter(currentEntity);
  const currentEye = selfEyePosition(bot);
  const stillValid =
    currentEntity !== null &&
    currentEntity.isValid !== false &&
    (target.expectedName === undefined || currentName === target.expectedName) &&
    currentCenter !== null &&
    (currentEye === null || distance(currentEye, currentCenter) <= INTERACT_REACH);
  if (!stillValid) {
    return Object.freeze({
      status: "failed",
      sdkOutcome: "unknown",
      observedOutcome: "not_observed",
      stopReason:
        currentEntity === null || currentEntity.isValid === false
          ? "entity_gone"
          : "stale_target",
      expectedEffects: Object.freeze(expectedEffects),
      observedEffects: Object.freeze([observedBefore]),
      effectsKnown: true,
      attribution: "not_observed",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:entity_before_interact`]),
      summary: `interact did not activate entity ${entityId}: the target changed after the precheck`,
    });
  }

  const isPiglin = currentName?.trim().toLowerCase().replace(/^minecraft:/, "") === "piglin";
  const isPiglinBaby = isPiglin && isEntityBaby(currentEntity);
  const piglinOffHandBefore = isPiglin ? readEntityHandItemName(currentEntity, "off") : null;
  const beforeWindow = bot.currentWindow ?? null;
  let interrupted: string | null = null;
  let sdkError: unknown = null;
  let activateEntityInvoked = false;
  let windowOpened: boolean;
  let openedWindowType: string | null;
  let isMerchantWindow: boolean;
  let windowClosed = false;
  let merchantOffers: readonly MinecraftObservedMerchantOffer[] | null = null;
  const offerObserver = observeEntityInteractionOffers(execution);
  const leashObserver = observeEntityInteractionLeash(execution, entityId);
  try {
    try {
      execution.checkContext();
      await raceWithSignal(
        () => execution.runSdk(() => Promise.resolve(bot.activateEntity?.(currentEntity))),
        execution.signal,
        () => {
          activateEntityInvoked = true;
        }
      );
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) interrupted = interruptionCause(execution);
      else sdkError = error;
    }

    try {
      await waitForCondition(
        execution,
        () => {
          if (leashObserver.readChange() !== null) return true;
          const currentWindow = bot.currentWindow ?? null;
          if (currentWindow !== null && currentWindow !== beforeWindow) {
            return true;
          }
          const now = countSignature(bot);
          return inventorySignature(now) !== inventorySignature(prepared.resourceBefore);
        },
        700
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
    }
    const openedWindow = bot.currentWindow ?? null;
    windowOpened = openedWindow !== null && openedWindow !== beforeWindow;
    openedWindowType =
      windowOpened &&
      isRecord(openedWindow) &&
      typeof openedWindow.type === "string" &&
      openedWindow.type.length > 0
        ? openedWindow.type
        : null;
    isMerchantWindow = openedWindowType === "minecraft:merchant" || openedWindowType === "minecraft:villager";
    if (windowOpened && isMerchantWindow && interrupted === null) {
      try {
        merchantOffers = await offerObserver.readOffers(openedWindow);
      } catch (error) {
        if (!(error instanceof MinecraftActionInterruption)) throw error;
        interrupted ??= interruptionCause(execution);
      }
    }
    if (
      windowOpened &&
      !(
        isRecord(openedWindow) &&
        "selectedItem" in openedWindow &&
        openedWindow.selectedItem !== null &&
        openedWindow.selectedItem !== undefined
      ) &&
      typeof bot.closeWindow === "function"
    ) {
      try {
        execution.runCleanup(["close_window"], () =>
          bot.closeWindow?.(openedWindow)
        );
        if (isRecord(openedWindow) && typeof openedWindow.emit === "function") {
          (openedWindow.emit as (event: string) => unknown)("close");
        }
        windowClosed = bot.currentWindow === null || bot.currentWindow === undefined;
      } catch {
        // Best-effort cleanup so subsequent equip/toss/station calls are not blocked.
      }
    }
  } finally {
    leashObserver.dispose();
    offerObserver.dispose();
  }
  const leashChange = leashObserver.readChange();
  const afterItems = countSignature(bot);
  const resourceChanges = countDelta(prepared.resourceBefore, afterItems);
  const inventoryChanged =
    prepared.resourceBefore !== null &&
    afterItems !== null &&
    inventorySignature(afterItems) !== inventorySignature(prepared.resourceBefore);
  const leashChanged = leashChange !== null;
  const changed = inventoryChanged || windowOpened || leashChanged;
  const stillPresent = findEntity(bot, entityId);
  const piglinOffHandAfter = isPiglin && stillPresent !== null
    ? readEntityHandItemName(stillPresent, "off")
    : null;
  const observedEffects = Object.freeze([
    observedBefore,
    ...(leashChange !== null
      ? [
          Object.freeze({
            kind: "entity.leash",
            target: `entity:${entityId}`,
            observed:
              leashChange.kind === "attached"
                ? Object.freeze({ leashed: true, holderEntityId: leashChange.holderEntityId, leashedTo: leashChange.leashedTo })
                : Object.freeze({ leashed: false, holderEntityId: null }),
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
    ...(stillPresent === null
      ? [
          Object.freeze({
            kind: "entity.present",
            target: `entity:${entityId}`,
            observed: null,
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
    ...(windowOpened
      ? [
          Object.freeze({
            kind: "window.opened",
            target: `entity:${entityId}`,
            observed: openedWindowType ?? "window",
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
    ...(merchantOffers !== null
      ? [
          Object.freeze({
            kind: "merchant.offers",
            target: `entity:${entityId}`,
            observed: merchantOffers,
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
    ...(resourceChanges.length > 0
      ? [
          Object.freeze({
            kind: "inventory.delta",
            target: request.item ?? "empty-hand",
            observed: resourceChanges,
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
  ]);
  const effectsKnown = windowOpened || leashChanged || (prepared.resourceBefore !== null && afterItems !== null);
  const status = !effectsKnown
    ? "unknown"
    : changed
      ? "completed"
      : interrupted !== null
        ? "cancelled"
        : sdkError !== null
          ? "failed"
          : "unknown";
  const isMerchantEntity = isSupportedMerchantEntityName(name);
  const tradeGuidance = merchantOffers?.length === 0
    ? ""
    : " (use trade.offer with entityId, offerIndex, times, expectedOffer)";
  const merchantSummary = windowOpened && (isMerchantWindow || isMerchantEntity)
    ? `; ${summarizeMerchantOffers(merchantOffers)}${tradeGuidance}`
    : "";
  let piglinNote = "";
  if (isPiglin) {
    if (inventoryChanged && !windowOpened && !leashChanged && request.item === "gold_ingot") {
      piglinNote = ` (no window opened${piglinOffHandAfter === null ? "" : `; piglin offHand=${piglinOffHandAfter}`})`;
    } else if (!changed && interrupted === null && sdkError === null) {
      const offHandObserved = piglinOffHandAfter ?? piglinOffHandBefore;
      if (request.item === null) {
        piglinNote = " (piglin does not open a merchant window; bartering has no GUI and uses gold_ingot)";
      } else if (isPiglinBaby) {
        piglinNote = ` (baby piglin does not accept right-clicked ${request.item} for bartering; no window opened)`;
      } else if (offHandObserved !== null) {
        piglinNote = ` (piglin already holds ${offHandObserved} in off-hand and did not accept ${request.item}; no window opened)`;
      } else if (request.item !== "gold_ingot") {
        piglinNote = " (piglin only accepts gold_ingot for right-click bartering; no window opened)";
      } else {
        piglinNote = " (piglin did not accept gold_ingot; adult piglins ignore right-clicked gold_ingot while admiring, on cooldown, aggravated, or fleeing, and bartering opens no window)";
      }
    }
  }
  const normalizedName = name?.trim().toLowerCase().replace(/^minecraft:/, "");
  const noMerchantWindow = !changed && interrupted === null && sdkError === null && isMerchantEntity
    ? ` (${normalizedName} did not open a merchant window${normalizedName === "villager"
        ? "; unemployed, nitwit, or baby villagers expose no trades"
        : ""})`
    : "";
  return Object.freeze({
    status,
    sdkOutcome: activateEntityInvoked
      ? sdkError !== null
        ? "threw"
        : interrupted === null
          ? "returned"
          : "unknown"
      : "not_invoked",
    observedOutcome: !effectsKnown ? "unknown" : changed ? "confirmed" : "not_observed",
    stopReason: !effectsKnown
      ? "readback_unknown"
      : changed
        ? null
        : interrupted ?? (sdkError === null ? "effect_unconfirmed" : "sdk_error"),
    expectedEffects: Object.freeze(expectedEffects),
    observedEffects,
    effectsKnown,
    attribution:
      (windowOpened && !inventoryChanged) || leashChanged
        ? "exact_target_effect"
        : inventoryChanged
          ? "observed_but_unattributed"
          : "not_observed",
    diagnostics: changed ? afterEffectNote(interrupted, sdkError) : undefined,
    evidenceRefs: Object.freeze([
      `readback:${execution.actionId}:entity_before`,
      `readback:${execution.actionId}:inventory_after`,
      ...(windowOpened ? [`readback:${execution.actionId}:window_after`] : []),
      ...(leashChanged ? [`readback:${execution.actionId}:leash_after`] : []),
    ]),
    resourceChanges,
    summary: windowOpened
      ? `interact opened ${openedWindowType ?? "entity"} window on entity ${entityId} ${
          windowClosed ? "and closed it" : "(window remains open)"
        }${merchantSummary}`
      : leashChange?.kind === "attached"
        ? `interact attached ${request.item ?? "lead"} to ${currentName ?? "entity"} (entity ${entityId}; leashed_to=${leashChange.leashedTo})`
        : leashChange?.kind === "detached"
          ? `interact detached lead from ${currentName ?? "entity"} (entity ${entityId}; unleashed)`
          : inventoryChanged
            ? `interact used ${request.item ?? "an empty hand"} on entity ${entityId}${piglinNote}`
            : `interact returned without an observed effect on entity ${entityId}${noMerchantWindow}${piglinNote}`,
  });
}

const FLUID_BLOCKS: ReadonlySet<string> = new Set(["water", "lava"]);
const FLUID_POUR_BUCKETS: Readonly<Record<string, "water" | "lava">> = Object.freeze({
  water_bucket: "water",
  lava_bucket: "lava",
});
const FLUID_SCOOP_RESULT: Readonly<Record<string, "water_bucket" | "lava_bucket">> = Object.freeze({
  water: "water_bucket",
  lava: "lava_bucket",
});

function readHeldDurability(bot: MinecraftActionBotView): number | null {
  const held = bot.heldItem;
  if (!isRecord(held)) return null;
  if (typeof held.durabilityUsed === "number" && Number.isFinite(held.durabilityUsed)) {
    return held.durabilityUsed;
  }
  const nbt = held.nbt;
  if (isRecord(nbt) && isRecord(nbt.value) && isRecord(nbt.value.Damage)) {
    const damage = nbt.value.Damage.value;
    if (typeof damage === "number" && Number.isFinite(damage)) {
      return damage;
    }
  }
  return null;
}

function observedFluidSourceHint(
  bot: MinecraftActionBotView,
  eye: MinecraftActionVec3 | null,
  fluid: string
): string {
  if (eye === null || typeof bot.blockAt !== "function") return "";
  const { readName, readRaw } = createSnapshotBlockCache(
    bot, Math.floor(eye.x), Math.floor(eye.y), Math.floor(eye.z)
  );
  const candidates: Array<{ position: MinecraftBlockPosition; range: number }> = [];
  for (let x = Math.floor(eye.x - INTERACT_REACH); x <= eye.x + INTERACT_REACH; x += 1) {
    for (let y = Math.floor(eye.y - INTERACT_REACH); y <= eye.y + INTERACT_REACH; y += 1) {
      for (let z = Math.floor(eye.z - INTERACT_REACH); z <= eye.z + INTERACT_REACH; z += 1) {
        const position = { x, y, z };
        const range = distance(eye, blockCenter(position));
        if (range > INTERACT_REACH || readName(x, y, z) !== fluid) continue;
        if (readFluidLevel(readRaw(x, y, z)) === 0) candidates.push({ position, range });
      }
    }
  }
  candidates.sort((a, b) => a.range - b.range);
  const visible: string[] = [];
  for (const { position } of candidates) {
    if (!isFluidVisuallyObserved(readName, eye, position)) continue;
    visible.push(`(${cellKey(position)})`);
    if (visible.length === 3) break;
  }
  return visible.length > 0
    ? `; observed ${fluid} source(s) within reach: ${visible.join(", ")}`
    : `; no observed ${fluid} source (level 0) within ${INTERACT_REACH}m reach`;
}

function fluidScoopOutlineBlockerAt(
  bot: MinecraftActionBotView,
  cell: MinecraftBlockPosition
): string | null {
  const read = readBlock(bot, cell);
  if (read.status !== "observed") return null;
  const name = blockNameOf(read.block);
  if (
    name === null ||
    AIR_BLOCKS.has(name) ||
    name === "light" ||
    name === "structure_void"
  ) {
    return null;
  }
  if (FLUID_BLOCKS.has(name)) {
    return readFluidLevel(read.block) === 0 ? `${name} source` : null;
  }
  return name;
}

function fluidPourOutlineBlockerAt(
  bot: MinecraftActionBotView,
  cell: MinecraftBlockPosition
): string | null {
  const read = readBlock(bot, cell);
  if (read.status !== "observed") return null;
  const name = blockNameOf(read.block);
  if (
    name === null ||
    AIR_BLOCKS.has(name) ||
    FLUID_BLOCKS.has(name) ||
    name === "light" ||
    name === "structure_void"
  ) {
    return null;
  }
  return name;
}

function isFluidPourConfirmedAt(block: unknown, fluid: "water" | "lava"): boolean {
  const name = blockNameOf(block);
  if (name === fluid) {
    const level = readFluidLevel(block);
    return level === 0 || level === null;
  }
  if (fluid === "water" && isRecord(block)) {
    const props = blockPropertiesOf(block);
    const waterlogged = props?.waterlogged;
    if (waterlogged === true || waterlogged === "true") return true;
  }
  return false;
}

function collectNearbyFluidSources(
  bot: MinecraftActionBotView,
  centers: readonly MinecraftBlockPosition[],
  fluid: "water" | "lava",
  radius = 2
): Map<string, MinecraftBlockPosition> {
  const found = new Map<string, MinecraftBlockPosition>();
  for (const center of centers) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dy = -radius; dy <= radius; dy += 1) {
        for (let dz = -radius; dz <= radius; dz += 1) {
          const pos = { x: center.x + dx, y: center.y + dy, z: center.z + dz };
          const key = cellKey(pos);
          if (found.has(key)) continue;
          const read = readBlock(bot, pos);
          if (
            read.status === "observed" &&
            blockNameOf(read.block) === fluid &&
            readFluidLevel(read.block) === 0
          ) {
            found.set(key, pos);
          }
        }
      }
    }
  }
  return found;
}

function isSolidFluidSupport(read: ReturnType<typeof readBlock>): boolean {
  if (read.status !== "observed") return false;
  const name = blockNameOf(read.block);
  if (name === null || AIR_BLOCKS.has(name) || FLUID_BLOCKS.has(name)) return false;
  if (isRecord(read.block) && read.block.boundingBox === "empty") return false;
  return true;
}

function resolveFluidSourceAimPoint(
  bot: MinecraftActionBotView,
  eye: MinecraftActionVec3 | null,
  position: MinecraftBlockPosition,
  actionLabel: string,
  fluidName: string
): MinecraftActionVec3 {
  let aimPoint: MinecraftActionVec3 = blockCenter(position);
  if (eye === null) return aimPoint;
  const upperSurfaceAim: MinecraftActionVec3 = {
    x: position.x + 0.5,
    y: position.y + 0.85,
    z: position.z + 0.5,
  };
  const aimCandidates: readonly MinecraftActionVec3[] = [
    blockCenter(position),
    upperSurfaceAim,
    { x: position.x + 0.5, y: position.y + 0.25, z: position.z + 0.5 },
  ];
  let fullyClearAim: MinecraftActionVec3 | null = null;
  let solidClearAim: MinecraftActionVec3 | null = null;
  let solidClearUpper: MinecraftActionVec3 | null = null;
  let firstOccluder: RayOccluder | null = null;
  const solidNameAt = (cell: MinecraftBlockPosition) => solidBlockNameAt(bot, cell);
  const outlineBlockerAt = (cell: MinecraftBlockPosition) =>
    fluidScoopOutlineBlockerAt(bot, cell);
  for (const candidate of aimCandidates) {
    if (distance(eye, candidate) > INTERACT_REACH) continue;
    const solidOccluder = findRayOccluder(solidNameAt, eye, candidate, position);
    if (solidOccluder !== null) {
      if (firstOccluder === null) firstOccluder = solidOccluder;
      continue;
    }
    if (solidClearAim === null) solidClearAim = candidate;
    if (candidate === upperSurfaceAim) solidClearUpper = candidate;
    if (findRayOccluder(outlineBlockerAt, eye, candidate, position) === null) {
      fullyClearAim = candidate;
      break;
    }
  }
  const selectedAim = fullyClearAim ?? solidClearUpper ?? solidClearAim;
  if (selectedAim === null && firstOccluder !== null) {
    reject(
      "target_occluded",
      `cannot ${actionLabel} ${fluidName} at (${cellKey(position)}): line of sight is occluded by ${firstOccluder.name} at (${firstOccluder.x},${firstOccluder.y},${firstOccluder.z}); move to an unobstructed angle`
    );
  }
  if (selectedAim !== null) {
    aimPoint = selectedAim;
  }
  return aimPoint;
}

type FluidPourTargetResolution =
  | { readonly ok: true; readonly aimPoint: MinecraftActionVec3; readonly pourCell: MinecraftBlockPosition }
  | { readonly ok: false; readonly reason: "target_occluded"; readonly occluder: RayOccluder }
  | { readonly ok: false; readonly reason: "no_adjacent_support" };

function resolveFluidPourTarget(
  bot: MinecraftActionBotView,
  position: MinecraftBlockPosition,
  targetRead: ReturnType<typeof readBlock>,
  eye: MinecraftActionVec3 | null,
  requestedFace?: MinecraftBlockFace
): FluidPourTargetResolution {
  const outlineBlockerAt = (cell: MinecraftBlockPosition) => fluidPourOutlineBlockerAt(bot, cell);
  const faceVisibleFromEye = (
    aimPoint: MinecraftActionVec3,
    normal: { readonly x: number; readonly y: number; readonly z: number }
  ): boolean => {
    if (eye === null) return true;
    return (
      (eye.x - aimPoint.x) * normal.x +
      (eye.y - aimPoint.y) * normal.y +
      (eye.z - aimPoint.z) * normal.z >
      0.01
    );
  };

  if (!isSolidFluidSupport(targetRead)) {
    const candidates: Array<{
      neighbor: MinecraftBlockPosition;
      normal: { readonly x: number; readonly y: number; readonly z: number };
      aimPoints: readonly MinecraftActionVec3[];
    }> = [
      {
        neighbor: { x: position.x, y: position.y - 1, z: position.z },
        normal: { x: 0, y: 1, z: 0 },
        aimPoints: [
          { x: position.x + 0.5, y: position.y - 0.01, z: position.z + 0.5 },
          { x: position.x + 0.25, y: position.y - 0.01, z: position.z + 0.5 },
          { x: position.x + 0.75, y: position.y - 0.01, z: position.z + 0.5 },
          { x: position.x + 0.5, y: position.y - 0.01, z: position.z + 0.25 },
          { x: position.x + 0.5, y: position.y - 0.01, z: position.z + 0.75 },
        ],
      },
      {
        neighbor: { x: position.x, y: position.y, z: position.z - 1 },
        normal: { x: 0, y: 0, z: 1 },
        aimPoints: [
          { x: position.x + 0.5, y: position.y + 0.5, z: position.z - 0.01 },
          { x: position.x + 0.5, y: position.y + 0.78, z: position.z - 0.01 },
        ],
      },
      {
        neighbor: { x: position.x, y: position.y, z: position.z + 1 },
        normal: { x: 0, y: 0, z: -1 },
        aimPoints: [
          { x: position.x + 0.5, y: position.y + 0.5, z: position.z + 1.01 },
          { x: position.x + 0.5, y: position.y + 0.78, z: position.z + 1.01 },
        ],
      },
      {
        neighbor: { x: position.x - 1, y: position.y, z: position.z },
        normal: { x: 1, y: 0, z: 0 },
        aimPoints: [
          { x: position.x - 0.01, y: position.y + 0.5, z: position.z + 0.5 },
          { x: position.x - 0.01, y: position.y + 0.78, z: position.z + 0.5 },
        ],
      },
      {
        neighbor: { x: position.x + 1, y: position.y, z: position.z },
        normal: { x: -1, y: 0, z: 0 },
        aimPoints: [
          { x: position.x + 1.01, y: position.y + 0.5, z: position.z + 0.5 },
          { x: position.x + 1.01, y: position.y + 0.78, z: position.z + 0.5 },
        ],
      },
      {
        neighbor: { x: position.x, y: position.y + 1, z: position.z },
        normal: { x: 0, y: -1, z: 0 },
        aimPoints: [{ x: position.x + 0.5, y: position.y + 1.01, z: position.z + 0.5 }],
      },
    ];
    let firstOccluder: RayOccluder | null = null;
    for (const candidate of candidates) {
      if (!isSolidFluidSupport(readBlock(bot, candidate.neighbor))) continue;
      for (const aimPoint of candidate.aimPoints) {
        if (!faceVisibleFromEye(aimPoint, candidate.normal)) continue;
        if (eye !== null && distance(eye, aimPoint) > INTERACT_REACH) continue;
        if (eye !== null) {
          const occluder = findRayOccluder(outlineBlockerAt, eye, aimPoint, candidate.neighbor);
          if (occluder !== null) {
            firstOccluder ??= occluder;
            continue;
          }
        }
        return { ok: true, aimPoint, pourCell: position };
      }
    }
    return firstOccluder !== null
      ? { ok: false, reason: "target_occluded", occluder: firstOccluder }
      : { ok: false, reason: "no_adjacent_support" };
  }

  const faceCandidates: Array<{
    face: MinecraftBlockFace;
    pourCell: MinecraftBlockPosition;
    normal: { readonly x: number; readonly y: number; readonly z: number };
    aimPoints: readonly MinecraftActionVec3[];
  }> = [
    {
      face: "up",
      pourCell: { x: position.x, y: position.y + 1, z: position.z },
      normal: { x: 0, y: 1, z: 0 },
      aimPoints: [{ x: position.x + 0.5, y: position.y + 0.99, z: position.z + 0.5 }],
    },
    {
      face: "north",
      pourCell: { x: position.x, y: position.y, z: position.z - 1 },
      normal: { x: 0, y: 0, z: -1 },
      aimPoints: [
        { x: position.x + 0.5, y: position.y + 0.5, z: position.z + 0.01 },
        { x: position.x + 0.5, y: position.y + 0.78, z: position.z + 0.01 },
      ],
    },
    {
      face: "south",
      pourCell: { x: position.x, y: position.y, z: position.z + 1 },
      normal: { x: 0, y: 0, z: 1 },
      aimPoints: [
        { x: position.x + 0.5, y: position.y + 0.5, z: position.z + 0.99 },
        { x: position.x + 0.5, y: position.y + 0.78, z: position.z + 0.99 },
      ],
    },
    {
      face: "west",
      pourCell: { x: position.x - 1, y: position.y, z: position.z },
      normal: { x: -1, y: 0, z: 0 },
      aimPoints: [
        { x: position.x + 0.01, y: position.y + 0.5, z: position.z + 0.5 },
        { x: position.x + 0.01, y: position.y + 0.78, z: position.z + 0.5 },
      ],
    },
    {
      face: "east",
      pourCell: { x: position.x + 1, y: position.y, z: position.z },
      normal: { x: 1, y: 0, z: 0 },
      aimPoints: [
        { x: position.x + 0.99, y: position.y + 0.5, z: position.z + 0.5 },
        { x: position.x + 0.99, y: position.y + 0.78, z: position.z + 0.5 },
      ],
    },
    {
      face: "down",
      pourCell: { x: position.x, y: position.y - 1, z: position.z },
      normal: { x: 0, y: -1, z: 0 },
      aimPoints: [{ x: position.x + 0.5, y: position.y + 0.01, z: position.z + 0.5 }],
    },
  ];
  const eligible = requestedFace === undefined
    ? faceCandidates
    : faceCandidates.filter((candidate) => candidate.face === requestedFace);
  const clearFaces: Array<{ readonly aimPoint: MinecraftActionVec3; readonly pourCell: MinecraftBlockPosition; readonly face: MinecraftBlockFace }> = [];
  let firstOccluder: RayOccluder | null = null;
  for (const candidate of eligible) {
    if (isSolidFluidSupport(readBlock(bot, candidate.pourCell))) continue;
    for (const aimPoint of candidate.aimPoints) {
      if (!faceVisibleFromEye(aimPoint, candidate.normal)) continue;
      if (eye !== null && distance(eye, aimPoint) > INTERACT_REACH) continue;
      if (eye !== null) {
        const occluder = findRayOccluder(outlineBlockerAt, eye, aimPoint, position);
        if (occluder !== null) {
          firstOccluder ??= occluder;
          continue;
        }
      }
      clearFaces.push({ aimPoint, pourCell: candidate.pourCell, face: candidate.face });
      break;
    }
  }
  if (clearFaces.length === 0) {
    return firstOccluder !== null
      ? { ok: false, reason: "target_occluded", occluder: firstOccluder }
      : { ok: false, reason: "no_adjacent_support" };
  }
  // Prefer top face when open and no explicit face was requested; otherwise pick closest clear face.
  if (requestedFace === undefined && clearFaces[0]!.face === "up") {
    return { ok: true, aimPoint: clearFaces[0]!.aimPoint, pourCell: clearFaces[0]!.pourCell };
  }
  if (eye !== null) {
    clearFaces.sort((a, b) => distance(eye, a.aimPoint) - distance(eye, b.aimPoint));
  }
  return { ok: true, aimPoint: clearFaces[0]!.aimPoint, pourCell: clearFaces[0]!.pourCell };
}

const TILLABLE_BLOCKS: ReadonlySet<string> = new Set([
  "dirt",
  "grass_block",
  "dirt_path",
  "coarse_dirt",
  "rooted_dirt",
]);

const CONSUMABLE_FOOD_OR_DRINK_ITEMS: ReadonlySet<string> = new Set([
  "apple", "baked_potato", "beef", "beetroot", "beetroot_soup", "bread",
  "carrot", "chicken", "chorus_fruit", "cod", "cooked_beef", "cooked_chicken",
  "cooked_cod", "cooked_mutton", "cooked_porkchop", "cooked_rabbit",
  "cooked_salmon", "cookie", "dried_kelp", "enchanted_golden_apple",
  "glow_berries", "golden_apple", "golden_carrot", "honey_bottle",
  "melon_slice", "milk_bucket", "mushroom_stew", "mutton", "poisonous_potato",
  "porkchop", "potato", "potion", "pufferfish", "pumpkin_pie", "rabbit",
  "rabbit_stew", "rotten_flesh", "salmon", "spider_eye", "suspicious_stew",
  "sweet_berries", "tropical_fish",
]);

const ALWAYS_CONSUMABLE_ITEMS: ReadonlySet<string> = new Set([
  "chorus_fruit",
  "enchanted_golden_apple",
  "golden_apple",
  "honey_bottle",
  "milk_bucket",
  "ominous_bottle",
  "potion",
  "suspicious_stew",
]);

function isHungerGatedFood(bareItem: string): boolean {
  return (
    CONSUMABLE_FOOD_OR_DRINK_ITEMS.has(bareItem) &&
    !ALWAYS_CONSUMABLE_ITEMS.has(bareItem) &&
    !bareItem.endsWith("_potion")
  );
}

const NON_CONSUMABLE_HOLD_TOOLS: ReadonlySet<string> = new Set([
  "bow",
  "brush",
  "crossbow",
  "fishing_rod",
  "goat_horn",
  "shield",
  "spyglass",
  "trident",
]);

const BOAT_ITEM_PATTERN = /^(?:[a-z_]+_)?(?:boat|raft)$/;

function isBoatItem(item: string): boolean {
  return BOAT_ITEM_PATTERN.test(item);
}

interface BoatEntitySummary {
  readonly id: number;
  readonly name: string;
  readonly position: MinecraftActionVec3;
}

function readBoatEntities(bot: MinecraftActionBotView): readonly BoatEntitySummary[] {
  if (!isRecord(bot.entities)) return [];
  const boats: BoatEntitySummary[] = [];
  for (const entity of Object.values(bot.entities)) {
    if (!isRecord(entity) || entity === bot.entity || entity.isValid === false) continue;
    const id = finiteNumber(entity.id);
    const name = entityNameOf(entity);
    const position = vec3Of(entity.position);
    if (id === null || name === null || position === null || !isBoatItem(name)) continue;
    boats.push(Object.freeze({ id, name, position }));
  }
  return boats;
}

const ENDER_EYE_FLIGHT_WINDOW_MS = 5_500;
const ENDER_EYE_DROP_WINDOW_MS = 1_200;
const ENDER_EYE_LANDING_SETTLE_MS = 1_500;

/**
 * An Eye of Ender can despawn well above the ground and drop its collectible
 * item several blocks lower. A 3-block sphere around the last flight position
 * misses that fall, so match a vertical column: a small horizontal radius with
 * a downward reach that reaches the ground below the despawn point.
 */
function withinEnderEyeDropColumn(drop: MinecraftActionVec3, anchor: MinecraftActionVec3): boolean {
  return (
    Math.hypot(drop.x - anchor.x, drop.z - anchor.z) <= 6 &&
    drop.y <= anchor.y + 3 &&
    drop.y >= anchor.y - 24
  );
}

function describeEnderEyeDropLanding(
  bot: MinecraftActionBotView,
  dropPosition: MinecraftActionVec3,
  coords: (p: MinecraftActionVec3) => string
): string {
  const dropCell = {
    x: Math.floor(dropPosition.x),
    y: Math.floor(dropPosition.y),
    z: Math.floor(dropPosition.z),
  };
  const atDrop = readBlock(bot, dropCell);
  if (atDrop.status === "observed") {
    const atDropName = blockNameOf(atDrop.block);
    if (atDropName !== null) {
      if (WATER_BLOCKS.has(atDropName) || atDropName === "flowing_water") {
        return `landed in water at ${coords(dropPosition)} — move closer via move.swim or boat to collect`;
      }
      if (LAVA_BLOCKS.has(atDropName)) {
        return `landed in lava at ${coords(dropPosition)} — lava hazard`;
      }
      if (isSolid(atDrop.block)) {
        return `embedded in solid ${atDropName} at ${coords(dropPosition)} — mine or move near (${dropPosition.x.toFixed(1)},${dropPosition.z.toFixed(1)}) and re-observe`;
      }
    }
  }
  const belowDrop = readBlock(bot, { x: dropCell.x, y: dropCell.y - 1, z: dropCell.z });
  if (belowDrop.status === "observed") {
    const belowDropName = blockNameOf(belowDrop.block);
    if (belowDropName !== null) {
      if (WATER_BLOCKS.has(belowDropName) || belowDropName === "flowing_water") {
        return `landed in water at ${coords(dropPosition)} — move closer via move.swim or boat to collect`;
      }
      if (LAVA_BLOCKS.has(belowDropName)) {
        return `landed in lava at ${coords(dropPosition)} — lava hazard`;
      }
      if (isSolid(belowDrop.block)) {
        return `landed at ${coords(dropPosition)} on ${belowDropName} — collectible via item.pickup when visible, or move near (${dropPosition.x.toFixed(1)},${dropPosition.z.toFixed(1)}) and re-observe`;
      }
    }
  }
  return `at ${coords(dropPosition)}; falls to terrain below — collectible via item.pickup when visible, or move near (${dropPosition.x.toFixed(1)},${dropPosition.z.toFixed(1)}) and re-observe`;
}

async function observeEnderEyeFlight(
  execution: MinecraftActionExecution,
  throwOrigin: MinecraftActionVec3,
  existingIds: Set<number>
) {
  const { bot } = execution;
  let until = Math.min(execution.deadline, execution.now() + ENDER_EYE_FLIGHT_WINDOW_MS);
  let flight: {
    entityId: number;
    firstPosition: MinecraftActionVec3;
    lastPosition: MinecraftActionVec3;
    sampleCount: number;
  } | null = null;
  let disappeared = false;
  let drop: ReturnType<typeof readNearbyDropEntities>[number] | undefined;
  try {
    while (!execution.signal.aborted && execution.now() <= until) {
      execution.checkContext();
      if (!isRecord(bot.entities)) break;
      if (flight === null) {
        let nearest = 12;
        for (const entity of Object.values(bot.entities)) {
          if (!isRecord(entity) || entity.name !== "eye_of_ender" || entity.isValid === false) continue;
          const id = finiteNumber(entity.id);
          if (id === null || existingIds.has(id)) continue;
          const position = vec3Of(entity.position);
          if (position === null) continue;
          // An eye first seen outside the throw radius cannot become a match by flying closer.
          existingIds.add(id);
          const range = distance(throwOrigin, position);
          if (range > nearest) continue;
          nearest = range;
          flight = { entityId: id, firstPosition: position, lastPosition: position, sampleCount: 1 };
        }
      } else if (!disappeared) {
        const entity = findEntity(bot, flight.entityId);
        if (entity?.name === "eye_of_ender" && entity.isValid !== false) {
          const position = vec3Of(entity.position);
          if (position !== null) {
            flight.lastPosition = position;
            flight.sampleCount++;
          }
        } else {
          disappeared = true;
          // Mineflayer can spawn the dropped item entity well after the eye
          // entity disappears, and the item can fall several blocks before its
          // metadata becomes readable.
          until = Math.min(until, execution.now() + ENDER_EYE_DROP_WINDOW_MS);
        }
      }
      if (flight !== null && disappeared) {
        const anchor = flight.lastPosition;
        drop = readNearbyDropEntities(bot, anchor, withinEnderEyeDropColumn)
          .filter(({ entityId, stack }) => {
            if (existingIds.has(entityId) || stack?.name !== "ender_eye") return false;
            const entity = findEntity(bot, entityId);
            return entity?.name === "item" && entity.isValid !== false;
          })
          .sort((left, right) => distance(left.position, anchor) - distance(right.position, anchor))[0];
        if (drop !== undefined) break;
      }
      const remaining = until - execution.now();
      if (remaining <= 0) break;
      await execution.sleep(Math.min(50, remaining));
    }
    // Track the newly spawned drop until it settles onto terrain or water so
    // callers receive the landed coordinates rather than a mid-air height.
    if (drop !== undefined && !execution.signal.aborted) {
      let settledPosition = drop.position;
      const settleUntil = Math.min(execution.deadline, execution.now() + ENDER_EYE_LANDING_SETTLE_MS);
      let stationaryPolls = 0;
      while (!execution.signal.aborted && execution.now() < settleUntil) {
        const remaining = settleUntil - execution.now();
        if (remaining <= 0) break;
        await execution.sleep(Math.min(50, remaining));
        execution.checkContext();
        const liveDrop = findEntity(bot, drop.entityId);
        if (liveDrop === null || liveDrop.name !== "item" || liveDrop.isValid === false) break;
        const nextPos = vec3Of(liveDrop.position);
        if (nextPos === null) break;
        const moved =
          Math.abs(nextPos.x - settledPosition.x) >= 0.01 ||
          Math.abs(nextPos.y - settledPosition.y) >= 0.01 ||
          Math.abs(nextPos.z - settledPosition.z) >= 0.01;
        settledPosition = nextPos;
        if (moved) {
          stationaryPolls = 0;
        } else {
          stationaryPolls += 1;
          if (stationaryPolls >= 2) break;
        }
      }
      drop = { ...drop, position: settledPosition };
    }
  } catch (error) {
    // Keep samples recorded before an abort. The caller records the interruption in the receipt.
    if (!(error instanceof MinecraftActionInterruption)) throw error;
  }
  if (flight === null) return null;
  const start = flight.sampleCount >= 2 ? flight.firstPosition : throwOrigin;
  const dx = flight.lastPosition.x - start.x;
  const dy = flight.lastPosition.y - start.y;
  const dz = flight.lastPosition.z - start.z;
  const horizontalDistance = Math.hypot(dx, dz);
  const bearingDegrees = horizontalDistance < 0.1 ? null : (Math.atan2(dx, -dz) * 180 / Math.PI + 360) % 360;
  const directions = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"] as const;
  // A cancelled drop search cannot establish a terminal outcome.
  const outcome = !disappeared ? "in_flight"
    : drop !== undefined ? "dropped"
    : execution.now() >= until ? "shattered_or_despawned" : "unknown";
  return {
    ...flight,
    throwOrigin,
    displacement: { dx, dy, dz },
    horizontalDistance,
    bearingDegrees,
    cardinal: bearingDegrees === null ? null : directions[Math.round(bearingDegrees / 45) % 8]!,
    verticalTrend: dy > 0.5 ? "rising" : dy < -0.5 ? "descending" : "level",
    outcome,
    ...(drop === undefined ? {} : { dropEntityId: drop.entityId, dropPosition: drop.position }),
  };
}

export async function executeUseItem(
  execution: MinecraftActionExecution,
  request: MinecraftUseItemActionRequest
): Promise<MinecraftActionOutcome> {
  if (typeof request.item !== "string" || request.item.length === 0) {
    reject("invalid_input", "item must be a non-empty item name");
  }
  validateInventorySlot(request.inventorySlot);
  assertTimeoutBound(request.timeoutMs, 10_000, "timeoutMs");
  const target = request.target;
  if (!isRecord(target) || (target.kind !== "self" && target.kind !== "block")) {
    reject("invalid_input", "target must be self or a block target");
  }
  const bareItem = request.item.replace(/^minecraft:/, "");
  const throwingEnderEye = bareItem === "ender_eye" && target.kind === "self";
  const inventoryItemName = throwingEnderEye ? bareItem : request.item;
  if (target.kind === "self" && CONSUMABLE_FOOD_OR_DRINK_ITEMS.has(bareItem)) {
    const currentFood = finiteNumber(execution.bot.food);
    if (currentFood !== null && currentFood >= 20 && isHungerGatedFood(bareItem)) {
      reject(
        "food_already_full",
        `food is already full (${currentFood}/20); ${request.item} cannot be eaten at full hunger (natural health regen is already active while food >= 18)`
      );
    }
    reject(
      "requires_continuous_hold",
      `${request.item} is a consumable food/drink requiring continuous right-click (~1800ms); brief item.use does not consume it (use item.use_hold({ item: "${request.item}", durationMs: 1800 }))`
    );
  }
  if (target.kind === "self") {
    if (request.item.endsWith("_sword")) {
      reject(
        "not_self_usable",
        `${request.item} is a melee weapon, not a self-usable item; use entity.hit or entity.engage to attack an entity, or item.hold to hold it`
      );
    }
    if (
      request.item.endsWith("_pickaxe") ||
      request.item.endsWith("_axe") ||
      request.item.endsWith("_shovel") ||
      request.item.endsWith("_hoe")
    ) {
      reject(
        "not_self_usable",
        `${request.item} is a tool, not a self-usable item; use block.mine to break blocks, entity.hit to attack an entity, or item.hold to hold it`
      );
    }
  }
  const { bot } = execution;
  let block: unknown = null;
  let blockPosition: MinecraftBlockPosition | null = null;
  let cropTarget: { position: MinecraftBlockPosition; block: unknown } | null = null;
  let missingItemHint: string | undefined;
  let targetKey = "self";
  let fluidInteraction:
    | {
        readonly kind: "scoop";
        readonly fluid: "water" | "lava";
        readonly aimPoint: MinecraftActionVec3;
        readonly expectedItem: "water_bucket" | "lava_bucket";
        readonly observeCell: MinecraftBlockPosition;
      }
    | {
        readonly kind: "fill_bottle";
        readonly fluid: "water";
        readonly aimPoint: MinecraftActionVec3;
        readonly expectedItem: "potion";
        readonly observeCell: MinecraftBlockPosition;
      }
    | {
        readonly kind: "pour";
        readonly fluid: "water" | "lava";
        readonly aimPoint: MinecraftActionVec3;
        readonly expectedItem: "bucket";
        readonly observeCell: MinecraftBlockPosition;
      }
    | null = null;
  let boatPlacement: {
    readonly aimPoint: MinecraftActionVec3;
    readonly targetCell: MinecraftBlockPosition;
  } | null = null;
  if (target.kind === "block") {
    const position = requirePosition(target.position, "target.position");
    if (target.face !== undefined && !Object.prototype.hasOwnProperty.call(FACE_VECTORS, target.face)) {
      reject("invalid_input", `target.face must be one of: ${Object.keys(FACE_VECTORS).join(", ")}`);
    }
    blockPosition = position;
    const read = readBlock(bot, position);
    if (read.status === "not_loaded") reject("target_not_loaded", `block (${cellKey(position)}) is not loaded`);
    if (read.status === "unknown") reject("target_unreadable", read.diagnostic);
    const name = blockNameOf(read.block);
    if (name === null) reject("target_unreadable", "the target block name is unknown");
    if (target.expectedBlock !== undefined && name !== target.expectedBlock) {
      reject("target_mismatch", `block (${cellKey(position)}) is ${name}, expected ${target.expectedBlock}`);
    }
    block = read.block;
    const eye = selfEyePosition(bot);
    if (eye !== null && distance(eye, blockCenter(position)) > INTERACT_REACH) {
      reject("out_of_reach", `block (${cellKey(position)}) is beyond ${INTERACT_REACH} blocks`);
    }
    const pourFluid = FLUID_POUR_BUCKETS[request.item];
    if (request.item === "bucket" && FLUID_BLOCKS.has(name)) {
      const level = readFluidLevel(read.block);
      if (level !== null && level !== 0) {
        reject(
          "not_fluid_source",
          `cannot scoop ${level >= 8 ? "falling" : "flowing"} ${name} (level ${level}) at (${cellKey(position)}); target a source block (level 0)` +
            observedFluidSourceHint(bot, eye, name)
        );
      }
      const aimPoint = resolveFluidSourceAimPoint(bot, eye, position, "scoop", name);
      fluidInteraction = {
        kind: "scoop",
        fluid: name as "water" | "lava",
        aimPoint,
        expectedItem: FLUID_SCOOP_RESULT[name]!,
        observeCell: position,
      };
    } else if (request.item === "glass_bottle" && name === "water") {
      const level = readFluidLevel(read.block);
      if (level !== null && level !== 0) {
        reject(
          "not_fluid_source",
          `cannot fill glass_bottle from ${level >= 8 ? "falling" : "flowing"} water (level ${level}) at (${cellKey(position)}); target a water source block (level 0)` +
            observedFluidSourceHint(bot, eye, "water")
        );
      }
      const aimPoint = resolveFluidSourceAimPoint(
        bot,
        eye,
        position,
        "fill glass_bottle from",
        "water"
      );
      fluidInteraction = {
        kind: "fill_bottle",
        fluid: "water",
        aimPoint,
        expectedItem: "potion",
        observeCell: position,
      };
    } else if (pourFluid !== undefined) {
      const pourTarget = resolveFluidPourTarget(
        bot,
        position,
        read,
        eye,
        target.kind === "block" ? target.face : undefined
      );
      if (!pourTarget.ok) {
        if (pourTarget.reason === "target_occluded") {
          reject(
            "target_occluded",
            `cannot pour ${request.item} at (${cellKey(position)}): line of sight is occluded by ${pourTarget.occluder.name} at (${pourTarget.occluder.x},${pourTarget.occluder.y},${pourTarget.occluder.z}); move to an unobstructed angle or clear the obstruction`
          );
        }
        reject(
          "no_adjacent_support",
          `cannot pour ${request.item} at (${cellKey(position)}) without a reachable solid block face and open destination cell`
        );
      }
      fluidInteraction = {
        kind: "pour",
        fluid: pourFluid,
        aimPoint: pourTarget.aimPoint,
        expectedItem: "bucket",
        observeCell: pourTarget.pourCell,
      };
    } else if (isBoatItem(request.item)) {
      if (name === "lava") {
        reject(
          "unsupported_fluid_target",
          `cannot place ${request.item} on lava at (${cellKey(position)}); target water or solid ground`
        );
      }
      if (AIR_BLOCKS.has(name)) {
        reject(
          "not_placeable",
          `cannot place ${request.item} in air at (${cellKey(position)}); target a reachable water or solid block`
        );
      }
      const isWaterTarget = name === "water";
      const aboveCell = { x: position.x, y: position.y + 1, z: position.z };
      const aboveRead = readBlock(bot, aboveCell);
      if (aboveRead.status === "observed") {
        const aboveName = blockNameOf(aboveRead.block);
        if (aboveName !== null && FLUID_BLOCKS.has(aboveName)) {
          reject(
            "not_placeable",
            `cannot place ${request.item} on submerged ${name} at (${cellKey(position)}): (${cellKey(aboveCell)}) is ${aboveName}; target surface water with air above`
          );
        }
        if (isSolid(aboveRead.block)) {
          reject(
            "blocked_above",
            `cannot place ${request.item} at (${cellKey(position)}): space directly above is blocked above by ${aboveName ?? "solid_block"} at (${cellKey(aboveCell)})`
          );
        }
      }
      if (eye !== null) {
        const eyeCell = {
          x: Math.floor(eye.x),
          y: Math.floor(eye.y),
          z: Math.floor(eye.z),
        };
        if (eyeCell.x !== position.x || eyeCell.y !== position.y || eyeCell.z !== position.z) {
          const eyeRead = readBlock(bot, eyeCell);
          const eyeName = eyeRead.status === "observed" ? blockNameOf(eyeRead.block) : null;
          if (eyeName !== null && FLUID_BLOCKS.has(eyeName)) {
            reject(
              "target_occluded",
              `cannot place ${request.item} at (${cellKey(position)}): player eye at (${cellKey(eyeCell)}) is submerged in ${eyeName}, which intercepts boat fluid raycasts; surface above water first`
            );
          }
        }
      }
      // Vanilla Java 1.20.1 boat hull is 1.375w x 0.5625h (half-width 0.6875);
      // on surface water the boat spawns at water top y + 8/9, so the hull
      // spans both y (water level) and y + 1 and collides with adjacent shore blocks
      // when aimed at cell center (0.5, 0.5). Search sub-cell aim offsets for a
      // ray-clear, hull-clear placement point inside the target cell.
      const WATER_SURFACE_HEIGHT = 8 / 9;
      const BOAT_HULL_CLEARANCE = 0.6975;
      const aimY = position.y + (isWaterTarget ? WATER_SURFACE_HEIGHT - 0.002 : 0.98);
      const planeY = position.y + (isWaterTarget ? WATER_SURFACE_HEIGHT : 1);
      const hullLayers = isWaterTarget ? [position.y, position.y + 1] : [position.y + 1];
      const subCellOffsets: ReadonlyArray<readonly [number, number]> = [
        [0.5, 0.5],
        [0.78, 0.5],
        [0.22, 0.5],
        [0.5, 0.78],
        [0.5, 0.22],
        [0.78, 0.78],
        [0.78, 0.22],
        [0.22, 0.78],
        [0.22, 0.22],
        [0.88, 0.5],
        [0.12, 0.5],
        [0.5, 0.88],
        [0.5, 0.12],
        [0.88, 0.88],
        [0.88, 0.12],
        [0.12, 0.88],
        [0.12, 0.12],
      ];
      const solidCache = new Map<string, string | null>();
      const solidNameAt = (cell: MinecraftBlockPosition): string | null => {
        const key = `${cell.x},${cell.y},${cell.z}`;
        if (solidCache.has(key)) return solidCache.get(key) ?? null;
        const found = solidBlockNameAt(bot, cell);
        solidCache.set(key, found);
        return found;
      };
      const fluidNameAt = (cell: MinecraftBlockPosition): string | null => {
        const read = readBlock(bot, cell);
        if (read.status !== "observed") return null;
        const found = blockNameOf(read.block);
        return found !== null && FLUID_BLOCKS.has(found) ? found : null;
      };
      const findHullBlocker = (hitX: number, hitZ: number): RayOccluder | null => {
        const minX = hitX - BOAT_HULL_CLEARANCE;
        const maxX = hitX + BOAT_HULL_CLEARANCE;
        const minZ = hitZ - BOAT_HULL_CLEARANCE;
        const maxZ = hitZ + BOAT_HULL_CLEARANCE;
        for (const dy of hullLayers) {
          for (let dx = -1; dx <= 1; dx += 1) {
            for (let dz = -1; dz <= 1; dz += 1) {
              if (dy === position.y && dx === 0 && dz === 0) continue;
              const bx = position.x + dx;
              const bz = position.z + dz;
              if (maxX <= bx || minX >= bx + 1 || maxZ <= bz || minZ >= bz + 1) continue;
              const blockerName = solidNameAt({ x: bx, y: dy, z: bz });
              if (blockerName !== null) {
                return { x: bx, y: dy, z: bz, name: blockerName };
              }
            }
          }
        }
        return null;
      };
      let aimPoint: MinecraftActionVec3 = {
        x: position.x + 0.5,
        y: aimY,
        z: position.z + 0.5,
      };
      let clearAim: MinecraftActionVec3 | null = null;
      let firstOccluder: RayOccluder | null = null;
      let firstFluidOccluder: RayOccluder | null = null;
      let firstHullBlocker: RayOccluder | null = null;
      for (const [ox, oz] of subCellOffsets) {
        const candidate: MinecraftActionVec3 = {
          x: position.x + ox,
          y: aimY,
          z: position.z + oz,
        };
        let hitX = candidate.x;
        let hitZ = candidate.z;
        if (eye !== null) {
          if (distance(eye, candidate) > INTERACT_REACH) continue;
          if (isWaterTarget && eye.y > planeY && candidate.y < eye.y) {
            const tPlane = (planeY - eye.y) / (candidate.y - eye.y);
            hitX = eye.x + (candidate.x - eye.x) * tPlane;
            hitZ = eye.z + (candidate.z - eye.z) * tPlane;
            if (Math.floor(hitX) !== position.x || Math.floor(hitZ) !== position.z) continue;
          }
          const occluder = findRayOccluder(solidNameAt, eye, candidate, position);
          if (occluder !== null) {
            firstOccluder ??= occluder;
            continue;
          }
          if (isWaterTarget) {
            const fluidOccluder = findRayOccluder(fluidNameAt, eye, candidate, position);
            if (fluidOccluder !== null) {
              firstFluidOccluder ??= fluidOccluder;
              continue;
            }
          }
        }
        const hullBlocker = findHullBlocker(hitX, hitZ);
        if (hullBlocker !== null) {
          firstHullBlocker ??= hullBlocker;
          continue;
        }
        clearAim = candidate;
        break;
      }
      if (clearAim === null) {
        if (firstHullBlocker !== null) {
          reject(
            "space_obstructed",
            `cannot place ${request.item} at (${cellKey(position)}): ~1.375w boat hull collides with ${firstHullBlocker.name} at (${firstHullBlocker.x},${firstHullBlocker.y},${firstHullBlocker.z}); target an open water cell with at least 2x2 clearance at water level y=${position.y}`
          );
        }
        if (firstOccluder !== null) {
          reject(
            "target_occluded",
            `cannot place ${request.item} at (${cellKey(position)}): line of sight is occluded by ${firstOccluder.name} at (${firstOccluder.x},${firstOccluder.y},${firstOccluder.z}); move to an unobstructed angle`
          );
        }
        if (firstFluidOccluder !== null) {
          reject(
            "target_occluded",
            `cannot place ${request.item} at (${cellKey(position)}): fluid raycast is intercepted by ${firstFluidOccluder.name} at (${firstFluidOccluder.x},${firstFluidOccluder.y},${firstFluidOccluder.z}); aim at a closer water cell or higher angle`
          );
        }
      } else {
        aimPoint = clearAim;
      }
      boatPlacement = { aimPoint, targetCell: position };
    } else {
      if (FLUID_BLOCKS.has(name)) {
        reject(
          "unsupported_fluid_target",
          request.item === "glass_bottle"
            ? `cannot fill glass_bottle from ${name}; target a water source block (level 0)`
            : "fluid container use requires bucket, water_bucket, lava_bucket, or glass_bottle (on water)"
        );
      }
      if (typeof bot.activateBlock !== "function") {
        reject("unsupported", "the transport does not support block use");
      }
      if (
        request.item.endsWith("_pickaxe") ||
        request.item.endsWith("_sword")
      ) {
        reject(
          "not_block_usable",
          `${request.item} does not break or alter blocks via item.use (right-click); use block.mine to break blocks or interact for interactive blocks`
        );
      }
      if (request.item.endsWith("_hoe")) {
        if (!TILLABLE_BLOCKS.has(name)) {
          reject(
            "not_tillable",
            `cannot till ${name} at (${cellKey(position)}) with ${request.item}: hoes only till dirt, grass_block, dirt_path, coarse_dirt, or rooted_dirt (use block.mine to break blocks)`
          );
        }
        if (name === "dirt" || name === "grass_block" || name === "dirt_path") {
          const abovePos = { x: position.x, y: position.y + 1, z: position.z };
          const aboveRead = readBlock(bot, abovePos);
          const aboveName = aboveRead.status === "observed" ? blockNameOf(aboveRead.block) : null;
          if (
            aboveRead.status === "observed" &&
            (isSolidFluidSupport(aboveRead) || (aboveName !== null && !AIR_BLOCKS.has(aboveName)))
          ) {
            reject(
              "blocked_above",
              `cannot till ${name} at (${cellKey(position)}): cell above (${cellKey(abovePos)}) is occupied by ${aboveName ?? "solid"} (tilling requires air above); clear it first`
            );
          }
        }
      }
      if (FARMLAND_CROP_ITEMS.has(request.item) && name !== "composter") {
        const abovePos = { x: position.x, y: position.y + 1, z: position.z };
        if (name === "farmland") {
          const aboveRead = readBlock(bot, abovePos);
          const aboveName = aboveRead.status === "observed" ? blockNameOf(aboveRead.block) : null;
          if (aboveName !== null && !AIR_BLOCKS.has(aboveName)) {
            reject(
              "blocked_above",
              `cannot plant ${request.item} on farmland (${cellKey(position)}): cell above (${cellKey(abovePos)}) is occupied by ${aboveName}`
            );
          }
        } else if (AIR_BLOCKS.has(name)) {
          const below = { ...position, y: position.y - 1 };
          const support = readBlock(bot, below);
          if (support.status !== "observed" || blockNameOf(support.block) !== "farmland") {
            reject("not_plantable", `cannot plant ${request.item} at (${cellKey(position)}): requires observed farmland directly below at (${cellKey(below)})`);
          }
          if (eye !== null && distance(eye, blockCenter(below)) > INTERACT_REACH) {
            reject("out_of_reach", `farmland (${cellKey(below)}) is beyond ${INTERACT_REACH} blocks`);
          }
          cropTarget = { position, block: read.block };
          block = support.block;
          blockPosition = below;
        } else {
          reject(
            "not_plantable",
            `cannot plant ${request.item} on ${name} at (${cellKey(position)}): requires farmland (till dirt/grass_block with a hoe first, then plant on farmland with block.place at (${cellKey(abovePos)}) support=(${cellKey(position)}) face="up")`
          );
        }
      }
    }
    targetKey = cellKey(position);
    if (isHandAgnosticInteractBlock(name) && isHandAgnosticInteractBlock(request.item)) {
      missingItemHint = ` (item.use uses a held inventory item; to activate the placed ${name} at (${targetKey}), use interact with emptyHand: true or a held item)`;
    }
  }
  const activateItem = bot.activateItem?.bind(bot);
  const deactivateItem = bot.deactivateItem?.bind(bot);
  const activateBlock = bot.activateBlock?.bind(bot);
  if (typeof activateItem !== "function" || typeof deactivateItem !== "function") {
    reject("unsupported", "the transport does not support item use");
  }

  const observePosition = fluidInteraction?.observeCell ?? cropTarget?.position ?? blockPosition;
  const observeBeforeRead =
    fluidInteraction === null ? null : readBlock(bot, fluidInteraction.observeCell);
  const beforeSignature =
    fluidInteraction !== null
      ? observeBeforeRead !== null && observeBeforeRead.status === "observed"
        ? blockSignature(observeBeforeRead.block)
        : null
      : blockSignature(cropTarget?.block ?? block);
  const abovePosition =
    fluidInteraction !== null || cropTarget !== null || blockPosition === null
      ? null
      : { x: blockPosition.x, y: blockPosition.y + 1, z: blockPosition.z };
  const aboveBeforeRead =
    abovePosition === null ? null : readBlock(bot, abovePosition);
  const aboveBeforeSignature =
    aboveBeforeRead !== null && aboveBeforeRead.status === "observed"
      ? blockSignature(aboveBeforeRead.block)
      : null;
  execution.markStarted();
  execution.checkContext();
  const initialHand = handReadback(bot);
  const beforeHeldName = initialHand.known ? (initialHand.item?.name ?? null) : undefined;
  const prepared = await prepareHeldItem(execution, inventoryItemName, request.inventorySlot, undefined, undefined, missingItemHint);
  if (prepared.kind === "outcome") return prepared.outcome;
  const heldDurabilityBefore = readHeldDurability(bot);

  if (block !== null && blockPosition !== null) {
    const originalName = blockNameOf(block);
    const current = readBlock(bot, blockPosition);
    const crop = cropTarget === null ? null : readBlock(bot, cropTarget.position);
    if (
      current.status !== "observed" || blockNameOf(current.block) !== originalName ||
      (crop !== null && (crop.status !== "observed" || blockSignature(crop.block) !== beforeSignature))
    ) {
      const readbackKnown = current.status === "observed" && (crop === null || crop.status === "observed");
      return Object.freeze({
        status: "failed",
        sdkOutcome: "unknown",
        observedOutcome: readbackKnown ? "not_observed" : "unknown",
        stopReason: readbackKnown ? "stale_target" : "target_unreadable",
        expectedEffects: Object.freeze([
          Object.freeze({
            kind: "block.identity",
            target: targetKey,
            expected: { item: request.item },
          }),
        ]),
        observedEffects: Object.freeze([]),
        effectsKnown: readbackKnown,
        attribution: readbackKnown ? "not_observed" : "unknown",
        evidenceRefs: Object.freeze([`readback:${execution.actionId}:target_before_use`]),
        summary: `use_item did not activate: the target changed after the precheck` +
          mainHandReplacementNote(bot, prepared.preparedWrite, beforeHeldName),
      });
    }
    block = current.block;
  }

  const observedBefore = Object.freeze({
    kind: block === null ? "self.use_item" : "block.identity",
    target: targetKey,
    observed: block === null ? request.item : blockReadback(cropTarget?.block ?? block),
    source: "readback" as const,
    observedAt: execution.now(),
  });
  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: block === null ? "self.use_item" : "block.identity",
      target: targetKey,
      expected: {
        item: request.item,
        ...(fluidInteraction === null
          ? {}
          : {
              fluidOperation: fluidInteraction.kind,
              fluid: fluidInteraction.fluid,
              observeCell: cellKey(fluidInteraction.observeCell),
            }),
      },
    }),
  ]);

  const boatIdsBefore = isBoatItem(request.item)
    ? new Set(readBoatEntities(bot).map((entry) => entry.id))
    : null;
  const boatReferencePos =
    boatPlacement !== null ? blockCenter(boatPlacement.targetCell) : selfPosition(bot);
  const findSpawnedBoat = (): BoatEntitySummary | null => {
    if (boatIdsBefore === null) return null;
    let nearest: BoatEntitySummary | null = null;
    let nearestDist = Infinity;
    for (const entry of readBoatEntities(bot)) {
      if (boatIdsBefore.has(entry.id)) continue;
      const dist = boatReferencePos === null ? 0 : distance(entry.position, boatReferencePos);
      if (boatReferencePos !== null && dist > 6) continue;
      if (nearest === null || dist < nearestDist) {
        nearest = entry;
        nearestDist = dist;
      }
    }
    return nearest;
  };
  const throwTargetAimPoint =
    bareItem === "ender_pearl" && target.kind === "block"
      ? blockCenter(target.position)
      : null;
  const rayAimPoint =
    fluidInteraction?.aimPoint ?? boatPlacement?.aimPoint ?? throwTargetAimPoint;
  const throwOrigin = throwingEnderEye ? selfEyePosition(bot) ?? selfPosition(bot) : null;
  // Mineflayer indexes both projectiles and dropped items by their server entity ID.
  const entityIdsBefore = throwingEnderEye && isRecord(bot.entities)
    ? new Set(Object.keys(bot.entities).map(Number))
    : null;
  const pourEyeBefore = fluidInteraction?.kind === "pour" ? selfEyePosition(bot) : null;
  const pourSearchCenters: MinecraftBlockPosition[] =
    fluidInteraction?.kind === "pour"
      ? [
          fluidInteraction.observeCell,
          ...(pourEyeBefore === null
            ? []
            : [
                {
                  x: Math.floor(pourEyeBefore.x),
                  y: Math.floor(pourEyeBefore.y),
                  z: Math.floor(pourEyeBefore.z),
                },
              ]),
        ]
      : [];
  const nearbyFluidSourcesBefore =
    fluidInteraction?.kind === "pour"
      ? collectNearbyFluidSources(bot, pourSearchCenters, fluidInteraction.fluid, 2)
      : null;

  let interrupted: string | null = null;
  let sdkError: unknown = null;
  let activated = false;
  let useInvoked = false;
  try {
    execution.checkContext();
    if (rayAimPoint !== null) {
      ensureNotAborted(execution);
      const eyeNow = selfEyePosition(bot);
      if (eyeNow !== null && typeof bot.look === "function") {
        const dx = rayAimPoint.x - eyeNow.x;
        const dy = rayAimPoint.y - eyeNow.y;
        const dz = rayAimPoint.z - eyeNow.z;
        const yaw = normalizeYaw(Math.atan2(-dx, -dz));
        const pitch = Math.atan2(dy, Math.hypot(dx, dz));
        await raceWithSignal(
          () => execution.runSdk(() => Promise.resolve(bot.look?.(yaw, pitch, true))),
          execution.signal
        );
        // `bot.look(..., true)` updates local yaw/pitch immediately without waiting
        // for `updatePosition` to transmit the look packet; wait one physics tick
        // so the server receives the new facing angle before `activateItem`.
        if (typeof bot.waitForTicks === "function") {
          await raceWithSignal(
            () => execution.runSdk(() => Promise.resolve(bot.waitForTicks?.(1))),
            execution.signal
          );
        } else {
          await execution.sleep(60);
        }
      }
      ensureNotAborted(execution);
      useInvoked = true;
      execution.runSdk(activateItem);
    } else if (block === null) {
      ensureNotAborted(execution);
      useInvoked = true;
      execution.runSdk(activateItem);
      activated = true;
      await execution.sleep(200);
      execution.runSdk(deactivateItem);
      activated = false;
    } else {
      const fv = target.kind === "block" && target.face !== undefined ? FACE_VECTORS[target.face] : undefined;
      await raceWithSignal(
        () =>
          execution.runSdk(() =>
            Promise.resolve(
              fv === undefined
                ? activateBlock?.(block)
                : activateBlock?.(block, new Vec3(fv.x, fv.y, fv.z))
            )
          ),
        execution.signal,
        () => {
          useInvoked = true;
        }
      );
    }
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) interrupted = interruptionCause(execution);
    else sdkError = error;
  } finally {
    if (activated) {
      try {
        // Mineflayer 4.39.0 `deactivateItem` writes `block_dig` (status 5),
        // not `use_item`; the cleanup allowlist must match the locked SDK.
        execution.runCleanup(["block_dig"], () => deactivateItem());
      } catch {
        // The receipt reports the uncertain state.
      }
    }
  }

  const useTargetPosition = block === null ? null : observePosition;
  // Inventory packets settle during flight observation, under the same action deadline.
  const inventorySettleUntil = throwingEnderEye ? Math.min(execution.deadline, execution.now() + 500) : null;
  const eyeTrajectory = useInvoked && throwOrigin !== null && entityIdsBefore !== null
    ? await observeEnderEyeFlight(execution, throwOrigin, entityIdsBefore)
    : null;
  if (throwingEnderEye && execution.signal.aborted) interrupted ??= interruptionCause(execution);
  let targetChanged = false;
  if (boatPlacement !== null) {
    try {
      targetChanged = await waitForCondition(
        execution,
        () => {
          if (findSpawnedBoat() !== null) return true;
          if (prepared.resourceBefore !== null) {
            const delta = countDelta(prepared.resourceBefore, countSignature(bot));
            const consumed = delta.find((c) => c.item === request.item && (c.delta ?? 0) < 0);
            if (consumed !== undefined) return true;
          }
          return false;
        },
        700
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
    }
  } else if (useTargetPosition !== null) {
    let blockStateChanged = false;
    let itemConsumedAt: number | null = null;
    let pourSwapObservedAt: number | null = null;
    try {
      await waitForCondition(
        execution,
        () => {
          const read = readBlock(bot, useTargetPosition);
          if (read.status === "observed") {
            if (fluidInteraction?.kind === "pour") {
              if (isFluidPourConfirmedAt(read.block, fluidInteraction.fluid)) {
                blockStateChanged = true;
                return true;
              }
            } else if (
              fluidInteraction?.kind !== "fill_bottle" &&
              blockSignature(read.block) !== beforeSignature
            ) {
              blockStateChanged = true;
              return true;
            }
          }
          if (abovePosition !== null && aboveBeforeSignature !== null) {
            const aboveNow = readBlock(bot, abovePosition);
            if (
              aboveNow.status === "observed" &&
              blockSignature(aboveNow.block) !== aboveBeforeSignature
            ) {
              blockStateChanged = true;
              return true;
            }
          }
          // For fluid bucket actions (e.g., scooping from an infinite 2x2 water
          // spring), the container swap in inventory may be the first observable
          // change. For pouring, wait a brief settle window so a misplaced pour
          // does not prematurely claim success before verifying the target cell.
          if (fluidInteraction !== null && prepared.resourceBefore !== null) {
            const delta = countDelta(prepared.resourceBefore, countSignature(bot));
            const consumed = delta.find((c) => c.item === request.item && (c.delta ?? 0) < 0);
            const gained = delta.find(
              (c) => c.item === fluidInteraction.expectedItem && (c.delta ?? 0) > 0
            );
            if (consumed !== undefined && gained !== undefined) {
              if (fluidInteraction.kind === "pour") {
                pourSwapObservedAt ??= execution.now();
                if (execution.now() - pourSwapObservedAt >= 180) return true;
              } else {
                blockStateChanged = true;
                return true;
              }
            }
          }
          if (throwTargetAimPoint !== null && prepared.resourceBefore !== null) {
            const delta = countDelta(prepared.resourceBefore, countSignature(bot));
            const consumed = delta.find((c) => c.item === request.item && (c.delta ?? 0) < 0);
            if (consumed !== undefined) {
              blockStateChanged = true;
              return true;
            }
          }
          if (
            fluidInteraction === null &&
            throwTargetAimPoint === null &&
            prepared.resourceBefore !== null
          ) {
            const consumed = countDelta(prepared.resourceBefore, countSignature(bot)).some(
              (change) => change.item === inventoryItemName && (change.delta ?? 0) < 0
            );
            if (consumed) {
              // Allow a short settle window for a paired block_change packet before concluding state stayed unchanged.
              itemConsumedAt ??= execution.now();
              if (execution.now() - itemConsumedAt >= 120) return true;
            }
          }
          return false;
        },
        700
      );
      targetChanged = blockStateChanged;
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
    }
  }
  // The inventory update can arrive after the target effect. A readable model
  // is not proof that the consumption is settled until a post-effect change
  // (count or held-item durability) has been observed.
  let inventoryFresh = false;
  if (prepared.resourceBefore !== null) {
    const beforeEntries = inventorySignature(prepared.resourceBefore);
    try {
      inventoryFresh = await waitForCondition(
        execution,
        () =>
          inventorySignature(countSignature(bot)) !== beforeEntries ||
          (heldDurabilityBefore !== null && readHeldDurability(bot) !== heldDurabilityBefore),
        inventorySettleUntil === null ? 500 : Math.max(0, inventorySettleUntil - execution.now())
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
      inventoryFresh = false;
    }
  }
  const afterItems = countSignature(bot);
  const spawnedBoat = findSpawnedBoat();
  const finalBlockRead =
    useTargetPosition === null ? null : readBlock(bot, useTargetPosition);
  const blockReadbackKnown = finalBlockRead === null || finalBlockRead.status === "observed";
  const inventoryKnown =
    prepared.resourceBefore !== null && afterItems !== null && inventoryFresh;
  const verifiesBlock =
    block !== null && boatPlacement === null && throwTargetAimPoint === null;
  const spawnObserved = spawnedBoat !== null || eyeTrajectory !== null;
  const effectsKnown = verifiesBlock ? blockReadbackKnown && inventoryKnown : spawnObserved || inventoryKnown;
  const resourceChanges = countDelta(prepared.resourceBefore, afterItems);
  // An unrelated inventory change does not confirm use of the requested item.
  const requestedDelta = resourceChanges.find((change) => change.item === inventoryItemName);
  const itemConsumed = requestedDelta !== undefined && (requestedDelta.delta ?? 0) < 0;
  const fluidContainerSwapped =
    fluidInteraction !== null &&
    itemConsumed &&
    resourceChanges.some(
      (change) => change.item === fluidInteraction.expectedItem && (change.delta ?? 0) > 0
    );
  const consumedOnBlock =
    verifiesBlock && fluidInteraction === null && blockReadbackKnown && itemConsumed;
  const pourTargetConfirmed =
    fluidInteraction?.kind === "pour" &&
    finalBlockRead !== null &&
    finalBlockRead.status === "observed" &&
    isFluidPourConfirmedAt(finalBlockRead.block, fluidInteraction.fluid);
  const misplacedFluidPour =
    fluidInteraction?.kind === "pour" &&
    fluidContainerSwapped &&
    finalBlockRead !== null &&
    finalBlockRead.status === "observed" &&
    !pourTargetConfirmed;
  const changed =
    fluidInteraction?.kind === "pour"
      ? pourTargetConfirmed || (fluidContainerSwapped && !blockReadbackKnown)
      : fluidInteraction?.kind === "fill_bottle"
        ? fluidContainerSwapped
        : verifiesBlock
          ? targetChanged || fluidContainerSwapped || consumedOnBlock
          : spawnObserved || itemConsumed;
  const observedEffects = Object.freeze([
    observedBefore,
    ...(finalBlockRead === null || finalBlockRead.status !== "observed"
      ? []
      : [
          Object.freeze({
            kind: "block.identity",
            target: targetKey,
            observed: blockReadback(finalBlockRead.block),
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]),
    ...(spawnedBoat === null
      ? []
      : [
          Object.freeze({
            kind: "entity.spawned",
            target: String(spawnedBoat.id),
            observed: spawnedBoat,
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]),
    ...(eyeTrajectory === null ? [] : [
      readbackEffect(execution, "entity.trajectory", String(eyeTrajectory.entityId), eyeTrajectory),
    ]),
    ...(resourceChanges.length > 0
      ? [
          Object.freeze({
            kind: "inventory.delta",
            target: request.item,
            observed: resourceChanges,
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
  ]);
  const targetKnown = verifiesBlock ? blockReadbackKnown
    : spawnObserved || (prepared.resourceBefore !== null && afterItems !== null);
  const status = changed
    ? "completed"
    : misplacedFluidPour
      ? "failed"
      : !targetKnown
        ? "unknown"
        : interrupted !== null
          ? "cancelled"
          : sdkError !== null
            ? "failed"
            : "unknown";
  const misplacedPourMessage = (() => {
    if (!misplacedFluidPour || fluidInteraction?.kind !== "pour" || finalBlockRead?.status !== "observed") {
      return null;
    }
    const actualName = blockNameOf(finalBlockRead.block) ?? "unknown";
    const actualLevel = FLUID_BLOCKS.has(actualName) ? readFluidLevel(finalBlockRead.block) : null;
    const actualDesc =
      actualLevel !== null && actualLevel > 0
        ? `${actualName} (${actualLevel >= 8 ? "falling" : "flowing"}, level ${actualLevel})`
        : actualName;
    const observeKey = cellKey(fluidInteraction.observeCell);
    const afterSources = collectNearbyFluidSources(bot, pourSearchCenters, fluidInteraction.fluid, 2);
    const newlyPlaced = [...afterSources.entries()]
      .filter(([key]) => key !== observeKey && !nearbyFluidSourcesBefore?.has(key))
      .map(([, pos]) => pos)
      .sort(
        (a, b) =>
          distance(blockCenter(a), blockCenter(fluidInteraction.observeCell)) -
          distance(blockCenter(b), blockCenter(fluidInteraction.observeCell))
      )
      .slice(0, 3)
      .map((pos) => `(${cellKey(pos)})`);
    const sourceHint =
      newlyPlaced.length > 0
        ? `; newly observed ${fluidInteraction.fluid} source at ${newlyPlaced.join(", ")} — scoop it with an empty bucket and retry from an unobstructed angle`
        : `; verify nearby blocks and retry from an unobstructed angle`;
    return `${request.item} emptied into bucket, but target (${observeKey}) is ${actualDesc} instead of a ${fluidInteraction.fluid} source (level 0)${sourceHint}`;
  })();
  const diagnostics = [
    ...(changed ? (afterEffectNote(interrupted, sdkError) ?? []) : []),
    ...(misplacedPourMessage === null ? [] : [misplacedPourMessage]),
    ...(prepared.resourceBefore !== null && afterItems !== null && !inventoryFresh
      ? [
          "the inventory was readable but had not reflected the item change within the observation window; consumption is unknown",
        ]
      : []),
  ];
  const consumableHoldHint =
    !changed && CONSUMABLE_FOOD_OR_DRINK_ITEMS.has(request.item)
      ? `${request.item} is a consumable food/drink requiring continuous right-click (~1800ms); brief use_item does not consume it (continuous hold is supported by item.use_hold({ item: "${request.item}", durationMs: 1800 }))`
      : null;
  const bottleDroppedHint =
    !changed &&
    fluidInteraction?.kind === "fill_bottle" &&
    itemConsumed &&
    !fluidContainerSwapped
      ? "glass_bottle was consumed without adding a water bottle (potion) to inventory; inventory may be full and the filled potion dropped nearby"
      : null;
  const fluidScoopHint =
    !changed &&
    !itemConsumed &&
    (fluidInteraction?.kind === "scoop" || fluidInteraction?.kind === "fill_bottle") &&
    targetKnown &&
    interrupted === null &&
    sdkError === null
      ? (() => {
          const eyeAfter = selfEyePosition(bot);
          const blocker =
            eyeAfter === null
              ? null
              : findRayOccluder(
                  (cell) => fluidScoopOutlineBlockerAt(bot, cell),
                  eyeAfter,
                  fluidInteraction.aimPoint,
                  fluidInteraction.observeCell
                );
          return blocker === null
            ? null
            : `aim ray passed through ${blocker.name} at (${blocker.x},${blocker.y},${blocker.z}); blocks with outlines or closer fluid sources intercept ${fluidInteraction.kind === "fill_bottle" ? "bottle" : "bucket"} raycasts — move closer or to an unobstructed angle`;
        })()
      : null;
  const boatPlacementHint =
    !changed &&
    isBoatItem(request.item) &&
    targetKnown &&
    interrupted === null &&
    sdkError === null
      ? boatPlacement !== null
        ? `check that 2x2 space above (${cellKey(boatPlacement.targetCell)}) is clear of solid blocks (including adjacent shore blocks at water level y=${boatPlacement.targetCell.y} for ~1.375w boat hull) and line of sight is unobstructed`
        : `${request.item} places a boat entity onto water or solid ground along your look ray — pass target: { kind: "block", position: { x, y, z } } pointing at a reachable water or solid block`
      : null;
  const blockActivationHint =
    !changed &&
    consumableHoldHint === null &&
    fluidInteraction === null &&
    boatPlacement === null &&
    block !== null &&
    targetKnown &&
    interrupted === null &&
    sdkError === null
      ? "item.use performs right-click activation on an existing block; to break a block use block.mine, and to place a block use block.place"
      : null;
  const noEffectHint = !changed && throwingEnderEye
    ? "no ender_eye consumption or eye_of_ender spawn was observed, and ender_eye only locates strongholds in the Overworld"
    : consumableHoldHint ?? bottleDroppedHint ?? fluidScoopHint ?? boatPlacementHint ?? blockActivationHint;
  if (noEffectHint !== null) diagnostics.push(noEffectHint);
  let summary: string;
  if (eyeTrajectory !== null) {
    const { entityId, firstPosition, lastPosition, horizontalDistance, bearingDegrees, cardinal,
      displacement, verticalTrend, outcome, dropEntityId, dropPosition } = eyeTrajectory;
    const start = eyeTrajectory.sampleCount >= 2 ? firstPosition : eyeTrajectory.throwOrigin;
    const coords = (p: MinecraftActionVec3) => `(${p.x.toFixed(2)},${p.y.toFixed(2)},${p.z.toFixed(2)})`;
    const bearing = bearingDegrees === null ? "undetermined" : `${Number(bearingDegrees.toFixed(1)) % 360}° ${cardinal}`;
    const dropSuffix =
      dropPosition === undefined
        ? ""
        : ` (dropEntityId=${dropEntityId} ${describeEnderEyeDropLanding(bot, dropPosition, coords)})`;
    const shortTimeoutNote =
      outcome === "in_flight" &&
      (interrupted === null || interrupted === "timeout") &&
      request.timeoutMs !== undefined &&
      request.timeoutMs < ENDER_EYE_FLIGHT_WINDOW_MS
        ? `; observation ended early at caller timeoutMs=${request.timeoutMs} before ~4-5s flight finished (omit timeoutMs or pass >=6500 to observe drop/shatter)`
        : "";
    summary =
      `use_item ${request.item} observed eye_of_ender entityId=${entityId}: ` +
      `bearing=${bearing}, horiz=${horizontalDistance.toFixed(2)}, dy=${displacement.dy.toFixed(2)} (${verticalTrend}), ` +
      `outcome=${outcome}${dropSuffix}${shortTimeoutNote}; ` +
      `from ${coords(start)} to ${coords(lastPosition)} ` +
      `[signals stronghold starter chunk XZ at fixed y=0 (>12m rises ~+8), not portal room or true Y]`;
  } else if (spawnedBoat !== null) {
    summary = `use_item ${request.item} placed ${spawnedBoat.name} (entityId=${spawnedBoat.id}) at (${spawnedBoat.position.x.toFixed(1)},${spawnedBoat.position.y.toFixed(1)},${spawnedBoat.position.z.toFixed(1)})`;
  } else if (fluidInteraction?.kind === "fill_bottle" && changed) {
    summary = `use_item ${request.item} filled water bottle (potion) from water at (${cellKey(fluidInteraction.observeCell)})`;
  } else if (!targetChanged && !fluidContainerSwapped && consumedOnBlock) {
    const consumedCount = Math.abs(requestedDelta?.delta ?? 0);
    const finalBlock = finalBlockRead?.status === "observed" ? finalBlockRead.block : null;
    const finalBlockLabel = formatBlockLabelWithState(
      blockNameOf(finalBlock) ?? "block",
      blockPropertiesOf(finalBlock)
    );
    summary = `use_item ${request.item} consumed ${consumedCount}x ${inventoryItemName} on ${targetKey} (block state unchanged at ${finalBlockLabel})`;
  } else if (misplacedPourMessage !== null) {
    summary = `use_item ${misplacedPourMessage}`;
  } else {
    summary = changed ? `use_item ${request.item} had an observed effect on ${targetKey}`
      : `use_item ${request.item} returned without an observed effect on ${targetKey}${noEffectHint === null ? "" : ` (${noEffectHint})`}`;
  }
  return Object.freeze({
    status,
    sdkOutcome: useInvoked
      ? sdkError !== null
        ? "threw"
        : interrupted === null
          ? "returned"
          : "unknown"
      : "not_invoked",
    observedOutcome: changed ? "confirmed" : targetKnown ? "not_observed" : "unknown",
    stopReason: changed
      ? null
      : misplacedFluidPour
        ? "misplaced_fluid_pour"
        : !targetKnown
          ? "readback_unknown"
          : (interrupted ??
            (sdkError !== null ? "sdk_error" : "effect_unconfirmed")),
    expectedEffects,
    observedEffects,
    effectsKnown,
    attribution: changed ? "exact_target_effect" : effectsKnown ? "not_observed" : "unknown",
    diagnostics: diagnostics.length > 0 ? Object.freeze(diagnostics) : undefined,
    evidenceRefs: Object.freeze([
      `readback:${execution.actionId}:use_before`,
      `readback:${execution.actionId}:use_after`,
    ]),
    resourceChanges,
    summary: summary + mainHandReplacementNote(bot, prepared.preparedWrite, beforeHeldName),
  });
}

function offHandItemName(bot: MinecraftActionBotView): string | null {
  const offHand = readEquipmentSlot(bot, "off-hand");
  return isRecord(offHand) && typeof offHand.name === "string"
    ? offHand.name
    : null;
}

function mainHandReplacementNote(
  bot: MinecraftActionBotView,
  preparedWrite: boolean,
  beforeHeldName: string | null | undefined
): string {
  if (!preparedWrite || beforeHeldName === undefined || beforeHeldName === null) return "";
  const afterHand = handReadback(bot);
  if (!afterHand.known) return "";
  const afterHeldName = afterHand.item?.name ?? null;
  if (afterHeldName === beforeHeldName) return "";
  return afterHeldName === null
    ? `; main hand is now empty (replaced ${beforeHeldName})`
    : `; main hand now holds ${afterHeldName} (replaced ${beforeHeldName})`;
}

/**
 * B10 one-shot continuous use (shield block, bow draw, fishing cast).
 *
 * The caller supplies the exact item and the bounded hold time. Supports both
 * main hand and off-hand (e.g., raising a shield equipped in slot 45 while
 * keeping a weapon in main hand via `bot.activateItem(true)`). Cancellation
 * performs the same bounded release. A hold is not a combat/survival policy
 * and never repeats or retargets itself.
 */
export async function executeUseItemHold(
  execution: MinecraftActionExecution,
  request: MinecraftUseItemHoldActionRequest
): Promise<MinecraftActionOutcome> {
  if (typeof request.item !== "string" || request.item.length === 0) {
    reject("invalid_input", "item must be a non-empty item name");
  }
  const bareItem = request.item.replace(/^minecraft:/, "");
  if (/_(sword|pickaxe|axe|shovel|hoe)$/.test(bareItem)) {
    reject(
      "invalid_input",
      `${request.item} is a tool or melee weapon, not a hold-use item; use item.equip to hold it and entity.hit or entity.engage to attack entities (or block.mine / block.excavate for blocks)`
    );
  }
  if (bareItem === "ender_eye") {
    reject(
      "requires_brief_use",
      `${request.item} is a brief-throw item, not a continuous hold; use item.use({ item: "ender_eye", target: { kind: "self" } }) to throw it and observe its flight trajectory and drop`
    );
  }
  const botForHoldCheck = execution.bot;
  const registryForHoldCheck = isRecord(botForHoldCheck.registry) ? botForHoldCheck.registry : null;
  const foodsByNameForHoldCheck =
    registryForHoldCheck !== null && isRecord(registryForHoldCheck.foodsByName)
      ? registryForHoldCheck.foodsByName
      : null;
  const isHoldUsableItem =
    CONSUMABLE_FOOD_OR_DRINK_ITEMS.has(bareItem) ||
    ALWAYS_CONSUMABLE_ITEMS.has(bareItem) ||
    bareItem.endsWith("_potion") ||
    NON_CONSUMABLE_HOLD_TOOLS.has(bareItem) ||
    (foodsByNameForHoldCheck !== null &&
      Object.prototype.hasOwnProperty.call(foodsByNameForHoldCheck, bareItem));
  if (!isHoldUsableItem) {
    reject(
      "invalid_input",
      `${request.item} does not support continuous right-click hold use (only consumable foods/drinks, potions, shields, bows, crossbows, tridents, spyglasses, goat horns, brushes, or fishing rods can be held in use; do not use item.hold or item.use_hold as a wait timer — use session__schedule_wakeup to wait or perform other actions)`
    );
  }
  if (
    request.hand !== undefined &&
    request.hand !== "main" &&
    request.hand !== "off-hand"
  ) {
    reject("invalid_input", 'hand must be "main" or "off-hand"');
  }
  validateInventorySlot(request.inventorySlot);
  if (
    !Number.isInteger(request.durationMs) ||
    request.durationMs < 50 ||
    request.durationMs > 30_000
  ) {
    reject("invalid_input", "durationMs must be an integer between 50 and 30000");
  }
  assertTimeoutBound(request.timeoutMs, 35_000, "timeoutMs");
  const { bot } = execution;
  const activateItem = bot.activateItem?.bind(bot);
  const deactivateItem = bot.deactivateItem?.bind(bot);
  if (typeof activateItem !== "function" || typeof deactivateItem !== "function") {
    reject("unsupported", "the transport does not support continuous item use");
  }
  const currentFood = finiteNumber(bot.food);
  if (currentFood !== null && currentFood >= 20 && isHungerGatedFood(bareItem)) {
    reject(
      "food_already_full",
      `food is already full (${currentFood}/20); ${request.item} cannot be eaten at full hunger (natural health regen is already active while food >= 18)`
    );
  }

  const useOffHand =
    request.hand === "off-hand" ||
    (request.hand === undefined &&
      (request.inventorySlot === 45 ||
        (offHandItemName(bot) === request.item &&
          heldItemName(bot) !== request.item)));

  let resourceBefore: ReturnType<typeof countSignature>;
  let beforeHeldName: string | null | undefined;
  let preparedWrite = false;
  if (useOffHand) {
    resourceBefore = countSignature(bot);
    const alreadyInOffHand =
      offHandItemName(bot) === request.item &&
      (request.inventorySlot === undefined || request.inventorySlot === 45);
    let itemToEquip: unknown = null;
    if (!alreadyInOffHand) {
      if (typeof bot.equip !== "function") {
        reject("unsupported", "the transport does not support equipping to off-hand");
      }
      itemToEquip = resolveInventoryItem(bot, request.item, request.inventorySlot);
    }
    execution.markStarted();
    execution.checkContext();
    if (!alreadyInOffHand) {
      let equipInvoked = false;
      try {
        await ensureNoOpenContainerWindow(execution, "preparing off-hand item");
        await raceWithSignal(
          () =>
            execution.runSdk(() =>
              Promise.resolve(bot.equip?.(itemToEquip, "off-hand"))
            ),
          execution.signal,
          () => {
            equipInvoked = true;
          }
        );
      } catch (error) {
        if (error instanceof MinecraftActionRejection) throw error;
        if (error instanceof MinecraftActionInterruption) {
          return preparationInterrupted(
            execution,
            request.item,
            equipInvoked,
            "the hold was interrupted while equipping the off-hand item"
          );
        }
        return Object.freeze({
          status: "failed",
          sdkOutcome: equipInvoked ? "threw" : "not_invoked",
          observedOutcome: "not_observed",
          stopReason: "off_hand_equip_failed",
          expectedEffects: Object.freeze([
            Object.freeze({
              kind: "self.use_item_hold",
              target: "off-hand",
              expected: { item: request.item, hand: "off-hand", durationMs: request.durationMs },
            }),
          ]),
          observedEffects: Object.freeze([]),
          effectsKnown: true,
          attribution: "not_observed",
          evidenceRefs: Object.freeze([]),
          summary: `failed to equip ${request.item} to off-hand: ${describeError(error)}`,
        });
      }
      if (offHandItemName(bot) !== request.item) {
        return Object.freeze({
          status: "failed",
          sdkOutcome: "returned",
          observedOutcome: "not_observed",
          stopReason: "off_hand_equip_unconfirmed",
          expectedEffects: Object.freeze([
            Object.freeze({
              kind: "self.use_item_hold",
              target: "off-hand",
              expected: { item: request.item, hand: "off-hand", durationMs: request.durationMs },
            }),
          ]),
          observedEffects: Object.freeze([
            Object.freeze({
              kind: "self.off_hand_item",
              target: "off-hand",
              observed: offHandItemName(bot),
              source: "readback" as const,
              observedAt: execution.now(),
            }),
          ]),
          effectsKnown: true,
          attribution: "not_observed",
          evidenceRefs: Object.freeze([`readback:${execution.actionId}:off_hand`]),
          summary: `${request.item} could not be confirmed in off-hand before hold`,
        });
      }
    }
  } else {
    execution.markStarted();
    execution.checkContext();
    const initialHand = handReadback(bot);
    beforeHeldName = initialHand.known ? (initialHand.item?.name ?? null) : undefined;
    const prepared = await prepareHeldItem(execution, request.item, request.inventorySlot);
    if (prepared.kind === "outcome") return prepared.outcome;
    resourceBefore = prepared.resourceBefore;
    preparedWrite = prepared.preparedWrite;
  }

  const activeHandLabel = useOffHand ? "off-hand" : "main";
  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "self.use_item_hold",
      target: useOffHand ? "off-hand" : "self",
      expected: {
        item: request.item,
        hand: activeHandLabel,
        durationMs: request.durationMs,
      },
    }),
  ]);
  const foodBefore = finiteNumber(bot.food);
  const shieldWear = () => {
    const item = useOffHand ? readEquipmentSlot(bot, "off-hand") : bot.heldItem;
    return isRecord(item) && item.name === "shield" ? finiteNumber(item.durabilityUsed) : null;
  };
  const healthBefore = bareItem === "shield" ? finiteNumber(bot.health) : null;
  const shieldWearBefore = bareItem === "shield" ? shieldWear() : null;
  let interrupted: string | null = null;
  let sdkError: unknown = null;
  let activated = false;
  let useInvoked = false;
  let releaseFailed = false;
  const holdStartedAt = execution.now();
  try {
    ensureNotAborted(execution);
    useInvoked = true;
    execution.runSdk(() => (useOffHand ? activateItem(true) : activateItem(false)));
    activated = true;
    await execution.sleep(request.durationMs);
    execution.checkContext();
    const finalAim = request.aimBeforeRelease?.();
    if (
      finalAim != null &&
      Number.isFinite(finalAim.yaw) &&
      Number.isFinite(finalAim.pitch) &&
      typeof bot.look === "function"
    ) {
      const clampedPitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, finalAim.pitch));
      await execution.runSdk(() => Promise.resolve(bot.look?.(finalAim.yaw, clampedPitch, true)));
      // Wait one server physics tick so the updated look packet is sent before release.
      await execution.sleep(50);
      execution.checkContext();
    }
    execution.runSdk(deactivateItem);
    activated = false;
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) interrupted = interruptionCause(execution);
    else sdkError = error;
  } finally {
    if (activated) {
      try {
        execution.runCleanup(["block_dig"], () => deactivateItem());
        activated = false;
      } catch {
        releaseFailed = true;
      }
    }
  }
  const heldForMs = Math.max(0, execution.now() - holdStartedAt);
  const healthAfter = bareItem === "shield" ? finiteNumber(bot.health) : null;
  const shieldWearAfter = bareItem === "shield" ? shieldWear() : null;
  const foodAfter = finiteNumber(bot.food);
  const foodChanged =
    foodBefore !== null && foodAfter !== null && foodAfter !== foodBefore;
  const heldAfter = useOffHand ? offHandItemName(bot) : heldItemName(bot);
  const afterItems = countSignature(bot);
  const inventoryKnown = resourceBefore !== null && afterItems !== null;
  const resourceChanges = countDelta(resourceBefore, afterItems);
  const itemConsumed = resourceChanges.some(
    (change) => change.item === request.item && (change.delta ?? 0) < 0
  );
  const heldReplacedByEffect =
    itemConsumed &&
    heldAfter !== null &&
    resourceChanges.some(
      (change) => change.item === heldAfter && (change.delta ?? 0) > 0
    );
  const heldConfirmed =
    heldAfter === request.item ||
    (heldAfter === null && itemConsumed) ||
    heldReplacedByEffect;
  const effectsKnown = inventoryKnown && !releaseFailed;
  const observedEffects = Object.freeze([
    Object.freeze({
      kind: useOffHand ? "self.off_hand_item" : "self.held_item",
      target: useOffHand ? "off-hand" : "hand",
      observed: heldAfter,
      source: "readback" as const,
      observedAt: execution.now(),
    }),
    ...(foodChanged
      ? [
          Object.freeze({
            kind: "self.food",
            target: "self",
            observed: { before: foodBefore, after: foodAfter },
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
    ...(resourceChanges.length > 0
      ? [
          Object.freeze({
            kind: "inventory.delta",
            target: request.item,
            observed: resourceChanges,
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
  ]);
  const status: MinecraftActionOutcome["status"] = releaseFailed
    ? "unknown"
    : sdkError !== null
      ? activated
        ? "unknown"
        : "failed"
      : interrupted !== null
        ? "cancelled"
        : heldConfirmed
          ? "completed"
          : "unknown";
  const consumptionNote =
    itemConsumed || foodChanged
      ? ` (${[
          ...(itemConsumed ? ["consumed"] : []),
          ...(foodChanged ? [`food ${foodBefore}->${foodAfter}`] : []),
        ].join(", ")})`
      : "";
  const shieldNotes: string[] = [];
  if (status === "completed" && bareItem === "shield") {
    if (shieldWearBefore !== null && shieldWearAfter !== null && shieldWearAfter > shieldWearBefore) {
      shieldNotes.push(`shield durability -${shieldWearAfter - shieldWearBefore}`);
    }
    if (healthBefore !== null && healthAfter !== null && healthAfter < healthBefore) {
      shieldNotes.push(`health ${healthBefore}->${healthAfter}`);
    }
    const feet = selfPosition(bot);
    const yaw = isRecord(bot.entity) ? finiteNumber(bot.entity.yaw) : null;
    if (feet !== null && yaw !== null && isRecord(bot.entities)) {
      let nearest: { name: string; distance: number; dot: number; hostile: boolean } | null = null;
      const forwardX = -Math.sin(yaw);
      const forwardZ = -Math.cos(yaw);
      for (const entity of Object.values(bot.entities)) {
        if (!isRecord(entity) || entity === bot.entity || entity.isValid === false) continue;
        const hostile = entity.type === "hostile" || entity.kind === "Hostile mobs";
        if (!hostile && entity.type !== "mob") continue;
        const position = vec3Of(entity.position);
        if (position === null) continue;
        const separation = distance(feet, position);
        if (separation > 6 || (nearest !== null && separation >= nearest.distance)) continue;
        nearest = {
          name: entityNameOf(entity) ?? "unknown",
          distance: separation,
          dot: forwardX * (position.x - feet.x) + forwardZ * (position.z - feet.z),
          hostile,
        };
      }
      if (nearest !== null && nearest.dot < 0) {
        shieldNotes.push(`note: nearest ${nearest.hostile ? "hostile" : "mob"} ${nearest.name} is behind your facing direction — shield only blocks attacks from the front`);
      }
    }
  }
  const shieldNote = shieldNotes.length === 0 ? "" : `; ${shieldNotes.join("; ")}`;
  const summary =
    status === "completed"
      ? `use_item_hold held ${request.item}${useOffHand ? " (off-hand)" : ""} for ${heldForMs}ms and released it${consumptionNote}${shieldNote}`
      : `use_item_hold ${request.item}${useOffHand ? " (off-hand)" : ""} ended as ${status}`;
  return Object.freeze({
    status,
    sdkOutcome: useInvoked
      ? interrupted !== null || sdkError !== null
        ? activated
          ? "unknown"
          : "threw"
        : "returned"
      : "not_invoked",
    observedOutcome: releaseFailed
      ? "unknown"
      : heldConfirmed
        ? "confirmed"
        : "not_observed",
    stopReason:
      status === "completed"
        ? null
        : releaseFailed
          ? "release_unconfirmed"
          : (interrupted ??
            (sdkError !== null ? "sdk_error" : "held_item_unconfirmed")),
    expectedEffects,
    observedEffects,
    effectsKnown,
    // A completed hold confirms the hand/control action, not an in-world
    // effect of using the item; do not claim target-effect attribution.
    attribution:
      status === "completed"
        ? "observed_but_unattributed"
        : effectsKnown
          ? "not_observed"
          : "unknown",
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:hold_after`]),
    resourceChanges,
    diagnostics:
      releaseFailed
        ? Object.freeze(["the SDK item release could not be confirmed"])
        : interrupted !== null
          ? Object.freeze([`the hold was interrupted after ${heldForMs}ms`])
          : undefined,
    summary: summary + mainHandReplacementNote(bot, preparedWrite, beforeHeldName),
  });
}

export async function executeHitEntity(
  execution: MinecraftActionExecution,
  request: MinecraftHitEntityActionRequest
): Promise<MinecraftActionOutcome> {
  if (!Number.isInteger(request.entityId) || request.entityId < 0) {
    reject("invalid_input", "entityId must be a non-negative integer");
  }
  if (
    request.expectedName !== undefined &&
    (typeof request.expectedName !== "string" || request.expectedName.length === 0)
  ) {
    reject("invalid_input", "expectedName must be a non-empty entity name");
  }
  assertTimeoutBound(request.timeoutMs, 5000, "timeoutMs");
  const { bot } = execution;
  if (typeof bot.attack !== "function") {
    reject("unsupported", "the transport does not support attacking");
  }
  const entity = findEntity(bot, request.entityId);
  if (entity === null || entity.isValid === false) {
    reject("entity_gone", `entity ${request.entityId} is not in the loaded entity collection`);
  }
  const name = entityNameOf(entity);
  if (request.expectedName !== undefined && name !== request.expectedName) {
    reject(
      "target_mismatch",
      `entity ${request.entityId} is ${name ?? "unknown"}, expected ${request.expectedName}`
    );
  }
  const selfEntityId =
    isRecord(bot.entity) && typeof bot.entity.id === "number"
      ? bot.entity.id
      : null;
  const targetRecord = isRecord(entity) ? entity : null;
  const targetEntityId = typeof targetRecord?.id === "number" ? targetRecord.id : request.entityId;
  if (selfEntityId !== null && targetEntityId === selfEntityId) {
    reject("non_attackable_entity", `cannot attack self entity ${request.entityId}`);
  }
  const entityType = typeof targetRecord?.type === "string" ? targetRecord.type : null;
  if (isNonAttackableEntity({ name, type: entityType })) {
    reject(
      "non_attackable_entity",
      `entity ${request.entityId} (${name ?? entityType ?? "unknown"}) cannot be attacked in Minecraft 1.20.1`
    );
  }
  const eye = selfEyePosition(bot);
  const position = vec3Of(entity.position);
  if (eye === null || position === null) {
    reject("target_unreadable", `entity ${request.entityId} position is unknown`);
  }
  const height = finiteNumber(entity.height) ?? 1.6;
  const width = finiteNumber(entity.width);
  const candidates = buildMeleeHitCandidates(eye, position, height, width);
  const inRange = candidates.filter(({ reach, limit }) => reach <= limit);
  if (inRange.length === 0) {
    const nearest = Math.min(...candidates.map(({ reach }) => reach));
    reject("out_of_reach", `entity ${request.entityId} is ${nearest.toFixed(2)} blocks away`);
  }
  let firstBlocker = "";
  const clearRay = inRange.find(({ aim, reach }) => {
    for (let travelled = 0.2; travelled < reach - 0.1; travelled += 0.2) {
      const ratio = travelled / reach;
      const sample = {
        x: Math.floor(eye.x + (aim.x - eye.x) * ratio),
        y: Math.floor(eye.y + (aim.y - eye.y) * ratio),
        z: Math.floor(eye.z + (aim.z - eye.z) * ratio),
      };
      const block = readBlock(bot, sample);
      if (block.status === "unknown") reject("line_of_sight_unknown", block.diagnostic);
      if (block.status === "not_loaded") {
        reject("line_of_sight_unknown", `block (${cellKey(sample)}) is not loaded`);
      }
      const blockName = blockNameOf(block.block);
      if (blockName !== null && !isPassableHitBlock(blockName)) {
        firstBlocker ||= `block (${cellKey(sample)}) is ${blockName}`;
        return false;
      }
    }
    return true;
  });
  if (clearRay === undefined) reject("occluded", firstBlocker);
  const { aim, reach } = clearRay;

  const observedBefore = Object.freeze({
    kind: "entity.present",
    target: `entity:${request.entityId}`,
    observed: {
      entityId: request.entityId,
      name,
      position,
      aimPoint: aim,
      distance: reach,
    },
    source: "readback" as const,
    observedAt: execution.now(),
  });
  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "entity.attack",
      target: `entity:${request.entityId}`,
      expected: { attacks: 1, entityPresentAfter: "unknown" },
    }),
  ]);

  execution.markStarted();
  execution.checkContext();
  let sdkError: unknown = null;
  let interrupted: string | null = null;
  let attackInvoked = false;
  let attackObservedAt: number | undefined;
  let disappeared = false;
  let hurtObserved = false;
  let hurtObservedAt: number | null = null;
  let hurtSourceEntityId: number | null = null;
  let hurtAttributedToSelf = false;
  const dx = aim.x - eye.x;
  const dy = aim.y - eye.y;
  const dz = aim.z - eye.z;
  if (request.preserveLook !== true && typeof bot.look === "function" && Math.hypot(dx, dy, dz) > 1e-6) {
    const aimYaw = normalizeYaw(Math.atan2(-dx, -dz));
    const aimPitch = Math.atan2(dy, Math.hypot(dx, dz));
    try {
      await raceWithSignal(
        () =>
          execution.runSdk(
            () => Promise.resolve(bot.look?.(aimYaw, aimPitch, false)),
            "look"
          ),
        execution.signal
      );
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) {
        interrupted = error.cause;
      } else {
        sdkError = error;
      }
    }
  }
  const onEntityHurt = (hurtEntity: unknown, hurtSource?: unknown) => {
    if (!isRecord(hurtEntity) || hurtEntity.id !== request.entityId) {
      return;
    }
    const sourceId =
      isRecord(hurtSource) && typeof hurtSource.id === "number"
        ? hurtSource.id
        : null;
    if (
      sourceId !== null &&
      selfEntityId !== null &&
      sourceId !== selfEntityId
    ) {
      return;
    }
    hurtObserved = true;
    if (hurtObservedAt === null) {
      hurtObservedAt = execution.now();
    }
    if (sourceId !== null) {
      hurtSourceEntityId = sourceId;
      if (selfEntityId !== null && sourceId === selfEntityId) {
        hurtAttributedToSelf = true;
      }
    }
  };
  if (interrupted === null && sdkError === null) {
    bot.on?.("entityHurt", onEntityHurt);
    try {
      try {
        ensureNotAborted(execution);
        execution.runSdk(() => {
          attackInvoked = true;
          attackObservedAt = execution.now();
          bot.attack?.(entity);
        });
      } catch (error) {
        if (error instanceof MinecraftActionInterruption) {
          interrupted = error.cause;
        } else {
          sdkError = error;
        }
      }
      if (sdkError === null && interrupted === null) {
        try {
          await waitForCondition(
            execution,
            () => {
              const current = findEntity(bot, request.entityId);
              if (current === null || current.isValid === false) {
                disappeared = true;
                return true;
              }
              return hurtObserved;
            },
            600
          );
        } catch (error) {
          if (!(error instanceof MinecraftActionInterruption)) throw error;
          interrupted = interruptionCause(execution);
        }
      }
    } finally {
      bot.removeListener?.("entityHurt", onEntityHurt);
    }
  }
  const stillPresent = findEntity(bot, request.entityId);
  if (
    sdkError === null &&
    interrupted === null &&
    (stillPresent === null || stillPresent.isValid === false)
  ) {
    disappeared = true;
  }
  const observedEffects = Object.freeze([
    observedBefore,
    Object.freeze({
      kind: "entity.attack",
      target: `entity:${request.entityId}`,
      observed: { attacks: 1 },
      source: "sdk" as const,
      observedAt: attackObservedAt ?? execution.now(),
    }),
    ...(hurtObserved
      ? [
          Object.freeze({
            kind: "entity.hurt",
            target: `entity:${request.entityId}`,
            observed: {
              hurt: true,
              entityPresentAfter: !disappeared,
              attributedToSelf: hurtAttributedToSelf,
              ...(hurtSourceEntityId === null
                ? {}
                : { sourceEntityId: hurtSourceEntityId }),
            },
            source: "readback" as const,
            observedAt: hurtObservedAt ?? execution.now(),
          }),
        ]
      : []),
    ...(disappeared
      ? [
          Object.freeze({
            kind: "entity.present",
            target: `entity:${request.entityId}`,
            observed: null,
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
  ]);
  const status =
    interrupted !== null
      ? "cancelled"
      : sdkError !== null
        ? "failed"
        : hurtObserved
          ? "completed"
          : "unknown";
  const attribution = hurtAttributedToSelf
    ? "exact_target_effect"
    : hurtObserved || disappeared
      ? "observed_but_unattributed"
      : "not_observed";
  return Object.freeze({
    status,
    sdkOutcome:
      sdkError !== null
        ? "threw"
        : attackInvoked
          ? "returned"
          : "not_invoked",
    observedOutcome: hurtObserved || disappeared ? "confirmed" : "not_observed",
    stopReason:
      interrupted ??
      (sdkError !== null
        ? "sdk_error"
        : hurtObserved
          ? null
          : disappeared
            ? "effect_unattributed"
            : "effect_unconfirmed"),
    expectedEffects,
    observedEffects,
    effectsKnown: true,
    attribution,
    evidenceRefs: Object.freeze([
      `readback:${execution.actionId}:entity_before`,
      `readback:${execution.actionId}:entity_after`,
    ]),
    summary: hurtObserved
      ? disappeared
        ? `hit_entity confirmed hurt on entity ${request.entityId}; the entity is no longer tracked`
        : `hit_entity confirmed hurt on entity ${request.entityId}`
      : disappeared
        ? `hit_entity sent one attack to entity ${request.entityId}; the entity is no longer tracked, cause unattributed`
        : `hit_entity sent ${sdkError === null ? "one" : "no confirmed"} attack to entity ${request.entityId}; ${stillPresent === null ? "entity absent" : "entity still tracked"}`,
  });
}

export async function executeEquip(
  execution: MinecraftActionExecution,
  request: MinecraftEquipActionRequest
): Promise<MinecraftActionOutcome> {
  if (typeof request.item !== "string" || request.item.length === 0) {
    reject("invalid_input", "item must be a non-empty item name");
  }
  const destinations: readonly MinecraftEquipActionRequest["destination"][] = [
    "hand",
    "off-hand",
    "head",
    "torso",
    "legs",
    "feet",
  ];
  if (!destinations.includes(request.destination)) {
    reject("invalid_input", `destination must be one of ${destinations.join(", ")}`);
  }
  const slot = validateInventorySlot(request.inventorySlot);
  assertTimeoutBound(request.timeoutMs, 5000, "timeoutMs");
  const { bot } = execution;
  const { destination } = request;
  const clearing = request.item === "empty";
  if (!clearing && typeof bot.equip !== "function") {
    reject("unsupported", "the transport does not support equipping");
  }
  if (clearing && destination !== "hand") {
    if (slot !== undefined) reject("invalid_input", "inventorySlot applies only to destination hand when item is empty");
    if (typeof bot.unequip !== "function") reject("unsupported", "the transport does not support unequipping");
  }

  const readDestination = (): unknown => {
    if (destination === "hand") return bot.heldItem;
    if (clearing && (!isRecord(bot.inventory) || !Array.isArray(bot.inventory.slots))) return undefined;
    return readEquipmentSlot(bot, destination);
  };
  const destinationName = (item: unknown) =>
    isRecord(item) && typeof item.name === "string" ? item.name : null;
  const matchesDestination = (item: unknown) =>
    clearing
      ? item === null && (slot === undefined || bot.quickBarSlot === slot - HOTBAR_START)
      : destinationName(item) === request.item;
  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "equipment.destination",
      target: destination,
      expected: clearing ? null : request.item,
    }),
  ]);
  const before = readDestination();
  const items = clearing && (slot !== undefined || !matchesDestination(before))
    ? inventoryItems(bot)
    : null;
  if (clearing && slot !== undefined && items === null) reject("inventory_unreadable", "the inventory cannot be read");
  const hotbarSlot = clearing && destination === "hand" && items !== null
    ? emptyHandHotbarSlot(items, slot)
    : undefined;
  if (clearing && before !== null && destinationName(before) === null) {
    reject(destination === "hand" ? "hand_unreadable" : "equipment_unreadable", `${destination} cannot be read`);
  }
  if ((clearing || slot === undefined) && matchesDestination(before)) {
    return Object.freeze({
      status: "completed",
      sdkOutcome: "not_invoked",
      observedOutcome: "confirmed",
      stopReason: null,
      expectedEffects,
      observedEffects: Object.freeze([
        readbackEffect(execution, "equipment.destination", destination, destinationName(before)),
      ]),
      effectsKnown: true,
      attribution: "exact_target_effect",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:equipment`]),
      summary: clearing ? `${destination} is already empty` : `${request.item} is already equipped in ${destination}`,
    });
  }
  if (clearing && items === null) reject("inventory_unreadable", "the inventory cannot be read");
  if (clearing && destination === "hand" && items !== null) {
    assertEmptyMainHandPreflight(bot, items, hotbarSlot, slot, "unsupported");
  }
  if (clearing && destination !== "hand" && items !== null && !hasEmptyStorageSlot(items)) {
    // Without room, Mineflayer's putAway fallback can drop the equipment.
    const beforeCount = itemCountOf(before);
    const availableCapacity = items.reduce((capacity, item) => {
      const itemSlot = itemSlotOf(item);
      const count = itemCountOf(item);
      const stackSize = finiteNumber(item.stackSize);
      if (itemSlot !== null && itemSlot >= 9 && itemSlot < HOTBAR_END &&
          count !== null && stackSize !== null && count < stackSize && sameItemIdentity(before, item)) {
        return capacity + stackSize - count;
      }
      return capacity;
    }, 0);
    if (beforeCount === null || beforeCount <= 0 || availableCapacity < beforeCount) {
      reject("inventory_full", `${destination} cannot be stored in the full inventory`);
    }
  }
  // Mineflayer's inventory.items() excludes the equipped off-hand slot.
  const offHand = slot === 45 ? readEquipmentSlot(bot, "off-hand") : null;
  const itemToEquip = clearing ? null : isRecord(offHand) && offHand.name === request.item
    ? offHand : resolveInventoryItem(bot, request.item, slot);
  const sourceSlot = itemSlotOf(itemToEquip);
  const isPureHotbarHandSwitch =
    request.destination === "hand" &&
    sourceSlot !== null &&
    isHotbarSlot(sourceSlot) &&
    (bot.currentWindow === null || bot.currentWindow === undefined);

  execution.markStarted();
  execution.checkContext();
  let sdkError: unknown = null;
  let interrupted: string | null = null;
  let windowCloseInvoked = false;
  let equipInvoked = false;
  try {
    await ensureNoOpenContainerWindow(execution, "equipping", {
      allowOccupiedCursorWhenClosed: isPureHotbarHandSwitch,
      onCloseInvoked: () => {
        windowCloseInvoked = true;
      },
    });
    const useAtomicSwap =
      request.destination === "hand" &&
      sourceSlot !== null &&
      canAtomicHotbarSwap(bot, sourceSlot);
    const onInvoked = () => {
      equipInvoked = true;
    };
    if (clearing && destination === "hand" && items !== null) {
      await emptyMainHand(execution, items, hotbarSlot, slot, onInvoked);
    } else {
      await raceWithSignal(
        () =>
          execution.runSdk(
            () => clearing
              ? Promise.resolve(bot.unequip?.(destination))
              : useAtomicSwap
                ? swapMainSlotToHandAtomically(bot, sourceSlot)
                : Promise.resolve(bot.equip?.(itemToEquip, destination)),
            !clearing && isPureHotbarHandSwitch && !useAtomicSwap ? "hotbar_select" : undefined
          ),
        execution.signal,
        onInvoked
      );
    }
  } catch (error) {
    if (error instanceof MinecraftActionRejection) throw error;
    if (error instanceof MinecraftActionInterruption) {
      interrupted = interruptionCause(execution);
    } else {
      sdkError = error;
    }
  }
  let observedItem = readDestination();
  if (sdkError === null && interrupted === null && !matchesDestination(observedItem)) {
    try {
      await waitForCondition(
        execution,
        () => {
          observedItem = readDestination();
          return matchesDestination(observedItem);
        },
        500
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted = interruptionCause(execution);
    }
  }
  // Equipping an item also requires readback of the exact stack identity.
  const confirmed = matchesDestination(observedItem) &&
    (clearing || (sameItemIdentity(observedItem, itemToEquip) && itemCountOf(observedItem) === itemCountOf(itemToEquip)));
  const observedName = destinationName(observedItem);
  const effectsKnown = !clearing || confirmed ||
    (interrupted === null && (observedItem === null || observedName !== null));
  const observedEffects = Object.freeze(clearing && observedItem !== null && observedName === null ? [] : [
    readbackEffect(execution, "equipment.destination", destination, observedName),
  ]);
  const status = confirmed
    ? "completed"
    : interrupted !== null
      ? "cancelled"
      : effectsKnown ? "failed" : "unknown";
  const anyWriteInvoked = windowCloseInvoked || equipInvoked;
  return Object.freeze({
    status,
    sdkOutcome: anyWriteInvoked
      ? sdkError !== null
        ? "threw"
        : interrupted === null
          ? "returned"
          : "unknown"
      : "not_invoked",
    observedOutcome: confirmed ? "confirmed" : effectsKnown ? "not_observed" : "unknown",
    stopReason: confirmed
      ? null
      : interrupted ?? (sdkError === null ? "equip_unconfirmed" : "sdk_error"),
    expectedEffects,
    observedEffects,
    effectsKnown,
    attribution: confirmed ? "exact_target_effect" : effectsKnown ? "not_observed" : "unknown",
    diagnostics: confirmed ? afterEffectNote(interrupted, sdkError) : undefined,
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:equipment`]),
    summary: clearing
      ? confirmed
        ? destination === "hand" ? "emptied hand" : `unequipped ${destination}`
        : `equip did not confirm ${destination} was empty${sdkError === null ? "" : ` (${describeError(sdkError)})`}`
      : confirmed
        ? `equip placed ${request.item} in ${destination}`
        : `equip did not confirm ${request.item} in ${destination}`,
  });
}

export async function executeDismount(
  execution: MinecraftActionExecution
): Promise<MinecraftActionOutcome> {
  const { bot } = execution;
  if (typeof bot.dismount !== "function") {
    reject("unsupported", "the transport does not support dismounting");
  }
  const initialVehicle = bot.vehicle;
  if (initialVehicle === null || initialVehicle === undefined) {
    reject("not_mounted", "the body is not riding a vehicle");
  }
  const expectedEffects = Object.freeze([
    Object.freeze({ kind: "self.vehicle", target: "self", expected: null }),
  ]);
  execution.markStarted();
  execution.checkContext();
  let sdkError: unknown = null;
  try {
    ensureNotAborted(execution);
    execution.runSdk(() => bot.dismount?.());
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      return Object.freeze({
        status: "cancelled",
        sdkOutcome: "not_invoked",
        observedOutcome: "unknown",
        stopReason: error.cause,
        expectedEffects,
        observedEffects: Object.freeze([]),
        effectsKnown: false,
        attribution: "unknown",
        evidenceRefs: Object.freeze([]),
        summary: "dismount was cancelled before the SDK call",
      });
    }
    sdkError = error;
  }
  let dismounted = sdkError !== null && (bot.vehicle === null || bot.vehicle === undefined);
  if (sdkError === null) {
    try {
      dismounted = await waitForCondition(
        execution,
        () => bot.vehicle === null || bot.vehicle === undefined,
        2500
      );
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) {
        const riding = bot.vehicle !== null && bot.vehicle !== undefined;
        return Object.freeze({
          status: riding ? "cancelled" : "completed",
          sdkOutcome: "returned",
          observedOutcome: riding ? "not_observed" : "confirmed",
          stopReason: riding ? interruptionCause(execution) : null,
          expectedEffects,
          observedEffects: Object.freeze([
            Object.freeze({
              kind: "self.vehicle",
              target: "self",
              observed: bot.vehicle ?? null,
              source: "readback" as const,
              observedAt: execution.now(),
            }),
          ]),
          effectsKnown: true,
          attribution: riding ? "not_observed" : "exact_target_effect",
          evidenceRefs: Object.freeze([`readback:${execution.actionId}:vehicle`]),
          diagnostics: Object.freeze([
            riding
              ? "dismount was interrupted and the body is still riding"
              : "dismount was interrupted after the vehicle was cleared",
          ]),
          summary: riding
            ? "dismount was interrupted and the body is still riding"
            : "dismount was interrupted but the body is no longer riding",
        });
      }
      throw error;
    }
  }
  const position = selfPosition(bot);
  const onGround = isRecord(bot.entity) && typeof bot.entity.onGround === "boolean"
    ? bot.entity.onGround
    : null;
  const observedEffects = Object.freeze([
    Object.freeze({
      kind: "self.vehicle",
      target: "self",
      observed: bot.vehicle ?? null,
      source: "readback" as const,
      observedAt: execution.now(),
    }),
    ...(position === null
      ? []
      : [
          Object.freeze({
            kind: "self.position",
            target: "self",
            observed: { position, onGround },
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]),
  ]);
  return Object.freeze({
    status: dismounted ? "completed" : "failed",
    sdkOutcome: sdkError === null ? "returned" : "threw",
    observedOutcome: dismounted ? "confirmed" : "not_observed",
    stopReason: dismounted
      ? null
      : sdkError === null
        ? "dismount_unconfirmed"
        : "sdk_error",
    expectedEffects,
    observedEffects,
    effectsKnown: true,
    attribution: dismounted ? "exact_target_effect" : "not_observed",
    diagnostics: dismounted ? afterEffectNote(null, sdkError) : undefined,
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:vehicle`]),
    summary: dismounted
      ? "dismount confirmed the body is no longer riding"
      : "dismount did not confirm that the body left the vehicle",
  });
}

function isBotDead(bot: MinecraftActionBotView): boolean {
  if (bot.isAlive === false) return true;
  return (
    typeof bot.health === "number" &&
    Number.isFinite(bot.health) &&
    bot.health <= 0
  );
}

function isBotRespawned(bot: MinecraftActionBotView): boolean {
  if (bot.isAlive === false) return false;
  if (typeof bot.health === "number" && Number.isFinite(bot.health)) {
    return bot.health > 0;
  }
  return bot.isAlive === true;
}

export async function executeRespawn(
  execution: MinecraftActionExecution
): Promise<MinecraftActionOutcome> {
  const { bot } = execution;
  if (typeof bot.respawn !== "function") {
    reject("unsupported", "the transport does not support explicit respawn");
  }
  if (!isBotDead(bot)) {
    reject(
      "already_alive",
      "the player is already alive; respawn is only valid after death"
    );
  }
  const expectedEffects = Object.freeze([
    Object.freeze({ kind: "self.health", target: "self", expected: ">0" }),
  ]);
  execution.markStarted();
  execution.checkContext();
  let sdkError: unknown = null;
  try {
    ensureNotAborted(execution);
    execution.runSdk(() => bot.respawn?.());
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      return Object.freeze({
        status: "cancelled",
        sdkOutcome: "not_invoked",
        observedOutcome: "unknown",
        stopReason: error.cause,
        expectedEffects,
        observedEffects: Object.freeze([]),
        effectsKnown: false,
        attribution: "unknown",
        evidenceRefs: Object.freeze([]),
        summary: "respawn was cancelled before the SDK call",
      });
    }
    sdkError = error;
  }
  let respawned = sdkError !== null && isBotRespawned(bot);
  if (sdkError === null) {
    const waitMs = Math.min(5_000, Math.max(100, execution.deadline - execution.now()));
    try {
      respawned = await waitForCondition(
        execution,
        () => isBotRespawned(bot),
        waitMs
      );
    } catch (error) {
      if (error instanceof MinecraftActionInterruption) {
        const aliveNow = isBotRespawned(bot);
        const position = selfPosition(bot);
        return Object.freeze({
          status: aliveNow ? "completed" : "cancelled",
          sdkOutcome: "returned",
          observedOutcome: aliveNow ? "confirmed" : "not_observed",
          stopReason: aliveNow ? null : interruptionCause(execution),
          expectedEffects,
          observedEffects: Object.freeze([
            Object.freeze({
              kind: "self.health",
              target: "self",
              observed: bot.health ?? null,
              source: "readback" as const,
              observedAt: execution.now(),
            }),
            ...(position === null
              ? []
              : [
                  Object.freeze({
                    kind: "self.position",
                    target: "self",
                    observed: { end: position },
                    source: "readback" as const,
                    observedAt: execution.now(),
                  }),
                ]),
          ]),
          effectsKnown: true,
          attribution: aliveNow ? "exact_target_effect" : "not_observed",
          evidenceRefs: Object.freeze([`readback:${execution.actionId}:respawn`]),
          summary: aliveNow
            ? "respawn was interrupted after health recovered"
            : "respawn was interrupted while still dead",
        });
      }
      throw error;
    }
  }
  if (respawned) {
    const botRecord = bot as unknown as Record<string, unknown>;
    if (typeof botRecord.oxygenLevel === "number") {
      botRecord.oxygenLevel = 20;
    }
    if (
      isRecord(bot.entity) &&
      Array.isArray(bot.entity.metadata) &&
      bot.entity.metadata[1] !== undefined
    ) {
      bot.entity.metadata[1] = 300;
    }
  }
  const position = selfPosition(bot);
  const health =
    typeof bot.health === "number" && Number.isFinite(bot.health)
      ? bot.health
      : null;
  const observedEffects = Object.freeze([
    Object.freeze({
      kind: "self.health",
      target: "self",
      observed: health,
      source: "readback" as const,
      observedAt: execution.now(),
    }),
    ...(position === null
      ? []
      : [
          Object.freeze({
            kind: "self.position",
            target: "self",
            observed: { end: position },
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]),
  ]);
  const posText =
    position === null
      ? ""
      : ` at (${position.x.toFixed(1)},${position.y.toFixed(1)},${position.z.toFixed(1)})`;
  return Object.freeze({
    status: respawned ? "completed" : "failed",
    sdkOutcome: sdkError === null ? "returned" : "threw",
    observedOutcome: respawned ? "confirmed" : "not_observed",
    stopReason: respawned
      ? null
      : sdkError === null
        ? "respawn_unconfirmed"
        : "sdk_error",
    expectedEffects,
    observedEffects,
    effectsKnown: true,
    attribution: respawned ? "exact_target_effect" : "not_observed",
    diagnostics: respawned ? afterEffectNote(null, sdkError) : undefined,
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:respawn`]),
    summary: respawned
      ? `respawn confirmed (health=${health ?? "alive"}${posText})`
      : "respawn did not confirm health recovery within timeout",
  });
}
