/**
 * B05 single-operation primitives.
 *
 * Each primitive validates its own bounded inputs, performs exactly one
 * caller-specified operation, and returns structured observations. It never
 * chooses a target, tool, item or route, and it never retries automatically.
 */

import { Vec3 } from "vec3";

import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import type { MinecraftActionBotItem, MinecraftActionBotView } from "./bot.ts";
import {
  MinecraftActionInterruption,
  MinecraftActionRejection,
  type MinecraftActionAbortCause,
  type MinecraftActionExecution,
  type MinecraftActionOutcome,
} from "./execution.ts";
import {
  AIR_BLOCKS,
  blockIsDiggable,
  blockNameOf,
  blockReadback,
  blockStateIdOf,
  cellKey,
  countDelta,
  countSignature,
  distance,
  entityNameOf,
  finiteNumber,
  findEntity,
  findInventoryItem,
  findItemAtSlot,
  handReadback,
  horizontalDistance,
  inventoryItems,
  inventorySignature,
  isIntegerCell,
  isRecord,
  itemCountOf,
  landingStateOf,
  itemIdentityOf,
  itemSlotOf,
  normalizeYaw,
  PASSABLE_HIT_BLOCKS,
  readBlock,
  readEquipmentSlot,
  REPLACEABLE_BLOCKS,
  sameItemIdentity,
  selfEyePosition,
  selfHorizontalSpeed,
  selfPosition,
  selfRotation,
  vec3Of,
} from "./targets.ts";
import type {
  MinecraftBlockFace,
  MinecraftControlKey,
  MinecraftEquipActionRequest,
  MinecraftHitEntityActionRequest,
  MinecraftInteractActionRequest,
  MinecraftLookActionRequest,
  MinecraftMoveDirection,
  MinecraftMoveStepActionRequest,
  MinecraftMineCellActionRequest,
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

const FACE_VECTORS: Readonly<Record<MinecraftBlockFace, { x: number; y: number; z: number }>> =
  Object.freeze({
    up: { x: 0, y: 1, z: 0 },
    down: { x: 0, y: -1, z: 0 },
    north: { x: 0, y: 0, z: -1 },
    south: { x: 0, y: 0, z: 1 },
    east: { x: 1, y: 0, z: 0 },
    west: { x: -1, y: 0, z: 0 },
  });

const MINE_REACH = 4.5;
const INTERACT_REACH = 4.5;
const MELEE_REACH = 3.0;
/** Allowed sideways drift while executing one bounded step. */
const MOVE_LATERAL_TOLERANCE = 0.6;
/** Allowed forward overshoot beyond the requested distance. */
const MOVE_OVERSHOOT_TOLERANCE = 0.75;
/** Bounded waypoint-following window for the `walk_waypoints` action. */
const MAX_WALK_WAYPOINTS = 16;
const MAX_WAYPOINT_STEP = 2;
const WAYPOINT_REACH_TOLERANCE = 0.15;
const WAYPOINT_POLL_MS = 50;
/** A re-aiming follower gets slightly longer than move_step before "blocked". */
const WAYPOINT_STALL_MS = 400;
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
function reject(stopReason: string, message: string): never {
  throw new MinecraftActionRejection(stopReason, message);
}

function assertTimeoutBound(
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

function supportPositionOf(position: { x: number; y: number; z: number }): MinecraftBlockPosition {
  return {
    x: Math.floor(position.x),
    y: Math.floor(position.y + 0.05) - 1,
    z: Math.floor(position.z),
  };
}

function feetPositionOf(position: { x: number; y: number; z: number }): MinecraftBlockPosition {
  return {
    x: Math.floor(position.x),
    y: Math.floor(position.y + 0.05),
    z: Math.floor(position.z),
  };
}

function blockNameAt(bot: MinecraftActionBotView, position: MinecraftBlockPosition): string | null {
  const read = readBlock(bot, position);
  return read.status === "observed" ? blockNameOf(read.block) : null;
}

function readbackEffect(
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

// ------------------------------------------------------------------ look

export async function executeLook(
  execution: MinecraftActionExecution,
  request: MinecraftLookActionRequest
): Promise<MinecraftActionOutcome> {
  const yaw = requireFinite(request.yaw, "yaw");
  const pitch = requireFinite(request.pitch, "pitch");
  if (pitch < -Math.PI / 2 || pitch > Math.PI / 2) {
    reject("invalid_input", "pitch must be within [-PI/2, PI/2]");
  }
  const { bot } = execution;
  if (typeof bot.look !== "function") {
    reject("unsupported", "the transport does not support look");
  }
  const targetYaw = normalizeYaw(yaw);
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
          ? `look completed at yaw ${rotation.yaw.toFixed(3)}, pitch ${rotation.pitch.toFixed(3)} despite the interrupted request`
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
      ? `look completed at yaw ${rotation.yaw.toFixed(3)}, pitch ${rotation.pitch.toFixed(3)}`
      : `look returned but the observed pose differs (yaw ${rotation.yaw.toFixed(3)}, pitch ${rotation.pitch.toFixed(3)})`,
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
  const start = selfPosition(bot);
  if (start === null) reject("invalid_input", "the body position is not readable");
  const onGround = isRecord(bot.entity) && bot.entity.onGround === true;
  if (!onGround) reject("not_grounded", "move_step requires a grounded body");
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
  const lease = execution.acquireControls(["forward"]);
  let stopReason: string | null = null;
  let stopFacts: MinecraftMoveStopFacts | null = null;
  let interrupted: string | null = null;
  let lastProgressAt = execution.now();
  let lastProgress = 0;
  const controlDeadline = execution.now() + maxDurationMs;

  try {
    while (execution.now() < controlDeadline && execution.now() < execution.deadline) {
      execution.checkContext();
      await execution.sleep(50);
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
      if (execution.now() - lastProgressAt >= 250) {
        if (progress - lastProgress < 0.02) {
          const blockedFeet = feetPositionOf(current);
          const blockedAhead = {
            x: Math.floor(current.x + vector.x * 0.7),
            y: blockedFeet.y,
            z: Math.floor(current.z + vector.z * 0.7),
          };
          stopFacts = moveStopFacts(
            bot,
            blockedFeet,
            blockedAhead,
            readBlock(bot, {
              x: blockedAhead.x,
              y: blockedAhead.y - 1,
              z: blockedAhead.z,
            })
          );
          stopReason = "blocked";
          break;
        }
        lastProgress = progress;
        lastProgressAt = execution.now();
      }
      const feet = feetPositionOf(current);
      const lookahead = clampWalkLookahead(requestedDistance - progress);
      const ahead = {
        x: Math.floor(current.x + vector.x * lookahead),
        y: feet.y,
        z: Math.floor(current.z + vector.z * lookahead),
      };
      const feetBlock = blockNameAt(bot, feet);
      const aheadBlock = blockNameAt(bot, ahead);
      if (feetBlock !== null && HAZARD_BLOCKS.has(feetBlock)) {
        stopReason = "hazard";
        break;
      }
      if (aheadBlock !== null && HAZARD_BLOCKS.has(aheadBlock)) {
        stopReason = "hazard";
        break;
      }
      const aheadSupport = readBlock(bot, { x: ahead.x, y: ahead.y - 1, z: ahead.z });
      if (aheadSupport.status !== "observed") {
        // Unloaded and unreadable support are missing evidence, not air.
        stopFacts = moveStopFacts(bot, feet, ahead, aheadSupport);
        stopReason = "terrain_unknown";
        break;
      }
      if (
        !isSolid(aheadSupport.block) &&
        onGround &&
        !safeSingleStepDown(bot, ahead, feet.y, aheadSupport)
      ) {
        stopFacts = moveStopFacts(bot, feet, ahead, aheadSupport);
        stopReason = "edge";
        break;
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
      landed = await waitForGround(execution, 500);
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
  const endSupportPosition = end === null ? null : supportPositionOf(end);
  const endSupport =
    endSupportPosition === null ? null : readBlock(bot, endSupportPosition);
  const endedOnGround = isRecord(bot.entity) && typeof bot.entity.onGround === "boolean"
    ? bot.entity.onGround
    : null;
  const supportKnown = endSupport !== null && endSupport.status === "observed";
  const effectsKnown =
    end !== null &&
    progress !== null &&
    lateral !== null &&
    endedOnGround !== null &&
    supportKnown;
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
  const status = interrupted
    ? progress !== null && progress > 0.05
      ? "partial"
      : "cancelled"
    : !effectsKnown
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
  return Object.freeze({
    status,
    sdkOutcome: "returned",
    observedOutcome: effectsKnown ? (reached ? "confirmed" : "not_observed") : "unknown",
    stopReason: stopReason ?? (release.releaseConfirmed ? null : "control_release_unconfirmed"),
    expectedEffects,
    observedEffects,
    effectsKnown: effectsKnown && release.releaseConfirmed,
    attribution: reached ? "exact_target_effect" : "observed_but_unattributed",
    evidenceRefs: Object.freeze(evidenceRefs),
    controlState: release,
    ...(landed ? {} : { diagnostics: Object.freeze(["landing was not observed within 500ms"]) }),
    summary: `move_step ${direction} requested ${requestedDistance.toFixed(2)}; observed ${travelled === null ? "unknown" : travelled.toFixed(2)}; lateral=${lateral === null ? "unknown" : lateral.toFixed(2)}${stopReason ? `; stop=${stopReason}` : ""}`,
  });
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

function yawTo(
  from: { x: number; z: number },
  to: { x: number; z: number }
): number {
  return Math.atan2(-(to.x - from.x), -(to.z - from.z));
}

export interface MinecraftMoveStopFacts {
  readonly feet: { readonly x: number; readonly y: number; readonly z: number };
  readonly ahead: { readonly x: number; readonly y: number; readonly z: number };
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
  feet: { x: number; y: number; z: number },
  ahead: { x: number; y: number; z: number },
  aheadSupport: ReturnType<typeof readBlock>
): MinecraftMoveStopFacts {
  const head = readBlock(bot, ahead);
  let drop: number | null = null;
  if (aheadSupport.status === "observed") {
    drop = 0;
    for (let depth = 1; depth <= 4; depth += 1) {
      const cell = readBlock(bot, { x: ahead.x, y: feet.y - depth, z: ahead.z });
      if (cell.status !== "observed") {
        drop = null;
        break;
      }
      if (isSolid(cell.block)) {
        drop = depth - 1;
        break;
      }
      if (depth === 4) drop = null;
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
    supportStatus: aheadSupport.status,
    ...(supportBlock === null ? {} : { supportBlock }),
    headStatus: head.status,
    ...(headBlock === null ? {} : { headBlock }),
    ...(drop === null ? {} : { drop }),
  });
}

/**
 * A one-block step down is a bounded, safe move when the lower landing cell is
 * already observed air, its support is solid and no hazard fills the landing.
 * Anything deeper, unloaded or blocked stays an edge: the walk primitive must
 * never turn a refusal into a fall.
 */
function safeSingleStepDown(
  bot: MinecraftActionBotView,
  ahead: { x: number; y: number; z: number },
  feetY: number,
  landing: ReturnType<typeof readBlock>
): boolean {
  if (landing.status !== "observed" || isSolid(landing.block)) {
    return false;
  }
  const support = readBlock(bot, { x: ahead.x, y: feetY - 2, z: ahead.z });
  if (support.status !== "observed" || !isSolid(support.block)) {
    return false;
  }
  const landingName = blockNameOf(landing.block);
  if (landingName === null) {
    // An observed block with no readable identity cannot prove a safe landing.
    return false;
  }
  if (HAZARD_BLOCKS.has(landingName) || landingName === "water") {
    return false;
  }
  const head = readBlock(bot, ahead);
  return head.status === "observed" && !isSolid(head.block);
}

/**
 * Clamps horizontal walk safety lookahead to `[0.15, 0.7]` based on remaining
 * segment distance so short waypoints do not probe past the turn or drop edge.
 */
function clampWalkLookahead(remaining: number): number {
  return Math.min(0.7, Math.max(0.15, remaining + 0.2));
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
  maxLookahead = 0.7
): string | null {
  const feet = feetPositionOf(position);
  const lookahead = Math.min(0.7, Math.max(0.15, maxLookahead));
  const ahead = {
    x: Math.floor(position.x + ux * lookahead),
    y: feet.y,
    z: Math.floor(position.z + uz * lookahead),
  };
  const feetRead = readBlock(bot, feet);
  if (feetRead.status !== "observed") return "terrain_unknown";
  const feetName = blockNameOf(feetRead.block);
  if (feetName !== null && HAZARD_BLOCKS.has(feetName)) return "hazard";
  const aheadRead = readBlock(bot, ahead);
  if (aheadRead.status !== "observed") return "terrain_unknown";
  const aheadName = blockNameOf(aheadRead.block);
  if (aheadName !== null && HAZARD_BLOCKS.has(aheadName)) return "hazard";
  const support = readBlock(bot, { x: ahead.x, y: ahead.y - 1, z: ahead.z });
  if (support.status !== "observed") return "terrain_unknown";
  if (!isSolid(support.block)) return "edge";
  return null;
}

/**
 * One bounded same-height walk through absolute feet waypoints. Forward stays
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
  const start = selfPosition(bot);
  if (start === null) reject("invalid_input", "the body position is not readable");
  const startY = start.y;
  const onGround = isRecord(bot.entity) && bot.entity.onGround === true;
  if (!onGround) reject("not_grounded", "walk_waypoints requires a grounded body");
  if (bot.vehicle !== null && bot.vehicle !== undefined) {
    reject("riding", "walk_waypoints does not control a vehicle");
  }
  let previous: { x: number; y: number; z: number } = start;
  for (const waypoint of waypoints) {
    if (Math.abs(waypoint.y - start.y) > 0.05) {
      reject("invalid_input", "waypoints must stay at the start height");
    }
    const step = horizontalDistance(previous, waypoint);
    if (step < 0.05 || step > MAX_WAYPOINT_STEP) {
      reject(
        "invalid_input",
        `a waypoint must be 0.05-${MAX_WAYPOINT_STEP} blocks from the previous one`
      );
    }
    previous = waypoint;
  }
  const firstWaypoint = waypoints[0]!;
  const firstLength = Math.hypot(
    firstWaypoint.x - start.x,
    firstWaypoint.z - start.z
  );
  const preflightProblem = walkSafetyProblem(
    bot,
    start,
    (firstWaypoint.x - start.x) / firstLength,
    (firstWaypoint.z - start.z) / firstLength,
    clampWalkLookahead(firstLength)
  );
  if (preflightProblem !== null) {
    reject(preflightProblem, `the first waypoint is not safely reachable: ${preflightProblem}`);
  }

  const requestedWaypoints = Object.freeze(
    waypoints.map((waypoint) => ({ ...waypoint }))
  );
  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "self.position",
      target: "self",
      expected: { waypoints: requestedWaypoints },
    }),
    Object.freeze({
      kind: "self.controls",
      target: "self",
      expected: { keys: ["forward"], released: true },
    }),
  ]);
  const evidenceRefs = [
    `readback:${execution.actionId}:start`,
    `readback:${execution.actionId}:end`,
  ];
  execution.markStarted();
  execution.checkContext();
  await raceWithSignal(
    () =>
      execution.runSdk(() =>
        Promise.resolve(bot.look?.(yawTo(start, waypoints[0]!), 0, true))
      ),
    execution.signal
  );
  ensureNotAborted(execution);
  const lease = execution.acquireControls(["forward"]);
  let reached = 0;
  let targetIndex = 0;
  let segmentStart: { x: number; y: number; z: number } = { ...start };
  const reachedAt: { x: number; y: number; z: number }[] = [];
  let stopReason: string | null = null;
  let interrupted: string | null = null;
  let lastProgressAt = execution.now();
  let lastProgress = 0;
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
    for (const entry of value) {
      if (!isWalkWaypointValue(entry)) return null;
      if (Math.abs(entry.y - startY) > 0.05) return null;
      const step = horizontalDistance(previous, entry);
      if (step < 0.05 || step > MAX_WAYPOINT_STEP) return null;
      normalized.push({ x: entry.x, y: entry.y, z: entry.z });
      previous = entry;
    }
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
    execution.runSdk(() => {
      bot.setControlState?.("forward", held);
    });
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
    while (execution.now() < controlDeadline && execution.now() < execution.deadline) {
      execution.checkContext();
      await execution.sleep(WAYPOINT_POLL_MS);
      const current = selfPosition(bot);
      if (current === null) {
        stopReason = "position_unreadable";
        break;
      }
      lastSpeed = selfHorizontalSpeed(bot);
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
        if (lateral > MOVE_LATERAL_TOLERANCE) {
          stopReason = "lateral_deviation";
          break;
        }
        const distanceToTarget = Math.hypot(current.x - target.x, current.z - target.z);
        const crossedSection = along >= length / 2;
        if (
          crossedSection &&
          along >= length - WAYPOINT_REACH_TOLERANCE &&
          distanceToTarget <= MOVE_LATERAL_TOLERANCE
        ) {
          reached += 1;
          reachedAt.push({ x: current.x, y: current.y, z: current.z });
          targetIndex += 1;
          segmentStart = target;
          advanced = true;
          continue;
        }
        break;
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
        if (rollingExhausted && !rollingPending) break;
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
      const vx = target.x - current.x;
      const vz = target.z - current.z;
      const remaining = Math.hypot(vx, vz);
      const ux = remaining === 0 ? 0 : vx / remaining;
      const uz = remaining === 0 ? 0 : vz / remaining;
      const safety = walkSafetyProblem(
        bot,
        current,
        ux,
        uz,
        clampWalkLookahead(remaining)
      );
      if (safety !== null) {
        stopReason = safety;
        break;
      }
      const progress = signedProgress(segmentStart, current, { x: ux, z: uz });
      if (advanced) {
        lastProgressAt = execution.now();
        lastProgress = 0;
      }
      if (execution.now() - lastProgressAt >= WAYPOINT_STALL_MS) {
        if (progress - lastProgress < 0.02) {
          stopReason = "blocked";
          break;
        }
        lastProgress = progress;
        lastProgressAt = execution.now();
      }
      await raceWithSignal(
        () =>
          execution.runSdk(() =>
            Promise.resolve(bot.look?.(Math.atan2(-vx, -vz), 0, true))
          ),
        execution.signal
      );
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
    lease.release();
  }

  const release = lease.release();
  let landed = false;
  if (interrupted === null) {
    try {
      landed = await waitForGround(execution, 500);
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted = interruptionCause(execution);
      stopReason = interrupted;
    }
  }
  const end = selfPosition(bot);
  const travelled = end === null ? null : horizontalDistance(start, end);
  const landing = landingStateOf(bot, end);
  const endedOnGround = landing.onGround;
  const supportKnown = landing.supportStatus === "observed";
  const effectsKnown =
    end !== null && endedOnGround !== null && supportKnown;
  const allReached = targetIndex >= waypoints.length;
  if (
    stopReason === null &&
    allReached &&
    !landed &&
    endedOnGround !== true
  ) {
    stopReason = "landing_unconfirmed";
  }
  const status = interrupted
    ? travelled !== null && travelled > 0.05
      ? "partial"
      : "cancelled"
    : !effectsKnown
      ? "unknown"
      : stopReason === null && allReached && endedOnGround === true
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
            supportStatus: landing.supportStatus,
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
    stopReason === null;
  return Object.freeze({
    status,
    sdkOutcome: "returned",
    observedOutcome: receiptKnown
      ? targetAchieved
        ? "confirmed"
        : "not_observed"
      : "unknown",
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
    waypointProgress: Object.freeze({
      reached,
      total: waypoints.length,
    }),
    summary: `walk_waypoints ${reached}/${waypoints.length} reached; travelled=${travelled === null ? "unknown" : travelled.toFixed(2)}${stopReason ? `; stop=${stopReason}` : ""}`,
  });
}

function isSolid(block: unknown): boolean {
  return isRecord(block) && block.boundingBox === "block";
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

function validateInventorySlot(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 0 || value > 45) {
    reject("invalid_input", "inventorySlot must be an integer between 0 and 45");
  }
  return value;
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
    if (matching.length > 1) {
      reject(
        "inventory_slot_required",
        `multiple ${itemName} stacks exist; specify inventorySlot`
      );
    }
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
  if (typeof bot.canDigBlock === "function") {
    let reachable: boolean;
    try {
      reachable = bot.canDigBlock(before.block);
    } catch (error) {
      reject("reach_unverified", `cannot verify dig reach: ${String(error)}`);
    }
    if (!reachable) reject("out_of_reach", `block (${cellKey(position)}) is out of reach`);
  }
  const eye = selfEyePosition(bot);
  if (eye !== null && distance(eye, blockCenter(position)) > MINE_REACH) {
    reject("out_of_reach", `block (${cellKey(position)}) is beyond ${MINE_REACH} blocks`);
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

  execution.markStarted();
  execution.checkContext();
  let interrupted: string | null = null;
  let sdkError: unknown = null;
  let toolEquipInvoked = false;
  let digInvoked = false;

  if (request.tool !== undefined) {
    const prepared = await prepareHeldItem(
      execution,
      request.tool.item,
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

  try {
    execution.checkContext();
    await raceWithSignal(
      () => execution.runSdk(() => Promise.resolve(bot.dig?.(confirmedTarget.block, true))),
      execution.signal,
      () => {
        digInvoked = true;
      }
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
  return Object.freeze({
    status,
    sdkOutcome,
    observedOutcome: removed ? "confirmed" : "not_observed",
    stopReason,
    expectedEffects,
    observedEffects,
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
      ? `mine_cell removed ${beforeName} at ${cellKey(position)} (now ${afterName ?? "unknown"})`
      : changed
        ? `mine_cell changed ${cellKey(position)} from ${beforeName} to ${afterName ?? "unknown"}, which is not the requested removal`
        : `mine_cell did not change ${cellKey(position)} (still ${afterName ?? "unknown"})${stopReason ? `; stop=${stopReason}` : ""}`,
  });
}

export async function executePlaceCell(
  execution: MinecraftActionExecution,
  request: MinecraftPlaceCellActionRequest
): Promise<MinecraftActionOutcome> {
  const position = requirePosition(request.position, "position");
  const support = requirePosition(request.support, "support");
  if (typeof request.item !== "string" || request.item.length === 0) {
    reject("invalid_input", "item must be a non-empty item name");
  }
  if (!(typeof request.face === "string" && request.face in FACE_VECTORS)) {
    reject("invalid_input", `face must be one of ${Object.keys(FACE_VECTORS).join(", ")}`);
  }
  validateInventorySlot(request.inventorySlot);
  if (
    request.expectedPlacedBlock !== undefined &&
    (typeof request.expectedPlacedBlock !== "string" || request.expectedPlacedBlock.length === 0)
  ) {
    reject("invalid_input", "expectedPlacedBlock must be a non-empty block name");
  }
  assertTimeoutBound(request.timeoutMs, 10_000, "timeoutMs");
  const faceVector = FACE_VECTORS[request.face];
  const destination = {
    x: support.x + faceVector.x,
    y: support.y + faceVector.y,
    z: support.z + faceVector.z,
  };
  if (destination.x !== position.x || destination.y !== position.y || destination.z !== position.z) {
    reject(
      "support_face_mismatch",
      `support (${cellKey(support)}) face ${request.face} does not touch target (${cellKey(position)})`
    );
  }
  const { bot } = execution;
  if (typeof bot.placeBlock !== "function") {
    reject("unsupported", "the transport does not support placing blocks");
  }

  const targetBefore = readBlock(bot, position);
  if (targetBefore.status === "not_loaded") reject("target_not_loaded", `target (${cellKey(position)}) is not loaded`);
  if (targetBefore.status === "unknown") reject("target_unreadable", targetBefore.diagnostic);
  const targetBeforeName = blockNameOf(targetBefore.block);
  if (targetBeforeName === null) reject("target_unreadable", "the target block name is unknown");
  if (!REPLACEABLE_BLOCKS.has(targetBeforeName)) {
    reject("target_not_replaceable", `target (${cellKey(position)}) is occupied by ${targetBeforeName}`);
  }
  const supportRead = readBlock(bot, support);
  if (supportRead.status === "not_loaded") reject("support_not_loaded", `support (${cellKey(support)}) is not loaded`);
  if (supportRead.status === "unknown") reject("support_unreadable", supportRead.diagnostic);
  if (!isSolid(supportRead.block)) {
    reject("support_not_solid", `support (${cellKey(support)}) is not a solid block`);
  }
  const eye = selfEyePosition(bot);
  if (eye !== null && distance(eye, blockCenter(position)) > INTERACT_REACH) {
    reject("out_of_reach", `target (${cellKey(position)}) is beyond ${INTERACT_REACH} blocks`);
  }
  if (bodyOverlaps(bot, position)) {
    reject("body_in_target", `the body overlaps target (${cellKey(position)})`);
  }

  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "block.placed",
      target: cellKey(position),
      expected: {
        item: request.item,
        support: cellKey(support),
        face: request.face,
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
  let itemInvoked = false;
  let placeInvoked = false;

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
    });
  }
  itemInvoked = prepared.preparedWrite;
  const beforeItems = prepared.resourceBefore;

  const targetNow = readBlock(bot, position);
  const targetNowName = targetNow.status === "observed" ? blockNameOf(targetNow.block) : null;
  if (targetNowName !== targetBeforeName) {
    const readbackKnown = targetNow.status === "observed";
    return Object.freeze({
      status: "failed",
      sdkOutcome: itemInvoked ? "returned" : "not_invoked",
      observedOutcome: readbackKnown ? "not_observed" : "unknown",
      stopReason: readbackKnown ? "stale_target" : "target_unreadable",
      expectedEffects,
      observedEffects: Object.freeze([observedBefore]),
      effectsKnown: readbackKnown,
      attribution: readbackKnown ? "not_observed" : "unknown",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:target_before_place`]),
      summary: "place_cell did not place: the target changed after the precheck",
    });
  }
  const supportNow = readBlock(bot, support);
  if (supportNow.status !== "observed" || !isSolid(supportNow.block)) {
    return Object.freeze({
      status: "failed",
      sdkOutcome: itemInvoked ? "returned" : "not_invoked",
      observedOutcome: "unknown",
      stopReason: supportNow.status === "observed" ? "stale_support" : "support_unreadable",
      expectedEffects,
      observedEffects: Object.freeze([observedBefore]),
      effectsKnown: supportNow.status === "observed",
      attribution: "unknown",
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:support_before_place`]),
      summary: "place_cell did not place: the support changed after the precheck",
    });
  }

  try {
    execution.checkContext();
    await raceWithSignal(
      () =>
        execution.runSdk(() =>
          Promise.resolve(
            bot.placeBlock?.(
              supportNow.block,
              new Vec3(faceVector.x, faceVector.y, faceVector.z)
            )
          )
        ),
      execution.signal,
      () => {
        placeInvoked = true;
      }
    );
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = interruptionCause(execution);
    } else {
      sdkError = error;
    }
  }

  let after = readBlock(bot, position);
  if (interrupted === null && sdkError === null) {
    try {
      await waitForCondition(
        execution,
        () => {
          after = readBlock(bot, position);
          return (
            after.status === "observed" &&
            blockNameOf(after.block) !== targetBeforeName
          );
        },
        700
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
    }
  }

  const afterName = after.status === "observed" ? blockNameOf(after.block) : null;
  const changed = after.status === "observed" && afterName !== null && afterName !== targetBeforeName;
  const expectedMatch =
    !changed || request.expectedPlacedBlock === undefined || afterName === request.expectedPlacedBlock;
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
  const observedEffects = Object.freeze([
    observedBefore,
    ...(observedAfter ? [observedAfter] : []),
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
  const sdkOutcome = placeInvoked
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
      resourceChanges,
      summary: `place_cell could not read back ${cellKey(position)} after placing${interrupted ? `; ${interrupted}` : ""}`,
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
  const diagnostics = [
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
      `readback:${execution.actionId}:inventory`,
    ]),
    resourceChanges,
    summary: changed
      ? `place_cell changed ${cellKey(position)} from ${targetBeforeName} to ${afterName ?? "unknown"}${inventoryKnown ? "" : "; consumption is unknown"}`
      : `place_cell did not change ${cellKey(position)} (still ${afterName ?? "unknown"})${stopReason ? `; stop=${stopReason}` : ""}`,
  });
}

function bodyOverlaps(bot: MinecraftActionBotView, position: MinecraftBlockPosition): boolean {
  const body = selfPosition(bot);
  if (body === null) return false;
  return (
    body.x + 0.3 > position.x &&
    body.x - 0.3 < position.x + 1 &&
    body.z + 0.3 > position.z &&
    body.z - 0.3 < position.z + 1 &&
    body.y + 1.8 > position.y &&
    body.y < position.y + 1
  );
}

async function waitForCondition(
  execution: MinecraftActionExecution,
  check: () => boolean,
  timeoutMs: number
): Promise<boolean> {
  const until = execution.now() + timeoutMs;
  while (execution.now() < until) {
    if (check()) return true;
    await execution.sleep(50);
  }
  return check();
}

function blockSignature(block: unknown): string | null {
  const readback = blockReadback(block);
  return readback === null ? null : JSON.stringify(readback);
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

async function prepareHeldItem(
  execution: MinecraftActionExecution,
  itemName: string | null,
  inventorySlot: number | undefined,
  unconfirmedStopReason?: string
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
    if (before.item !== null) {
      if (typeof bot.unequip !== "function") {
        reject("empty_hand_unavailable", "the transport cannot empty the main hand");
      }
      let invoked = false;
      try {
        await raceWithSignal(
          () => execution.runSdk(() => Promise.resolve(bot.unequip?.("hand"))),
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
              null,
              invoked,
              "the interaction was interrupted while the hand was being emptied"
            ),
          };
        }
        throw error;
      }
      const after = handReadback(bot);
      if (!after.known || after.item !== null) {
        return {
          kind: "outcome",
          outcome: preparationUnconfirmed(
            execution,
            null,
            after.known,
            invoked,
            "the main hand could not be confirmed empty"
          ),
        };
      }
      preparedWrite = invoked;
    }
    return { kind: "ready", resourceBefore: countSignature(bot), preparedWrite };
  }

  let target: MinecraftActionBotItem | null = null;
  if (slot !== undefined) {
    const found = findInventoryItem(bot, itemName, slot);
    if ("reason" in found) reject(found.reason, `cannot use ${itemName}: ${found.reason}`);
    target = found.item;
  } else if (!items.some((item) => item.name === itemName)) {
    reject("missing_item", `the inventory does not contain ${itemName}`);
  }

  const read = handReadback(bot);
  if (!read.known) reject("hand_unreadable", "the main hand cannot be read");
  const held = read.item;
  if (held !== null && held.name === itemName) {
    if (slot === undefined || target === null) {
      return { kind: "ready", resourceBefore: countSignature(bot), preparedWrite };
    }
    if (reusableHeld(held, target, slot)) {
      return { kind: "ready", resourceBefore: countSignature(bot), preparedWrite };
    }
  }

  let resolvedSlot: number;
  if (slot === undefined) {
    const matching = items.filter((item) => item.name === itemName);
    const candidate = matching.length === 1 ? matching[0]! : null;
    const candidateSlot = candidate === null ? null : itemSlotOf(candidate);
    if (candidate === null || candidateSlot === null) {
      reject(
        "inventory_slot_required",
        `switching to ${itemName} requires an explicit inventorySlot`
      );
    }
    target = candidate;
    resolvedSlot = candidateSlot;
  } else {
    resolvedSlot = slot;
  }
  const itemToEquip = target as MinecraftActionBotItem;
  let invoked = false;
  try {
    if (!isHotbarSlot(resolvedSlot)) {
      // Equipping from the main inventory may move the requested stack into
      // the hotbar. Require a unique identity so the observed hand can only be
      // that stack, and let the SDK report the move.
      const sameIdentity = items.filter((item) =>
        sameItemIdentity(item, itemToEquip)
      );
      if (sameIdentity.length > 1) {
        reject(
          "ambiguous_stack_identity",
          `slot ${resolvedSlot} shares an identical stack with another inventory slot; the moved stack cannot be tracked`
        );
      }
    }
    // For a hotbar source the locked SDK changes the selected slot and writes
    // `held_item_slot`; for a main-inventory source it moves that exact stack.
    await raceWithSignal(
      () => execution.runSdk(() => Promise.resolve(bot.equip?.(itemToEquip, "hand"))),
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
          invoked,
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
    countsAgree &&
    (!isHotbarSlot(resolvedSlot) || itemSlotOf(confirmedItem) === resolvedSlot);
  if (!correct) {
    return {
      kind: "outcome",
      outcome: preparationUnconfirmed(
        execution,
        itemName,
        confirmed.known,
        invoked,
        `${itemName} was not confirmed in the main hand`,
        unconfirmedStopReason
      ),
    };
  }
  if (!isHotbarSlot(resolvedSlot)) {
    // The requested stack must have moved; a same-identity copy at the
    // original slot would make the binding ambiguous.
    const stillThere = findItemAtSlot(bot, resolvedSlot);
    if (stillThere !== null && sameItemIdentity(stillThere, itemToEquip)) {
      return {
        kind: "outcome",
        outcome: preparationUnconfirmed(
          execution,
          itemName,
          true,
          invoked,
          `${itemName} was confirmed in the hand but the source slot still reports it`,
          unconfirmedStopReason
        ),
      };
    }
  }
  return {
    kind: "ready",
    resourceBefore: countSignature(bot),
    preparedWrite: invoked,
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
  request: MinecraftInteractActionRequest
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
    expectedEffects.push({
      kind: "block.identity",
      target: cellKey(position),
      expected: target.expectedBlock ?? name,
    });
    const beforeSignature = blockSignature(read.block);
    const observedBefore = Object.freeze({
      kind: "block.identity",
      target: cellKey(position),
      observed: blockReadback(read.block),
      source: "readback" as const,
      observedAt: execution.now(),
    });

    execution.markStarted();
    execution.checkContext();
    const prepared = await prepareHeldItem(execution, request.item, request.inventorySlot);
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

    let interrupted: string | null = null;
    let sdkError: unknown = null;
    let activateInvoked = false;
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

    try {
      await waitForCondition(
        execution,
        () => {
          const current = readBlock(bot, position);
          return (
            current.status === "observed" &&
            blockSignature(current.block) !== beforeSignature
          );
        },
        700
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
    }
    const afterRead = readBlock(bot, position);
    const afterBlock = afterRead.status === "observed" ? afterRead.block : null;
    const changed = afterRead.status === "observed" && blockSignature(afterBlock) !== beforeSignature;
    const afterItems = countSignature(bot);
    const resourceChanges = countDelta(prepared.resourceBefore, afterItems);
    const observedEffects = Object.freeze([
      observedBefore,
      ...(afterBlock === null
        ? []
        : [
            Object.freeze({
              kind: "block.identity",
              target: cellKey(position),
              observed: blockReadback(afterBlock),
              source: "readback" as const,
              observedAt: execution.now(),
            }),
          ]),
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
    const effectsKnown = afterRead.status === "observed";
    const status = changed
      ? "completed"
      : interrupted !== null
        ? "cancelled"
        : sdkError !== null
          ? "failed"
          : "unknown";
    return Object.freeze({
      status,
      sdkOutcome: activateInvoked
        ? sdkError !== null
          ? "threw"
          : interrupted === null
            ? "returned"
            : "unknown"
        : "not_invoked",
      observedOutcome: effectsKnown ? (changed ? "confirmed" : "not_observed") : "unknown",
      stopReason: changed
        ? null
        : interrupted ?? (sdkError === null ? "effect_unconfirmed" : "sdk_error"),
      expectedEffects: Object.freeze(expectedEffects),
      observedEffects,
      effectsKnown,
      attribution: changed ? "exact_target_effect" : effectsKnown ? "not_observed" : "unknown",
      diagnostics: changed ? afterEffectNote(interrupted, sdkError) : undefined,
      evidenceRefs: Object.freeze([
        `readback:${execution.actionId}:target_before`,
        `readback:${execution.actionId}:target_after`,
      ]),
      resourceChanges,
      summary: changed
        ? `interact changed ${name} at (${cellKey(position)})`
        : `interact returned without an observed change at (${cellKey(position)})`,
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

  let interrupted: string | null = null;
  let sdkError: unknown = null;
  let activateEntityInvoked = false;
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

  let inventoryChanged = false;
  try {
    inventoryChanged = await waitForCondition(
      execution,
      () => {
        const now = countSignature(bot);
        return inventorySignature(now) !== inventorySignature(prepared.resourceBefore);
      },
      700
    );
  } catch (error) {
    if (!(error instanceof MinecraftActionInterruption)) throw error;
    interrupted ??= interruptionCause(execution);
  }
  const afterItems = countSignature(bot);
  const resourceChanges = countDelta(prepared.resourceBefore, afterItems);
  const stillPresent = findEntity(bot, entityId);
  const observedEffects = Object.freeze([
    observedBefore,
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
  const effectsKnown = prepared.resourceBefore !== null && afterItems !== null;
  const status = !effectsKnown
    ? "unknown"
    : inventoryChanged
      ? "completed"
      : interrupted !== null
        ? "cancelled"
        : sdkError !== null
          ? "failed"
          : "unknown";
  return Object.freeze({
    status,
    sdkOutcome: activateEntityInvoked
      ? sdkError !== null
        ? "threw"
        : interrupted === null
          ? "returned"
          : "unknown"
      : "not_invoked",
    observedOutcome: !effectsKnown ? "unknown" : inventoryChanged ? "confirmed" : "not_observed",
    stopReason: !effectsKnown
      ? "readback_unknown"
      : inventoryChanged
        ? null
        : interrupted ?? (sdkError === null ? "effect_unconfirmed" : "sdk_error"),
    expectedEffects: Object.freeze(expectedEffects),
    observedEffects,
    effectsKnown,
    attribution: inventoryChanged ? "observed_but_unattributed" : "not_observed",
    diagnostics: inventoryChanged ? afterEffectNote(interrupted, sdkError) : undefined,
    evidenceRefs: Object.freeze([
      `readback:${execution.actionId}:entity_before`,
      `readback:${execution.actionId}:inventory_after`,
    ]),
    resourceChanges,
    summary: inventoryChanged
      ? `interact used ${request.item ?? "an empty hand"} on entity ${entityId}`
      : `interact returned without an observed effect on entity ${entityId}`,
  });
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
  const { bot } = execution;
  let block: unknown = null;
  let blockPosition: MinecraftBlockPosition | null = null;
  let targetKey = "self";
  if (target.kind === "block") {
    const position = requirePosition(target.position, "target.position");
    blockPosition = position;
    if (typeof bot.activateBlock !== "function") {
      reject("unsupported", "the transport does not support block use");
    }
    const read = readBlock(bot, position);
    if (read.status === "not_loaded") reject("target_not_loaded", `block (${cellKey(position)}) is not loaded`);
    if (read.status === "unknown") reject("target_unreadable", read.diagnostic);
    const name = blockNameOf(read.block);
    if (name === null) reject("target_unreadable", "the target block name is unknown");
    if (name === "water" || name === "lava") {
      reject("unsupported_fluid_target", "fluid container use belongs to a dedicated interaction contract");
    }
    if (target.expectedBlock !== undefined && name !== target.expectedBlock) {
      reject("target_mismatch", `block (${cellKey(position)}) is ${name}, expected ${target.expectedBlock}`);
    }
    const eye = selfEyePosition(bot);
    if (eye !== null && distance(eye, blockCenter(position)) > INTERACT_REACH) {
      reject("out_of_reach", `block (${cellKey(position)}) is beyond ${INTERACT_REACH} blocks`);
    }
    block = read.block;
    targetKey = cellKey(position);
  }
  const activateItem = bot.activateItem?.bind(bot);
  const deactivateItem = bot.deactivateItem?.bind(bot);
  const activateBlock = bot.activateBlock?.bind(bot);
  if (typeof activateItem !== "function" || typeof deactivateItem !== "function") {
    reject("unsupported", "the transport does not support item use");
  }

  const beforeSignature = block === null ? null : blockSignature(block);
  execution.markStarted();
  execution.checkContext();
  const prepared = await prepareHeldItem(execution, request.item, request.inventorySlot);
  if (prepared.kind === "outcome") return prepared.outcome;

  if (block !== null && blockPosition !== null) {
    const originalName = blockNameOf(block);
    const current = readBlock(bot, blockPosition);
    if (current.status !== "observed" || blockNameOf(current.block) !== originalName) {
      const readbackKnown = current.status === "observed";
      return Object.freeze({
        status: "failed",
        sdkOutcome: "unknown",
        observedOutcome: readbackKnown ? "not_observed" : "unknown",
        stopReason: readbackKnown ? "stale_target" : "target_unreadable",
        expectedEffects: Object.freeze([
          Object.freeze({
            kind: "block.identity",
            target: cellKey(blockPosition),
            expected: { item: request.item },
          }),
        ]),
        observedEffects: Object.freeze([]),
        effectsKnown: readbackKnown,
        attribution: readbackKnown ? "not_observed" : "unknown",
        evidenceRefs: Object.freeze([`readback:${execution.actionId}:target_before_use`]),
        summary: `use_item did not activate: the target changed after the precheck`,
      });
    }
    block = current.block;
  }

  const observedBefore = Object.freeze({
    kind: block === null ? "self.use_item" : "block.identity",
    target: targetKey,
    observed: block === null ? request.item : blockReadback(block),
    source: "readback" as const,
    observedAt: execution.now(),
  });
  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: block === null ? "self.use_item" : "block.identity",
      target: targetKey,
      expected: { item: request.item },
    }),
  ]);

  let interrupted: string | null = null;
  let sdkError: unknown = null;
  let activated = false;
  let useInvoked = false;
  try {
    execution.checkContext();
    if (block === null) {
      ensureNotAborted(execution);
      useInvoked = true;
      execution.runSdk(activateItem);
      activated = true;
      await execution.sleep(200);
      execution.runSdk(deactivateItem);
      activated = false;
    } else {
      await raceWithSignal(
        () => execution.runSdk(() => Promise.resolve(activateBlock?.(block))),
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

  const useTargetPosition = block === null ? null : blockPosition;
  let targetChanged = false;
  if (useTargetPosition !== null) {
    try {
      targetChanged = await waitForCondition(
        execution,
        () => {
          const read = readBlock(bot, useTargetPosition);
          return read.status === "observed" && blockSignature(read.block) !== beforeSignature;
        },
        700
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
    }
  }
  // The inventory update can arrive after the target effect. A readable model
  // is not proof that the consumption is settled until a post-effect change
  // (or a stable observation window) has been observed.
  let inventoryFresh = false;
  if (prepared.resourceBefore !== null) {
    const beforeEntries = inventorySignature(prepared.resourceBefore);
    try {
      inventoryFresh = await waitForCondition(
        execution,
        () => inventorySignature(countSignature(bot)) !== beforeEntries,
        500
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted ??= interruptionCause(execution);
      inventoryFresh = false;
    }
  }
  const afterItems = countSignature(bot);
  const finalBlockRead =
    useTargetPosition === null ? null : readBlock(bot, useTargetPosition);
  const blockReadbackKnown = finalBlockRead === null || finalBlockRead.status === "observed";
  const inventoryKnown =
    prepared.resourceBefore !== null && afterItems !== null && inventoryFresh;
  const effectsKnown = block === null ? inventoryKnown : blockReadbackKnown && inventoryKnown;
  const resourceChanges = countDelta(prepared.resourceBefore, afterItems);
  // Self-use is confirmed only when the requested item itself was consumed.
  // An unrelated inventory change (a pickup, another stack) is not evidence
  // for this operation and belongs to whatever caused it.
  const requestedDelta = resourceChanges.find((change) => change.item === request.item);
  const itemConsumed = requestedDelta !== undefined && (requestedDelta.delta ?? 0) < 0;
  const changed = block === null ? itemConsumed : targetChanged;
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
  const targetKnown =
    block === null
      ? prepared.resourceBefore !== null && afterItems !== null
      : blockReadbackKnown;
  const status = changed
    ? "completed"
    : !targetKnown
      ? "unknown"
      : interrupted !== null
        ? "cancelled"
        : sdkError !== null
          ? "failed"
          : "unknown";
  const diagnostics = [
    ...(changed ? (afterEffectNote(interrupted, sdkError) ?? []) : []),
    ...(prepared.resourceBefore !== null && afterItems !== null && !inventoryFresh
      ? [
          "the inventory was readable but had not reflected the item change within the observation window; consumption is unknown",
        ]
      : []),
  ];
  return Object.freeze({
    status,
    sdkOutcome: useInvoked
      ? sdkError !== null
        ? "threw"
        : interrupted === null
          ? "returned"
          : "unknown"
      : "not_invoked",
    observedOutcome: changed
      ? "confirmed"
      : block === null
        ? prepared.resourceBefore !== null && afterItems !== null
          ? "not_observed"
          : "unknown"
        : blockReadbackKnown
          ? "not_observed"
          : "unknown",
    stopReason: changed
      ? null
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
    summary: changed
      ? `use_item ${request.item} had an observed effect on ${targetKey}`
      : `use_item ${request.item} returned without an observed effect on ${targetKey}`,
  });
}

/**
 * B10 one-shot continuous use (shield block, bow draw, fishing cast).
 *
 * The caller supplies the exact item and the bounded hold time. The adapter
 * activates exactly that item, waits, and releases it; cancellation performs
 * the same bounded release. A hold is not a combat/survival policy and never
 * repeats or retargets itself.
 */
export async function executeUseItemHold(
  execution: MinecraftActionExecution,
  request: MinecraftUseItemHoldActionRequest
): Promise<MinecraftActionOutcome> {
  if (typeof request.item !== "string" || request.item.length === 0) {
    reject("invalid_input", "item must be a non-empty item name");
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

  execution.markStarted();
  execution.checkContext();
  const prepared = await prepareHeldItem(execution, request.item, request.inventorySlot);
  if (prepared.kind === "outcome") return prepared.outcome;

  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "self.use_item_hold",
      target: "self",
      expected: { item: request.item, durationMs: request.durationMs },
    }),
  ]);
  let interrupted: string | null = null;
  let sdkError: unknown = null;
  let activated = false;
  let useInvoked = false;
  let releaseFailed = false;
  const holdStartedAt = execution.now();
  try {
    ensureNotAborted(execution);
    useInvoked = true;
    execution.runSdk(activateItem);
    activated = true;
    await execution.sleep(request.durationMs);
    execution.checkContext();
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
  const heldAfter = heldItemName(bot);
  const afterItems = countSignature(bot);
  const inventoryKnown = prepared.resourceBefore !== null && afterItems !== null;
  const resourceChanges = countDelta(prepared.resourceBefore, afterItems);
  const itemConsumed = resourceChanges.some(
    (change) => change.item === request.item && (change.delta ?? 0) < 0
  );
  const heldConfirmed =
    heldAfter === request.item || (heldAfter === null && itemConsumed);
  const effectsKnown = inventoryKnown && !releaseFailed;
  const observedEffects = Object.freeze([
    Object.freeze({
      kind: "self.held_item",
      target: "hand",
      observed: heldAfter,
      source: "readback" as const,
      observedAt: execution.now(),
    }),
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
    summary:
      status === "completed"
        ? `use_item_hold held ${request.item} for ${heldForMs}ms and released it`
        : `use_item_hold ${request.item} ended as ${status}`,
  });
}

function entityAimPoint(entity: unknown): { x: number; y: number; z: number } | null {
  const record = isRecord(entity) ? entity : null;
  if (!record) return null;
  const position = vec3Of(record.position);
  if (position === null) return null;
  const height = finiteNumber(record.height) ?? 1.6;
  return { x: position.x, y: position.y + height * 0.85, z: position.z };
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
  const eye = selfEyePosition(bot);
  const aim = entityAimPoint(entity);
  if (eye === null || aim === null) {
    reject("target_unreadable", `entity ${request.entityId} position is unknown`);
  }
  const reach = distance(eye, aim);
  if (reach > MELEE_REACH) {
    reject("out_of_reach", `entity ${request.entityId} is ${reach.toFixed(2)} blocks away`);
  }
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
    if (blockName !== null && !PASSABLE_HIT_BLOCKS.has(blockName)) {
      reject("occluded", `block (${cellKey(sample)}) is ${blockName}`);
    }
  }

  const observedBefore = Object.freeze({
    kind: "entity.present",
    target: `entity:${request.entityId}`,
    observed: {
      entityId: request.entityId,
      name,
      position: vec3Of(entity.position),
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
  try {
    ensureNotAborted(execution);
    attackInvoked = true;
    execution.runSdk(() => bot.attack?.(entity));
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = error.cause;
    } else {
      sdkError = error;
    }
  }
  let disappeared = false;
  if (sdkError === null) {
    try {
      disappeared = await waitForCondition(
        execution,
        () => {
          const current = findEntity(bot, request.entityId);
          return current === null || current.isValid === false;
        },
        600
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted = interruptionCause(execution);
    }
  }
  const stillPresent = findEntity(bot, request.entityId);
  const observedEffects = Object.freeze([
    observedBefore,
    Object.freeze({
      kind: "entity.attack",
      target: `entity:${request.entityId}`,
      observed: { attacks: 1 },
      source: "sdk" as const,
      observedAt: execution.now(),
    }),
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
        : "unknown";
  return Object.freeze({
    status,
    sdkOutcome: attackInvoked
      ? sdkError === null
        ? "returned"
        : "threw"
      : "not_invoked",
    observedOutcome: disappeared ? "confirmed" : "not_observed",
    stopReason:
      interrupted ??
      (sdkError !== null
        ? "sdk_error"
        : disappeared
          ? "effect_unattributed"
          : "effect_unconfirmed"),
    expectedEffects,
    observedEffects,
    effectsKnown: true,
    attribution: disappeared ? "observed_but_unattributed" : "not_observed",
    evidenceRefs: Object.freeze([
      `readback:${execution.actionId}:entity_before`,
      `readback:${execution.actionId}:entity_after`,
    ]),
    summary: disappeared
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
  validateInventorySlot(request.inventorySlot);
  assertTimeoutBound(request.timeoutMs, 5000, "timeoutMs");
  const { bot } = execution;
  if (typeof bot.equip !== "function") {
    reject("unsupported", "the transport does not support equipping");
  }
  const itemToEquip = resolveInventoryItem(bot, request.item, request.inventorySlot);

  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "equipment.destination",
      target: request.destination,
      expected: request.item,
    }),
  ]);
  execution.markStarted();
  execution.checkContext();
  let sdkError: unknown = null;
  let interrupted: string | null = null;
  let equipInvoked = false;
  try {
    await raceWithSignal(
      () =>
        execution.runSdk(() =>
          Promise.resolve(bot.equip?.(itemToEquip, request.destination))
        ),
      execution.signal,
      () => {
        equipInvoked = true;
      }
    );
  } catch (error) {
    if (error instanceof MinecraftActionInterruption) {
      interrupted = interruptionCause(execution);
    } else {
      sdkError = error;
    }
  }
  const readDestination = (): unknown =>
    request.destination === "hand"
      ? bot.heldItem
      : readEquipmentSlot(bot, request.destination);
  let observedItem = readDestination();
  let observedName =
    isRecord(observedItem) && typeof observedItem.name === "string"
      ? observedItem.name
      : null;
  if (sdkError === null && interrupted === null && observedName !== request.item) {
    try {
      await waitForCondition(
        execution,
        () => {
          observedItem = readDestination();
          observedName =
            isRecord(observedItem) && typeof observedItem.name === "string"
              ? observedItem.name
              : null;
          return observedName === request.item;
        },
        500
      );
    } catch (error) {
      if (!(error instanceof MinecraftActionInterruption)) throw error;
      interrupted = interruptionCause(execution);
    }
  }
  // The requested stack identity is part of the target, not only its name.
  const confirmed =
    observedName === request.item &&
    sameItemIdentity(observedItem, itemToEquip) &&
    itemCountOf(observedItem) === itemCountOf(itemToEquip);
  const observedEffects = Object.freeze([
    Object.freeze({
      kind: "equipment.destination",
      target: request.destination,
      observed: observedName,
      source: "readback" as const,
      observedAt: execution.now(),
    }),
  ]);
  const status = confirmed
    ? "completed"
    : interrupted !== null
      ? "cancelled"
      : "failed";
  return Object.freeze({
    status,
    sdkOutcome: equipInvoked
      ? sdkError !== null
        ? "threw"
        : interrupted === null
          ? "returned"
          : "unknown"
      : "not_invoked",
    observedOutcome: confirmed ? "confirmed" : "not_observed",
    stopReason: confirmed
      ? null
      : interrupted ?? (sdkError === null ? "equip_unconfirmed" : "sdk_error"),
    expectedEffects,
    observedEffects,
    effectsKnown: true,
    attribution: confirmed ? "exact_target_effect" : "not_observed",
    diagnostics: confirmed ? afterEffectNote(interrupted, sdkError) : undefined,
    evidenceRefs: Object.freeze([`readback:${execution.actionId}:equipment`]),
    summary: confirmed
      ? `equip placed ${request.item} in ${request.destination}`
      : `equip did not confirm ${request.item} in ${request.destination}`,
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
