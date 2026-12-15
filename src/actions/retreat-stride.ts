/**
 * Continuous tick-driven B05 horizontal retreat primitive.
 *
 * Keeps `forward` held across heading updates while steering yaw smoothly
 * (without per-burst stop/start pauses or `waitForTicks(1)` stalls), dynamically
 * toggling `sprint` and `jump` from real 1.20.1 collision-shape evaluations, and
 * tracking a caller-supplied origin entity under strict zero-x-ray terrain
 * occlusion checks.
 *
 * Pure execution assistance: moves only away from the caller-supplied origin up
 * to the caller's distance and time bounds; never chooses goals, attacks, digs,
 * places blocks, or self-triggers.
 */

import {
  isEntityOccludedByTerrain,
  type MinecraftBlockReadFact,
} from "../perception/blocks.ts";
import type { MinecraftBlockPosition } from "../perception/snapshot.ts";
import {
  evaluateRetreatHeading,
  formatRetreatBlockers,
  retreatYawDelta,
  type RetreatBlockerCounts,
  type RetreatHeadingChoice,
} from "../capabilities/retreat-heading.ts";
import { isWaterBlock } from "../capabilities/observe.ts";
import type { MinecraftActionBotView, MinecraftActionVec3 } from "./bot.ts";
import {
  MinecraftActionInterruption,
  MinecraftActionRejection,
  type MinecraftActionExecution,
  type MinecraftActionOutcome,
  type MinecraftControlLease,
} from "./execution.ts";
import {
  blockNameOf,
  blockPropertiesOf,
  blockStateIdOf,
  findEntity,
  finiteNumber,
  horizontalDistance,
  isRecord,
  landingStateOf,
  readBlock,
  selfEyePosition,
  selfPosition,
  selfRotation,
  vec3Of,
} from "./targets.ts";
import type {
  MinecraftControlKey,
  MinecraftRetreatStrideActionRequest,
} from "./types.ts";

const MIN_DISTANCE = 2;
const MAX_DISTANCE = 24;
const MIN_DURATION_MS = 400;
const MAX_DURATION_MS = 15_000;
const MAX_TIMEOUT_MS = 20_000;
const TICK_MS = 50;
const HEADING_REEVAL_MS = 200;
const LOOK_STEER_THRESHOLD_RAD = 0.08;
const PITCH_RESET_THRESHOLD_RAD = 0.25;
const STALL_WINDOW_MS = 900;
const STALL_MIN_NET_DISPLACEMENT = 0.35;
const PROGRESS_RESET_DISPLACEMENT = 0.75;
const MAX_AVOIDED_YAWS = 3;
const MAX_LIVE_TRACK_RADIUS = 64;
const PURSUIT_NOTICE_THRESHOLD = 1.5;

function reject(code: string, message: string): never {
  throw new MinecraftActionRejection(code, message);
}

function isBotDead(bot: MinecraftActionBotView): boolean {
  if (bot.isAlive === false) return true;
  const health = finiteNumber(bot.health);
  return health !== null && health <= 0;
}

function yawAwayFrom(origin: MinecraftActionVec3, self: MinecraftActionVec3): number {
  const dx = self.x - origin.x;
  const dz = self.z - origin.z;
  return Math.atan2(-dx, -dz);
}

function readBlockFactAt(
  bot: MinecraftActionBotView,
  position: MinecraftBlockPosition,
  observedAt: number
): MinecraftBlockReadFact {
  const sample = readBlock(bot, position);
  if (sample.status === "observed") {
    return Object.freeze({
      position,
      status: "observed" as const,
      block: blockNameOf(sample.block),
      stateId: blockStateIdOf(sample.block),
      properties: blockPropertiesOf(sample.block),
      origin: "local_sensor" as const,
      method: "bot.blockAt" as const,
      observedAt,
    });
  }
  return Object.freeze({
    position,
    status: sample.status === "not_loaded" ? ("not_loaded" as const) : ("unknown" as const),
    block: null,
    stateId: null,
    properties: null,
    origin: "local_sensor" as const,
    method: "bot.blockAt" as const,
    observedAt,
  });
}

function isStandingInWater(bot: MinecraftActionBotView, pos: MinecraftActionVec3, now: number): boolean {
  if (isRecord(bot.entity) && bot.entity.isInWater === true) {
    return true;
  }
  const feetFact = readBlockFactAt(
    bot,
    { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
    now
  );
  return isWaterBlock(feetFact);
}

/**
 * Resolve a live entity's position only when it is valid, within loaded range,
 * and not occluded by opaque terrain (strict zero-x-ray invariant).
 */
function resolveVisibleEntityOrigin(
  bot: MinecraftActionBotView,
  selfPos: MinecraftActionVec3,
  entityId: number
): MinecraftActionVec3 | null {
  const entity = findEntity(bot, entityId);
  if (entity === null || entity.isValid === false) return null;
  const entityPos = vec3Of(entity.position);
  if (entityPos === null) return null;
  if (horizontalDistance(selfPos, entityPos) > MAX_LIVE_TRACK_RADIUS) return null;
  const eye = selfEyePosition(bot) ?? { x: selfPos.x, y: selfPos.y + 1.62, z: selfPos.z };
  const readName = (x: number, y: number, z: number): string | null => {
    const sample = readBlock(bot, { x, y, z });
    return sample.status === "observed" ? blockNameOf(sample.block) : null;
  };
  const entityHeight = finiteNumber(entity.height);
  const entityWidth = finiteNumber(entity.width);
  if (isEntityOccludedByTerrain(readName, eye, entityPos, entityHeight, entityWidth)) {
    return null;
  }
  return entityPos;
}

export async function executeRetreatStride(
  execution: MinecraftActionExecution,
  request: MinecraftRetreatStrideActionRequest
): Promise<MinecraftActionOutcome> {
  if (request.fromEntityId === undefined && request.fromPosition === undefined) {
    reject("invalid_input", "fromEntityId or fromPosition is required");
  }
  if (request.fromEntityId !== undefined && !Number.isInteger(request.fromEntityId)) {
    reject("invalid_input", "fromEntityId must be an integer");
  }
  const fallbackPos =
    request.fromPosition === undefined ? null : vec3Of(request.fromPosition);
  if (request.fromPosition !== undefined && fallbackPos === null) {
    reject("invalid_input", "fromPosition must contain finite x, y and z coordinates");
  }
  if (
    typeof request.distance !== "number" ||
    !Number.isFinite(request.distance) ||
    request.distance < MIN_DISTANCE ||
    request.distance > MAX_DISTANCE
  ) {
    reject("invalid_input", `distance must be a finite number between ${MIN_DISTANCE} and ${MAX_DISTANCE}`);
  }
  if (
    !Number.isInteger(request.maxDurationMs) ||
    request.maxDurationMs < MIN_DURATION_MS ||
    request.maxDurationMs > MAX_DURATION_MS
  ) {
    reject(
      "invalid_input",
      `maxDurationMs must be an integer between ${MIN_DURATION_MS} and ${MAX_DURATION_MS}`
    );
  }
  if (request.sprint !== undefined && typeof request.sprint !== "boolean") {
    reject("invalid_input", "sprint must be a boolean");
  }
  if (
    request.timeoutMs !== undefined &&
    (!Number.isFinite(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > MAX_TIMEOUT_MS)
  ) {
    reject("invalid_input", `timeoutMs must be between 1 and ${MAX_TIMEOUT_MS}`);
  }

  const { bot } = execution;
  if (isBotDead(bot)) {
    reject("player_dead", "retreat_stride cannot start while player is dead");
  }
  if (typeof bot.look !== "function" || typeof bot.setControlState !== "function") {
    reject("unsupported", "the transport does not support bounded continuous retreat");
  }
  const startPos = selfPosition(bot);
  if (startPos === null) {
    reject("position_unreadable", "the body position is not readable");
  }

  const sprint = request.sprint ?? true;
  const fromEntityId = request.fromEntityId;
  const liveInitialOrigin =
    fromEntityId !== undefined
      ? resolveVisibleEntityOrigin(bot, startPos, fromEntityId)
      : null;
  const initialOrigin = liveInitialOrigin ?? fallbackPos;
  if (initialOrigin === null) {
    reject(
      "origin_not_observed",
      `entity ${fromEntityId} is not visibly observed and no fromPosition fallback was provided`
    );
  }

  const expectedEffects = Object.freeze([
    Object.freeze({
      kind: "self.position",
      target: "self",
      expected: { targetDistance: request.distance, maxDurationMs: request.maxDurationMs, sprint },
    }),
    Object.freeze({
      kind: "self.controls",
      target: "self",
      expected: { released: true },
    }),
  ]);

  const initialSeparation = horizontalDistance(startPos, initialOrigin);
  if (initialSeparation >= request.distance) {
    return Object.freeze({
      status: "completed" as const,
      sdkOutcome: "not_invoked" as const,
      observedOutcome: "confirmed" as const,
      stopReason: null,
      expectedEffects,
      observedEffects: Object.freeze([
        Object.freeze({
          kind: "retreat.origin",
          target: fromEntityId === undefined ? "position" : String(fromEntityId),
          observed: Object.freeze({
            initial: initialOrigin,
            final: initialOrigin,
            originMoved: 0,
          }),
          source: "readback" as const,
          observedAt: execution.now(),
        }),
      ]),
      effectsKnown: true,
      attribution: "exact_target_effect" as const,
      evidenceRefs: Object.freeze([`readback:${execution.actionId}:pose`]),
      summary: `already ${initialSeparation.toFixed(1)} blocks from retreat origin (requested ${request.distance} blocks)`,
    });
  }

  const readBlocks = (positions: readonly MinecraftBlockPosition[]): readonly MinecraftBlockReadFact[] => {
    const now = execution.now();
    return positions.map((pos) => readBlockFactAt(bot, pos, now));
  };

  let currentOrigin: MinecraftActionVec3 = initialOrigin;
  let currentPos: MinecraftActionVec3 = startPos;
  let currentHeading: RetreatHeadingChoice | null = null;
  let lastBlockers: RetreatBlockerCounts | null = null;
  let lastEvalCellKey = "";
  let lastEvalAt = -Infinity;
  let lookedOnce = false;
  let forwardHeld = false;
  let sprintHeld = false;
  let jumpHeld = false;
  let sdkInvoked = false;
  let stopReason: string | null = null;
  let interrupted: string | null = null;

  let windowStartAt = execution.now();
  let windowStartPos: MinecraftActionVec3 = startPos;
  let stallWindows = 0;
  const avoidedYaws: number[] = [];

  const deadline = execution.now() + request.maxDurationMs;
  let lease: MinecraftControlLease = execution.acquireControls([]);

  const holdControl = (key: MinecraftControlKey, held: boolean): void => {
    if (key === "forward" && forwardHeld === held) return;
    if (key === "sprint" && sprintHeld === held) return;
    if (key === "jump" && jumpHeld === held) return;
    if (held && !lease.keys.includes(key)) {
      lease = execution.acquireControls([key], lease);
    } else {
      execution.runSdk(() => bot.setControlState?.(key, held));
    }
    if (key === "forward") forwardHeld = held;
    else if (key === "sprint") sprintHeld = held;
    else if (key === "jump") jumpHeld = held;
  };

  const steerYaw = (yaw: number): void => {
    const rot = selfRotation(bot);
    const needLook =
      !lookedOnce ||
      rot === null ||
      Math.abs(retreatYawDelta(rot.yaw, yaw)) > LOOK_STEER_THRESHOLD_RAD ||
      Math.abs(rot.pitch) > PITCH_RESET_THRESHOLD_RAD;
    if (!needLook) return;
    lookedOnce = true;
    sdkInvoked = true;
    void Promise.resolve(
      execution.runSdk(() => Promise.resolve(bot.look?.(yaw, 0, true)), "look")
    ).catch(() => undefined);
  };

  try {
    while (true) {
      execution.checkContext();
      if (execution.signal.aborted) {
        interrupted = execution.abortCause() ?? "aborted";
        break;
      }
      if (isBotDead(bot)) {
        interrupted = "player_dead";
        break;
      }

      const measured = selfPosition(bot);
      if (measured === null) {
        stopReason = "self_position_unknown";
        break;
      }
      currentPos = measured;

      if (fromEntityId !== undefined) {
        const visible = resolveVisibleEntityOrigin(bot, currentPos, fromEntityId);
        if (visible !== null) {
          currentOrigin = visible;
        }
      }

      const separation = horizontalDistance(currentPos, currentOrigin);
      if (separation >= request.distance) {
        stopReason = null;
        break;
      }

      const now = execution.now();
      if (now >= deadline) {
        stopReason = "timeout";
        break;
      }

      // Rolling net-displacement window catches both complete freezes and wall-rub oscillation.
      let forceReeval = false;
      if (forwardHeld && now - windowStartAt >= STALL_WINDOW_MS) {
        const netMoved = horizontalDistance(windowStartPos, currentPos);
        if (netMoved < STALL_MIN_NET_DISPLACEMENT) {
          if (currentHeading !== null) {
            avoidedYaws.push(currentHeading.yaw);
            if (avoidedYaws.length > MAX_AVOIDED_YAWS) avoidedYaws.shift();
          }
          stallWindows += 1;
          if (stallWindows >= 2) {
            stopReason = "retreat_stalled";
            break;
          }
          forceReeval = true;
        } else if (netMoved >= PROGRESS_RESET_DISPLACEMENT) {
          stallWindows = 0;
          avoidedYaws.length = 0;
        }
        windowStartAt = now;
        windowStartPos = currentPos;
      }

      const inWater = isStandingInWater(bot, currentPos, now);
      const cellId = `${Math.floor(currentPos.x)},${Math.floor(currentPos.y)},${Math.floor(currentPos.z)}`;
      if (
        forceReeval ||
        currentHeading === null ||
        cellId !== lastEvalCellKey ||
        now - lastEvalAt >= HEADING_REEVAL_MS
      ) {
        const allowFullTurn = separation < 0.05;
        const awayYaw = allowFullTurn ? 0 : yawAwayFrom(currentOrigin, currentPos);
        const evalResult = evaluateRetreatHeading(
          readBlocks,
          currentPos,
          awayYaw,
          allowFullTurn,
          {
            inWater,
            ...(avoidedYaws.length > 0 ? { avoidedYaws } : {}),
          }
        );
        lastBlockers = evalResult.blockers;
        currentHeading = evalResult.choice;
        lastEvalCellKey = cellId;
        lastEvalAt = now;
        if (currentHeading === null) {
          stopReason = "retreat_path_blocked";
          break;
        }
      }

      execution.markStarted();
      steerYaw(currentHeading.yaw);
      sdkInvoked = true;

      const wantSprint =
        sprint &&
        currentHeading.safeDrop !== true &&
        currentHeading.cautious !== true &&
        !inWater;
      const wantJump =
        currentHeading.safeDrop !== true &&
        (currentHeading.needsJump || inWater || stallWindows > 0);

      holdControl("forward", true);
      holdControl("sprint", wantSprint);
      holdControl("jump", wantJump);

      const sleepMs = Math.min(TICK_MS, Math.max(1, deadline - execution.now()));
      await execution.sleep(sleepMs);
    }
  } catch (error) {
    if (!(error instanceof MinecraftActionInterruption)) throw error;
    interrupted = execution.abortCause() ?? "aborted";
  } finally {
    lease.release();
  }

  const release = lease.release();
  const afterPos = selfPosition(bot);
  const landing = landingStateOf(bot, afterPos);
  const moved = afterPos !== null ? horizontalDistance(startPos, afterPos) : null;
  const separationFinal =
    afterPos !== null ? horizontalDistance(afterPos, currentOrigin) : null;
  const originMoved = horizontalDistance(initialOrigin, currentOrigin);
  const pursuitClause =
    originMoved >= PURSUIT_NOTICE_THRESHOLD &&
    separationFinal !== null &&
    separationFinal < request.distance
      ? `; origin entity moved ${originMoved.toFixed(1)} blocks (pursuing)`
      : "";

  const observedEffects = Object.freeze([
    ...(afterPos !== null
      ? [
          Object.freeze({
            kind: "self.position",
            target: "self",
            observed: Object.freeze({
              before: startPos,
              after: afterPos,
              horizontal: moved,
              onGround: landing.onGround,
              supportStatus: landing.supportStatus,
            }),
            source: "readback" as const,
            observedAt: execution.now(),
          }),
        ]
      : []),
    Object.freeze({
      kind: "retreat.origin",
      target: fromEntityId === undefined ? "position" : String(fromEntityId),
      observed: Object.freeze({
        initial: initialOrigin,
        final: currentOrigin,
        originMoved,
      }),
      source: "readback" as const,
      observedAt: execution.now(),
    }),
    ...(stopReason === "retreat_path_blocked" && lastBlockers !== null
      ? [
          Object.freeze({
            kind: "retreat.blockers",
            target: "self",
            observed: lastBlockers,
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

  const effectsKnown = afterPos !== null;
  const releaseConfirmed = release.releaseConfirmed;

  let status: MinecraftActionOutcome["status"];
  let finalStopReason: string | null = stopReason;
  if (interrupted !== null) {
    status = "cancelled";
    finalStopReason = interrupted;
  } else if (!releaseConfirmed || !effectsKnown) {
    status = "unknown";
    finalStopReason = !releaseConfirmed
      ? "control_release_unconfirmed"
      : (stopReason ?? "self_position_unknown");
  } else if (stopReason === null) {
    status = "completed";
  } else if (stopReason === "retreat_path_blocked") {
    status = sdkInvoked ? "partial" : "failed";
  } else {
    status = "partial";
  }

  const movedText = moved === null ? "unknown" : moved.toFixed(1);
  const sepText = separationFinal === null ? "unknown" : separationFinal.toFixed(1);
  let summary: string;
  if (interrupted !== null) {
    summary = `retreat was interrupted (${interrupted}) after moving ${movedText} blocks (${sepText}/${request.distance} blocks from origin)`;
  } else if (status === "completed") {
    summary = `retreated ${movedText} blocks (now ${sepText} blocks from origin)`;
  } else if (stopReason === "retreat_path_blocked") {
    const blockerText = lastBlockers === null ? "unknown" : formatRetreatBlockers(lastBlockers);
    summary = sdkInvoked
      ? `retreat blocked after moving ${movedText} blocks (${sepText}/${request.distance} blocks from origin; blocked headings: ${blockerText})`
      : `no safe non-lava retreat heading was observed (blocked headings: ${blockerText})`;
  } else if (stopReason === "retreat_stalled") {
    summary = `retreat stalled after moving ${movedText} blocks (${sepText}/${request.distance} blocks from origin${pursuitClause})`;
  } else if (stopReason === "timeout") {
    summary = `retreat reached time budget after moving ${movedText} blocks (now ${sepText}/${request.distance} blocks from origin${pursuitClause})`;
  } else {
    summary = `retreat stopped (${finalStopReason ?? status}) after moving ${movedText} blocks (${sepText}/${request.distance} blocks from origin${pursuitClause})`;
  }

  return Object.freeze({
    status,
    sdkOutcome: sdkInvoked ? ("returned" as const) : ("not_invoked" as const),
    observedOutcome: effectsKnown ? ("confirmed" as const) : ("unknown" as const),
    stopReason: finalStopReason,
    expectedEffects,
    observedEffects,
    effectsKnown,
    attribution: effectsKnown ? ("exact_target_effect" as const) : ("unknown" as const),
    evidenceRefs: Object.freeze([
      `readback:${execution.actionId}:pose`,
      `readback:${execution.actionId}:controls`,
    ]),
    controlState: release,
    summary,
  });
}
