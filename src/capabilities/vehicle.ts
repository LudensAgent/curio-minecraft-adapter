/**
 * B10 vehicle capabilities: explicit mount and caller-supplied route or
 * bearing driving.
 *
 * Mount and vehicle identity are measured from the B04 snapshot (`self.vehicle`
 * plus the entity sample). Driving uses bounded B05 steering calls toward a
 * caller-supplied route or a single caller-supplied bearing endpoint. The
 * capability never places or crafts a boat, selects a route or direction, or
 * dismounts on its own; dismount remains an explicit B05 action. When a drive
 * stops at a shoreline or completes a bearing drive, observed nearby dry-shore
 * cells are reported as facts so the Agent can decide the next step.
 */

import type { MinecraftBlockPosition, MinecraftObservationSnapshot } from "../perception/snapshot.ts";
import type { MinecraftBlockReadFact } from "../perception/blocks.ts";
import { COMPASS_BEARINGS } from "../navigation/coordinates.ts";
import type { MinecraftCompassDirection } from "../navigation/types.ts";
import type {
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftDismountVehicleRequest,
  MinecraftDismountVehicleResult,
  MinecraftDriveVehicleRequest,
  MinecraftDriveVehicleResult,
  MinecraftMountVehicleRequest,
  MinecraftPlaceVehicleRequest,
  MinecraftPlaceVehicleResult,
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
import { pickup } from "./interaction.ts";
import {
  entityById,
  entityMatchesName,
  entityViews,
  feetOf,
  inventoryCounts,
  isLavaBlock,
  isPassableBlock,
  isSupportBlock,
  isWaterBlock,
  onGroundOf,
  usableInventoryCapacityFor,
  vehicleOf,
  type MinecraftVehicleView,
} from "./observe.ts";

const MOUNT_POLL_MS = 200;
const DRIVE_BLOCK_MS = 250;
const MAX_CONSECUTIVE_CORRECTIONS = 4;
const BOAT_ITEM_PATTERN = /^(?:[a-z_]+_)?(?:chest_)?(?:boat|raft)$/;

/**
 * Maps a Minecraft Java 1.20.1 boat/raft item variant (e.g. `birch_boat`,
 * `bamboo_raft`, `oak_chest_boat`) to the spawned entity name (`boat` or
 * `chest_boat`). Returns null for non-boat names.
 */
function canonicalBoatEntityName(rawName: string): "boat" | "chest_boat" | null {
  const bare = rawName.trim().toLowerCase().replace(/^minecraft:/, "");
  if (!BOAT_ITEM_PATTERN.test(bare)) return null;
  return bare.includes("chest_") ? "chest_boat" : "boat";
}

function resolveMountExpectedName(
  entity: ReturnType<typeof entityById>,
  expectedName: string | undefined
): { readonly matched: boolean; readonly interactExpectedName?: string } {
  if (expectedName === undefined) return { matched: true };
  if (entity === null) return { matched: false };
  if (entityMatchesName(entity, expectedName)) {
    return { matched: true, interactExpectedName: expectedName };
  }
  const canonicalExpected = canonicalBoatEntityName(expectedName);
  const actualName = entity.name?.trim().toLowerCase().replace(/^minecraft:/, "") ?? null;
  if (canonicalExpected !== null && actualName === canonicalExpected && entity.name !== null) {
    return { matched: true, interactExpectedName: entity.name };
  }
  return { matched: false };
}
const DEFAULT_RECOVER_TIMEOUT_MS = 8_000;
const RECOVER_HIT_INTERVAL_MS = 120;
const RECOVER_POLL_MS = 150;
const MAX_RECOVER_HITS = 16;
const RECOVER_HIT_REACH = 3.0;
const RECOVER_DROP_RADIUS = 6.0;
/** Wall-time budget used when the caller supplies none. */
export const DEFAULT_DRIVE_MAX_DURATION_MS = 30_000;

const DRIVE_DIRECTIONS: readonly string[] = Object.keys(COMPASS_BEARINGS);

const DRIVE_DRY_SHORE_STOP_REASONS: ReadonlySet<string> = new Set([
  "vehicle_obstructed",
  "vehicle_unsupported_surface",
  "vehicle_terrain_unknown",
]);

const DRIVE_DRY_SHORE_RADIUS = 4;
const DRIVE_DRY_SHORE_MAX_RESULTS = 6;
/** `body.readBlocks` accepts at most 32 positions per call. */
const BLOCK_READ_CHUNK = 32;

function isDriveDirection(value: unknown): value is MinecraftCompassDirection {
  return (
    typeof value === "string" &&
    Object.prototype.hasOwnProperty.call(COMPASS_BEARINGS, value)
  );
}

/**
 * One frozen endpoint from the measured start and the caller-supplied
 * direction/distance, yawed along the shared compass convention. Bearing mode
 * never chooses a heading; it only measures where that heading lands.
 */
function bearingEndpoint(
  start: MinecraftCapabilityVec3,
  direction: MinecraftCompassDirection,
  distanceValue: number
): MinecraftCapabilityVec3 {
  const unit = COMPASS_BEARINGS[direction];
  return Object.freeze({
    x: start.x + unit.x * distanceValue,
    y: start.y,
    z: start.z + unit.z * distanceValue,
  });
}

/**
 * Fact-only read-only scan around a stop position for observed dry solid
 * support cells with passable feet and headroom. Never chooses or dispatches
 * movement; it only reports observed coordinates from `body.readBlocks`. A
 * failed read yields no hint and never changes the drive result.
 */
function nearbyDryShoreHint(
  body: MinecraftCapabilityDependencies["body"],
  center: MinecraftCapabilityVec3,
  radius = DRIVE_DRY_SHORE_RADIUS,
  maxResults = DRIVE_DRY_SHORE_MAX_RESULTS
): string {
  const bx = Math.floor(center.x);
  const by = Math.floor(center.y + 0.15);
  const bz = Math.floor(center.z);
  const positions: MinecraftBlockPosition[] = [];
  const seen = new Set<string>();
  for (let dy = -2; dy <= 5; dy += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        const key = `${bx + dx},${by + dy},${bz + dz}`;
        if (seen.has(key)) continue;
        seen.add(key);
        positions.push({ x: bx + dx, y: by + dy, z: bz + dz });
      }
    }
  }
  const factByKey = new Map<string, MinecraftBlockReadFact>();
  try {
    for (let offset = 0; offset < positions.length; offset += BLOCK_READ_CHUNK) {
      const chunk = positions.slice(offset, offset + BLOCK_READ_CHUNK);
      for (const fact of body.readBlocks(chunk).facts) {
        factByKey.set(
          `${fact.position.x},${fact.position.y},${fact.position.z}`,
          fact
        );
      }
    }
  } catch {
    return "";
  }
  const factAt = (x: number, y: number, z: number): MinecraftBlockReadFact | undefined =>
    factByKey.get(`${x},${y},${z}`);
  const matches: Array<{ x: number; y: number; z: number; dist: number }> = [];
  for (let dy = -1; dy <= 4; dy += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        if (dx === 0 && dy === 0 && dz === 0) continue;
        const x = bx + dx;
        const y = by + dy;
        const z = bz + dz;
        const feet = factAt(x, y, z);
        const head = factAt(x, y + 1, z);
        if (feet === undefined || head === undefined) continue;
        if (feet.status !== "observed" || head.status !== "observed") continue;
        const support = factAt(x, y - 1, z);
        if (
          support !== undefined &&
          support.status === "observed" &&
          isSupportBlock(support) &&
          !isWaterBlock(feet) &&
          !isLavaBlock(feet) &&
          !isLavaBlock(head) &&
          isPassableBlock(feet) &&
          isPassableBlock(head)
        ) {
          matches.push({ x, y, z, dist: Math.hypot(dx, dy, dz) });
        }
      }
    }
  }
  if (matches.length === 0) return "";
  matches.sort((a, b) => a.dist - b.dist || b.y - a.y);
  const sample = matches
    .slice(0, maxResults)
    .map((match) => `(${match.x},${match.y},${match.z})`)
    .join(", ");
  return `; observed nearby dry_shore cells: ${sample}`;
}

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
    const nameResolution = resolveMountExpectedName(entity, request.expectedName);
    if (!nameResolution.matched) {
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
        ...(nameResolution.interactExpectedName === undefined
          ? {}
          : { expectedName: nameResolution.interactExpectedName }),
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
  let waypointsTotal = 0;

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
      waypointsTotal,
      distanceTravelled: fields.distanceTravelled,
    });
  }

  try {
    const route = request.route;
    const direction = request.direction;
    const distanceValue = request.distance;
    const hasRoute = route !== undefined;
    const hasDirection = direction !== undefined;
    const hasDistance = distanceValue !== undefined;
    if (hasRoute && (hasDirection || hasDistance)) {
      throw new TypeError("route and direction + distance are mutually exclusive; provide exactly one");
    }
    let bearing: { direction: MinecraftCompassDirection; distance: number } | null = null;
    if (route !== undefined) {
      if (!Array.isArray(route) || route.length < 1 || route.length > 32) {
        throw new TypeError("route must contain between 1 and 32 waypoints");
      }
      for (const waypoint of route) {
        assertFiniteVec3(waypoint, "route waypoint");
      }
      waypointsTotal = route.length;
    } else {
      if (direction === undefined) {
        throw new TypeError(
          distanceValue !== undefined
            ? "direction is required with distance"
            : "provide either route or direction + distance"
        );
      }
      if (distanceValue === undefined) {
        throw new TypeError("distance is required with direction");
      }
      if (!isDriveDirection(direction)) {
        throw new TypeError(
          `direction must be one of ${DRIVE_DIRECTIONS.join(", ")}`
        );
      }
      if (
        typeof distanceValue !== "number" ||
        !Number.isFinite(distanceValue) ||
        distanceValue < 1 ||
        distanceValue > 256
      ) {
        throw new TypeError("distance must be a finite number between 1 and 256 blocks");
      }
      bearing = { direction, distance: distanceValue };
      waypointsTotal = 1;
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
    // Resolve the effective waypoint list now that the start position is measured.
    const waypoints: readonly MinecraftCapabilityVec3[] =
      bearing === null
        ? (route as readonly MinecraftCapabilityVec3[])
        : [bearingEndpoint(start, bearing.direction, bearing.distance)];
    const deadline = context.now() + maxDurationMs;
    let waypointIndex = 0;
    let travelled = 0;
    let lastPosition = start;
    let last = before;
    let stillChunks = 0;
    let consecutiveCorrections = 0;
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
        if (moved >= 0.02) consecutiveCorrections = 0;
        lastPosition = position;
        while (waypointIndex < waypoints.length && horizontalDistance(position, waypoints[waypointIndex]) <= arrivalRadius) {
          waypointIndex += 1;
        }
      }
      if (waypointIndex >= waypoints.length &&
        (steeringStop === null || steeringStop === "time_limit" || steeringStop === "vehicle_corrected")) {
        const completionSummary =
          bearing === null
            ? "drive reached every caller-supplied waypoint; the body remains mounted"
            : `drive reached the caller-supplied ${bearing.direction} bearing endpoint${nearbyDryShoreHint(deps.body, lastPosition)}; the body remains mounted`;
        return finishDrive("completed", null, completionSummary, true);
      }
      if (steeringStop !== null) {
        const status = steeringStop === "movement_unknown" || steeringStop === "scope_changed" ? "unknown"
          : steeringStop === "time_limit" || waypointIndex > 0 || travelled > 0 ? "partial" : "blocked";
        const stopSummary =
          DRIVE_DRY_SHORE_STOP_REASONS.has(steeringStop)
            ? `drive stopped during steering (${steeringStop})${nearbyDryShoreHint(deps.body, lastPosition)}`
            : `drive stopped during steering (${steeringStop})`;
        return finishDrive(status, steeringStop, stopSummary, true);
      }
      const remainingMs = deadline - context.now();
      const budget = actions.length >= maxActions ? "action_budget" : remainingMs < 50 ? "time_limit" : null;
      if (budget !== null) {
        return finishDrive("partial", budget, `drive ended with ${waypoints.length - waypointIndex} waypoints remaining`, true);
      }
      if (stillChunks >= 8) {
        return finishDrive("blocked", "no_progress", "the vehicle did not move over the last action window", true);
      }
      if (position === null) {
        await sleep(Math.min(DRIVE_BLOCK_MS, remainingMs), request.signal);
        continue;
      }
      const waypoint = waypoints[waypointIndex];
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
        else if (receipt.stopReason === "vehicle_corrected") {
          consecutiveCorrections += 1;
          if (consecutiveCorrections >= MAX_CONSECUTIVE_CORRECTIONS) {
            steeringStop = "vehicle_corrected";
          }
        } else if (receipt.stopReason !== null) {
          consecutiveCorrections = 0;
          steeringStop = receipt.stopReason;
        } else if (receipt.sdkOutcome !== "returned") steeringStop = "movement_unknown";
        else consecutiveCorrections = 0;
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

function readBoatCounts(snapshot: MinecraftObservationSnapshot | null): Map<string, number> | null {
  if (snapshot === null) return null;
  const counts = inventoryCounts(snapshot);
  if (counts === null) return null;
  const boats = new Map<string, number>();
  for (const [name, count] of counts) {
    if (BOAT_ITEM_PATTERN.test(name)) boats.set(name, count);
  }
  return boats;
}

function findRecoveredBoatItem(
  before: Map<string, number> | null,
  after: Map<string, number> | null
): string | null {
  if (before === null || after === null) return null;
  for (const [name, count] of after) {
    if (count > (before.get(name) ?? 0)) return name;
  }
  return null;
}

function isBoatDropCandidate(
  entity: ReturnType<typeof entityViews>[number],
  center: MinecraftCapabilityVec3 | null
): boolean {
  if (entity.type !== "item" && entity.name !== "item") return false;
  if (entity.position === null) return false;
  const dist = center === null ? entity.distance : distance(center, entity.position);
  if (dist === null || dist > RECOVER_DROP_RADIUS) return false;
  if (entity.item !== null) return BOAT_ITEM_PATTERN.test(entity.item.name);
  return dist <= 4.0;
}

export async function placeVehicle(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftPlaceVehicleRequest
): Promise<MinecraftPlaceVehicleResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];
  let item = "";

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    spawnedEntityId: number | null,
    after: MinecraftObservationSnapshot | null
  ): MinecraftPlaceVehicleResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
      }),
      item,
      spawnedEntityId,
      position: after === null ? null : feetOf(after),
    });
  }

  try {
    if (typeof request.item !== "string" || request.item.trim().length === 0) {
      throw new TypeError("item must be a non-empty boat or raft item name");
    }
    item = request.item.trim();
    if (!BOAT_ITEM_PATTERN.test(item)) {
      throw new TypeError(
        `item "${item}" is not a boat or raft item (for example oak_boat, birch_boat, bamboo_raft)`
      );
    }
    const rawTarget = request.target;
    if (
      typeof rawTarget !== "object" ||
      rawTarget === null ||
      !Number.isInteger(rawTarget.x) ||
      !Number.isInteger(rawTarget.y) ||
      !Number.isInteger(rawTarget.z)
    ) {
      throw new TypeError("target must have integer x, y, and z coordinates");
    }
    const inventorySlot =
      request.inventorySlot === undefined
        ? undefined
        : boundedInteger(request.inventorySlot, "inventorySlot", 0, 45, 0);
    const timeoutMs =
      request.timeoutMs === undefined
        ? undefined
        : boundedInteger(request.timeoutMs, "timeoutMs", 1, 10_000, 5_000);
    const expectedBlock =
      rawTarget.expectedBlock === undefined
        ? undefined
        : typeof rawTarget.expectedBlock === "string" && rawTarget.expectedBlock.trim().length > 0
          ? rawTarget.expectedBlock.trim()
          : (() => {
              throw new TypeError("target.expectedBlock must be a non-empty string");
            })();

    before = deps.body.captureSnapshot();
    const blocked = dispatchBlocker(context, request.signal, undefined, false);
    if (blocked !== null) {
      return finish(blocked.status, blocked.stopReason, "vehicle placement stopped before dispatch", null, before);
    }
    const receipt = await deps.body.actions.useItem({
      item,
      ...(inventorySlot === undefined ? {} : { inventorySlot }),
      target: {
        kind: "block",
        position: { x: rawTarget.x, y: rawTarget.y, z: rawTarget.z },
        ...(expectedBlock === undefined ? {} : { expectedBlock }),
      },
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(receipt));
    const after = deps.body.captureSnapshot();
    if (receipt.status === "cancelled") {
      return finish("cancelled", receipt.stopReason ?? "aborted", "vehicle placement was cancelled", null, after);
    }
    if (actionIsUnknown(receipt)) {
      return finish("unknown", receipt.stopReason ?? "place_unknown", receipt.summary, null, after);
    }
    if (receipt.status !== "completed") {
      return finish("blocked", receipt.stopReason ?? `place_${receipt.status}`, receipt.summary, null, after);
    }
    const spawned = receipt.observedEffects.find(
      (entry) => entry.kind === "entity.spawned"
    )?.observed;
    const spawnedRecord =
      typeof spawned === "object" && spawned !== null && !Array.isArray(spawned)
        ? (spawned as Record<string, unknown>)
        : null;
    const spawnedEntityId =
      spawnedRecord !== null &&
      typeof spawnedRecord.id === "number" &&
      Number.isInteger(spawnedRecord.id)
        ? spawnedRecord.id
        : null;
    const spawnedEntityName =
      spawnedRecord !== null && typeof spawnedRecord.name === "string" && spawnedRecord.name.length > 0
        ? spawnedRecord.name
        : spawnedEntityId === null
          ? null
          : (entityById(after, spawnedEntityId)?.name ?? canonicalBoatEntityName(item));
    const entitySuffix =
      spawnedEntityName === null ? "" : ` (${spawnedEntityName})`;
    const summary =
      spawnedEntityId === null
        ? receipt.summary
        : `placed ${item} at (${rawTarget.x},${rawTarget.y},${rawTarget.z}) as entity ${spawnedEntityId}${entitySuffix}`;
    return finish("completed", null, summary, spawnedEntityId, after);
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      null,
      before
    );
  }
}

const ENTITY_GONE_REASONS: ReadonlySet<string> = new Set([
  "target_not_observed",
  "entity_not_observed",
  "entity_gone",
  "not_found",
]);

export async function dismountVehicle(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftDismountVehicleRequest = {}
): Promise<MinecraftDismountVehicleResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: ReturnType<typeof actionRef>[] = [];

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      readonly dismounted: boolean | null;
      readonly recovered: boolean;
      readonly vehicleEntityId: string | null;
      readonly recoveredItem: string | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftDismountVehicleResult {
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
      }),
      dismounted: fields.dismounted,
      recovered: fields.recovered,
      vehicleEntityId: fields.vehicleEntityId,
      recoveredItem: fields.recoveredItem,
      position: after === null ? null : feetOf(after),
    });
  }

  try {
    if (request.recover !== undefined && typeof request.recover !== "boolean") {
      throw new TypeError("recover must be a boolean");
    }
    const recover = request.recover === true;
    const timeoutMs =
      request.timeoutMs === undefined
        ? undefined
        : boundedInteger(request.timeoutMs, "timeoutMs", 1, 5_000, 3_000);
    const recoverTimeoutMs = boundedInteger(
      request.recoverTimeoutMs,
      "recoverTimeoutMs",
      1_000,
      15_000,
      DEFAULT_RECOVER_TIMEOUT_MS
    );

    before = deps.body.captureSnapshot();
    const prior = vehicleFields(before);
    const priorVehicle = prior.view.vehicle;
    const priorEntityId = priorVehicle?.entityId ?? null;
    const beforeBoats = recover ? readBoatCounts(before) : null;

    const blocked = dispatchBlocker(context, request.signal, undefined, false);
    if (blocked !== null) {
      return finish(
        blocked.status,
        blocked.stopReason,
        "dismount stopped before dispatch",
        { dismounted: false, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
        before
      );
    }

    const receipt = await deps.body.actions.dismount({
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(receipt));
    let last = deps.body.captureSnapshot();
    if (receipt.status === "cancelled") {
      return finish(
        "cancelled",
        receipt.stopReason ?? "aborted",
        "dismount was cancelled",
        { dismounted: null, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
        last
      );
    }
    if (actionIsUnknown(receipt)) {
      return finish(
        "unknown",
        receipt.stopReason ?? "dismount_unknown",
        receipt.summary,
        { dismounted: null, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
        last
      );
    }
    if (receipt.status !== "completed") {
      return finish(
        "blocked",
        receipt.stopReason ?? `dismount_${receipt.status}`,
        receipt.summary,
        { dismounted: false, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
        last
      );
    }

    if (!recover) {
      return finish(
        "completed",
        null,
        receipt.summary,
        { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
        last
      );
    }

    const priorEntityNum =
      priorEntityId !== null && /^\d+$/.test(priorEntityId) ? Number(priorEntityId) : null;
    if (
      priorVehicle === null ||
      priorEntityNum === null ||
      !BOAT_ITEM_PATTERN.test(priorVehicle.name ?? "")
    ) {
      return finish(
        "partial",
        "vehicle_not_recoverable",
        `dismounted from ${priorVehicle?.name ?? "vehicle"}, which is not a breakable boat or raft`,
        { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
        last
      );
    }

    const deadline = context.now() + recoverTimeoutMs;
    let lastBoatPosition: MinecraftCapabilityVec3 | null = priorVehicle.position;
    let boatStillPresent = true;
    const signal = request.signal === undefined ? {} : { signal: request.signal };

    for (let hit = 0; hit < MAX_RECOVER_HITS; hit += 1) {
      if (request.signal?.aborted) {
        return finish(
          "cancelled",
          "aborted",
          "dismounted; boat recovery was cancelled",
          { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
          last
        );
      }
      if (!capabilityScopeCurrent(context)) {
        return finish(
          "unknown",
          "scope_changed",
          "dismounted; environment changed during boat recovery",
          { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
          last
        );
      }
      last = deps.body.captureSnapshot();
      const recoveredNow = findRecoveredBoatItem(beforeBoats, readBoatCounts(last));
      if (recoveredNow !== null) {
        return finish(
          "completed",
          null,
          `dismounted and recovered ${recoveredNow} into inventory`,
          { dismounted: true, recovered: true, vehicleEntityId: priorEntityId, recoveredItem: recoveredNow },
          last
        );
      }
      const boatEntity = entityById(last, priorEntityNum);
      if (boatEntity === null) {
        boatStillPresent = false;
        break;
      }
      if (boatEntity.position !== null) lastBoatPosition = boatEntity.position;
      const feet = feetOf(last);
      if (feet !== null && boatEntity.position !== null) {
        const reach = distance(feet, boatEntity.position);
        if (reach > RECOVER_HIT_REACH) {
          return finish(
            "partial",
            "vehicle_out_of_reach",
            `dismounted, but boat ${priorEntityId} is ${reach.toFixed(2)}m away at (${boatEntity.position.x.toFixed(1)},${boatEntity.position.y.toFixed(1)},${boatEntity.position.z.toFixed(1)}), beyond ${RECOVER_HIT_REACH}m hit reach`,
            { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
            last
          );
        }
      }
      const remainingMs = deadline - context.now();
      if (remainingMs < 50) {
        return finish(
          "partial",
          "time_limit",
          `dismounted, but boat ${priorEntityId} recovery timed out before the boat broke`,
          { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
          last
        );
      }
      const hitReceipt = await deps.body.actions.hitEntity({
        entityId: priorEntityNum,
        ...(priorVehicle.name === null ? {} : { expectedName: priorVehicle.name }),
        timeoutMs: Math.min(1_500, remainingMs),
        ...signal,
      });
      actions.push(actionRef(hitReceipt));
      if (hitReceipt.status === "cancelled") {
        return finish(
          "cancelled",
          hitReceipt.stopReason ?? "aborted",
          "dismounted; boat recovery was cancelled during strike",
          { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
          last
        );
      }
      if (hitReceipt.status === "unknown" && hitReceipt.sdkOutcome === "returned") {
        // Mineflayer cannot observe non-lethal damage on a boat entity: the
        // attack packet returned while the boat remained tracked, so continue
        // striking within the bounded cadence until the boat breaks.
      } else if (actionIsUnknown(hitReceipt)) {
        return finish(
          "unknown",
          hitReceipt.stopReason ?? "unknown",
          `dismounted, but outcome of striking boat ${priorEntityId} was unknown: ${hitReceipt.summary}`,
          { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
          last
        );
      } else if (hitReceipt.status !== "completed") {
        if (hitReceipt.stopReason !== null && ENTITY_GONE_REASONS.has(hitReceipt.stopReason)) {
          boatStillPresent = false;
          break;
        }
        return finish(
          "partial",
          hitReceipt.stopReason ?? `recover_hit_${hitReceipt.status}`,
          `dismounted, but striking boat ${priorEntityId} stopped: ${hitReceipt.summary}`,
          { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
          last
        );
      }
      const afterHitRemaining = deadline - context.now();
      if (afterHitRemaining > 0) {
        await sleep(Math.min(RECOVER_HIT_INTERVAL_MS, afterHitRemaining), request.signal);
      }
    }

    if (boatStillPresent) {
      last = deps.body.captureSnapshot();
      const stillThere = entityById(last, priorEntityNum);
      if (stillThere !== null) {
        return finish(
          "partial",
          "recover_hits_exhausted",
          `dismounted, but boat ${priorEntityId} remained intact after ${MAX_RECOVER_HITS} strikes`,
          { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
          last
        );
      }
    }

    const finishRecovered = (
      item: string,
      snapshot: MinecraftObservationSnapshot
    ): MinecraftDismountVehicleResult =>
      finish(
        "completed",
        null,
        `dismounted and recovered ${item} into inventory`,
        { dismounted: true, recovered: true, vehicleEntityId: priorEntityId, recoveredItem: item },
        snapshot
      );

    // Boat broke: wait briefly for drop spawn / auto-pickup, or run bounded pickup if observed.
    let dropPosition: MinecraftCapabilityVec3 | null = null;
    while (context.now() < deadline) {
      if (request.signal?.aborted) {
        return finish(
          "cancelled",
          "aborted",
          "dismounted and broke boat; pickup was cancelled",
          { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
          last
        );
      }
      last = deps.body.captureSnapshot();
      const recoveredItem = findRecoveredBoatItem(beforeBoats, readBoatCounts(last));
      if (recoveredItem !== null) {
        return finishRecovered(recoveredItem, last);
      }
      const center = lastBoatPosition ?? feetOf(last);
      const drop = entityViews(last).find((entity) => isBoatDropCandidate(entity, center));
      if (drop !== undefined) {
        dropPosition = drop.position;
        const dropId = /^\d+$/.test(drop.entityId) ? Number(drop.entityId) : null;
        const remainingMs = deadline - context.now();
        if (dropId !== null && remainingMs >= 500) {
          const picked = await pickup(deps, {
            entityId: dropId,
            delegationId: `dismount-recover-${context.startedAt}-${dropId}`,
            budget: {
              maxDistance: RECOVER_DROP_RADIUS,
              maxWallTimeMs: Math.min(3_500, remainingMs),
            },
            confirmMs: Math.min(1_500, remainingMs),
            ...signal,
          });
          for (const ref of picked.actions) actions.push(ref);
          last = deps.body.captureSnapshot();
          const afterPickup = findRecoveredBoatItem(beforeBoats, readBoatCounts(last));
          if (afterPickup !== null) {
            return finishRecovered(afterPickup, last);
          }
          if (picked.status === "cancelled") {
            return finish(
              "cancelled",
              picked.stopReason ?? "aborted",
              "dismounted and broke boat; pickup was cancelled",
              { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
              last
            );
          }
          if (picked.status === "unknown") {
            return finish(
              "unknown",
              picked.stopReason ?? "unknown",
              "dismounted and broke boat; pickup outcome was unknown",
              { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
              last
            );
          }
          break;
        }
      }
      const waitMs = Math.min(RECOVER_POLL_MS, deadline - context.now());
      if (waitMs <= 0) break;
      await sleep(waitMs, request.signal);
    }

    last = deps.body.captureSnapshot();
    const finalRecovered = findRecoveredBoatItem(beforeBoats, readBoatCounts(last));
    if (finalRecovered !== null) {
      return finishRecovered(finalRecovered, last);
    }
    const capacity = usableInventoryCapacityFor(last, priorVehicle.name ?? "oak_boat");
    const stopReason = capacity?.emptyUsable === 0 ? "inventory_full" : "recovery_incomplete";
    const dropDetail =
      dropPosition === null
        ? ""
        : ` (drop observed near (${dropPosition.x.toFixed(1)},${dropPosition.y.toFixed(1)},${dropPosition.z.toFixed(1)}))`;
    return finish(
      "partial",
      stopReason,
      `dismounted and broke boat ${priorEntityId}, but no boat item increase was observed in inventory${dropDetail}`,
      { dismounted: true, recovered: false, vehicleEntityId: priorEntityId, recoveredItem: null },
      last
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { dismounted: null, recovered: false, vehicleEntityId: null, recoveredItem: null },
      before
    );
  }
}
