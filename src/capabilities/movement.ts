/**
 * B10 non-navigation movement: approach, descend and bounded water movement.
 *
 * Land approach delegates to the B09 Navigation Core; it never searches or
 * moves on its own. Descend and swim drive only the bounded B05 look/pressKeys
 * primitives and measure the result from fresh snapshots. None of them chooses
 * a destination, a drop route, a shore or a rescue.
 */

import type {
  MinecraftBlockPosition,
  MinecraftObservationSnapshot,
  MinecraftSnapshotOptions,
} from "../perception/snapshot.ts";
import type { MinecraftBlockReadFact } from "../perception/blocks.ts";
import { minecraftCollisionShapeProvider } from "../navigation/rules.ts";
import type { MinecraftTravelResult } from "../navigation/types.ts";
import type {
  MinecraftApproachRequest,
  MinecraftApproachResult,
  MinecraftCapabilityActionRef,
  MinecraftCapabilityStatus,
  MinecraftCapabilityVec3,
  MinecraftDescendRequest,
  MinecraftDescendResult,
  MinecraftRetreatRequest,
  MinecraftRetreatResult,
  MinecraftSwimRequest,
  MinecraftSwimResult,
} from "./types.ts";
import {
  actionIsUnknown,
  actionRef,
  mapNavigationStatus,
  assertFiniteVec3,
  boundedInteger,
  boundedNumber,
  capabilityResultBase,
  capabilityScopeCurrent,
  createCapabilityContext,
  dispatchBlocker,
  distance,
  finiteVec3,
  horizontalDistance,
  nonEmptyString,
  rewriteNavEditAuthorizationHint,
  sleep,
  yawToward,
  type MinecraftCapabilityContext,
} from "./common.ts";
import type { MinecraftCapabilityDependencies } from "./types.ts";
import {
  AIR_BLOCKS,
  booleanValue,
  entityById,
  entityMatchesName,
  feetOf,
  healthOf,
  isLavaBlock,
  isPassableBlock,
  isSupportBlock,
  isWaterBlock,
  numberValue,
  onGroundOf,
  oxygenOf,
  supportBlockOf,
  vehicleOf,
  visibleEntityById,
} from "./observe.ts";
import {
  evaluateRetreatHeading,
  formatRetreatBlockers,
  retreatYawDelta,
} from "./retreat-heading.ts";

const DEFAULT_APPROACH_RADIUS = 1;
const MAX_APPROACH_RADIUS = 8;
const ENTITY_REACH_SLACK = 1;
const APPROACH_ENTITY_MIN_CAPTURE_RADIUS = 16;
const APPROACH_ENTITY_MAX_CAPTURE_RADIUS = 64;
const APPROACH_ENTITY_MAX_ENTITIES = 128;

function approachEntitySnapshotOptions(
  request: MinecraftApproachRequest
): MinecraftSnapshotOptions | undefined {
  if (request?.target?.kind !== "entity") return undefined;
  const maxDistance = request.budget?.maxDistance;
  const radius =
    typeof maxDistance === "number" && Number.isFinite(maxDistance) && maxDistance > 0
      ? Math.min(
          APPROACH_ENTITY_MAX_CAPTURE_RADIUS,
          Math.max(APPROACH_ENTITY_MIN_CAPTURE_RADIUS, Math.ceil(maxDistance))
        )
      : APPROACH_ENTITY_MAX_CAPTURE_RADIUS;
  return { radius, maxEntities: APPROACH_ENTITY_MAX_ENTITIES };
}

/**
 * Approach with the current-view contract. It accepts only an entity target
 * and forces `requireCurrentView`, so a local_sensor or remembered target is
 * never promoted to visibility.
 */
export async function approachVisible(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftApproachRequest
): Promise<MinecraftApproachResult> {
  const context = createCapabilityContext(deps.body, deps);
  if (request?.target?.kind !== "entity") {
    return rejectedApproach(
      context,
      null,
      typeof request?.delegationId === "string" ? request.delegationId : "",
      "visible_entity_required",
      "approachVisible requires an entity target with current-view evidence"
    );
  }
  return approach(deps, {
    ...request,
    target: { ...request.target, requireCurrentView: true },
  });
}

function rejectedApproach(
  context: MinecraftCapabilityContext,
  beforeId: string | null,
  delegationId: string,
  stopReason: string,
  summary: string
): MinecraftApproachResult {
  return Object.freeze({
    ...capabilityResultBase(context, {
      status: "rejected",
      stopReason,
      summary,
      beforeCaptureId: beforeId,
      afterCaptureId: beforeId,
      actions: [],
    }),
    delegationId,
    navigationStatus: null,
    targetEvidence: null,
    target: null,
    targetEntityId: null,
    position: null,
    distanceToTarget: null,
    onGround: null,
  });
}


export async function approach(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftApproachRequest
): Promise<MinecraftApproachResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  let beforeId: string | null = null;
  let navigationCalled = false;
  try {
    const entitySnapshotOptions = approachEntitySnapshotOptions(request);
    before =
      entitySnapshotOptions === undefined
        ? deps.body.captureSnapshot()
        : deps.body.captureSnapshot(entitySnapshotOptions);
    beforeId = before.captureId;
    const delegationId = nonEmptyString(request.delegationId, "delegationId");
    const target = request.target;
    if (target === null || typeof target !== "object") {
      throw new TypeError("target is required");
    }
    let radius = DEFAULT_APPROACH_RADIUS;
    let metric: "horizontal" | "3d" = "3d";
    if (request.arrival?.kind === "near") {
      radius = request.arrival.radius;
      if (!Number.isFinite(radius) || radius <= 0 || radius > MAX_APPROACH_RADIUS) {
        throw new TypeError(`arrival.radius must be between 0 and ${MAX_APPROACH_RADIUS}`);
      }
      metric = request.arrival.metric ?? "3d";
      if (metric !== "horizontal" && metric !== "3d") {
        throw new TypeError("arrival.metric must be horizontal or 3d");
      }
    } else if (request.arrival !== undefined && request.arrival.kind !== "exact") {
      throw new TypeError("arrival must be exact or near");
    }
    if (target.kind === "cell" || target.kind === "feet") {
      assertFiniteVec3(target.position, "target.position");
    } else if (target.kind === "entity") {
      if (!Number.isInteger(target.entityId)) throw new TypeError("target.entityId must be an integer");
    } else {
      throw new TypeError("target.kind must be cell, feet or entity");
    }

    const navigation = deps.navigation;
    if (navigation === undefined) {
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "unavailable",
          stopReason: "navigation_unavailable",
          summary: "approach requires the B09 navigation coordinator; no second pathfinder is used",
          beforeCaptureId: beforeId,
          afterCaptureId: beforeId,
          actions: [],
        }),
        delegationId,
        navigationStatus: null,
        targetEvidence: null,
        target: null,
        targetEntityId: target.kind === "entity" ? target.entityId : null,
        position: null,
        distanceToTarget: null,
        onGround: null,
      });
    }

    if (request.signal?.aborted) {
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "cancelled",
          stopReason: "aborted",
          summary: "approach was not started: the request was already aborted",
          beforeCaptureId: beforeId,
          afterCaptureId: beforeId,
          actions: [],
        }),
        delegationId,
        navigationStatus: null,
        targetEvidence: null,
        target: null,
        targetEntityId: target.kind === "entity" ? target.entityId : null,
        position: feetOf(before),
        distanceToTarget: null,
        onGround: onGroundOf(before),
      });
    }

    const diagnostics: string[] = [];
    let evidence: "current_view" | "local_sensor" | "caller" = "caller";
    let frozenTarget: MinecraftCapabilityVec3;
    let targetEntityId: number | null = null;
    const expectedEntityName =
      target.kind === "entity" ? target.expectedName : undefined;

    if (target.kind === "entity") {
      targetEntityId = target.entityId;
      const entity = entityById(before, target.entityId);
      if (entity === null || entity.position === null) {
        return Object.freeze({
          ...capabilityResultBase(context, {
            status: "blocked",
            stopReason: "target_not_observed",
            summary: `entity ${target.entityId} is not observed in the current capture; a remembered target is not used`,
            beforeCaptureId: beforeId,
            afterCaptureId: beforeId,
            actions: [],
          }),
          delegationId,
          navigationStatus: null,
          targetEvidence: null,
          target: null,
          targetEntityId,
          position: feetOf(before),
          distanceToTarget: null,
          onGround: onGroundOf(before),
        });
      }
      if (!entityMatchesName(entity, expectedEntityName)) {
        return Object.freeze({
          ...capabilityResultBase(context, {
            status: "blocked",
            stopReason: "target_identity_mismatch",
            summary: `entity ${target.entityId} is ${entity.name ?? entity.type ?? "unknown"}, not ${target.expectedName}`,
            beforeCaptureId: beforeId,
            afterCaptureId: beforeId,
            actions: [],
          }),
          delegationId,
          navigationStatus: null,
          targetEvidence: null,
          target: entity.position,
          targetEntityId,
          position: feetOf(before),
          distanceToTarget: null,
          onGround: onGroundOf(before),
        });
      }
      const visible = visibleEntityById(before, target.entityId);
      if (target.requireCurrentView === true && visible === null) {
        return Object.freeze({
          ...capabilityResultBase(context, {
            status: "blocked",
            stopReason: "target_not_visible",
            summary: `entity ${target.entityId} has no current-view crosshair evidence`,
            beforeCaptureId: beforeId,
            afterCaptureId: beforeId,
            actions: [],
          }),
          delegationId,
          navigationStatus: null,
          targetEvidence: null,
          target: entity.position,
          targetEntityId,
          position: feetOf(before),
          distanceToTarget: null,
          onGround: onGroundOf(before),
        });
      }
      evidence = visible === null ? "local_sensor" : "current_view";
      frozenTarget = visible?.position ?? entity.position;
    } else {
      frozenTarget = finiteVec3(target.position) as MinecraftCapabilityVec3;
      evidence = "caller";
    }

    const navTarget =
      target.kind === "feet"
        ? { kind: "feet" as const, position: frozenTarget }
        : {
            kind: "cell" as const,
            position: {
              x: Math.floor(frozenTarget.x),
              y: Math.floor(frozenTarget.y),
              z: Math.floor(frozenTarget.z),
            },
          };

    let navigationResult: MinecraftTravelResult;
    navigationCalled = true;
    try {
      navigationResult = await navigation.travelTo({
        delegationId,
        target: navTarget,
        arrival:
          request.arrival?.kind === "exact"
            ? { kind: "exact" }
            : { kind: "near", radius, metric },
        ...(request.budget === undefined ? {} : { budget: request.budget }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      diagnostics.push(`navigation threw: ${detail}`);
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "unknown",
          stopReason: "navigation_error",
          summary: `approach could not obtain a navigation result: ${detail}`,
          beforeCaptureId: beforeId,
          afterCaptureId: null,
          actions: [],
          diagnostics,
        }),
        delegationId,
        navigationStatus: null,
        targetEvidence: evidence,
        target: frozenTarget,
        targetEntityId,
        position: null,
        distanceToTarget: null,
        onGround: null,
      });
    }

    let after: MinecraftObservationSnapshot | null = null;
    try {
      after =
        entitySnapshotOptions === undefined
          ? deps.body.captureSnapshot()
          : deps.body.captureSnapshot(entitySnapshotOptions);
    } catch {
      after = null;
    }
    const position = after === null ? null : feetOf(after);
    const onGround = after === null ? null : onGroundOf(after);
    let status = mapNavigationStatus(navigationResult.status);
    let stopReason = navigationResult.stopReason;
    let distanceToTarget: number | null = null;
    for (const line of navigationResult.diagnostics) {
      diagnostics.push(line);
    }
    const navPrefix = `travel_to ${navigationResult.status} (${navigationResult.stopReason}); `;
    const rawNavDetail =
      navigationResult.status === "ARRIVED"
        ? ""
        : navigationResult.summary.startsWith(navPrefix)
          ? navigationResult.summary.slice(navPrefix.length)
          : navigationResult.summary !== navigationResult.status
            ? navigationResult.summary
            : "";
    const navDetail = rewriteNavEditAuthorizationHint(
      rawNavDetail,
      "move.approach"
    );
    const arrivedNote = (() => {
      if (navigationResult.status !== "ARRIVED" || position === null) return "";
      const posLabel = `position=${position.x.toFixed(1)},${position.y.toFixed(1)},${position.z.toFixed(1)}`;
      const verticalOffset = frozenTarget.y - position.y;
      if (
        request.arrival?.kind !== "exact" &&
        metric === "horizontal" &&
        Math.abs(verticalOffset) > 1.5
      ) {
        const sign = verticalOffset >= 0 ? "+" : "";
        return ` (${posLabel}; note: horizontal metric satisfied while vertical offset to target.y=${frozenTarget.y} is ${sign}${verticalOffset.toFixed(1)} blocks — use arrival.metric="3d" or kind="exact" to require matching Y)`;
      }
      return ` (${posLabel})`;
    })();
    const waterNavNote =
      navigationResult.status !== "ARRIVED" &&
      booleanValue(after ?? before, "self.in_water") === true
        ? '; note: player is currently in water — land navigation does not swim; use move.swim (mode: "surface" | "dry_shore" | "water_point") to surface or swim'
        : "";
    let summary =
      navDetail.length > 0
        ? `approach ${navigationResult.status}: ${navigationResult.stopReason}; ${navDetail}${waterNavNote}`
        : `approach ${navigationResult.status}: ${navigationResult.stopReason}${arrivedNote}${waterNavNote}`;

    if (targetEntityId !== null && navigationResult.status === "ARRIVED") {
      const current = after === null ? null : entityById(after, targetEntityId);
      if (current === null || current.position === null) {
        status = "partial";
        stopReason = "target_not_observed_after";
        summary = "approach arrived at the frozen cell but the target entity is no longer observed";
      } else if (!entityMatchesName(current, expectedEntityName)) {
        status = "partial";
        stopReason = "target_identity_changed";
        summary = "approach arrived but the observed entity identity changed";
      } else if (position !== null) {
        distanceToTarget = distance(position, current.position);
        if (distanceToTarget > radius + ENTITY_REACH_SLACK) {
          status = "partial";
          stopReason = "target_out_of_reach";
          summary = `approach arrived at the frozen cell; the target is ${distanceToTarget.toFixed(2)} blocks away`;
        }
      }
    }

    if (after !== null && !capabilityScopeCurrent(context)) {
      status = position === null ? "unknown" : "partial";
      stopReason = "scope_changed";
      summary = "the environment changed during approach; the last observed position is reported";
    }

    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: beforeId,
        afterCaptureId: after?.captureId ?? null,
        actions: Object.freeze(
          navigationResult.actions.map((action) =>
            Object.freeze({
              actionId: action.actionId,
              actionType: action.actionType,
              status: action.status,
              stopReason: action.stopReason,
            })
          )
        ),
        diagnostics,
      }),
      delegationId,
      navigationStatus: navigationResult.status,
      targetEvidence: evidence,
      target: frozenTarget,
      targetEntityId,
      position,
      distanceToTarget,
      onGround,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const delegationId =
      typeof request.delegationId === "string" ? request.delegationId : "";
    if (navigationCalled) {
      return Object.freeze({
        ...capabilityResultBase(context, {
          status: "unknown",
          stopReason: "internal_error",
          summary: `approach failed after navigation returned: ${detail}`,
          beforeCaptureId: beforeId,
          afterCaptureId: null,
          actions: [],
          diagnostics: [detail],
        }),
        delegationId,
        navigationStatus: null,
        targetEvidence: null,
        target: null,
        targetEntityId: null,
        position: null,
        distanceToTarget: null,
        onGround: null,
      });
    }
    return rejectedApproach(
      context,
      beforeId,
      delegationId,
      "invalid_input",
      detail
    );
  }
}

/* ------------------------------------------------------------------- descend */

const MAX_DESCEND_DROP = 16;
const MAX_DESCEND_HORIZONTAL = 3;

const LANDING_HEIGHT_TOLERANCE = 0.05;

function dryStandingCell(fact: MinecraftBlockReadFact): boolean {
  return isPassableBlock(fact) && !isWaterBlock(fact) && !isLavaBlock(fact);
}

function standingSurfaceY(fact: MinecraftBlockReadFact, x: number, z: number): number | null {
  if (fact.block === null || !isSupportBlock(fact) || isWaterBlock(fact) || isLavaBlock(fact)) {
    return null;
  }
  const properties = {
    ...(fact.block.endsWith("_slab") ? { type: "bottom" } : {}),
    ...(fact.block.endsWith("_stairs") ? { half: "bottom", shape: "straight" } : {}),
    ...(fact.block.endsWith("_fence") ? { east: "false", north: "false", south: "false", west: "false", waterlogged: "false" } : {}),
    ...(fact.block.endsWith("_wall") ? { up: "true", east: "none", north: "none", south: "none", west: "none", waterlogged: "false" } : {}),
    ...Object.fromEntries(Object.entries(fact.properties ?? {}).map(([key, value]) => [key, String(value)])),
  };
  const resolution = minecraftCollisionShapeProvider.resolve(
    { name: fact.block, properties },
    fact.position,
    { cell: (x, y, z) => ({ kind: "unobserved", pos: { x, y, z } }) }
  );
  if (resolution.kind !== "shape") return null;
  const localX = x - fact.position.x;
  const localZ = z - fact.position.z;
  // Measure the observed box tops, including shapes that project into the feet cell.
  const support = resolution.shape.boxes.filter(({ minX, maxX, minZ, maxZ }) =>
    localX + 0.3 > minX && localX - 0.3 < maxX &&
    localZ + 0.3 > minZ && localZ - 0.3 < maxZ
  );
  return support.length === 0 ? null : fact.position.y + Math.max(...support.map(({ maxY }) => maxY));
}

function descendBlock(
  deps: MinecraftCapabilityDependencies,
  position: MinecraftBlockPosition
): MinecraftBlockReadFact {
  return deps.body.readBlocks([position]).facts[0];
}

export async function descend(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftDescendRequest
): Promise<MinecraftDescendResult> {
  const context = createCapabilityContext(deps.body, deps);
  let before: MinecraftObservationSnapshot | null = null;
  const actions: MinecraftCapabilityActionRef[] = [];
  const diagnostics: string[] = [];
  let confirmedSupport: string | null = null;
  const finish = (
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      startPosition: MinecraftCapabilityVec3 | null;
      position: MinecraftCapabilityVec3 | null;
      onGround: boolean | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftDescendResult =>
    Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      target: request.target,
      startPosition: fields.startPosition,
      position: fields.position,
      onGround: fields.onGround,
      supportBlock: confirmedSupport ?? (after === null ? null : supportBlockOf(after)),
      dropAchieved:
        fields.startPosition !== null && fields.position !== null
          ? fields.startPosition.y - fields.position.y
          : null,
      landingCell:
        fields.position === null
          ? null
          : {
              x: Math.floor(fields.position.x),
              y: Math.floor(fields.position.y),
              z: Math.floor(fields.position.z),
            },
    });

  try {
    let target = request.target;
    if (
      target === null ||
      typeof target !== "object" ||
      !Number.isInteger(target.x) ||
      !Number.isInteger(target.y) ||
      !Number.isInteger(target.z)
    ) {
      throw new TypeError("target must be an integer block position");
    }
    const maxDrop = boundedInteger(request.maxDrop, "maxDrop", 1, MAX_DESCEND_DROP, 4);
    const maxDurationMs = boundedInteger(
      request.maxDurationMs,
      "maxDurationMs",
      200,
      30_000,
      8_000
    );
    before = deps.body.captureSnapshot();
    const start = feetOf(before);
    if (start === null) {
      return finish("blocked", "position_unreadable", "descend needs a measured start position", {
        startPosition: null,
        position: null,
        onGround: onGroundOf(before),
      }, before);
    }
    const x = target.x + 0.5;
    const z = target.z + 0.5;
    let [support, feet, head] = deps.body.readBlocks([
      { ...target, y: target.y - 1 },
      target,
      { ...target, y: target.y + 1 },
    ]).facts;
    const floorTargetY = standingSurfaceY(feet, x, z);
    if (floorTargetY !== null && start.y - floorTargetY > LANDING_HEIGHT_TOLERANCE && dryStandingCell(head)) {
      const upper = descendBlock(deps, { ...target, y: target.y + 2 });
      if (dryStandingCell(upper)) {
        support = feet;
        feet = head;
        head = upper;
        target = { ...target, y: target.y + 1 };
      }
    }
    const surfaceY = standingSurfaceY(support, x, z);
    const targetCenter = { x, y: surfaceY ?? target.y, z };
    const drop = start.y - targetCenter.y;
    const horizontal = horizontalDistance(start, targetCenter);
    if (drop <= LANDING_HEIGHT_TOLERANCE) {
      return finish("rejected", "target_not_below", "descend target must be below the measured feet", {
        startPosition: start,
        position: start,
        onGround: onGroundOf(before),
      }, before);
    }
    if (drop > maxDrop) {
      return finish("rejected", "drop_exceeds_budget", `the requested drop ${drop.toFixed(2)} exceeds maxDrop ${maxDrop}`, {
        startPosition: start,
        position: start,
        onGround: onGroundOf(before),
      }, before);
    }
    if (horizontal > MAX_DESCEND_HORIZONTAL) {
      return finish(
        "blocked",
        "target_not_horizontally_reachable",
        `the landing cell is ${horizontal.toFixed(2)} blocks away; descend is a bounded step, not navigation`,
        { startPosition: start, position: start, onGround: onGroundOf(before) },
        before
      );
    }
    if (Math.floor(start.x) === target.x && Math.floor(start.z) === target.z) {
      return finish(
        "blocked",
        "target_requires_dig_or_climb",
        'the landing cell is directly below; descend does not dig or climb (for vertical digging beneath feet use block.excavate with mode="shaft_down" or block.mine; for climbables use move.climb_segment)',
        { startPosition: start, position: start, onGround: onGroundOf(before) },
        before
      );
    }
    if (target !== request.target) {
      diagnostics.push(`normalized landing floor (${target.x},${target.y - 1},${target.z}) to standing surface y=${surfaceY} (clearance checked from cell (${target.x},${target.y},${target.z}))`);
    }
    if (feet.status !== "observed" || head.status !== "observed" || support.status !== "observed") {
      diagnostics.push(
        `landing evidence: feet=${feet.status} head=${head.status} support=${support.status}`
      );
      return finish(
        "blocked",
        "landing_not_observed",
        "the landing cell, headroom or support is not currently loaded and observed",
        { startPosition: start, position: start, onGround: onGroundOf(before) },
        before
      );
    }
    if (isLavaBlock(feet) || isLavaBlock(head) || isLavaBlock(support)) {
      return finish(
        "blocked",
        "landing_in_lava",
        "the landing cell or its support is lava; no landing is attempted",
        { startPosition: start, position: start, onGround: onGroundOf(before) },
        before
      );
    }
    if (isWaterBlock(feet) || isWaterBlock(head) || isWaterBlock(support)) {
      return finish(
        "blocked",
        "landing_in_fluid",
        "the landing cell or its support is water; use swim for water movement",
        { startPosition: start, position: start, onGround: onGroundOf(before) },
        before
      );
    }
    if (!isPassableBlock(feet) || !isPassableBlock(head)) {
      return finish(
        "blocked",
        "landing_body_blocked",
        `the landing cell (${target.x},${target.y},${target.z})=${feet?.block ?? "unknown"} or headroom (${target.x},${target.y + 1},${target.z})=${head?.block ?? "unknown"} is occupied by a solid block`,
        { startPosition: start, position: start, onGround: onGroundOf(before) },
        before
      );
    }
    if (surfaceY === null) {
      return finish(
        "blocked",
        "landing_support_missing",
        "the landing cell has no observed solid support",
        { startPosition: start, position: start, onGround: onGroundOf(before) },
        before
      );
    }
    const entryHeadTopY = Math.ceil(start.y + 1.8) - 1;
    for (let y = target.y + 2; y <= entryHeadTopY; y += 1) {
      const entryCell = descendBlock(deps, { x: target.x, y, z: target.z });
      if (entryCell.status !== "observed") continue;
      if (isLavaBlock(entryCell)) {
        return finish(
          "blocked",
          "landing_in_lava",
          `the descent entry headroom (${target.x},${y},${target.z})=${entryCell.block ?? "unknown"} contains lava`,
          { startPosition: start, position: start, onGround: onGroundOf(before) },
          before
        );
      }
      if (!isPassableBlock(entryCell)) {
        return finish(
          "blocked",
          "landing_body_blocked",
          `the descent entry headroom (${target.x},${y},${target.z})=${entryCell.block ?? "unknown"} is occupied by a solid block`,
          { startPosition: start, position: start, onGround: onGroundOf(before) },
          before
        );
      }
    }

    const deadline = context.now() + maxDurationMs;
    const evaluateLanding = (
      snapshot: MinecraftObservationSnapshot
    ): { readonly result: MinecraftDescendResult | null; readonly pos: MinecraftCapabilityVec3 | null; readonly grounded: boolean | null } => {
      const pos = feetOf(snapshot);
      const grounded = onGroundOf(snapshot);
      if (pos === null) return { result: null, pos, grounded };
      const inTargetColumn = Math.floor(pos.x) === target.x && Math.floor(pos.z) === target.z;
      const measuredDrop = start.y - pos.y;
      if (measuredDrop > maxDrop + 1e-6) {
        return {
          pos,
          grounded,
          result: finish(
            "partial",
            "exceeded_max_drop",
            "the body descended beyond the authorized drop budget",
            { startPosition: start, position: pos, onGround: grounded },
            snapshot
          ),
        };
      }
      if (
        grounded === true &&
        measuredDrop > LANDING_HEIGHT_TOLERANCE &&
        (inTargetColumn || Math.abs(pos.y - surfaceY) <= LANDING_HEIGHT_TOLERANCE)
      ) {
        const feetCell = {
          x: Math.floor(pos.x),
          y: Math.floor(pos.y),
          z: Math.floor(pos.z),
        };
        const [landedAt, headAt, landedSupport] = deps.body.readBlocks([
          feetCell,
          { ...feetCell, y: Math.floor(pos.y + 1.8 - 1e-6) },
          support.position,
        ]).facts;
        if (isLavaBlock(landedAt) || isLavaBlock(headAt)) {
          return {
            pos,
            grounded,
            result: finish(
              "partial",
              "landing_in_lava",
              "the body landed in lava",
              { startPosition: start, position: pos, onGround: grounded },
              snapshot
            ),
          };
        }
        if (isWaterBlock(landedAt) || isWaterBlock(headAt)) {
          return {
            pos,
            grounded,
            result: finish(
              "partial",
              "landing_in_fluid",
              "the body landed in water",
              { startPosition: start, position: pos, onGround: grounded },
              snapshot
            ),
          };
        }
        if (!inTargetColumn) {
          return {
            pos,
            grounded,
            result: finish(
              "partial",
              "landing_off_target",
              `descend landed in (${feetCell.x},${feetCell.y},${feetCell.z}); requested (${target.x},${target.y},${target.z})`,
              { startPosition: start, position: pos, onGround: true },
              snapshot
            ),
          };
        }
        const observedY = standingSurfaceY(landedSupport, pos.x, pos.z);
        if (observedY !== null && Math.abs(pos.y - observedY) <= LANDING_HEIGHT_TOLERANCE) {
          confirmedSupport = landedSupport.block;
          return {
            pos,
            grounded,
            result: finish(
              "completed",
              null,
              "descend measured the requested landing cell",
              { startPosition: start, position: pos, onGround: grounded },
              snapshot
            ),
          };
        }
      }
      return { result: null, pos, grounded };
    };

    const adjacentDropColumn =
      Math.abs(target.x - Math.floor(start.x)) <= 1 &&
      Math.abs(target.z - Math.floor(start.z)) <= 1;
    if (
      typeof deps.body.actions.jumpTo === "function" &&
      onGroundOf(before) === true &&
      adjacentDropColumn
    ) {
      const blockedBeforeDrop = dispatchBlocker(context, request.signal, deadline, false);
      if (blockedBeforeDrop !== null) {
        return finish(
          blockedBeforeDrop.status,
          blockedBeforeDrop.stopReason,
          "descend stopped before drop dispatch: the delegation is no longer current",
          { startPosition: start, position: start, onGround: onGroundOf(before) },
          before
        );
      }
      const dropTimeoutMs = Math.max(100, Math.min(Math.floor(deadline - context.now()), 15_000));
      const jump = await deps.body.actions.jumpTo({
        target: targetCenter,
        kind: "drop",
        timeoutMs: dropTimeoutMs,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      actions.push(actionRef(jump));
      const scopeCurrent = capabilityScopeCurrent(context);
      if (!scopeCurrent || actionIsUnknown(jump)) {
        return finish(
          "unknown",
          scopeCurrent ? jump.stopReason ?? "movement_unknown" : "scope_changed",
          "the descent drop outcome could not be confirmed",
          { startPosition: start, position: null, onGround: null },
          null
        );
      }
      const afterDrop = deps.body.captureSnapshot();
      const postDrop = dispatchBlocker(context, request.signal, undefined, true);
      if (postDrop !== null) {
        return finish(
          postDrop.status,
          postDrop.stopReason,
          "descend stopped after drop dispatch: the delegation is no longer current",
          { startPosition: start, position: feetOf(afterDrop), onGround: onGroundOf(afterDrop) },
          afterDrop
        );
      }
      if (jump.status === "cancelled") {
        return finish(
          "cancelled",
          jump.stopReason ?? "aborted",
          "descend was cancelled during the controlled drop",
          { startPosition: start, position: feetOf(afterDrop), onGround: onGroundOf(afterDrop) },
          afterDrop
        );
      }
      const evaluated = evaluateLanding(afterDrop);
      if (evaluated.result !== null) {
        return evaluated.result;
      }
      const posSummary =
        evaluated.pos === null
          ? "position=unknown"
          : `position=(${evaluated.pos.x.toFixed(1)},${evaluated.pos.y.toFixed(1)},${evaluated.pos.z.toFixed(1)})`;
      if (jump.status === "rejected" || jump.status === "failed") {
        return finish(
          evaluated.pos !== null && distance(start, evaluated.pos) > 0.05 ? "partial" : "blocked",
          jump.stopReason ?? "movement_failed",
          `descend stopped during controlled drop: ${jump.summary} (${posSummary})`,
          { startPosition: start, position: evaluated.pos, onGround: evaluated.grounded },
          afterDrop
        );
      }
      return finish(
        evaluated.grounded === true ? "partial" : "unknown",
        "landing_not_confirmed",
        `the descent ended without a measured landing on target (${target.x},${target.y},${target.z}) (${posSummary}, onGround=${String(evaluated.grounded)})`,
        { startPosition: start, position: evaluated.pos, onGround: evaluated.grounded },
        afterDrop
      );
    }

    const blockedBeforeLook = dispatchBlocker(context, request.signal, deadline, actions.length > 0);
    if (blockedBeforeLook !== null) {
      return finish(
        blockedBeforeLook.status,
        blockedBeforeLook.stopReason,
        "descend stopped before the look dispatch: the delegation is no longer current",
        { startPosition: start, position: start, onGround: onGroundOf(before) },
        before
      );
    }
    const look = await deps.body.actions.look({
      yaw: yawToward(start, targetCenter),
      pitch: 0.35,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    actions.push(actionRef(look));
    const postLook = dispatchBlocker(context, request.signal, deadline, true);
    if (postLook !== null) {
      return finish(postLook.status, postLook.stopReason, "descend stopped after the look: the delegation is no longer current", {
        startPosition: start,
        position: start,
        onGround: onGroundOf(before),
      }, before);
    }
    if (actionIsUnknown(look)) {
      return finish("unknown", "look_unknown", "the look action outcome could not be read back", {
        startPosition: start,
        position: feetOf(deps.body.captureSnapshot()),
        onGround: null,
      }, null);
    }
    if (look.status !== "completed") {
      return finish(
        look.status === "cancelled" ? "cancelled" : "blocked",
        look.stopReason ?? "look_failed",
        `descend stopped before moving: look ${look.status}`,
        { startPosition: start, position: feetOf(deps.body.captureSnapshot()), onGround: null },
        null
      );
    }
    let last = before;
    let lastPosition: MinecraftCapabilityVec3 | null = start;
    let lastOnGround = onGroundOf(before);
    let stationaryGroundPolls = 0;
    let approaching = true;
    while (context.now() < deadline) {
      if (request.signal?.aborted) {
        last = deps.body.captureSnapshot();
        return finish(
          "cancelled",
          "aborted",
          "descend was cancelled while waiting for landing",
          { startPosition: start, position: feetOf(last), onGround: onGroundOf(last) },
          last
        );
      }
      if (!capabilityScopeCurrent(context)) {
        return finish(
          "unknown",
          "scope_changed",
          "the environment changed during the descent; the landing is unknown",
          { startPosition: start, position: lastPosition, onGround: lastOnGround },
          last
        );
      }
      const previousPosition = lastPosition;
      const remainingMs = Math.floor(deadline - context.now());
      const canPress = approaching && previousPosition !== null && remainingMs >= 50;
      const shouldAirBrake =
        !approaching &&
        lastOnGround === false &&
        previousPosition !== null &&
        remainingMs >= 50 &&
        drop >= 1.5 &&
        ((targetCenter.x - previousPosition.x) * (targetCenter.x - start.x) +
          (targetCenter.z - previousPosition.z) * (targetCenter.z - start.z) <= 0);
      if (canPress || shouldAirBrake) {
        // Sample between pulses, release forward above the landing column, and
        // apply a bounded airborne brake pulse if horizontal momentum passes targetCenter.
        const remaining = horizontalDistance(previousPosition, targetCenter);
        const durationMs = shouldAirBrake
          ? Math.min(remainingMs, 50)
          : Math.min(remainingMs, 150, Math.max(50, Math.round(remaining / 4.3 * 1000)));
        const press = await deps.body.actions.pressKeys({
          keys: shouldAirBrake ? { back: true } : { forward: true },
          durationMs,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(press));
        const scopeCurrent = capabilityScopeCurrent(context);
        if (!scopeCurrent || actionIsUnknown(press)) {
          return finish("unknown", scopeCurrent ? press.stopReason ?? "movement_unknown" : "scope_changed",
            "the movement result could not be confirmed", { startPosition: start, position: null, onGround: null }, null);
        }
        if (press.status !== "completed") {
          const current = deps.body.captureSnapshot();
          return finish(press.status === "cancelled" ? "cancelled" : "partial", press.stopReason ?? "movement_failed",
            `descend stopped during movement: ${press.status}`,
            { startPosition: start, position: feetOf(current), onGround: onGroundOf(current) }, current);
        }
      } else {
        await sleep(Math.min(150, remainingMs), request.signal);
      }
      const candidate = deps.body.captureSnapshot();
      const postWait = dispatchBlocker(context, request.signal, undefined, true);
      if (postWait !== null) {
        return finish(
          postWait.status,
          postWait.stopReason,
          "descend stopped after sampling the landing: the delegation is no longer current",
          { startPosition: start, position: lastPosition, onGround: lastOnGround },
          last
        );
      }
      last = candidate;
      const evaluated = evaluateLanding(last);
      lastPosition = evaluated.pos;
      lastOnGround = evaluated.grounded;
      if (lastPosition === null) {
        approaching = false;
        continue;
      }
      const inTargetColumn = Math.floor(lastPosition.x) === target.x && Math.floor(lastPosition.z) === target.z;
      const passedTarget = (targetCenter.x - lastPosition.x) * (targetCenter.x - start.x) +
        (targetCenter.z - lastPosition.z) * (targetCenter.z - start.z) <= 0;
      const measuredDrop = start.y - lastPosition.y;
      const stillAboveLedge = lastOnGround === true && measuredDrop <= LANDING_HEIGHT_TOLERANCE;
      approaching &&= (!inTargetColumn || stillAboveLedge) && !passedTarget && lastPosition.y >= surfaceY - LANDING_HEIGHT_TOLERANCE;
      if (evaluated.result !== null) {
        return evaluated.result;
      }
      if (
        lastOnGround === true &&
        measuredDrop > LANDING_HEIGHT_TOLERANCE &&
        (inTargetColumn || Math.abs(lastPosition.y - surfaceY) <= LANDING_HEIGHT_TOLERANCE)
      ) {
        break;
      }
      if (
        lastOnGround === true &&
        previousPosition !== null &&
        distance(lastPosition, previousPosition) < 0.05
      ) {
        approaching = false;
        stationaryGroundPolls += 1;
        if (stationaryGroundPolls >= 3) break;
      } else {
        stationaryGroundPolls = 0;
      }
    }
    const posSummary =
      lastPosition === null
        ? "position=unknown"
        : `position=(${lastPosition.x.toFixed(1)},${lastPosition.y.toFixed(1)},${lastPosition.z.toFixed(1)})`;
    return finish(
      lastOnGround === true ? "partial" : "unknown",
      "landing_not_confirmed",
      `the descent ended without a measured landing on target (${target.x},${target.y},${target.z}) (${posSummary}, onGround=${String(lastOnGround)})`,
      { startPosition: start, position: lastPosition, onGround: lastOnGround },
      last
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      { startPosition: before === null ? null : feetOf(before), position: null, onGround: null },
      before
    );
  }
}

/* ------------------------------------------------------------------- retreat */

const DEFAULT_RETREAT_DISTANCE = 6;
const MIN_RETREAT_DISTANCE = 2;
const MAX_RETREAT_DISTANCE = 24;
const DEFAULT_RETREAT_MAX_DURATION_MS = 4_000;
const MIN_RETREAT_MAX_DURATION_MS = 400;
const MAX_RETREAT_MAX_DURATION_MS = 15_000;
const MIN_RETREAT_BURST_MS = 250;
const MAX_RETREAT_BURST_MS = 450;
const CAUTIOUS_RETREAT_BURST_MS = 200;
const MIN_PRESS_KEYS_DURATION_MS = 50;
const BASE_MAX_RETREAT_BURSTS = 16;
const RETREAT_LOOK_SKIP_YAW_RAD = 0.10;
const RETREAT_LOOK_SKIP_PITCH_RAD = 0.25;
const RETREAT_MAX_AVOIDED_YAWS = 3;
const RETREAT_PURSUIT_NOTICE_BLOCKS = 1.5;

function readRetreatOriginFromEffect(
  effects: readonly { readonly kind: string; readonly observed: unknown }[]
): MinecraftCapabilityVec3 | null {
  const entry = effects.find((effect) => effect.kind === "retreat.origin");
  if (entry === undefined || typeof entry.observed !== "object" || entry.observed === null) {
    return null;
  }
  const finalOrigin = (entry.observed as { readonly final?: unknown }).final;
  return finiteVec3(finalOrigin);
}

/**
 * Bounded horizontal retreat away from a caller-supplied entity id or position.
 * Prefers the continuous B05 `retreat_stride` primitive when exposed by the
 * action port, falling back to bounded B05 `look` + `press_keys` bursts with
 * the same 1.20.1 collision-shape heading selector. Never chooses a new goal,
 * attacks, digs, places blocks, or self-triggers.
 */
export async function retreat(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftRetreatRequest
): Promise<MinecraftRetreatResult> {
  const context = createCapabilityContext(deps.body, deps);
  const actions: MinecraftCapabilityActionRef[] = [];
  const diagnostics: string[] = [];
  let before: MinecraftObservationSnapshot | null = null;
  let beforeId: string | null = null;
  let targetDistance = DEFAULT_RETREAT_DISTANCE;
  let resolvedEntityId: number | null = null;
  let resolvedOrigin: MinecraftCapabilityVec3 | null = null;

  const finish = (
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    measured: {
      readonly startPosition: MinecraftCapabilityVec3 | null;
      readonly position: MinecraftCapabilityVec3 | null;
      readonly onGround: boolean | null;
      readonly distanceAchieved: number | null;
      readonly distanceFromOrigin: number | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftRetreatResult =>
    Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary,
        beforeCaptureId: beforeId,
        afterCaptureId: after?.captureId ?? null,
        actions,
        diagnostics,
      }),
      fromEntityId: resolvedEntityId,
      fromPosition: resolvedOrigin === null ? null : Object.freeze({ ...resolvedOrigin }),
      targetDistance,
      startPosition:
        measured.startPosition === null ? null : Object.freeze({ ...measured.startPosition }),
      position: measured.position === null ? null : Object.freeze({ ...measured.position }),
      onGround: measured.onGround,
      distanceAchieved: measured.distanceAchieved,
      distanceFromOrigin: measured.distanceFromOrigin,
    });

  try {
    if (request.fromEntityId === undefined && request.fromPosition === undefined) {
      throw new TypeError("fromEntityId or fromPosition is required");
    }
    if (request.fromEntityId !== undefined) {
      if (!Number.isInteger(request.fromEntityId)) {
        throw new TypeError("fromEntityId must be an integer");
      }
      resolvedEntityId = request.fromEntityId;
    }
    if (request.fromPosition !== undefined) {
      assertFiniteVec3(request.fromPosition, "fromPosition");
    }
    targetDistance = boundedNumber(
      request.distance,
      "distance",
      MIN_RETREAT_DISTANCE,
      MAX_RETREAT_DISTANCE,
      DEFAULT_RETREAT_DISTANCE
    );
    const maxDurationMs = boundedInteger(
      request.maxDurationMs,
      "maxDurationMs",
      MIN_RETREAT_MAX_DURATION_MS,
      MAX_RETREAT_MAX_DURATION_MS,
      DEFAULT_RETREAT_MAX_DURATION_MS
    );
    if (request.sprint !== undefined && typeof request.sprint !== "boolean") {
      throw new TypeError("sprint must be a boolean");
    }
    const sprint = request.sprint ?? true;

    const captureRetreatSnapshot = (checkId?: number | null): MinecraftObservationSnapshot =>
      deps.body.captureSnapshot({
        includeNotableBlocks: false,
        maxEntities: 64,
        ...(checkId !== undefined && checkId !== null && checkId >= 0
          ? { checkEntityTrackedId: checkId }
          : {}),
      });

    before = captureRetreatSnapshot(resolvedEntityId);
    beforeId = before.captureId;

    const start = feetOf(before);
    if (before.onlineState !== "online" || start === null) {
      return finish(
        "blocked",
        "self_position_unknown",
        "retreat cannot start without an online measured self position",
        {
          startPosition: null,
          position: null,
          onGround: null,
          distanceAchieved: null,
          distanceFromOrigin: null,
        },
        before
      );
    }

    const aliveBefore = booleanValue(before, "self.alive");
    const healthBefore = healthOf(before);
    if (aliveBefore === false || (healthBefore !== null && healthBefore <= 0)) {
      return finish(
        "rejected",
        "player_dead",
        "retreat cannot start while player is dead",
        {
          startPosition: start,
          position: start,
          onGround: onGroundOf(before),
          distanceAchieved: 0,
          distanceFromOrigin: null,
        },
        before
      );
    }

    const resolveOriginFrom = (
      snap: MinecraftObservationSnapshot
    ): MinecraftCapabilityVec3 | null => {
      if (resolvedEntityId !== null) {
        const entity = entityById(snap, resolvedEntityId);
        if (entity?.position !== null && entity?.position !== undefined) {
          return entity.position;
        }
      }
      return request.fromPosition ?? null;
    };

    resolvedOrigin = resolveOriginFrom(before);
    if (resolvedOrigin === null) {
      if (before.checkedEntityTracked === false) {
        return finish(
          "blocked",
          "origin_entity_gone",
          `entity ${resolvedEntityId} is no longer present in the world (killed, exploded, or despawned) and no fromPosition fallback was provided`,
          {
            startPosition: start,
            position: start,
            onGround: onGroundOf(before),
            distanceAchieved: 0,
            distanceFromOrigin: null,
          },
          before
        );
      }
      const occlusionHint =
        before.checkedEntityTracked === true
          ? `entity ${resolvedEntityId} is currently occluded by terrain or outside view radius and no fromPosition fallback was provided; pass fromPosition alongside fromEntityId as a fallback`
          : `entity ${resolvedEntityId} is not observed in the current snapshot and no fromPosition fallback was provided`;
      return finish(
        "blocked",
        "origin_not_observed",
        occlusionHint,
        {
          startPosition: start,
          position: start,
          onGround: onGroundOf(before),
          distanceAchieved: 0,
          distanceFromOrigin: null,
        },
        before
      );
    }
    const entityBefore =
      resolvedEntityId !== null ? entityById(before, resolvedEntityId) : null;
    if (
      resolvedEntityId !== null &&
      (entityBefore === null || entityBefore.position === null)
    ) {
      diagnostics.push("entity_not_observed_using_from_position");
    }

    const measureSnapshot = (
      snap: MinecraftObservationSnapshot,
      origin: MinecraftCapabilityVec3
    ): {
      readonly measurable: boolean;
      readonly startPosition: MinecraftCapabilityVec3;
      readonly position: MinecraftCapabilityVec3 | null;
      readonly onGround: boolean | null;
      readonly distanceAchieved: number | null;
      readonly distanceFromOrigin: number | null;
    } => {
      const pos = snap.onlineState === "online" ? feetOf(snap) : null;
      if (pos === null) {
        return {
          measurable: false,
          startPosition: start,
          position: null,
          onGround: null,
          distanceAchieved: null,
          distanceFromOrigin: null,
        };
      }
      return {
        measurable: true,
        startPosition: start,
        position: pos,
        onGround: onGroundOf(snap),
        distanceAchieved: horizontalDistance(start, pos),
        distanceFromOrigin: horizontalDistance(pos, origin),
      };
    };

    const initialSeparation = horizontalDistance(start, resolvedOrigin);
    if (initialSeparation >= targetDistance) {
      return finish(
        "completed",
        null,
        `already ${initialSeparation.toFixed(1)} blocks from retreat origin (requested ${targetDistance} blocks)`,
        {
          startPosition: start,
          position: start,
          onGround: onGroundOf(before),
          distanceAchieved: 0,
          distanceFromOrigin: initialSeparation,
        },
        before
      );
    }

    const initialOrigin = resolvedOrigin;

    // Prefer continuous tick-driven B05 retreat_stride when supported by the action port.
    if (typeof deps.body.actions.retreatStride === "function") {
      const preCheck = dispatchBlocker(context, request.signal, context.now() + maxDurationMs, false);
      if (preCheck !== null) {
        return finish(
          preCheck.status,
          preCheck.stopReason,
          `retreat stopped before moving: ${preCheck.stopReason}`,
          {
            startPosition: start,
            position: start,
            onGround: onGroundOf(before),
            distanceAchieved: 0,
            distanceFromOrigin: initialSeparation,
          },
          before
        );
      }

      const stride = await deps.body.actions.retreatStride({
        ...(resolvedEntityId === null ? {} : { fromEntityId: resolvedEntityId }),
        fromPosition: resolvedOrigin,
        distance: targetDistance,
        maxDurationMs,
        sprint,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      actions.push(actionRef(stride));

      const trackedOrigin = readRetreatOriginFromEffect(stride.observedEffects);
      if (trackedOrigin !== null) {
        resolvedOrigin = trackedOrigin;
      }

      if (!capabilityScopeCurrent(context)) {
        return finish(
          "unknown",
          "scope_changed",
          "the environment changed during retreat",
          {
            startPosition: start,
            position: null,
            onGround: null,
            distanceAchieved: null,
            distanceFromOrigin: null,
          },
          null
        );
      }

      if (actionIsUnknown(stride)) {
        return finish(
          "unknown",
          stride.stopReason ?? "movement_unknown",
          stride.summary,
          {
            startPosition: start,
            position: null,
            onGround: null,
            distanceAchieved: null,
            distanceFromOrigin: null,
          },
          null
        );
      }

      const afterSnap = captureRetreatSnapshot();
      const freshOrigin = resolveOriginFrom(afterSnap);
      if (freshOrigin !== null && trackedOrigin === null) {
        resolvedOrigin = freshOrigin;
      }
      const measured = measureSnapshot(afterSnap, resolvedOrigin);

      if (stride.status === "cancelled") {
        return finish(
          "cancelled",
          stride.stopReason ?? "aborted",
          stride.summary,
          measured,
          afterSnap
        );
      }
      if (stride.status === "rejected") {
        const mappedStatus: MinecraftCapabilityStatus =
          stride.stopReason === "player_dead" || stride.stopReason === "invalid_input"
            ? "rejected"
            : "blocked";
        return finish(
          mappedStatus,
          stride.stopReason ?? "rejected",
          stride.summary,
          measured,
          afterSnap
        );
      }
      if (stride.status === "failed") {
        return finish(
          "blocked",
          stride.stopReason ?? "retreat_path_blocked",
          stride.summary,
          measured,
          afterSnap
        );
      }
      if (!measured.measurable) {
        return finish(
          "unknown",
          "self_position_unknown",
          "retreat could not confirm final position",
          measured,
          afterSnap
        );
      }
      if (
        stride.status === "completed" ||
        (measured.distanceFromOrigin !== null && measured.distanceFromOrigin >= targetDistance)
      ) {
        return finish("completed", null, stride.summary, measured, afterSnap);
      }
      return finish(
        "partial",
        stride.stopReason ?? "timeout",
        stride.summary,
        measured,
        afterSnap
      );
    }

    // Fallback path for action ports without retreat_stride (bounded look + press_keys bursts).
    const deadline = context.now() + maxDurationMs;
    const maxBursts = Math.max(BASE_MAX_RETREAT_BURSTS, Math.ceil(maxDurationMs / 650));
    let currentSnap: MinecraftObservationSnapshot = before;
    let currentPos: MinecraftCapabilityVec3 = start;
    let currentOrigin: MinecraftCapabilityVec3 = resolvedOrigin;
    let stalledBursts = 0;
    const avoidedYaws: number[] = [];
    let windowStartPos: MinecraftCapabilityVec3 = start;
    let windowBursts = 0;

    const pursuitSuffix = (separationNow: number): string => {
      const originMoved = horizontalDistance(initialOrigin, currentOrigin);
      return originMoved >= RETREAT_PURSUIT_NOTICE_BLOCKS && separationNow < targetDistance
        ? `; origin entity moved ${originMoved.toFixed(1)} blocks (pursuing)`
        : "";
    };

    const readBlocks = (positions: readonly MinecraftBlockPosition[]) =>
      deps.body.readBlocks(positions).facts;

    for (let burst = 0; burst < maxBursts; burst += 1) {
      const preBlocker = dispatchBlocker(context, request.signal, deadline, actions.length > 0);
      if (preBlocker !== null) {
        const achieved = horizontalDistance(start, currentPos);
        const sep = horizontalDistance(currentPos, currentOrigin);
        const status: MinecraftCapabilityStatus =
          preBlocker.stopReason === "timeout"
            ? actions.length > 0
              ? "partial"
              : "blocked"
            : preBlocker.status;
        return finish(
          status,
          preBlocker.stopReason,
          `retreat stopped before burst ${burst + 1}: ${preBlocker.stopReason} after moving ${achieved.toFixed(1)} blocks (now ${sep.toFixed(1)}/${targetDistance} blocks from origin${pursuitSuffix(sep)})`,
          {
            startPosition: start,
            position: currentPos,
            onGround: onGroundOf(currentSnap),
            distanceAchieved: achieved,
            distanceFromOrigin: sep,
          },
          currentSnap
        );
      }

      const separationNow = horizontalDistance(currentPos, currentOrigin);
      const allowFullTurn = separationNow < 0.05;
      const awayYaw = allowFullTurn ? 0 : yawToward(currentOrigin, currentPos);
      const inWaterNow = booleanValue(currentSnap, "self.in_water") === true;
      const evalResult = evaluateRetreatHeading(
        readBlocks,
        currentPos,
        awayYaw,
        allowFullTurn,
        {
          inWater: inWaterNow,
          ...(avoidedYaws.length > 0 ? { avoidedYaws } : {}),
        }
      );
      const heading = evalResult.choice;
      if (heading === null) {
        const achieved = horizontalDistance(start, currentPos);
        const blockerText = formatRetreatBlockers(evalResult.blockers);
        return finish(
          actions.length > 0 ? "partial" : "blocked",
          "retreat_path_blocked",
          actions.length > 0
            ? `retreat blocked after moving ${achieved.toFixed(1)} blocks (${separationNow.toFixed(1)}/${targetDistance} blocks from origin; blocked headings: ${blockerText})`
            : `no unobstructed non-lava retreat heading was observed (blocked headings: ${blockerText})`,
          {
            startPosition: start,
            position: currentPos,
            onGround: onGroundOf(currentSnap),
            distanceAchieved: achieved,
            distanceFromOrigin: separationNow,
          },
          currentSnap
        );
      }

      const currentYaw = numberValue(currentSnap, "self.yaw");
      const currentPitch = numberValue(currentSnap, "self.pitch");
      const needLook =
        currentYaw === null ||
        Math.abs(retreatYawDelta(currentYaw, heading.yaw)) > RETREAT_LOOK_SKIP_YAW_RAD ||
        (currentPitch !== null && Math.abs(currentPitch) > RETREAT_LOOK_SKIP_PITCH_RAD);

      if (needLook) {
        const look = await deps.body.actions.look({
          yaw: heading.yaw,
          pitch: 0,
          ...(request.signal === undefined ? {} : { signal: request.signal }),
        });
        actions.push(actionRef(look));
        const postLook = dispatchBlocker(context, request.signal, deadline, true);
        if (postLook !== null) {
          const latest = captureRetreatSnapshot();
          const measured = measureSnapshot(latest, currentOrigin);
          if (!measured.measurable && postLook.status !== "cancelled") {
            return finish(
              "unknown",
              "self_position_unknown",
              `retreat stopped after look: ${postLook.stopReason} (position unmeasurable)`,
              measured,
              latest
            );
          }
          const movedText =
            measured.distanceAchieved === null ? "unknown" : measured.distanceAchieved.toFixed(1);
          const sepText =
            measured.distanceFromOrigin === null
              ? "unknown"
              : measured.distanceFromOrigin.toFixed(1);
          return finish(
            postLook.stopReason === "timeout" ? "partial" : postLook.status,
            postLook.stopReason,
            `retreat stopped after look: ${postLook.stopReason} after moving ${movedText} blocks (now ${sepText}/${targetDistance} blocks from origin${measured.distanceFromOrigin !== null ? pursuitSuffix(measured.distanceFromOrigin) : ""})`,
            measured,
            latest
          );
        }
        if (actionIsUnknown(look)) {
          return finish(
            "unknown",
            look.stopReason ?? "look_unknown",
            "retreat look outcome could not be confirmed",
            {
              startPosition: start,
              position: null,
              onGround: null,
              distanceAchieved: null,
              distanceFromOrigin: null,
            },
            null
          );
        }
        if (look.status !== "completed") {
          const latest = captureRetreatSnapshot();
          const measured = measureSnapshot(latest, currentOrigin);
          if (!measured.measurable && look.status !== "cancelled") {
            return finish(
              "unknown",
              "self_position_unknown",
              `retreat stopped before moving: look ${look.status} (position unmeasurable)`,
              measured,
              latest
            );
          }
          return finish(
            look.status === "cancelled" ? "cancelled" : actions.length > 1 ? "partial" : "blocked",
            look.stopReason ?? "look_failed",
            `retreat stopped before moving: look ${look.status}`,
            measured,
            latest
          );
        }
      }

      const remainingMs = deadline - context.now();
      if (remainingMs < MIN_PRESS_KEYS_DURATION_MS) {
        const achieved = horizontalDistance(start, currentPos);
        return finish(
          actions.length > 0 ? "partial" : "blocked",
          "timeout",
          `retreat reached time budget after moving ${achieved.toFixed(1)} blocks (now ${separationNow.toFixed(1)}/${targetDistance} blocks from origin${pursuitSuffix(separationNow)})`,
          {
            startPosition: start,
            position: currentPos,
            onGround: onGroundOf(currentSnap),
            distanceAchieved: achieved,
            distanceFromOrigin: separationNow,
          },
          currentSnap
        );
      }
      const remainingDist = Math.max(0.5, targetDistance - separationNow);
      const estSpeed = sprint ? 5.2 : 4.0;
      const desiredBurstMs = heading.cautious
        ? CAUTIOUS_RETREAT_BURST_MS
        : Math.max(
            MIN_RETREAT_BURST_MS,
            Math.min(MAX_RETREAT_BURST_MS, (remainingDist / estSpeed) * 1_000)
          );
      const burstMs = Math.max(
        MIN_PRESS_KEYS_DURATION_MS,
        Math.round(Math.min(remainingMs, desiredBurstMs))
      );
      const suppressJump = heading.safeDrop === true;
      const useSprint = sprint && heading.safeDrop !== true && heading.hazardFallback !== true;
      const press = await deps.body.actions.pressKeys({
        keys: {
          forward: true,
          ...(useSprint ? { sprint: true } : {}),
          ...(!suppressJump && (heading.needsJump || inWaterNow || stalledBursts > 0)
            ? { jump: true }
            : {}),
        },
        durationMs: burstMs,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      actions.push(actionRef(press));
      if (press.status === "cancelled") {
        const latest = captureRetreatSnapshot();
        const measured = measureSnapshot(latest, currentOrigin);
        return finish(
          "cancelled",
          press.stopReason ?? "aborted",
          "retreat was cancelled while moving",
          measured,
          latest
        );
      }
      if (actionIsUnknown(press)) {
        return finish(
          "unknown",
          press.stopReason ?? "movement_unknown",
          "retreat movement outcome could not be confirmed",
          {
            startPosition: start,
            position: null,
            onGround: null,
            distanceAchieved: null,
            distanceFromOrigin: null,
          },
          null
        );
      }
      if (!capabilityScopeCurrent(context)) {
        return finish(
          "unknown",
          "scope_changed",
          "the environment changed during retreat",
          {
            startPosition: start,
            position: null,
            onGround: null,
            distanceAchieved: null,
            distanceFromOrigin: null,
          },
          null
        );
      }
      if (press.status !== "completed" && press.status !== "partial") {
        const latest = captureRetreatSnapshot();
        const measured = measureSnapshot(latest, currentOrigin);
        if (!measured.measurable) {
          return finish(
            "unknown",
            "self_position_unknown",
            `retreat stopped: pressKeys ${press.status} (position unmeasurable)`,
            measured,
            latest
          );
        }
        return finish(
          burst > 0 ? "partial" : "blocked",
          press.stopReason ?? `movement_${press.status}`,
          `retreat stopped: pressKeys ${press.status}`,
          measured,
          latest
        );
      }

      const afterSnap = captureRetreatSnapshot();
      const afterPos = feetOf(afterSnap);
      if (afterSnap.onlineState !== "online" || afterPos === null) {
        return finish(
          "unknown",
          "self_position_unknown",
          "retreat could not confirm final position",
          {
            startPosition: start,
            position: null,
            onGround: null,
            distanceAchieved: null,
            distanceFromOrigin: null,
          },
          afterSnap
        );
      }
      const movedThisBurst = horizontalDistance(currentPos, afterPos);
      currentSnap = afterSnap;
      currentPos = afterPos;
      const freshOrigin = resolveOriginFrom(afterSnap);
      if (freshOrigin !== null) {
        currentOrigin = freshOrigin;
        resolvedOrigin = freshOrigin;
      }
      const achieved = horizontalDistance(start, currentPos);
      const separationAfter = horizontalDistance(currentPos, currentOrigin);
      if (separationAfter >= targetDistance) {
        return finish(
          "completed",
          null,
          `retreated ${achieved.toFixed(1)} blocks (now ${separationAfter.toFixed(1)} blocks from origin)`,
          {
            startPosition: start,
            position: currentPos,
            onGround: onGroundOf(currentSnap),
            distanceAchieved: achieved,
            distanceFromOrigin: separationAfter,
          },
          currentSnap
        );
      }

      windowBursts += 1;
      const windowNetMoved = horizontalDistance(windowStartPos, currentPos);
      const oscillationStall = windowBursts >= 3 && windowNetMoved < 0.35;
      if (movedThisBurst < 0.15 || oscillationStall) {
        stalledBursts += 1;
        avoidedYaws.push(heading.yaw);
        if (avoidedYaws.length > RETREAT_MAX_AVOIDED_YAWS) avoidedYaws.shift();
        windowStartPos = currentPos;
        windowBursts = 0;
        if (stalledBursts >= 2) {
          return finish(
            "partial",
            "retreat_stalled",
            `retreat stalled after moving ${achieved.toFixed(1)} blocks (now ${separationAfter.toFixed(1)}/${targetDistance} blocks from origin${pursuitSuffix(separationAfter)})`,
            {
              startPosition: start,
              position: currentPos,
              onGround: onGroundOf(currentSnap),
              distanceAchieved: achieved,
              distanceFromOrigin: separationAfter,
            },
            currentSnap
          );
        }
      } else if (movedThisBurst >= 0.4 || (windowBursts >= 3 && windowNetMoved >= 0.5)) {
        stalledBursts = 0;
        avoidedYaws.length = 0;
        windowStartPos = currentPos;
        windowBursts = 0;
      }
    }

    const achieved = horizontalDistance(start, currentPos);
    const separationFinal = horizontalDistance(currentPos, currentOrigin);
    return finish(
      "partial",
      context.now() >= deadline ? "timeout" : "burst_budget",
      `retreat moved ${achieved.toFixed(1)} blocks (now ${separationFinal.toFixed(1)}/${targetDistance} blocks from origin${pursuitSuffix(separationFinal)})`,
      {
        startPosition: start,
        position: currentPos,
        onGround: onGroundOf(currentSnap),
        distanceAchieved: achieved,
        distanceFromOrigin: separationFinal,
      },
      currentSnap
    );
  } catch (error) {
    const dispatched = actions.length > 0;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      {
        startPosition: before === null ? null : feetOf(before),
        position: null,
        onGround: null,
        distanceAchieved: null,
        distanceFromOrigin: null,
      },
      before
    );
  }
}

/* ---------------------------------------------------------------------- swim */

const SWIM_BLOCK_MS = 450;
const SWIM_LONG_STROKE_MS = 900;
const MAX_SWIM_DURATION = 45_000;

function isSolidSwimBlock(fact: MinecraftBlockReadFact): boolean {
  return fact.status === "observed" && fact.block !== null && !isPassableBlock(fact) && !isWaterBlock(fact);
}

function solidCeilingAbove(
  body: MinecraftCapabilityDependencies["body"],
  feetCell: MinecraftBlockPosition
) {
  return body.readBlocks([
    { x: feetCell.x, y: feetCell.y + 1, z: feetCell.z },
    { x: feetCell.x, y: feetCell.y + 2, z: feetCell.z },
  ]).facts.find(isSolidSwimBlock);
}

function hasClimbableStepAheadInWater(
  body: MinecraftCapabilityDependencies["body"],
  position: MinecraftCapabilityVec3,
  feetCell: MinecraftBlockPosition,
  target: MinecraftCapabilityVec3
): boolean {
  const dx = target.x - position.x;
  const dz = target.z - position.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.15) return false;
  const aheadX = Math.floor(position.x + (dx / dist) * 0.65);
  const aheadZ = Math.floor(position.z + (dz / dist) * 0.65);
  if (aheadX === feetCell.x && aheadZ === feetCell.z) return false;
  const facts = body.readBlocks([
    { x: aheadX, y: feetCell.y, z: aheadZ },
    { x: aheadX, y: feetCell.y + 1, z: aheadZ },
    { x: aheadX, y: feetCell.y + 2, z: aheadZ },
  ]).facts;
  const stepFeet = facts[0];
  const stepHead1 = facts[1];
  const stepHead2 = facts[2];
  return (
    stepFeet !== undefined &&
    isSolidSwimBlock(stepFeet) &&
    stepHead1 !== undefined &&
    stepHead1.status === "observed" &&
    (isPassableBlock(stepHead1) || isWaterBlock(stepHead1)) &&
    !isLavaBlock(stepHead1) &&
    stepHead2 !== undefined &&
    stepHead2.status === "observed" &&
    (isPassableBlock(stepHead2) || isWaterBlock(stepHead2)) &&
    !isLavaBlock(stepHead2)
  );
}

function wallAheadInWater(
  body: MinecraftCapabilityDependencies["body"],
  position: MinecraftCapabilityVec3,
  feetCell: MinecraftBlockPosition,
  target: MinecraftCapabilityVec3
) {
  const dx = target.x - position.x;
  const dz = target.z - position.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.15) return undefined;
  const aheadX = Math.floor(position.x + (dx / dist) * 0.65);
  const aheadZ = Math.floor(position.z + (dz / dist) * 0.65);
  if (aheadX === feetCell.x && aheadZ === feetCell.z) return undefined;
  return body.readBlocks([
    { x: aheadX, y: feetCell.y, z: aheadZ },
    { x: aheadX, y: feetCell.y + 1, z: aheadZ },
  ]).facts.find(isSolidSwimBlock);
}

/**
 * Fact-only short lookahead one horizontal block along the heading. Reports
 * lava directly in the next feet-level cell or pooling directly below an open
 * next cell so `swim` can stop before steering into it. Never chooses a route.
 */
function lavaAheadInWater(
  body: MinecraftCapabilityDependencies["body"],
  position: MinecraftCapabilityVec3,
  feetCell: MinecraftBlockPosition,
  target: MinecraftCapabilityVec3
): MinecraftBlockReadFact | undefined {
  const dx = target.x - position.x;
  const dz = target.z - position.z;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.05) return undefined;
  const ax = Math.floor(position.x + dx / dist);
  const az = Math.floor(position.z + dz / dist);
  if (ax === feetCell.x && az === feetCell.z) return undefined;
  const facts = body.readBlocks([
    { x: ax, y: feetCell.y, z: az },
    { x: ax, y: feetCell.y - 1, z: az },
  ]).facts;
  const aheadFeet = facts[0];
  const aheadBelow = facts[1];
  if (aheadFeet !== undefined && isLavaBlock(aheadFeet)) return aheadFeet;
  if (
    aheadFeet !== undefined &&
    aheadBelow !== undefined &&
    isPassableBlock(aheadFeet) &&
    isLavaBlock(aheadBelow)
  ) {
    return aheadBelow;
  }
  return undefined;
}

/**
 * Fact-only local scan around the body when a swim target is rejected or
 * surface mode is already at the surface. Never chooses or dispatches movement;
 * only reports observed coordinates from `body.readBlocks`.
 */
function scanNearbySwimTargets(
  body: MinecraftCapabilityDependencies["body"],
  center: MinecraftCapabilityVec3,
  kind: "dry_shore" | "water_point",
  radius = 4,
  maxResults = 6
): string {
  const bx = Math.floor(center.x);
  const by = Math.floor(center.y + 0.15);
  const bz = Math.floor(center.z);
  const positions: MinecraftBlockPosition[] = [];
  const keyToIndex = new Map<string, number>();
  const addPos = (x: number, y: number, z: number): number => {
    const key = `${x},${y},${z}`;
    const existing = keyToIndex.get(key);
    if (existing !== undefined) return existing;
    const idx = positions.length;
    keyToIndex.set(key, idx);
    positions.push({ x, y, z });
    return idx;
  };
  for (let dy = -2; dy <= 5; dy += 1) {
    for (let dx = -radius; dx <= radius; dx += 1) {
      for (let dz = -radius; dz <= radius; dz += 1) {
        addPos(bx + dx, by + dy, bz + dz);
      }
    }
  }
  // `body.readBlocks` accepts at most 32 positions per call; chunk the scan.
  const CHUNK_SIZE = 32;
  const facts: MinecraftBlockReadFact[] = [];
  try {
    for (let offset = 0; offset < positions.length; offset += CHUNK_SIZE) {
      const chunk = positions.slice(offset, offset + CHUNK_SIZE);
      facts.push(...body.readBlocks(chunk).facts);
    }
  } catch {
    return "";
  }
  const factAt = (x: number, y: number, z: number): MinecraftBlockReadFact | undefined => {
    const idx = keyToIndex.get(`${x},${y},${z}`);
    return idx === undefined ? undefined : facts[idx];
  };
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
        if (kind === "water_point") {
          if (isWaterBlock(feet)) {
            matches.push({ x, y, z, dist: Math.hypot(dx, dy, dz) });
          }
        } else {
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
  }
  if (matches.length === 0) {
    return kind === "dry_shore"
      ? `; no dry_shore cell observed within ${radius} blocks (consider block.place to build dry footing or water_point to move along water)`
      : `; no water_point cell observed within ${radius} blocks`;
  }
  matches.sort((a, b) => a.dist - b.dist || b.y - a.y);
  const sample = matches
    .slice(0, maxResults)
    .map((m) => `(${m.x},${m.y},${m.z})`)
    .join(", ");
  return `; observed nearby ${kind} cells: ${sample}`;
}

function eyeCellOf(snapshot: MinecraftObservationSnapshot): MinecraftBlockPosition | null {
  const eye = finiteVec3(
    (() => {
      const observation = snapshot.observations.find((entry) => entry.key === "self.eye_position");
      return observation?.status === "observed" &&
        observation.value?.type === "json" &&
        observation.value.schemaId === "minecraft.vec3.v1"
        ? observation.value.value
        : null;
    })()
  );
  if (eye === null) return null;
  return { x: Math.floor(eye.x), y: Math.floor(eye.y), z: Math.floor(eye.z) };
}

export async function swim(
  deps: MinecraftCapabilityDependencies,
  request: MinecraftSwimRequest
): Promise<MinecraftSwimResult> {
  const context = createCapabilityContext(deps.body, deps);
  const bodyActions = deps.body.actions;
  const target = finiteVec3(request.target);
  const actions: MinecraftCapabilityActionRef[] = [];
  const diagnostics: string[] = [];
  let before: MinecraftObservationSnapshot | null = null;
  let lastSubmerged: boolean | null = null;
  let initialRelease: MinecraftCapabilityActionRef | undefined;

  function finish(
    status: MinecraftCapabilityStatus,
    stopReason: string | null,
    summary: string,
    fields: {
      position: MinecraftCapabilityVec3 | null;
      onGround: boolean | null;
      inWater: boolean | null;
      surfaced: boolean | null;
      dryFooting: boolean | null;
      oxygen: number | null;
      enteredWater: boolean;
      distanceToTarget: number | null;
    },
    after: MinecraftObservationSnapshot | null
  ): MinecraftSwimResult {
    const floating = after?.onlineState === "online" && capabilityScopeCurrent(context)
      ? bodyActions.floating
      : undefined;
    return Object.freeze({
      ...capabilityResultBase(context, {
        status,
        stopReason,
        summary: floating === true ? `${summary}. Sustained surface treading is active` : summary,
        beforeCaptureId: before?.captureId ?? null,
        afterCaptureId: after?.captureId ?? null,
        actions: initialRelease === undefined ? actions : [initialRelease, ...actions],
        diagnostics,
      }),
      mode: request.mode,
      target,
      position: fields.position,
      onGround: fields.onGround,
      inWater: fields.inWater,
      ...(floating === undefined ? {} : { floating }),
      surfaced: fields.surfaced,
      submerged: lastSubmerged,
      dryFooting: fields.dryFooting,
      oxygen: fields.oxygen,
      enteredWater: fields.enteredWater,
      distanceToTarget: fields.distanceToTarget,
      arrived: status === "completed" && request.mode !== "surface",
      landed: status === "completed" && request.mode === "dry_shore",
    });
  }

  try {
    if (request.mode !== "surface" && request.mode !== "water_point" && request.mode !== "dry_shore") {
      throw new TypeError("mode must be surface, water_point or dry_shore");
    }
    if (request.holdSurface !== undefined && typeof request.holdSurface !== "boolean") {
      throw new TypeError("holdSurface must be a boolean");
    }
    if (request.mode === "dry_shore" && request.holdSurface === true) {
      throw new TypeError("dry_shore cannot be combined with holdSurface: true");
    }
    const effectiveHoldSurface = request.holdSurface ?? (request.mode !== "dry_shore");
    const maxHoldMs = boundedInteger(request.maxHoldMs, "maxHoldMs", 1_000, 120_000, 60_000);
    if (request.mode === "surface" && request.target !== undefined) {
      throw new TypeError("surface mode does not accept a target");
    }
    if (request.mode !== "surface" && request.target === undefined) {
      let nearbyHint = "";
      try {
        const snap = deps.body.captureSnapshot();
        const startPos = feetOf(snap);
        if (startPos !== null) {
          nearbyHint = scanNearbySwimTargets(deps.body, startPos, request.mode);
        }
      } catch {
        // Keep validation failure clean if snapshot is unavailable.
      }
      throw new TypeError(`${request.mode} requires a target${nearbyHint}`);
    }
    if (request.mode !== "surface" && target === null) {
      throw new TypeError("target must be a finite {x,y,z} vector");
    }
    let normalizedShore: MinecraftBlockPosition | null = null;
    let steerTarget = target !== null && Number.isInteger(target.x) && Number.isInteger(target.z)
      ? { x: target.x + 0.5, y: target.y, z: target.z + 0.5 }
      : target;
    const maxDurationMs = boundedInteger(
      request.maxDurationMs,
      "maxDurationMs",
      1000,
      MAX_SWIM_DURATION,
      15_000
    );
    const maxActions = boundedInteger(request.maxActions, "maxActions", 1, 128, 60);
    const maxDistance = boundedNumber(request.maxDistance, "maxDistance", 1, 96, 24);
    const minOxygen =
      request.mode === "surface" || request.minOxygen === undefined
        ? null
        : boundedInteger(request.minOxygen, "minOxygen", 0, 19, 0);
    before = deps.body.captureSnapshot();
    const start = feetOf(before);
    if (start === null) {
      return finish("blocked", "position_unreadable", "swim needs a measured start position", {
        position: null, onGround: onGroundOf(before), inWater: null, surfaced: null,
        dryFooting: null, oxygen: oxygenOf(before), enteredWater: false, distanceToTarget: null,
      }, before);
    }
    if (!capabilityScopeCurrent(context)) {
      return finish("blocked", "scope_changed", "the environment changed before swim started", {
        position: start, onGround: onGroundOf(before), inWater: null, surfaced: null,
        dryFooting: null, oxygen: oxygenOf(before), enteredWater: false, distanceToTarget: null,
      }, before);
    }
    const mounted = vehicleOf(before);
    if (mounted.riding === true) {
      const vehicleLabel =
        mounted.vehicle === null
          ? "vehicle"
          : `${mounted.vehicle.name ?? mounted.vehicle.type ?? "vehicle"}#${mounted.vehicle.entityId}`;
      return finish("blocked", "riding", `swim cannot move while riding ${vehicleLabel}; call vehicle.dismount first or use vehicle.drive`, {
        position: start, onGround: onGroundOf(before), inWater: booleanValue(before, "self.in_water"), surfaced: null,
        dryFooting: null, oxygen: oxygenOf(before), enteredWater: false, distanceToTarget: null,
      }, before);
    }
    if (request.mode === "surface") {
      const feetCell = {
        x: Math.floor(start.x),
        y: Math.floor(start.y + 0.15),
        z: Math.floor(start.z),
      };
      const feetFact = deps.body.readBlocks([feetCell]).facts[0];
      const startedInWater = booleanValue(before, "self.in_water") === true || isWaterBlock(feetFact);
      if (!startedInWater) {
        return finish("blocked", "not_in_water", "surface requires the body to be in water; no breath is claimed", {
          position: start, onGround: onGroundOf(before), inWater: false, surfaced: null,
          dryFooting: null, oxygen: oxygenOf(before), enteredWater: false, distanceToTarget: null,
        }, before);
      }
    }

    let targetDistance = steerTarget === null ? null : horizontalDistance(start, steerTarget);
    if (target !== null) {
      let targetCell: MinecraftBlockPosition = {
        x: Math.floor(target.x),
        y: Math.floor(target.y),
        z: Math.floor(target.z),
      };
      const facts = deps.body.readBlocks([
        targetCell,
        { x: targetCell.x, y: targetCell.y + 1, z: targetCell.z },
      ]).facts;
      let [feetFact, headFact] = facts;
      let shoreSupport: MinecraftBlockReadFact | undefined;
      if (request.mode === "dry_shore" && steerTarget !== null &&
        standingSurfaceY(feetFact, steerTarget.x, steerTarget.z) !== null && dryStandingCell(headFact)) {
        const upper = descendBlock(deps, { ...targetCell, y: targetCell.y + 2 });
        if (dryStandingCell(upper)) {
          shoreSupport = feetFact;
          feetFact = headFact;
          headFact = upper;
          targetCell = { ...targetCell, y: targetCell.y + 1 };
          normalizedShore = targetCell;
          diagnostics.push(`normalized shore floor (${targetCell.x},${targetCell.y - 1},${targetCell.z}) to standing cell (${targetCell.x},${targetCell.y},${targetCell.z})`);
        }
      }
      if (feetFact.status !== "observed" || headFact.status !== "observed") {
        return finish("blocked", "target_not_observed", "the water target cell is not currently loaded", {
          position: start, onGround: onGroundOf(before), inWater: null, surfaced: null,
          dryFooting: null, oxygen: oxygenOf(before), enteredWater: false,
          distanceToTarget: targetDistance,
        }, before);
      }
      if (request.mode === "water_point" && !isWaterBlock(feetFact)) {
        const nearbyHint = scanNearbySwimTargets(deps.body, start, "water_point");
        return finish(
          "rejected",
          "target_not_water",
          `the target cell is ${feetFact.block ?? "unknown"}, not water${nearbyHint}`,
          { position: start, onGround: onGroundOf(before), inWater: null, surfaced: null,
            dryFooting: null, oxygen: oxygenOf(before), enteredWater: false,
            distanceToTarget: targetDistance },
          before
        );
      }
      if (request.mode === "dry_shore") {
        if (!dryStandingCell(feetFact) || !dryStandingCell(headFact)) {
          const nearbyHint = scanNearbySwimTargets(deps.body, start, "dry_shore");
          const feetDryPassable =
            isPassableBlock(feetFact) && !isWaterBlock(feetFact) && !isLavaBlock(feetFact);
          const shoreMessage = feetDryPassable
            ? `the target cell (${targetCell.x},${targetCell.y},${targetCell.z}) is ${feetFact.block ?? "air"}, but head cell (${targetCell.x},${targetCell.y + 1},${targetCell.z}) is blocked by ${headFact.block ?? "unknown"} (not a 2-high dry standing cell)${nearbyHint}`
            : `the target cell is ${feetFact.block ?? "unknown"} and is not a dry standing cell${nearbyHint}`;
          return finish(
            "rejected",
            "target_not_dry_shore",
            shoreMessage,
            { position: start, onGround: onGroundOf(before), inWater: null, surfaced: null,
              dryFooting: null, oxygen: oxygenOf(before), enteredWater: false,
              distanceToTarget: targetDistance },
            before
          );
        }
        const support = shoreSupport ?? descendBlock(deps, { ...targetCell, y: targetCell.y - 1 });
        const surfaceY = standingSurfaceY(support, steerTarget!.x, steerTarget!.z);
        if (surfaceY === null) {
          const nearbyHint = scanNearbySwimTargets(deps.body, start, "dry_shore");
          const wideWaterNote =
            targetDistance !== null && targetDistance > 8
              ? `; the distant shore (${targetDistance.toFixed(1)} blocks away) has no observed solid footing — move.swim with mode "water_point" moves step-by-step through water, or cross by boat via item.use + vehicle.mount + vehicle.drive`
              : "";
          return finish("blocked", "shore_support_missing", `the shore target has no observed solid support${wideWaterNote}${nearbyHint}`, {
            position: start, onGround: onGroundOf(before), inWater: null, surfaced: null,
            dryFooting: null, oxygen: oxygenOf(before), enteredWater: false,
            distanceToTarget: targetDistance,
          }, before);
        }
        steerTarget = { ...steerTarget!, y: surfaceY };
      }
    }

    if (request.holdSurface === false && bodyActions.floating === true &&
        !request.signal?.aborted && capabilityScopeCurrent(context)) {
      const released = await bodyActions.floatGuard?.({ state: "release" });
      if (released !== undefined) {
        initialRelease = actionRef(released);
        if (released.status !== "completed") diagnostics.push(released.summary);
      }
    }

    const startOxygen = oxygenOf(before);
    const breathTarget = Math.min(19, Math.max(12, (startOxygen ?? 8) + 4));
    const deadline = context.now() + maxDurationMs;
    let enteredWater = false;
    let surfaced: boolean | null = null;
    let dryFooting: boolean | null = null;
    let inWater: boolean | null = false;
    let stableSince: number | null = null;
    let last = before;
    let lastPosition: MinecraftCapabilityVec3 | null = start;
    let lastOnGround: boolean | null = onGroundOf(before);
    let lastOxygen: number | null = startOxygen;
    let endEvidence = "";
    // A dive look is dispatched at most once per dive when the observation
    // does not expose self.pitch, so a pitch-blind harness cannot spam looks.
    let divePitchLooked = false;
    // Flowing-water and ledge stalls can reset the body between strokes; track
    // the position each stroke started from so a run of zero-progress strokes
    // is reported instead of silently looping until the budget expires.
    let lastStrokePosition: MinecraftCapabilityVec3 | null = null;
    let stagnantStrokes = 0;

    while (true) {
      // Take one final observation after the last authorized action.
      const budgetExhausted = actions.length >= maxActions || context.now() >= deadline;
      if (request.signal?.aborted) {
        return finish("cancelled", "aborted", "swim was cancelled", {
          position: lastPosition, onGround: lastOnGround, inWater, surfaced, dryFooting,
          oxygen: lastOxygen, enteredWater,
          distanceToTarget: targetDistance,
        }, last);
      }
      if (!capabilityScopeCurrent(context)) {
        return finish("unknown", "scope_changed", "the environment changed during swim", {
          position: lastPosition, onGround: lastOnGround, inWater, surfaced, dryFooting,
          oxygen: lastOxygen, enteredWater,
          distanceToTarget: targetDistance,
        }, last);
      }
      last = deps.body.captureSnapshot();
      lastPosition = feetOf(last);
      targetDistance = steerTarget === null || lastPosition === null
        ? null
        : horizontalDistance(lastPosition, steerTarget);
      lastOnGround = onGroundOf(last);
      lastOxygen = oxygenOf(last);
      inWater = booleanValue(last, "self.in_water");
      if (lastPosition === null) {
        if (budgetExhausted) {
          surfaced = null;
          lastSubmerged = null;
          dryFooting = null;
          break;
        }
        await sleep(SWIM_BLOCK_MS, request.signal);
        continue;
      }
      const feetCell = {
        x: Math.floor(lastPosition.x),
        y: Math.floor(lastPosition.y),
        z: Math.floor(lastPosition.z),
      };
      const feetFact = deps.body.readBlocks([feetCell]).facts[0];
      const lavaFeet =
        booleanValue(last, "self.in_lava") === true || isLavaBlock(feetFact);
      if (lavaFeet) {
        return finish("blocked", "in_lava", "the body is in lava; no further swim control is dispatched", {
          position: lastPosition, onGround: lastOnGround, inWater: false, surfaced: null,
          dryFooting: false, oxygen: lastOxygen, enteredWater,
          distanceToTarget: targetDistance,
        }, last);
      }
      const waterFeet = inWater === true || isWaterBlock(feetFact);
      if (waterFeet) enteredWater = true;
      const eyeCell = eyeCellOf(last);
      const headFact =
        eyeCell === null ? null : deps.body.readBlocks([eyeCell]).facts[0];
      const headOut =
        headFact !== null && headFact.status === "observed" && headFact.block !== null
          ? AIR_BLOCKS.has(headFact.block)
          : null;
      if (headOut !== null) surfaced = headOut;
      if (headFact !== null && headFact.status === "observed" && headFact.block !== null) {
        lastSubmerged = isWaterBlock(headFact);
      } else {
        lastSubmerged = null;
      }
      const supportFact = deps.body.readBlocks([
        { x: feetCell.x, y: feetCell.y - 1, z: feetCell.z },
      ]).facts[0];
      const atFeetSurface = standingSurfaceY(feetFact, lastPosition.x, lastPosition.z);
      dryFooting =
        lastOnGround === true &&
        waterFeet === false &&
        lavaFeet === false &&
        headOut === true &&
        ((atFeetSurface !== null && Math.abs(lastPosition.y - atFeetSurface) <= LANDING_HEIGHT_TOLERANCE) ||
          (isSupportBlock(supportFact) && !isLavaBlock(supportFact) && !isWaterBlock(supportFact)));

      if ((waterFeet || enteredWater) && minOxygen !== null && lastOxygen === null) {
        return finish("unknown", "oxygen_unavailable", "oxygen is unreadable while a minimum oxygen budget is required", {
          position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
          dryFooting, oxygen: null, enteredWater,
          distanceToTarget: targetDistance,
        }, last);
      }
      if (
        (waterFeet || enteredWater) &&
        minOxygen !== null &&
        lastOxygen !== null &&
        lastOxygen < minOxygen
      ) {
        return finish("partial", "oxygen_budget", `measured oxygen ${lastOxygen} is below the authorized minimum`, {
          position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
          dryFooting, oxygen: lastOxygen, enteredWater,
          distanceToTarget: targetDistance,
        }, last);
      }
      if (lastPosition !== null && horizontalDistance(start, lastPosition) > maxDistance) {
        return finish("partial", "distance_budget", "swim exceeded the authorized horizontal distance", {
          position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
          dryFooting, oxygen: lastOxygen, enteredWater,
          distanceToTarget: targetDistance,
        }, last);
      }
      const verticalGap = steerTarget === null ? 0 : Math.abs(steerTarget.y - lastPosition.y);
      let reached = false;
      if (request.mode === "surface") {
        reached =
          (waterFeet === true || dryFooting === true) &&
          headOut === true &&
          lastOxygen !== null &&
          lastOxygen >= breathTarget;
      } else if (request.mode === "water_point") {
        reached =
          waterFeet &&
          targetDistance !== null &&
          targetDistance <= 1 &&
          verticalGap <= 1.5;
      } else if (dryFooting === true && targetDistance !== null && targetDistance <= 1) {
        if (normalizedShore === null) {
          reached = verticalGap <= 1.5;
        } else if (feetCell.x === normalizedShore.x && feetCell.z === normalizedShore.z) {
          const floorY = normalizedShore.y - 1;
          const floor = feetCell.y === floorY ? feetFact : supportFact;
          const observedY = floor.position.y === floorY
            ? standingSurfaceY(floor, lastPosition.x, lastPosition.z)
            : null;
          reached = observedY !== null && Math.abs(lastPosition.y - observedY) <= LANDING_HEIGHT_TOLERANCE;
        }
      }
      if (request.mode !== "surface" && lastStrokePosition !== null) {
        if (reached) {
          stagnantStrokes = 0;
        } else {
          const stallDx = lastPosition.x - lastStrokePosition.x;
          const stallDy = lastPosition.y - lastStrokePosition.y;
          const stallDz = lastPosition.z - lastStrokePosition.z;
          if (Math.hypot(stallDx, stallDy, stallDz) < 0.15) {
            stagnantStrokes += 1;
          } else {
            stagnantStrokes = 0;
          }
          if (stagnantStrokes >= 5) {
            const stallDetails = [
              `position=(${lastPosition.x.toFixed(1)},${lastPosition.y.toFixed(1)},${lastPosition.z.toFixed(1)})`,
              ...(targetDistance === null ? [] : [`distanceToTarget=${targetDistance.toFixed(1)}`]),
              `inWater=${inWater ?? "unknown"}`,
              `dryFooting=${dryFooting}`,
            ];
            const stallAhead = steerTarget === null
              ? undefined
              : wallAheadInWater(deps.body, lastPosition, feetCell, steerTarget);
            const stallOverhead = waterFeet ? solidCeilingAbove(deps.body, feetCell) : undefined;
            for (const [direction, block] of [["ahead", stallAhead], ["overhead", stallOverhead]] as const) {
              if (block !== undefined) {
                const { x, y, z } = block.position;
                stallDetails.push(`solid ${direction}=${block.block} at (${x},${y},${z})`);
              }
            }
            const stallEvidence = `. ${stallDetails.join(", ")}`;
            return finish(
              "partial",
              "swim_stalled",
              `swim made no progress for ${stagnantStrokes} consecutive strokes${stallEvidence}`,
              {
                position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
                dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
              },
              last
            );
          }
        }
      }

      if (reached) {
        stableSince ??= context.now();
        const elapsed = context.now() - stableSince;
        const confirmMs = request.mode === "surface" ? 300 : 600;
        if (elapsed >= confirmMs) {
          let surfaceSummary =
            request.mode === "surface"
              ? dryFooting === true && !waterFeet
                ? "swim surfaced onto dry footing with measured oxygen recovery"
                : actions.length === 0
                  ? `head is already above water at (${Math.floor(lastPosition.x)},${Math.floor(lastPosition.y)},${Math.floor(lastPosition.z)}) with oxygen ${lastOxygen ?? "unknown"}/20 (surface mode only treads vertically; use dry_shore or water_point with a target to leave water${scanNearbySwimTargets(deps.body, lastPosition, "dry_shore")})`
                  : "swim surfaced with measured oxygen recovery"
              : request.mode === "water_point"
                ? "swim reached the requested water point"
                : "swim reached the requested dry shore";
          if (!request.signal?.aborted && capabilityScopeCurrent(context)) {
            const posture = waterFeet && effectiveHoldSurface
              ? await bodyActions.floatGuard?.({ state: "hold", maxDurationMs: maxHoldMs })
              : ((!effectiveHoldSurface || dryFooting) && bodyActions.floating === true)
                ? await bodyActions.floatGuard?.({ state: "release" })
                : undefined;
            if (posture !== undefined) {
              actions.push(actionRef(posture));
              if (posture.status !== "completed") {
                diagnostics.push(posture.summary);
                surfaceSummary += `. Float posture: ${posture.summary}`;
              }
            }
          }
          return finish(
            "completed",
            null,
            surfaceSummary,
            {
              position: lastPosition, onGround: lastOnGround, inWater: waterFeet,
              surfaced, dryFooting, oxygen: lastOxygen, enteredWater,
              distanceToTarget: targetDistance,
            },
            last
          );
        }
        if (!budgetExhausted) {
          // Stay in place for one more sample; the completed status requires
          // a stable target state, not a single passing frame.
          // While surfacing in water, keep pulsing jump instead of sleeping
          // idle, otherwise the body sinks back underwater before confirmation.
          const alreadyAtSurface = actions.length === 0 && effectiveHoldSurface && bodyActions.floatGuard !== undefined;
          if (request.mode === "surface" && waterFeet && actions.length < maxActions && !alreadyAtSurface) {
            const blockedBeforeTread = dispatchBlocker(
              context,
              request.signal,
              deadline,
              actions.length > 0
            );
            if (blockedBeforeTread !== null) {
              return finish(
                blockedBeforeTread.status,
                blockedBeforeTread.stopReason,
                "swim stopped while confirming surface stability",
                {
                  position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
                  dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
                },
                last
              );
            }
            const stepMs = Math.max(50, Math.min(SWIM_BLOCK_MS, confirmMs - elapsed));
            const treadStartedAt = context.now();
            const tread = await deps.body.actions.pressKeys({
              keys: { jump: true },
              durationMs: stepMs,
              ...(request.signal === undefined ? {} : { signal: request.signal }),
            });
            actions.push(actionRef(tread));
            if (tread.status === "cancelled") {
              return finish("cancelled", tread.stopReason ?? "aborted", "swim was cancelled while confirming surface stability", {
                position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
                dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
              }, null);
            }
            if (actionIsUnknown(tread)) {
              return finish("unknown", tread.stopReason ?? "movement_unknown", "the swim surface-tread result is unknown", {
                position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
                dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
              }, null);
            }
            if (tread.status !== "completed" && tread.status !== "partial") {
              return finish(
                actions.length > 1 ? "partial" : "blocked",
                tread.stopReason ?? `movement_${tread.status}`,
                `swim stopped: pressKeys ${tread.status}${tread.stopReason ? ` (${tread.stopReason})` : ""}`,
                {
                  position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
                  dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
                },
                last
              );
            }
            const treadElapsed = context.now() - treadStartedAt;
            if (treadElapsed < stepMs) {
              await sleep(stepMs - treadElapsed, request.signal);
            }
          } else {
            await sleep(SWIM_BLOCK_MS, request.signal);
          }
          continue;
        }
      } else {
        stableSince = null;
      }

      if (budgetExhausted) {
        if (waterFeet) inWater = true;
        surfaced = headOut;
        const details = [
          `position=(${lastPosition.x.toFixed(1)},${lastPosition.y.toFixed(1)},${lastPosition.z.toFixed(1)})`,
          ...(targetDistance === null ? [] : [`distanceToTarget=${targetDistance.toFixed(1)}`]),
          `inWater=${inWater ?? "unknown"}`,
          `dryFooting=${dryFooting}`,
        ];
        const ahead = steerTarget === null
          ? undefined
          : wallAheadInWater(deps.body, lastPosition, feetCell, steerTarget);
        const overhead = waterFeet ? solidCeilingAbove(deps.body, feetCell) : undefined;
        for (const [direction, block] of [["ahead", ahead], ["overhead", overhead]] as const) {
          if (block !== undefined) {
            const { x, y, z } = block.position;
            details.push(`solid ${direction}=${block.block} at (${x},${y},${z})`);
          }
        }
        if (request.mode !== "dry_shore") {
          const inBubbleColumn = feetFact.block === "bubble_column" || headFact?.block === "bubble_column";
          if (supportFact.block === "magma_block") {
            details.push(inBubbleColumn
              ? "in bubble_column above magma_block (downward drag)"
              : "magma_block directly below can cause downward drag in a bubble_column");
          } else if (inBubbleColumn) {
            details.push("in bubble_column (downward drag if over magma_block)");
          }
        }
        endEvidence = `. ${details.join(", ")}`;
        break;
      }

      const ceilingBlocked =
        waterFeet && headOut !== true && solidCeilingAbove(deps.body, feetCell) !== undefined;
      if (request.mode === "surface" && ceilingBlocked) {
        return finish(
          "blocked",
          "ceiling_blocked",
          `solid ceiling directly above (${feetCell.x},${feetCell.y + 2},${feetCell.z}) blocks surfacing; move horizontally to open water first`,
          {
            position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
            dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
          },
          last
        );
      }

      if (request.mode === "surface" && dryFooting === true && !waterFeet && headOut === true) {
        await sleep(SWIM_BLOCK_MS, request.signal);
        continue;
      }

      const waterAboveFeet =
        waterFeet &&
        isWaterBlock(
          deps.body.readBlocks([{ x: feetCell.x, y: feetCell.y + 1, z: feetCell.z }]).facts[0]
        );
      const wantRise =
        !ceilingBlocked &&
        (request.mode === "surface" ||
          (steerTarget !== null &&
            (steerTarget.y > lastPosition.y + 0.2 ||
              (waterFeet && steerTarget.y >= lastPosition.y - 0.15) ||
              (waterFeet &&
                hasClimbableStepAheadInWater(deps.body, lastPosition, feetCell, steerTarget)))));
      const wantDive =
        request.mode === "water_point" &&
        waterFeet &&
        !wantRise &&
        steerTarget !== null &&
        steerTarget.y < lastPosition.y - 0.5;

      if (steerTarget !== null) {
        const currentYaw = readYaw(last);
        const currentPitch = readPitch(last);
        const computedYaw = yawToward(lastPosition, steerTarget);
        const horizontal = targetDistance ?? horizontalDistance(lastPosition, steerTarget);
        // Nearly straight down: keep the current heading so a zero-length
        // horizontal vector cannot flip the yaw on every tick.
        const yaw = wantDive && horizontal < 0.15 ? (currentYaw ?? computedYaw) : computedYaw;
        // Mineflayer pitch: positive looks up (+y), negative looks down (-y).
        const desiredPitch = wantDive
          ? Math.max(
              -1.35,
              Math.min(
                -0.35,
                Math.atan2(
                  steerTarget.y - lastPosition.y,
                  Math.max(0.25, horizontal)
                )
              )
            )
          : steerTarget.y > lastPosition.y + 0.5
            ? 0.5
            : -0.2;
        if (!wantDive) divePitchLooked = false;
        const divePitchMismatch =
          wantDive &&
          (currentPitch !== null
            ? Math.abs(currentPitch - desiredPitch) > 0.25
            : !divePitchLooked);
        if (
          currentYaw === null ||
          Math.abs(angleDelta(currentYaw, yaw)) > 0.18 ||
          divePitchMismatch
        ) {
          const blockedBeforeLook = dispatchBlocker(context, request.signal, deadline, actions.length > 0);
          if (blockedBeforeLook !== null) {
            return finish(blockedBeforeLook.status, blockedBeforeLook.stopReason, "swim stopped before the look dispatch", {
              position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
              dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
            }, last);
          }
          const look = await deps.body.actions.look({
            yaw,
            pitch: desiredPitch,
            ...(request.signal === undefined ? {} : { signal: request.signal }),
          });
          actions.push(actionRef(look));
          if (look.status === "cancelled") {
            return finish("cancelled", look.stopReason ?? "aborted", "swim was cancelled", {
              position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
              dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
            }, last);
          }
          if (actionIsUnknown(look)) {
            return finish("unknown", "look_unknown", "the swim look outcome is unknown", {
              position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
              dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
            }, null);
          }
          if (wantDive) divePitchLooked = true;
        }
      }

      if (actions.length >= maxActions) continue;
      const riseFirst =
        steerTarget !== null &&
        waterFeet &&
        !ceilingBlocked &&
        waterAboveFeet &&
        steerTarget.y > lastPosition.y + 0.8 &&
        wallAheadInWater(deps.body, lastPosition, feetCell, steerTarget) !== undefined;
      const blockedBeforePress = dispatchBlocker(context, request.signal, deadline, actions.length > 0);
      if (blockedBeforePress !== null) {
        return finish(blockedBeforePress.status, blockedBeforePress.stopReason, "swim stopped before the movement dispatch", {
          position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
          dryFooting, oxygen: lastOxygen, enteredWater,
          distanceToTarget: targetDistance,
        }, last);
      }
      // Submerged water-point strokes keep the vanilla 1.13+ sprint-swim
      // speed instead of the slow walk-speed stroke. Sprint stays mutually
      // exclusive with the rise/jump stroke.
      const submergedStrokeSprint =
        request.mode === "water_point" &&
        waterFeet &&
        lastSubmerged === true &&
        !riseFirst &&
        !wantRise &&
        targetDistance !== null &&
        targetDistance > 1.5;
      if (steerTarget !== null && !riseFirst) {
        const lavaAhead = lavaAheadInWater(deps.body, lastPosition, feetCell, steerTarget);
        if (lavaAhead !== undefined) {
          return finish(
            actions.length > 0 ? "partial" : "blocked",
            "lava_ahead",
            `lava directly ahead at (${lavaAhead.position.x},${lavaAhead.position.y},${lavaAhead.position.z}); no further swim control is dispatched`,
            {
              position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
              dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
            },
            last
          );
        }
      }
      // A long target needs a continuous stroke; releasing every block length
      // lets flowing water push the body backward between bursts. Cap the
      // longer stroke by the remaining authorized budget.
      const strokeMs =
        steerTarget !== null &&
        !riseFirst &&
        targetDistance !== null &&
        targetDistance > 1.5
          ? Math.min(
              SWIM_LONG_STROKE_MS,
              Math.max(SWIM_BLOCK_MS, Math.floor(deadline - context.now()))
            )
          : SWIM_BLOCK_MS;
      const press = await deps.body.actions.pressKeys({
        keys:
          steerTarget === null || riseFirst
            ? { jump: true }
            : {
                forward: true,
                ...(wantRise ? { jump: true } : {}),
                ...(wantDive || submergedStrokeSprint ? { sprint: true } : {}),
              },
        durationMs: strokeMs,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      actions.push(actionRef(press));
      if (press.status === "cancelled") {
        return finish("cancelled", press.stopReason ?? "aborted", "swim was cancelled while moving", {
          position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
          dryFooting, oxygen: lastOxygen, enteredWater,
          distanceToTarget: targetDistance,
        }, null);
      }
      if (actionIsUnknown(press)) {
        return finish("unknown", press.stopReason ?? "movement_unknown", "the swim movement result is unknown", {
          position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
          dryFooting, oxygen: lastOxygen, enteredWater,
          distanceToTarget: targetDistance,
        }, null);
      }
      if (press.status !== "completed" && press.status !== "partial") {
        return finish(
          actions.length > 1 ? "partial" : "blocked",
          press.stopReason ?? `movement_${press.status}`,
          `swim stopped: pressKeys ${press.status}${press.stopReason ? ` (${press.stopReason})` : ""}`,
          {
            position: lastPosition, onGround: lastOnGround, inWater: waterFeet, surfaced,
            dryFooting, oxygen: lastOxygen, enteredWater, distanceToTarget: targetDistance,
          },
          last
        );
      }
      lastStrokePosition = lastPosition;
    }

    const exhausted = actions.length >= maxActions ? "action_budget" : "time_limit";
    if (lastPosition !== null && inWater === true && effectiveHoldSurface &&
        booleanValue(last, "self.alive") === true && !request.signal?.aborted && capabilityScopeCurrent(context)) {
      const posture = await bodyActions.floatGuard?.({ state: "hold", maxDurationMs: maxHoldMs });
      if (posture !== undefined) {
        actions.push(actionRef(posture));
        if (posture.status !== "completed") {
          diagnostics.push(posture.summary);
          endEvidence += `. Float posture: ${posture.summary}`;
        }
      }
    }
    return finish(
      "partial",
      request.mode === "surface" ? `not_surfaced:${exhausted}` : `not_arrived:${exhausted}`,
      `swim ended at ${exhausted} without confirming the target${endEvidence}`,
      {
        position: lastPosition,
        onGround: lastOnGround,
        inWater,
        surfaced,
        dryFooting,
        oxygen: lastOxygen,
        enteredWater,
        distanceToTarget: targetDistance,
      },
      last
    );
  } catch (error) {
    const dispatched = actions.length > 0 || initialRelease !== undefined;
    return finish(
      dispatched ? "unknown" : "rejected",
      dispatched ? "internal_error" : "invalid_input",
      error instanceof Error ? error.message : String(error),
      {
        position: before === null ? null : feetOf(before),
        onGround: null,
        inWater: null,
        surfaced: null,
        dryFooting: null,
        oxygen: null,
        enteredWater: false,
        distanceToTarget: null,
      },
      before
    );
  }
}

function readYaw(snapshot: MinecraftObservationSnapshot): number | null {
  return numberValue(snapshot, "self.yaw");
}

function readPitch(snapshot: MinecraftObservationSnapshot): number | null {
  return numberValue(snapshot, "self.pitch");
}

function angleDelta(left: number, right: number): number {
  let delta = right - left;
  while (delta > Math.PI) delta -= Math.PI * 2;
  while (delta < -Math.PI) delta += Math.PI * 2;
  return delta;
}
