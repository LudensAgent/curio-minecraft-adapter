import type { MinecraftActionBotView, MinecraftActionVec3 } from "./bot.ts";
import {
  MinecraftActionInterruption,
  MinecraftActionRejection,
  type MinecraftActionExecution,
  type MinecraftActionOutcome,
} from "./execution.ts";
import { blockNameOf, finiteNumber, isRecord, normalizeYaw, readBlock, vec3Of } from "./targets.ts";
import type { MinecraftSteerVehicleActionRequest } from "./types.ts";

const BOAT_NAME = /^(?:[a-z_]+_)?(?:chest_)?(?:boat|raft)$/;
const WATER_BLOCKS = new Set(["water", "bubble_column", "kelp", "kelp_plant", "seagrass", "tall_seagrass"]);
/** Water-surface plants a boat breaks or glides through without blocking. */
const BOAT_PASSABLE_PLANTS = new Set(["lily_pad", "seagrass", "tall_seagrass", "kelp", "kelp_plant"]);
const TICK_MS = 50;
const MAX_TURN = 22 * Math.PI / 180;
const ROW_ANGLE = 12 * Math.PI / 180;
const HALF_HULL = 1.375 / 2;
const HULL_HEIGHT = 0.5625;

function yawDelta(from: number, to: number): number {
  const delta = normalizeYaw(to) - normalizeYaw(from);
  return Math.atan2(Math.sin(delta), Math.cos(delta));
}

/** Check every cell swept by the hull, including banks beside the center line. */
function hullObstruction(bot: MinecraftActionBotView, from: MinecraftActionVec3, to: MinecraftActionVec3) {
  for (let y = Math.floor(to.y); y < Math.ceil(to.y + HULL_HEIGHT); y += 1) {
    for (let x = Math.floor(Math.min(from.x, to.x) - HALF_HULL); x < Math.ceil(Math.max(from.x, to.x) + HALF_HULL); x += 1) {
      for (let z = Math.floor(Math.min(from.z, to.z) - HALF_HULL); z < Math.ceil(Math.max(from.z, to.z) + HALF_HULL); z += 1) {
        const sample = readBlock(bot, { x, y, z });
        if (sample.status !== "observed" || !isRecord(sample.block)) return "vehicle_terrain_unknown";
        if (BOAT_PASSABLE_PLANTS.has(blockNameOf(sample.block) ?? "")) continue;
        if (sample.block.boundingBox === "block") return "vehicle_obstructed";
        if (sample.block.boundingBox !== "empty") return "vehicle_terrain_unknown";
      }
    }
  }
  return null;
}

export async function executeSteerVehicle(
  execution: MinecraftActionExecution,
  { targetYaw, durationMs, forward }: MinecraftSteerVehicleActionRequest
): Promise<MinecraftActionOutcome> {
  if (!Number.isFinite(targetYaw) || !Number.isFinite(durationMs) || durationMs < 50 || durationMs > 2000) {
    throw new MinecraftActionRejection("invalid_input", "steering requires a finite targetYaw and a durationMs between 50 and 2000");
  }
  const { bot } = execution;
  const vehicle = bot.vehicle;
  if (!isRecord(vehicle) || vehicle.isValid === false) {
    throw new MinecraftActionRejection("not_mounted", "steering requires a mounted vehicle");
  }
  const boat = typeof vehicle.name === "string" && BOAT_NAME.test(vehicle.name);
  const client = bot._client;
  const write = client?.write?.bind(client);
  const moveVehicle = bot.moveVehicle?.bind(bot);
  if (boat ? write === undefined : moveVehicle === undefined) {
    throw new MinecraftActionRejection("unsupported", "the transport cannot steer the mounted vehicle");
  }
  const startPosition = vec3Of(vehicle.position);
  const startYaw = finiteNumber(vehicle.yaw);
  if (startPosition === null || startYaw === null) {
    throw new MinecraftActionRejection("vehicle_pose_unknown", "the mounted vehicle has no readable position or yaw");
  }

  // The tracker applies server broadcasts to vehicle.position. Keep simulation
  // separate so relative moves cannot double-count the position we just sent.
  let position = startPosition;
  let yaw = startYaw;
  let stopReason: string | null = null;
  let invoked = false;
  let corrected = false;
  const onCorrection = () => { corrected = true; };
  const removeListener = client?.removeListener?.bind(client);
  if (boat && removeListener !== undefined) client?.on?.("vehicle_move", onCorrection);
  const ticks = Math.floor(durationMs / TICK_MS);
  try {
    for (let tick = 0; tick <= ticks; tick += 1) {
      execution.checkContext();
      if (execution.signal.aborted) {
        throw new MinecraftActionInterruption(execution.abortCause() ?? "aborted", "vehicle steering was interrupted");
      }
      const mounted = bot.vehicle;
      if (!isRecord(mounted) || mounted.isValid === false) stopReason = "vehicle_lost";
      else if (mounted !== vehicle) stopReason = "vehicle_changed";
      else if (corrected) stopReason = "vehicle_corrected";
      if (stopReason !== null || tick === ticks) break;

      if (boat && write !== undefined) {
        const turn = Math.max(-MAX_TURN, Math.min(MAX_TURN, yawDelta(yaw, targetYaw)));
        yaw = normalizeYaw(yaw + turn);
        const rowing = forward && Math.abs(yawDelta(yaw, targetYaw)) <= ROW_ANGLE;
        const leftPaddle = rowing || turn < 0;
        const rightPaddle = rowing || turn > 0;
        if (rowing) {
          const surface = [Math.floor(position.y), Math.floor(position.y - 0.125)].some((y) => {
            const sample = readBlock(bot, { x: Math.floor(position.x), y, z: Math.floor(position.z) });
            return sample.status === "observed" && WATER_BLOCKS.has(blockNameOf(sample.block) ?? "");
          });
          if (!surface) {
            const support = readBlock(bot, {
              x: Math.floor(position.x), y: Math.ceil(position.y) - 1, z: Math.floor(position.z),
            });
            if (support.status !== "observed" || !isRecord(support.block)) {
              stopReason = "vehicle_terrain_unknown";
              break;
            }
            if (support.block.boundingBox !== "block") {
              stopReason = "vehicle_unsupported_surface";
              break;
            }
          }
          const speed = surface ? 0.37 : 0.04;
          const next = { x: position.x - Math.sin(yaw) * speed, y: position.y, z: position.z - Math.cos(yaw) * speed };
          stopReason = hullObstruction(bot, position, next);
          if (stopReason !== null) break;
          position = next;
        }
        execution.markStarted();
        invoked = true;
        execution.runSdk(() => {
          write("steer_boat", { leftPaddle, rightPaddle });
          // Mineflayer conversions.toNotchianYaw maps radians to clockwise degrees from +Z.
          write("vehicle_move", { ...position, yaw: (Math.PI - yaw) * (180 / Math.PI), pitch: 0 });
        });
      } else if (!invoked && moveVehicle !== undefined) {
        execution.markStarted();
        invoked = true;
        execution.runSdk(() => {
          // Mounted Mineflayer does not send look packets from its physics tick.
          write?.("look", { yaw: (Math.PI - normalizeYaw(targetYaw)) * (180 / Math.PI), pitch: 0, onGround: false });
          const delta = yawDelta(startYaw, targetYaw);
          moveVehicle(Math.abs(delta) <= ROW_ANGLE ? 0 : Math.sign(delta), forward ? 1 : 0);
        });
      }
      await execution.sleep(TICK_MS);
    }
  } catch (error) {
    const cause = execution.abortCause();
    if (error instanceof MinecraftActionInterruption && cause !== null) {
      throw new MinecraftActionInterruption(cause, error.message);
    }
    throw error;
  } finally {
    if (boat) removeListener?.("vehicle_move", onCorrection);
    if (invoked) {
      execution.runCleanup(["steer_boat", "steer_vehicle"], () => {
        if (boat) write?.("steer_boat", { leftPaddle: false, rightPaddle: false });
        else moveVehicle?.(0, 0);
      });
    }
  }

  const afterPosition = vec3Of(vehicle.position);
  const afterYaw = finiteNumber(vehicle.yaw);
  const observed = invoked && !corrected && bot.vehicle === vehicle && afterPosition !== null && afterYaw !== null &&
    (Math.hypot(afterPosition.x - startPosition.x, afterPosition.y - startPosition.y, afterPosition.z - startPosition.z) > 0.001 ||
      Math.abs(yawDelta(startYaw, afterYaw)) > 0.001);
  return {
    status: stopReason !== null ? (invoked ? "partial" : "failed") : observed ? "completed" : "partial",
    sdkOutcome: invoked ? "returned" : "not_invoked",
    observedOutcome: observed ? "confirmed" : "not_observed",
    stopReason,
    expectedEffects: [{ kind: "vehicle.pose", target: String(vehicle.id), expected: { targetYaw, forward } }],
    observedEffects: observed ? [{
      kind: "vehicle.pose",
      target: String(vehicle.id),
      observed: { position: afterPosition, yaw: afterYaw },
      source: "readback",
      observedAt: execution.now(),
    }] : [],
    effectsKnown: observed || !invoked,
    attribution: observed ? "observed_but_unattributed" : invoked ? "unknown" : "not_observed",
    evidenceRefs: [],
    summary: stopReason !== null ? `vehicle steering stopped (${stopReason})` :
      observed ? "vehicle steering returned and the tracked pose changed" : "vehicle steering returned without confirmed motion",
  };
}
