/**
 * B10 vehicle capabilities: explicit mount and caller-supplied route driving.
 *
 * Mount and vehicle identity are measured from the B04 snapshot (`self.vehicle`
 * plus the entity sample). Driving uses bounded B05 steering calls. The
 * capability never places or crafts a boat, selects a route, or
 * dismounts on its own; dismount remains an explicit B05 action.
 */

import type { MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type {
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftDriveVehicleRequest,
  MinecraftDriveVehicleResult,
  MinecraftMountVehicleRequest,
  MinecraftVehicleResult,
} from "./types.ts";
import {
  actionIsUnknown,
  actionRef,
  assertFiniteVec3,
  boundedInteger,
  boundedNumber,
  capabilityResultBase,
  capabilityScopeCurrent,
  createCapabilityContext,
  dispatchBlocker,
  distance,
  horizontalDistance,
  sleep,
  yawToward,
} from "./common.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import {
  entityById,
  entityMatchesName,
  feetOf,
  onGroundOf,
  vehicleOf,
  type MinecraftVehicleView,
} from "./observe.ts";

const MOUNT_POLL_MS = 200;
const DRIVE_BLOCK_MS = 250;
/** Wall-time budget used when the caller supplies none. */
export const DEFAULT_DRIVE_MAX_DURATION_MS = 30_000;

function vehicleFields(snapshot: MinecraftObservationSnapshot | null): {
  view: MinecraftVehicleView;
  position: MinecraftCapabilityVec3 | null;
  onGround: boolean | null;
} {
  return {
    view: snapshot === null ? { known: false, riding: null, vehicle: null } : vehicleOf(snapshot),
    position: snapshot === null ? null : feetOf(snapshot),
    onGround: snapshot === null ? null : onGroundOf(snapshot),
  };
}

export async function mountVehicle(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftMountVehicleRequest
): Promise<MinecraftVehicleResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    after: MinecraftObservationSnapshot | null
  ): MinecraftVehicleResult {
    const fields = vehicleFields(after);
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
      }),
      riding: fields.view.riding,
      vehicle: fields.view.vehicle,
      position: fields.position,
      onGround: fields.onGround,
      hull: null,
    });
  }

  try {
    if (!Number.isInteger(request.entityId)) {
      throw new TypeError("entityId must be an integer");
    }
    const maxDistance = boundedNumber(request.maxDistance, "maxDistance", 1, 6, 4);
    const timeoutMs = boundedInteger(request.timeoutMs, "timeoutMs", 500, 10_000, 3000);
    before = deps.body.captureSnapshot();
    const fields = vehicleFields(before);
    if (!fields.view.known) {
      return finish(
        "unknown",
        "vehicle_state_unknown",
        "the transport does not expose a readable vehicle state",
        before
      );
    }
    if (fields.view.riding && fields.view.vehicle?.entityId === String(request.entityId)) {
      return finish("completed", "already_mounted", "the body is already riding the requested vehicle", before);
    }
    if (fields.view.riding) {
      return finish(
        "blocked",
        "already_mounted_other",
        `the body is riding vehicle ${fields.view.vehicle?.entityId ?? "unknown"}`,
        before
      );
    }
    const entity = entityById(before, request.entityId);
    if (entity === null || entity.position === null) {
      return finish(
        "blocked",
        "vehicle_not_observed",
        `vehicle entity ${request.entityId} is not observed in the current capture`,
        before
      );
    }
    if (!entityMatchesName(entity, request.expectedName)) {
      return finish(
        "blocked",
        "vehicle_identity_mismatch",
        `entity ${request.entityId} is ${entity.name ?? entity.type ?? "unknown"}, not ${request.expectedName}`,
        before
      );
    }
    if (fields.position === null) {
      return finish("blocked", "position_unreadable", "the body position is not readable", before);
    }
    const reach = distance(fields.position, entity.position);
    if (reach > maxDistance) {
      return finish(
        "blocked",
        "vehicle_out_of_reach",
        `the vehicle is ${reach.toFixed(2)} blocks away, beyond ${maxDistance}`,
        before
      );
    }

    const blockedBeforeMount = dispatchBlocker(context, request.signal, undefined, actions.length > 0);
    if (blockedBeforeMount !== null) {
      return finish(blockedBeforeMount.status, blockedBeforeMount.stopReason, "mount stopped before the interaction dispatch", before);
    }
    const receipt = await deps.body.actions.interact({
      target: {
        kind: "entity",
        entityId: request.entityId,
        ...(request.expectedName === undefined ? {} : { expectedName: request.expectedName }),
      },
      item: null,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(receipt));
    if (receipt.status === "cancelled") {
      return finish("cancelled", receipt.stopReason ?? "aborted", "mount was cancelled", null);
    }
    const interactionUnknown = actionIsUnknown(receipt);
    if (interactionUnknown && receipt.sdkOutcome !== "returned") {
      return finish("unknown", "mount_unknown", "the mount interaction outcome could not be read back", null);
    }
    if (receipt.status !== "completed" && !interactionUnknown) {
      return finish(
        "blocked",
        receipt.stopReason ?? `mount_${receipt.status}`,
        `mount interaction ${receipt.status}`,
        null
      );
    }

    const deadline = context.now() + timeoutMs;
    let last: MinecraftObservationSnapshot | null = null;
    while (context.now() < deadline) {
      if (request.signal?.aborted) {
        return finish("cancelled", "aborted", "mount was cancelled while waiting for the vehicle state", last);
      }
      await sleep(MOUNT_POLL_MS, request.signal);
      if (!capabilityScopeCurrent(context)) {
        return finish(
          "unknown",
          "scope_changed",
          "the environment changed while waiting for the mount",
          last
        );
      }
      last = deps.body.captureSnapshot();
      const current = vehicleFields(last);
      if (!current.view.known) {
        return finish("unknown", "vehicle_state_unknown", "the vehicle state became unreadable", last);
      }
      if (current.view.riding) {
        if (current.view.vehicle?.entityId === String(request.entityId)) {
          return finish("completed", null, "mount confirmed the requested vehicle", last);
        }
        return finish(
          "partial",
          "mounted_other_vehicle",
          `the body mounted ${current.view.vehicle?.entityId ?? "another entity"}`,
          last
        );
      }
    }
    return finish(
      interactionUnknown ? "unknown" : "partial",
      "mount_not_confirmed",
      "the mount interaction returned but the body is not observed riding",
      last
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      before
    );
  }
}

export async function driveVehicle(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftDriveVehicleRequest
): Promise<MinecraftDriveVehicleResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      riding: boolean | null;
      vehicleEntityId: string | null;
      startPosition: MinecraftCapabilityVec3 | null;
      position: MinecraftCapabilityVec3 | null;
      waypointIndex: number;
      waypointsReached: number;
      distanceTravelled: number | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftDriveVehicleResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
      }),
      riding: fields.riding,
      vehicleEntityId: fields.vehicleEntityId,
      startPosition: fields.startPosition,
      position: fields.position,
      waypointIndex: fields.waypointIndex,
      waypointsReached: fields.waypointsReached,
      waypointsTotal: Array.isArray(request.route) ? request.route.length : 0,
      distanceTravelled: fields.distanceTravelled,
    });
  }

  try {
    if (!Array.isArray(request.route) || request.route.length < 1 || request.route.length > 32) {
      throw new TypeError("route must contain between 1 and 32 waypoints");
    }
    for (const waypoint of request.route) {
      assertFiniteVec3(waypoint, "route waypoint");
    }
    const arrivalRadius = boundedNumber(request.arrivalRadius, "arrivalRadius", 0.5, 4, 1.5);
    const maxDurationMs = boundedInteger(
      request.maxDurationMs,
      "maxDurationMs",
      1000,
      120_000,
      DEFAULT_DRIVE_MAX_DURATION_MS
    );
    const maxActions = boundedInteger(request.maxActions, "maxActions", 1, 200, 120);
    before = deps.body.captureSnapshot();
    const initial = vehicleFields(before);
    if (!initial.view.known) {
      return finish("unknown", "vehicle_state_unknown", "the vehicle state is not readable", {
        riding: null, vehicleEntityId: null, startPosition: initial.position, position: null,
        waypointIndex: 0, waypointsReached: 0, distanceTravelled: null,
      }, before);
    }
    if (!initial.view.riding || initial.view.vehicle === null) {
      return finish("blocked", "not_mounted", "drive requires the body to be riding the caller's vehicle", {
        riding: false, vehicleEntityId: null, startPosition: initial.position, position: initial.position,
        waypointIndex: 0, waypointsReached: 0, distanceTravelled: 0,
      }, before);
    }
    const steerVehicle = deps.body.actions.steerVehicle?.bind(deps.body.actions);
    // While mounted, Mineflayer tracks the vehicle separately from the rider.
    const start = steerVehicle === undefined ? initial.position : initial.view.vehicle.position;
    if (start === null) {
      return finish("blocked", "position_unreadable", "the body position is not readable", {
        riding: true, vehicleEntityId: initial.view.vehicle.entityId, startPosition: null, position: null,
        waypointIndex: 0, waypointsReached: 0, distanceTravelled: null,
      }, before);
    }
    const vehicleEntityId = initial.view.vehicle.entityId;
    const deadline = context.now() + maxDurationMs;
    let waypointIndex = 0;
    let travelled = 0;
    let lastPosition = start;
    let last = before;
    let stillChunks = 0;
    let steeringStop: string | null = null;

    function finishDrive(status: MinecraftCapabilityStatus, reason: string | null, summary: string, riding: boolean | null) {
      return finish(status, reason, summary, {
        riding, vehicleEntityId, startPosition: start, position: lastPosition,
        waypointIndex, waypointsReached: waypointIndex, distanceTravelled: travelled,
      }, last);
    }

    while (true) {
      if (request.signal?.aborted) {
        return finishDrive("cancelled", "aborted", "drive was cancelled", null);
      }
      if (!capabilityScopeCurrent(context)) {
        return finishDrive("unknown", "scope_changed", "the environment changed during drive", null);
      }
      last = deps.body.captureSnapshot();
      const current = vehicleFields(last);
      if (!current.view.known) {
        return finishDrive("unknown", "vehicle_state_unknown", "the vehicle state became unreadable during drive", null);
      }
      if (!current.view.riding || current.view.vehicle === null || steeringStop === "vehicle_lost") {
        return finishDrive("blocked", "vehicle_lost", "the original vehicle became unavailable during drive", current.view.riding);
      }
      if (current.view.vehicle.entityId !== vehicleEntityId || steeringStop === "vehicle_changed") {
        return finishDrive("blocked", "vehicle_changed", "the body changed vehicles during drive", true);
      }

      const position = steerVehicle === undefined ? current.position : current.view.vehicle.position;
      if (position !== null) {
        const moved = distance(lastPosition, position);
        travelled += moved;
        stillChunks = actions.length > 0 && moved < 0.02 ? stillChunks + 1 : 0;
        lastPosition = position;
        while (waypointIndex < request.route.length && horizontalDistance(position, request.route[waypointIndex]) <= arrivalRadius) {
          waypointIndex += 1;
        }
      }
      if (waypointIndex >= request.route.length &&
        (steeringStop === null || steeringStop === "time_limit" || steeringStop === "vehicle_corrected")) {
        return finishDrive("completed", null, "drive reached every caller-supplied waypoint; the body remains mounted", true);
      }
      if (steeringStop !== null) {
        const status = steeringStop === "movement_unknown" || steeringStop === "scope_changed" ? "unknown"
          : steeringStop === "time_limit" || waypointIndex > 0 || travelled > 0 ? "partial" : "blocked";
        return finishDrive(status,
          steeringStop, `drive stopped during steering (${steeringStop})`, true);
      }
      const remainingMs = deadline - context.now();
      const budget = actions.length >= maxActions ? "action_budget" : remainingMs < 50 ? "time_limit" : null;
      if (budget !== null) {
        return finishDrive("partial", budget, `drive ended with ${request.route.length - waypointIndex} waypoints remaining`, true);
      }
      if (stillChunks >= 8) {
        return finishDrive("blocked", "no_progress", "the vehicle did not move over the last action window", true);
      }
      if (position === null) {
        await sleep(Math.min(DRIVE_BLOCK_MS, remainingMs), request.signal);
        continue;
      }
      const waypoint = request.route[waypointIndex];
      const blockedBeforeSteering = dispatchBlocker(context, request.signal, deadline, actions.length > 0);
      if (blockedBeforeSteering !== null) {
        return finishDrive(blockedBeforeSteering.status, blockedBeforeSteering.stopReason, "drive stopped before steering", null);
      }
      const targetYaw = yawToward(position, waypoint);
      const signal = request.signal === undefined ? {} : { signal: request.signal };
      if (steerVehicle !== undefined) {
        // Shorten the window near a waypoint so a boat cannot skip a small arrival radius.
        const approachMs = Math.max(50, Math.floor(horizontalDistance(position, waypoint) / 0.4) * 50);
        const durationMs = Math.min(DRIVE_BLOCK_MS, approachMs, remainingMs);
        const receipt = await steerVehicle({ targetYaw, forward: true, durationMs, timeoutMs: remainingMs, ...signal });
        actions.push(actionRef(receipt));
        if (receipt.status === "cancelled" || receipt.stopReason === "aborted") {
          return finishDrive("cancelled", receipt.stopReason ?? "aborted", "drive was cancelled while steering", null);
        }
        // A bounded dispatch can return before the server reports a changed pose.
        // Only the next B04 vehicle sample can advance the route.
        if (receipt.stopReason === "not_mounted") steeringStop = "vehicle_lost";
        else if (receipt.stopReason === "timeout") steeringStop = "time_limit";
        else if (receipt.stopReason === "environment_changed") steeringStop = "scope_changed";
        else if (receipt.status === "unknown") steeringStop = "movement_unknown";
        else if (receipt.stopReason !== null) steeringStop = receipt.stopReason;
        else if (receipt.sdkOutcome !== "returned") steeringStop = "movement_unknown";
        continue;
      }

      const look = await deps.body.actions.look({ yaw: targetYaw, pitch: 0, timeoutMs: remainingMs, ...signal });
      actions.push(actionRef(look));
      if (look.status === "cancelled") {
        return finishDrive("cancelled", look.stopReason ?? "aborted", "drive was cancelled", null);
      }
      if (actionIsUnknown(look)) {
        return finishDrive("unknown", "look_unknown", "the steering look outcome is unknown", null);
      }
      if (actions.length >= maxActions) continue;
      const blockedBeforePress = dispatchBlocker(context, request.signal, deadline, true);
      if (blockedBeforePress !== null) {
        return finishDrive(blockedBeforePress.status, blockedBeforePress.stopReason, "drive stopped before movement", true);
      }
      const pressRemaining = deadline - context.now();
      if (pressRemaining < 50) continue;
      const wantRise = waypoint.y > position.y + 0.5;
      const press = await deps.body.actions.pressKeys({
        keys: { forward: true, ...(wantRise ? { jump: true } : {}) },
        durationMs: Math.min(DRIVE_BLOCK_MS, pressRemaining),
        timeoutMs: pressRemaining,
        ...signal,
      });
      actions.push(actionRef(press));
      if (press.status === "cancelled") {
        return finishDrive("cancelled", press.stopReason ?? "aborted", "drive was cancelled while moving", null);
      }
      if (actionIsUnknown(press)) {
        return finishDrive("unknown", "movement_unknown", "the vehicle movement result is unknown", null);
      }
    }
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      {
        riding: null, vehicleEntityId: null, startPosition: before === null ? null : feetOf(before),
        position: null, waypointIndex: 0, waypointsReached: 0, distanceTravelled: null,
      },
      before
    );
  }
}
